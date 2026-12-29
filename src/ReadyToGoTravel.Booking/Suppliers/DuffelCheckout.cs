using System.Globalization;
using System.Text.Json;
using Microsoft.Extensions.Logging;
using ReadyToGoTravel.Booking.Checkout;
using ReadyToGoTravel.Booking.Providers;
using ReadyToGoTravel.Booking.Reconciliation;
using ReadyToGoTravel.Search.Offers;
using ReadyToGoTravel.Search.SupplierIntegrations.Duffel;
using ReadyToGoTravel.Search.Suppliers;

namespace ReadyToGoTravel.Booking.Suppliers;

/// <summary>
/// Duffel orders, paid from the test-mode Duffel balance. There is no supplier-hosted customer
/// payment, so the payment page shows a clearly labelled test step instead of taking a card.
/// Search, order, retrieval and cancellation have been run against the Duffel test API.
/// </summary>
internal sealed class DuffelCheckout(DuffelClient client, ILogger<DuffelCheckout> logger) : ISupplierCheckout
{
    public string Provider => DuffelOptions.ProviderName;

    public async Task<SupplierHold> HoldAsync(IssuedOffer offer, BookingPartyDetails party, CancellationToken cancellationToken)
    {
        // Duffel has no prebook. Re-reading the offer is its documented final price check.
        var current = await client.GetAsync($"air/offers/{offer.SupplierOfferId}", "offer check", cancellationToken);
        return new SupplierHold(
            null,
            null,
            null,
            current.Number("total_amount") ?? throw Incomplete("offer check"),
            current.Text("total_currency") ?? offer.Currency,
            offer.Terms);
    }

    public async Task<BookingProviderExecutionResult> BookAsync(
        SupplierBookingRequest request,
        CancellationToken cancellationToken)
    {
        try
        {
            var offer = await client.GetAsync($"air/offers/{request.Offer.SupplierOfferId}", "offer check", cancellationToken);
            if (offer.Number("total_amount") != request.Prebook.Amount)
            {
                return new BookingProviderExecutionResult(BookingProviderStatus.Failed, null, "supplier_price_changed");
            }

            if (Passengers(offer, request) is not { } passengers)
            {
                return new BookingProviderExecutionResult(BookingProviderStatus.Failed, null, "passenger_mismatch");
            }

            var order = await client.PostAsync(
                "air/orders",
                new
                {
                    type = "instant",
                    selected_offers = new[] { request.Offer.SupplierOfferId },
                    payments = new[]
                    {
                        new
                        {
                            type = "balance",
                            currency = request.Prebook.Currency,
                            amount = request.Prebook.Amount.ToString("0.00", CultureInfo.InvariantCulture),
                        },
                    },
                    passengers,
                    metadata = new Dictionary<string, string> { ["reference"] = request.IdempotencyKey },
                },
                "order creation",
                cancellationToken);
            return Map(order);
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
            // Duffel says not to retry after a 500, 502 or timeout: the airline may have booked it.
            return new BookingProviderExecutionResult(BookingProviderStatus.Unknown, null, "booking_outcome_unknown");
        }
    }

    public async Task<BookingProviderExecutionResult> RetrieveAsync(
        CheckoutProduct product,
        string reference,
        CancellationToken cancellationToken) =>
        Map(await client.GetAsync($"air/orders/{Uri.EscapeDataString(reference)}", "order retrieval", cancellationToken));

    public async Task<CancellationQuote> QuoteAsync(
        CheckoutProduct product,
        string reference,
        CancellationToken cancellationToken)
    {
        try
        {
            return ToQuote(await CreateCancellationAsync(reference, cancellationToken));
        }
        catch (SupplierRequestException exception) when (exception.Kind == SupplierFailureKind.Rejected)
        {
            return new CancellationQuote(false, false, null, null, null, "booking_not_cancellable");
        }
    }

    public async Task<CancellationResult> CancelAsync(
        CheckoutProduct product,
        string reference,
        CancellationToken cancellationToken)
    {
        var pending = await CreateCancellationAsync(reference, cancellationToken);
        var id = pending.Text("id") ?? throw Incomplete("order cancellation");
        var confirmed = await client.PostAsync(
            $"air/order_cancellations/{Uri.EscapeDataString(id)}/actions/confirm", null, "order cancellation", cancellationToken);
        return new CancellationResult(
            confirmed.Text("confirmed_at") is not null,
            confirmed.Number("refund_amount"),
            null,
            confirmed.Text("refund_currency"));
    }

    private Task<JsonElement> CreateCancellationAsync(string reference, CancellationToken cancellationToken) =>
        client.PostAsync("air/order_cancellations", new { order_id = reference }, "order cancellation quote", cancellationToken);

    private static CancellationQuote ToQuote(JsonElement cancellation) => new(
        true,
        cancellation.Text("refund_amount") is null,
        cancellation.Number("refund_amount"),
        null,
        cancellation.Text("refund_currency"),
        null);

    private static object[]? Passengers(JsonElement offer, SupplierBookingRequest request)
    {
        var slots = offer.Items("passengers")
            .Select(passenger => (Id: passenger.Text("id"), Type: passenger.Text("type")))
            .ToList();
        var party = request.Party.Passengers
            .Select(passenger => (Passenger: passenger, Type: PassengerAges.TypeOn(passenger.DateOfBirth, request.Offer.TravelDate)))
            .ToArray();
        var assigned = new List<(string Id, BookingPassenger Passenger, PassengerType Type)>();
        foreach (var (passenger, type) in party)
        {
            var slot = slots.FirstOrDefault(value => value.Type == TypeCode(type));
            if (slot.Id is null)
            {
                return null;
            }

            slots.Remove(slot);
            assigned.Add((slot.Id, passenger, type));
        }

        var infants = new Queue<string>(assigned.Where(value => value.Type == PassengerType.Infant).Select(value => value.Id));
        var contact = request.Party.Contact;
        return slots.Count > 0
            ? null
            : assigned.Select(value =>
            {
                var fields = new Dictionary<string, object>
                {
                    ["id"] = value.Id,
                    ["given_name"] = value.Passenger.GivenName,
                    ["family_name"] = value.Passenger.FamilyName,
                    ["born_on"] = value.Passenger.DateOfBirth.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture),
                    ["gender"] = value.Passenger.Gender.ToLowerInvariant(),
                    ["title"] = value.Passenger.Title ?? (value.Passenger.Gender == "F" ? "ms" : "mr"),
                    ["email"] = contact.Email,
                    ["phone_number"] = $"+{contact.PhoneCountryCode}{contact.PhoneNumber}",
                };
                if (value.Type == PassengerType.Adult && infants.TryDequeue(out var infant))
                {
                    fields["infant_passenger_id"] = infant;
                }

                return (object)fields;
            }).ToArray();
    }

    private static string TypeCode(PassengerType type) => type switch
    {
        PassengerType.Child => "child",
        PassengerType.Infant => "infant_without_seat",
        _ => "adult",
    };

    private static BookingProviderExecutionResult Map(JsonElement order)
    {
        var reference = order.Text("id") ?? throw Incomplete("order");
        var status = order.Text("cancelled_at") is not null
            ? RetrievedBookingStatus.Cancelled
            : order.Flag("payment_status", "awaiting_payment") == true
                ? RetrievedBookingStatus.Pending
                : RetrievedBookingStatus.Confirmed;
        var segments = order.Items("slices").SelectMany(slice => slice.Items("segments"))
            .Select(DuffelFlightSearchProvider.MapSegment).ToArray();
        var state = segments.Length == 0 || segments.Any(segment => segment is null)
            ? null
            : new RetrievedBookingState(
                CheckoutProduct.Flight,
                status,
                order.Text("booking_reference"),
                null,
                segments.Select(segment => FlightSegments.ToBooking(segment!)).ToArray(),
                order.Number("total_amount"),
                order.Text("total_currency"),
                order.Instant("synced_at"));
        return new BookingProviderExecutionResult(
            status switch
            {
                RetrievedBookingStatus.Confirmed => BookingProviderStatus.Confirmed,
                RetrievedBookingStatus.Pending => BookingProviderStatus.Pending,
                _ => BookingProviderStatus.Failed,
            },
            reference,
            status == RetrievedBookingStatus.Cancelled ? "supplier_booking_not_active" : null)
        {
            RetrievedState = state,
        };
    }

    private static SupplierRequestException Incomplete(string operation) =>
        new(DuffelOptions.ProviderName, operation, SupplierFailureKind.Unavailable, 200, "incomplete_response");
}
