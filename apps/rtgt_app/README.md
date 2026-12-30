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
- `cloudflare/` is the Worker that serves the web build and passes `/api/*` to the API.
