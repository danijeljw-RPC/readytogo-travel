namespace ReadyToGoTravel.Booking.Http;

internal sealed record StaffBookingSummary(
    Guid CheckoutId,
    string Status,
    string Summary,
    decimal Total,
    string Currency,
    IReadOnlyList<string> SupplierReferences,
    int ProblemCaseCount,
    DateTimeOffset CreatedAt);

internal sealed record StaffBookingDetail(
    Guid CheckoutId,
    Guid CustomerId,
    Guid TripId,
    string Status,
    decimal Total,
    string Currency,
    DateTimeOffset CreatedAt,
    DateTimeOffset UpdatedAt,
    IReadOnlyList<StaffBookingTraveller> Travellers,
    IReadOnlyList<StaffBookingComponent> Components,
    IReadOnlyList<StaffBookingPayment> Payments,
    IReadOnlyList<StaffProblemCase> ProblemCases);

internal sealed record StaffBookingTraveller(string Name, bool IsMinor);

internal sealed record StaffBookingComponent(
    Guid ComponentBookingId,
    string Product,
    string Detail,
    string Status,
    string Supplier,
    string? SupplierReference,
    string? FailureCode,
    DateTimeOffset? LastCheckedAt,
    IReadOnlyList<StaffBookingChange> Changes);

internal sealed record StaffBookingChange(int Version, DateTimeOffset ObservedAt, string Source, string Severity);

internal sealed record StaffBookingPayment(
    decimal Amount,
    string Currency,
    string Status,
    string PaymentReference,
    string? FailureCode,
    DateTimeOffset CreatedAt);

internal sealed record StaffProblemCase(
    Guid Id,
    string Category,
    string Reason,
    Guid? CheckoutId,
    Guid? ComponentBookingId,
    DateTimeOffset CreatedAt);
