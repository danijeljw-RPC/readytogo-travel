# Pictures of places

The flags, maps and pictures that the apps ship. The API only names them, by keys such as `flag.au` and `region.europe`. It never sends an address, a path or a picture.

| Part | What it is |
| --- | --- |
| `manifest.json` | Every key with its file, English label and source, the sources with their licences, and the version of the list |
| `assets/` | The pictures, and the licences of the flags and maps |
| `lib/rtgt_artwork.dart` | `Artwork(key)` draws a picture. `artworkFor(key)` gives the key that is drawn |
| `tool/build.mjs` | Makes all of the above from the countries and regions in `server/db/migrations/0050_esim_places.sql` |

The same build writes `server/src/esim/artwork.ts`, the list that staff choose from. `server/public/artwork` links to `assets/`, so that staff see the pictures that the app ships.

## Keys

A key never changes its meaning. An app that does not have a key yet shows the picture for its kind: a plain flag, a globe, two places on a map or an anchor. Anything else gets the globe.

To take a key away, remove its picture and add the key to `retired` in `tool/build.mjs`, with the key that takes its place. Then increase the version.

## Build

```bash
cd apps/rtgt_artwork/tool
npm ci
npm run build
```
