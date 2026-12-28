namespace ReadyToGoTravel.Search.Suppliers;

public enum SupplierFailureKind
{
    /// <summary>The supplier refused the request; repeating it unchanged will not help.</summary>
    Rejected,

    /// <summary>The offer, booking or place no longer exists or has expired.</summary>
    NotFound,

    /// <summary>The supplier is already processing the same operation.</summary>
    Conflict,

    /// <summary>The supplier rejected our credentials or entitlement.</summary>
    Unauthorised,

    /// <summary>Timeout, connection failure or supplier-side error. The outcome may be unknown.</summary>
    Unavailable,
}

/// <summary>
/// A supplier call that did not succeed. Messages never include credentials or traveller data; the
/// supplier's own description is kept separately because it can echo what was submitted.
/// </summary>
public sealed class SupplierRequestException(
    string provider,
    string operation,
    SupplierFailureKind kind,
    int? statusCode,
    string? supplierCode,
    string? supplierDescription = null,
    Exception? innerException = null)
    : Exception(
        $"{provider} {operation} failed ({kind}, HTTP {statusCode?.ToString(System.Globalization.CultureInfo.InvariantCulture) ?? "none"}, code {supplierCode ?? "none"}).",
        innerException)
{
    public string Provider { get; } = provider;

    public SupplierFailureKind Kind { get; } = kind;

    public string? SupplierCode { get; } = supplierCode;

    public string? SupplierDescription { get; } = supplierDescription;
}
