# Ready To Go Travel design kit

The drawings, icons and tokens shared by the website, the app and the admin portal.

| Path | Contents |
| --- | --- |
| `tokens.css` | Colours, type and shape as CSS custom properties |
| `illustrations/*.svg` | Nine animated scenes, transparent background |
| `illustrations/png/*@2x.png` | Still exports at twice the drawn size |
| `icons/*.svg` | Eleven icons on a 48 × 48 grid |
| `brand/` | Paper-plane mark (white, for a blue tile) and favicon |

## Illustrations

| File | Scene | Use it for |
| --- | --- | --- |
| `hero.svg` (1600 × 680) | Waving on the beach, ready to leave | Home page, social cards |
| `search.svg` | At the laptop | Searching, building |
| `flight.svg` | Looking out of the plane window | Flights |
| `hotel.svg` | Arriving at a small hotel | Stays |
| `packing.svg` | Packing, with the cat in the suitcase | Signup, getting started |
| `trip.svg` | Pointing at the itinerary board | Trips |
| `support.svg` | Handing the cat a ticket | Support |
| `empty.svg` | Baggage carousel with only the cat on it | Empty lists |
| `error.svg` | Lost, with a map and signpost | 404 and errors |

All scenes except the hero are 800 × 600.

## Palette

| Token | Value | Shade | Notes |
| --- | --- | --- | --- |
| `--ink` | `#071a35` | | Text |
| `--outline` | `#0a1f38` | | Every outline and border |
| `--blue` | `#1479e8` | `#0f62c4` | Use `--blue-deep` (`#0f62c4`) for links and under white text |
| `--sky` | `#43b9ff` | | With `--sky-light` `#c7edff` and `--sky-pale` `#eef9ff` for backgrounds |
| `--sun` | `#ffbd32` | `#ef9c14` | Buttons, with ink text |
| `--green` | `#1fbd78` | `#12925a` | |
| `--coral` | `#ff5068` | `#d9344f` | Hearts and small accents, never text |
| `--white` | `#ffffff` | `#d3e6f5` | |

## Drawing rules

- Outlines are 6 units in the scenes, with 4 for small details. Icons use 3. Caps and joins are round.
- Fills are flat. Light comes from the upper left, so the shade colour sits on the right or lower side.
- The traveller always has blue hair, sunglasses, a blue-striped top, blue shorts and coral shoes. The suitcase is yellow. The cat is grey and unbothered.
- Don't draw text, real logos, airline liveries or prices. Lines stand in for words.

## Motion

- Colour and shape are SVG attributes. The `<style>` block in each scene holds only movement, so renderers without CSS show a complete still.
- Movement runs only when the viewer has not asked for reduced motion.
- Load a scene as `hero.svg#still` to hold it still. The website uses this for their "Stop animations" button.
- Main parts have ids (`traveller`, `traveller-head`, `suitcase`, `cat`, `paper-plane`). Ids repeat between scenes, so load scenes as images; if you inline more than one on a page, rename the ids first.

## Changing something

Edit the file here, then copy it into the website if it uses it (`wwwroot/readytogo.travel/public/assets/`). Re-export a PNG with:

```bash
rsvg-convert -z 2 illustrations/trip.svg -o illustrations/png/trip@2x.png
```

## Type

Gabarito, weights 400 to 900, under the SIL Open Font License. The font and its licence are in the website's `public/assets/fonts/`.
