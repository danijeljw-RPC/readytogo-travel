using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace ReadyToGoTravel.Booking.Suppliers;

internal sealed class SupplierOfferRecordConfiguration : IEntityTypeConfiguration<SupplierOfferRecord>
{
    public void Configure(EntityTypeBuilder<SupplierOfferRecord> builder)
    {
        builder.ToTable("supplier_offers");
        builder.HasKey(value => value.OfferId);
        builder.Property(value => value.OfferId).HasColumnName("offer_id").HasMaxLength(64);
        builder.Property(value => value.Payload).HasColumnName("payload").IsRequired();
        builder.Property(value => value.ExpiresAt).HasColumnName("expires_at").IsRequired();
        builder.HasIndex(value => value.ExpiresAt);
    }
}

internal sealed class SupplierPrebookConfiguration : IEntityTypeConfiguration<SupplierPrebook>
{
    public void Configure(EntityTypeBuilder<SupplierPrebook> builder)
    {
        builder.ToTable("supplier_prebooks");
        builder.HasKey(value => value.Id);
        builder.Property(value => value.Id).HasColumnName("id").ValueGeneratedNever();
        builder.Property(value => value.OperationKey).HasColumnName("operation_key").HasMaxLength(160).IsRequired();
        builder.Property(value => value.PaymentReference).HasColumnName("payment_reference").HasMaxLength(80).IsRequired();
        builder.Property(value => value.CheckoutId).HasColumnName("checkout_id");
        builder.Property(value => value.OfferId).HasColumnName("offer_id").HasMaxLength(64).IsRequired();
        builder.Property(value => value.Provider).HasColumnName("provider").HasMaxLength(40).IsRequired();
        builder.Property(value => value.Product).HasColumnName("product").HasConversion<string>().HasMaxLength(16).IsRequired();
        builder.Property(value => value.SupplierPrebookId).HasColumnName("supplier_prebook_id").HasMaxLength(255);
        builder.Property(value => value.SupplierTransactionId).HasColumnName("supplier_transaction_id").HasMaxLength(255);
        builder.Property(value => value.ProtectedDetails).HasColumnName("protected_details");
        builder.Property(value => value.BrowserTokenHash).HasColumnName("browser_token_hash").HasMaxLength(64).IsRequired();
        builder.Property(value => value.ReturnTo).HasColumnName("return_to").HasMaxLength(20).IsRequired();
        builder.Property(value => value.Amount).HasColumnName("amount").HasPrecision(18, 2);
        builder.Property(value => value.Currency).HasColumnName("currency").HasMaxLength(3).IsRequired();
        builder.Property(value => value.Status).HasColumnName("status").HasConversion<string>().HasMaxLength(20).IsRequired();
        builder.Property(value => value.BookingReference).HasColumnName("booking_reference").HasMaxLength(255);
        builder.Property(value => value.CreatedAt).HasColumnName("created_at").IsRequired();
        builder.Property(value => value.ExpiresAt).HasColumnName("expires_at").IsRequired();
        builder.HasIndex(value => value.OperationKey).IsUnique();
        builder.HasIndex(value => value.PaymentReference).IsUnique();
        builder.HasIndex(value => value.BrowserTokenHash).IsUnique();
        builder.HasIndex(value => value.BookingReference);
        builder.HasIndex(value => value.ExpiresAt);
    }
}
