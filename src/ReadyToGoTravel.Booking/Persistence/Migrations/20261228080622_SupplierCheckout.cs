using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace ReadyToGoTravel.Booking.Persistence.Migrations;

/// <inheritdoc />
public partial class SupplierCheckout : Migration
{
    /// <inheritdoc />
    protected override void Up(MigrationBuilder migrationBuilder)
    {
        migrationBuilder.CreateTable(
            name: "supplier_offers",
            schema: "booking",
            columns: table => new
            {
                offer_id = table.Column<string>(type: "character varying(64)", maxLength: 64, nullable: false),
                payload = table.Column<string>(type: "text", nullable: false),
                expires_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_supplier_offers", x => x.offer_id);
            });

        migrationBuilder.CreateTable(
            name: "supplier_prebooks",
            schema: "booking",
            columns: table => new
            {
                id = table.Column<Guid>(type: "uuid", nullable: false),
                operation_key = table.Column<string>(type: "character varying(160)", maxLength: 160, nullable: false),
                payment_reference = table.Column<string>(type: "character varying(80)", maxLength: 80, nullable: false),
                checkout_id = table.Column<Guid>(type: "uuid", nullable: false),
                offer_id = table.Column<string>(type: "character varying(64)", maxLength: 64, nullable: false),
                provider = table.Column<string>(type: "character varying(40)", maxLength: 40, nullable: false),
                product = table.Column<string>(type: "character varying(16)", maxLength: 16, nullable: false),
                supplier_prebook_id = table.Column<string>(type: "character varying(255)", maxLength: 255, nullable: true),
                supplier_transaction_id = table.Column<string>(type: "character varying(255)", maxLength: 255, nullable: true),
                protected_details = table.Column<string>(type: "text", nullable: true),
                browser_token_hash = table.Column<string>(type: "character varying(64)", maxLength: 64, nullable: false),
                return_to = table.Column<string>(type: "character varying(20)", maxLength: 20, nullable: false),
                amount = table.Column<decimal>(type: "numeric(18,2)", precision: 18, scale: 2, nullable: false),
                currency = table.Column<string>(type: "character varying(3)", maxLength: 3, nullable: false),
                status = table.Column<string>(type: "character varying(20)", maxLength: 20, nullable: false),
                booking_reference = table.Column<string>(type: "character varying(255)", maxLength: 255, nullable: true),
                created_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                expires_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_supplier_prebooks", x => x.id);
            });

        migrationBuilder.CreateIndex(
            name: "IX_supplier_offers_expires_at",
            schema: "booking",
            table: "supplier_offers",
            column: "expires_at");

        migrationBuilder.CreateIndex(
            name: "IX_supplier_prebooks_booking_reference",
            schema: "booking",
            table: "supplier_prebooks",
            column: "booking_reference");

        migrationBuilder.CreateIndex(
            name: "IX_supplier_prebooks_browser_token_hash",
            schema: "booking",
            table: "supplier_prebooks",
            column: "browser_token_hash",
            unique: true);

        migrationBuilder.CreateIndex(
            name: "IX_supplier_prebooks_expires_at",
            schema: "booking",
            table: "supplier_prebooks",
            column: "expires_at");

        migrationBuilder.CreateIndex(
            name: "IX_supplier_prebooks_operation_key",
            schema: "booking",
            table: "supplier_prebooks",
            column: "operation_key",
            unique: true);

        migrationBuilder.CreateIndex(
            name: "IX_supplier_prebooks_payment_reference",
            schema: "booking",
            table: "supplier_prebooks",
            column: "payment_reference",
            unique: true);
    }

    /// <inheritdoc />
    protected override void Down(MigrationBuilder migrationBuilder)
    {
        migrationBuilder.DropTable(
            name: "supplier_offers",
            schema: "booking");

        migrationBuilder.DropTable(
            name: "supplier_prebooks",
            schema: "booking");
    }
}
