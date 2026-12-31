# Hide + Seek Map

A map companion for the Jet Lag: The Game home game. It is a static site: no server code or
accounts, and nothing to build for the app itself. Its map files are built once a month by
GitHub; see [Map files](#map-files).

1. **Area.** Search for a city, county, state or country anywhere in the world, then drag
   the handles on its border to adjust it. Miles and feet are the default; the switch here
   changes the whole app to metric.
2. **Stations.** The app downloads the map files of the country or state, usually 1 to 10 MB,
   and shows the stations inside the border. Switch whole types on or
   off (metro, commuter rail, intercity, BRT, bus and so on), or tap single stations.
3. **Play.** Enter each matching, measuring, radar and thermometer answer. The map shades
   everywhere the hider can no longer be.

## Run it

```
python -m http.server 8000
```

Open http://localhost:8000. Opening `index.html` straight from disk does not work,
because browsers block modules there. Without a `regions` folder the app asks the live
servers for everything, which is slower but works anywhere.

## Put it online

The two workflows in `.github/workflows` do everything on GitHub:

1. Push this folder to the branch `main` of a **public** repository. Runners and Pages are free there.
2. Under Settings > Pages, set the source to **GitHub Actions**.
3. Under Actions, run **Map files** once. It reads the whole planet, which takes 20 to 30 minutes
   even for a few regions, and publishes the site when done.

After that, **Map files** runs on the 28th of each month, and **Website** on every push to `main`.
Phones only share GPS over https, which GitHub Pages provides.

## Map files

Each country has a folder with three zipped files: `transit` (stations, lines), `bus` (bus stops,
BRT) and `places` (everything questions ask about). Large countries are split into states,
provinces or regions, as [Geofabrik](https://download.geofabrik.de) does. Washington is 1.9 MB,
Switzerland 2.5 MB.

- The app picks the fewest files that hold the play area, keeps them in the browser and uses them
  until the play area is set again. A game in progress never changes under the players.
- For places just outside the play area, it also fetches the `places` files of regions near by, in
  the background: up to 115 km away, if they come to no more than 25 MB. Questions that look further,
  or where a neighbour has no files, ask the live servers.
- They come from OpenStreetMap's own file of the whole planet, new each week, which Amazon hosts for
  free. It is some 100 GB, too large to store on GitHub's machines, so `tools/build.mjs` reads it over
  the network, once, and keeps only what the app needs. It needs nothing but Node.
- Geofabrik would have smaller files per country, but asks not to fetch the whole planet from there
  piece by piece, and turns many of GitHub's machines away.
- They live on the branch `regions`, which is replaced each time so that it holds only the latest
  copy. Kept in `main`, they would add their full size to the repository every month.
- To save space, lakes and rivers may be drawn up to 20 m off, coast and islands 10 m, and borders
  and tracks 5 m. Small ponds stay at 10 m.
- If a region fails to build, or comes out over 30% smaller than last time, the previous files
  stay and the workflow says so.
- `tools/regions.json` lists what is built. Remove what you do not need; the app then uses the live
  servers there.
- Still live: named streets, which would triple the size for one rare question, ground heights,
  the background map, and places far outside the play area.

To build some yourself, give it a smaller file, such as one country from
[Geofabrik](https://download.geofabrik.de). Without `PLANET` it reads the whole planet.

```
PLANET=switzerland-latest.osm.pbf node tools/build.mjs regions switzerland
node tools/index.mjs regions
```

## How it decides what is in play

- An answer describes where the **hider** is, not where their station is. A station is
  ruled out only when no point of its hiding zone fits every answer.
- White stations are fully in play. Yellow ones are in play for only part of their zone.
- **Show hiding zones** draws the zone around each remaining station, cut by the answers,
  and shades the rest of the map.
- A saved question shows only the area it rules out. Select it in the list to see its pins
  and lines, and the map as it was then: gray for what earlier questions had ruled out,
  the question's own color for what this one did. Later questions are hidden.
  Select it again to close it.
- Distances are measured on a sphere, so they can differ from a survey by up to 0.5%.
- Radar and thermometer distances come from the group's rules sheet (`js/rules.js`).
  Hiding zones default to 1/4 mile, or 1/2 mile in large games.

## Solve

**Solve** ranks the questions you could ask next from where the seekers stand, the most even
split first. Tap one to see it on the map and answer it.

- What is split is the hiding zones still in play: the area of all zones left, minus whatever
  the answers so far rule out of them. Overlapping zones count once. The share comes from
  about 3,000 points spread over that area, so it can be a percent or so off.
- The stations each answer would keep are shown too. They can be split less evenly than the
  area, because zones overlap where stations are close together. A station can be kept by both
  answers if its zone is cut in two.
- Included are all matching, measuring and radar questions not asked yet, since the rulebook
  charges double for a repeat. Thermometers are not. "Choose" in the radar list becomes the
  distance that halves the area. A transit line only works while you are riding it.
- House rules, such as unticked places and size limits, apply here as well.
- With map files it takes a few seconds. Without them every category has to load from the live
  server first, which takes a minute or more; results show as they come in.

## Matching and measuring

Place the seekers and choose a category. The form lists every place that could count, closest
first, and the map shows them with the closest one, its distance, and how each answer would
split the map (green for yes or closer, orange for no or further).

- **House rules.** Untick a place in the list, or tap it on the map, and it no longer counts.
  New questions start with the same ticks; questions already saved keep theirs. Doubtful
  places start unticked, with the reason shown: military and private airports, airports with
  no passenger terminal on the map, honorary consulates, driving ranges, wastewater ponds.
- **Places outside the play area** do not count, as in the rulebook. A switch in the form
  includes them. If nothing counts, the answer is "null": save it without an answer.
- **Mountains** need care. The rulebook counts anything your maps app "correctly" calls a mountain,
  with no minimum height, while OpenStreetMap also lists small hills. The form says so, and
  can leave out mountains below a height you choose. With a height set, mountains of
  unknown height start unticked, or are left out if they lie outside the play area.
- **Bodies of water** start at 50 acres here, although the rulebook counts any named one; change or
  empty the number in the form. Rivers count whatever their size, and canals the map gives no
  size for start unticked. Named bays and straits stand for the sea along their shores, docks
  included. The rest of the coast goes by the ocean or sea it is on, so an island between two
  has both, and each can be unticked by itself. Where one sea ends is accurate to about 2 km.
- **Distances** run to the place's point on the map, as in the rulebook, here the middle of its
  outline. For borders, coasts, rivers and lakes they run to the nearest edge.
- **Divisions** use OpenStreetMap's numbered levels, usually 4, 6, 8 and 9 or 10 for the 1st
  to 4th. Countries differ, so the form offers the other levels found there.
- **Landmass** means the mapped island the seekers are on. Everything else is the mainland.
- **Street or path** is the one closest to the pin, from end to end. It ends where the name
  changes. A spot matches if that street is its closest and lies within 450 m.
- **Transit line** splits the land by which line is closest: "yes" keeps the land closest to
  your line, "no" shades it. Where lines share a track or street, the closest stop decides, so
  land around a station your train skips is not your line's; untick such stops in the list.
  Only lines drawn on the map count: the station types you chose, inside the play area.
  Stations count by whether the line stops there, as in the rulebook.
  Lines that share a name in different cities are told apart by their routes.
- **Station's name length** splits the land the same way, by the closest station. Names count as
  shown here, spaces included; type the number if your own map writes the name differently.
- For both, a hiding zone can reach into land that is closer to another line or station. Turn on
  "Show hiding zones" to see exactly where the hider can be.
- **Sea level** uses a height map that is a few metres off, so near ties stay in play. You can
  type the altitude your phone shows.
- **Coastline** includes the Great Lakes, but not wide rivers.
- In areas over 150 km across, lakes under 12 acres are never listed. Without map files, bodies of
  water and the smallest divisions' borders are not offered in areas over 450 km.

The categories and their OpenStreetMap tags are in `js/categories.js`.

## Station types

- OpenStreetMap rarely labels **BRT**. A route counts if its name or network is a known BRT
  system, or if at least 40% of its stops (and at least five) are on a dedicated busway.
  Three stops are enough when over 30% of the route's mapped parts are busway. The names
  are in `BRT_NAMES` in `js/transit.js`; add missing systems there.
- **Ferry** terminals count only if a mapped ferry route calls there, which leaves out most
  tour boats.
- **Other train stations** are those OpenStreetMap links to no train route.
- Very large areas (over about 2,500 km across, such as the USA) may be too much for a phone. The
  app says so but lets you try.
- Without map files, BRT and bus stops are offered for areas up to 500 km across, line drawings
  up to 700 km.
- Names are in English where OpenStreetMap has them. Otherwise Chinese, Korean, Cyrillic
  and Greek names get an approximate spelling. Station cards also show the local name.

## Data services

All free and shared, so please keep use light. Loaded stations, places and the current game
are kept in the browser, so a reload does not fetch them again.

| Service | Used for |
| --- | --- |
| [OpenFreeMap](https://openfreemap.org) | Map with English labels |
| [Photon](https://photon.komoot.io) | Place suggestions while typing |
| [Nominatim](https://nominatim.openstreetmap.org) | Borders |
| [Geofabrik](https://download.geofabrik.de) | Copies of OpenStreetMap that the map files are built from |
| [QLever](https://qlever.dev/osm-planet) | Streets, and everything else where there are no map files |
| [Natural Earth](https://www.naturalearthdata.com) | Outlines of the seas, included as `data/seas.js` (public domain) |
| [Terrain Tiles on AWS](https://registry.opendata.aws/terrain-tiles/) | Heights for the sea level question |
| [Overpass, private.coffee](https://overpass.private.coffee) | Backup for stations and lines |
| [Overpass, overpass-api.de](https://overpass-api.de) | Second backup; its operators ask apps to stay light |

QLever is run by the University of Freiburg. Its copy of the map can be up to two weeks old.
It allows each visitor 30 seconds of server time per minute; the app waits when told to. No
usage policy is published, so ask its operators before giving the app to many people. The
backup servers are often busy. Places for matching and measuring questions have no backup.

## Code

| File | Purpose |
| --- | --- |
| `js/app.js` | The three steps, pins and panel |
| `js/area.js`, `js/editor.js` | Play area geometry and its drag handles |
| `js/places.js` | Place search and borders |
| `js/sources.js` | Chooses between the map files and the live servers |
| `js/files.js`, `js/coords.js` | Picks, keeps and reads the map files |
| `js/qlever.js` | The live queries |
| `js/transit.js`, `js/names.js` | Sorts and names stations; holds the backup queries |
| `js/categories.js` | What matching and measuring questions can ask about |
| `js/features.js`, `js/heights.js` | Makes those places from map data, and loads ground heights |
| `js/compare.js` | Works out matching and measuring questions |
| `js/chooser.js` | Their form, tick list and map markers |
| `js/solver.js`, `js/split.js` | The Solve list, and how evenly a question splits what is left |
| `js/seas.js` | Outlines of the seas |
| `js/shapes.js`, `js/region.js` | Nearest-place search, and the outline of a split |
| `js/geo.js` | Exact geometry: which zones survive the answers |
| `js/layer.js`, `js/basemap.js` | Shading, and the English map |
| `js/rules.js` | Question types, distances and zone sizes |
| `tools/build.mjs` | Builds the map files, with the next two rows |
| `tools/pbf.mjs`, `tools/planet.mjs` | Read OpenStreetMap's file format, and sort the planet into regions |
| `tools/osm.mjs`, `tools/region.mjs`, `tools/pack.mjs` | Pack one region |
| `tools/index.mjs` | Lists the results for the app |
| `tools/regions.json`, `tools/outlines.json` | The regions, and their borders as Geofabrik draws them |

Tests: `npm test` (Node 22 or later, nothing to install).
