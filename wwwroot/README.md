# readytogo.travel website

The static website for travellers, in `readytogo.travel/`, served by the Cloudflare Worker `rtgt-app-launch`. It is plain HTML, CSS and a small script, with no build step and no requests to other hosts.

The corporate site, `readytogotravel.co`, is in [its own repository](https://github.com/danijeljw-RPC/readytogotravel-co) ([ADR-0015](../docs/adr/accepted/ADR-0015-corporate-site-repository.md)).

`public/assets/css/tokens.css` is a copy of [`design/tokens.css`](../design/tokens.css). Illustrations and icons are copies from [`design/`](../design/README.md), and the site holds only the ones it uses. The header and footer are repeated in every page, so change them in each file. Add new pages to `public/sitemap.xml`.

## Email signup

Any `<form class="signup" data-site="app">` posts to `POST /api/subscribe`, which saves the address in the `rtgt-launch-signups` D1 database. The table is defined in `migrations/`. The hidden `company` field is a spam trap and must stay empty and hidden.

### Unsubscribing

Each signup has its own `unsubscribe_token`. Every launch email needs this link in its text, and these headers so that mail apps show their own unsubscribe button:

```text
https://readytogo.travel/unsubscribe/?token=<unsubscribe_token>

List-Unsubscribe: <https://readytogo.travel/unsubscribe/?token=<unsubscribe_token>>
List-Unsubscribe-Post: List-Unsubscribe=One-Click
```

Opening the link asks for confirmation. Confirming deletes every signup of that address, so read the addresses from the table just before each send, and don't send to an old export. Nothing sends launch emails yet.

`run_worker_first` in `wrangler.jsonc` must list every path the Worker answers. A `POST` to any other path gets `405`.

## Run locally

From `wwwroot/readytogo.travel/`:

```bash
npm install
npx wrangler d1 migrations apply rtgt-launch-signups --local
npx wrangler dev --local
```

To look at the pages without signup, `python3 -m http.server -d public` is enough.

## Deploy

From `wwwroot/readytogo.travel/`. Signing up fails if the site is deployed before its migrations:

```bash
npx wrangler d1 migrations apply rtgt-launch-signups --remote
npm run deploy
```
