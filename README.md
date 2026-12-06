# SW Data Translator

Formerly LAZ Viewer.

Clay context models from public LiDAR, for urban design, shading and flood communication. Built for Studio Wainui.

Load a classified LiDAR tile (LAZ/LAS), and the app builds a white model of the ground, roofs, walls, parapets, verandahs and trees. Drop in proposal models, cast sun shadows, drape flood model results, add pipe networks, and export images, A3 diagram sheets and video.

**Outputs are indicative.** The model comes from public LiDAR and council data, not survey. Walls, parapets, verandahs, tree undersides and the ground under buildings are partly inferred.

## What it does

- **Context model** from LiDAR, with LINZ building outlines and property titles, and OpenStreetMap buildings where LINZ has none.
- **Areas up to 2 km.** Full detail in a central square (400 to 800 m); simplified ground and building blocks beyond.
- **Shadow studies** to UDIA S-SAM Practice Note 1: dates, hours and interval, shade coloured by source (existing buildings, existing trees, proposal, beyond a complying envelope), A3 sheets with a draft methodology statement, PNG frames or MP4 video. Time stamp and sunrise-to-sunset bar on every frame.
- **Flood model results.** Import depth (and velocity) GeoTIFFs from HEC-RAS or TUFLOW, one per time step, and play or export them over the 3D model.
- **Indicative flooding** from the terrain alone: overland flow paths and ponding, and a rain-on-grid simulation. These are not hydraulic models (no pipes, culverts, kerbs or soakage) and every export is labelled.
- **Pipe networks** from GeoJSON, shapefile or a council ArcGIS layer address, drawn on the ground surface. Saved layers (built-in list in `src/networks.js`, plus each user's own) are fetched automatically with the rest of the data for an area.

## Run it

Needs Node.js 22 or later.

```
npm install
npm start
```

`npm run build` writes the whole app to one file, `dist/index.html`. That file also runs in a browser on its own (without the download features).

## Build the installers

Push a tag (`git tag v0.2.0 && git push --tags`) or run **Build desktop apps** from the GitHub Actions tab. The workflow builds a Mac `.dmg` (Apple silicon and Intel) and a Windows `.exe` and attaches them to the run.

To build locally: `npm run dist:mac` on a Mac, `npm run dist:win` on Windows.

**The builds are unsigned.** macOS will say the app cannot be opened (right-click > Open the first time) and Windows SmartScreen will warn. Fixing that needs an Apple Developer ID and a Windows code-signing certificate; then remove `CSC_IDENTITY_AUTO_DISCOVERY` from the workflow and add the certificates as repository secrets.

## Releases and the update prompt

To publish a version: set `version` in `package.json` (and `package-lock.json`), commit, then push a matching tag, e.g. `git tag v0.3.0 && git push origin v0.3.0`. The workflow builds both installers and attaches them to a GitHub Release. On start-up the app asks GitHub for the latest release and shows a download prompt if it is newer than the installed copy. This needs the repository to be public (the app holds no sign-in), and the first release to exist.

API keys for council and LRIS data services are typed into the app by each user and stay on their computer. Never put a key in this repository.

## Project files

`File > Save Project` writes a `.lazproj` file: a zip archive with `project.json` and the model's number arrays as raw binary. It holds the built model, proposals, site and envelope inputs, views, sun and shade settings, flood layers, map layers and pipe networks, so it opens the same on any computer without downloading or reprocessing. Ticking "Include source LiDAR" adds the cleaned points so model rules can still be changed. API keys are never saved in it. Embedded council and Manaaki Whenua layers are copies: check the licence terms before sending a project outside the studio.

## Proposed lots

The Proposals tab imports lot boundaries from a text DXF (closed polylines, or lines that join into loops) in Mount Eden 2000 or NZTM2000. Each lot gets a permitted envelope (height limit, recession planes, setbacks) and a complying mass (the envelope cut back to site coverage, floor area ratio and storeys). All standards are typed in by the user and can be saved as named rule sets; the app holds no district plan rules. DWG is not supported: save as DXF.

## Layout

| Path | What it is |
|---|---|
| `src/process.js` | LiDAR to clay model: terrain, roof planes, walls, parapets, verandahs, trees |
| `src/terrain.js` | Terrain grid for the whole area and the simplified wider-area model |
| `src/flood.js` | GeoTIFF/BigTIFF and ASC readers, flow paths and ponding, rain-on-grid solver |
| `src/extras.js` | Flood display, pipe networks, time stamp, shadow study setup, frame and video export |
| `src/lots.js` | Proposed lots: DXF import, envelopes, complying mass |
| `src/project.js` | Project files (.lazproj): save and open |
| `src/video.js` | MP4 (H.264) encoding, WebM fallback |
| `src/main.js` | Viewer, layers, sun, site and envelope, exports, data download |
| `src/las.js`, `shp.js`, `dbf.js`, `geojson.js`, `unzip.js`, `fetchdata.js` | File readers and data service addresses |
| `electron/` | Desktop shell: window, menus, file and download bridge |

Downloaded data is saved in a `LAZ Viewer` folder in the user's home folder. The page can only read and write inside that folder and the temp folder.

## Data sources

- LiDAR: LINZ via OpenTopography (CC BY 4.0).
- LINZ NZ Building Outlines and NZ Property Titles (CC BY 4.0).
- OpenStreetMap buildings (ODbL).
- Council flood hazard and district plan layers (Waipā, Waikato District): named by plan version; check the ePlan for what has legal effect.
- Land use capability (NZLRI 2021) and soil classification (FSL): Manaaki Whenua – Landcare Research, LRIS Portal, Landcare Data Use Licence. Needs each user's own LRIS API key. Regional scale (about 1:50,000), not a site survey.
- Council three waters layers: each council's own terms. Positions are indicative; credit the council and say the work is derived, not authoritative.

## Known limits

- Tuned on Cambridge (town centre) and Karioi Crescent, Raglan (residential). Check parapets, verandahs and trees on each new site.
- Shadow results have not yet been validated against a CAD package.
- The rain simulation uses a simple local-inertial scheme on cells of 2 to 5 m; water reaching the edge of the area leaves.
- Pipes are drawn at the ground surface. Depths and levels are not modelled.
- `npm audit` reports issues in electron-builder's build-time dependencies. They are not shipped in the app.

## Not built yet

- Project files (save and reopen a job).
- Code signing and auto-update.
- Velocity display for imported models has not been tested on real velocity rasters.
