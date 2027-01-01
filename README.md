# MMM-StreetArt

A [MagicMirror²](https://magicmirror.builders/) module that animates multi-layer stencils being spray-painted onto your mirror, layer by layer, on a Canvas2D surface. It includes a built-in browser Studio for turning your own images into animated stencil packs and saving them straight into the module folder.

Everything runs locally with no external APIs, no API keys, and no runtime npm dependencies.

<p align="center">
  <img src="docs/preview.gif" alt="MMM-StreetArt running on MagicMirror² with stock modules, spraying Girl with a Pearl Earring, Tournée du Chat Noir, The Great Wave, and The Starry Night" width="360" /><br />
  <em>Shown at <code>spraySpeed: 2.0</code> with a shorter hold; defaults are <code>spraySpeed: 1.0</code> and <code>holdSeconds: 15</code>.</em>
</p>

Each piece is broken into separate color layers. For each stencil layer, the module places a cut-out template with corner tape and registration marks, sprays two passes with aerosol grain and overspray, peels the stencil diagonally off the glass, and moves on to the next color. Once a piece finishes, the animation loop shuts off completely during the hold period so idle CPU drops to zero.

## Installation

Requires MagicMirror² `2.25.0` or newer.

```bash
cd ~/MagicMirror/modules
git clone https://github.com/double-ratchet/MMM-StreetArt.git
```

No `npm install` is needed. The module uses only built-in Node and browser APIs.

## Update

```bash
cd ~/MagicMirror/modules/MMM-StreetArt
git pull
```

## Configuration

Add the module to your `config/config.js`. Use MagicMirror²'s standard `position` property (`middle_center`, `lower_third`, `top_left`, `bottom_right`, etc.) to place it where you want. Because `middle_center` is vertically centered on the screen rather than between other modules, adjust `maxHeight` to fit your open space (for example `320` to `420` on landscape screens), or use `lower_third` if your top modules are tall.

Minimal working example:

```js
{
  module: "MMM-StreetArt",
  position: "middle_center",
  config: {
    maxHeight: 500,
    holdSeconds: 15
  }
},
```

### Common options

| Option | Default | Description |
| --- | --- | --- |
| `maxHeight` | `500` | Max display height in pixels (`0` uses native 720px; increase for larger or dedicated displays). |
| `maxWidth` | `0` | Max display width in pixels (`0` fits the module region width). |
| `stencilMode` | `"cutout"` | Stencil appearance while spraying: `"cutout"` (frosted mylar), `"cardboard"`, `"ghost"` (minimal border and overspray only), or `"off"` (paint only). |
| `spraySpeed` | `1.0` | Spraying and peel speed multiplier (`0.5` to `2.0`). |
| `spraySize` | `1.25` | Spray cone width multiplier (`0.45` to `1.80`). |
| `holdSeconds` | `15` | Seconds to hold the completed artwork at 0% CPU before transitioning. |
| `transitionStyle` | `"fade"` | Exit transition between pieces: `"fade"` (fade to black) or `"roller"` (black paint roller wipe). |
| `shuffle` | `true` | Shuffle artworks without back-to-back repeats. |

<details>
<summary>All options (paint physics, performance, filtering)</summary>

| Option | Default | Description |
| --- | --- | --- |
| `stencilVisibility` | `0.78` | Opacity and cut-edge bevel contrast of the stencil sheet (`0.15` to `1.0`). |
| `oversprayOpacity` | `0.46` | Amount of overspray collected on the stencil before peel (`0.0` to `1.0`). |
| `grainAmount` | `0.68` | Aerosol stipple coarseness (`0.0` to `1.0`). |
| `undersprayAmount` | `0.55` | Soft localized edge bleed under stencil cutouts (`0.0` to `1.0`). |
| `wallTooth` | `0.48` | Subtle plaster texture inside painted pixels (`0.0` to `1.0`). Unpainted background stays pure black. |
| `dripAmount` | `0.85` | Gravity drip frequency and length on layers with drips enabled (`0.0` to `1.5`). |
| `wetSheen` | `true` | Brief glossy highlight behind the moving nozzle before paint dries matte. |
| `mistPlume` | `true` | Airborne spray fog at the active nozzle tip. |
| `betweenPauseMs` | `400` | Blank pause in milliseconds between pieces. |
| `showCaption` | `false` | Show artist, title, and year in the bottom-right corner during the hold. |
| `targetFps` | `24` | Frame rate cap while animating. On Raspberry Pi setups running heavy modules like live camera streams, lowering to `20` or increasing `holdSeconds` reduces average CPU further. |
| `include` | `[]` | Optional list of artwork folder IDs to include exclusively. |
| `exclude` | `[]` | Optional list of artwork folder IDs to skip. |
| `artworkDirs` | `["artworks"]` | One or more artwork subdirectories inside the module folder. |

</details>

## Creating custom stencils

The module ships with ten public-domain demo stencils created in the Studio (`demo_great_wave`, `demo_mona_lisa`, `demo_the_scream`, `demo_pearl_earring`, `demo_starry_night`, `demo_chat_noir`, `demo_mondrian`, `demo_the_kiss`, `demo_creation_adam`, and `demo_sunflowers`) and a browser-based Stencil Studio for adding your own artwork.

<p align="center">
  <img src="docs/studio.gif" alt="MMM-StreetArt Stencil Studio importing Girl with a Pearl Earring, switching to the Painting preset, comparing against the original, and previewing the live spray animation" width="820" />
</p>

1. Start the local studio server from the module folder (opens in your browser, no extra packages needed):
   ```bash
   cd ~/MagicMirror/modules/MMM-StreetArt
   node --run studio
   ```
   On Node versions older than 22, run `node tools/studio_server.js` instead.
2. Drop any `.jpg`, `.png`, or `.webp` image anywhere on the window, paste from your clipboard (`Ctrl+V`), drop a set of pre-separated transparent layer `.png` files, or open an existing pack from `artworks/`.
3. Pick a starting preset (**Poster**, **Painting**, or **Cutout**) or tune the separation controls on the left:
   - Switch **Background** between **Full Poster** and **Cutout on Black** (reveals **Background Tolerance**, **Dark-Mirror Silhouette Lift**, **Anti-Halo Edge Trim**, and **Click to Knock Out**).
   - Adjust **Stencil Layers** (`2`–`9`), **Tonal Detail (Shading)** (`0%` flat posterized to `100%` shaded inside each stencil cutout), and **Clean Speckles**.
   - Use **Pin Accent Color** to lock small detail colors into dedicated layers, **Crop Image** to trim margins on the **Source & Crop** tab, and **Split Compare** (or hold `Space`) to compare against the original.
4. On the right, inspect or edit individual layers: solo a layer (`◎`), reorder, merge, recolor, delete (with **Undo** / `Ctrl+Z`), change nozzle cap (`Fat`, `Med`, or `Skinny`, auto-selected from coverage and detail), add gravity drips, adjust sweep angle, or set the spray style:
   - `Stencil Plate`: full cut-out template with two spray passes and a diagonal peel.
   - `Spot Accent`: compact stencil card for small color accents.
   - `Freehand Tag`: sprays directly along stroke paths without a stencil sheet.
   - `Drip Block`: sprays across the top edge and lets paint run downward.
   - `Fat-Cap Mist`: loose background halo with no stencil sheet.
5. Open **▶ Live Spray** (or click **▶ Preview Spray Animation**) to watch it spray and peel live, with controls for replay, pause, layer stepping, stencil mode, speed, and caption preview.
6. Check the estimated pack size and click **＋ Save Directly to MagicMirror** to write the piece into `artworks/<id>/`, then restart MagicMirror².

If your mirror runs on a headless Raspberry Pi, you can clone the repo on your laptop to run the Studio, click **Download Artwork Pack (.zip)**, and unzip the folder into `~/MagicMirror/modules/MMM-StreetArt/artworks/` on the Pi.

### Tips for best results

- High-contrast posters, logos, vector graphics, and screenprints work best with the **Poster** preset (`0%` **Tonal Detail**). For portraits or oil paintings, use **Painting** (`65%`–`75%` **Tonal Detail**) to keep facial and brushwork detail inside each cut stencil layer.
- **Full Poster** mode is selected by default so dark silhouettes and interior details stay intact against the print ground. Switch to **Cutout on Black** if you have an isolated graphic on a plain solid background and want it to float directly on the black mirror glass.
- Once you have added your own pieces, delete the `artworks/demo_*` folders or hide specific demos in `config.js` with `exclude: ["demo_great_wave", "demo_mona_lisa", ...]` (or use `include` to show only your own IDs).

### Artwork folder structure

Any subfolder inside `artworks/` with a `manifest.json` and cropped transparent `.webp` or `.png` layer files is loaded automatically on startup:

```text
artworks/
└── my_piece/
    ├── manifest.json
    ├── layer_0.webp
    ├── layer_1.webp
    └── layer_2.webp
```

Custom folders added inside `artworks/` are ignored by `.gitignore` so only the bundled demos are tracked in git.

## License

MIT. See [LICENSE](LICENSE). The ten bundled demo stencils in `artworks/` are derived from Public Domain / CC0 museum scans: *The Great Wave off Kanagawa* by Katsushika Hokusai (The Metropolitan Museum of Art Open Access, CC0), *Mona Lisa* by Leonardo da Vinci (Wikimedia Commons, Public Domain), *The Scream* by Edvard Munch (Wikimedia Commons, Public Domain), *Girl with a Pearl Earring* by Johannes Vermeer (Mauritshuis / Wikimedia Commons, Public Domain), *The Starry Night* by Vincent van Gogh (Museum of Modern Art / Wikimedia Commons, Public Domain), *Tournée du Chat Noir* by Théophile-Alexandre Steinlen (Museu Nacional d'Art de Catalunya / Wikimedia Commons, Public Domain), *Composition with Red, Blue and Yellow* by Piet Mondrian (Kunsthaus Zürich / Wikimedia Commons, Public Domain), *The Kiss* by Gustav Klimt (Österreichische Galerie Belvedere / Wikimedia Commons, Public Domain), *The Creation of Adam* (detail) by Michelangelo (Sistine Chapel / Wikimedia Commons, Public Domain), and *Sunflowers* by Vincent van Gogh (National Gallery, London / Wikimedia Commons, Public Domain).
