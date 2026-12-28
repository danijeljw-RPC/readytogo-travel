using System.Security.Claims;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using ReadyToGoTravel.Booking.Application;

namespace ReadyToGoTravel.Booking.Http;

public static class BookingEndpoints
{
    public static RouteGroupBuilder MapBookingEndpoints(this RouteGroupBuilder group)
    {
        var checkouts = group.MapGroup("/checkouts")
            .RequireAuthorization("consumer")
            .RequireRateLimiting("checkout");
        Describe(checkouts.MapPost(string.Empty, CreateAsync).WithName("CreateCheckout").WithMetadata(new RequiresIdempotencyKey()), StatusCodes.Status201Created);
        Describe(checkouts.MapGet("/{checkoutId:guid}", GetAsync).WithName("GetCheckout"));
        checkouts.MapGet("/{checkoutId:guid}/history", GetHistoryAsync)
            .WithName("GetCheckoutHistory")
            .Produces<BookingHistoryResponse>()
            .ProducesProblem(StatusCodes.Status404NotFound);
        Describe(checkouts.MapPost("/{checkoutId:guid}/acceptance", AcceptAsync).WithName("AcceptCheckout").WithMetadata(new RequiresIdempotencyKey()));
        Describe(checkouts.MapPost("/{checkoutId:guid}/payment-session", PreparePaymentAsync).WithName("PreparePayment").WithMetadata(new RequiresIdempotencyKey()));
        Describe(checkouts.MapPost("/{checkoutId:guid}/payment-return", ReturnPaymentAsync).WithName("ReturnFromPayment").WithMetadata(new RequiresIdempotencyKey()));
        Describe(checkouts.MapPost("/{checkoutId:guid}/book", BookAsync).WithName("BookCheckout").WithMetadata(new RequiresIdempotencyKey()));
        Describe(checkouts.MapPost("/{checkoutId:guid}/recover", RecoverAsync).WithName("RefreshCheckout"));
        checkouts.MapGet("/{checkoutId:guid}/components/{componentId:guid}/cancellation-quote", QuoteCancellationAsync)
            .WithName("GetCancellationQuote")
            .Produces<CancellationQuoteResponse>()
            .ProducesProblem(StatusCodes.Status404NotFound)
            .ProducesProblem(StatusCodes.Status502BadGateway)
            .ProducesProblem(StatusCodes.Status503ServiceUnavailable);
        Describe(checkouts.MapPost("/{checkoutId:guid}/components/{componentId:guid}/cancellation", CancelAsync).WithName("CancelBooking").WithMetadata(new RequiresIdempotencyKey()));
        return group;
    }

    private static void Describe(RouteHandlerBuilder endpoint, int successStatus = StatusCodes.Status200OK) => endpoint
        .Produces<CheckoutResponse>(successStatus)
        .Produces<CheckoutResponse>(StatusCodes.Status202Accepted)
        .ProducesProblem(StatusCodes.Status400BadRequest)
        .ProducesProblem(StatusCodes.Status404NotFound)
        .ProducesProblem(StatusCodes.Status409Conflict)
        .ProducesProblem(StatusCodes.Status502BadGateway)
        .ProducesProblem(StatusCodes.Status503ServiceUnavailable);

    private static async Task<IResult> QuoteCancellationAsync(
        Guid checkoutId,
        Guid componentId,
        ClaimsPrincipal principal,
        BookingCancellationService service,
        HttpContext context,
        CancellationToken cancellationToken)
    {
        var result = await service.QuoteAsync(
            principal.FindFirstValue("sub")!, checkoutId, componentId, cancellationToken);
        return result.Value is not null
            ? Results.Ok(result.Value)
            : BookingHttpResults.From(context, new CheckoutServiceResult(result.StatusCode, null, result.ErrorCode));
    }

    private static async Task<IResult> CancelAsync(
        Guid checkoutId,
        Guid componentId,
        CancelBookingRequest request,
        ClaimsPrincipal principal,
        BookingCancellationService service,
        HttpContext context,
        CancellationToken cancellationToken) => TryGetIdempotencyKey(context, out var key)
            ? BookingHttpResults.From(
                context,
                await service.CancelAsync(
                    principal.FindFirstValue("sub")!, checkoutId, componentId, request, key, cancellationToken))
            : BookingHttpResults.MissingIdempotencyKey(context);

    private static async Task<IResult> CreateAsync(
        CreateCheckoutRequest request,
        ClaimsPrincipal principal,
        CheckoutService service,
        HttpContext context,
        CancellationToken cancellationToken)
    {
        if (!TryGetIdempotencyKey(context, out var key))
        {
            return BookingHttpResults.MissingIdempotencyKey(context);
        }

        var result = await service.CreateAsync(
            principal.FindFirstValue("sub")!,
            request,
            key,
            cancellationToken);
        return BookingHttpResults.From(context, result);
    }

    private static async Task<IResult> GetAsync(
        Guid checkoutId,
        ClaimsPrincipal principal,
        CheckoutService service,
        HttpContext context,
        CancellationToken cancellationToken) => BookingHttpResults.From(
            context,
            await service.GetAsync(principal.FindFirstValue("sub")!, checkoutId, cancellationToken));

    private static async Task<IResult> GetHistoryAsync(
        Guid checkoutId,
        ClaimsPrincipal principal,
        BookingHistoryService service,
        HttpContext context,
        CancellationToken cancellationToken)
    {
        var history = await service.GetAsync(
            principal.FindFirstValue("sub")!,
            checkoutId,
            cancellationToken);
        return history is null
            ? Results.Problem(
                statusCode: StatusCodes.Status404NotFound,
                extensions: new Dictionary<string, object?>
                {
                    ["code"] = "checkout_not_found",
                    ["correlationId"] = context.TraceIdentifier,
                })
            : Results.Ok(history);
    }

    private static async Task<IResult> AcceptAsync(
        Guid checkoutId,
        AcceptCheckoutRequest request,
        ClaimsPrincipal principal,
        CheckoutService service,
        HttpContext context,
        CancellationToken cancellationToken)
    {
        if (!TryGetIdempotencyKey(context, out var key))
        {
            return BookingHttpResults.MissingIdempotencyKey(context);
        }

        return BookingHttpResults.From(
            context,
            await service.AcceptAsync(
                principal.FindFirstValue("sub")!,
                checkoutId,
                request,
                key,
                cancellationToken));
    }

    private static async Task<IResult> PreparePaymentAsync(
        Guid checkoutId,
        PreparePaymentRequest request,
        ClaimsPrincipal principal,
        CheckoutService service,
        HttpContext context,
        CancellationToken cancellationToken)
    {
        if (!TryGetIdempotencyKey(context, out var key))
        {
            return BookingHttpResults.MissingIdempotencyKey(context);
        }

        return BookingHttpResults.From(
            context,
            await service.PreparePaymentAsync(
                principal.FindFirstValue("sub")!, checkoutId, request, key, cancellationToken));
    }

    private static async Task<IResult> ReturnPaymentAsync(
        Guid checkoutId,
        PaymentReturnRequest request,
        ClaimsPrincipal principal,
        CheckoutService service,
        HttpContext context,
        CancellationToken cancellationToken)
    {
        if (!TryGetIdempotencyKey(context, out var key))
        {
            return BookingHttpResults.MissingIdempotencyKey(context);
        }

        return BookingHttpResults.From(
            context,
            await service.ReturnPaymentAsync(
                principal.FindFirstValue("sub")!, checkoutId, request, key, cancellationToken));
    }

    private static async Task<IResult> BookAsync(
        Guid checkoutId,
        EmptyCheckoutCommandRequest request,
        ClaimsPrincipal principal,
        CheckoutService service,
        HttpContext context,
        CancellationToken cancellationToken)
    {
        if (!TryGetIdempotencyKey(context, out var key))
        {
            return BookingHttpResults.MissingIdempotencyKey(context);
        }

        return BookingHttpResults.From(
            context,
            await service.BookAsync(
                principal.FindFirstValue("sub")!, checkoutId, request, key, cancellationToken));
    }

    // Recovery is intentionally exempt from Idempotency-Key because it only retrieves provider state
    // and converges durable records; it never initiates a charge, settlement, or supplier booking.
    private static async Task<IResult> RecoverAsync(
        Guid checkoutId,
        EmptyCheckoutCommandRequest request,
        ClaimsPrincipal principal,
        CheckoutService service,
        HttpContext context,
        CancellationToken cancellationToken) => BookingHttpResults.From(
            context,
            await service.RecoverAsync(
                principal.FindFirstValue("sub")!, checkoutId, request, cancellationToken));

    private static bool TryGetIdempotencyKey(HttpContext context, out string key)
    {
        key = context.Request.Headers["Idempotency-Key"].ToString();
        return !string.IsNullOrWhiteSpace(key) && key.Length <= 255;
    }
}
