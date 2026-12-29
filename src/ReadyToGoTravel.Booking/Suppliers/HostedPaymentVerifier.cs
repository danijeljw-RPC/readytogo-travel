using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.Extensions.Options;
using ReadyToGoTravel.Booking.Providers;
using ReadyToGoTravel.Search.SupplierIntegrations.LiteApi;
using ReadyToGoTravel.Search.Suppliers;

namespace ReadyToGoTravel.Booking.Suppliers;

/// <summary>
/// Reads the real state of a supplier-hosted payment before anything is booked. The supplier's
/// sandbox accepted a flight booking whose payment was never completed, so the supplier's own
/// check is not relied on. Uses the same publishable key and client secret as the payment form.
/// </summary>
internal sealed class HostedPaymentVerifier(HttpClient http, IOptions<HostedPaymentOptions> options)
{
    private static readonly HashSet<string> ZeroDecimalCurrencies =
        new(["BIF", "CLP", "DJF", "GNF", "JPY", "KMF", "KRW", "MGA", "PYG", "RWF", "UGX", "VND", "VUV", "XAF", "XOF", "XPF"], StringComparer.OrdinalIgnoreCase);

    public static bool IsSupportedSecret(string secret) => PaymentIntentId(secret) is not null;

    public async Task<PaymentProviderStatus> VerifyAsync(
        string secret,
        decimal amount,
        string currency,
        CancellationToken cancellationToken)
    {
        var id = PaymentIntentId(secret) ?? throw Unavailable(null);
        try
        {
            using var configRequest = new HttpRequestMessage(HttpMethod.Post, "https://payment-wrapper.liteapi.travel/config")
            {
                Content = JsonContent.Create(new { publicKey = options.Value.FormEnvironment }),
            };
            var config = await SendAsync(configRequest, cancellationToken);
            if (config.Text("provider", "origin") != "stripe" || config.Text("publicKey") is not { } publicKey)
            {
                throw Unavailable(null);
            }

            using var request = new HttpRequestMessage(
                HttpMethod.Get,
                $"https://api.stripe.com/v1/payment_intents/{id}?client_secret={Uri.EscapeDataString(secret)}");
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", publicKey);
            var intent = await SendAsync(request, cancellationToken);
            var status = Map(intent.Text("status"));
            var expected = amount * (ZeroDecimalCurrencies.Contains(currency) ? 1m : 100m);
            var matches = string.Equals(intent.Text("currency"), currency, StringComparison.OrdinalIgnoreCase)
                && intent.Number("amount") == expected;
            return status is PaymentProviderStatus.Captured or PaymentProviderStatus.Authorised && !matches
                ? PaymentProviderStatus.OutcomeUnknown
                : status;
        }
        catch (Exception exception) when (exception is HttpRequestException or JsonException
            || (exception is OperationCanceledException && !cancellationToken.IsCancellationRequested))
        {
            throw Unavailable(exception);
        }
    }

    private async Task<JsonElement> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        using var response = await http.SendAsync(request, cancellationToken);
        response.EnsureSuccessStatusCode();
        return await response.Content.ReadFromJsonAsync<JsonElement>(cancellationToken);
    }

    private static PaymentProviderStatus Map(string? status) => status switch
    {
        "succeeded" => PaymentProviderStatus.Captured,
        "requires_capture" => PaymentProviderStatus.Authorised,
        "processing" => PaymentProviderStatus.Processing,
        "canceled" => PaymentProviderStatus.Failed,
        "requires_payment_method" or "requires_confirmation" or "requires_action" => PaymentProviderStatus.ActionRequired,
        _ => PaymentProviderStatus.OutcomeUnknown,
    };

    private static string? PaymentIntentId(string secret)
    {
        var end = secret.IndexOf("_secret_", StringComparison.Ordinal);
        return end > 3 && secret.StartsWith("pi_", StringComparison.Ordinal)
            && secret.All(character => char.IsAsciiLetterOrDigit(character) || character == '_')
            ? secret[..end]
            : null;
    }

    private static SupplierRequestException Unavailable(Exception? exception) => new(
        LiteApiOptions.ProviderName, "payment check", SupplierFailureKind.Unavailable, null, null, null, exception);
}
