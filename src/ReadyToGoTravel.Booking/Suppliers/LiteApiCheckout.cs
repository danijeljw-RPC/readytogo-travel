using System.Globalization;
using System.Text.Json;
using Microsoft.Extensions.Logging;
using ReadyToGoTravel.Booking.Checkout;
using ReadyToGoTravel.Booking.Providers;
using ReadyToGoTravel.Booking.Reconciliation;
using ReadyToGoTravel.Search.Checkout;
using ReadyToGoTravel.Search.Offers;
using ReadyToGoTravel.Search.SupplierIntegrations.LiteApi;
using ReadyToGoTravel.Search.Suppliers;

namespace ReadyToGoTravel.Booking.Suppliers;

internal sealed class LiteApiCheckout(
    LiteApiClient client,
    IPlaceLookup places,
    TimeProvider timeProvider,
    ILogger<LiteApiCheckout> logger) : ISupplierCheckout
{
    private const string PaymentNotCompletedCode = "2014";
    private const string DuplicateClientReferenceCode = "4005";

    public string Provider => LiteApiOptions.ProviderName;

    public Task<SupplierHold> HoldAsync(IssuedOffer offer, BookingPartyDetails party, CancellationToken cancellationToken) =>
        offer.Product == CheckoutOfferProduct.Hotel
            ? HoldHotelAsync(offer, cancellationToken)
            : HoldFlightAsync(offer, party, cancellationToken);

    private async Task<SupplierHold> HoldHotelAsync(IssuedOffer offer, CancellationToken cancellationToken)
    {
        var response = await client.PostBookingAsync(
            "rates/prebook", new { offerId = offer.SupplierOfferId, usePaymentSdk = true }, "hotel prebook", cancellationToken);
        var data = response.Property("data") ?? throw Incomplete("hotel prebook");
        var rates = data.Items("roomTypes").SelectMany(room => room.Items("rates")).ToArray();
        var currency = data.Text("currency") ?? offer.Currency;
        var refundable = rates.Length > 0
            && rates.All(rate => rate.Text("cancellationPolicies", "refundableTag") == "RFN");
        DateTimeOffset? freeUntil = refundable
            ? rates.Select(rate => rate.Items("cancellationPolicies", "cancelPolicyInfos")
                    .Select(policy => policy.Instant("cancelTime")).Min())
                .Min()
            : null;
        var payAtProperty = rates.SelectMany(rate => rate.Items("retailRate", "taxesAndFees"))
            .Where(charge => charge.Flag("included") == false)
            .Sum(charge => charge.Number("amount") ?? 0m);
        var board = rates.Length > 0 ? rates[0].Text("boardName") ?? "Room only" : "Room only";
        return new SupplierHold(
            data.Text("prebookId") ?? throw Incomplete("hotel prebook"),
            data.Text("transactionId") ?? throw Incomplete("hotel prebook"),
            data.Text("secretKey") ?? throw Incomplete("hotel prebook"),
            data.Number("price") ?? throw Incomplete("hotel prebook"),
            currency,
            LiteApiTerms.Hotel(refundable, freeUntil, board, payAtProperty, currency));
    }

    private async Task<SupplierHold> HoldFlightAsync(
        IssuedOffer offer,
        BookingPartyDetails party,
        CancellationToken cancellationToken)
    {
        var response = await client.PostDataAsync(
            "flights/prebooks",
            new
            {
                offerId = offer.SupplierOfferId,
                usePaymentSdk = true,
                contact = new
                {
                    firstName = party.Contact.GivenName,
                    lastName = party.Contact.FamilyName,
                    email = party.Contact.Email,
                    phoneCountryCode = party.Contact.PhoneCountryCode,
                    phoneNumber = party.Contact.PhoneNumber,
                },
                passengers = party.Passengers.Select(passenger => new
                {
                    passengerType = (int)PassengerAges.TypeOn(passenger.DateOfBirth, offer.TravelDate),
                    firstName = passenger.GivenName,
                    lastName = passenger.FamilyName,
                    birthday = passenger.DateOfBirth.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture),
                    gender = passenger.Gender,
                    nationality = passenger.Nationality,
                }).ToArray(),
            },
            "flight prebook",
            cancellationToken);
        var data = response.FirstItem("data") ?? throw Incomplete("flight prebook");
        // Fare wording is only published on the search offer, so a changed fare shows up as price.
        return new SupplierHold(
            data.Text("prebookId") ?? throw Incomplete("flight prebook"),
            data.Text("transactionId") ?? throw Incomplete("flight prebook"),
            data.Text("secretKey") ?? throw Incomplete("flight prebook"),
            data.Number("price") ?? throw Incomplete("flight prebook"),
            data.Text("currency") ?? offer.Currency,
            offer.Terms);
    }

    public async Task<BookingProviderExecutionResult> BookAsync(
        SupplierBookingRequest request,
        CancellationToken cancellationToken)
    {
        var hotel = request.Offer.Product == CheckoutOfferProduct.Hotel;
        try
        {
            return hotel
                ? await BookHotelAsync(request, cancellationToken)
                : await BookFlightAsync(request, cancellationToken);
        }
        catch (SupplierRequestException exception) when (exception.SupplierCode == PaymentNotCompletedCode)
        {
            return new BookingProviderExecutionResult(
                BookingProviderStatus.Failed, null, BookingProviderErrors.PaymentNotCompleted);
        }
        catch (SupplierRequestException exception) when (
            hotel && (exception.SupplierCode == DuplicateClientReferenceCode
                || exception.Kind is SupplierFailureKind.Unavailable or SupplierFailureKind.Conflict))
        {
            logger.SupplierBookingFailed(exception);
            // The outcome is unknown, so ask whether our reference was booked instead of rebooking.
            return await FindHotelByReferenceAsync(request.IdempotencyKey, cancellationToken);
        }
        catch (SupplierRequestException exception) when (
            exception.Kind is SupplierFailureKind.Rejected or SupplierFailureKind.NotFound)
        {
            logger.SupplierBookingFailed(exception);
            return new BookingProviderExecutionResult(BookingProviderStatus.Failed, null, "supplier_declined_booking");
        }
        catch (SupplierRequestException exception)
        {
            logger.SupplierBookingFailed(exception);
            return new BookingProviderExecutionResult(BookingProviderStatus.Unknown, null, "booking_outcome_unknown");
        }
    }

    private async Task<BookingProviderExecutionResult> BookHotelAsync(
        SupplierBookingRequest request,
        CancellationToken cancellationToken)
    {
        var contact = request.Party.Contact;
        var guests = request.Party.Guests.Where(guest => !guest.IsMinor).ToArray();
        var rooms = Math.Max(1, Math.Min(request.Offer.Party.Rooms, request.Offer.Party.Adults));
        var response = await client.PostBookingAsync(
            "rates/book",
            new
            {
                prebookId = request.Prebook.SupplierPrebookId,
                clientReference = request.IdempotencyKey,
                holder = new
                {
                    firstName = contact.GivenName,
                    lastName = contact.FamilyName,
                    email = contact.Email,
                    phone = $"+{contact.PhoneCountryCode}{contact.PhoneNumber}",
                },
                guests = Enumerable.Range(0, rooms).Select(room => new
                {
                    occupancyNumber = room + 1,
                    firstName = guests[room % guests.Length].GivenName,
                    lastName = guests[room % guests.Length].FamilyName,
                    email = contact.Email,
                }).ToArray(),
                payment = new { method = "TRANSACTION_ID", transactionId = request.Prebook.SupplierTransactionId },
            },
            "hotel booking",
            cancellationToken);
        return MapHotel(response.Property("data") ?? throw Incomplete("hotel booking"));
    }

    private async Task<BookingProviderExecutionResult> BookFlightAsync(
        SupplierBookingRequest request,
        CancellationToken cancellationToken)
    {
        var body = new
        {
            prebookId = request.Prebook.SupplierPrebookId,
            payment = new { method = "TRANSACTION_ID", transactionId = request.Prebook.SupplierTransactionId },
        };
        JsonElement response;
        try
        {
            response = await client.PostDataAsync("flights/bookings/", body, "flight booking", cancellationToken);
        }
        catch (SupplierRequestException exception) when (exception.Kind == SupplierFailureKind.Unavailable)
        {
            // Documented as idempotent per prebook: a repeat returns the existing booking.
            response = await client.PostDataAsync("flights/bookings/", body, "flight booking", cancellationToken);
        }

        return await MapFlightAsync(FlightBooking(response, "flight booking"), cancellationToken);
    }

    public async Task<BookingProviderExecutionResult> RetrieveAsync(
        CheckoutProduct product,
        string reference,
        CancellationToken cancellationToken)
    {
        if (product == CheckoutProduct.Hotel)
        {
            var hotel = await client.GetBookingAsync(
                $"bookings/{Uri.EscapeDataString(reference)}", "hotel retrieval", cancellationToken);
            return MapHotel(hotel.Property("data") ?? throw Incomplete("hotel retrieval"));
        }

        return await MapFlightAsync(await GetFlightAsync(reference, cancellationToken), cancellationToken);
    }

    public async Task<CancellationQuote> QuoteAsync(
        CheckoutProduct product,
        string reference,
        CancellationToken cancellationToken)
    {
        if (product == CheckoutProduct.Hotel)
        {
            var response = await client.GetBookingAsync(
                $"bookings/{Uri.EscapeDataString(reference)}", "hotel retrieval", cancellationToken);
            return QuoteHotel(response.Property("data") ?? throw Incomplete("hotel retrieval"));
        }

        try
        {
            var response = await client.GetDataAsync(
                $"flights/bookings/{Uri.EscapeDataString(reference)}/cancellations", "flight cancellation quote", cancellationToken);
            var quote = response.FirstItem("data") ?? throw Incomplete("flight cancellation quote");
            return new CancellationQuote(
                true,
                quote.Text("confidence") != "confirmed",
                quote.Number("refund", "display", "amount"),
                quote.Number("penalty", "display", "amount"),
                quote.Text("refund", "display", "currency") ?? quote.Text("penalty", "display", "currency"),
                null);
        }
        catch (SupplierRequestException exception) when (exception.Kind == SupplierFailureKind.Conflict)
        {
            return new CancellationQuote(false, false, null, null, null, "booking_not_cancellable_yet");
        }
    }

    private CancellationQuote QuoteHotel(JsonElement data)
    {
        var status = data.Text("status") ?? string.Empty;
        var price = data.Number("price");
        if (!status.StartsWith("CONFIRMED", StringComparison.OrdinalIgnoreCase) || price is null)
        {
            return new CancellationQuote(false, false, null, null, null, "booking_not_cancellable");
        }

        var policies = data.Property("cancellationPolicies");
        var now = timeProvider.GetUtcNow();
        decimal? fee = policies?.Text("refundableTag") == "RFN"
            ? policies.Value.Items("cancelPolicyInfos")
                .Where(policy => policy.Instant("cancelTime") <= now)
                .OrderBy(policy => policy.Instant("cancelTime"))
                .Select(policy => policy.Number("amount") ?? price.Value)
                .LastOrDefault()
            : price;
        var charged = Math.Clamp(fee ?? 0m, 0m, price.Value);
        return new CancellationQuote(true, false, price.Value - charged, charged, data.Text("currency"), null);
    }

    public async Task<CancellationResult> CancelAsync(
        CheckoutProduct product,
        string reference,
        CancellationToken cancellationToken)
    {
        if (product == CheckoutProduct.Hotel)
        {
            var response = await client.PutBookingAsync(
                $"bookings/{Uri.EscapeDataString(reference)}", "hotel cancellation", cancellationToken);
            var data = response.Property("data") ?? throw Incomplete("hotel cancellation");
            return new CancellationResult(
                IsCancelled(data.Text("status")),
                data.Number("refund_amount"),
                data.Number("cancellation_fee"),
                data.Text("currency"));
        }

        await client.PostDataAsync(
            $"flights/bookings/{Uri.EscapeDataString(reference)}/cancellations", new { }, "flight cancellation", cancellationToken);
        var booking = await GetFlightAsync(reference, cancellationToken);
        // The airline sets the final refund later, so no amount is promised here.
        return new CancellationResult(IsCancelled(booking.Text("status")), null, null, booking.Text("pricing", "currency"));
    }

    private async Task<BookingProviderExecutionResult> FindHotelByReferenceAsync(
        string clientReference,
        CancellationToken cancellationToken)
    {
        try
        {
            var response = await client.GetBookingAsync(
                $"bookings?clientReference={Uri.EscapeDataString(clientReference)}", "hotel lookup", cancellationToken);
            var reference = response.FirstItem("data")?.Text("bookingId");
            return reference is null
                ? new BookingProviderExecutionResult(BookingProviderStatus.Unknown, null, "booking_outcome_unknown")
                : await RetrieveAsync(CheckoutProduct.Hotel, reference, cancellationToken);
        }
        catch (SupplierRequestException)
        {
            return new BookingProviderExecutionResult(BookingProviderStatus.Unknown, null, "booking_outcome_unknown");
        }
    }

    private async Task<JsonElement> GetFlightAsync(string reference, CancellationToken cancellationToken) =>
        FlightBooking(
            await client.GetDataAsync(
                $"flights/bookings/{Uri.EscapeDataString(reference)}", "flight retrieval", cancellationToken),
            "flight retrieval");

    private static JsonElement FlightBooking(JsonElement response, string operation)
    {
        var data = response.FirstItem("data") ?? throw Incomplete(operation);
        return data.Property("booking") ?? data;
    }

    private static BookingProviderExecutionResult MapHotel(JsonElement data)
    {
        var reference = data.Text("bookingId") ?? throw Incomplete("hotel booking");
        var rooms = data.Items("bookedRooms").ToArray();
        var status = MapStatus(data.Text("status"));
        var checkIn = ParseDate(data.Text("checkin"));
        var checkOut = ParseDate(data.Text("checkout"));
        var roomNames = string.Join(" + ", rooms.Select(room => room.Text("roomType", "name")).OfType<string>().Distinct());
        var state = checkIn is null || checkOut is null
            ? null
            : new RetrievedBookingState(
                CheckoutProduct.Hotel,
                status,
                data.Text("hotelConfirmationCode") ?? reference,
                new RetrievedHotelStay(
                    data.Text("hotel", "name") ?? data.Text("hotelName") ?? "Accommodation",
                    checkIn.Value,
                    checkOut.Value,
                    roomNames.Length == 0 ? "Room" : roomNames,
                    rooms.Select(room => room.Text("boardName")).OfType<string>().Distinct().ToArray(),
                    data.Text("cancellationPolicies", "refundableTag") == "RFN" ? "Refundable under policy" : "Non-refundable"),
                [],
                data.Number("price") ?? data.Number("sellingPrice"),
                data.Text("currency"),
                null);
        return Execution(reference, status, state);
    }

    private async Task<BookingProviderExecutionResult> MapFlightAsync(JsonElement booking, CancellationToken cancellationToken)
    {
        var reference = booking.Text("bookingId") ?? throw Incomplete("flight booking");
        var status = MapStatus(booking.Text("status"));
        var supplierSegments = booking.Items("journey", "segments").ToArray();
        var zones = new Dictionary<string, string?>(StringComparer.Ordinal);
        foreach (var code in supplierSegments
                     .SelectMany(segment => new[] { segment.Text("originCode"), segment.Text("destinationCode") })
                     .OfType<string>().Distinct())
        {
            zones[code] = (await places.GetAirportAsync(code, cancellationToken))?.TimeZoneId;
        }

        var segments = supplierSegments
            .Select(segment => LiteApiFlightSearchProvider.MapSegment(segment, code => zones.GetValueOrDefault(code)))
            .ToArray();
        var state = segments.Length == 0 || segments.Any(segment => segment is null)
            ? null
            : new RetrievedBookingState(
                CheckoutProduct.Flight,
                status,
                booking.Text("pnr") ?? booking.Text("bookingRef") ?? reference,
                null,
                segments.Select(segment => FlightSegments.ToBooking(segment!)).ToArray(),
                booking.Number("pricing", "totalAmount"),
                booking.Text("pricing", "currency"),
                null);
        return Execution(reference, status, state);
    }

    private static BookingProviderExecutionResult Execution(
        string reference,
        RetrievedBookingStatus status,
        RetrievedBookingState? state) => new(
        status switch
        {
            RetrievedBookingStatus.Confirmed or RetrievedBookingStatus.Completed => BookingProviderStatus.Confirmed,
            RetrievedBookingStatus.Pending => BookingProviderStatus.Pending,
            _ => BookingProviderStatus.Failed,
        },
        reference,
        status is RetrievedBookingStatus.Cancelled or RetrievedBookingStatus.Failed ? "supplier_booking_not_active" : null)
        {
            RetrievedState = state,
        };

    private static RetrievedBookingStatus MapStatus(string? status) => status?.ToUpperInvariant() switch
    {
        "CONFIRMED" => RetrievedBookingStatus.Confirmed,
        "CREATED" or "PENDING" or "PENDING_CONFIRMATION" => RetrievedBookingStatus.Pending,
        { } value when IsCancelled(value) => RetrievedBookingStatus.Cancelled,
        "FAILED" or "REJECTED" => RetrievedBookingStatus.Failed,
        // An unfamiliar status must never read as confirmed, or as failed and refundable.
        _ => RetrievedBookingStatus.Pending,
    };

    private static bool IsCancelled(string? status) =>
        status?.StartsWith("CANCELLED", StringComparison.OrdinalIgnoreCase) == true;

    private static DateOnly? ParseDate(string? value) =>
        DateTime.TryParse(value, CultureInfo.InvariantCulture, DateTimeStyles.None, out var date) ? DateOnly.FromDateTime(date) : null;

    private static SupplierRequestException Incomplete(string operation) =>
        new(LiteApiOptions.ProviderName, operation, SupplierFailureKind.Unavailable, 200, "incomplete_response");
}
