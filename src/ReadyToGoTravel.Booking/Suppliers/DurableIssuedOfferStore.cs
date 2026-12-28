using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using ReadyToGoTravel.Booking.Persistence;
using ReadyToGoTravel.Search.Offers;

namespace ReadyToGoTravel.Booking.Suppliers;

/// <summary>
/// Keeps offers in PostgreSQL so checkout survives restarts and works across API instances. Each
/// call has its own context because suppliers are searched, and store their offers, in parallel.
/// </summary>
internal sealed class DurableIssuedOfferStore(IServiceScopeFactory scopes) : IIssuedOfferStore
{
    public async Task AddAsync(IReadOnlyCollection<IssuedOffer> offers, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(offers);
        if (offers.Count == 0)
        {
            return;
        }

        await using var scope = scopes.CreateAsyncScope();
        var database = scope.ServiceProvider.GetRequiredService<BookingDbContext>();
        database.SupplierOffers.AddRange(offers.Select(offer => new SupplierOfferRecord
        {
            OfferId = offer.OfferId,
            Payload = JsonSerializer.Serialize(offer),
            ExpiresAt = offer.ExpiresAt.ToUniversalTime(),
        }));
        await database.SaveChangesAsync(cancellationToken);
    }

    public async Task<IssuedOffer?> FindAsync(string offerId, CancellationToken cancellationToken = default)
    {
        await using var scope = scopes.CreateAsyncScope();
        var payload = await scope.ServiceProvider.GetRequiredService<BookingDbContext>().SupplierOffers.AsNoTracking()
            .Where(value => value.OfferId == offerId)
            .Select(value => value.Payload)
            .SingleOrDefaultAsync(cancellationToken);
        return payload is null ? null : JsonSerializer.Deserialize<IssuedOffer>(payload);
    }

    public async Task ReplaceAsync(IssuedOffer offer, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(offer);
        var payload = JsonSerializer.Serialize(offer);
        await using var scope = scopes.CreateAsyncScope();
        await scope.ServiceProvider.GetRequiredService<BookingDbContext>().SupplierOffers.Where(value => value.OfferId == offer.OfferId)
            .ExecuteUpdateAsync(update => update.SetProperty(value => value.Payload, payload), cancellationToken);
    }
}
