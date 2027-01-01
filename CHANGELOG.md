# Changelog

All notable changes to this project will be documented in this file.

## [1.1.0] - 2027-01-01

### Added

- Seven public-domain demo stencils: *Girl with a Pearl Earring*, *The Starry Night*, *Tournée du Chat Noir*, *Composition in Red, Blue & Yellow*, *The Kiss*, *The Creation of Adam*, and *Sunflowers* (10 demos total).
- Studio UI features: quick presets (**Poster**, **Painting**, **Cutout**), **Tonal Detail (Shading)** slider, **Clean Speckles** toggle, **Pin Accent Color** eyedropper, built-in cropping, **Split Compare** and hold-`Space` peek, layer solo and undo (`Ctrl+Z`), clipboard paste (`Ctrl+V`), opening saved pieces from `artworks/`, live pack size estimate, overwrite warning, and playback/mode/caption controls in Live Spray preview.
- `config.schema.json` describing module configuration options.

### Changed

- Replaced raw pixel-sampled K-means in Stencil Studio with sublinear color-histogram CIELAB clustering and increased the layer slider cap from `7` to `9`.
- Refreshed `demo_mona_lisa` and `demo_the_scream` demos with Studio tonal detail.
- Updated `docs/preview.gif`, `docs/studio.gif`, and `README.md`.

## [1.0.0] - 2026-12-29

### Added

- Initial release of `MMM-StreetArt` with Canvas2D multi-layer stencil spray-painting engine (`engine.js`), three public-domain demos (*The Great Wave*, *Mona Lisa*, *The Scream*), browser Stencil Studio (`tools/studio.html` and `tools/studio_server.js`), and CLI importer (`tools/import_artwork.py`).
- Auto per-layer nozzle cap selection (`fat`, `stencil`, `skinny`) and mist plume improvements.
