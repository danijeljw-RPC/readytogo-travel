using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.AspNetCore.TestHost;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Storage;
using Microsoft.EntityFrameworkCore.Storage.ValueConversion;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using ReadyToGoTravel.Booking.HostedPayment;
using ReadyToGoTravel.Booking.Http;
using ReadyToGoTravel.Booking.Persistence;
using ReadyToGoTravel.Booking.Suppliers;
using ReadyToGoTravel.Consumer;
using ReadyToGoTravel.Consumer.Http;
using ReadyToGoTravel.Search;
using ReadyToGoTravel.Search.Capabilities;
using ReadyToGoTravel.Search.Http;
using ReadyToGoTravel.Search.SupplierIntegrations.Duffel;
using ReadyToGoTravel.Search.SupplierIntegrations.LiteApi;

namespace ReadyToGoTravel.Booking.Tests;

/// <summary>
/// The real search, checkout and payment pages with only the suppliers' HTTP replaced. LiteAPI
/// replies are trimmed sandbox recordings; Duffel replies follow its published examples.
/// </summary>
internal sealed class LiveSupplierApplication : IAsyncDisposable
{
    private static readonly string[] RateLimitPolicies = ["checkout", "search", "public-api", "support"];

    private readonly WebApplication application;
    private readonly string databasePath;

    private LiveSupplierApplication(WebApplication application, string databasePath, SupplierStub supplier, MovableClock clock)
    {
        this.application = application;
        this.databasePath = databasePath;
        Supplier = supplier;
        Clock = clock;
        Client = application.GetTestClient();
        Client.DefaultRequestHeaders.Add(TestAuthenticationHandler.SubjectHeader, "live-customer");
    }

    public SupplierStub Supplier { get; }

    public MovableClock Clock { get; }

    public HttpClient Client { get; }

    public IServiceProvider Services => application.Services;

    public static async Task<LiveSupplierApplication> CreateAsync(bool duffel = false)
    {
        var databasePath = Path.Combine(Path.GetTempPath(), $"ready-to-go-travel-live-{Guid.CreateVersion7():N}.db");
        var connectionString = $"Data Source={databasePath};Foreign Keys=True;Default Timeout=30";
        var supplier = new SupplierStub();
        var clock = new MovableClock(new DateTimeOffset(2026, 12, 28, 8, 0, 0, TimeSpan.Zero).AddTicks(1234567));
        var builder = WebApplication.CreateBuilder(new WebApplicationOptions { EnvironmentName = "Testing" });
        builder.WebHost.UseTestServer();
        builder.Configuration.AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["Suppliers:LiteApi:Enabled"] = (!duffel).ToString(),
            ["Suppliers:LiteApi:PrivateKey"] = "sand_test",
            ["Suppliers:Duffel:Enabled"] = duffel.ToString(),
            ["Suppliers:Duffel:AccessToken"] = "duffel_test_example",
            ["HostedPayment:PublicBaseUrl"] = "http://localhost/",
            ["HostedPayment:ReturnTargets:default"] = "https://app.example.test/return",
            ["HostedPayment:ReturnTargets:app"] = "rtgt://trips/{checkoutId}",
        });
        builder.Services.AddSingleton<TimeProvider>(clock);
        builder.Services.AddProblemDetails();
        builder.Services.AddAuthentication(TestAuthenticationHandler.AuthenticationScheme)
            .AddScheme<AuthenticationSchemeOptions, TestAuthenticationHandler>(
                TestAuthenticationHandler.AuthenticationScheme, _ => { });
        builder.Services.AddAuthorization(options =>
            options.AddPolicy("consumer", policy => policy.RequireAuthenticatedUser().RequireClaim("sub")));
        builder.Services.AddAuthorization(options =>
            options.AddPolicy("support-agent", policy => policy.RequireClaim("sub", "staff-member")));
        builder.Services.AddRateLimiter(options =>
        {
            foreach (var name in RateLimitPolicies)
            {
                options.AddPolicy(name, _ => System.Threading.RateLimiting.RateLimitPartition.GetNoLimiter("test"));
            }
        });
        builder.Services.AddConsumerModule((_, options) => options.UseSqlite(connectionString));
        builder.Services.AddSearchModule(SearchEnvironment.Sandbox, enableFixtures: false);
        builder.Services.AddBookingModule(
            (_, options) => options.UseSqlite(connectionString).ReplaceService<IModelCustomizer, SortableDatesCustomizer>(),
            SearchEnvironment.Sandbox);
        Assert.True(builder.Services.AddSandboxSuppliers(SearchEnvironment.Sandbox, builder.Configuration));
        // Background sweeping is driven by the tests themselves.
        builder.Services.AddLiveSupplierCheckout(builder.Configuration, completePayments: false);
        builder.Services.AddSingleton<SupplierCheckoutSweeper>();
        builder.Services.AddHttpClient<HostedPaymentVerifier>().ConfigurePrimaryHttpMessageHandler(() => supplier);
        if (duffel)
        {
            builder.Services.AddHttpClient<DuffelClient>().ConfigurePrimaryHttpMessageHandler(() => supplier);
        }
        else
        {
            builder.Services.AddHttpClient<LiteApiClient>().ConfigurePrimaryHttpMessageHandler(() => supplier);
        }

        var application = builder.Build();
        application.UseExceptionHandler();
        application.UseAuthentication();
        application.UseAuthorization();
        application.UseRateLimiter();
        var api = application.MapGroup("/api/v1");
        api.MapConsumerEndpoints();
        api.MapSearchEndpoints();
        api.MapBookingEndpoints();
        api.MapBookingStaffEndpoints();
        application.MapHostedPaymentPages("public-api");
        await application.StartAsync();
        await using (var scope = application.Services.CreateAsyncScope())
        {
            var consumerType = typeof(ConsumerModule).Assembly.GetType(
                "ReadyToGoTravel.Consumer.Persistence.ConsumerDbContext", throwOnError: true)!;
            foreach (var type in new[] { consumerType, typeof(BookingDbContext) })
            {
                var database = (DbContext)scope.ServiceProvider.GetRequiredService(type);
                await database.GetService<IRelationalDatabaseCreator>().CreateTablesAsync();
            }
        }

        return new LiveSupplierApplication(application, databasePath, supplier, clock);
    }

    public void SignInAs(string subject)
    {
        Client.DefaultRequestHeaders.Remove(TestAuthenticationHandler.SubjectHeader);
        Client.DefaultRequestHeaders.Add(TestAuthenticationHandler.SubjectHeader, subject);
    }

    public async Task<(HttpStatusCode Status, JsonElement Body)> SendAsync(HttpMethod method, string path, object? body = null, string? key = null)
    {
        using var request = new HttpRequestMessage(method, path);
        request.Headers.Add("Idempotency-Key", key ?? Guid.CreateVersion7().ToString("N"));
        request.Content = body is null ? null : JsonContent.Create(body);
        using var response = await Client.SendAsync(request);
        var text = await response.Content.ReadAsStringAsync();
        return (response.StatusCode, text.StartsWith('{') || text.StartsWith('[') ? JsonSerializer.Deserialize<JsonElement>(text) : default);
    }

    public async Task<JsonElement> OkAsync(HttpMethod method, string path, object? body = null)
    {
        var (status, response) = await SendAsync(method, path, body);
        Assert.True((int)status < 300, $"{method} {path} answered {(int)status}: {response}");
        return response;
    }

    /// <summary>Searches and checks out the first offer, up to the point of accepting the price.</summary>
    public async Task<LiveCheckout> AcceptOfferAsync(bool hotel)
    {
        await OkAsync(HttpMethod.Put, "/api/v1/me", new { preferredLocale = "en-AU", adultConfirmed = true });
        var trip = await OkAsync(HttpMethod.Post, "/api/v1/trips", new
        {
            title = "Melbourne",
            primaryDestination = "Melbourne",
            startDate = "2027-02-11",
            endDate = "2027-02-13",
        });
        var traveller = await OkAsync(HttpMethod.Post, "/api/v1/travellers", new
        {
            givenName = "Marlowe",
            familyName = "Pemberton",
            relationshipLabel = "Self",
            isMinor = false,
            guardianAuthorityConfirmed = false,
        });
        var travellerId = traveller.GetProperty("id").GetGuid();
        var offerId = (await SearchAsync(hotel)).GetProperty("offers")[0].GetProperty("offerId").GetString()!;
        var checkout = await OkAsync(HttpMethod.Post, "/api/v1/checkouts", new
        {
            tripId = trip.GetProperty("id").GetGuid(),
            offerIds = new[] { offerId },
            travellerAssignments = new[] { new { travellerId } },
        });
        var id = checkout.GetProperty("id").GetGuid();
        await AcceptAsync(checkout);
        return new LiveCheckout(id, travellerId, checkout.GetProperty("components")[0].GetProperty("id").GetGuid());
    }

    public Task<JsonElement> SearchAsync(bool hotel) => hotel
        ? OkAsync(HttpMethod.Post, "/api/v1/search/hotels", new
        {
            destination = "Melbourne",
            checkIn = "2027-02-11",
            checkOut = "2027-02-13",
            adults = 1,
            childAges = Array.Empty<int>(),
            rooms = 1,
            requestedCurrency = "AUD",
            pointOfSale = "AU",
            destinationId = "place-1",
        })
        : OkAsync(HttpMethod.Post, "/api/v1/search/flights", new
        {
            legs = new[] { new { origin = "SYD", destination = "AVV", departureDate = "2027-02-11" } },
            adults = 1,
            children = 0,
            infants = 0,
            cabinClass = "Economy",
            requestedCurrency = "AUD",
            pointOfSale = "AU",
        });

    public Task<JsonElement> AcceptAsync(JsonElement checkout)
    {
        var revision = checkout.GetProperty("currentRevision");
        return OkAsync(HttpMethod.Post, $"/api/v1/checkouts/{checkout.GetProperty("id").GetGuid()}/acceptance", new
        {
            revisionNumber = revision.GetProperty("number").GetInt32(),
            acceptedTotal = revision.GetProperty("total").GetDecimal(),
            currency = revision.GetProperty("currency").GetString(),
            termsHash = revision.GetProperty("termsHash").GetString(),
            policyVersion = "checkout-v1",
        });
    }

    public static object PaymentRequest(
        LiveCheckout checkout,
        string dateOfBirth = "1990-04-12",
        string? returnTo = null,
        string gender = "X",
        string? title = "mr") => new
        {
            contact = new
            {
                givenName = "Marlowe",
                familyName = "Pemberton",
                email = "traveller@example.com",
                phoneCountryCode = "61",
                phoneNumber = "491570156",
            },
            passengers = new[] { new { travellerId = checkout.TravellerId, dateOfBirth, gender, nationality = "AU", title } },
            returnTo,
        };

    /// <summary>Opens the payment session and returns the path of the hosted page.</summary>
    public async Task<string> OpenPaymentAsync(
        LiveCheckout checkout,
        string? returnTo = null,
        string gender = "X",
        string? title = "mr")
    {
        var session = await OkAsync(
            HttpMethod.Post, $"/api/v1/checkouts/{checkout.Id}/payment-session", PaymentRequest(checkout, returnTo: returnTo, gender: gender, title: title));
        return new Uri(session.GetProperty("paymentSession").GetProperty("paymentUrl").GetString()!).AbsolutePath;
    }

    public Task<JsonElement> GetCheckoutAsync(LiveCheckout checkout) =>
        OkAsync(HttpMethod.Get, $"/api/v1/checkouts/{checkout.Id}");

    public async ValueTask DisposeAsync()
    {
        Client.Dispose();
        await application.DisposeAsync();
        File.Delete(databasePath);
    }
}

internal sealed record LiveCheckout(Guid Id, Guid TravellerId, Guid ComponentId);

/// <summary>SQLite cannot compare DateTimeOffset, which PostgreSQL does natively, so store ticks.</summary>
internal sealed class SortableDatesCustomizer(ModelCustomizerDependencies dependencies) : RelationalModelCustomizer(dependencies)
{
    public override void Customize(ModelBuilder modelBuilder, DbContext context)
    {
        base.Customize(modelBuilder, context);
        var converter = new ValueConverter<DateTimeOffset, long>(
            value => value.UtcTicks, value => new DateTimeOffset(value, TimeSpan.Zero));
        foreach (var property in modelBuilder.Model.GetEntityTypes().SelectMany(type => type.GetProperties())
                     .Where(property => property.ClrType == typeof(DateTimeOffset) || property.ClrType == typeof(DateTimeOffset?)))
        {
            property.SetValueConverter(converter);
        }
    }
}

internal sealed class MovableClock(DateTimeOffset now) : TimeProvider
{
    private DateTimeOffset current = now;

    public override DateTimeOffset GetUtcNow() => current;

    public void Advance(TimeSpan value) => current += value;
}

/// <summary>Answers supplier calls by method and path. An unexpected call fails the test's request.</summary>
internal sealed class SupplierStub : HttpMessageHandler
{
    private readonly Dictionary<string, Func<string, HttpResponseMessage>> routes = new(StringComparer.Ordinal);

    public SupplierStub()
    {
        Recording("POST /v3.0/hotels/rates", "hotel-rates");
        Recording("POST /v3.0/rates/prebook", "hotel-prebook");
        Recording("POST /v3.0/rates/book", "hotel-booking");
        Recording("GET /v3.0/bookings/hotel-booking-1", "hotel-booking");
        Recording("POST /v3.0/flights/rates", "flight-rates");
        Recording("POST /v3.0/flights/prebooks", "flight-prebook");
        Recording("POST /v3.0/flights/bookings/", "flight-booking");
        Recording("GET /v3.0/flights/bookings/flight-booking-1", "flight-booking");
        Reply("GET /v3.0/data/flights/airports/iatas/SYD", """{"data":[{"iata":"SYD","name":"Sydney","tz":"Australia/Sydney"}]}""");
        Reply("GET /v3.0/data/flights/airports/iatas/AVV", """{"data":[{"iata":"AVV","name":"Avalon","tz":"Australia/Melbourne"}]}""");
        Reply("POST /config", """{"provider":{"origin":"stripe"},"publicKey":"pk_test_example"}""");
        PaymentStatus = "succeeded";
        routes["GET /v1/payment_intents/pi_test1"] = _ => Json(HttpStatusCode.OK, Intent(73481));
        routes["GET /v1/payment_intents/pi_test2"] = _ => Json(HttpStatusCode.OK, Intent(11936));
    }

    public string PaymentStatus { get; set; }

    public int? PaidAmount { get; set; }

    public ConcurrentQueue<(string Route, string Body)> Calls { get; } = [];

    public int Count(string route) => Calls.Count(call => call.Route == route);

    public string Body(string route) => Calls.Last(call => call.Route == route).Body;

    public static string Read(string name) =>
        File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "Recordings", $"{name}.json"));

    public void Recording(string route, string name) => Reply(route, Read(name));

    public void Reply(string route, string body, HttpStatusCode status = HttpStatusCode.OK) =>
        routes[route] = _ => Json(status, body);

    public void Fail(string route) => routes[route] = _ => throw new HttpRequestException("connection reset");

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        var route = $"{request.Method} {request.RequestUri!.AbsolutePath}";
        var body = request.Content is null ? string.Empty : await request.Content.ReadAsStringAsync(cancellationToken);
        Calls.Enqueue((route, body));
        return routes.TryGetValue(route, out var reply)
            ? reply(body)
            : Json(HttpStatusCode.NotFound, $$"""{"error":{"code":404,"description":"no stub for {{route}}" } }""");
    }

    private string Intent(int amount) =>
        $$"""{"status":"{{PaymentStatus}}","currency":"aud","amount":{{PaidAmount ?? amount}} }""";

    private static HttpResponseMessage Json(HttpStatusCode status, string body) =>
        new(status) { Content = new StringContent(body, Encoding.UTF8, "application/json") };
}
