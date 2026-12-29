using System.Globalization;
using System.Text;

namespace ReadyToGoTravel.Web.Components;

/// <summary>Turns API codes and times into words staff can read.</summary>
public static class StaffText
{
    private static readonly TimeZoneInfo Sydney = TimeZoneInfo.FindSystemTimeZoneById("Australia/Sydney");

    /// <summary>"BookingPending" and "supplier_declined_booking" both become plain words.</summary>
    public static string Words(string? code)
    {
        if (string.IsNullOrWhiteSpace(code))
        {
            return string.Empty;
        }

        var text = new StringBuilder(code.Length + 8);
        foreach (var character in code)
        {
            if (character is '_' or '-' || char.IsWhiteSpace(character))
            {
                text.Append(' ');
                continue;
            }

            if (char.IsUpper(character) && text.Length > 0 && text[^1] != ' ')
            {
                text.Append(' ');
            }

            text.Append(text.Length == 0 ? char.ToUpperInvariant(character) : char.ToLowerInvariant(character));
        }

        return text.ToString();
    }

    public static string Time(DateTimeOffset value) =>
        TimeZoneInfo.ConvertTime(value, Sydney).ToString("d MMM yyyy, HH:mm", CultureInfo.InvariantCulture) + " Sydney";

    public static string Money(string currency, decimal amount) =>
        string.Create(CultureInfo.InvariantCulture, $"{currency} {amount:N2}");

    public static string Tone(string status) => status switch
    {
        "Completed" or "Confirmed" or "Captured" or "Closed" => "good",
        "Failed" or "RequiresSupport" or "OutcomeUnknown" or "PartiallyFailed" => "bad",
        "BookingPending" or "PaymentPending" or "Unknown" or "RefundRequired" or "Authorised" or "Processing" => "wait",
        _ => "plain",
    };
}
