# readytogo.travel website

The static website for travellers, in `readytogo.travel/`, served by the Cloudflare Worker `rtgt-app-launch`. It is plain HTML, CSS and a small script, with no build step and no requests to other hosts.

The corporate site, `readytogotravel.co`, is in [its own repository](https://github.com/danijeljw-RPC/readytogotravel-co) ([ADR-0015](../docs/adr/accepted/ADR-0015-corporate-site-repository.md)).

`public/assets/css/tokens.css` is a copy of [`design/tokens.css`](../design/tokens.css). Illustrations and icons are copies from [`design/`](../design/README.md), and the site holds only the ones it uses. The header and footer are repeated in every page, so change them in each file. Add new pages to `public/sitemap.xml`.

## Email signup

Any `<form class="signup" data-site="app">` posts to `POST /api/subscribe`, which saves the address in the `rtgt-launch-signups` D1 database. The table is defined in `schema.sql`. The hidden `company` field is a spam trap and must stay empty and hidden.

## Run locally

From `wwwroot/readytogo.travel/`:

```bash
npm install
npx wrangler d1 execute rtgt-launch-signups --local --file schema.sql   # first run only
npx wrangler dev --local
```

To look at the pages without signup, `python3 -m http.server -d public` is enough.

## Deploy

From `wwwroot/readytogo.travel/`:

```bash
npm run deploy
```
