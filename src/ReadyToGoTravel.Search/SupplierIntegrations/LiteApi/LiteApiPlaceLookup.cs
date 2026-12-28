using System.Collections.Concurrent;
using System.Text.Json;
using ReadyToGoTravel.Search.Suppliers;

namespace ReadyToGoTravel.Search.SupplierIntegrations.LiteApi;

public sealed class LiteApiPlaceLookup(LiteApiClient client, AirportCache cache) : IPlaceLookup
{
    public async Task<IReadOnlyList<DestinationSuggestion>> FindDestinationsAsync(
        string query,
        CancellationToken cancellationToken = default)
    {
        var response = await client.GetDataAsync(
            $"data/places?textQuery={Uri.EscapeDataString(query)}&language=en", "place search", cancellationToken);
        return response.Items("data")
            .Select(place => new DestinationSuggestion(
                place.Text("placeId") ?? string.Empty,
                place.Text("displayName") ?? string.Empty,
                place.Text("formattedAddress") ?? string.Empty))
            .Where(place => place.DestinationId.Length > 0 && place.Name.Length > 0)
            .ToArray();
    }

    public async Task<IReadOnlyList<AirportSuggestion>> FindAirportsAsync(
        string query,
        CancellationToken cancellationToken = default)
    {
        var response = await client.GetDataAsync(
            $"data/flights/airports/?q={Uri.EscapeDataString(query)}", "airport search", cancellationToken);
        return response.Items("data")
            .SelectMany(group => group.Property("airports") is null ? [group] : group.Items("airports"))
            .Select(Map)
            .OfType<AirportSuggestion>()
            .DistinctBy(airport => airport.IataCode)
            .Take(20)
            .ToArray();
    }

    public async Task<AirportSuggestion?> GetAirportAsync(string iataCode, CancellationToken cancellationToken = default)
    {
        if (cache.Airports.TryGetValue(iataCode, out var cached))
        {
            return cached;
        }

        try
        {
            var response = await client.GetDataAsync(
                $"data/flights/airports/iatas/{Uri.EscapeDataString(iataCode)}", "airport lookup", cancellationToken);
            var airport = response.FirstItem("data") is { } item ? Map(item) : null;
            if (airport is not null)
            {
                cache.Airports[iataCode] = airport;
            }

            return airport;
        }
        catch (SupplierRequestException)
        {
            return null;
        }
    }

    private static AirportSuggestion? Map(JsonElement item)
    {
        var airport = item.Property("airport") ?? item;
        var code = airport.Text("iata") ?? airport.Text("iataCode") ?? airport.Text("code");
        return code is null
            ? null
            : new AirportSuggestion(
                code,
                airport.Text("name") ?? code,
                airport.Text("city") ?? string.Empty,
                airport.Text("country") ?? airport.Text("countryCode") ?? string.Empty,
                airport.Text("tz"));
    }
}

/// <summary>Airport reference data barely changes, so it is kept for the life of the process.</summary>
public sealed class AirportCache
{
    internal ConcurrentDictionary<string, AirportSuggestion> Airports { get; } = new(StringComparer.OrdinalIgnoreCase);
}
