using System.Net;
using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using ReadyToGoTravel.Booking.Persistence;
using ReadyToGoTravel.Booking.Suppliers;

namespace ReadyToGoTravel.Booking.Tests;

public sealed class LiveSupplierJourneyTests
{
    private const string BookHotel = "POST /v3.0/rates/book";
    private const string BookFlight = "POST /v3.0/flights/bookings/";

    [Fact]
    public async Task HotelIsPaidBookedAndCancelledAtTheQuotedRefund()
    {
        await using var app = await LiveSupplierApplication.CreateAsync();
        var checkout = await app.AcceptOfferAsync(hotel: true);
        var page = await app.OpenPaymentAsync(checkout);

        var html = await app.Client.GetAsync(page);
        Assert.Equal(HttpStatusCode.OK, html.StatusCode);
        Assert.Contains("frame-ancestors 'none'", html.Headers.GetValues("Content-Security-Policy").Single(), StringComparison.Ordinal);
        var text = await html.Content.ReadAsStringAsync();
        Assert.Contains("AUD 734.81", text, StringComparison.Ordinal);
        Assert.DoesNotContain("Pemberton", text, StringComparison.Ordinal);
        Assert.DoesNotContain("traveller@example.com", text, StringComparison.Ordinal);

        var completed = await app.OkAsync(HttpMethod.Post, $"{page}/complete");
        Assert.Equal("confirmed", completed.GetProperty("status").GetString());
        Assert.StartsWith("https://app.example.test/return?checkoutId=", completed.GetProperty("location").GetString(), StringComparison.Ordinal);
        Assert.Equal("Completed", (await app.GetCheckoutAsync(checkout)).GetProperty("status").GetString());
        Assert.Contains("\"transactionId\":\"transaction-1\"", app.Supplier.Body(BookHotel), StringComparison.Ordinal);

        // Coming back to the page must not book twice, and the stored personal details are gone.
        await app.OkAsync(HttpMethod.Post, $"{page}/complete");
        Assert.Equal(1, app.Supplier.Count(BookHotel));
        Assert.Null((await PrebookAsync(app)).ProtectedDetails);

        var path = $"/api/v1/checkouts/{checkout.Id}/components/{checkout.ComponentId}";
        var quote = await app.OkAsync(HttpMethod.Get, $"{path}/cancellation-quote");
        Assert.True(quote.GetProperty("canCancel").GetBoolean());
        Assert.Equal(0m, quote.GetProperty("refundAmount").GetDecimal());

        var (status, wrong) = await app.SendAsync(HttpMethod.Post, $"{path}/cancellation", new { acceptedRefundAmount = 734.81m });
        Assert.Equal(HttpStatusCode.Conflict, status);
        Assert.Equal("cancellation_quote_changed", Code(wrong));
        Assert.Equal(0, app.Supplier.Count("PUT /v3.0/bookings/hotel-booking-1"));

        app.Supplier.Reply("PUT /v3.0/bookings/hotel-booking-1",
            """{"data":{"bookingId":"hotel-booking-1","status":"CANCELLED_WITH_CHARGES","cancellation_fee":734.81,"refund_amount":0,"currency":"AUD"}}""");
        var cancelled = await app.OkAsync(HttpMethod.Post, $"{path}/cancellation", new { acceptedRefundAmount = 0m });
        Assert.Equal("Cancelled", cancelled.GetProperty("components")[0].GetProperty("status").GetString());
    }

    [Fact]
    public async Task FlightIsPaidAndWaitsForTheAirline()
    {
        await using var app = await LiveSupplierApplication.CreateAsync();
        var checkout = await app.AcceptOfferAsync(hotel: false);
        var page = await app.OpenPaymentAsync(checkout, returnTo: "app");
        var prebook = app.Supplier.Body("POST /v3.0/flights/prebooks");
        Assert.Contains("\"birthday\":\"1990-04-12\"", prebook, StringComparison.Ordinal);
        Assert.Contains("\"passengerType\":0", prebook, StringComparison.Ordinal);

        var completed = await app.OkAsync(HttpMethod.Post, $"{page}/complete");

        Assert.Equal("pending", completed.GetProperty("status").GetString());
        Assert.Equal($"rtgt://trips/{checkout.Id:D}?status=pending", completed.GetProperty("location").GetString());
        Assert.Equal("BookingPending", (await app.GetCheckoutAsync(checkout)).GetProperty("status").GetString());
        Assert.Equal(1, app.Supplier.Count(BookFlight));
    }

    /// <summary>The sandbox booked a flight that was never paid for, so we must check it ourselves.</summary>
    [Theory]
    [InlineData("requires_payment_method", null, "unpaid")]
    [InlineData("requires_action", null, "unpaid")]
    [InlineData("processing", null, "pending")]
    [InlineData("succeeded", 100, "support")]
    public async Task NothingIsBookedUntilThePaymentItselfIsComplete(string payment, int? paidAmount, string expected)
    {
        await using var app = await LiveSupplierApplication.CreateAsync();
        app.Supplier.PaymentStatus = payment;
        app.Supplier.PaidAmount = paidAmount;
        var checkout = await app.AcceptOfferAsync(hotel: false);
        var page = await app.OpenPaymentAsync(checkout);

        var completed = await app.OkAsync(HttpMethod.Post, $"{page}/complete");

        Assert.Equal(expected, completed.GetProperty("status").GetString());
        Assert.Equal(0, app.Supplier.Count(BookFlight));
    }

    [Fact]
    public async Task CustomerCanPayAfterAFailedFirstAttempt()
    {
        await using var app = await LiveSupplierApplication.CreateAsync();
        app.Supplier.PaymentStatus = "requires_payment_method";
        var checkout = await app.AcceptOfferAsync(hotel: true);
        var page = await app.OpenPaymentAsync(checkout);
        await app.OkAsync(HttpMethod.Post, $"{page}/complete");

        app.Supplier.PaymentStatus = "succeeded";
        var completed = await app.OkAsync(HttpMethod.Post, $"{page}/complete");

        Assert.Equal("confirmed", completed.GetProperty("status").GetString());
    }

    [Fact]
    public async Task SweepBooksForACustomerWhoPaidAndClosedThePage()
    {
        await using var app = await LiveSupplierApplication.CreateAsync();
        var checkout = await app.AcceptOfferAsync(hotel: true);
        await app.OpenPaymentAsync(checkout);
        var sweeper = app.Services.GetRequiredService<SupplierCheckoutSweeper>();

        await sweeper.SweepAsync(CancellationToken.None);
        Assert.Equal(0, app.Supplier.Count(BookHotel));
        app.Clock.Advance(TimeSpan.FromMinutes(4));
        await sweeper.SweepAsync(CancellationToken.None);

        Assert.Equal("Completed", (await app.GetCheckoutAsync(checkout)).GetProperty("status").GetString());
    }

    [Fact]
    public async Task AbandonedDetailsAndOffersAreErasedAfterADay()
    {
        await using var app = await LiveSupplierApplication.CreateAsync();
        app.Supplier.PaymentStatus = "requires_payment_method";
        var page = await app.OpenPaymentAsync(await app.AcceptOfferAsync(hotel: true));
        Assert.NotNull((await PrebookAsync(app)).ProtectedDetails);

        app.Clock.Advance(TimeSpan.FromHours(26));
        await app.Services.GetRequiredService<SupplierCheckoutSweeper>().SweepAsync(CancellationToken.None);

        Assert.Null((await PrebookAsync(app)).ProtectedDetails);
        await using var scope = app.Services.CreateAsyncScope();
        Assert.False(await scope.ServiceProvider.GetRequiredService<BookingDbContext>().SupplierOffers.AnyAsync());
        Assert.Equal(HttpStatusCode.Gone, (await app.Client.GetAsync(page)).StatusCode);
    }

    [Fact]
    public async Task ChangedSupplierPriceMustBeAcceptedAgain()
    {
        await using var app = await LiveSupplierApplication.CreateAsync();
        var checkout = await app.AcceptOfferAsync(hotel: true);
        app.Supplier.Reply("POST /v3.0/rates/prebook", SupplierStub.Read("hotel-prebook").Replace("734.81", "750.00", StringComparison.Ordinal));

        var (status, body) = await app.SendAsync(
            HttpMethod.Post, $"/api/v1/checkouts/{checkout.Id}/payment-session", LiveSupplierApplication.PaymentRequest(checkout));

        Assert.Equal(HttpStatusCode.Conflict, status);
        Assert.Equal("price_acceptance_required", Code(body));
        var current = await app.GetCheckoutAsync(checkout);
        Assert.Equal(750m, current.GetProperty("currentRevision").GetProperty("total").GetDecimal());
        await app.AcceptAsync(current);
        Assert.StartsWith("/pay/", await app.OpenPaymentAsync(checkout), StringComparison.Ordinal);
    }

    [Fact]
    public async Task SupplierOutageAtPaymentCanBeRetriedWithTheSameKey()
    {
        await using var app = await LiveSupplierApplication.CreateAsync();
        var checkout = await app.AcceptOfferAsync(hotel: true);
        app.Supplier.Fail("POST /v3.0/rates/prebook");
        var path = $"/api/v1/checkouts/{checkout.Id}/payment-session";
        var request = LiveSupplierApplication.PaymentRequest(checkout);
        var (failed, body) = await app.SendAsync(HttpMethod.Post, path, request, "same-key");
        Assert.Equal(HttpStatusCode.BadGateway, failed);
        Assert.Equal("supplier_unavailable", Code(body));

        app.Supplier.Recording("POST /v3.0/rates/prebook", "hotel-prebook");
        var (retried, _) = await app.SendAsync(HttpMethod.Post, path, request, "same-key");

        Assert.Equal(HttpStatusCode.OK, retried);
    }

    [Fact]
    public async Task LostHotelBookingReplyIsLookedUpInsteadOfBookedAgain()
    {
        await using var app = await LiveSupplierApplication.CreateAsync();
        var page = await app.OpenPaymentAsync(await app.AcceptOfferAsync(hotel: true));
        app.Supplier.Fail(BookHotel);
        app.Supplier.Reply("GET /v3.0/bookings", """{"data":[{"bookingId":"hotel-booking-1"}]}""");

        var completed = await app.OkAsync(HttpMethod.Post, $"{page}/complete");

        Assert.Equal("confirmed", completed.GetProperty("status").GetString());
        Assert.Equal(1, app.Supplier.Count(BookHotel));
    }

    [Theory]
    [InlineData("2020-04-12", "traveller_party_mismatch")]
    [InlineData("2030-04-12", "passenger_details_invalid")]
    public async Task WrongPassengerDetailsAreReportedBeforeTheSupplierIsCalled(string dateOfBirth, string expected)
    {
        await using var app = await LiveSupplierApplication.CreateAsync();
        var checkout = await app.AcceptOfferAsync(hotel: false);

        var (status, body) = await app.SendAsync(
            HttpMethod.Post,
            $"/api/v1/checkouts/{checkout.Id}/payment-session",
            LiveSupplierApplication.PaymentRequest(checkout, dateOfBirth));

        Assert.Equal(HttpStatusCode.BadRequest, status);
        Assert.Equal(expected, Code(body));
        Assert.Equal(0, app.Supplier.Count("POST /v3.0/flights/prebooks"));
    }

    [Fact]
    public async Task SearchHidesSupplierIdentifiersAndKeepsAirportTimeZones()
    {
        await using var app = await LiveSupplierApplication.CreateAsync();

        var hotels = await app.SearchAsync(hotel: true);
        var flights = await app.SearchAsync(hotel: false);

        Assert.DoesNotContain("supplier-hotel-offer", hotels.GetRawText(), StringComparison.Ordinal);
        Assert.DoesNotContain("supplier-flight-offer", flights.GetRawText(), StringComparison.Ordinal);
        Assert.Equal("Novotel Melbourne South Wharf", hotels.GetProperty("offers")[0].GetProperty("propertyName").GetString());
        var segment = flights.GetProperty("offers")[0].GetProperty("segments")[0];
        Assert.Equal(TimeSpan.FromHours(11), segment.GetProperty("departure").GetDateTimeOffset().Offset);
    }

    [Fact]
    public async Task StaffCanFindABookingAndItsProblemsButCustomersCannot()
    {
        await using var app = await LiveSupplierApplication.CreateAsync();
        app.Supplier.PaidAmount = 100;
        var checkout = await app.AcceptOfferAsync(hotel: true);
        await app.OkAsync(HttpMethod.Post, $"{await app.OpenPaymentAsync(checkout)}/complete");
        Assert.Equal(HttpStatusCode.Forbidden, (await app.SendAsync(HttpMethod.Get, "/api/v1/staff/bookings")).Status);
        Assert.Equal(HttpStatusCode.Forbidden, (await app.SendAsync(HttpMethod.Get, $"/api/v1/staff/bookings/{checkout.Id}")).Status);

        app.SignInAs("staff-member");
        var byComponent = await app.OkAsync(HttpMethod.Get, $"/api/v1/staff/bookings?query={checkout.ComponentId}");
        Assert.Equal(checkout.Id, byComponent[0].GetProperty("checkoutId").GetGuid());
        Assert.StartsWith("Novotel", byComponent[0].GetProperty("summary").GetString(), StringComparison.Ordinal);
        Assert.Equal(0, (await app.OkAsync(HttpMethod.Get, "/api/v1/staff/bookings?query=Pemberton")).GetArrayLength());
        Assert.Equal(1, (await app.OkAsync(HttpMethod.Get, "/api/v1/staff/bookings")).GetArrayLength());
        var detail = await app.OkAsync(HttpMethod.Get, $"/api/v1/staff/bookings/{checkout.Id}");
        Assert.StartsWith("Novotel", detail.GetProperty("components")[0].GetProperty("detail").GetString(), StringComparison.Ordinal);
        Assert.Equal("LiteAPI", detail.GetProperty("components")[0].GetProperty("supplier").GetString());
        Assert.Equal(1, detail.GetProperty("problemCases").GetArrayLength());
        var cases = await app.OkAsync(HttpMethod.Get, "/api/v1/staff/problem-cases");
        Assert.Equal(checkout.Id, cases[0].GetProperty("checkoutId").GetGuid());
    }

    [Fact]
    public async Task UnknownPaymentLinksShowNothing()
    {
        await using var app = await LiveSupplierApplication.CreateAsync();

        Assert.Equal(HttpStatusCode.NotFound, (await app.Client.GetAsync("/pay/0000")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await app.Client.PostAsync("/pay/0000/complete", null)).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await app.Client.GetAsync("/pay/assets/pay.css")).StatusCode);
    }

    [Theory]
    [InlineData("M", null, "mr")]
    [InlineData("F", null, "ms")]
    [InlineData("F", "dr", "dr")]
    public async Task DuffelFlightIsBookedAfterTheTestPaymentStep(string gender, string? title, string sentTitle)
    {
        await using var app = await LiveSupplierApplication.CreateAsync(duffel: true);
        ReplyAsDuffel(app.Supplier);
        var checkout = await app.AcceptOfferAsync(hotel: false);
        var page = await app.OpenPaymentAsync(checkout, gender: gender, title: title);
        Assert.Contains("No card is needed", await app.Client.GetStringAsync(page), StringComparison.Ordinal);

        Assert.Equal("unpaid", (await app.OkAsync(HttpMethod.Post, $"{page}/complete")).GetProperty("status").GetString());
        Assert.Equal(0, app.Supplier.Count("POST /air/orders"));
        var completed = await app.OkAsync(HttpMethod.Post, $"{page}/complete?testPayment=true");

        Assert.Equal("confirmed", completed.GetProperty("status").GetString());
        var order = app.Supplier.Body("POST /air/orders");
        Assert.Contains("\"id\":\"pas_example\"", order, StringComparison.Ordinal);
        Assert.Contains($"\"gender\":\"{gender.ToLowerInvariant()}\"", order, StringComparison.Ordinal);
        Assert.Contains($"\"title\":\"{sentTitle}\"", order, StringComparison.Ordinal);
    }

    /// <summary>Duffel's API accepts only M and F, so this must be known before the customer pays.</summary>
    [Fact]
    public async Task DuffelGenderLimitIsReportedBeforePayment()
    {
        await using var app = await LiveSupplierApplication.CreateAsync(duffel: true);
        ReplyAsDuffel(app.Supplier);
        var checkout = await app.AcceptOfferAsync(hotel: false);

        var (status, body) = await app.SendAsync(
            HttpMethod.Post,
            $"/api/v1/checkouts/{checkout.Id}/payment-session",
            LiveSupplierApplication.PaymentRequest(checkout));

        Assert.Equal(HttpStatusCode.BadRequest, status);
        Assert.Equal("passenger_gender_unsupported", Code(body));
        Assert.Equal(0, app.Supplier.Count("GET /air/offers/off_example"));
    }

    private static void ReplyAsDuffel(SupplierStub supplier)
    {
        const string Offer = """
            {"id":"off_example","total_amount":"119.36","tax_amount":"25.23","total_currency":"AUD","expires_at":"2026-12-28T08:30:00.123456Z",
             "passenger_identity_documents_required":false,"passengers":[{"id":"pas_example","type":"adult"}],
             "conditions":{"refund_before_departure":{"allowed":false},"change_before_departure":{"allowed":true}},
             "slices":[{"fare_brand_name":"Basic","segments":[{"origin":{"iata_code":"SYD","time_zone":"Australia/Sydney"},
              "destination":{"iata_code":"AVV","time_zone":"Australia/Melbourne"},"departing_at":"2027-02-11T08:10:00","arriving_at":"2027-02-11T09:40:00",
              "marketing_carrier":{"iata_code":"ZZ","name":"Duffel Airways"},"operating_carrier":{"iata_code":"ZZ"},"marketing_carrier_flight_number":"0605",
              "passengers":[{"baggages":[{"type":"checked","quantity":1}]}]}]}]}
            """;
        supplier.Reply("POST /air/offer_requests", "{\"data\":{\"offers\":[" + Offer + "]}}");
        supplier.Reply("GET /air/offers/off_example", "{\"data\":" + Offer + "}");
        var order = $$"""{"data":{"id":"ord_example","booking_reference":"RZPNX8","total_amount":"119.36","total_currency":"AUD","slices":{{JsonDocument.Parse(Offer).RootElement.GetProperty("slices").GetRawText()}} } }""";
        supplier.Reply("POST /air/orders", order);
        supplier.Reply("GET /air/orders/ord_example", order);
    }

    private static string? Code(JsonElement problem) => problem.GetProperty("code").GetString();

    private static async Task<SupplierPrebook> PrebookAsync(LiveSupplierApplication app)
    {
        await using var scope = app.Services.CreateAsyncScope();
        return await scope.ServiceProvider.GetRequiredService<BookingDbContext>().SupplierPrebooks.AsNoTracking().SingleAsync();
    }
}
