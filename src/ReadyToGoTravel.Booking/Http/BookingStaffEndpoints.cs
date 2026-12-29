using System.Security.Claims;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.Logging;
using ReadyToGoTravel.Booking.Application;

namespace ReadyToGoTravel.Booking.Http;

public static partial class BookingStaffEndpoints
{
    public static RouteGroupBuilder MapBookingStaffEndpoints(this RouteGroupBuilder group)
    {
        var staff = group.MapGroup("/staff")
            .RequireAuthorization("support-agent")
            .RequireRateLimiting("support")
            .ProducesProblem(StatusCodes.Status401Unauthorized)
            .ProducesProblem(StatusCodes.Status403Forbidden);
        staff.MapGet("/bookings", FindAsync)
            .WithName("FindStaffBookings")
            .WithSummary("Find bookings by exact ID or supplier reference, or list the most recent.")
            .Produces<IReadOnlyList<StaffBookingSummary>>()
            .ProducesProblem(StatusCodes.Status400BadRequest);
        staff.MapGet("/bookings/{checkoutId:guid}", GetAsync)
            .WithName("GetStaffBooking")
            .WithSummary("Read one booking with its payments, supplier changes and problem cases.")
            .Produces<StaffBookingDetail>()
            .ProducesProblem(StatusCodes.Status404NotFound);
        staff.MapGet("/problem-cases", ListCasesAsync)
            .WithName("ListProblemCases")
            .WithSummary("List the most recent payments and bookings that need a person to look at them.")
            .Produces<IReadOnlyList<StaffProblemCase>>();
        return group;
    }

    private static async Task<IResult> FindAsync(
        string? query,
        BookingStaffService service,
        HttpContext context,
        CancellationToken cancellationToken) => query?.Length > 200
            ? Problem(context, StatusCodes.Status400BadRequest, "booking_query_invalid")
            : Results.Ok(await service.FindAsync(query, cancellationToken));

    private static async Task<IResult> GetAsync(
        Guid checkoutId,
        ClaimsPrincipal principal,
        BookingStaffService service,
        ILoggerFactory loggers,
        HttpContext context,
        CancellationToken cancellationToken)
    {
        var booking = await service.GetAsync(checkoutId, cancellationToken);
        if (booking is null)
        {
            return Problem(context, StatusCodes.Status404NotFound, "booking_not_found");
        }

        var logger = loggers.CreateLogger("ReadyToGoTravel.Booking.StaffAccess");
        var subject = principal.FindFirstValue("sub");
        BookingViewed(logger, subject, checkoutId);
        return Results.Ok(booking);
    }

    private static async Task<IResult> ListCasesAsync(BookingStaffService service, CancellationToken cancellationToken) =>
        Results.Ok(await service.ListProblemCasesAsync(cancellationToken));

    private static IResult Problem(HttpContext context, int statusCode, string code) => Results.Problem(
        statusCode: statusCode,
        extensions: new Dictionary<string, object?> { ["code"] = code, ["correlationId"] = context.TraceIdentifier });

    [LoggerMessage(Level = LogLevel.Information, Message = "Staff member {Subject} viewed booking {CheckoutId}.")]
    private static partial void BookingViewed(ILogger logger, string? subject, Guid checkoutId);
}
