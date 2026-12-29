using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using ReadyToGoTravel.Booking.Application;
using ReadyToGoTravel.Booking.Persistence;

namespace ReadyToGoTravel.Booking.Suppliers;

/// <summary>
/// Finishes bookings for customers who paid but closed the page before returning, and erases
/// supplier offers and personal details once they are no longer needed.
/// </summary>
internal sealed partial class SupplierCheckoutSweeper(
    IServiceScopeFactory scopes,
    TimeProvider timeProvider,
    ILogger<SupplierCheckoutSweeper> logger) : BackgroundService
{
    private static readonly TimeSpan Interval = TimeSpan.FromMinutes(1);
    private static readonly TimeSpan ReturnGrace = TimeSpan.FromMinutes(3);
    private static readonly TimeSpan LatePaymentWindow = TimeSpan.FromMinutes(15);
    private static readonly TimeSpan DetailRetention = TimeSpan.FromDays(1);

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(Interval, timeProvider);
        while (await timer.WaitForNextTickAsync(stoppingToken))
        {
            try
            {
                await SweepAsync(stoppingToken);
            }
            catch (Exception exception) when (exception is not OperationCanceledException)
            {
                SweepFailed(logger, exception);
            }
        }
    }

    internal async Task SweepAsync(CancellationToken cancellationToken)
    {
        var now = timeProvider.GetUtcNow().ToUniversalTime();
        var paidBefore = now - ReturnGrace;
        var openAfter = now - LatePaymentWindow;
        await using var scope = scopes.CreateAsyncScope();
        var database = scope.ServiceProvider.GetRequiredService<BookingDbContext>();
        var waiting = await database.SupplierPrebooks.AsNoTracking()
            .Where(value => value.Status == SupplierPrebookStatus.AwaitingPayment
                && value.ProtectedDetails != null
                && value.SupplierTransactionId != null
                && value.CreatedAt <= paidBefore
                && value.ExpiresAt >= openAfter)
            .OrderBy(value => value.ExpiresAt)
            .Select(value => new { value.CheckoutId, value.PaymentReference })
            .Take(50)
            .ToArrayAsync(cancellationToken);
        foreach (var prebook in waiting)
        {
            await using var workScope = scopes.CreateAsyncScope();
            try
            {
                await workScope.ServiceProvider.GetRequiredService<CheckoutService>().CompleteHostedPaymentAsync(
                    prebook.CheckoutId, prebook.PaymentReference, "recovery-sweep", cancellationToken);
            }
            catch (Exception exception) when (exception is not OperationCanceledException)
            {
                CompletionFailed(logger, exception, prebook.CheckoutId);
            }
        }

        var cutoff = now - DetailRetention;
        await database.SupplierPrebooks
            .Where(value => value.ExpiresAt < cutoff && value.ProtectedDetails != null)
            .ExecuteUpdateAsync(
                update => update.SetProperty(value => value.ProtectedDetails, (string?)null), cancellationToken);
        await database.SupplierOffers
            .Where(value => value.ExpiresAt < cutoff)
            .ExecuteDeleteAsync(cancellationToken);
    }

    [LoggerMessage(Level = LogLevel.Error, Message = "The supplier checkout sweep failed.")]
    private static partial void SweepFailed(ILogger logger, Exception exception);

    [LoggerMessage(Level = LogLevel.Error, Message = "Checkout {CheckoutId} could not be completed by the sweep.")]
    private static partial void CompletionFailed(ILogger logger, Exception exception, Guid checkoutId);
}
