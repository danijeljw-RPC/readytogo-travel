using System.Net.Http.Json;
using System.Text.Json;

namespace ReadyToGoTravel.Web.Client;

/// <summary>Staff booking views and legal holds. Failures are reported, never shown as "nothing found".</summary>
public sealed class StaffApiClient(HttpClient client)
{
    public Task<StaffResult<IReadOnlyList<StaffBookingSummary>>> FindBookingsAsync(string? query, CancellationToken cancellationToken = default) =>
        SendAsync<IReadOnlyList<StaffBookingSummary>>(
            HttpMethod.Get, $"/api/v1/staff/bookings?query={Uri.EscapeDataString(query ?? string.Empty)}", null, cancellationToken);

    public Task<StaffResult<StaffBookingDetail>> GetBookingAsync(Guid checkoutId, CancellationToken cancellationToken = default) =>
        SendAsync<StaffBookingDetail>(HttpMethod.Get, $"/api/v1/staff/bookings/{checkoutId}", null, cancellationToken);

    public Task<StaffResult<IReadOnlyList<StaffProblemCase>>> GetProblemCasesAsync(CancellationToken cancellationToken = default) =>
        SendAsync<IReadOnlyList<StaffProblemCase>>(HttpMethod.Get, "/api/v1/staff/problem-cases", null, cancellationToken);

    public Task<StaffResult<IReadOnlyList<LegalHoldView>>> GetLegalHoldsAsync(CancellationToken cancellationToken = default) =>
        SendAsync<IReadOnlyList<LegalHoldView>>(HttpMethod.Get, "/api/v1/retention/legal-holds", null, cancellationToken);

    public Task<StaffResult<LegalHoldView>> CreateLegalHoldAsync(CreateLegalHoldInput input, CancellationToken cancellationToken = default) =>
        SendAsync<LegalHoldView>(HttpMethod.Post, "/api/v1/retention/legal-holds", input, cancellationToken);

    public Task<StaffResult<LegalHoldView>> ReleaseLegalHoldAsync(Guid id, string releaseReason, CancellationToken cancellationToken = default) =>
        SendAsync<LegalHoldView>(HttpMethod.Post, $"/api/v1/retention/legal-holds/{id}/release", new { releaseReason }, cancellationToken);

    private async Task<StaffResult<T>> SendAsync<T>(HttpMethod method, string path, object? body, CancellationToken cancellationToken)
        where T : class
    {
        try
        {
            using var request = new HttpRequestMessage(method, path);
            request.Content = body is null ? null : JsonContent.Create(body, body.GetType());
            using var response = await client.SendAsync(request, cancellationToken);
            if (response.IsSuccessStatusCode)
            {
                return new StaffResult<T>(await response.Content.ReadFromJsonAsync<T>(cancellationToken), null);
            }

            var problem = response.Content.Headers.ContentType?.MediaType == "application/problem+json"
                ? await response.Content.ReadFromJsonAsync<StaffProblem>(cancellationToken)
                : null;
            return new StaffResult<T>(null, problem?.Code ?? $"http_{(int)response.StatusCode}");
        }
        catch (Exception exception) when (exception is HttpRequestException or TaskCanceledException or JsonException)
        {
            return new StaffResult<T>(null, "platform_unavailable");
        }
    }

    private sealed record StaffProblem(string? Code);
}

public sealed record StaffResult<T>(T? Value, string? ErrorCode)
    where T : class;

public sealed record StaffBookingSummary(
    Guid CheckoutId,
    string Status,
    string Summary,
    decimal Total,
    string Currency,
    IReadOnlyList<string> SupplierReferences,
    int ProblemCaseCount,
    DateTimeOffset CreatedAt);

public sealed record StaffBookingDetail(
    Guid CheckoutId,
    Guid CustomerId,
    Guid TripId,
    string Status,
    decimal Total,
    string Currency,
    DateTimeOffset CreatedAt,
    DateTimeOffset UpdatedAt,
    IReadOnlyList<StaffBookingTraveller> Travellers,
    IReadOnlyList<StaffBookingComponent> Components,
    IReadOnlyList<StaffBookingPayment> Payments,
    IReadOnlyList<StaffProblemCase> ProblemCases);

public sealed record StaffBookingTraveller(string Name, bool IsMinor);

public sealed record StaffBookingComponent(
    Guid ComponentBookingId,
    string Product,
    string Detail,
    string Status,
    string Supplier,
    string? SupplierReference,
    string? FailureCode,
    DateTimeOffset? LastCheckedAt,
    IReadOnlyList<StaffBookingChange> Changes);

public sealed record StaffBookingChange(int Version, DateTimeOffset ObservedAt, string Source, string Severity);

public sealed record StaffBookingPayment(
    decimal Amount,
    string Currency,
    string Status,
    string PaymentReference,
    string? FailureCode,
    DateTimeOffset CreatedAt);

public sealed record StaffProblemCase(
    Guid Id,
    string Category,
    string Reason,
    Guid? CheckoutId,
    Guid? ComponentBookingId,
    DateTimeOffset CreatedAt);

public sealed record LegalHoldView(
    Guid Id,
    string MatterReference,
    string Reason,
    string AuthorizedOwnerSubject,
    DateTimeOffset CreatedAtUtc,
    DateTimeOffset ReviewByUtc,
    DateTimeOffset? ReleasedAtUtc,
    string? ReleaseReason,
    bool IsActive,
    IReadOnlyList<LegalHoldScopeView> Scopes);

public sealed record LegalHoldScopeView(string RecordClass, Guid? CustomerId, Guid? ComponentBookingId, Guid? SupportTicketId);

public sealed record CreateLegalHoldInput(
    string MatterReference,
    string Reason,
    DateTimeOffset ReviewByUtc,
    IReadOnlyList<LegalHoldScopeView> Scopes);
