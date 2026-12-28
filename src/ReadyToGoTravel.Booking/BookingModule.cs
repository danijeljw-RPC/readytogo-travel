using Microsoft.AspNetCore.DataProtection;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using ReadyToGoTravel.Booking.Application;
using ReadyToGoTravel.Booking.Idempotency;
using ReadyToGoTravel.Booking.Notifications;
using ReadyToGoTravel.Booking.Payments;
using ReadyToGoTravel.Booking.Persistence;
using ReadyToGoTravel.Booking.Providers;
using ReadyToGoTravel.Booking.Reconciliation;
using ReadyToGoTravel.Booking.Retention;
using ReadyToGoTravel.Booking.SupplierIntegrations.LiteApi;
using ReadyToGoTravel.Booking.Suppliers;
using ReadyToGoTravel.Booking.Webhooks;
using ReadyToGoTravel.Consumer.Retention;
using ReadyToGoTravel.Retention;
using ReadyToGoTravel.Search.Capabilities;
using ReadyToGoTravel.Search.Offers;
using ReadyToGoTravel.Search.SupplierIntegrations.Duffel;
using ReadyToGoTravel.Search.SupplierIntegrations.LiteApi;

namespace ReadyToGoTravel.Booking;

public static class BookingModule
{
    public static IServiceCollection AddBookingModule(
        this IServiceCollection services,
        Action<IServiceProvider, DbContextOptionsBuilder> configureDatabase,
        SearchEnvironment environment = SearchEnvironment.Production,
        bool enableFixtures = false)
    {
        ArgumentNullException.ThrowIfNull(configureDatabase);
        if (environment == SearchEnvironment.Production && enableFixtures)
        {
            throw new InvalidOperationException("Sanitized booking fixtures cannot be enabled in Production.");
        }

        services.TryAddSingleton(TimeProvider.System);
        services.AddSingleton(new BookingRuntime(environment));
        services.AddDbContext<BookingDbContext>(configureDatabase);
        services.AddScoped<CheckoutService>();
        services.AddScoped<BookingHistoryService>();
        services.AddScoped<BookingCancellationService>();
        services.AddScoped<BookingStaffService>();
        services.AddScoped<IIdempotencyService, IdempotencyService>();
        services.AddScoped<ReconciliationScheduler>();
        services.AddScoped<IReconciliationScheduler>(provider =>
            provider.GetRequiredService<ReconciliationScheduler>());
        services.AddScoped<IReconciliationWorkProcessor, BookingReconciliationProcessor>();
        services.AddScoped<IWebhookInboxWriter, WebhookInboxService>();
        services.AddScoped<IWebhookInboxProcessor, WebhookInboxProcessor>();
        services.TryAddSingleton<ICustomerNotificationSender, DisabledCustomerNotificationSender>();
        services.AddScoped<INotificationOutboxProcessor, NotificationOutboxProcessor>();
        services.AddOptions<RetentionSweepOptions>().BindConfiguration(RetentionSweepOptions.SectionName);
        services.AddScoped<IBookingRetentionSweepProcessor, BookingRetentionSweepProcessor>();
        services.AddScoped<IConsumerRetentionEvidencePort, BookingConsumerRetentionEvidenceAdapter>();
        services.AddOptions<LiteApiWebhookOptions>()
            .Validate(options => !options.Enabled || options.CurrentSecret?.Length >= 32,
                "An enabled LiteAPI webhook requires a current secret of at least 32 characters.")
            .Validate(options => options.PreviousSecret is null || options.PreviousSecret.Length >= 32,
                "The previous LiteAPI webhook secret must be at least 32 characters when configured.")
            .Validate(options => options.Environment is "Sandbox" or "Production",
                "The LiteAPI webhook environment must be Sandbox or Production.")
            .Validate(options => options.MaximumBodyBytes is > 0 and <= 1_048_576,
                "The LiteAPI webhook body limit must be between 1 byte and 1 MiB.")
            .ValidateOnStart();
        services.AddHealthChecks()
            .AddDbContextCheck<BookingDbContext>("booking_database", tags: ["ready"]);

        if (environment == SearchEnvironment.Sandbox && enableFixtures)
        {
            services.AddSingleton<LiteApiFixturePaymentProvider>();
            services.AddSingleton<ICustomerPaymentProvider>(provider =>
                provider.GetRequiredService<LiteApiFixturePaymentProvider>());
            services.AddSingleton<LiteApiFixtureBookingProvider>();
            services.AddSingleton<IBookingProvider>(provider =>
                provider.GetRequiredService<LiteApiFixtureBookingProvider>());
            services.AddSingleton<ISupplierSettlementProvider, LiteApiFixtureSettlementProvider>();
            services.AddScoped<IPaymentService, PaymentService>();
        }

        return services;
    }

    /// <summary>
    /// Replaces booking fixtures with the live supplier sandboxes registered by the Search module.
    /// Call it after <see cref="AddBookingModule"/>, and only when that module enabled suppliers.
    /// </summary>
    public static IServiceCollection AddLiveSupplierCheckout(
        this IServiceCollection services,
        IConfiguration configuration,
        bool completePayments)
    {
        ArgumentNullException.ThrowIfNull(configuration);
        services.RemoveAll<BookingRuntime>();
        services.AddSingleton(new BookingRuntime(SearchEnvironment.Sandbox) { LiveSuppliers = true });
        services.Configure<HostedPaymentOptions>(configuration.GetSection(HostedPaymentOptions.SectionName));
        var protection = services.AddDataProtection().SetApplicationName("ReadyToGoTravel");
        if (configuration.GetSection(HostedPaymentOptions.SectionName)["KeyDirectory"] is { Length: > 0 } keyDirectory)
        {
            protection.PersistKeysToFileSystem(new DirectoryInfo(keyDirectory));
        }

        services.RemoveAll<IIssuedOfferStore>();
        services.AddSingleton<IIssuedOfferStore, DurableIssuedOfferStore>();
        services.AddScoped<SupplierPrebookStore>();
        services.AddHttpClient<HostedPaymentVerifier>(client => client.Timeout = TimeSpan.FromSeconds(20));
        if (services.Any(value => value.ServiceType == typeof(LiteApiClient)))
        {
            services.AddScoped<ISupplierCheckout, LiteApiCheckout>();
        }

        if (services.Any(value => value.ServiceType == typeof(DuffelClient)))
        {
            services.AddScoped<ISupplierCheckout, DuffelCheckout>();
        }

        services.RemoveAll<ICustomerPaymentProvider>();
        services.AddScoped<ICustomerPaymentProvider, LiveCustomerPaymentProvider>();
        services.RemoveAll<ISupplierSettlementProvider>();
        services.AddScoped<ISupplierSettlementProvider, SupplierCollectedSettlementProvider>();
        services.AddScoped<LiveBookingProvider>();
        services.RemoveAll<IBookingProvider>();
        services.AddScoped<IBookingProvider>(provider => provider.GetRequiredService<LiveBookingProvider>());
        services.AddScoped<IBookingCancellationProvider>(provider => provider.GetRequiredService<LiveBookingProvider>());
        services.RemoveAll<IPaymentService>();
        services.AddScoped<IPaymentService, PaymentService>();
        if (completePayments)
        {
            services.AddHostedService<SupplierCheckoutSweeper>();
        }

        return services;
    }
}

internal sealed record BookingRuntime(SearchEnvironment Environment)
{
    /// <summary>
    /// Live suppliers take one card payment per booking, so a trip with a hotel and a flight is two
    /// checkouts. Only fixtures can settle both from one payment.
    /// </summary>
    public bool LiveSuppliers { get; init; }
}
