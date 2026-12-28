namespace ReadyToGoTravel.Booking.Suppliers;

public sealed class HostedPaymentOptions
{
    public const string SectionName = "HostedPayment";

    /// <summary>Public address of the payment page, for example https://pay.readytogo.travel/.</summary>
    public Uri PublicBaseUrl { get; set; } = new("http://localhost:5080/");

    /// <summary>The supplier payment form's own environment name: "sandbox" or "live".</summary>
    public string FormEnvironment { get; set; } = "sandbox";

    /// <summary>
    /// Named places a customer may be sent after paying. "{checkoutId}" is replaced. Clients pick a
    /// name, never a URL, so the payment page cannot be used as an open redirect.
    /// </summary>
    public Dictionary<string, string> ReturnTargets { get; set; } = new(StringComparer.OrdinalIgnoreCase);

    /// <summary>Folder for the keys that encrypt waiting payment details. Share it between instances.</summary>
    public string? KeyDirectory { get; set; }
}
