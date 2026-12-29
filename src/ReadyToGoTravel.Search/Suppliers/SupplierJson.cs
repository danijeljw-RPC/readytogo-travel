using System.Globalization;
using System.Text.Json;

namespace ReadyToGoTravel.Search.Suppliers;

/// <summary>Tolerant readers for supplier JSON, where fields are often null, absent or retyped.</summary>
public static class SupplierJson
{
    public static JsonElement? Property(this JsonElement element, string name) =>
        element.ValueKind == JsonValueKind.Object
        && element.TryGetProperty(name, out var value)
        && value.ValueKind is not (JsonValueKind.Null or JsonValueKind.Undefined)
            ? value
            : null;

    public static JsonElement? Path(this JsonElement element, params string[] names)
    {
        JsonElement? current = element;
        foreach (var name in names)
        {
            current = current?.Property(name);
        }

        return current;
    }

    public static string? Text(this JsonElement element, params string[] names)
    {
        var value = element.Path(names);
        var text = value?.ValueKind switch
        {
            JsonValueKind.String => value.Value.GetString(),
            JsonValueKind.Number => value.Value.GetRawText(),
            _ => null,
        };
        return string.IsNullOrWhiteSpace(text) ? null : text.Trim();
    }

    public static decimal? Number(this JsonElement element, params string[] names)
    {
        var value = element.Path(names);
        return value?.ValueKind switch
        {
            JsonValueKind.Number when value.Value.TryGetDecimal(out var number) => number,
            JsonValueKind.String when decimal.TryParse(
                value.Value.GetString(), NumberStyles.Number, CultureInfo.InvariantCulture, out var number) => number,
            _ => null,
        };
    }

    public static bool? Flag(this JsonElement element, params string[] names) =>
        element.Path(names)?.ValueKind switch
        {
            JsonValueKind.True => true,
            JsonValueKind.False => false,
            _ => null,
        };

    public static DateTime? LocalTime(this JsonElement element, params string[] names) =>
        DateTime.TryParse(element.Text(names), CultureInfo.InvariantCulture, DateTimeStyles.None, out var value)
            ? value
            : null;

    public static DateTimeOffset? Instant(this JsonElement element, params string[] names) =>
        DateTimeOffset.TryParse(
            element.Text(names), CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var value)
            ? value.ToUniversalTime()
            : null;

    public static IEnumerable<JsonElement> Items(this JsonElement element, params string[] names)
    {
        var value = names.Length == 0 ? element : element.Path(names);
        return value?.ValueKind == JsonValueKind.Array ? value.Value.EnumerateArray() : [];
    }

    /// <summary>Some endpoints wrap a single result in an array and others do not.</summary>
    public static JsonElement? FirstItem(this JsonElement element, params string[] names)
    {
        var value = element.Path(names);
        return value?.ValueKind == JsonValueKind.Array ? value.Value.EnumerateArray().Cast<JsonElement?>().FirstOrDefault() : value;
    }
}
