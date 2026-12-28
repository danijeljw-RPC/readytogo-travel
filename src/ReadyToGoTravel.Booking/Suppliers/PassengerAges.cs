using ReadyToGoTravel.Booking.Reconciliation;
using ReadyToGoTravel.Search.Contracts;

namespace ReadyToGoTravel.Booking.Suppliers;

/// <summary>Values match the supplier's documented passenger type codes.</summary>
internal enum PassengerType
{
    Adult = 0,
    Child = 1,
    Infant = 2,
}

internal static class PassengerAges
{
    public static int AgeOn(DateOnly dateOfBirth, DateOnly date)
    {
        var age = date.Year - dateOfBirth.Year;
        return dateOfBirth > date.AddYears(-age) ? age - 1 : age;
    }

    public static PassengerType TypeOn(DateOnly dateOfBirth, DateOnly date) => AgeOn(dateOfBirth, date) switch
    {
        < 2 => PassengerType.Infant,
        < 12 => PassengerType.Child,
        _ => PassengerType.Adult,
    };
}

internal static class FlightSegments
{
    public static BookingFlightSegment ToBooking(FlightSegment segment) => new(
        $"{segment.MarketingCarrier}{segment.FlightNumber}-{segment.Origin}-{segment.Destination}-{segment.Departure:yyyyMMdd}",
        segment.MarketingCarrier,
        segment.FlightNumber,
        segment.Origin,
        segment.Destination,
        segment.Departure,
        segment.Arrival);
}
