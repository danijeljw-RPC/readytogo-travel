using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using ReadyToGoTravel.Search.Capabilities;
using ReadyToGoTravel.Search.Checkout;
using ReadyToGoTravel.Search.Offers;
using ReadyToGoTravel.Search.Providers;
using ReadyToGoTravel.Search.SupplierIntegrations.Duffel;
using ReadyToGoTravel.Search.SupplierIntegrations.LiteApi;
using ReadyToGoTravel.Search.Suppliers;

namespace ReadyToGoTravel.Search;

public static class SearchModule
{
    public static IServiceCollection AddSearchModule(
        this IServiceCollection services,
        SearchEnvironment environment,
        bool enableFixtures)
    {
        if (environment == SearchEnvironment.Production && enableFixtures)
        {
            throw new InvalidOperationException("Sanitized search fixtures cannot be enabled in Production.");
        }

        services.TryAddSingleton(TimeProvider.System);
        services.AddSingleton(new SearchRuntime(environment, enableFixtures));
        services.AddSingleton<CapabilityRegistry>(_ => CapabilityRegistry.CreateDefaults());
        services.AddSingleton<ICapabilityRegistry>(provider => provider.GetRequiredService<CapabilityRegistry>());

        if (enableFixtures)
        {
            services.AddSingleton<LiteApiFixtureIssuedOfferRegistry>();
            services.AddSingleton<LiteApiFixtureSearchProvider>();
            services.AddSingleton<LiteApiFixtureOfferResolver>();
            services.AddSingleton<IHotelSearchProvider>(provider =>
                provider.GetRequiredService<LiteApiFixtureSearchProvider>());
            services.AddSingleton<IFlightSearchProvider>(provider =>
                provider.GetRequiredService<LiteApiFixtureSearchProvider>());
            services.AddSingleton<ICheckoutOfferResolver>(provider =>
                provider.GetRequiredService<LiteApiFixtureOfferResolver>());
        }

        return services;
    }

    /// <summary>
    /// Replaces fixtures with live supplier sandboxes. Returns false, changing nothing, when no
    /// supplier is enabled. Production credentials are refused: production suppliers stay off
    /// until the review-register gates are approved.
    /// </summary>
    public static bool AddSandboxSuppliers(
        this IServiceCollection services,
        SearchEnvironment environment,
        IConfiguration configuration)
    {
        ArgumentNullException.ThrowIfNull(configuration);
        var liteApi = configuration.GetSection(LiteApiOptions.SectionName).Get<LiteApiOptions>() ?? new LiteApiOptions();
        var duffel = configuration.GetSection(DuffelOptions.SectionName).Get<DuffelOptions>() ?? new DuffelOptions();
        if (!liteApi.Enabled && !duffel.Enabled)
        {
            return false;
        }

        if (environment != SearchEnvironment.Sandbox)
        {
            throw new InvalidOperationException("Live suppliers are only approved for the Sandbox environment.");
        }

        if (liteApi.Enabled && !liteApi.HasSandboxKey)
        {
            throw new InvalidOperationException("Suppliers:LiteApi:PrivateKey must be a sandbox key.");
        }

        if (duffel.Enabled && !duffel.HasTestToken)
        {
            throw new InvalidOperationException("Suppliers:Duffel:AccessToken must be a test-mode token.");
        }

        services.TryAddSingleton(TimeProvider.System);
        services.TryAddSingleton<IIssuedOfferStore, InMemoryIssuedOfferStore>();
        var registry = CapabilityRegistry.CreateForSandboxSuppliers(liteApi.Enabled, duffel.Enabled);
        services.RemoveAll<CapabilityRegistry>();
        services.AddSingleton(registry);
        services.RemoveAll<ICapabilityRegistry>();
        services.AddSingleton<ICapabilityRegistry>(registry);
        services.RemoveAll<IHotelSearchProvider>();
        services.RemoveAll<IFlightSearchProvider>();
        services.RemoveAll<ICheckoutOfferResolver>();
        services.AddScoped<ICheckoutOfferResolver, IssuedOfferResolver>();
        services.AddScoped<IFlightSearchProvider, CompositeFlightSearchProvider>();
        if (liteApi.Enabled)
        {
            services.Configure<LiteApiOptions>(configuration.GetSection(LiteApiOptions.SectionName));
            services.AddHttpClient<LiteApiClient>(client => client.Timeout = TimeSpan.FromSeconds(60))
                .ConfigurePrimaryHttpMessageHandler(() => new SocketsHttpHandler { AllowAutoRedirect = false });
            services.AddSingleton<AirportCache>();
            services.AddScoped<IPlaceLookup, LiteApiPlaceLookup>();
            services.AddScoped<IHotelSearchProvider, LiteApiHotelSearchProvider>();
            services.AddScoped<LiteApiFlightSearchProvider>();
            services.AddScoped(provider => new FlightSupplier(
                LiteApiOptions.ProviderName, provider.GetRequiredService<LiteApiFlightSearchProvider>()));
        }

        if (duffel.Enabled)
        {
            services.Configure<DuffelOptions>(configuration.GetSection(DuffelOptions.SectionName));
            // Duffel asks for at least 130 seconds: airlines can take two minutes to confirm an order.
            services.AddHttpClient<DuffelClient>(client => client.Timeout = TimeSpan.FromSeconds(130))
                .ConfigurePrimaryHttpMessageHandler(() => new SocketsHttpHandler { AllowAutoRedirect = false });
            services.AddScoped<DuffelFlightSearchProvider>();
            services.AddScoped(provider => new FlightSupplier(
                DuffelOptions.ProviderName, provider.GetRequiredService<DuffelFlightSearchProvider>()));
        }

        return true;
    }
}

internal sealed record SearchRuntime(SearchEnvironment Environment, bool FixturesEnabled);
