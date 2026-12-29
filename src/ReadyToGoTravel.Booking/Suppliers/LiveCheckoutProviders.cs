using System.Security.Cryptography;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using ReadyToGoTravel.Booking.Checkout;
using ReadyToGoTravel.Booking.Providers;
using ReadyToGoTravel.Search.Offers;
using ReadyToGoTravel.Search.Suppliers;

namespace ReadyToGoTravel.Booking.Suppliers;

/// <summary>Holds the offer with its supplier and opens our hosted payment page for it.</summary>
internal sealed class LiveCustomerPaymentProvider(
    IEnumerable<ISupplierCheckout> suppliers,
    IIssuedOfferStore offers,
    SupplierPrebookStore prebooks,
    HostedPaymentVerifier verifier,
    IOptions<HostedPaymentOptions> options,
    ILogger<LiveCustomerPaymentProvider> logger,
    TimeProvider timeProvider) : ICustomerPaymentProvider
{
    private static readonly TimeSpan PaymentWindow = TimeSpan.FromMinutes(30);

    public async Task<HostedPaymentPreparation> PrepareAsync(
        CustomerPaymentPlan plan,
        string operationKey,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(plan);
        if (await prebooks.FindByOperationAsync(operationKey, cancellationToken) is { } existing
            && prebooks.Details(existing) is { } existingDetails)
        {
            return Preparation(existing, existingDetails.BrowserToken);
        }

        var component = plan.Components.Single();
        var party = plan.Party ?? throw new InvalidOperationException("Supplier checkout needs the booking contact.");
        if (!IssuedOffer.TryParseBinding(component.ProviderBinding, out var provider, out var offerId))
        {
            throw new InvalidOperationException("The checkout is not bound to a live supplier offer.");
        }

        var offer = await offers.FindAsync(offerId, cancellationToken)
            ?? throw new SupplierRequestException(provider, "offer lookup", SupplierFailureKind.NotFound, null, null);
        SupplierHold hold;
        try
        {
            hold = await suppliers.Single(value => value.Provider == provider).HoldAsync(offer, party, cancellationToken);
        }
        catch (SupplierRequestException exception)
        {
            logger.SupplierHoldFailed(exception);
            throw;
        }

        var total = decimal.Round(hold.Total, 2);
        if (total != offer.Total || hold.Currency != offer.Currency || hold.Terms != offer.Terms)
        {
            await offers.ReplaceAsync(
                offer with
                {
                    Total = total,
                    Currency = hold.Currency,
                    Terms = hold.Terms,
                    ProductDetail = IssuedOffer.LimitDetail(
                        offer.ProductDetail.Replace(offer.Terms, hold.Terms, StringComparison.Ordinal)),
                },
                cancellationToken);
            throw new SupplierOfferChangedException();
        }

        if (hold.PaymentSecret is not null && !HostedPaymentVerifier.IsSupportedSecret(hold.PaymentSecret))
        {
            // Without a way to check the payment, taking one would be unsafe.
            throw new SupplierRequestException(provider, "payment preparation", SupplierFailureKind.Unavailable, null, "unsupported_payment_form");
        }

        var token = Convert.ToHexString(RandomNumberGenerator.GetBytes(32)).ToLowerInvariant();
        var now = timeProvider.GetUtcNow().ToUniversalTime();
        var prebook = new SupplierPrebook
        {
            Id = Guid.CreateVersion7(now),
            OperationKey = operationKey,
            PaymentReference = $"rtgtpay_{Guid.CreateVersion7(now):N}",
            CheckoutId = Guid.ParseExact(plan.CheckoutReference, "N"),
            OfferId = offerId,
            Provider = provider,
            Product = component.Product,
            SupplierPrebookId = hold.PrebookId,
            SupplierTransactionId = hold.TransactionId,
            ProtectedDetails = prebooks.Protect(new PrebookDetails(token, hold.PaymentSecret, party)),
            BrowserTokenHash = SupplierPrebookStore.Hash(token),
            ReturnTo = plan.ReturnTo ?? string.Empty,
            Amount = total,
            Currency = hold.Currency,
            Status = SupplierPrebookStatus.AwaitingPayment,
            CreatedAt = now,
            ExpiresAt = now + PaymentWindow,
        };
        await prebooks.AddAsync(prebook, cancellationToken);
        return Preparation(prebook, token);
    }

    public Task<CustomerPaymentStatusResult> RetrieveAsync(
        string paymentReference,
        CancellationToken cancellationToken = default) => CheckAsync(paymentReference, null, cancellationToken);

    /// <summary>What the browser says is never trusted; the payment itself is read back.</summary>
    public Task<CustomerPaymentStatusResult> CompleteReturnAsync(
        string paymentReference,
        string completionReference,
        CancellationToken cancellationToken = default) => CheckAsync(paymentReference, completionReference, cancellationToken);

    private async Task<CustomerPaymentStatusResult> CheckAsync(
        string paymentReference,
        string? completionReference,
        CancellationToken cancellationToken)
    {
        var prebook = await prebooks.FindByPaymentAsync(paymentReference, cancellationToken);
        var details = prebook is null ? null : prebooks.Details(prebook);
        if (prebook is null || details is null)
        {
            return new CustomerPaymentStatusResult(paymentReference, PaymentProviderStatus.OutcomeUnknown, null, null);
        }

        // Without a payment secret this is a supplier test-mode balance: the labelled test button,
        // which sends the page's own token back, stands in for a card payment.
        var status = details.PaymentSecret is { } secret
            ? await verifier.VerifyAsync(secret, prebook.Amount, prebook.Currency, cancellationToken)
            : completionReference == details.BrowserToken
                ? PaymentProviderStatus.Captured
                : PaymentProviderStatus.ActionRequired;
        return new CustomerPaymentStatusResult(
            paymentReference,
            status,
            prebook.SupplierTransactionId ?? paymentReference,
            status == PaymentProviderStatus.Failed ? "payment_cancelled" : null);
    }

    private HostedPaymentPreparation Preparation(SupplierPrebook prebook, string token) =>
        new(prebook.PaymentReference, token, prebook.ExpiresAt, PaymentProviderStatus.ActionRequired)
        {
            PaymentUrl = new Uri(options.Value.PublicBaseUrl, $"pay/{token}"),
        };
}

/// <summary>Suppliers collect the customer payment themselves, so settlement is only a reference.</summary>
internal sealed class SupplierCollectedSettlementProvider : ISupplierSettlementProvider
{
    public Task<SupplierSettlementInstruction> CreateInstructionAsync(
        SupplierSettlementPlan plan,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(plan);
        return Task.FromResult(new SupplierSettlementInstruction(
            plan.PaymentReference, plan.ProviderBinding, plan.Amount, plan.Currency));
    }
}

/// <summary>Sends each booking to the supplier that issued its offer.</summary>
internal sealed class LiveBookingProvider(
    IEnumerable<ISupplierCheckout> suppliers,
    IIssuedOfferStore offers,
    SupplierPrebookStore prebooks) : IBookingProvider, IBookingCancellationProvider
{
    public async Task<BookingProviderExecutionResult> BookAsync(
        BookingCommand command,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(command);
        var prebook = await prebooks.FindByPaymentAsync(command.PaymentReference, cancellationToken);
        var offer = prebook is null ? null : await offers.FindAsync(prebook.OfferId, cancellationToken);
        if (prebook?.BookingReference is { } booked)
        {
            // An earlier attempt booked this but stopped before the checkout recorded it.
            return await RetrieveAsync(booked, cancellationToken);
        }

        if (prebook is null || offer is null || prebook.OfferId != command.OfferId
            || prebooks.Details(prebook) is not { } details)
        {
            return new BookingProviderExecutionResult(BookingProviderStatus.Failed, null, "booking_details_unavailable");
        }

        var result = await Supplier(prebook).BookAsync(
            new SupplierBookingRequest(prebook, offer, details.Party, $"rtgt-{command.IdempotencyKey[^32..]}"),
            cancellationToken);
        if (result.ExternalReference is not null)
        {
            // Not cancellable: the supplier has booked, so this record must be kept.
            await prebooks.MarkBookedAsync(prebook.Id, result.ExternalReference, CancellationToken.None);
        }
        else if (result.Status == BookingProviderStatus.Failed && result.ErrorCode != BookingProviderErrors.PaymentNotCompleted)
        {
            await prebooks.EraseDetailsAsync(prebook.Id, CancellationToken.None);
        }

        return result;
    }

    public async Task<BookingProviderExecutionResult> RetrieveAsync(
        string externalReference,
        CancellationToken cancellationToken = default)
    {
        var prebook = await FindAsync(externalReference, cancellationToken);
        return await Supplier(prebook).RetrieveAsync(prebook.Product, externalReference, cancellationToken);
    }

    public async Task<CancellationQuote> QuoteAsync(string externalReference, CancellationToken cancellationToken = default)
    {
        var prebook = await FindAsync(externalReference, cancellationToken);
        return await Supplier(prebook).QuoteAsync(prebook.Product, externalReference, cancellationToken);
    }

    public async Task<CancellationResult> CancelAsync(string externalReference, CancellationToken cancellationToken = default)
    {
        var prebook = await FindAsync(externalReference, cancellationToken);
        return await Supplier(prebook).CancelAsync(prebook.Product, externalReference, cancellationToken);
    }

    private ISupplierCheckout Supplier(SupplierPrebook prebook) =>
        suppliers.SingleOrDefault(value => value.Provider == prebook.Provider)
        ?? throw new SupplierRequestException(prebook.Provider, "booking", SupplierFailureKind.Unavailable, null, "supplier_disabled");

    private async Task<SupplierPrebook> FindAsync(string externalReference, CancellationToken cancellationToken) =>
        await prebooks.FindByBookingAsync(externalReference, cancellationToken)
        ?? throw new SupplierRequestException("unknown", "booking lookup", SupplierFailureKind.NotFound, null, null);
}
