using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.AspNetCore.Mvc.Testing;
using ReadyToGoTravel.Api;

namespace ReadyToGoTravel.Api.Tests;

public sealed class OpenApiDocumentTests(WebApplicationFactory<ApiAssemblyMarker> factory)
    : IClassFixture<WebApplicationFactory<ApiAssemblyMarker>>
{
    [Fact]
    public async Task EveryOperationHasAUniqueNameAndDescribesItsAnswer()
    {
        var operations = Operations(await DocumentAsync());

        Assert.NotEmpty(operations);
        Assert.Equal(operations.Count, operations.Select(item => Name(item.Operation)).Distinct().Count());
        foreach (var (route, operation) in operations)
        {
            Assert.False(string.IsNullOrEmpty(Name(operation)), route);
            var success = operation.GetProperty("responses").EnumerateObject()
                .Where(response => response.Name.StartsWith('2')).ToArray();
            Assert.True(success.Length > 0, route);
            Assert.All(success, response => Assert.True(
                response.Name == "204" || route.Contains("/webhooks/", StringComparison.Ordinal)
                    || response.Value.TryGetProperty("content", out _),
                $"{route} {response.Name} has no body"));
        }
    }

    [Fact]
    public async Task HeadersThatClientsMustSendAreDescribed()
    {
        var operations = Operations(await DocumentAsync()).ToDictionary(item => Name(item.Operation)!, item => item.Operation);

        Assert.True(operations["ListTrips"].GetProperty("security")[0].TryGetProperty("signedIn", out _));
        Assert.True(operations["GetGuestTicket"].GetProperty("security")[0].TryGetProperty("guestLink", out _));
        Assert.False(operations["SearchHotels"].TryGetProperty("security", out _));
        foreach (var name in new[] { "CreateCheckout", "AcceptCheckout", "PreparePayment", "ReturnFromPayment", "BookCheckout", "CancelBooking" })
        {
            Assert.Contains(operations[name].GetProperty("parameters").EnumerateArray(), parameter =>
                parameter.GetProperty("name").GetString() == "Idempotency-Key" && parameter.GetProperty("required").GetBoolean());
        }
    }

    [Fact]
    public async Task PricesAreNumbersAndProblemsCarryACode()
    {
        var schemas = (await DocumentAsync()).GetProperty("components").GetProperty("schemas");

        Assert.Equal("number", schemas.GetProperty("PriceHttpResponse").GetProperty("properties")
            .GetProperty("minimumTotal").GetProperty("type").GetString());
        Assert.True(schemas.GetProperty("ProblemDetails").GetProperty("properties").TryGetProperty("code", out _));
    }

    private async Task<JsonElement> DocumentAsync()
    {
        using var client = factory.CreateClient();
        return await client.GetFromJsonAsync<JsonElement>("/openapi/v1.json", CancellationToken.None);
    }

    private static string? Name(JsonElement operation) =>
        operation.TryGetProperty("operationId", out var name) ? name.GetString() : null;

    private static List<(string Route, JsonElement Operation)> Operations(JsonElement document) =>
        [.. document.GetProperty("paths").EnumerateObject().SelectMany(path => path.Value.EnumerateObject()
            .Select(operation => ($"{operation.Name} {path.Name}", operation.Value)))];
}
