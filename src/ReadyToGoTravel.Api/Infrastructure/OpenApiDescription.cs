using System.Globalization;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.OpenApi;
using Microsoft.OpenApi;
using ReadyToGoTravel.Booking.Http;

namespace ReadyToGoTravel.Api.Infrastructure;

/// <summary>Adds what the endpoints alone don't say, so a client can be generated from the API description.</summary>
internal static class OpenApiDescription
{
    private const string SignedIn = "signedIn";
    private const string GuestLink = "guestLink";
    private const JsonSchemaType Numeric = JsonSchemaType.Integer | JsonSchemaType.Number;

    public static void Configure(OpenApiOptions options)
    {
        options.AddDocumentTransformer((document, _, _) =>
        {
            document.Info.Title = "Ready To Go Travel API";
            document.Components ??= new OpenApiComponents();
            document.Components.SecuritySchemes = new Dictionary<string, IOpenApiSecurityScheme>
            {
                [SignedIn] = new OpenApiSecurityScheme
                {
                    Type = SecuritySchemeType.Http,
                    Scheme = "bearer",
                    BearerFormat = "JWT",
                    Description = "Access token from the sign-in service.",
                },
                [GuestLink] = new OpenApiSecurityScheme
                {
                    Type = SecuritySchemeType.Http,
                    Scheme = "bearer",
                    Description = "Token from the link emailed to a guest who opened a support ticket.",
                },
            };
            return Task.CompletedTask;
        });
        options.AddOperationTransformer(DescribeOperationAsync);
        options.AddSchemaTransformer((schema, context, _) =>
        {
            // The API always writes numbers as numbers. It also reads them from strings, which
            // would otherwise give generated clients a "number or string" type for every price.
            if (schema.Type is { } type && (type & Numeric) != 0)
            {
                schema.Type = type & ~JsonSchemaType.String;
                schema.Pattern = null;
            }

            if (context.JsonTypeInfo.Type == typeof(ProblemDetails) && context.JsonPropertyInfo is null)
            {
                schema.Properties ??= new Dictionary<string, IOpenApiSchema>();
                schema.Properties["code"] = Text("Stable reason for the failure. Use this, not the title, to choose what to show.");
                schema.Properties["correlationId"] = Text("Quote this when asking for support.");
            }

            return Task.CompletedTask;
        });
    }

    private static async Task DescribeOperationAsync(
        OpenApiOperation operation,
        OpenApiOperationTransformerContext context,
        CancellationToken cancellationToken)
    {
        var metadata = context.Description.ActionDescriptor.EndpointMetadata;
        var needsSignIn = metadata.OfType<IAuthorizeData>().Any();
        var isGuest = context.Description.RelativePath?.Contains("/support/guest/", StringComparison.Ordinal) == true;
        if (needsSignIn || isGuest)
        {
            operation.Security =
            [
                new OpenApiSecurityRequirement
                {
                    [new OpenApiSecuritySchemeReference(needsSignIn ? SignedIn : GuestLink, context.Document)] = [],
                },
            ];
        }

        if (metadata.OfType<RequiresIdempotencyKey>().Any())
        {
            operation.Parameters ??= [];
            operation.Parameters.Add(new OpenApiParameter
            {
                Name = "Idempotency-Key",
                In = ParameterLocation.Header,
                Required = true,
                Description = "A new unique value for each action. Send the same value again when retrying it.",
                Schema = new OpenApiSchema { Type = JsonSchemaType.String },
            });
        }

        var problem = await context.GetOrCreateSchemaAsync(typeof(ProblemDetails), null, cancellationToken);
        context.Document?.AddComponent(nameof(ProblemDetails), problem);
        operation.Responses ??= [];
        AddProblem(StatusCodes.Status429TooManyRequests, "Too many requests. Wait a minute and try again.");
        if (needsSignIn)
        {
            AddProblem(StatusCodes.Status401Unauthorized, "Sign in first.");
            AddProblem(StatusCodes.Status403Forbidden, "This account cannot do that.");
        }

        void AddProblem(int status, string description) => operation.Responses.TryAdd(
            status.ToString(CultureInfo.InvariantCulture),
            new OpenApiResponse
            {
                Description = description,
                Content = new Dictionary<string, OpenApiMediaType>
                {
                    ["application/problem+json"] = new()
                    {
                        Schema = new OpenApiSchemaReference(nameof(ProblemDetails), context.Document),
                    },
                },
            });
    }

    private static OpenApiSchema Text(string description) => new()
    {
        Type = JsonSchemaType.String | JsonSchemaType.Null,
        Description = description,
    };
}
