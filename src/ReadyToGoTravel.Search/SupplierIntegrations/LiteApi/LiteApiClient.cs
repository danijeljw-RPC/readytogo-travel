using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.Extensions.Options;
using ReadyToGoTravel.Search.Suppliers;

namespace ReadyToGoTravel.Search.SupplierIntegrations.LiteApi;

/// <summary>Authenticated transport for Nuitee Connect. Maps failures; holds no business rules.</summary>
public sealed class LiteApiClient(HttpClient http, IOptions<LiteApiOptions> options)
{
    public Task<JsonElement> GetDataAsync(string path, string operation, CancellationToken cancellationToken) =>
        SendAsync(HttpMethod.Get, new Uri(options.Value.DataBaseUrl, path), null, operation, cancellationToken);

    public Task<JsonElement> PostDataAsync(string path, object body, string operation, CancellationToken cancellationToken) =>
        SendAsync(HttpMethod.Post, new Uri(options.Value.DataBaseUrl, path), body, operation, cancellationToken);

    public Task<JsonElement> GetBookingAsync(string path, string operation, CancellationToken cancellationToken) =>
        SendAsync(HttpMethod.Get, new Uri(options.Value.BookingBaseUrl, path), null, operation, cancellationToken);

    public Task<JsonElement> PostBookingAsync(string path, object body, string operation, CancellationToken cancellationToken) =>
        SendAsync(HttpMethod.Post, new Uri(options.Value.BookingBaseUrl, path), body, operation, cancellationToken);

    public Task<JsonElement> PutBookingAsync(string path, string operation, CancellationToken cancellationToken) =>
        SendAsync(HttpMethod.Put, new Uri(options.Value.BookingBaseUrl, path), null, operation, cancellationToken);

    private async Task<JsonElement> SendAsync(
        HttpMethod method,
        Uri uri,
        object? body,
        string operation,
        CancellationToken cancellationToken)
    {
        using var request = new HttpRequestMessage(method, uri);
        request.Headers.Add("X-API-Key", options.Value.PrivateKey);
        request.Headers.Accept.ParseAdd("application/json");
        if (body is not null)
        {
            request.Content = JsonContent.Create(body);
        }

        try
        {
            using var response = await http.SendAsync(request, cancellationToken);
            var bytes = await response.Content.ReadAsByteArrayAsync(cancellationToken);
            JsonElement? json = null;
            if (bytes.Length > 0)
            {
                try
                {
                    using var document = JsonDocument.Parse(bytes);
                    json = document.RootElement.Clone();
                }
                catch (JsonException) when (!response.IsSuccessStatusCode)
                {
                    // Gateways answer with HTML; the status code alone classifies the failure.
                }
            }

            if (response.IsSuccessStatusCode)
            {
                // "No results" is a 204 or an empty body on the search endpoints, not a failure.
                return json ?? default;
            }

            var error = json?.Property("error");
            throw new SupplierRequestException(
                LiteApiOptions.ProviderName,
                operation,
                Classify(response.StatusCode),
                (int)response.StatusCode,
                error?.Property("code")?.ToString(),
                error?.Text("description") ?? error?.Text("message"));
        }
        catch (Exception exception) when (exception is HttpRequestException or JsonException
            || (exception is OperationCanceledException && !cancellationToken.IsCancellationRequested))
        {
            throw new SupplierRequestException(
                LiteApiOptions.ProviderName, operation, SupplierFailureKind.Unavailable, null, null, null, exception);
        }
    }

    private static SupplierFailureKind Classify(HttpStatusCode statusCode) => statusCode switch
    {
        HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden => SupplierFailureKind.Unauthorised,
        HttpStatusCode.NotFound or HttpStatusCode.Gone => SupplierFailureKind.NotFound,
        HttpStatusCode.Conflict => SupplierFailureKind.Conflict,
        // A redirect means our address is wrong, not that the customer's details are.
        >= HttpStatusCode.MultipleChoices and < HttpStatusCode.BadRequest => SupplierFailureKind.Unavailable,
        HttpStatusCode.RequestTimeout or HttpStatusCode.TooManyRequests => SupplierFailureKind.Unavailable,
        >= HttpStatusCode.InternalServerError => SupplierFailureKind.Unavailable,
        _ => SupplierFailureKind.Rejected,
    };
}
