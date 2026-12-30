/* global Module, Log */

/**
 * MMM-StreetArt
 * Canvas2D multi-layer stencil spray-painting module for MagicMirror².
 */

Module.register("MMM-StreetArt", {
  requiresVersion: "2.25.0",

  defaults: {
    artworkDirs: ["artworks"],
    shuffle: true,
    maxHeight: 500,
    maxWidth: 0,

    // Stencil and spray rendering
    stencilMode: "cutout",        // "cutout" | "cardboard" | "ghost" | "off"
    stencilVisibility: 0.78,      // 0.15 .. 1.0
    spraySpeed: 1.0,              // 0.5 .. 2.0
    spraySize: 1.25,              // 0.45 .. 1.80
    oversprayOpacity: 0.46,       // 0.0 .. 1.0
    grainAmount: 0.68,            // 0.0 .. 1.0
    undersprayAmount: 0.55,       // 0.0 .. 1.0
    wallTooth: 0.48,              // 0.0 .. 1.0
    dripAmount: 0.85,             // 0.0 .. 1.5
    wetSheen: true,
    mistPlume: true,

    // Timing and playback
    holdSeconds: 15,
    transitionStyle: "fade",      // "fade" | "roller"
    betweenPauseMs: 400,
    showCaption: false,
    targetFps: 24,

    // Optional filtering by artwork ID
    include: [],
    exclude: [],
  },

  start: function () {
    Log.info("Starting module: " + this.name);
    this.artworks = [];
    this.queue = [];
    this.currentPiece = null;
    this.preloaded = null;
    this.engine = null;
    this.wrapper = null;
    this.canvas = null;
    this.suspended = false;
    this.nextTimer = 0;

    const dirs = Array.isArray(this.config.artworkDirs) && this.config.artworkDirs.length > 0
      ? this.config.artworkDirs
      : ["artworks"];

    this.sendSocketNotification("STREETART_INIT", {
      identifier: this.identifier,
      artworkDirs: dirs,
      include: this.config.include,
      exclude: this.config.exclude,
    });
  },

  getScripts: function () {
    return [this.file("engine.js")];
  },

  getStyles: function () {
    return [this.file("MMM-StreetArt.css")];
  },

  getDom: function () {
    if (this.wrapper) {
      return this.wrapper;
    }

    const wrapper = document.createElement("div");
    wrapper.className = "mmm-street-art-wrapper";

    const canvas = document.createElement("canvas");
    canvas.className = "mmm-street-art-canvas";
    wrapper.appendChild(canvas);

    this.wrapper = wrapper;
    this.canvas = canvas;

    if (this.artworks.length > 0 && !this.engine) {
      this._bootEngine();
    }
    return wrapper;
  },

  _applyCanvasSize: function (piece) {
    if (!this.canvas || !piece) return;
    const w = Math.max(1, Number(piece.width) || 720);
    const h = Math.max(1, Number(piece.height) || 720);
    const maxH = Number(this.config.maxHeight) || 0;
    const maxW = Number(this.config.maxWidth) || 0;

    let targetW = w;
    if (maxH > 0 && maxW > 0) {
      targetW = Math.round(w * Math.min(maxW / w, maxH / h));
    } else if (maxH > 0) {
      targetW = Math.round(w * (maxH / h));
    } else if (maxW > 0) {
      targetW = Math.round(maxW);
    }

    this.canvas.style.width = targetW + "px";
    this.canvas.style.maxWidth = maxW > 0 ? "min(100%, " + Math.round(maxW) + "px)" : "100%";
    this.canvas.style.height = "auto";
    this.canvas.style.maxHeight = maxH > 0 ? Math.round(maxH) + "px" : "";
    this.canvas.style.aspectRatio = w + " / " + h;
  },

  socketNotificationReceived: function (notification, payload) {
    if (notification === "STREETART_ARTWORKS" && payload.identifier === this.identifier) {
      this.artworks = payload.artworks || [];
      Log.info("MMM-StreetArt: loaded " + this.artworks.length + " artworks.");
      if (this.artworks.length > 0 && this.canvas) {
        this._bootEngine();
      }
    }
  },

  suspend: function () {
    this.suspended = true;
    if (this.nextTimer) {
      clearTimeout(this.nextTimer);
      this.nextTimer = 0;
    }
    if (this.engine) {
      this.engine.setPaused(true);
    }
  },

  resume: function () {
    this.suspended = false;
    if (!this.engine) return;
    if (this.engine.state === "idle") {
      this._playNext();
    } else if (this.engine.state === "hold") {
      this._startTransitionToNext();
    } else {
      this.engine.setPaused(false);
    }
  },

  _refillQueue: function () {
    const list = this.artworks.slice();
    if (this.config.shuffle) {
      for (let i = list.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        const tmp = list[i];
        list[i] = list[j];
        list[j] = tmp;
      }
      if (this.currentPiece && list.length > 1 && list[0].id === this.currentPiece.id) {
        const swap = list[0];
        list[0] = list[1];
        list[1] = swap;
      }
    }
    this.queue = list;
  },

  _popNextPiece: function () {
    if (this.queue.length === 0) this._refillQueue();
    return this.queue.shift();
  },

  _preloadImages: function (piece) {
    const self = this;
    return Promise.all(
      piece.layers.map(function (L) {
        return new Promise(function (resolve, reject) {
          const im = new Image();
          im.onload = function () { resolve(im); };
          im.onerror = function (err) { reject(err); };
          im.src = self.file(L.relUrl);
        });
      })
    );
  },

  _preloadNextInBackground: function () {
    if (this.artworks.length <= 1) return;
    if (this.queue.length === 0) this._refillQueue();
    const peek = this.queue[0];
    if (!peek || (this.preloaded && this.preloaded.piece.id === peek.id)) return;

    const self = this;
    this._preloadImages(peek)
      .then(function (images) {
        self.preloaded = { piece: peek, images: images };
      })
      .catch(function (err) {
        Log.warn("MMM-StreetArt: preload failed for " + peek.id, err);
      });
  },

  _startTransitionToNext: function () {
    if (!this.engine || this.suspended) return;
    const self = this;
    this.engine.playTransitionOut(function () {
      if (self.suspended) return;
      self.nextTimer = setTimeout(function () {
        self.nextTimer = 0;
        self._playNext();
      }, Math.max(50, self.config.betweenPauseMs || 400));
    });
  },

  _bootEngine: function () {
    if (this.engine || !this.canvas || typeof window.StreetArtEngine !== "function") return;
    const self = this;

    this.engine = new window.StreetArtEngine(this.canvas, {
      stencilMode: this.config.stencilMode,
      stencilVisibility: this.config.stencilVisibility,
      spraySpeed: this.config.spraySpeed,
      spraySize: this.config.spraySize,
      oversprayOpacity: this.config.oversprayOpacity,
      grainAmount: this.config.grainAmount,
      undersprayAmount: this.config.undersprayAmount,
      wallTooth: this.config.wallTooth,
      dripAmount: this.config.dripAmount,
      wetSheen: this.config.wetSheen,
      mistPlume: this.config.mistPlume,
      transitionStyle: this.config.transitionStyle,
      targetFps: this.config.targetFps,
      holdSeconds: this.config.holdSeconds,
      showCaption: this.config.showCaption,
      onStatus: function (info) {
        if (info.state === "hold") {
          self._preloadNextInBackground();
        }
      },
      onComplete: function () {
        self._startTransitionToNext();
      },
    });

    this._playNext();
  },

  _playNext: function () {
    if (!this.engine || this.suspended || this.artworks.length === 0) return;
    const piece = this._popNextPiece();
    if (!piece) return;
    this.currentPiece = piece;
    this._applyCanvasSize(piece);

    const self = this;
    const prepared = Object.assign({}, piece, {
      layers: piece.layers.map(function (L) {
        return Object.assign({}, L, { url: self.file(L.relUrl) });
      }),
    });

    let cachedImgs = null;
    if (this.preloaded && this.preloaded.piece.id === piece.id) {
      cachedImgs = this.preloaded.images;
      this.preloaded = null;
    }

    this.engine.loadPiece(prepared, cachedImgs).catch(function (err) {
      Log.error("MMM-StreetArt: failed loading " + piece.id, err);
      self.nextTimer = setTimeout(function () { self._playNext(); }, 1500);
    });
  },
});
