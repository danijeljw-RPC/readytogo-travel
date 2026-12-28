using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using ReadyToGoTravel.Search.Capabilities;
using ReadyToGoTravel.Search.Contracts;
using ReadyToGoTravel.Search.Providers;
using ReadyToGoTravel.Search.Suppliers;

namespace ReadyToGoTravel.Search.Http;

public static class SearchEndpoints
{
    public static RouteGroupBuilder MapSearchEndpoints(this RouteGroupBuilder api)
    {
        var search = api.MapGroup("/search")
            .RequireRateLimiting("search");

        search.MapGet("/capabilities", GetCapabilities)
            .WithName("GetSearchCapabilities")
            .Produces<CapabilityHttpResponse[]>()
            .ProducesProblem(StatusCodes.Status400BadRequest);
        search.MapGet("/destinations", FindDestinationsAsync)
            .WithName("FindDestinations")
            .Produces<DestinationHttpResponse[]>()
            .ProducesProblem(StatusCodes.Status400BadRequest)
            .ProducesProblem(StatusCodes.Status503ServiceUnavailable);
        search.MapGet("/airports", FindAirportsAsync)
            .WithName("FindAirports")
            .Produces<AirportHttpResponse[]>()
            .ProducesProblem(StatusCodes.Status400BadRequest)
            .ProducesProblem(StatusCodes.Status503ServiceUnavailable);
        search.MapPost("/hotels", SearchHotelsAsync)
            .WithName("SearchHotels")
            .Produces<SearchHttpResponse<HotelOfferHttpResponse>>()
            .ProducesProblem(StatusCodes.Status400BadRequest)
            .ProducesProblem(StatusCodes.Status502BadGateway)
            .ProducesProblem(StatusCodes.Status503ServiceUnavailable);
        search.MapPost("/flights", SearchFlightsAsync)
            .WithName("SearchFlights")
            .Produces<SearchHttpResponse<FlightOfferHttpResponse>>()
            .ProducesProblem(StatusCodes.Status400BadRequest)
            .ProducesProblem(StatusCodes.Status502BadGateway)
            .ProducesProblem(StatusCodes.Status503ServiceUnavailable);

        return api;
    }

    private static IResult GetCapabilities(
        string? pointOfSale,
        ICapabilityRegistry registry,
        SearchRuntime runtime,
        HttpContext context)
    {
        var market = pointOfSale ?? "AU";
        if (!SearchCodeValidation.IsCountry(market))
        {
            return SearchHttpResults.Problem(
                context,
                StatusCodes.Status400BadRequest,
                "invalid_point_of_sale",
                "Point of sale must be a two-letter uppercase country code.");
        }

        var response = registry.GetSnapshot(runtime.Environment, market)
            .Select(CapabilityHttpResponse.FromDomain)
            .ToArray();
        return Results.Ok(response);
    }

    private static async Task<IResult> SearchHotelsAsync(
        HotelSearchHttpRequest request,
        ICapabilityRegistry registry,
        SearchRuntime runtime,
        IServiceProvider services,
        HttpContext context,
        CancellationToken cancellationToken)
    {
        var validation = request.ToDomain().Validate();
        if (!validation.IsSuccess)
        {
            return ValidationProblem(context, validation.ErrorCode!);
        }

        var searchRequest = validation.Value!;
        if (!registry.IsEnabled(
                runtime.Environment,
                searchRequest.PointOfSale,
                SearchOperation.HotelSearch))
        {
            return CapabilityUnavailable(context);
        }

        var provider = services.GetService<IHotelSearchProvider>();
        if (provider is null)
        {
            return CapabilityUnavailable(context);
        }

        SearchResponse<HotelSearchOffer> result;
        try
        {
            result = await provider.SearchAsync(searchRequest, runtime.Environment, cancellationToken);
        }
        catch (SupplierRequestException exception)
        {
            return SupplierProblem(context, exception);
        }

        return Results.Ok(MapHotels(result));
    }

    private static async Task<IResult> SearchFlightsAsync(
        FlightSearchHttpRequest request,
        ICapabilityRegistry registry,
        SearchRuntime runtime,
        IServiceProvider services,
        HttpContext context,
        CancellationToken cancellationToken)
    {
        var conversion = request.ToDomain();
        if (!conversion.IsSuccess)
        {
            return ValidationProblem(context, conversion.ErrorCode!);
        }

        var validation = conversion.Value!.Validate();
        if (!validation.IsSuccess)
        {
            return ValidationProblem(context, validation.ErrorCode!);
        }

        var searchRequest = validation.Value!;
        if (!registry.IsEnabled(
                runtime.Environment,
                searchRequest.PointOfSale,
                SearchOperation.FlightSearch))
        {
            return CapabilityUnavailable(context);
        }

        var provider = services.GetService<IFlightSearchProvider>();
        if (provider is null)
        {
            return CapabilityUnavailable(context);
        }

        SearchResponse<FlightSearchOffer> result;
        try
        {
            result = await provider.SearchAsync(searchRequest, runtime.Environment, cancellationToken);
        }
        catch (SupplierRequestException exception)
        {
            return SupplierProblem(context, exception);
        }

        var allowedOffers = result.Offers
            .Where(offer => registry.IsEnabled(
                runtime.Environment,
                searchRequest.PointOfSale,
                SearchOperation.FlightSearch,
                offer.MarketingCarrier))
            .ToArray();
        return Results.Ok(MapFlights(result with { Offers = allowedOffers }));
    }

    private static Task<IResult> FindDestinationsAsync(
        string? query,
        IServiceProvider services,
        HttpContext context,
        CancellationToken cancellationToken) => LookupAsync(
            query,
            services,
            context,
            async (places, text) => (await places.FindDestinationsAsync(text, cancellationToken))
                .Select(place => new DestinationHttpResponse(place.DestinationId, place.Name, place.Region))
                .ToArray());

    private static Task<IResult> FindAirportsAsync(
        string? query,
        IServiceProvider services,
        HttpContext context,
        CancellationToken cancellationToken) => LookupAsync(
            query,
            services,
            context,
            async (places, text) => (await places.FindAirportsAsync(text, cancellationToken))
                .Select(airport => new AirportHttpResponse(
                    airport.IataCode, airport.Name, airport.City, airport.CountryCode, airport.TimeZoneId))
                .ToArray());

    private static async Task<IResult> LookupAsync<T>(
        string? query,
        IServiceProvider services,
        HttpContext context,
        Func<IPlaceLookup, string, Task<T[]>> lookup)
    {
        var text = query?.Trim() ?? string.Empty;
        if (text.Length is < 2 or > 120)
        {
            return ValidationProblem(context, "invalid_query");
        }

        if (services.GetService<IPlaceLookup>() is not { } places)
        {
            return CapabilityUnavailable(context);
        }

        try
        {
            return Results.Ok(await lookup(places, text));
        }
        catch (SupplierRequestException exception)
        {
            return SupplierProblem(context, exception);
        }
    }

    private static IResult SupplierProblem(HttpContext context, SupplierRequestException exception)
    {
        context.RequestServices.GetService<ILoggerFactory>()?
            .CreateLogger("ReadyToGoTravel.Search")
            .SupplierSearchFailed(exception);
        return exception.Kind == SupplierFailureKind.Rejected
            ? ValidationProblem(context, "search_rejected_by_supplier")
            : SearchHttpResults.Problem(
                context,
                StatusCodes.Status502BadGateway,
                "search_supplier_unavailable",
                "Our travel supplier did not answer. Try the search again shortly.");
    }

    private static SearchHttpResponse<HotelOfferHttpResponse> MapHotels(
        SearchResponse<HotelSearchOffer> result) =>
        new(
            result.SearchId,
            EnvironmentText(result.Environment),
            result.SearchedAt,
            result.SandboxObservation,
            result.Offers.Select(offer => new HotelOfferHttpResponse(
                offer.OfferId,
                offer.PropertyName,
                offer.Destination,
                offer.RoomName,
                offer.RateName,
                offer.Refundable,
                PriceHttpResponse.FromDomain(offer.Price),
                offer.ExpiresAt,
                offer.RequiresRevalidation,
                offer.Address,
                offer.ImageUrl,
                offer.StarRating,
                offer.GuestRating,
                offer.FreeCancellationUntil,
                offer.PayAtProperty)).ToArray());

    private static SearchHttpResponse<FlightOfferHttpResponse> MapFlights(
        SearchResponse<FlightSearchOffer> result) =>
        new(
            result.SearchId,
            EnvironmentText(result.Environment),
            result.SearchedAt,
            result.SandboxObservation,
            result.Offers.Select(offer => new FlightOfferHttpResponse(
                offer.OfferId,
                offer.MarketingCarrier,
                offer.CabinClass,
                offer.Stops,
                offer.BaggageSummary,
                offer.Segments.Select(segment => new FlightSegmentHttpResponse(
                    segment.Origin,
                    segment.Destination,
                    segment.Departure,
                    segment.Arrival,
                    segment.MarketingCarrier,
                    segment.OperatingCarrier,
                    segment.FlightNumber)).ToArray(),
                PriceHttpResponse.FromDomain(offer.Price),
                offer.ExpiresAt,
                offer.RequiresRevalidation,
                offer.CarrierName,
                offer.FareName,
                offer.Refundable,
                offer.Changeable)).ToArray());

    private static IResult ValidationProblem(HttpContext context, string code) =>
        SearchHttpResults.Problem(
            context,
            StatusCodes.Status400BadRequest,
            code,
            "The search request is invalid.");

    private static IResult CapabilityUnavailable(HttpContext context) =>
        SearchHttpResults.Problem(
            context,
            StatusCodes.Status503ServiceUnavailable,
            "search_capability_unavailable",
            "Search is not enabled for this environment and market.");

    private static string EnvironmentText(SearchEnvironment environment) =>
        environment == SearchEnvironment.Sandbox ? "sandbox" : "production";
}

internal static partial class SearchLog
{
    [LoggerMessage(Level = LogLevel.Warning, Message = "A supplier search call failed.")]
    public static partial void SupplierSearchFailed(this ILogger logger, Exception exception);
}
