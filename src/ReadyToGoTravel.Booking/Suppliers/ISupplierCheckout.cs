using ReadyToGoTravel.Booking.Checkout;
using ReadyToGoTravel.Booking.Providers;
using ReadyToGoTravel.Search.Offers;

namespace ReadyToGoTravel.Booking.Suppliers;

/// <summary>What a supplier returned when it held the offer for payment.</summary>
internal sealed record SupplierHold(
    string? PrebookId,
    string? TransactionId,
    string? PaymentSecret,
    decimal Total,
    string Currency,
    string Terms);

/// <summary>Encrypted at rest and erased once the booking is placed, or a day after the hold expires.</summary>
internal sealed record PrebookDetails(string BrowserToken, string? PaymentSecret, BookingPartyDetails Party);

internal sealed record SupplierBookingRequest(
    SupplierPrebook Prebook,
    IssuedOffer Offer,
    BookingPartyDetails Party,
    string IdempotencyKey);

internal interface ISupplierCheckout
{
    string Provider { get; }

    Task<SupplierHold> HoldAsync(IssuedOffer offer, BookingPartyDetails party, CancellationToken cancellationToken);

    Task<BookingProviderExecutionResult> BookAsync(SupplierBookingRequest request, CancellationToken cancellationToken);

    Task<BookingProviderExecutionResult> RetrieveAsync(CheckoutProduct product, string reference, CancellationToken cancellationToken);

    Task<CancellationQuote> QuoteAsync(CheckoutProduct product, string reference, CancellationToken cancellationToken);

    Task<CancellationResult> CancelAsync(CheckoutProduct product, string reference, CancellationToken cancellationToken);
}
