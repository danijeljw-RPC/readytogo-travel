using System.Net.Mail;
using ReadyToGoTravel.Booking.Checkout;
using ReadyToGoTravel.Booking.Http;
using ReadyToGoTravel.Booking.Providers;
using ReadyToGoTravel.Search.Checkout;
using ReadyToGoTravel.Search.Offers;
using ReadyToGoTravel.Search.SupplierIntegrations.Duffel;

namespace ReadyToGoTravel.Booking.Suppliers;

/// <summary>
/// Checks the details a supplier needs before a payment session starts, so mistakes are reported
/// while the customer can still fix them. Names always come from the accepted checkout.
/// </summary>
internal static class PartyDetailsFactory
{
    public static (BookingPartyDetails? Details, string? ErrorCode) Create(
        CheckoutSession checkout,
        IssuedOffer offer,
        PreparePaymentRequest request,
        DateOnly today)
    {
        if (request.Contact is not { } contact)
        {
            return (null, "booking_contact_required");
        }

        if (!IsName(contact.GivenName) || !IsName(contact.FamilyName) || !IsEmail(contact.Email)
            || !IsDigits(contact.PhoneCountryCode, 1, 3) || !IsDigits(contact.PhoneNumber, 5, 14))
        {
            return (null, "booking_contact_invalid");
        }

        var details = new BookingContact(
            contact.GivenName.Trim(), contact.FamilyName.Trim(), contact.Email.Trim(), contact.PhoneCountryCode, contact.PhoneNumber);
        var travellers = checkout.TravellerSnapshots.Where(value => value.OfferId == offer.OfferId).ToArray();
        var guests = travellers
            .Select(value => new BookingTravellerContext(
                value.TravellerId, value.GivenName, value.FamilyName, value.IsMinor, value.AgeAtTravel))
            .ToArray();
        if (offer.Product == CheckoutOfferProduct.Hotel)
        {
            // Hotels do not need birth dates, so none are asked for.
            return guests.Length > offer.Party.Total || guests.All(value => value.IsMinor)
                ? (null, "traveller_party_mismatch")
                : (new BookingPartyDetails(details, [], guests), null);
        }

        var supplied = request.Passengers ?? [];
        if (supplied.Count == 0)
        {
            return (null, "passenger_details_required");
        }

        if (supplied.Count != travellers.Length
            || supplied.Select(value => value.TravellerId).Distinct().Count() != supplied.Count
            || supplied.Any(value => travellers.All(traveller => traveller.TravellerId != value.TravellerId))
            || supplied.Any(value => !IsValid(value, today)))
        {
            return (null, "passenger_details_invalid");
        }

        // Duffel accepts only M and F. Say so now: after payment it would mean a refund.
        if (offer.Provider == DuffelOptions.ProviderName
            && supplied.Any(value => string.Equals(value.Gender, "X", StringComparison.OrdinalIgnoreCase)))
        {
            return (null, "passenger_gender_unsupported");
        }

        var passengers = supplied.Select(value =>
        {
            var traveller = travellers.Single(candidate => candidate.TravellerId == value.TravellerId);
            return new BookingPassenger(
                value.TravellerId,
                traveller.GivenName,
                traveller.FamilyName,
                value.DateOfBirth,
                value.Gender.ToUpperInvariant(),
                value.Nationality.ToUpperInvariant(),
                value.Title?.ToLowerInvariant());
        }).ToArray();
        var types = passengers.ToLookup(value => PassengerAges.TypeOn(value.DateOfBirth, offer.TravelDate));
        return types[PassengerType.Adult].Count() != offer.Party.Adults
            || types[PassengerType.Child].Count() != offer.Party.ChildAges.Count
            || types[PassengerType.Infant].Count() != offer.Party.Infants
                ? (null, "traveller_party_mismatch")
                : (new BookingPartyDetails(details, passengers, guests), null);
    }

    private static bool IsValid(PassengerDetailsRequest passenger, DateOnly today) =>
        passenger.DateOfBirth <= today
        && passenger.DateOfBirth > today.AddYears(-120)
        && passenger.Gender?.ToUpperInvariant() is "M" or "F" or "X"
        && passenger.Nationality is { Length: 2 } nationality && nationality.All(char.IsAsciiLetter)
        && passenger.Title?.ToLowerInvariant() is null or "mr" or "ms" or "mrs" or "miss" or "dr";

    private static bool IsName(string? value) => value?.Trim() is { Length: > 0 and <= 100 };

    private static bool IsEmail(string? value) =>
        value?.Trim() is { Length: <= 254 } text && MailAddress.TryCreate(text, out var address) && address.Address == text;

    private static bool IsDigits(string? value, int minimum, int maximum) =>
        value is not null && value.Length >= minimum && value.Length <= maximum && value.All(char.IsAsciiDigit);
}
