using System.Globalization;
using System.Text.Json;
using Microsoft.Extensions.Options;
using ReadyToGoTravel.Search.Capabilities;
using ReadyToGoTravel.Search.Checkout;
using ReadyToGoTravel.Search.Contracts;
using ReadyToGoTravel.Search.Offers;
using ReadyToGoTravel.Search.Pricing;
using ReadyToGoTravel.Search.Providers;
using ReadyToGoTravel.Search.Suppliers;

namespace ReadyToGoTravel.Search.SupplierIntegrations.LiteApi;

public sealed class LiteApiHotelSearchProvider(
    LiteApiClient client,
    IPlaceLookup places,
    IIssuedOfferStore store,
    IOptions<LiteApiOptions> options,
    TimeProvider timeProvider) : IHotelSearchProvider
{
    private static readonly TimeSpan MaximumOfferLife = TimeSpan.FromMinutes(30);

    public async Task<SearchResponse<HotelSearchOffer>> SearchAsync(
        HotelSearchRequest request,
        SearchEnvironment environment,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        var searchedAt = timeProvider.GetUtcNow().ToUniversalTime();
        var placeId = request.DestinationId ?? await ResolvePlaceAsync(request, cancellationToken);
        if (placeId is null)
        {
            return Response(environment, searchedAt, []);
        }

        var response = await client.PostDataAsync(
            "hotels/rates",
            new
            {
                placeId,
                checkin = Iso(request.CheckIn),
                checkout = Iso(request.CheckOut),
                currency = request.RequestedCurrency,
                guestNationality = request.PointOfSale,
                occupancies = Occupancies(request),
                limit = options.Value.MaximumHotels,
                maxRatesPerHotel = 3,
                includeHotelData = true,
                timeout = 10,
            },
            "hotel search",
            cancellationToken);
        var hotels = response.Items("hotels")
            .Where(hotel => hotel.Text("id") is not null)
            .DistinctBy(hotel => hotel.Text("id"))
            .ToDictionary(hotel => hotel.Text("id")!, StringComparer.Ordinal);
        var party = new OfferParty(request.Adults, request.ChildAges, 0, request.Rooms);
        var results = new List<HotelSearchOffer>();
        var issued = new List<IssuedOffer>();
        foreach (var availability in response.Items("data"))
        {
            // A price without a property name cannot be shown honestly, so it is dropped.
            if (availability.Text("hotelId") is not { } hotelId || !hotels.TryGetValue(hotelId, out var hotel)
                || hotel.Text("name") is null)
            {
                continue;
            }

            var life = availability.Number("et") is { } seconds and > 0m
                ? TimeSpan.FromSeconds((double)Math.Min(seconds, (decimal)MaximumOfferLife.TotalSeconds))
                : MaximumOfferLife;
            foreach (var room in availability.Items("roomTypes"))
            {
                if (Map(request, environment, hotel, room, party, searchedAt, IssuedOffer.WholeSecond(searchedAt + life)) is { } mapped)
                {
                    results.Add(mapped.Offer);
                    issued.Add(mapped.Issued);
                }
            }
        }

        await store.AddAsync(issued, cancellationToken);
        return Response(environment, searchedAt, results.OrderBy(offer => offer.Price.MinimumTotal).ToArray());
    }

    private static (HotelSearchOffer Offer, IssuedOffer Issued)? Map(
        HotelSearchRequest request,
        SearchEnvironment environment,
        JsonElement hotel,
        JsonElement room,
        OfferParty party,
        DateTimeOffset issuedAt,
        DateTimeOffset expiresAt)
    {
        var rates = room.Items("rates").ToArray();
        var supplierOfferId = room.Text("offerId");
        var total = room.Number("offerRetailRate", "amount");
        var currency = room.Text("offerRetailRate", "currency");
        if (rates.Length == 0 || supplierOfferId is null || total is null || currency is null)
        {
            return null;
        }

        // Charges the property collects on arrival are part of what the customer really pays.
        var charges = rates.SelectMany(rate => rate.Items("retailRate", "taxesAndFees")).ToArray();
        if (charges.Any(charge => charge.Flag("included") == false && charge.Text("currency") != currency))
        {
            return null;
        }

        var payAtProperty = charges.Where(charge => charge.Flag("included") == false).Sum(charge => charge.Number("amount") ?? 0m);
        var included = Math.Min(
            charges.Where(charge => charge.Flag("included") != false).Sum(charge => charge.Number("amount") ?? 0m),
            total.Value);
        var minimumTotal = decimal.Round(total.Value + payAtProperty, 2);
        var price = OfferPrice.Create(
            minimumTotal,
            currency,
            request.RequestedCurrency,
            CurrencyProvenance.SupplierReturned,
            decimal.Round(total.Value - included, 2, MidpointRounding.ToZero),
            decimal.Round(included, 2, MidpointRounding.ToZero),
            decimal.Round(payAtProperty, 2, MidpointRounding.ToZero));
        if (!price.IsSuccess)
        {
            return null;
        }

        var name = hotel.Text("name")!;
        var roomName = string.Join(" + ", rates.Select(rate => rate.Text("name")).OfType<string>().Distinct());
        var board = rates[0].Text("boardName") ?? "Room only";
        var refundable = rates.All(rate => rate.Text("cancellationPolicies", "refundableTag") == "RFN");
        var freeUntil = refundable
            ? rates.Select(rate => rate.Items("cancellationPolicies", "cancelPolicyInfos")
                    .Select(policy => policy.Instant("cancelTime"))
                    .Min())
                .Min()
            : null;
        var terms = LiteApiTerms.Hotel(refundable, freeUntil, board, payAtProperty, currency);
        var detail = string.Create(
            CultureInfo.InvariantCulture,
            $"{name}, {roomName}, {request.CheckIn:d MMM yyyy} to {request.CheckOut:d MMM yyyy}. {terms}");
        var offerId = IssuedOffer.NewOfferId();
        var offer = new HotelSearchOffer(
            offerId,
            name,
            hotel.Text("city_name") ?? request.Destination,
            roomName.Length == 0 ? "Room" : roomName,
            board,
            refundable,
            price.Value!,
            expiresAt,
            RequiresRevalidation: true)
        {
            Address = hotel.Text("address"),
            ImageUrl = hotel.Text("main_photo"),
            StarRating = hotel.Number("stars"),
            GuestRating = hotel.Number("rating"),
            FreeCancellationUntil = freeUntil,
            PayAtProperty = payAtProperty,
        };
        return (offer, new IssuedOffer(
            offerId,
            LiteApiOptions.ProviderName,
            environment,
            request.PointOfSale,
            CheckoutOfferProduct.Hotel,
            supplierOfferId,
            IssuedOffer.LimitDetail(detail),
            decimal.Round(total.Value, 2),
            currency,
            terms,
            null,
            party,
            request.CheckIn,
            issuedAt,
            expiresAt));
    }

    private async Task<string?> ResolvePlaceAsync(HotelSearchRequest request, CancellationToken cancellationToken)
    {
        var suggestions = await places.FindDestinationsAsync(request.Destination, cancellationToken);
        if (suggestions.Count == 0)
        {
            return null;
        }

        // "Melbourne" is also a city in Florida: prefer the customer's own market when it matches.
        var country = new RegionInfo(request.PointOfSale).EnglishName;
        return (suggestions.FirstOrDefault(place => place.Region.EndsWith(country, StringComparison.OrdinalIgnoreCase))
            ?? suggestions[0]).DestinationId;
    }

    private static object[] Occupancies(HotelSearchRequest request)
    {
        var rooms = Math.Min(request.Rooms, request.Adults);
        return Enumerable.Range(0, rooms).Select(room => (object)new
        {
            adults = (request.Adults / rooms) + (room < request.Adults % rooms ? 1 : 0),
            children = request.ChildAges.Where((_, index) => index % rooms == room).ToArray(),
        }).ToArray();
    }

    private static SearchResponse<HotelSearchOffer> Response(
        SearchEnvironment environment,
        DateTimeOffset searchedAt,
        IReadOnlyList<HotelSearchOffer> offers) => new(
        $"hs_{Guid.CreateVersion7():N}",
        environment,
        searchedAt,
        environment == SearchEnvironment.Sandbox,
        offers);

    private static string Iso(DateOnly value) => value.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
}

/// <summary>Terms wording is shared by search and prebook so an unchanged offer keeps its hash.</summary>
public static class LiteApiTerms
{
    public static string Hotel(
        bool refundable,
        DateTimeOffset? freeUntil,
        string board,
        decimal payAtProperty,
        string currency)
    {
        var cancellation = (refundable, freeUntil) switch
        {
            (true, { } until) => string.Create(
                CultureInfo.InvariantCulture, $"Free cancellation until {until.UtcDateTime:d MMM yyyy HH:mm} UTC."),
            (true, null) => "Refundable under the property's cancellation policy.",
            _ => "Non-refundable.",
        };
        var atProperty = payAtProperty > 0m
            ? string.Create(CultureInfo.InvariantCulture, $" {currency} {payAtProperty:0.00} is payable at the property.")
            : string.Empty;
        return $"{board}. {cancellation}{atProperty}";
    }

    public static string Flight(string fareName, string baggage, bool? refundable, bool? changeable) =>
        $"{fareName} fare. {baggage}. " +
        refundable switch { true => "Refundable, fees may apply. ", false => "Non-refundable. ", null => "Refund rules set by the airline. " } +
        changeable switch { true => "Changes allowed, fees may apply.", false => "No changes.", null => "Change rules set by the airline." };
}
