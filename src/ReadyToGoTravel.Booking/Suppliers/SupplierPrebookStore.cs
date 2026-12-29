using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.EntityFrameworkCore;
using ReadyToGoTravel.Booking.Persistence;

namespace ReadyToGoTravel.Booking.Suppliers;

/// <summary>
/// Reads and writes prebooks without going through the checkout's change tracker, so saving one
/// can never commit half-finished checkout changes.
/// </summary>
internal sealed class SupplierPrebookStore(BookingDbContext database, IDataProtectionProvider protection)
{
    private readonly IDataProtector protector = protection.CreateProtector("ReadyToGoTravel.Booking.SupplierPrebook.v1");

    public static string Hash(string token) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(token)));

    public string Protect(PrebookDetails details) => protector.Protect(JsonSerializer.Serialize(details));

    public PrebookDetails? Details(SupplierPrebook prebook) => prebook.ProtectedDetails is null
        ? null
        : JsonSerializer.Deserialize<PrebookDetails>(protector.Unprotect(prebook.ProtectedDetails));

    public Task<SupplierPrebook?> FindByOperationAsync(string operationKey, CancellationToken cancellationToken) =>
        database.SupplierPrebooks.AsNoTracking()
            .SingleOrDefaultAsync(value => value.OperationKey == operationKey, cancellationToken);

    public Task<SupplierPrebook?> FindByPaymentAsync(string? paymentReference, CancellationToken cancellationToken) =>
        database.SupplierPrebooks.AsNoTracking()
            .SingleOrDefaultAsync(value => value.PaymentReference == paymentReference, cancellationToken);

    public Task<SupplierPrebook?> FindByBookingAsync(string bookingReference, CancellationToken cancellationToken) =>
        database.SupplierPrebooks.AsNoTracking()
            .FirstOrDefaultAsync(value => value.BookingReference == bookingReference, cancellationToken);

    public Task<SupplierPrebook?> FindByTokenAsync(string token, CancellationToken cancellationToken)
    {
        var hash = Hash(token);
        return database.SupplierPrebooks.AsNoTracking()
            .SingleOrDefaultAsync(value => value.BrowserTokenHash == hash, cancellationToken);
    }

    public async Task AddAsync(SupplierPrebook prebook, CancellationToken cancellationToken)
    {
        database.SupplierPrebooks.Add(prebook);
        await database.SaveChangesAsync(cancellationToken);
        database.Entry(prebook).State = EntityState.Detached;
    }

    public Task MarkBookedAsync(Guid id, string bookingReference, CancellationToken cancellationToken) =>
        database.SupplierPrebooks.Where(value => value.Id == id).ExecuteUpdateAsync(
            update => update
                .SetProperty(value => value.Status, SupplierPrebookStatus.Booked)
                .SetProperty(value => value.BookingReference, bookingReference)
                .SetProperty(value => value.ProtectedDetails, (string?)null),
            cancellationToken);

    public Task EraseDetailsAsync(Guid id, CancellationToken cancellationToken) =>
        database.SupplierPrebooks.Where(value => value.Id == id).ExecuteUpdateAsync(
            update => update.SetProperty(value => value.ProtectedDetails, (string?)null), cancellationToken);
}
