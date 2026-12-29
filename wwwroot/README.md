# Ready To Go Travel public websites

Static websites served by Cloudflare Workers. Domain allocation is set by [ADR-0013](../docs/adr/accepted/ADR-0013-public-domain-allocation.md).

| Folder | Audience | Worker | Signup tag | Pages |
| --- | --- | --- | --- | --- |
| `readytogo.travel/` | Travellers | `rtgt-app-launch` | `app` | Home, How it works, Help, About, 404 |
| `readytogotravel.co/` | Company and partners | `rtgt-corporate-launch` | `corporate` | Home, Contact and partners, 404 |

Each folder is a self-contained site: plain HTML, CSS and a small script, with no build step and no requests to other hosts.

These files are the same in both sites, so apply shared changes to both folders:

- `public/assets/css/` (`tokens.css` is a copy of [`design/tokens.css`](../design/tokens.css))
- `public/assets/js/site.js`
- `public/assets/fonts/`, `public/assets/svg/` and `public/favicon.svg`
- `src/index.js` and `schema.sql`

Illustrations and icons are copies from [`design/`](../design/README.md). Each site holds only the ones it uses. The header and footer are repeated in every page, so change them in each file. Add new pages to `public/sitemap.xml`.

## Email signup

Any `<form class="signup" data-site="app">` (or `corporate`) posts to `POST /api/subscribe`. Both Workers write to the `rtgt-launch-signups` D1 database. The table is defined in `schema.sql`. The hidden `company` field is a spam trap and must stay empty and hidden.

## Run locally

In the folder of the site:

```bash
npm install
npx wrangler d1 execute rtgt-launch-signups --local --file schema.sql   # first run only
npx wrangler dev --local
```

To look at the pages without signup, `python3 -m http.server -d public` is enough.

## Deploy

Run this in the folder of the site to deploy:

```bash
npm run deploy
```
