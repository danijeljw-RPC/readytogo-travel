namespace ReadyToGoTravel.Search.SupplierIntegrations.LiteApi;

/// <summary>Nuitee Connect (LiteAPI) connection settings. The private key never leaves the API host.</summary>
public sealed class LiteApiOptions
{
    public const string SectionName = "Suppliers:LiteApi";
    public const string ProviderName = "LiteAPI";

    public bool Enabled { get; set; }

    public string? PrivateKey { get; set; }

    public Uri DataBaseUrl { get; set; } = new("https://api.liteapi.travel/v3.0/");

    public Uri BookingBaseUrl { get; set; } = new("https://book.liteapi.travel/v3.0/");

    public int MaximumHotels { get; set; } = 30;

    public int MaximumFlights { get; set; } = 40;

    public bool HasSandboxKey => PrivateKey?.StartsWith("sand", StringComparison.OrdinalIgnoreCase) == true;
}
