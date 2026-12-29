namespace ReadyToGoTravel.Booking.Http;

/// <summary>Marks an endpoint that rejects requests without an Idempotency-Key header, so the API description can say so.</summary>
public sealed record RequiresIdempotencyKey;
