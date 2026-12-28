using ReadyToGoTravel.Web.Components;

namespace ReadyToGoTravel.Web.Tests;

public sealed class StaffTextTests
{
    [Theory]
    [InlineData("BookingPending", "Booking pending")]
    [InlineData("supplier_declined_booking", "Supplier declined booking")]
    [InlineData(null, "")]
    public void CodesBecomePlainWords(string? code, string expected) => Assert.Equal(expected, StaffText.Words(code));

    [Fact]
    public void TimesAreShownInSydneyTime() => Assert.Equal(
        "11 Feb 2027, 11:00 Sydney",
        StaffText.Time(new DateTimeOffset(2027, 2, 11, 0, 0, 0, TimeSpan.Zero)));
}
