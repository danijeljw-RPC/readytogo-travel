# Ready To Go Travel launch pages

Static launch pages served by Cloudflare Workers. Domain allocation is set by [ADR-0013](../docs/adr/accepted/ADR-0013-public-domain-allocation.md).

| Folder | Audience | Worker | Signup tag |
| --- | --- | --- | --- |
| `readytogo.travel/` | Travellers (app) | `rtgt-app-launch` | `app` |
| `readytogotravel.co/` | Company and partners (corporate) | `rtgt-corporate-launch` | `corporate` |

Each folder is a self-contained site. The stylesheet, SVG files and `src/index.js` are the same in both, so apply shared changes to both folders.

Both Workers write email signups to the `rtgt-launch-signups` D1 database through `POST /api/subscribe`. The table is defined in `schema.sql`.

## Run locally

```bash
npm install
npm run dev
```

## Deploy

Run this in the folder of the site to deploy:

```bash
npm run deploy
```
