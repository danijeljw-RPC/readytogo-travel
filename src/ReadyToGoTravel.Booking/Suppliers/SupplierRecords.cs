using ReadyToGoTravel.Booking.Checkout;

namespace ReadyToGoTravel.Booking.Suppliers;

/// <summary>One search offer, kept server-side until shortly after it expires.</summary>
internal sealed class SupplierOfferRecord
{
    public string OfferId { get; set; } = string.Empty;

    public string Payload { get; set; } = string.Empty;

    public DateTimeOffset ExpiresAt { get; set; }
}

internal enum SupplierPrebookStatus
{
    AwaitingPayment,
    Booked,
}

/// <summary>
/// Links a checkout payment to the supplier's prebook. <see cref="ProtectedDetails"/> is encrypted,
/// holds only what the supplier still needs, and is erased on booking or a day after expiry.
/// </summary>
internal sealed class SupplierPrebook
{
    public Guid Id { get; set; }

    public string OperationKey { get; set; } = string.Empty;

    public string PaymentReference { get; set; } = string.Empty;

    public Guid CheckoutId { get; set; }

    public string OfferId { get; set; } = string.Empty;

    public string Provider { get; set; } = string.Empty;

    public CheckoutProduct Product { get; set; }

    public string? SupplierPrebookId { get; set; }

    public string? SupplierTransactionId { get; set; }

    public string? ProtectedDetails { get; set; }

    public string BrowserTokenHash { get; set; } = string.Empty;

    public string ReturnTo { get; set; } = string.Empty;

    public decimal Amount { get; set; }

    public string Currency { get; set; } = string.Empty;

    public SupplierPrebookStatus Status { get; set; }

    public string? BookingReference { get; set; }

    public DateTimeOffset CreatedAt { get; set; }

    public DateTimeOffset ExpiresAt { get; set; }
}
