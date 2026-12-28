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

public sealed class LiteApiFlightSearchProvider(
    LiteApiClient client,
    IPlaceLookup places,
    IIssuedOfferStore store,
    IOptions<LiteApiOptions> options,
    TimeProvider timeProvider) : IFlightSearchProvider
{
    private static readonly TimeSpan DefaultOfferLife = TimeSpan.FromMinutes(10);

    public async Task<SearchResponse<FlightSearchOffer>> SearchAsync(
        FlightSearchRequest request,
        SearchEnvironment environment,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        var searchedAt = timeProvider.GetUtcNow().ToUniversalTime();
        var response = await client.PostDataAsync(
            "flights/rates",
            new
            {
                legs = request.Legs.Select((leg, index) => new
                {
                    origin = leg.Origin,
                    destination = leg.Destination,
                    date = leg.DepartureDate.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture),
                    direction = IsReturn(request, index) ? "INBOUND" : "OUTBOUND",
                }).ToArray(),
                adults = request.Adults,
                children = request.Children,
                infants = request.Infants,
                cabinClass = CabinCode(request.CabinClass),
                currency = request.RequestedCurrency,
                country = request.PointOfSale,
            },
            "flight search",
            cancellationToken);
        var journeys = response.Items("data").SelectMany(group => group.Items("journeys"))
            .Take(options.Value.MaximumFlights)
            .ToArray();
        var airports = await LoadAirportsAsync(journeys, cancellationToken);
        var party = new OfferParty(request.Adults, Enumerable.Repeat(2, request.Children).ToArray(), request.Infants, 0);
        var results = new List<FlightSearchOffer>();
        var issued = new List<IssuedOffer>();
        foreach (var journey in journeys)
        {
            if (Map(request, environment, journey, airports, party, searchedAt) is { } mapped)
            {
                results.Add(mapped.Offer);
                issued.Add(mapped.Issued);
            }
        }

        await store.AddAsync(issued, cancellationToken);
        return new SearchResponse<FlightSearchOffer>(
            $"fs_{Guid.CreateVersion7():N}",
            environment,
            searchedAt,
            environment == SearchEnvironment.Sandbox,
            results.OrderBy(offer => offer.Price.MinimumTotal).ToArray());
    }

    private static (FlightSearchOffer Offer, IssuedOffer Issued)? Map(
        FlightSearchRequest request,
        SearchEnvironment environment,
        JsonElement journey,
        IReadOnlyDictionary<string, AirportSuggestion?> airports,
        OfferParty party,
        DateTimeOffset searchedAt)
    {
        if (journey.Property("cheapestOffer") is not { } supplierOffer
            || supplierOffer.Text("offerId") is not { } supplierOfferId
            || supplierOffer.Path("pricing", "display") is not { } display
            || display.Number("total") is not { } total
            || display.Text("currency") is not { } currency)
        {
            return null;
        }

        var segments = journey.Items("segments")
            .Select(segment => MapSegment(segment, code => airports.GetValueOrDefault(code)?.TimeZoneId))
            .ToArray();
        if (segments.Length == 0 || segments.Any(segment => segment is null)
            // The sandbox returns some flights on other days than the one asked for.
            || DateOnly.FromDateTime(segments[0]!.Departure.DateTime) != request.Legs[0].DepartureDate)
        {
            return null;
        }

        var taxes = decimal.Round(display.Number("taxes") ?? 0m, 2, MidpointRounding.ToZero);
        var fees = decimal.Round(display.Number("fees") ?? 0m, 2, MidpointRounding.ToZero);
        var minimumTotal = decimal.Round(total, 2);
        var price = OfferPrice.Create(
            minimumTotal,
            currency,
            request.RequestedCurrency,
            CurrencyProvenance.SupplierReturned,
            Math.Clamp(
                decimal.Round(display.Number("base") ?? 0m, 2, MidpointRounding.ToZero),
                0m,
                Math.Max(0m, minimumTotal - taxes - fees)),
            taxes,
            fees);
        if (!price.IsSuccess)
        {
            return null;
        }

        var first = segments[0]!;
        var last = segments[^1]!;
        var stops = Math.Max(0, segments.Length - request.Legs.Count);
        var fareName = supplierOffer.Text("fare", "family") ?? "Standard";
        var baggage = Baggage(supplierOffer);
        var refundable = supplierOffer.Flag("terms", "refundable");
        var terms = LiteApiTerms.Flight(fareName, baggage, refundable, supplierOffer.Flag("terms", "changeable"));
        var expiresAt = IssuedOffer.WholeSecond(supplierOffer.Instant("expiration") ?? searchedAt + DefaultOfferLife);
        var detail = string.Create(
            CultureInfo.InvariantCulture,
            $"{first.MarketingCarrier}{first.FlightNumber} {first.Origin} to {last.Destination}, {first.Departure:d MMM yyyy HH:mm}. {terms}");
        var offerId = IssuedOffer.NewOfferId();
        return (
            new FlightSearchOffer(
                offerId,
                first.MarketingCarrier,
                request.CabinClass.ToString(),
                stops,
                baggage,
                segments.Select(segment => segment!).ToArray(),
                price.Value!,
                expiresAt,
                RequiresRevalidation: true)
            {
                CarrierName = journey.Items("segments").First().Text("carrier", "marketingName"),
                FareName = fareName,
                Refundable = refundable,
                Changeable = supplierOffer.Flag("terms", "changeable"),
            },
            new IssuedOffer(
                offerId,
                LiteApiOptions.ProviderName,
                environment,
                request.PointOfSale,
                CheckoutOfferProduct.Flight,
                supplierOfferId,
                IssuedOffer.LimitDetail(detail),
                minimumTotal,
                currency,
                terms,
                first.MarketingCarrier,
                party,
                request.Legs[^1].DepartureDate,
                searchedAt,
                expiresAt));
    }

    public static FlightSegment? MapSegment(JsonElement segment, Func<string, string?> timeZoneOf)
    {
        ArgumentNullException.ThrowIfNull(timeZoneOf);
        if (segment.Text("originCode") is not { } origin
            || segment.Text("destinationCode") is not { } destination
            || segment.LocalTime("departureTime") is not { } departure
            || segment.LocalTime("arrivalTime") is not { } arrival
            || segment.Text("carrier", "marketingCode") is not { } carrier
            || AirportTimes.ToOffset(departure, timeZoneOf(origin)) is not { } departureAt
            || AirportTimes.ToOffset(arrival, timeZoneOf(destination)) is not { } arrivalAt)
        {
            return null;
        }

        return new FlightSegment(
            origin,
            destination,
            departureAt,
            arrivalAt,
            carrier,
            segment.Text("carrier", "operatingCode") ?? carrier,
            segment.Text("flight", "marketingNumber") ?? string.Empty);
    }

    private async Task<IReadOnlyDictionary<string, AirportSuggestion?>> LoadAirportsAsync(
        IEnumerable<JsonElement> journeys,
        CancellationToken cancellationToken)
    {
        var codes = journeys.SelectMany(journey => journey.Items("segments"))
            .SelectMany(segment => new[] { segment.Text("originCode"), segment.Text("destinationCode") })
            .OfType<string>()
            .Distinct(StringComparer.Ordinal)
            .ToArray();
        var airports = await Task.WhenAll(codes.Select(code => places.GetAirportAsync(code, cancellationToken)));
        return codes.Zip(airports).ToDictionary(pair => pair.First, pair => pair.Second, StringComparer.Ordinal);
    }

    private static string Baggage(JsonElement offer)
    {
        var bags = offer.Items("baggage", "included")
            .Select(bag => (
                Pieces: bag.Number("pieces") ?? 1m,
                Name: bag.Text("description") ?? "Bag",
                Weight: bag.Number("weightKg")))
            .Select(bag => bag.Weight is { } weight
                ? string.Create(CultureInfo.InvariantCulture, $"{bag.Pieces:0} x {bag.Name.ToLowerInvariant()} ({weight:0.#} kg)")
                : string.Create(CultureInfo.InvariantCulture, $"{bag.Pieces:0} x {bag.Name.ToLowerInvariant()}"))
            .Distinct()
            .ToArray();
        return bags.Length == 0 ? "No baggage included" : "Includes " + string.Join(", ", bags);
    }

    private static bool IsReturn(FlightSearchRequest request, int index) =>
        index == 1 && request.Legs.Count == 2 && request.Legs[0].Origin == request.Legs[1].Destination
        && request.Legs[0].Destination == request.Legs[1].Origin;

    private static string CabinCode(CabinClass cabin) => cabin switch
    {
        CabinClass.PremiumEconomy => "PREMIUM_ECONOMY",
        CabinClass.Business => "BUSINESS",
        CabinClass.First => "FIRST",
        _ => "ECONOMY",
    };
}
