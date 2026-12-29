using Microsoft.Extensions.Logging;
using ReadyToGoTravel.Search.Capabilities;
using ReadyToGoTravel.Search.Contracts;
using ReadyToGoTravel.Search.Providers;

namespace ReadyToGoTravel.Search.Suppliers;

public sealed record FlightSupplier(string Name, IFlightSearchProvider Provider);

/// <summary>Searches every enabled flight supplier at once. One supplier failing never hides the others.</summary>
public sealed partial class CompositeFlightSearchProvider(
    IEnumerable<FlightSupplier> suppliers,
    ILogger<CompositeFlightSearchProvider> logger) : IFlightSearchProvider
{
    public async Task<SearchResponse<FlightSearchOffer>> SearchAsync(
        FlightSearchRequest request,
        SearchEnvironment environment,
        CancellationToken cancellationToken = default)
    {
        var responses = new List<SearchResponse<FlightSearchOffer>>();
        SupplierRequestException? failure = null;
        foreach (var search in suppliers
                     .Select(supplier => (supplier.Name, Task: supplier.Provider.SearchAsync(request, environment, cancellationToken)))
                     .ToArray())
        {
            try
            {
                responses.Add(await search.Task);
            }
            catch (SupplierRequestException exception)
            {
                failure = exception;
                SupplierFailed(logger, exception, search.Name);
            }
        }

        if (responses.Count == 0)
        {
            throw failure ?? throw new InvalidOperationException("No flight supplier is registered.");
        }

        return responses[0] with
        {
            Offers = responses.SelectMany(response => response.Offers).OrderBy(offer => offer.Price.MinimumTotal).ToArray(),
        };
    }

    [LoggerMessage(Level = LogLevel.Warning, Message = "Flight supplier {Supplier} did not return results.")]
    private static partial void SupplierFailed(ILogger logger, Exception exception, string supplier);
}
