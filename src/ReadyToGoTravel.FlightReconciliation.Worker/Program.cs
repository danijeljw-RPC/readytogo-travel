using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;
using ReadyToGoTravel.Booking;
using ReadyToGoTravel.BuildingBlocks.Hosting;
using ReadyToGoTravel.Consumer;
using ReadyToGoTravel.FlightReconciliation.Worker;
using ReadyToGoTravel.Retention;
using ReadyToGoTravel.Search;
using ReadyToGoTravel.Search.Capabilities;

var builder = Host.CreateApplicationBuilder(args);
builder.Services.AddOptions<CooperativeWorkerOptions>()
    .BindConfiguration("Worker")
    .Validate(options => options.IdleDelay > TimeSpan.Zero, "Worker:IdleDelay must be positive.")
    .ValidateOnStart();
builder.Services.AddWorkerHealthPublishing();
var connectionString = builder.Configuration.GetConnectionString("Booking")
    ?? throw new InvalidOperationException("ConnectionStrings:Booking is required.");
var environmentValue = builder.Configuration["Booking:Environment"] ?? "Production";
if (!Enum.TryParse<SearchEnvironment>(environmentValue, true, out var environment))
{
    throw new InvalidOperationException("Booking:Environment must be Sandbox or Production.");
}

builder.Services.AddConsumerModule((_, options) => options.UseNpgsql(connectionString));
builder.Services.AddBookingModule(
    (_, options) => options.UseNpgsql(connectionString),
    environment,
    builder.Configuration.GetValue<bool>("Booking:EnableFixtures"));
if (builder.Services.AddSandboxSuppliers(environment, builder.Configuration))
{
    // Only the API finishes payments; workers just retrieve bookings.
    builder.Services.AddLiveSupplierCheckout(builder.Configuration, completePayments: false);
}

// The booking and consumer modules need the legal hold check, although this host runs no deletions.
var retentionConnectionString = builder.Configuration.GetConnectionString("Retention") ?? connectionString;
builder.Services.AddRetentionModule((_, options) => options.UseNpgsql(retentionConnectionString));
builder.Services.AddHostedService<Worker>();

var host = builder.Build();
host.Run();
