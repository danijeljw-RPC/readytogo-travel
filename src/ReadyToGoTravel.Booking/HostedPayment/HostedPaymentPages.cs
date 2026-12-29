using System.Globalization;
using System.Net;
using System.Reflection;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.Options;
using ReadyToGoTravel.Booking.Application;
using ReadyToGoTravel.Booking.Checkout;
using ReadyToGoTravel.Booking.Suppliers;
using ReadyToGoTravel.Search.Offers;

namespace ReadyToGoTravel.Booking.HostedPayment;

/// <summary>
/// The dedicated payment page from ADR-0012. The unguessable link is the customer's only
/// credential, so these pages never show names, contact details or booking references.
/// </summary>
public static class HostedPaymentPages
{
    private static readonly Dictionary<string, string> Assets = new(StringComparer.Ordinal)
    {
        ["pay.css"] = "text/css",
        ["tokens.css"] = "text/css",
        ["pay.js"] = "text/javascript",
        ["brand-mark.svg"] = "image/svg+xml",
        ["favicon.svg"] = "image/svg+xml",
        ["flight.svg"] = "image/svg+xml",
        ["hotel.svg"] = "image/svg+xml",
        ["gabarito-latin.woff2"] = "font/woff2",
    };

    public static IEndpointRouteBuilder MapHostedPaymentPages(this IEndpointRouteBuilder endpoints, string rateLimitPolicy)
    {
        var pages = endpoints.MapGroup("/pay").RequireRateLimiting(rateLimitPolicy).ExcludeFromDescription();
        pages.MapGet("/assets/{name}", GetAsset);
        pages.MapGet("/{token}", ShowAsync);
        pages.MapGet("/{token}/return", ReturnAsync);
        pages.MapPost("/{token}/complete", CompleteAsync);
        return endpoints;
    }

    private static IResult GetAsset(string name, HttpContext context)
    {
        if (!Assets.TryGetValue(name, out var contentType))
        {
            return Results.NotFound();
        }

        context.Response.Headers.CacheControl = "public, max-age=3600";
        context.Response.Headers.XContentTypeOptions = "nosniff";
        return Results.Stream(
            Assembly.GetExecutingAssembly().GetManifestResourceStream($"HostedPayment.{name}")!, contentType);
    }

    private static async Task<IResult> ShowAsync(
        string token,
        SupplierPrebookStore prebooks,
        IIssuedOfferStore offers,
        IOptions<HostedPaymentOptions> options,
        TimeProvider timeProvider,
        HttpContext context,
        CancellationToken cancellationToken)
    {
        if (await prebooks.FindByTokenAsync(token, cancellationToken) is not { } prebook)
        {
            return Message(context, "We can't find this payment", "Check the link, or go back to the app and start again.", StatusCodes.Status404NotFound);
        }

        if (prebook.Status == SupplierPrebookStatus.Booked)
        {
            return Message(context, "This trip is already booked", "There is nothing more to pay. You can close this page and return to the app.");
        }

        var details = prebooks.Details(prebook);
        if (details is null || prebook.ExpiresAt <= timeProvider.GetUtcNow())
        {
            return Message(
                context,
                "This payment has expired",
                "The price was only held for a short time. If you have already paid, your booking will still be confirmed. Otherwise, search again to get a new price.",
                StatusCodes.Status410Gone);
        }

        var offer = await offers.FindAsync(prebook.OfferId, cancellationToken);
        var total = string.Create(CultureInfo.InvariantCulture, $"{prebook.Currency} {prebook.Amount:N2}");
        var summary = $"""
            <section aria-labelledby="summary">
              <h1 id="summary">{(prebook.Product == CheckoutProduct.Hotel ? "Your stay" : "Your flight")}</h1>
              <p class="detail">{Encode(offer?.ProductDetail ?? "Your selected trip")}</p>
              <div class="total"><span>Total to pay now</span><strong>{Encode(total)}</strong></div>
            </section>
            """;
        var unpaid = context.Request.Query.ContainsKey("unpaid")
            ? "<p class=\"error\" role=\"alert\">That payment was not completed, so you have not been booked. Try again below.</p>"
            : string.Empty;
        if (details.PaymentSecret is null)
        {
            return Page(context, "Pay for your trip", $"""
                <main data-mode="test">
                {summary}
                <section aria-labelledby="pay">
                  <h2 id="pay">Test payment</h2>
                  <p class="notice">Test mode. No card is needed and no money moves.</p>
                  <button class="button" id="test-pay" type="button">Complete test payment</button>
                  <p id="message" role="status" hidden></p>
                </section>
                </main>
                """);
        }

        return Page(context, "Pay for your trip", $"""
            <main data-mode="form" data-form-environment="{Encode(options.Value.FormEnvironment)}" data-secret="{Encode(details.PaymentSecret)}" data-amount="{prebook.Amount.ToString(CultureInfo.InvariantCulture)}" data-currency="{Encode(prebook.Currency)}" data-total="{Encode(total)}">
            {summary}
            <section aria-labelledby="pay">
              <h2 id="pay">Payment details</h2>
              {unpaid}{(options.Value.FormEnvironment == "sandbox" ? "<p class=\"notice\">Test mode. Use a test card; no money moves.</p>" : string.Empty)}
              <div id="payment-form"></div>
              <p id="message" class="error" role="alert" hidden></p>
              <p class="muted">Card details go straight to our travel partner's payment provider. We never see or store them.</p>
            </section>
            </main>
            <script src="https://payment-wrapper.liteapi.travel/dist/liteAPIPayment.js?v=a1"></script>
            """);
    }

    private static async Task<IResult> ReturnAsync(
        string token,
        SupplierPrebookStore prebooks,
        HttpContext context,
        CancellationToken cancellationToken) =>
        await prebooks.FindByTokenAsync(token, cancellationToken) is not { } prebook
            ? Message(context, "We can't find this payment", "Go back to the app and start again.", StatusCodes.Status404NotFound)
            : Page(context, "Confirming your booking", $"""
                <main class="single" data-mode="return">
                <section>
                  <img class="scene" src="/pay/assets/{(prebook.Product == CheckoutProduct.Hotel ? "hotel" : "flight")}.svg" alt="">
                  <h1>Confirming your booking</h1>
                  <p>Keep this page open. This usually takes less than a minute.</p>
                  <div class="progress" role="progressbar" aria-label="Confirming your booking"></div>
                  <p id="message" role="status" hidden></p>
                </section>
                </main>
                """);

    private static async Task<IResult> CompleteAsync(
        string token,
        bool? testPayment,
        SupplierPrebookStore prebooks,
        CheckoutService checkouts,
        IOptions<HostedPaymentOptions> options,
        HttpContext context,
        CancellationToken cancellationToken)
    {
        context.Response.Headers.CacheControl = "no-store";
        if (await prebooks.FindByTokenAsync(token, cancellationToken) is not { } prebook)
        {
            return Results.NotFound();
        }

        // Closing the browser must not stop a paid booking half way.
        var checkout = await checkouts.CompleteHostedPaymentAsync(
            prebook.CheckoutId, prebook.PaymentReference, testPayment == true ? token : "hosted-page", CancellationToken.None);
        var status = checkout?.Status switch
        {
            nameof(CheckoutStatus.Completed) => "confirmed",
            nameof(CheckoutStatus.BookingPending) => "pending",
            nameof(CheckoutStatus.PaymentPending) when checkout.Payments[^1].Status is "ActionRequired" => "unpaid",
            nameof(CheckoutStatus.PaymentPending) => "pending",
            nameof(CheckoutStatus.Failed) => "failed",
            _ => "support",
        };
        return Results.Json(new { status, location = Location(prebook, token, status, options.Value) });
    }

    private static string Location(SupplierPrebook prebook, string token, string status, HostedPaymentOptions options)
    {
        if (status == "unpaid")
        {
            return $"/pay/{token}?unpaid=1";
        }

        if (!options.ReturnTargets.TryGetValue(prebook.ReturnTo, out var target)
            && !options.ReturnTargets.TryGetValue("default", out target))
        {
            return $"/pay/{token}";
        }

        var separator = target.Contains('?', StringComparison.Ordinal) ? '&' : '?';
        var url = target.Contains("{checkoutId}", StringComparison.Ordinal)
            ? target.Replace("{checkoutId}", prebook.CheckoutId.ToString("D"), StringComparison.Ordinal)
            : $"{target}{separator}checkoutId={prebook.CheckoutId:D}";
        return $"{url}{(url.Contains('?', StringComparison.Ordinal) ? '&' : '?')}status={status}";
    }

    private static IResult Message(HttpContext context, string title, string body, int statusCode = StatusCodes.Status200OK) =>
        Page(context, title, $"""
            <main class="single"><section><h1>{Encode(title)}</h1><p>{Encode(body)}</p></section></main>
            """, statusCode);

    private static IResult Page(HttpContext context, string title, string body, int statusCode = StatusCodes.Status200OK)
    {
        var headers = context.Response.Headers;
        headers.CacheControl = "no-store";
        headers["Referrer-Policy"] = "no-referrer";
        headers.XContentTypeOptions = "nosniff";
        headers.XFrameOptions = "DENY";
        headers["X-Robots-Tag"] = "noindex";
        headers["Permissions-Policy"] = "payment=(self \"https://js.stripe.com\"), camera=(), microphone=(), geolocation=()";
        // The payment form styles itself inline; scripts are limited to ours, the form and its processor.
        headers.ContentSecurityPolicy =
            "default-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; img-src 'self' data: https://*.stripe.com; "
            + "font-src 'self'; style-src 'self' 'unsafe-inline'; "
            + "script-src 'self' https://payment-wrapper.liteapi.travel https://js.stripe.com https://*.js.stripe.com; "
            + "connect-src 'self' https://payment-wrapper.liteapi.travel https://api.stripe.com; "
            + "frame-src https://js.stripe.com https://*.js.stripe.com https://hooks.stripe.com";
        return Results.Content($"""
            <!DOCTYPE html>
            <html lang="en-AU">
            <head>
            <meta charset="utf-8">
            <meta name="viewport" content="width=device-width, initial-scale=1">
            <title>{Encode(title)} | Ready To Go Travel</title>
            <link rel="icon" href="/pay/assets/favicon.svg" type="image/svg+xml">
            <link rel="stylesheet" href="/pay/assets/tokens.css">
            <link rel="stylesheet" href="/pay/assets/pay.css">
            </head>
            <body>
            <header><img src="/pay/assets/brand-mark.svg" alt="">Ready To Go Travel</header>
            {body}
            <script src="/pay/assets/pay.js"></script>
            </body>
            </html>
            """, "text/html; charset=utf-8", statusCode: statusCode);
    }

    private static string Encode(string value) => WebUtility.HtmlEncode(value);
}
