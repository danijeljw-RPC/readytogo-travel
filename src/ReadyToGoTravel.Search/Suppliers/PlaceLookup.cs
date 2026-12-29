namespace ReadyToGoTravel.Search.Suppliers;

public sealed record DestinationSuggestion(string DestinationId, string Name, string Region);

public sealed record AirportSuggestion(string IataCode, string Name, string City, string CountryCode, string? TimeZoneId);

public interface IPlaceLookup
{
    Task<IReadOnlyList<DestinationSuggestion>> FindDestinationsAsync(string query, CancellationToken cancellationToken = default);

    Task<IReadOnlyList<AirportSuggestion>> FindAirportsAsync(string query, CancellationToken cancellationToken = default);

    Task<AirportSuggestion?> GetAirportAsync(string iataCode, CancellationToken cancellationToken = default);
}

public static class AirportTimes
{
    /// <summary>
    /// Suppliers quote airport-local times without an offset. Returns the same wall-clock time with
    /// the airport's real offset, or null when the time zone is unknown, so callers never guess.
    /// </summary>
    public static DateTimeOffset? ToOffset(DateTime localTime, string? timeZoneId)
    {
        if (timeZoneId is null || !TimeZoneInfo.TryFindSystemTimeZoneById(timeZoneId, out var zone))
        {
            return null;
        }

        var unspecified = DateTime.SpecifyKind(localTime, DateTimeKind.Unspecified);
        return new DateTimeOffset(unspecified, zone.GetUtcOffset(unspecified));
    }
}
