using ReadyToGoTravel.Search.Capabilities;
using ReadyToGoTravel.Search.Checkout;

namespace ReadyToGoTravel.Search.Offers;

/// <summary>
/// Resolves live offers from the durable store. The stored price is the last price the supplier
/// confirmed; the supplier's own prebook, taken before payment, is the final price check.
/// </summary>
public sealed class IssuedOfferResolver(
    IIssuedOfferStore store,
    ICapabilityRegistry capabilities,
    TimeProvider timeProvider) : ICheckoutOfferResolver
{
    public async Task<CheckoutOfferResolutionResult> ResolveAsync(
        string offerId,
        SearchEnvironment environment,
        CancellationToken cancellationToken = default)
    {
        var offer = await store.FindAsync(offerId, cancellationToken);
        if (offer is null || offer.Environment != environment)
        {
            return CheckoutOfferResolutionResult.Failure("checkout_offer_not_found");
        }

        var product = offer.Product == CheckoutOfferProduct.Hotel ? SearchProduct.Accommodation : SearchProduct.Flight;
        if (!capabilities.IsEnabled(
                offer.Provider,
                environment,
                offer.PointOfSale,
                product,
                SearchOperation.Booking,
                offer.CarrierCode))
        {
            return CheckoutOfferResolutionResult.Failure("booking_capability_unavailable");
        }

        var now = timeProvider.GetUtcNow().ToUniversalTime();
        return offer.ExpiresAt <= now
            ? CheckoutOfferResolutionResult.Failure("checkout_offer_expired")
            : CheckoutOfferResolutionResult.Success(
                new CheckoutOffer(
                    offer.Product,
                    offer.OfferId,
                    offer.ProductDetail,
                    offer.Total,
                    offer.Currency,
                    offer.TermsHash,
                    offer.Revision,
                    offer.ExpiresAt,
                    now),
                offer.ProviderBinding);
    }
}
