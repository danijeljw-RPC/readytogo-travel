using System.Globalization;
using System.Text.Json;
using Microsoft.Extensions.Options;
using ReadyToGoTravel.Search.Capabilities;
using ReadyToGoTravel.Search.Checkout;
using ReadyToGoTravel.Search.Contracts;
using ReadyToGoTravel.Search.Offers;
using ReadyToGoTravel.Search.Pricing;
using ReadyToGoTravel.Search.Providers;
using ReadyToGoTravel.Search.SupplierIntegrations.LiteApi;
using ReadyToGoTravel.Search.Suppliers;

namespace ReadyToGoTravel.Search.SupplierIntegrations.Duffel;

public sealed class DuffelFlightSearchProvider(
    DuffelClient client,
    IIssuedOfferStore store,
    IOptions<DuffelOptions> options,
    TimeProvider timeProvider) : IFlightSearchProvider
{
    public async Task<SearchResponse<FlightSearchOffer>> SearchAsync(
        FlightSearchRequest request,
        SearchEnvironment environment,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        var searchedAt = timeProvider.GetUtcNow().ToUniversalTime();
        var response = await client.PostAsync(
            "air/offer_requests?return_offers=true&supplier_timeout=15000",
            new
            {
                slices = request.Legs.Select(leg => new
                {
                    origin = leg.Origin,
                    destination = leg.Destination,
                    departure_date = leg.DepartureDate.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture),
                }).ToArray(),
                passengers = Enumerable.Repeat("adult", request.Adults)
                    .Concat(Enumerable.Repeat("child", request.Children))
                    .Concat(Enumerable.Repeat("infant_without_seat", request.Infants))
                    .Select(type => new { type })
                    .ToArray(),
                cabin_class = CabinCode(request.CabinClass),
            },
            "flight search",
            cancellationToken);
        var party = new OfferParty(request.Adults, Enumerable.Repeat(2, request.Children).ToArray(), request.Infants, 0);
        var mapped = response.Items("offers")
            .OrderBy(offer => offer.Number("total_amount") ?? decimal.MaxValue)
            .Take(options.Value.MaximumFlights)
            .Select(offer => Map(request, environment, offer, party, searchedAt))
            .Where(offer => offer is not null)
            .Select(offer => offer!.Value)
            .ToArray();
        await store.AddAsync(mapped.Select(value => value.Issued).ToArray(), cancellationToken);
        return new SearchResponse<FlightSearchOffer>(
            $"fs_{Guid.CreateVersion7():N}",
            environment,
            searchedAt,
            environment == SearchEnvironment.Sandbox,
            mapped.Select(value => value.Offer).ToArray());
    }

    /// <summary>Duffel cannot convert currency, so offers in another currency are left out.</summary>
    private static (FlightSearchOffer Offer, IssuedOffer Issued)? Map(
        FlightSearchRequest request,
        SearchEnvironment environment,
        JsonElement offer,
        OfferParty party,
        DateTimeOffset searchedAt)
    {
        if (offer.Text("id") is not { } supplierOfferId
            || offer.Number("total_amount") is not { } total
            || offer.Text("total_currency") is not { } currency
            || currency != request.RequestedCurrency
            // Passport details are not collected yet, so these offers could never be booked.
            || offer.Flag("passenger_identity_documents_required") == true
            || offer.Instant("expires_at") is not { } supplierExpiry)
        {
            return null;
        }

        var expiresAt = IssuedOffer.WholeSecond(supplierExpiry);
        var supplierSegments = offer.Items("slices").SelectMany(slice => slice.Items("segments")).ToArray();
        var segments = supplierSegments.Select(MapSegment).ToArray();
        if (segments.Length == 0 || segments.Any(segment => segment is null))
        {
            return null;
        }

        var taxes = Math.Min(offer.Number("tax_amount") ?? 0m, total);
        var price = OfferPrice.Create(
            total, currency, request.RequestedCurrency, CurrencyProvenance.SupplierReturned, total - taxes, taxes, 0m);
        if (!price.IsSuccess)
        {
            return null;
        }

        var first = segments[0]!;
        var refundable = offer.Flag("conditions", "refund_before_departure", "allowed");
        var changeable = offer.Flag("conditions", "change_before_departure", "allowed");
        var fareName = offer.Items("slices").First().Text("fare_brand_name") ?? "Standard";
        var baggage = Baggage(supplierSegments[0]);
        var terms = LiteApiTerms.Flight(fareName, baggage, refundable, changeable);
        var detail = string.Create(
            CultureInfo.InvariantCulture,
            $"{first.MarketingCarrier}{first.FlightNumber} {first.Origin} to {segments[^1]!.Destination}, {first.Departure:d MMM yyyy HH:mm}. {terms}");
        var offerId = IssuedOffer.NewOfferId();
        return (
            new FlightSearchOffer(
                offerId,
                first.MarketingCarrier,
                request.CabinClass.ToString(),
                Math.Max(0, segments.Length - request.Legs.Count),
                baggage,
                segments.Select(segment => segment!).ToArray(),
                price.Value!,
                expiresAt,
                RequiresRevalidation: true)
            {
                CarrierName = supplierSegments[0].Text("marketing_carrier", "name"),
                FareName = fareName,
                Refundable = refundable,
                Changeable = changeable,
            },
            new IssuedOffer(
                offerId,
                DuffelOptions.ProviderName,
                environment,
                request.PointOfSale,
                CheckoutOfferProduct.Flight,
                supplierOfferId,
                IssuedOffer.LimitDetail(detail),
                total,
                currency,
                terms,
                first.MarketingCarrier,
                party,
                request.Legs[^1].DepartureDate,
                searchedAt,
                expiresAt));
    }

    public static FlightSegment? MapSegment(JsonElement segment)
    {
        if (segment.Text("origin", "iata_code") is not { } origin
            || segment.Text("destination", "iata_code") is not { } destination
            || segment.LocalTime("departing_at") is not { } departure
            || segment.LocalTime("arriving_at") is not { } arrival
            || segment.Text("marketing_carrier", "iata_code") is not { } carrier
            || AirportTimes.ToOffset(departure, segment.Text("origin", "time_zone")) is not { } departureAt
            || AirportTimes.ToOffset(arrival, segment.Text("destination", "time_zone")) is not { } arrivalAt)
        {
            return null;
        }

        return new FlightSegment(
            origin,
            destination,
            departureAt,
            arrivalAt,
            carrier,
            segment.Text("operating_carrier", "iata_code") ?? carrier,
            segment.Text("marketing_carrier_flight_number") ?? string.Empty);
    }

    private static string Baggage(JsonElement segment)
    {
        var bags = segment.Items("passengers").FirstOrDefault().Items("baggages")
            .Where(bag => bag.Number("quantity") is > 0m)
            .Select(bag => string.Create(
                CultureInfo.InvariantCulture,
                $"{bag.Number("quantity"):0} x {(bag.Text("type") == "checked" ? "checked bag" : "cabin bag")}"))
            .ToArray();
        return bags.Length == 0 ? "No baggage included" : "Includes " + string.Join(", ", bags);
    }

    private static string CabinCode(CabinClass cabin) => cabin switch
    {
        CabinClass.PremiumEconomy => "premium_economy",
        CabinClass.Business => "business",
        CabinClass.First => "first",
        _ => "economy",
    };
}
