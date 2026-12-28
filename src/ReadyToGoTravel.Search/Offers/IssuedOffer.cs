using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
using ReadyToGoTravel.Search.Capabilities;
using ReadyToGoTravel.Search.Checkout;

namespace ReadyToGoTravel.Search.Offers;

/// <summary>
/// The private supplier context behind one opaque platform offer ID. Clients only ever see
/// <see cref="OfferId"/>; everything else stays server-side.
/// </summary>
public sealed record IssuedOffer(
    string OfferId,
    string Provider,
    SearchEnvironment Environment,
    string PointOfSale,
    CheckoutOfferProduct Product,
    string SupplierOfferId,
    string ProductDetail,
    decimal Total,
    string Currency,
    string Terms,
    string? CarrierCode,
    OfferParty Party,
    DateOnly TravelDate,
    DateTimeOffset IssuedAt,
    DateTimeOffset ExpiresAt)
{
    private const int MaximumDetailLength = 500;

    public string ProviderBinding => $"{Provider}:{OfferId}";

    public string TermsHash => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(Terms)));

    public string Revision => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(
        FormattableString.Invariant($"{Total}|{Currency}|{Terms}"))))[..32];

    public static string NewOfferId() =>
        "off_" + Convert.ToHexString(RandomNumberGenerator.GetBytes(24)).ToLowerInvariant();

    /// <summary>
    /// Expiry in whole seconds. PostgreSQL keeps fewer decimals than .NET, and a stored expiry that
    /// differs by a fraction of a microsecond would look like a changed offer at checkout.
    /// </summary>
    public static DateTimeOffset WholeSecond(DateTimeOffset value)
    {
        var utc = value.ToUniversalTime();
        return utc.AddTicks(-(utc.Ticks % TimeSpan.TicksPerSecond));
    }

    public static string LimitDetail(string value) =>
        value.Length <= MaximumDetailLength ? value : value[..(MaximumDetailLength - 1)] + "…";

    public static bool TryParseBinding(string binding, out string provider, out string offerId)
    {
        var separator = binding.IndexOf(':', StringComparison.Ordinal);
        provider = separator > 0 ? binding[..separator] : string.Empty;
        offerId = separator > 0 ? binding[(separator + 1)..] : string.Empty;
        return provider.Length > 0 && offerId.Length > 0;
    }
}

/// <summary>The party the offer was priced for. Checkout must supply exactly these people.</summary>
public sealed record OfferParty(int Adults, IReadOnlyList<int> ChildAges, int Infants, int Rooms)
{
    public int Total => Adults + ChildAges.Count + Infants;
}

public interface IIssuedOfferStore
{
    Task AddAsync(IReadOnlyCollection<IssuedOffer> offers, CancellationToken cancellationToken = default);

    Task<IssuedOffer?> FindAsync(string offerId, CancellationToken cancellationToken = default);

    Task ReplaceAsync(IssuedOffer offer, CancellationToken cancellationToken = default);
}

/// <summary>Process-local fallback for hosts that do not register durable storage.</summary>
public sealed class InMemoryIssuedOfferStore(TimeProvider timeProvider) : IIssuedOfferStore
{
    private readonly ConcurrentDictionary<string, IssuedOffer> issued = new(StringComparer.Ordinal);

    public Task AddAsync(IReadOnlyCollection<IssuedOffer> offers, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(offers);
        var cutoff = timeProvider.GetUtcNow().AddHours(-1);
        foreach (var expired in issued.Where(value => value.Value.ExpiresAt < cutoff))
        {
            issued.TryRemove(expired.Key, out _);
        }

        foreach (var offer in offers)
        {
            issued[offer.OfferId] = offer;
        }

        return Task.CompletedTask;
    }

    public Task<IssuedOffer?> FindAsync(string offerId, CancellationToken cancellationToken = default) =>
        Task.FromResult(issued.GetValueOrDefault(offerId));

    public Task ReplaceAsync(IssuedOffer offer, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(offer);
        issued[offer.OfferId] = offer;
        return Task.CompletedTask;
    }
}
