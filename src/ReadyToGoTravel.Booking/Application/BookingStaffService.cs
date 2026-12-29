using System.Linq.Expressions;
using Microsoft.EntityFrameworkCore;
using ReadyToGoTravel.Booking.Checkout;
using ReadyToGoTravel.Booking.Http;
using ReadyToGoTravel.Booking.Persistence;

namespace ReadyToGoTravel.Booking.Application;

/// <summary>Read-only booking views for support staff.</summary>
internal sealed class BookingStaffService(BookingDbContext database)
{
    private const int MaximumResults = 50;

    /// <summary>
    /// Finds bookings by an exact checkout, booking or customer ID or supplier reference. Without a
    /// query it lists the most recent. Names are not searchable, so staff cannot browse for people.
    /// </summary>
    public async Task<IReadOnlyList<StaffBookingSummary>> FindAsync(string? query, CancellationToken cancellationToken)
    {
        var text = query?.Trim();
        var checkouts = database.Checkouts.AsNoTracking();
        if (Guid.TryParse(text, out var id))
        {
            checkouts = checkouts.Where(value =>
                value.Id == id || value.CustomerId == id || value.Components.Any(component => component.Id == id));
        }
        else if (!string.IsNullOrEmpty(text))
        {
            checkouts = checkouts.Where(value =>
                value.Components.Any(component => component.ProviderBookingReference == text));
        }

        var found = await checkouts
            .Include(value => value.Components)
            .Include(value => value.Revisions).ThenInclude(value => value.Components)
            .Include(value => value.RecoveryCases)
            .OrderByDescending(value => value.CreatedAt)
            .Take(MaximumResults)
            .AsSplitQuery()
            .ToArrayAsync(cancellationToken);
        return found.Select(value => new StaffBookingSummary(
            value.Id,
            value.Status.ToString(),
            string.Join(" + ", value.CurrentRevision.Components.Select(component => component.ProductDetail)),
            value.CurrentRevision.Total,
            value.CurrentRevision.TransactionCurrency,
            value.Components.Select(component => component.ProviderBookingReference).OfType<string>().ToArray(),
            value.RecoveryCases.Count,
            value.CreatedAt)).ToArray();
    }

    public async Task<StaffBookingDetail?> GetAsync(Guid checkoutId, CancellationToken cancellationToken)
    {
        var checkout = await database.Checkouts.AsNoTracking()
            .Include(value => value.Components)
            .Include(value => value.Revisions).ThenInclude(value => value.Components)
            .Include(value => value.TravellerSnapshots)
            .Include(value => value.PaymentAttempts)
            .AsSplitQuery()
            .SingleOrDefaultAsync(value => value.Id == checkoutId, cancellationToken);
        if (checkout is null)
        {
            return null;
        }

        var componentIds = checkout.Components.Select(value => value.Id).ToArray();
        var versions = await database.BookingVersions.AsNoTracking()
            .Where(value => componentIds.Contains(value.ComponentBookingId))
            .Select(value => new { value.ComponentBookingId, value.VersionNumber, value.ObservedAt, value.Source, value.Severity })
            .ToArrayAsync(cancellationToken);
        var details = checkout.CurrentRevision.Components.ToDictionary(value => value.OfferId, StringComparer.Ordinal);
        return new StaffBookingDetail(
            checkout.Id,
            checkout.CustomerId,
            checkout.TripId,
            checkout.Status.ToString(),
            checkout.CurrentRevision.Total,
            checkout.CurrentRevision.TransactionCurrency,
            checkout.CreatedAt,
            checkout.UpdatedAt,
            checkout.TravellerSnapshots.DistinctBy(value => value.TravellerId)
                .Select(value => new StaffBookingTraveller($"{value.GivenName} {value.FamilyName}", value.IsMinor)).ToArray(),
            checkout.Components.Select(value => new StaffBookingComponent(
                value.Id,
                value.Product.ToString(),
                details.GetValueOrDefault(value.OfferId)?.ProductDetail ?? string.Empty,
                value.Status.ToString(),
                value.ProviderBinding.Split(':', 2)[0],
                value.ProviderBookingReference,
                value.FailureCode,
                value.LastReconciledAt,
                versions.Where(version => version.ComponentBookingId == value.Id)
                    .OrderByDescending(version => version.VersionNumber)
                    .Select(version => new StaffBookingChange(
                        version.VersionNumber, version.ObservedAt, version.Source, version.Severity)).ToArray())).ToArray(),
            checkout.PaymentAttempts.OrderBy(value => value.CreatedAt).Select(value => new StaffBookingPayment(
                value.Amount, value.Currency, value.Status.ToString(), value.ProviderPaymentReference, value.FailureCode, value.CreatedAt)).ToArray(),
            await CasesAsync(value => value.Id == checkoutId, cancellationToken));
    }

    public Task<IReadOnlyList<StaffProblemCase>> ListProblemCasesAsync(CancellationToken cancellationToken) =>
        CasesAsync(null, cancellationToken);

    /// <summary>Checkout problems and later supplier-check problems, newest first.</summary>
    private async Task<IReadOnlyList<StaffProblemCase>> CasesAsync(
        Expression<Func<CheckoutSession, bool>>? filter,
        CancellationToken cancellationToken)
    {
        var checkouts = filter is null
            ? database.Checkouts.AsNoTracking()
            : database.Checkouts.AsNoTracking().Where(filter);
        var recovery = await checkouts
            .SelectMany(value => value.RecoveryCases, (checkout, item) => new { checkout.Id, Case = item })
            .OrderByDescending(value => value.Case.CreatedAt)
            .Take(MaximumResults)
            .Select(value => new StaffProblemCase(
                value.Case.Id, "Checkout", value.Case.Reason, value.Id, value.Case.ComponentBookingId, value.Case.CreatedAt))
            .ToArrayAsync(cancellationToken);
        var components = checkouts.SelectMany(value => value.Components, (checkout, item) => new { CheckoutId = checkout.Id, item.Id });
        var linked = await (
                from item in database.OperationalCases.AsNoTracking()
                join component in components on item.ComponentBookingId equals (Guid?)component.Id
                orderby item.CreatedAt descending
                select new StaffProblemCase(
                    item.Id, item.Category, item.Reason, component.CheckoutId, item.ComponentBookingId, item.CreatedAt))
            .Take(MaximumResults)
            .ToArrayAsync(cancellationToken);
        var unlinked = filter is not null
            ? []
            : await database.OperationalCases.AsNoTracking()
                .Where(value => value.ComponentBookingId == null)
                .OrderByDescending(value => value.CreatedAt)
                .Take(MaximumResults)
                .Select(value => new StaffProblemCase(value.Id, value.Category, value.Reason, null, null, value.CreatedAt))
                .ToArrayAsync(cancellationToken);
        return recovery.Concat(linked).Concat(unlinked)
            .OrderByDescending(value => value.CreatedAt)
            .Take(MaximumResults)
            .ToArray();
    }
}
