using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.Extensions.Options;
using ReadyToGoTravel.Search.Suppliers;

namespace ReadyToGoTravel.Search.SupplierIntegrations.Duffel;

/// <summary>Duffel settings. Off by default; only test-mode tokens are accepted for now.</summary>
public sealed class DuffelOptions
{
    public const string SectionName = "Suppliers:Duffel";
    public const string ProviderName = "Duffel";

    public bool Enabled { get; set; }

    public string? AccessToken { get; set; }

    public Uri BaseUrl { get; set; } = new("https://api.duffel.com/");

    public int MaximumFlights { get; set; } = 40;

    public bool HasTestToken => AccessToken?.StartsWith("duffel_test_", StringComparison.Ordinal) == true;
}

/// <summary>Authenticated transport for Duffel API v2.</summary>
public sealed class DuffelClient(HttpClient http, IOptions<DuffelOptions> options)
{
    public Task<JsonElement> GetAsync(string path, string operation, CancellationToken cancellationToken) =>
        SendAsync(HttpMethod.Get, path, null, operation, cancellationToken);

    public Task<JsonElement> PostAsync(string path, object? data, string operation, CancellationToken cancellationToken) =>
        SendAsync(HttpMethod.Post, path, data, operation, cancellationToken);

    private async Task<JsonElement> SendAsync(
        HttpMethod method,
        string path,
        object? data,
        string operation,
        CancellationToken cancellationToken)
    {
        using var request = new HttpRequestMessage(method, new Uri(options.Value.BaseUrl, path));
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", options.Value.AccessToken);
        request.Headers.Add("Duffel-Version", "v2");
        request.Headers.Accept.ParseAdd("application/json");
        if (data is not null)
        {
            request.Content = JsonContent.Create(new { data });
        }

        try
        {
            using var response = await http.SendAsync(request, cancellationToken);
            var bytes = await response.Content.ReadAsByteArrayAsync(cancellationToken);
            JsonElement json = default;
            if (bytes.Length > 0)
            {
                try
                {
                    using var document = JsonDocument.Parse(bytes);
                    json = document.RootElement.Clone();
                }
                catch (JsonException) when (!response.IsSuccessStatusCode)
                {
                    // The status code alone classifies a non-JSON gateway error.
                }
            }

            if (response.IsSuccessStatusCode)
            {
                return json.Property("data") ?? default;
            }

            var error = json.FirstItem("errors");
            var code = error?.Text("code");
            throw new SupplierRequestException(
                DuffelOptions.ProviderName,
                operation,
                Classify(response.StatusCode, code),
                (int)response.StatusCode,
                code,
                error?.Text("message"));
        }
        catch (Exception exception) when (exception is HttpRequestException or JsonException
            || (exception is OperationCanceledException && !cancellationToken.IsCancellationRequested))
        {
            throw new SupplierRequestException(
                DuffelOptions.ProviderName, operation, SupplierFailureKind.Unavailable, null, null, null, exception);
        }
    }

    private static SupplierFailureKind Classify(HttpStatusCode statusCode, string? code) => (statusCode, code) switch
    {
        (HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden, _) => SupplierFailureKind.Unauthorised,
        (HttpStatusCode.NotFound, _) => SupplierFailureKind.NotFound,
        (_, "offer_expired" or "offer_no_longer_available") => SupplierFailureKind.NotFound,
        (_, "order_creation_already_attempted" or "offer_request_already_booked" or "duplicate_booking") =>
            SupplierFailureKind.Conflict,
        (HttpStatusCode.TooManyRequests, _) or ( >= HttpStatusCode.InternalServerError, _) => SupplierFailureKind.Unavailable,
        _ => SupplierFailureKind.Rejected,
    };
}
