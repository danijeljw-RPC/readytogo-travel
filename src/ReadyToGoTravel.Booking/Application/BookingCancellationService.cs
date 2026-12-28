using Microsoft.AspNetCore.Http;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using ReadyToGoTravel.Booking.Bookings;
using ReadyToGoTravel.Booking.Checkout;
using ReadyToGoTravel.Booking.Http;
using ReadyToGoTravel.Booking.Idempotency;
using ReadyToGoTravel.Booking.Persistence;
using ReadyToGoTravel.Booking.Providers;
using ReadyToGoTravel.Booking.Reconciliation;
using ReadyToGoTravel.Consumer.Application;
using ReadyToGoTravel.Search.Suppliers;

namespace ReadyToGoTravel.Booking.Application;

internal sealed record CancellationQuoteResult(int StatusCode, CancellationQuoteResponse? Value, string? ErrorCode);

/// <summary>Customer-requested cancellation: quote first, then cancel only at the quoted refund.</summary>
internal sealed class BookingCancellationService(
    BookingDbContext database,
    IConsumerBookingContext consumerContext,
    IIdempotencyService idempotency,
    IReconciliationScheduler reconciliation,
    IServiceProvider services,
    TimeProvider timeProvider)
{
    public async Task<CancellationQuoteResult> QuoteAsync(
        string subject,
        Guid checkoutId,
        Guid componentId,
        CancellationToken cancellationToken)
    {
        var (_, component) = await FindAsync(subject, checkoutId, componentId, cancellationToken);
        if (component is null)
        {
            return new CancellationQuoteResult(StatusCodes.Status404NotFound, null, "booking_not_found");
        }

        if (services.GetService<IBookingCancellationProvider>() is not { } provider)
        {
            return new CancellationQuoteResult(
                StatusCodes.Status503ServiceUnavailable, null, "cancellation_capability_unavailable");
        }

        if (component.Status != ComponentBookingStatus.Confirmed || component.ProviderBookingReference is null)
        {
            return new CancellationQuoteResult(
                StatusCodes.Status200OK,
                new CancellationQuoteResponse(false, false, null, null, null, "booking_not_cancellable"),
                null);
        }

        try
        {
            var quote = await provider.QuoteAsync(component.ProviderBookingReference, cancellationToken);
            return new CancellationQuoteResult(
                StatusCodes.Status200OK,
                new CancellationQuoteResponse(
                    quote.CanCancel, quote.IsEstimate, quote.RefundAmount, quote.CancellationFee, quote.Currency, quote.ReasonCode),
                null);
        }
        catch (SupplierRequestException)
        {
            return new CancellationQuoteResult(StatusCodes.Status502BadGateway, null, "supplier_unavailable");
        }
    }

    public async Task<CheckoutServiceResult> CancelAsync(
        string subject,
        Guid checkoutId,
        Guid componentId,
        CancelBookingRequest request,
        string idempotencyKey,
        CancellationToken cancellationToken)
    {
        var (checkout, component) = await FindAsync(subject, checkoutId, componentId, cancellationToken);
        if (checkout is null || component is null)
        {
            return new CheckoutServiceResult(StatusCodes.Status404NotFound, null, "booking_not_found");
        }

        if (services.GetService<IBookingCancellationProvider>() is not { } provider)
        {
            return new CheckoutServiceResult(
                StatusCodes.Status503ServiceUnavailable, null, "cancellation_capability_unavailable");
        }

        var response = await idempotency.ExecuteAsync(
            checkout.CustomerId,
            $"component-cancellation:{component.Id:N}",
            idempotencyKey,
            IdempotencyFingerprint.Create(request),
            IdempotentResponse.InProgress(
                StatusCodes.Status202Accepted,
                new CheckoutStoredResponse(CheckoutResponseMapper.Map(checkout), null)),
            async actionCancellationToken =>
            {
                if (component.Status == ComponentBookingStatus.Cancelled)
                {
                    return Completed(StatusCodes.Status200OK, checkout, null);
                }

                if (component.Status != ComponentBookingStatus.Confirmed || component.ProviderBookingReference is not { } reference)
                {
                    return Released(StatusCodes.Status409Conflict, checkout, "booking_not_cancellable");
                }

                try
                {
                    var quote = await provider.QuoteAsync(reference, actionCancellationToken);
                    if (!quote.CanCancel)
                    {
                        return Released(StatusCodes.Status409Conflict, checkout, quote.ReasonCode ?? "booking_not_cancellable");
                    }

                    if (quote.RefundAmount != request.AcceptedRefundAmount)
                    {
                        return Released(StatusCodes.Status409Conflict, checkout, "cancellation_quote_changed");
                    }

                    // From here the supplier may act, so a disconnecting client must not interrupt it.
                    var result = await provider.CancelAsync(reference, CancellationToken.None);
                    if (result.Completed)
                    {
                        checkout.RecordCustomerCancellation(component.Id, timeProvider);
                        await database.SaveChangesAsync(CancellationToken.None);
                        return Completed(StatusCodes.Status200OK, checkout, null);
                    }

                    await CheckSoonAsync(checkout, component);
                    return Completed(StatusCodes.Status202Accepted, checkout, null);
                }
                catch (SupplierRequestException)
                {
                    await CheckSoonAsync(checkout, component);
                    return Released(StatusCodes.Status502BadGateway, checkout, "supplier_unavailable");
                }
            },
            cancellationToken);
        return response.Outcome == IdempotencyOutcome.Conflict || response.Value is null
            ? new CheckoutServiceResult(StatusCodes.Status409Conflict, null, "idempotency_conflict")
            : new CheckoutServiceResult(response.StatusCode, response.Value.Value, response.Value.ErrorCode);
    }

    private Task CheckSoonAsync(CheckoutSession checkout, ComponentBooking component) =>
        reconciliation.EnqueueImmediateAsync(
            component.Id, "CustomerCancellation", $"checkout:{checkout.Id:N}", CancellationToken.None);

    private async Task<(CheckoutSession? Checkout, ComponentBooking? Component)> FindAsync(
        string subject,
        Guid checkoutId,
        Guid componentId,
        CancellationToken cancellationToken)
    {
        var customerId = await consumerContext.ResolveCustomerIdAsync(subject, cancellationToken);
        var checkout = customerId is null
            ? null
            : await database.Checkouts
                .Include(value => value.Revisions).ThenInclude(value => value.Components)
                .Include(value => value.TravellerSnapshots)
                .Include(value => value.Components)
                .Include(value => value.PaymentAttempts)
                .Include(value => value.RecoveryCases)
                .SingleOrDefaultAsync(value => value.Id == checkoutId && value.CustomerId == customerId, cancellationToken);
        return (checkout, checkout?.Components.SingleOrDefault(value => value.Id == componentId));
    }

    private static IdempotentResponse<CheckoutStoredResponse> Completed(int statusCode, CheckoutSession checkout, string? errorCode) =>
        IdempotentResponse.Completed(statusCode, new CheckoutStoredResponse(CheckoutResponseMapper.Map(checkout), errorCode));

    private static IdempotentResponse<CheckoutStoredResponse> Released(int statusCode, CheckoutSession checkout, string errorCode) =>
        IdempotentResponse.Released(statusCode, new CheckoutStoredResponse(CheckoutResponseMapper.Map(checkout), errorCode));
}
