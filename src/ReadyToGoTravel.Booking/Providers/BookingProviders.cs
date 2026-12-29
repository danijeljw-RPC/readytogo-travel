using ReadyToGoTravel.Booking.Bookings;
using ReadyToGoTravel.Booking.Checkout;
using ReadyToGoTravel.Booking.Payments;
using ReadyToGoTravel.Booking.Reconciliation;
using ReadyToGoTravel.Search.Checkout;

namespace ReadyToGoTravel.Booking.Providers;

public enum PaymentProviderStatus
{
    ActionRequired,
    Processing,

    /// <summary>The customer finished the hosted page. The supplier verifies the money when booking.</summary>
    Authorised,
    Captured,
    Failed,
    OutcomeUnknown,
}

public sealed record CustomerPaymentPlan(decimal Amount, string Currency, string CheckoutReference)
{
    public IReadOnlyList<CustomerPaymentComponent> Components { get; init; } = [];

    /// <summary>
    /// Details suppliers need for this booking only. Never stored on the checkout, logged, or
    /// included in idempotency records.
    /// </summary>
    public BookingPartyDetails? Party { get; init; }

    public string? ReturnTo { get; init; }
}

public sealed record CustomerPaymentComponent(CheckoutProduct Product, string OfferId, string ProviderBinding, decimal Amount);

public sealed record BookingContact(
    string GivenName,
    string FamilyName,
    string Email,
    string PhoneCountryCode,
    string PhoneNumber);

public sealed record BookingPassenger(
    Guid TravellerId,
    string GivenName,
    string FamilyName,
    DateOnly DateOfBirth,
    string Gender,
    string Nationality,
    string? Title);

/// <summary>Passengers carry identity details and are only filled in for flights.</summary>
public sealed record BookingPartyDetails(
    BookingContact Contact,
    IReadOnlyList<BookingPassenger> Passengers,
    IReadOnlyList<BookingTravellerContext> Guests);

/// <summary>The supplier's final price or terms differ from what the customer accepted.</summary>
public sealed class SupplierOfferChangedException() : Exception("The supplier offer changed before payment.");

public sealed record HostedPaymentPreparation(
    string PaymentReference,
    string BrowserToken,
    DateTimeOffset BrowserTokenExpiresAt,
    PaymentProviderStatus Status)
{
    /// <summary>Where to send the customer to pay. Null when the client hosts the fixture itself.</summary>
    public Uri? PaymentUrl { get; init; }
}

public sealed record CustomerPaymentStatusResult(
    string PaymentReference,
    PaymentProviderStatus Status,
    string? ProviderReturnReference,
    string? ErrorCode);

public interface ICustomerPaymentProvider
{
    /// <summary>
    /// Prepares a hosted payment session. Repeated calls with the same operation key must return
    /// the same provider payment reference so an abandoned application attempt can resume safely.
    /// </summary>
    Task<HostedPaymentPreparation> PrepareAsync(
        CustomerPaymentPlan plan,
        string operationKey,
        CancellationToken cancellationToken = default);

    Task<CustomerPaymentStatusResult> RetrieveAsync(
        string paymentReference,
        CancellationToken cancellationToken = default);

    Task<CustomerPaymentStatusResult> CompleteReturnAsync(
        string paymentReference,
        string completionReference,
        CancellationToken cancellationToken = default);
}

public sealed record SupplierSettlementPlan(
    string ProviderBinding,
    decimal Amount,
    string Currency,
    string PaymentReference);

public sealed record SupplierSettlementInstruction(
    string InstructionReference,
    string ProviderBinding,
    decimal Amount,
    string Currency);

public interface ISupplierSettlementProvider
{
    Task<SupplierSettlementInstruction> CreateInstructionAsync(
        SupplierSettlementPlan plan,
        CancellationToken cancellationToken = default);
}

public enum BookingProviderStatus
{
    Confirmed,
    Pending,
    Failed,
    Unknown,
}

public sealed record BookingTravellerContext(
    Guid TravellerId,
    string GivenName,
    string FamilyName,
    bool IsMinor,
    int? AgeAtTravel);

public sealed record BookingCommand(
    CheckoutProduct Product,
    string OfferId,
    string ProviderBinding,
    string IdempotencyKey,
    IReadOnlyList<BookingTravellerContext>? Travellers = null,
    string? SettlementInstruction = null,
    string? PaymentReference = null);

public sealed record BookingProviderExecutionResult(
    BookingProviderStatus Status,
    string? ExternalReference,
    string? ErrorCode)
{
    public RetrievedBookingState? RetrievedState { get; init; }
}

public static class BookingProviderErrors
{
    /// <summary>The supplier found no completed payment, so nothing was charged or booked.</summary>
    public const string PaymentNotCompleted = "payment_not_completed";
}

public sealed record CancellationQuote(
    bool CanCancel,
    bool IsEstimate,
    decimal? RefundAmount,
    decimal? CancellationFee,
    string? Currency,
    string? ReasonCode);

public sealed record CancellationResult(bool Completed, decimal? RefundAmount, decimal? CancellationFee, string? Currency);

/// <summary>Customer-requested cancellation. Suppliers without it simply do not register one.</summary>
public interface IBookingCancellationProvider
{
    Task<CancellationQuote> QuoteAsync(string externalReference, CancellationToken cancellationToken = default);

    Task<CancellationResult> CancelAsync(string externalReference, CancellationToken cancellationToken = default);
}

public interface IBookingProvider
{
    Task<BookingProviderExecutionResult> BookAsync(
        BookingCommand command,
        CancellationToken cancellationToken = default);

    Task<BookingProviderExecutionResult> RetrieveAsync(
        string externalReference,
        CancellationToken cancellationToken = default);
}

internal static class CheckoutOfferMapper
{
    internal static ResolvedCheckoutOffer ToResolvedCheckoutOffer(CheckoutOfferResolutionResult resolution)
    {
        ArgumentNullException.ThrowIfNull(resolution);
        if (!resolution.IsSuccess || resolution.Value is null || string.IsNullOrWhiteSpace(resolution.ProviderBinding))
        {
            throw new InvalidOperationException("A successful checkout offer resolution with a provider binding is required.");
        }

        var offer = resolution.Value;
        return new ResolvedCheckoutOffer(
            offer.Product switch
            {
                CheckoutOfferProduct.Hotel => CheckoutProduct.Hotel,
                CheckoutOfferProduct.Flight => CheckoutProduct.Flight,
                _ => throw new InvalidOperationException("Unsupported checkout offer product."),
            },
            offer.OfferId,
            resolution.ProviderBinding,
            offer.ProductDetail,
            offer.MinimumTotal,
            offer.Currency,
            offer.TermsHash,
            offer.Revision,
            offer.ExpiresAt,
            offer.ResolvedAt);
    }

    internal static PaymentProviderResult ToDomainResult(CustomerPaymentStatusResult result) => result.Status switch
    {
        PaymentProviderStatus.ActionRequired => PaymentProviderResult.ActionRequired(result.ProviderReturnReference),
        PaymentProviderStatus.Processing => PaymentProviderResult.Processing(result.ProviderReturnReference),
        PaymentProviderStatus.Authorised =>
            PaymentProviderResult.Authorised(result.ProviderReturnReference ?? result.PaymentReference),
        PaymentProviderStatus.Captured when result.ProviderReturnReference is not null =>
            PaymentProviderResult.Captured(result.ProviderReturnReference),
        PaymentProviderStatus.Captured => PaymentProviderResult.Captured(result.PaymentReference),
        PaymentProviderStatus.Failed => PaymentProviderResult.Failed(result.ErrorCode ?? "payment_failed"),
        PaymentProviderStatus.OutcomeUnknown => PaymentProviderResult.Unknown(result.ProviderReturnReference),
        _ => throw new InvalidOperationException("Unsupported customer payment status."),
    };

    internal static BookingProviderResult ToDomainResult(BookingProviderExecutionResult result) => result.Status switch
    {
        BookingProviderStatus.Confirmed when result.ExternalReference is not null =>
            BookingProviderResult.Confirmed(result.ExternalReference),
        BookingProviderStatus.Confirmed => throw new InvalidOperationException("Confirmed bookings require an external reference."),
        BookingProviderStatus.Pending => BookingProviderResult.Pending(result.ExternalReference),
        BookingProviderStatus.Failed => BookingProviderResult.Failed(result.ErrorCode ?? "booking_failed"),
        BookingProviderStatus.Unknown => BookingProviderResult.Unknown(result.ExternalReference),
        _ => throw new InvalidOperationException("Unsupported booking provider status."),
    };
}
