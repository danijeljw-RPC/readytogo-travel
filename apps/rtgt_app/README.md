# Customer app

The Flutter app for `app.readytogo.travel`. `deploy/local/start.sh` in the repository root runs it with its own API and database.

```bash
flutter analyze
flutter test
frk build web --prod --no-bump
```

- `lib/l10n/*.arb` holds the text, one file for each language. A test fails if a language is missing any.
- The API writes emails, the payment page and booking conditions. Their text is in `server/src/lib/translations.ts`, with a test of the same kind.
- `release.yaml` holds the build settings for [`frk`](https://pub.dev/packages/flutter_release_kit). Without `--prod` it leaves out settings that the security policy in `web/_headers` needs.
- `bom.cdx.json` lists everything that ships in the app, with its licence. After changing a package, run `dart run tool/bom.dart`; CI fails when it is out of date.
- `assets/airlines/` holds airline logos from [Soaring Symbols](https://github.com/soaring-symbols/soaring-symbols). `tool/airline_logos.dart` updates them. Its MIT licence covers the code and data; the logos are trademarks of their airlines.
- Customers can read every licence from their account page. `lib/licences.dart` lists the ones that Flutter does not add itself.
- `cloudflare/` is the Worker that serves the web build and passes `/api/*` to the API.
