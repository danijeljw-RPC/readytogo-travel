using Microsoft.Extensions.Logging;

namespace ReadyToGoTravel.Booking.Suppliers;

/// <summary>Supplier exceptions carry status and error codes only, never traveller details.</summary>
internal static partial class SupplierCheckoutLog
{
    [LoggerMessage(Level = LogLevel.Warning, Message = "The supplier did not hold an offer for payment.")]
    public static partial void SupplierHoldFailed(this ILogger logger, Exception exception);

    [LoggerMessage(Level = LogLevel.Warning, Message = "The supplier did not confirm a booking request.")]
    public static partial void SupplierBookingFailed(this ILogger logger, Exception exception);
}
