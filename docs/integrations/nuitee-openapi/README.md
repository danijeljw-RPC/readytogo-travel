<!-- markdownlint-disable MD013 -->

# Nuitee Connect OpenAPI Specs

Vendor OpenAPI specifications for Nuitee Connect (LiteAPI), downloaded from `https://docs.liteapi.travel/openapi/`. Each `YYYY-MM-DD/` folder is a complete snapshot taken on that date (UTC), with a `SHA256SUMS` file. The newest folder is the current contract.

These files are vendor-owned. Do not edit them by hand; fix generator naming or other problems in our own config instead.

## Refreshing

```bash
scripts/fetch-nuitee-openapi.sh
```

The script downloads all specs into a temporary directory, hashes them and compares the hashes with the latest snapshot's `SHA256SUMS`. A new dated folder is written only when something differs.

| Exit code | Meaning |
|---|---|
| `0` | Unchanged. Nothing written. |
| `1` | Error (download failed or invalid JSON). Nothing written. |
| `3` | Changed. A new snapshot folder was written, and the changed files are listed. |

To see what changed between snapshots, diff the two folders, for example `diff <(jq -S . OLD/api-booking.json) <(jq -S . NEW/api-booking.json)`.

## Specs

| File | Covers |
|---|---|
| `api-search.json` | Hotel rate search |
| `api-booking.json` | Hotel prebook, book, retrieve, cancel |
| `openapiflights.json` | Flight search, prebook, booking, post-ticketing services, static flight data |
| `api-experiences.json` | Tours and activities |
| `api-hotel-data.json` | Hotel content, images, amenities, policies |
| `api-loyalty.json` | Member pricing, tiers, loyalty identifiers |
| `api-vouchers.json` | Voucher issuance, redemption, tracking |
| `api-analytics.json` | Reporting |
| `api-price-index.json` | Price index |
| `api-mapping.json` | Mapping partner hotel inventories to Nuitee catalogue IDs |
