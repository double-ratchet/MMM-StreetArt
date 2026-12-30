"use strict";

const NodeHelper = require("node_helper");
const Log = require("logger");
const fs = require("node:fs");
const path = require("node:path");

module.exports = NodeHelper.create({
  requiresVersion: "2.25.0",

  start: function () {
    this.moduleDir = this.path || __dirname;
  },

  scanArtworks: function (cfg) {
    const dirs = Array.isArray(cfg.artworkDirs) && cfg.artworkDirs.length
      ? cfg.artworkDirs
      : ["artworks"];

    const includeSet = new Set((cfg.include || []).map((s) => String(s).toLowerCase()));
    const excludeSet = new Set((cfg.exclude || []).map((s) => String(s).toLowerCase()));
    const seenIds = new Set();
    const artworks = [];

    for (const relRoot of dirs) {
      const absRoot = path.resolve(this.moduleDir, relRoot);
      if (absRoot !== this.moduleDir && !absRoot.startsWith(this.moduleDir + path.sep)) {
        Log.warn("MMM-StreetArt: skipping artworkDir outside module folder: " + relRoot);
        continue;
      }
      if (!fs.existsSync(absRoot)) continue;

      const relFromModule = path.relative(this.moduleDir, absRoot).split(path.sep).join("/");
      const entries = fs.readdirSync(absRoot, { withFileTypes: true });

      for (const ent of entries) {
        if (!ent.isDirectory()) continue;
        const pieceDir = path.join(absRoot, ent.name);
        const manifestPath = path.join(pieceDir, "manifest.json");
        if (!fs.existsSync(manifestPath)) continue;

        try {
          const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
          const idLower = String(manifest.id || ent.name).toLowerCase();
          if (seenIds.has(idLower)) continue;
          if (includeSet.size > 0 && !includeSet.has(idLower)) continue;
          if (excludeSet.has(idLower)) continue;

          const layers = (manifest.layers || []).map((L) =>
            Object.assign({}, L, {
              relUrl: path.posix.join(relFromModule, ent.name, L.file),
            })
          );
          if (layers.length === 0) continue;

          seenIds.add(idLower);
          artworks.push(Object.assign({}, manifest, { layers }));
        } catch (err) {
          Log.error("MMM-StreetArt: invalid manifest at " + manifestPath + ": " + err.message);
        }
      }
    }

    artworks.sort((a, b) => String(a.id).localeCompare(String(b.id)));
    return artworks;
  },

  socketNotificationReceived: function (notification, payload) {
    if (notification === "STREETART_INIT") {
      const artworks = this.scanArtworks(payload || {});
      this.sendSocketNotification("STREETART_ARTWORKS", {
        identifier: payload.identifier,
        artworks: artworks,
      });
    }
  },
});
