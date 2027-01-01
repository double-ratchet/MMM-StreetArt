/**
 * StreetArtEngine
 * Canvas2D multi-layer stencil and spray-paint renderer.
 *
 * Uses a persistent coverage buffer (`sprayAccumCanvas`) combined via dirty-rect
 * `source-in` against each layer's target mask (`maskCanvas`), so overlapping
 * passes converge cleanly toward the target alpha without blowing out soft edges.
 * Static holds stop requestAnimationFrame completely to keep idle CPU at 0%.
 */

(function (global) {
  "use strict";

  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function lerp(a, b, t) {
    return a + (b - a) * t;
  }

  function easeInOutCubic(t) {
    return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
  }

  function easeOutQuad(t) {
    return 1 - (1 - t) * (1 - t);
  }

  function easeInQuad(t) {
    return t * t;
  }

  function hexToRgb(hex) {
    const clean = (hex || "#FFFFFF").replace("#", "");
    const n = parseInt(
      clean.length === 3 ? clean.split("").map((c) => c + c).join("") : clean,
      16
    );
    return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
  }

  function rgbLuma(r, g, b) {
    return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  }

  function makeCanvas(w, h) {
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(w));
    c.height = Math.max(1, Math.round(h));
    return c;
  }

  function makeValueNoise(seed) {
    const rng = mulberry32(seed);
    const perm = new Uint8Array(512);
    for (let i = 0; i < 256; i++) perm[i] = i;
    for (let i = 255; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = perm[i];
      perm[i] = perm[j];
      perm[j] = tmp;
    }
    for (let i = 0; i < 256; i++) perm[i + 256] = perm[i];

    function hash(ix, iy) {
      return perm[(perm[ix & 255] + (iy & 255)) & 255] / 255;
    }

    return function noise(x, y) {
      const ix = Math.floor(x);
      const iy = Math.floor(y);
      const fx = x - ix;
      const fy = y - iy;
      const ux = fx * fx * (3 - 2 * fx);
      const uy = fy * fy * (3 - 2 * fy);
      const a = hash(ix, iy);
      const b = hash(ix + 1, iy);
      const c = hash(ix, iy + 1);
      const d = hash(ix + 1, iy + 1);
      return lerp(lerp(a, b, ux), lerp(c, d, ux), uy);
    };
  }

  /**
   * Build reusable monochrome (white RGB, variable alpha) stippled aerosol brush stamps
   * using Box-Muller Gaussian radial placement and log-normal droplet size distribution.
   */
  function buildBrushTemplates(capType, count, grainAmount) {
    const specs = {
      fat:     { size: 164, sigma: 36, dots: 1080, coreMist: 0.24, minR: 0.7, maxR: 2.3, sputter: 24 },
      stencil: { size: 124, sigma: 26, dots: 1020, coreMist: 0.21, minR: 0.6, maxR: 1.9, sputter: 22 },
      skinny:  { size: 68,  sigma: 13, dots: 540,  coreMist: 0.34, minR: 0.5, maxR: 1.5, sputter: 14 },
    };
    const sp = specs[capType] || specs.stencil;
    const g = clamp(grainAmount, 0, 1);
    const templates = [];
    const half = sp.size / 2;

    for (let b = 0; b < count; b++) {
      const rng = mulberry32(104729 + b * 7919 + capType.charCodeAt(0) * 97);
      const c = makeCanvas(sp.size, sp.size);
      const ctx = c.getContext("2d");

      // Soft aerosol core fog; reduced when grainAmount is high
      const mistAlpha = sp.coreMist * lerp(1.65, 0.52, g);
      const grad = ctx.createRadialGradient(half, half, 0, half, half, sp.sigma * 2.05);
      grad.addColorStop(0.0, `rgba(255,255,255,${mistAlpha.toFixed(3)})`);
      grad.addColorStop(0.45, `rgba(255,255,255,${(mistAlpha * 0.52).toFixed(3)})`);
      grad.addColorStop(0.85, `rgba(255,255,255,${(mistAlpha * 0.12).toFixed(3)})`);
      grad.addColorStop(1.0, "rgba(255,255,255,0)");
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, sp.size, sp.size);

      // Individual Box-Muller Gaussian droplets with log-normal droplet size distribution
      const nDots = Math.round(sp.dots * lerp(0.55, 1.4, g));
      for (let i = 0; i < nDots; i++) {
        const u1 = Math.max(1e-6, rng());
        const u2 = rng();
        const mag = Math.sqrt(-2.0 * Math.log(u1)) * sp.sigma;
        const ang = u2 * Math.PI * 2;
        const x = half + Math.cos(ang) * mag;
        const y = half + Math.sin(ang) * mag;
        if (x < 1 || x > sp.size - 1 || y < 1 || y > sp.size - 1) continue;

        const normDist = mag / (sp.sigma * 2.35);
        const z = Math.sqrt(-2.0 * Math.log(Math.max(1e-6, rng()))) * Math.cos(rng() * Math.PI * 2);
        const rad = clamp(Math.exp(-0.22 + 0.45 * z) * lerp(sp.minR, sp.maxR, 0.48), sp.minR, sp.maxR);
        const alpha = clamp((1.0 - normDist * 0.72) * (0.30 + 0.62 * rng()), 0.05, 0.92);

        ctx.fillStyle = `rgba(255,255,255,${alpha.toFixed(3)})`;
        ctx.fillRect(x - rad * 0.5, y - rad * 0.5, rad, rad);
      }

      // Coarse outer cap-sputter flecks
      const nSputter = Math.round(sp.sputter * (0.3 + g));
      for (let i = 0; i < nSputter; i++) {
        const ang = rng() * Math.PI * 2;
        const mag = sp.sigma * (1.2 + rng() * 1.15);
        const x = half + Math.cos(ang) * mag;
        const y = half + Math.sin(ang) * mag;
        if (x < 2 || x > sp.size - 2 || y < 2 || y > sp.size - 2) continue;
        const rad = 1.1 + rng() * 1.7;
        ctx.fillStyle = `rgba(255,255,255,${(0.35 + rng() * 0.48).toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(x, y, rad * 0.5, 0, Math.PI * 2);
        ctx.fill();
      }
      templates.push(c);
    }
    return { size: sp.size, sigma: sp.sigma, templates };
  }

  function tintBrushBank(bank, hexColor, liftDark, maxCount) {
    const rgb = hexToRgb(hexColor);
    let r = rgb.r, g = rgb.g, b = rgb.b;
    if (liftDark) {
      // Lift very dark stencil colors slightly for overspray legibility on black mirror glass
      const luma = rgbLuma(r, g, b);
      if (luma < 0.34) {
        const lift = (0.34 - luma) * 255 * liftDark;
        r = Math.min(255, Math.round(r + lift * 0.88));
        g = Math.min(255, Math.round(g + lift * 0.94));
        b = Math.min(255, Math.round(b + lift * 1.12));
      }
    }
    const fill = `rgb(${r},${g},${b})`;
    const list = maxCount ? bank.templates.slice(0, maxCount) : bank.templates;
    return list.map((tpl) => {
      const c = makeCanvas(tpl.width, tpl.height);
      const ctx = c.getContext("2d");
      ctx.drawImage(tpl, 0, 0);
      ctx.globalCompositeOperation = "source-in";
      ctx.fillStyle = fill;
      ctx.fillRect(0, 0, c.width, c.height);
      return c;
    });
  }

  /**
   * Build a reusable 256x256 subtle fibrous stencil material tile (frosted mylar or dark kraft card).
   */
  function buildCardTextureTile(kind) {
    const size = 256;
    const c = makeCanvas(size, size);
    const ctx = c.getContext("2d");
    const img = ctx.createImageData(size, size);
    const d = img.data;
    const n1 = makeValueNoise(kind === "cardboard" ? 6113 : 2719);
    const n2 = makeValueNoise(kind === "cardboard" ? 9437 : 5107);
    const rng = mulberry32(kind === "cardboard" ? 7731 : 3391);

    // Base RGB tailored to dark two-way mirror: legible physical sheet without glaring brightness
    const baseR = kind === "cardboard" ? 84 : 52;
    const baseG = kind === "cardboard" ? 72 : 60;
    const baseB = kind === "cardboard" ? 58 : 74;
    const baseA = kind === "cardboard" ? 205 : 158;

    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        // Horizontal paper/mylar fiber + subtle organic blotch
        const fiber = kind === "cardboard"
          ? n1(x / 34, y / 4.5) * 0.55 + n2(x / 10, y / 10) * 0.30 + rng() * 0.15
          : n1(x / 26, y / 26) * 0.50 + n2(x / 8, y / 8) * 0.30 + rng() * 0.20;
        const delta = (fiber - 0.5) * (kind === "cardboard" ? 34 : 22);
        const idx = (y * size + x) * 4;
        d[idx]     = clamp(Math.round(baseR + delta), 12, 230);
        d[idx + 1] = clamp(Math.round(baseG + delta * 0.95), 12, 230);
        d[idx + 2] = clamp(Math.round(baseB + delta * 0.90), 12, 230);
        d[idx + 3] = baseA;
      }
    }
    ctx.putImageData(img, 0, 0);
    return c;
  }

  /**
   * Build a reusable 256x256 concrete / plaster tooth texture applied strictly inside painted pixels
   * so unpainted glass remains pure #000000.
   */
  function buildWallToothTile(strength) {
    const size = 256;
    const c = makeCanvas(size, size);
    const ctx = c.getContext("2d");
    const img = ctx.createImageData(size, size);
    const d = img.data;
    const n1 = makeValueNoise(4109);
    const n2 = makeValueNoise(8831);
    const rng = mulberry32(99173);
    const s = clamp(strength, 0, 1);

    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const coarse = n1(x / 20, y / 20);
        const mid = n2(x / 6.5, y / 6.5);
        const fine = rng();
        const pit = fine < 0.045 ? 0.52 : 1.0;
        const val = (0.50 * coarse + 0.32 * mid + 0.18 * fine) * pit;
        const shade = Math.round(clamp(lerp(1.0, 0.68 + val * 0.38, s), 0.52, 1.0) * 255);
        const idx = (y * size + x) * 4;
        d[idx] = shade;
        d[idx + 1] = shade;
        d[idx + 2] = shade;
        d[idx + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    return c;
  }

  /**
   * Build a complete per-layer paint target (`maskCanvas`) ONCE when a layer begins:
   *  - Crisp original artwork cutout
   *  - Localized stencil underspray (~20% of perimeter softly feathered where card lifts ~1mm)
   *    OR subtle unmasked aerosol aura around freehand graffiti tags
   *  - Subtle concrete/plaster wall-tooth multiplied strictly inside painted pixels
   *  - Binary hardCutoutCanvas for punching stencil openings
   */
  function buildLayerMasks(layerImg, layerMeta, fullW, fullH, undersprayAmount, wallToothTile, wallToothStrength, seed) {
    const maskCanvas = makeCanvas(fullW, fullH);
    const mctx = maskCanvas.getContext("2d");

    const hardCutoutCanvas = makeCanvas(fullW, fullH);
    const hctx = hardCutoutCanvas.getContext("2d");
    hctx.drawImage(layerImg, layerMeta.x, layerMeta.y);

    if (layerMeta.type === "mist") {
      mctx.drawImage(layerImg, layerMeta.x, layerMeta.y);
      return { maskCanvas, hardCutoutCanvas };
    }

    const pad = 16;
    const cw = layerMeta.w + pad * 2;
    const ch = layerMeta.h + pad * 2;

    if (layerMeta.type === "freehand") {
      // Half-res freehand edge halo to keep layer init fast on software Canvas2D
      const hw = Math.max(8, Math.ceil(cw * 0.5));
      const hh = Math.max(8, Math.ceil(ch * 0.5));
      const haloC = makeCanvas(hw, hh);
      const bctx = haloC.getContext("2d");
      bctx.filter = "blur(2.8px)";
      bctx.globalAlpha = 0.42;
      bctx.drawImage(layerImg, pad * 0.5, pad * 0.5, layerMeta.w * 0.5, layerMeta.h * 0.5);
      bctx.filter = "none";

      const bImg = bctx.getImageData(0, 0, hw, hh);
      const bd = bImg.data;
      const rng = mulberry32(seed ^ 0x33cc);
      for (let i = 0; i < bd.length; i += 4) {
        if (bd[i + 3] > 0) {
          const speck = rng() < 0.72 ? (0.35 + 0.65 * rng()) : 0.12;
          bd[i + 3] = Math.round(bd[i + 3] * speck);
        }
      }
      bctx.putImageData(bImg, 0, 0);
      mctx.drawImage(haloC, 0, 0, hw, hh, layerMeta.x - pad, layerMeta.y - pad, cw, ch);
      mctx.drawImage(layerImg, layerMeta.x, layerMeta.y);
    } else if (undersprayAmount > 0.01) {
      // Half-res localized stencil underspray blur
      const hw = Math.max(8, Math.ceil(cw * 0.5));
      const hh = Math.max(8, Math.ceil(ch * 0.5));
      const blurC = makeCanvas(hw, hh);
      const bctx = blurC.getContext("2d");
      const blurPx = (0.8 + undersprayAmount * 2.1).toFixed(1);
      bctx.filter = `blur(${blurPx}px)`;
      bctx.drawImage(layerImg, pad * 0.5, pad * 0.5, layerMeta.w * 0.5, layerMeta.h * 0.5);
      bctx.filter = "none";

      const bImg = bctx.getImageData(0, 0, hw, hh);
      const bd = bImg.data;
      const noise = makeValueNoise(seed);
      const rng = mulberry32(seed ^ 0x55aa);
      const scale = 1 / 24;
      const strength = clamp(undersprayAmount, 0, 1);

      for (let y = 0; y < hh; y++) {
        for (let x = 0; x < hw; x++) {
          const idx = (y * hw + x) * 4;
          const a = bd[idx + 3];
          if (a === 0) continue;
          const nv = noise(x * scale, y * scale);
          const lift = clamp((nv - 0.50) / 0.34, 0, 1) * strength;
          if (lift <= 0.01) {
            bd[idx + 3] = 0;
          } else {
            const speck = 0.42 + 0.58 * rng();
            bd[idx + 3] = Math.round(a * lift * 0.68 * speck);
          }
        }
      }
      bctx.putImageData(bImg, 0, 0);
      mctx.drawImage(blurC, 0, 0, hw, hh, layerMeta.x - pad, layerMeta.y - pad, cw, ch);
      mctx.drawImage(layerImg, layerMeta.x, layerMeta.y);
    } else {
      mctx.drawImage(layerImg, layerMeta.x, layerMeta.y);
    }

    // Modulate RGB of painted pixels with wall tooth without altering alpha
    if (wallToothStrength > 0.01) {
      const rx0 = Math.max(0, layerMeta.x - pad);
      const ry0 = Math.max(0, layerMeta.y - pad);
      const rw = Math.min(fullW - rx0, layerMeta.w + pad * 2);
      const rh = Math.min(fullH - ry0, layerMeta.h + pad * 2);
      const toothData = wallToothTile.getContext("2d").getImageData(0, 0, 256, 256).data;
      const mImg = mctx.getImageData(rx0, ry0, rw, rh);
      const md = mImg.data;
      for (let y = 0; y < rh; y++) {
        const ty = (ry0 + y) & 255;
        for (let x = 0; x < rw; x++) {
          const idx = (y * rw + x) * 4;
          if (md[idx + 3] === 0) continue;
          const tx = (rx0 + x) & 255;
          const shade = toothData[(ty * 256 + tx) * 4];
          md[idx]     = (md[idx]     * shade + 127) >> 8;
          md[idx + 1] = (md[idx + 1] * shade + 127) >> 8;
          md[idx + 2] = (md[idx + 2] * shade + 127) >> 8;
        }
      }
      mctx.putImageData(mImg, rx0, ry0);
    }

    return { maskCanvas, hardCutoutCanvas };
  }

  const TARGET_PAINT_SECONDS = 35;
  const WRIST_TIME_FACTOR = 0.995;

  function getLayerBaseVel(meta) {
    if (meta.type === "freehand") return 940;
    if (meta.type === "spot") return 700;
    if (meta.type === "mist") return 1220;
    if (meta.cap === "fat") return 1850;
    if (meta.cap === "skinny") return 1220;
    return 1520;
  }

  function getStrokeGap(meta, prevStroke, nextStroke) {
    if (nextStroke.passIndex !== prevStroke.passIndex) return 0.13;
    const prevEnd = prevStroke.pts[prevStroke.pts.length - 1];
    const nextStart = nextStroke.pts[0];
    const jumpDist = Math.hypot(nextStart.x - prevEnd.x, nextStart.y - prevEnd.y);
    if (jumpDist > 140) return 0.08;
    return meta.type === "freehand" ? 0.04 : 0.045;
  }

  /**
   * Plan human wrist-sweep spray strokes by inspecting actual alpha pixels of the layer
   * along rotated sweep bands, lifting off over wide empty gaps.
   */
  function planLayerStrokes(layerImg, fullW, fullH, layerMeta, rng, spraySize) {
    const sMult = clamp(spraySize || 1.0, 0.4, 2.0);
    const W = fullW;
    const H = fullH;
    const cx = layerMeta.x + layerMeta.w * 0.5;
    const cy = layerMeta.y + layerMeta.h * 0.5;

    if (layerMeta.type === "mist") {
      // Broad freehand fat-cap sweeping bursts across the halo
      const rx = layerMeta.w * 0.42;
      const ry = layerMeta.h * 0.42;
      const strokes = [];
      const sweeps = 6;
      const baseAngle = ((rng() - 0.5) * 30) * Math.PI / 180;
      for (let i = 0; i < sweeps; i++) {
        const yOff = ((i / (sweeps - 1)) - 0.5) * ry * 1.75;
        const dir = i % 2 === 0 ? 1 : -1;
        const xSpan = rx * (1.05 - Math.abs(yOff / (ry * 1.25)) * 0.25);
        const pts = [];
        for (let s = 0; s <= 16; s++) {
          const u = s / 16;
          const lu = lerp(-xSpan * dir, xSpan * dir, u);
          const lv = yOff + Math.sin(u * Math.PI) * (dir * 16) + (rng() - 0.5) * 6;
          pts.push({
            x: cx + lu * Math.cos(baseAngle) - lv * Math.sin(baseAngle),
            y: cy + lu * Math.sin(baseAngle) + lv * Math.cos(baseAngle),
          });
        }
        strokes.push({ pts, passIndex: i < 3 ? 0 : 1, speedMult: 1.05, opacity: 0.72, scale: 1.35 });
      }
      return strokes;
    }

    if (layerMeta.type === "drip_block") {
      // Horizontal bursts across top pool before vertical drip reveal
      const topH = Math.max(26, layerMeta.h * 0.36);
      const strokes = [];
      for (let r = 0; r < 3; r++) {
        const dir = r % 2 === 0 ? 1 : -1;
        const y = layerMeta.y + (r + 0.5) * (topH / 3);
        const pts = [];
        for (let s = 0; s <= 12; s++) {
          const u = s / 12;
          pts.push({
            x: dir > 0 ? lerp(layerMeta.x - 16, layerMeta.x + layerMeta.w + 16, u)
                       : lerp(layerMeta.x + layerMeta.w + 16, layerMeta.x - 16, u),
            y: y + Math.sin(u * Math.PI) * 5,
          });
        }
        strokes.push({ pts, passIndex: r === 0 ? 0 : 1, speedMult: 1.1, opacity: r === 0 ? 0.65 : 0.92, scale: 0.95 });
      }
      return strokes;
    }

    if (layerMeta.type === "freehand" && layerMeta.strokes && layerMeta.strokes.length) {
      // Freehand stroke playback along extracted paths
      return layerMeta.strokes.map((chain, ci) => ({
        pts: chain.map(([x, y, r]) => ({ x, y, r })),
        passIndex: 0,
        speedMult: 1.25 + (rng() - 0.5) * 0.16,
        opacity: 0.88,
        scale: 1.18,
        isFreehand: true,
        chainIndex: ci,
      }));
    }

    // Downsample occupancy scan to 1/4 scale directly from layerImg to keep planning cheap
    const pad = 6;
    const bx = Math.max(0, layerMeta.x - pad);
    const by = Math.max(0, layerMeta.y - pad);
    const bw = Math.min(W - bx, layerMeta.w + pad * 2);
    const bh = Math.min(H - by, layerMeta.h + pad * 2);
    const ds = 4;
    const sw = Math.max(4, Math.ceil(bw / ds));
    const sh = Math.max(4, Math.ceil(bh / ds));
    const mini = makeCanvas(sw, sh);
    const miniCtx = mini.getContext("2d");
    const sx = sw / Math.max(1, bw);
    const sy = sh / Math.max(1, bh);
    miniCtx.drawImage(
      layerImg,
      (layerMeta.x - bx) * sx,
      (layerMeta.y - by) * sy,
      layerMeta.w * sx,
      layerMeta.h * sy
    );
    const imgData = miniCtx.getImageData(0, 0, sw, sh).data;

    function alphaAt(wx, wy) {
      const lx = Math.floor((wx - bx) * sx);
      const ly = Math.floor((wy - by) * sy);
      if (lx < 0 || ly < 0 || lx >= sw || ly >= sh) return 0;
      return imgData[(ly * sw + lx) * 4 + 3];
    }

    // Standard and spot stencils: overlapping passes with active-ink gap lifting
    const numPasses = layerMeta.passes || 2;
    const baseDeg = (layerMeta.angle || -12) + (rng() - 0.5) * 14;
    const capSizes = { fat: 164, stencil: 124, skinny: 68 };
    const brushDiam = (capSizes[layerMeta.cap || "stencil"] || 124) * sMult;
    const isSpot = layerMeta.type === "spot";

    const strokes = [];
    for (let pass = 0; pass < numPasses; pass++) {
      const angleDeg = pass === 0 ? baseDeg : (baseDeg + (rng() > 0.5 ? 16 : -16));
      const rad = angleDeg * Math.PI / 180;
      const cosA = Math.cos(rad);
      const sinA = Math.sin(rad);

      const corners = [
        [layerMeta.x - cx, layerMeta.y - cy],
        [layerMeta.x + layerMeta.w - cx, layerMeta.y - cy],
        [layerMeta.x + layerMeta.w - cx, layerMeta.y + layerMeta.h - cy],
        [layerMeta.x - cx, layerMeta.y + layerMeta.h - cy],
      ];
      let uMin = Infinity, uMax = -Infinity, vMin = Infinity, vMax = -Infinity;
      for (const [dx, dy] of corners) {
        const u = dx * cosA + dy * sinA;
        const v = -dx * sinA + dy * cosA;
        if (u < uMin) uMin = u;
        if (u > uMax) uMax = u;
        if (v < vMin) vMin = v;
        if (v > vMax) vMax = v;
      }

      // Pass 1 uses wider spacing for a light base coat; pass 2 fills in
      const bandStep = isSpot
        ? Math.max(12, brushDiam * (pass === 0 ? 0.40 : 0.30))
        : Math.max(18, brushDiam * (pass === 0 ? 0.50 : 0.38));

      const numBands = Math.max(1, Math.ceil((vMax - vMin) / bandStep));
      const actualStep = (vMax - vMin) / numBands;
      const bottomUp = pass === 1 && rng() > 0.45;
      const overshoot = isSpot ? 14 : 22;

      for (let bi = 0; bi < numBands; bi++) {
        const bIdx = bottomUp ? (numBands - 1 - bi) : bi;
        const vCenter = vMin + (bIdx + 0.5) * actualStep + (rng() - 0.5) * actualStep * 0.16;

        const sampleStep = 8;
        const halfBand = Math.max(12, actualStep * 0.60);
        const spans = [];
        let inSpan = false;
        let spanStart = 0;
        let lastHit = 0;
        const mergeGap = isSpot
          ? 28
          : (layerMeta.cap === "skinny" ? 32 : (layerMeta.cap === "fat" ? 68 : 50));

        for (let u = uMin; u <= uMax; u += sampleStep) {
          let hit = false;
          for (let dv = -halfBand; dv <= halfBand; dv += 7) {
            const wx = cx + u * cosA - (vCenter + dv) * sinA;
            const wy = cy + u * sinA + (vCenter + dv) * cosA;
            if (alphaAt(wx, wy) > 25) {
              hit = true;
              break;
            }
          }
          if (hit) {
            if (!inSpan) {
              inSpan = true;
              spanStart = u;
            }
            lastHit = u;
          } else if (inSpan && (u - lastHit) > mergeGap) {
            spans.push([spanStart - overshoot, lastHit + overshoot]);
            inSpan = false;
          }
        }
        if (inSpan) {
          spans.push([spanStart - overshoot, lastHit + overshoot]);
        }
        if (!spans.length) continue;

        const dir = ((bi + pass) % 2 === 0) ? 1 : -1;
        const orderedSpans = dir > 0 ? spans : spans.slice().reverse();

        for (const [uA, uB] of orderedSpans) {
          const uFrom = dir > 0 ? uA : uB;
          const uTo = dir > 0 ? uB : uA;
          const spanLen = Math.abs(uTo - uFrom);
          const steps = Math.max(6, Math.min(28, Math.ceil(spanLen / 18)));
          const arcAmp = (rng() - 0.5) * Math.min(18, spanLen * 0.055);
          const pts = [];
          for (let s = 0; s <= steps; s++) {
            const t = s / steps;
            const u = lerp(uFrom, uTo, t);
            const v = vCenter + Math.sin(t * Math.PI) * arcAmp + Math.sin(t * Math.PI * 2.5) * 1.4;
            pts.push({
              x: cx + u * cosA - v * sinA,
              y: cy + u * sinA + v * cosA,
            });
          }
          strokes.push({
            pts,
            passIndex: pass,
            speedMult: pass === 0 ? 1.32 : 1.0,
            // Pass 1 deposits ~44% coverage; pass 2 builds to full opacity
            opacity: pass === 0 ? 0.44 : 0.90,
            scale: pass === 0 ? 1.06 : 1.0,
          });
        }
      }
    }
    return strokes;
  }

  function computeStencilRect(layerMeta, fullW, fullH) {
    const isSpot = layerMeta.type === "spot";
    const padX = isSpot ? 44 : 38;
    const padY = isSpot ? 40 : 34;
    const x = Math.max(4, layerMeta.x - padX);
    const y = Math.max(4, layerMeta.y - padY);
    const right = Math.min(fullW - 4, layerMeta.x + layerMeta.w + padX);
    const bottom = Math.min(fullH - 4, layerMeta.y + layerMeta.h + padY);
    return { x, y, w: right - x, h: bottom - y };
  }

  class StreetArtEngine {
    constructor(canvas, options) {
      this.canvas = canvas;
      this.ctx = canvas.getContext("2d", { alpha: false });
      this.config = Object.assign({
        stencilMode: "cutout",      // "cutout" (Mylar) | "cardboard" | "ghost" | "off"
        stencilVisibility: 0.78,    // 0 .. 1 (controls cutout card & bevel clarity)
        spraySpeed: 1.0,            // 0.5 .. 2.0
        spraySize: 1.25,            // 0.45 .. 1.80 (nozzle cone diameter multiplier)
        oversprayOpacity: 0.46,     // 0 .. 1
        grainAmount: 0.68,          // 0 .. 1
        undersprayAmount: 0.55,     // 0 .. 1
        wallTooth: 0.48,            // 0 .. 1
        dripAmount: 0.85,           // 0 .. 1.5
        wetSheen: true,
        mistPlume: true,
        transitionStyle: "fade",    // "fade" | "roller"
        targetFps: 24,
        holdSeconds: 15,
        showCaption: false,
        seed: 0,
        onStatus: null,
        onComplete: null,
      }, options || {});

      this.brushes = {};
      this.rebuildStaticTextures();

      this.piece = null;
      this.loadedImages = [];
      this.plannedLayers = [];
      this.paceSpray = 1.0;
      this.paceChrome = 1.0;
      this.rafId = 0;
      this.holdTimeout = 0;
      this.paused = false;
      this.state = "idle";
      this.lastTickTs = 0;
      this.lastFrameTs = 0;
      this.fpsEma = 0;
      this.drawMsEma = 0;

      // Scratch buffers for batched dirty-rect masking
      this.scratchSize = 460;
      this.scratchA = makeCanvas(this.scratchSize, this.scratchSize);
      this.scratchACtx = this.scratchA.getContext("2d");
      this.scratchB = makeCanvas(this.scratchSize, this.scratchSize);
      this.scratchBCtx = this.scratchB.getContext("2d");
    }

    rebuildStaticTextures() {
      this.brushes.fat = buildBrushTemplates("fat", 10, this.config.grainAmount);
      this.brushes.stencil = buildBrushTemplates("stencil", 12, this.config.grainAmount);
      this.brushes.skinny = buildBrushTemplates("skinny", 10, this.config.grainAmount);
      this.wallToothTile = buildWallToothTile(this.config.wallTooth);
      this.mylarTile = buildCardTextureTile("mylar");
      this.cardboardTile = buildCardTextureTile("cardboard");
    }

    updateConfig(partial) {
      const needBrushRebuild = (partial.grainAmount !== undefined && partial.grainAmount !== this.config.grainAmount);
      const needWallRebuild = (partial.wallTooth !== undefined && partial.wallTooth !== this.config.wallTooth);
      const needCardRebuild = (
        (partial.stencilMode !== undefined && partial.stencilMode !== this.config.stencilMode) ||
        (partial.stencilVisibility !== undefined && partial.stencilVisibility !== this.config.stencilVisibility)
      );
      const needPaceRecompute = (
        partial.stencilMode !== undefined && partial.stencilMode !== this.config.stencilMode
      );
      Object.assign(this.config, partial);
      if (needBrushRebuild) {
        this.brushes.fat = buildBrushTemplates("fat", 10, this.config.grainAmount);
        this.brushes.stencil = buildBrushTemplates("stencil", 12, this.config.grainAmount);
        this.brushes.skinny = buildBrushTemplates("skinny", 10, this.config.grainAmount);
        if (this.activeLayer) this._setupActiveBrushes();
      }
      if (needWallRebuild) {
        this.wallToothTile = buildWallToothTile(this.config.wallTooth);
      }
      if (needCardRebuild && this.activeLayer) {
        this.activeLayer.stencilCardCanvas = null;
        this.activeLayer.peelGeom = null;
      }
      if (needPaceRecompute && this.plannedLayers && this.plannedLayers.length) {
        this._computePiecePace();
      }
    }

    async loadPiece(piece, preloadedImages) {
      this.stop();
      this.piece = piece;
      if (preloadedImages && preloadedImages.length === piece.layers.length) {
        this.loadedImages = preloadedImages;
      } else {
        this.loadedImages = await Promise.all(piece.layers.map((L) => new Promise((resolve, reject) => {
          const im = new Image();
          im.onload = () => resolve(im);
          im.onerror = reject;
          im.src = L.dataUri || L.url;
        })));
      }
      this.start();
    }

    start() {
      if (!this.piece || !this.loadedImages.length) return;
      this.stop();
      if (this.activeLayer) {
        this._disposeLayer(this.activeLayer);
        this.activeLayer = null;
      }
      const W = this.piece.width;
      const H = this.piece.height;
      this.W = W;
      this.H = H;
      this.canvas.width = W;
      this.canvas.height = H;

      this.wallCanvas = makeCanvas(W, H);
      this.wallCtx = this.wallCanvas.getContext("2d");
      this.wallCtx.fillStyle = "#000000";
      this.wallCtx.fillRect(0, 0, W, H);

      // Persistent coverage accumulator (white alpha 0..1) for current layer
      this.sprayAccumCanvas = makeCanvas(W, H);
      this.sprayAccumCtx = this.sprayAccumCanvas.getContext("2d");

      // Exact painted result of current layer: C(x,y) * maskCanvas(x,y)
      this.layerPaintCanvas = makeCanvas(W, H);
      this.layerPaintCtx = this.layerPaintCanvas.getContext("2d");

      // Overspray accumulating on the physical stencil card outside cutouts
      this.stencilOversprayCanvas = makeCanvas(W, H);
      this.stencilOversprayCtx = this.stencilOversprayCanvas.getContext("2d");

      this.seed = this.config.seed || ((Date.now() ^ Math.floor(Math.random() * 1e9)) >>> 0);
      this.rng = mulberry32(this.seed);

      this.layerIndex = -1;
      this.activeLayer = null;
      this.plannedLayers = [];
      this.paceSpray = 1.0;
      this.paceChrome = 1.0;
      this.airbornePuffs = [];
      this.wetSpots = [];
      this.activeDrips = [];
      this.transitionT = 0;
      this.transitionDoneCb = null;
      this.elapsedPiece = 0;
      this.paused = false;

      this.ctx.fillStyle = "#000000";
      this.ctx.fillRect(0, 0, W, H);

      this._planPiece();
      this._computePiecePace();
      this._advanceLayer();
      this.lastTickTs = performance.now();
      this.lastFrameTs = this.lastTickTs;
      this._scheduleFrame();
    }

    stop() {
      if (this.rafId) {
        cancelAnimationFrame(this.rafId);
        this.rafId = 0;
      }
      if (this.holdTimeout) {
        clearTimeout(this.holdTimeout);
        this.holdTimeout = 0;
      }
    }

    setPaused(p) {
      this.paused = !!p;
      if (this.paused) {
        if (this.holdTimeout) {
          clearTimeout(this.holdTimeout);
          this.holdTimeout = 0;
        }
      } else if (this.state !== "hold" && this.state !== "idle" && !this.rafId) {
        this.lastTickTs = performance.now();
        this._scheduleFrame();
      }
    }

    stepNextLayer() {
      if (!this.piece) return;
      if (this.activeLayer) {
        this._commitLayerToWall(true);
        this.stencilOversprayCtx.clearRect(0, 0, this.W, this.H);
      }
      this._advanceLayer();
      if (this.state !== "hold" && !this.rafId) {
        this.lastTickTs = performance.now();
        this._scheduleFrame();
      }
    }

    jumpToEnd() {
      if (!this.piece) return;
      this.stop();
      this.wallCtx.fillStyle = "#000000";
      this.wallCtx.fillRect(0, 0, this.W, this.H);
      for (let i = 0; i < this.piece.layers.length; i++) {
        const L = this.piece.layers[i];
        const im = this.loadedImages[i];
        const { maskCanvas } = buildLayerMasks(
          im, L, this.W, this.H, this.config.undersprayAmount, this.wallToothTile, this.config.wallTooth, this.seed + i * 313
        );
        this.wallCtx.drawImage(maskCanvas, 0, 0);
      }
      this.activeLayer = null;
      this.airbornePuffs = [];
      this.wetSpots = [];
      this.activeDrips = [];
      this.ctx.drawImage(this.wallCanvas, 0, 0);
      this._enterHold();
    }

    /**
     * Play the configured exit transition ("fade" or "roller") back to pure #000000 black,
     * then invoke onDone().
     */
    playTransitionOut(onDone) {
      if (!this.wallCanvas) {
        if (onDone) onDone();
        return;
      }
      this.stop();
      this.state = "transition";
      this.transitionT = 0;
      this.transitionDuration = this.config.transitionStyle === "roller" ? 1.15 : 1.05;
      this.transitionDoneCb = onDone || null;
      this._emitStatus(this.config.transitionStyle === "roller" ? "BUFFING WALL · ROLLER" : "FADING TO BLACK");
      this.lastTickTs = performance.now();
      this.lastFrameTs = this.lastTickTs;
      this._scheduleFrame();
    }

    _setupActiveBrushes() {
      const L = this.activeLayer;
      const cap = L.meta.cap || "stencil";
      const bank = this.brushes[cap] || this.brushes.stencil;
      L.rawBrushes = bank.templates;
      // Limit tinted overspray bank to 6 stamps to keep layer init fast
      L.oversprayBrushes = tintBrushBank(bank, L.meta.color, 0.90, 6);
      L.brushSize = bank.size;
    }

    _disposeLayer(L) {
      if (!L) return;
      for (const k of ["maskCanvas", "hardCutoutCanvas", "stencilCardCanvas", "peelSheetCanvas", "peelBackCanvas"]) {
        if (L[k]) {
          L[k].width = 1;
          L[k].height = 1;
          L[k] = null;
        }
      }
      if (L.oversprayBrushes) {
        for (const c of L.oversprayBrushes) {
          c.width = 1;
          c.height = 1;
        }
        L.oversprayBrushes = null;
      }
      L.peelGeom = null;
    }

    _planPiece() {
      this.plannedLayers = [];
      if (!this.piece || !this.loadedImages.length) return;
      for (let i = 0; i < this.piece.layers.length; i++) {
        const meta = this.piece.layers[i];
        const img = this.loadedImages[i];
        const strokes = planLayerStrokes(img, this.W, this.H, meta, this.rng, this.config.spraySize);
        const strokeLengths = strokes.map((st) => this._polylineLen(st.pts));
        const baseVel = getLayerBaseVel(meta);
        const layerSpeed = meta.speed || 1.0;
        let sprayDuration = 0;
        for (let s = 0; s < strokes.length; s++) {
          const st = strokes[s];
          const vel = Math.max(1, baseVel * (st.speedMult || 1.0) * layerSpeed);
          sprayDuration += (strokeLengths[s] / vel) * WRIST_TIME_FACTOR;
          if (s + 1 < strokes.length) {
            sprayDuration += getStrokeGap(meta, st, strokes[s + 1]);
          }
        }
        if (meta.type === "drip_block") {
          sprayDuration += 1.25;
        }
        this.plannedLayers.push({ meta, strokes, strokeLengths, sprayDuration });
      }
    }

    _computePiecePace() {
      if (!this.plannedLayers || !this.plannedLayers.length) {
        this.paceSpray = 1.0;
        this.paceChrome = 1.0;
        return;
      }
      let totalSpray = 0;
      let totalChrome = 0;
      for (const pl of this.plannedLayers) {
        const usesStencil = (pl.meta.type === "stencil" || pl.meta.type === "spot") && this.config.stencilMode !== "off";
        totalSpray += pl.sprayDuration;
        totalChrome += (usesStencil ? (0.85 + 0.95) : 0) + 0.22;
      }
      const overall = (totalSpray + totalChrome) / TARGET_PAINT_SECONDS;
      this.paceChrome = clamp(overall, 0.85, 1.30);
      const sprayBudget = Math.max(4, TARGET_PAINT_SECONDS - totalChrome / this.paceChrome);
      this.paceSpray = totalSpray > 0.1 ? clamp(totalSpray / sprayBudget, 0.85, 2.0) : 1.0;
    }

    _advanceLayer() {
      if (this.activeLayer) this._disposeLayer(this.activeLayer);
      this.layerIndex += 1;
      if (this.layerIndex >= this.piece.layers.length) {
        this.activeLayer = null;
        if (this.activeDrips.length > 0 || this.wetSpots.length > 0) {
          this.state = "settling";
          this.settleTimer = 0;
          this._emitStatus("DRIPS SETTLING");
        } else {
          this._enterHold();
        }
        return;
      }

      const meta = this.piece.layers[this.layerIndex];
      const img = this.loadedImages[this.layerIndex];
      const { maskCanvas, hardCutoutCanvas } = buildLayerMasks(
        img, meta, this.W, this.H, this.config.undersprayAmount, this.wallToothTile, this.config.wallTooth, this.seed + this.layerIndex * 313
      );
      const planned = this.plannedLayers[this.layerIndex];
      const strokes = planned ? planned.strokes : planLayerStrokes(img, this.W, this.H, meta, this.rng, this.config.spraySize);
      const strokeLengths = planned ? planned.strokeLengths : strokes.map((st) => this._polylineLen(st.pts));
      const stencilRect = computeStencilRect(meta, this.W, this.H);

      const misregX = (this.layerIndex === 0 || meta.type === "mist") ? 0 : (this.rng() - 0.5) * 2.2;
      const misregY = (this.layerIndex === 0 || meta.type === "mist") ? 0 : (this.rng() - 0.5) * 2.2;

      this.sprayAccumCtx.clearRect(0, 0, this.W, this.H);
      this.layerPaintCtx.clearRect(0, 0, this.W, this.H);
      this.stencilOversprayCtx.clearRect(0, 0, this.W, this.H);

      const usesStencil = (meta.type === "stencil" || meta.type === "spot") && this.config.stencilMode !== "off";
      const peelCorner = this.rng() > 0.45 ? 1 : -1;

      const maxDrips = Math.round((meta.drips ? meta.drips.length : 0) * this.config.dripAmount);
      const pendingDrips = (meta.drips || []).slice(0, Math.min(meta.drips.length, maxDrips)).map((d) => ({
        x: d.x + (this.rng() - 0.5) * 4,
        y: d.y,
        maxLen: d.maxLen * (0.65 + this.rng() * 0.65) * clamp(this.config.dripAmount, 0.2, 1.5),
        triggered: false,
      }));

      // Pre-generate organic drip front offsets for drip_block layers
      const dripFrontNoise = [];
      for (let i = 0; i < 16; i++) dripFrontNoise.push(0.72 + this.rng() * 0.56);

      this.activeLayer = {
        meta,
        img,
        maskCanvas,
        hardCutoutCanvas,
        strokes,
        stencilRect,
        usesStencil,
        misregX,
        misregY,
        peelCorner,
        strokeIdx: 0,
        strokeDist: 0,
        strokeLengths,
        strokeGapTimer: 0,
        phaseTimer: 0,
        peelDuration: 0.95,
        alignDuration: usesStencil ? 0.85 : 0.10,
        pauseAfterPeel: 0.22,
        pendingDrips,
        dripBlockTimer: 0,
        dripFrontNoise,
        stencilCardCanvas: null,
        peelSheetCanvas: null,
        peelBackCanvas: null,
        peelGeom: null,
      };
      this._setupActiveBrushes();

      if (usesStencil) {
        this.state = "aligning";
        this._emitStatus(`ALIGNING STENCIL · ${meta.name}`);
      } else {
        this.state = "spraying";
        const tag = meta.type === "freehand" ? "FREEHAND TAG" : (meta.type === "mist" ? "FAT-CAP MIST" : "SPRAYING");
        this._emitStatus(`${tag} · ${meta.name}`);
      }
    }

    _polylineLen(pts) {
      let total = 0;
      for (let i = 1; i < pts.length; i++) {
        total += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
      }
      return Math.max(1, total);
    }

    _samplePolyline(pts, dist) {
      let acc = 0;
      for (let i = 1; i < pts.length; i++) {
        const seg = Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
        if (acc + seg >= dist || i === pts.length - 1) {
          const t = seg > 1e-4 ? clamp((dist - acc) / seg, 0, 1) : 1;
          return {
            x: lerp(pts[i - 1].x, pts[i].x, t),
            y: lerp(pts[i - 1].y, pts[i].y, t),
            dx: (pts[i].x - pts[i - 1].x) / Math.max(1e-4, seg),
            dy: (pts[i].y - pts[i - 1].y) / Math.max(1e-4, seg),
          };
        }
        acc += seg;
      }
      const last = pts[pts.length - 1];
      return { x: last.x, y: last.y, dx: 1, dy: 0 };
    }

    /**
     * Batched dirty-rect aerosol stamping:
     * Stamps ALL sub-dabs for the current frame into sprayAccumCanvas first, then performs
     * the source-in / destination-out mask composite once over their union rect.
     */
    _stampAerosolBatch(dabs) {
      if (!dabs || !dabs.length) return;
      const L = this.activeLayer;
      const meta = L.meta;
      const sMult = clamp(this.config.spraySize || 1.0, 0.4, 2.0);
      const ac = this.sprayAccumCtx;

      let ux0 = Infinity, uy0 = Infinity, ux1 = -Infinity, uy1 = -Infinity;
      const prepared = [];

      for (let i = 0; i < dabs.length; i++) {
        const d = dabs[i];
        const bSize = Math.round(L.brushSize * d.scale * sMult);
        const half = Math.ceil(bSize * 0.5) + 2;
        const biRaw = Math.floor(this.rng() * L.rawBrushes.length);
        const biOver = biRaw % L.oversprayBrushes.length;
        const rot = this.rng() * Math.PI * 2;
        const op = clamp(d.opacity, 0.05, 1.0);

        // 1. Stamp monochrome stipple brush into persistent sprayAccumCanvas
        ac.save();
        ac.translate(d.x, d.y);
        ac.rotate(rot);
        ac.globalAlpha = op;
        ac.drawImage(L.rawBrushes[biRaw], -bSize * 0.5, -bSize * 0.5, bSize, bSize);
        ac.restore();

        if (d.x - half < ux0) ux0 = d.x - half;
        if (d.y - half < uy0) uy0 = d.y - half;
        if (d.x + half > ux1) ux1 = d.x + half;
        if (d.y + half > uy1) uy1 = d.y + half;

        prepared.push({ x: d.x, y: d.y, dx: d.dx, dy: d.dy, bSize, biOver, rot, op });
      }

      // Clamp union dirty rect to canvas, growing scratch buffers if a fast stroke exceeds scratchSize
      const px0 = Math.max(0, Math.floor(ux0));
      const py0 = Math.max(0, Math.floor(uy0));
      const pw = Math.min(this.W, Math.ceil(ux1)) - px0;
      const ph = Math.min(this.H, Math.ceil(uy1)) - py0;

      if (pw > 0 && ph > 0) {
        if (pw > this.scratchA.width || ph > this.scratchA.height) {
          const nw = Math.max(this.scratchA.width, pw);
          const nh = Math.max(this.scratchA.height, ph);
          this.scratchA.width = nw;
          this.scratchA.height = nh;
          this.scratchB.width = nw;
          this.scratchB.height = nh;
        }
        // 2. ONCE per frame: layerPaint[dirty] = sprayAccum[dirty] * maskCanvas[dirty]
        const sA = this.scratchACtx;
        sA.globalCompositeOperation = "source-over";
        sA.globalAlpha = 1.0;
        sA.clearRect(0, 0, pw, ph);
        sA.drawImage(this.sprayAccumCanvas, px0, py0, pw, ph, 0, 0, pw, ph);
        sA.globalCompositeOperation = "source-in";
        sA.drawImage(L.maskCanvas, px0, py0, pw, ph, 0, 0, pw, ph);

        this.layerPaintCtx.clearRect(px0, py0, pw, ph);
        this.layerPaintCtx.drawImage(this.scratchA, 0, 0, pw, ph, px0, py0, pw, ph);

        // 3. ONCE per frame: accumulate physical overspray OUTSIDE cutout onto stencilOversprayCanvas
        if (L.usesStencil && this.config.oversprayOpacity > 0.01) {
          const sB = this.scratchBCtx;
          sB.globalCompositeOperation = "source-over";
          sB.globalAlpha = 1.0;
          sB.clearRect(0, 0, pw, ph);
          for (let i = 0; i < prepared.length; i++) {
            const pr = prepared[i];
            sB.save();
            sB.translate(pr.x - px0, pr.y - py0);
            sB.rotate(pr.rot);
            sB.globalAlpha = clamp(pr.op * 0.56, 0.05, 0.80);
            sB.drawImage(L.oversprayBrushes[pr.biOver], -pr.bSize * 0.5, -pr.bSize * 0.5, pr.bSize, pr.bSize);
            sB.restore();
          }
          sB.globalCompositeOperation = "destination-out";
          sB.globalAlpha = 1.0;
          sB.drawImage(L.hardCutoutCanvas, px0, py0, pw, ph, 0, 0, pw, ph);

          const r = L.stencilRect;
          this.stencilOversprayCtx.save();
          this.stencilOversprayCtx.beginPath();
          this.stencilOversprayCtx.rect(r.x, r.y, r.w, r.h);
          this.stencilOversprayCtx.clip();
          this.stencilOversprayCtx.drawImage(this.scratchB, 0, 0, pw, ph, px0, py0, pw, ph);
          this.stencilOversprayCtx.restore();
        }
      }

      // 4. Spawn airborne mist puffs at the leading nozzle tip
      const tip = prepared[prepared.length - 1];
      if (this.config.mistPlume) {
        const rgb = hexToRgb(meta.color);
        const luma = rgbLuma(rgb.r, rgb.g, rgb.b);
        const mr = luma < 0.28 ? Math.min(255, rgb.r + 82) : rgb.r;
        const mg = luma < 0.28 ? Math.min(255, rgb.g + 90) : rgb.g;
        const mb = luma < 0.28 ? Math.min(255, rgb.b + 104) : rgb.b;

        for (let p = 0; p < 2; p++) {
          this.airbornePuffs.push({
            x: tip.x + (this.rng() - 0.5) * 8,
            y: tip.y + (this.rng() - 0.5) * 8,
            vx: tip.dx * 16 + (this.rng() - 0.5) * 18,
            vy: tip.dy * 16 - 10 + (this.rng() - 0.5) * 16,
            r: (meta.cap === "fat" ? 30 : (meta.cap === "skinny" ? 13 : 20)) * sMult * (0.8 + this.rng() * 0.4),
            age: 0,
            maxAge: 0.075 + this.rng() * 0.035,
            color: `${mr},${mg},${mb}`,
            alpha: meta.type === "mist" ? 0.22 : 0.30,
          });
        }
      }

      // 5. Register brief wet-to-dry lacquer sheen along the stroke
      if (this.config.wetSheen && meta.type !== "mist") {
        this.wetSpots.push({
          x: tip.x + (this.rng() - 0.5) * 10,
          y: tip.y + (this.rng() - 0.5) * 10,
          r: (meta.cap === "skinny" ? 11 : 18) * sMult * (0.7 + this.rng() * 0.6),
          age: 0,
          maxAge: 1.0 + this.rng() * 0.55,
        });
        if (this.wetSpots.length > 36) this.wetSpots.shift();
      }

      // 6. Trigger physics gravity drips when nozzle passes heavy pooling spots
      if (L.pendingDrips.length && this.config.dripAmount > 0.05) {
        for (const d of L.pendingDrips) {
          if (d.triggered) continue;
          for (let i = 0; i < prepared.length; i++) {
            const pr = prepared[i];
            if (Math.hypot(d.x - pr.x, d.y - pr.y) < (pr.bSize * 0.55)) {
              d.triggered = true;
              this._spawnDrip(d.x, d.y, d.maxLen, meta.color);
              break;
            }
          }
        }
      }
    }

    _spawnDrip(x, y, maxLen, color) {
      const width = 1.7 + this.rng() * 1.4;
      this.activeDrips.push({
        x,
        y,
        curX: x,
        curY: y,
        maxLen: Math.max(16, maxLen),
        traveled: 0,
        width,
        color,
        wait: 0.15 + this.rng() * 0.35,
        age: 0,
        tau: 0.85 + this.rng() * 0.95,
        swayPhase: this.rng() * Math.PI * 2,
      });
    }

    _commitLayerToWall(forceFull) {
      const L = this.activeLayer;
      if (!L) return;
      if (forceFull) {
        this.wallCtx.drawImage(L.maskCanvas, L.misregX, L.misregY);
      } else {
        // Commit accumulated layer paint onto persistent wall buffer
        // Add a light 0.20 fill pass so sparse mist or freehand corners reach full shape
        this.wallCtx.drawImage(this.layerPaintCanvas, L.misregX, L.misregY);
        if (L.meta.type === "mist" || L.meta.type === "freehand") {
          this.wallCtx.save();
          this.wallCtx.globalAlpha = 0.20;
          this.wallCtx.drawImage(L.maskCanvas, L.misregX, L.misregY);
          this.wallCtx.restore();
        }
      }
      this.layerPaintCtx.clearRect(0, 0, this.W, this.H);
      this.sprayAccumCtx.clearRect(0, 0, this.W, this.H);
    }

    _enterHold() {
      this.state = "hold";
      this.stop(); // Halt rAF during static hold
      this.ctx.globalCompositeOperation = "source-over";
      this.ctx.globalAlpha = 1.0;
      this.ctx.drawImage(this.wallCanvas, 0, 0);
      this._drawCaption(1.0);
      this._emitStatus("STATIC HOLD · 0% CPU");
      if (this.config.onComplete) {
        this.holdTimeout = setTimeout(() => {
          this.config.onComplete();
        }, this.config.holdSeconds * 1000);
      }
    }

    _emitStatus(label) {
      this._lastStatusLabel = label;
      if (this.config.onStatus) {
        this.config.onStatus({
          state: this.state,
          label,
          layerIndex: Math.max(0, this.layerIndex),
          layerCount: this.piece ? this.piece.layers.length : 0,
          fps: Math.round(this.fpsEma),
          drawMs: this.drawMsEma.toFixed(1),
          elapsed: this.elapsedPiece.toFixed(1),
        });
      }
    }

    _scheduleFrame() {
      this.rafId = requestAnimationFrame((ts) => this._loop(ts));
    }

    _loop(ts) {
      this.rafId = 0;
      if (this.paused || this.state === "hold" || this.state === "idle") return;

      const minInterval = 1000 / clamp(this.config.targetFps || 24, 10, 60);
      const sinceLast = ts - this.lastFrameTs;
      if (sinceLast < minInterval - 1.5) {
        this._scheduleFrame();
        return;
      }

      const dt = Math.min(0.065, Math.max(0.004, (ts - this.lastTickTs) / 1000));
      this.lastTickTs = ts;
      this.lastFrameTs = ts;
      const instFps = 1000 / Math.max(1, sinceLast);
      this.fpsEma = this.fpsEma ? lerp(this.fpsEma, instFps, 0.15) : instFps;
      if (this.state !== "transition") this.elapsedPiece += dt;

      const t0 = performance.now();
      this._update(dt);
      if (this.state !== "idle" && this.state !== "hold") {
        this._render();
      }
      const drawMs = performance.now() - t0;
      this.drawMsEma = this.drawMsEma ? lerp(this.drawMsEma, drawMs, 0.15) : drawMs;
      // Yield slightly if a frame ran long on software rasterizers
      if (drawMs > 34) {
        this.lastFrameTs = performance.now() + 14;
      }
      if (this._lastStatusLabel && (!this._lastHudTs || ts - this._lastHudTs > 220)) {
        this._lastHudTs = ts;
        this._emitStatus(this._lastStatusLabel);
      }

      if (this.state !== "hold" && this.state !== "idle") {
        this._scheduleFrame();
      }
    }

    _update(dt) {
      const userSpeed = clamp(this.config.spraySpeed, 0.3, 3.0);
      const chromeSpeed = userSpeed * (this.paceChrome || 1.0);
      const spraySpeed = userSpeed * (this.paceSpray || 1.0);

      if (this.state === "transition") {
        this.transitionT += dt / this.transitionDuration;
        if (this.transitionT >= 1.0) {
          this.transitionT = 1.0;
          this._render();
          // Clear wallCanvas so finished art cannot flash back after fade
          if (this.wallCtx) {
            this.wallCtx.fillStyle = "#000000";
            this.wallCtx.fillRect(0, 0, this.W, this.H);
          }
          this.ctx.fillStyle = "#000000";
          this.ctx.fillRect(0, 0, this.W, this.H);
          this.state = "idle";
          this.stop();
          const cb = this.transitionDoneCb;
          this.transitionDoneCb = null;
          if (cb) cb();
        }
        return;
      }

      // Airborne mist puffs
      for (let i = this.airbornePuffs.length - 1; i >= 0; i--) {
        const p = this.airbornePuffs[i];
        p.age += dt;
        if (p.age >= p.maxAge) {
          this.airbornePuffs.splice(i, 1);
          continue;
        }
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        p.vx *= 0.91;
        p.vy *= 0.91;
        p.r += 24 * dt;
      }

      // Wet-to-dry lacquer sheen
      for (let i = this.wetSpots.length - 1; i >= 0; i--) {
        const w = this.wetSpots[i];
        w.age += dt;
        if (w.age >= w.maxAge) this.wetSpots.splice(i, 1);
      }

      // Gravity drips draw directly onto wallCanvas so they persist across stencil peels
      for (let i = this.activeDrips.length - 1; i >= 0; i--) {
        const d = this.activeDrips[i];
        d.age += dt;
        const activeAge = d.age - d.wait;
        if (activeAge <= 0) continue;

        const targetLen = d.maxLen * (1 - Math.exp(-activeAge / d.tau));
        if (targetLen - d.traveled > 0.15) {
          const prevX = d.curX;
          const prevY = d.curY;
          d.traveled = targetLen;
          d.curY = d.y + d.traveled;
          d.curX = d.x + Math.sin(d.traveled * 0.085 + d.swayPhase) * 1.15;

          const progress = clamp(d.traveled / d.maxLen, 0, 1);
          const trailW = d.width * lerp(1.0, 0.56, progress);
          const targetCtx = this.wallCtx;
          targetCtx.save();
          targetCtx.strokeStyle = d.color;
          targetCtx.lineWidth = trailW;
          targetCtx.lineCap = "round";
          targetCtx.beginPath();
          targetCtx.moveTo(prevX, prevY);
          targetCtx.lineTo(d.curX, d.curY);
          targetCtx.stroke();

          targetCtx.fillStyle = d.color;
          targetCtx.beginPath();
          targetCtx.arc(d.curX, d.curY, trailW * 0.62, 0, Math.PI * 2);
          targetCtx.fill();

          if (this.config.wetSheen && progress < 0.85) {
            targetCtx.fillStyle = "rgba(255,255,255,0.22)";
            targetCtx.beginPath();
            targetCtx.arc(
              d.curX - trailW * 0.18,
              d.curY - trailW * 0.18,
              Math.max(0.5, trailW * 0.22),
              0,
              Math.PI * 2
            );
            targetCtx.fill();
          }
          targetCtx.restore();
        }
        if (d.traveled >= d.maxLen * 0.96 || activeAge > d.tau * 3.8) {
          this.activeDrips.splice(i, 1);
        }
      }

      const L = this.activeLayer;

      if (this.state === "aligning" && L) {
        L.phaseTimer += dt * chromeSpeed;
        if (L.phaseTimer >= L.alignDuration) {
          L.phaseTimer = 0;
          this.state = "spraying";
          this._emitStatus(`PASS 1 · MIST COAT · ${L.meta.name}`);
        }
        return;
      }

      if (this.state === "spraying" && L) {
        // Progressive vertical reveal for drip_block layers
        if (L.meta.type === "drip_block" && L.strokeIdx >= L.strokes.length) {
          L.dripBlockTimer += dt * spraySpeed;
          const dur = 1.25;
          const p = clamp(L.dripBlockTimer / dur, 0, 1);
          const cols = L.dripFrontNoise.length;
          const colW = (L.meta.w + 16) / cols;

          this.layerPaintCtx.save();
          this.layerPaintCtx.beginPath();
          for (let c = 0; c < cols; c++) {
            const localP = clamp(p * L.dripFrontNoise[c], 0, 1);
            const yReach = L.meta.y + L.meta.h * (0.32 + 0.70 * easeOutQuad(localP));
            this.layerPaintCtx.rect(L.meta.x - 8 + c * colW, L.meta.y, colW + 1, yReach - L.meta.y);
          }
          this.layerPaintCtx.clip();
          this.layerPaintCtx.drawImage(L.maskCanvas, 0, 0);
          this.layerPaintCtx.restore();

          if (p >= 1) {
            this._commitLayerToWall(false);
            L.phaseTimer = 0;
            this.state = "pause";
            this._emitStatus(`LAYER COMPLETE · ${L.meta.name}`);
          }
          return;
        }

        if (L.strokeIdx >= L.strokes.length) {
          this._commitLayerToWall(false);
          L.phaseTimer = 0;
          if (L.usesStencil) {
            this.state = "peeling";
            this._emitStatus(`PEELING STENCIL · ${L.meta.name}`);
          } else {
            this.state = "pause";
            this._emitStatus(`LAYER DONE · ${L.meta.name}`);
          }
          return;
        }

        const baseVel = getLayerBaseVel(L.meta);
        const layerSpeed = L.meta.speed || 1.0;
        const sMult = clamp(this.config.spraySize || 1.0, 0.4, 2.0);
        const dabSpacing = Math.max(4, (L.meta.cap === "skinny" ? 8 : (L.meta.cap === "fat" ? 20 : 14)) * sMult);

        let remDt = dt;
        let guard = 0;
        while (remDt > 1e-4 && L.strokeIdx < L.strokes.length && guard < 12) {
          guard += 1;
          if (L.strokeGapTimer > 0) {
            const gapAdvance = remDt * spraySpeed;
            if (gapAdvance < L.strokeGapTimer) {
              L.strokeGapTimer -= gapAdvance;
              remDt = 0;
              break;
            }
            remDt -= L.strokeGapTimer / spraySpeed;
            L.strokeGapTimer = 0;
            if (remDt <= 1e-4) break;
          }

          const st = L.strokes[L.strokeIdx];
          const totalLen = L.strokeLengths[L.strokeIdx];
          const strokeVelBase = baseVel * (st.speedMult || 1.0) * layerSpeed * spraySpeed;
          const uMid = clamp((L.strokeDist + strokeVelBase * remDt * 0.5) / totalLen, 0, 1);
          const wristProfile = 0.62 + 0.68 * Math.sin(uMid * Math.PI);
          const effVel = Math.max(1, strokeVelBase * wristProfile);
          const distLeft = Math.max(0, totalLen - L.strokeDist);
          const stepDist = Math.min(effVel * remDt, distLeft);

          const nDabs = Math.max(1, Math.min(14, Math.ceil(stepDist / dabSpacing)));
          const subStep = stepDist / nDabs;

          const dabs = [];
          for (let k = 0; k < nDabs; k++) {
            L.strokeDist += subStep;
            const pos = this._samplePolyline(st.pts, Math.min(L.strokeDist, totalLen));
            const edgeFade = Math.sin(clamp(L.strokeDist / totalLen, 0, 1) * Math.PI);
            const op = (st.opacity || 0.7) * lerp(0.68, 1.05, edgeFade);
            dabs.push({ x: pos.x, y: pos.y, dx: pos.dx, dy: pos.dy, opacity: op, scale: st.scale || 1.0 });
            if (L.strokeDist >= totalLen) break;
          }
          this._stampAerosolBatch(dabs);

          if (L.strokeDist >= totalLen - 1e-3) {
            const usedDt = distLeft / effVel;
            remDt = Math.max(0, remDt - usedDt);
            const prevPass = st.passIndex;
            L.strokeIdx += 1;
            L.strokeDist = 0;
            if (L.strokeIdx < L.strokes.length) {
              const nextStroke = L.strokes[L.strokeIdx];
              L.strokeGapTimer = getStrokeGap(L.meta, st, nextStroke);
              if (nextStroke.passIndex !== prevPass) {
                this._emitStatus(`PASS 2 · COVERAGE · ${L.meta.name}`);
              }
            } else if (L.meta.type === "drip_block") {
              this._emitStatus(`PAINT RUNNING · ${L.meta.name}`);
            }
          } else {
            remDt = 0;
          }
        }
        return;
      }

      if (this.state === "peeling" && L) {
        L.phaseTimer += dt * chromeSpeed;
        if (L.phaseTimer >= L.peelDuration) {
          L.phaseTimer = 0;
          this.stencilOversprayCtx.clearRect(0, 0, this.W, this.H);
          this.state = "pause";
          this._emitStatus(`REVEALED · ${L.meta.name}`);
        }
        return;
      }

      if (this.state === "pause" && L) {
        L.phaseTimer += dt * chromeSpeed;
        if (L.phaseTimer >= L.pauseAfterPeel) {
          this._advanceLayer();
        }
        return;
      }

      if (this.state === "settling") {
        this.settleTimer += dt;
        if ((this.activeDrips.length === 0 && this.wetSpots.length === 0) || this.settleTimer > 2.6) {
          this._enterHold();
        }
      }
    }

    _drawStencilChrome(ctx, rect, alpha, alignShiftX, alignShiftY, tapeProgress) {
      const tp = tapeProgress === undefined ? 1.0 : clamp(tapeProgress, 0, 1);
      const isCard = this.config.stencilMode === "cardboard";
      ctx.save();
      ctx.translate(alignShiftX, alignShiftY);

      // Subtle crisp outer stencil card rim
      ctx.strokeStyle = isCard
        ? `rgba(186, 168, 142, ${(0.28 * alpha).toFixed(3)})`
        : `rgba(210, 224, 242, ${(0.18 * alpha).toFixed(3)})`;
      ctx.lineWidth = 1.1;
      ctx.strokeRect(rect.x + 0.5, rect.y + 0.5, rect.w - 1, rect.h - 1);

      // Corner tape tabs pressed down sequentially during placement
      if (tp > 0.01) {
        const tapeBase = isCard ? 0.44 : (this.config.stencilMode === "cutout" ? 0.36 : 0.24);
        const corners = [
          [rect.x + 2, rect.y + 2, -0.78, 0.0],
          [rect.x + rect.w - 2, rect.y + 2, 0.78, 0.22],
          [rect.x + 2, rect.y + rect.h - 2, 0.78, 0.44],
          [rect.x + rect.w - 2, rect.y + rect.h - 2, -0.78, 0.66],
        ];
        for (const [tx, ty, ang, delay] of corners) {
          const localP = clamp((tp - delay) / 0.34, 0, 1);
          if (localP <= 0) continue;
          const ease = easeOutQuad(localP);
          ctx.save();
          ctx.translate(tx, ty);
          ctx.rotate(ang);
          ctx.fillStyle = `rgba(156, 166, 180, ${(tapeBase * alpha * ease).toFixed(3)})`;
          const len = 26 * ease;
          ctx.fillRect(-13, -3.5, len, 7);
          ctx.restore();
        }
      }

      // Crisp corner registration crosshairs (+)
      ctx.strokeStyle = isCard
        ? `rgba(235, 220, 196, ${(0.44 * alpha).toFixed(3)})`
        : `rgba(226, 236, 248, ${(0.42 * alpha).toFixed(3)})`;
      ctx.lineWidth = 1.1;
      const regs = [
        [rect.x + 14, rect.y + 14],
        [rect.x + rect.w - 14, rect.y + rect.h - 14],
      ];
      for (const [rx, ry] of regs) {
        ctx.beginPath();
        ctx.moveTo(rx - 5, ry);
        ctx.lineTo(rx + 5, ry);
        ctx.moveTo(rx, ry - 5);
        ctx.lineTo(rx, ry + 5);
        ctx.stroke();
      }
      ctx.restore();
    }

    _drawCaption(alpha) {
      if (!this.config.showCaption || !this.piece) return;
      const ctx = this.ctx;
      const yearPart = this.piece.year ? ` (${this.piece.year})` : "";
      const artistPart = this.piece.artist ? `${this.piece.artist} · ` : "";
      ctx.save();
      ctx.font = "500 11px ui-monospace, SFMono-Regular, Menlo, monospace";
      ctx.fillStyle = `rgba(148, 163, 184, ${(0.38 * alpha).toFixed(3)})`;
      ctx.textAlign = "right";
      ctx.fillText(
        `${artistPart}${String(this.piece.title || "").toUpperCase()}${yearPart}`,
        this.W - 14,
        this.H - 12
      );
      ctx.restore();
    }

    /**
     * Build the cached stencil card canvas for layer L (sized rw x rh) once per layer:
     *  - Frosted mylar or dark cardboard surface (or a light veil in ghost mode)
     *  - Cutout openings punched out so prior layers and black glass show through
     *  - 1.5px edge bevel rim, opposing contour rim, and interior shadow along the cutout lip
     *    so the cutout silhouette is legible when placed before spraying.
     */
    _ensureStencilCardCanvas(L) {
      if (L.stencilCardCanvas) return L.stencilCardCanvas;
      const r = L.stencilRect;
      const rw = Math.max(4, Math.round(r.w));
      const rh = Math.max(4, Math.round(r.h));
      const mode = this.config.stencilMode;
      const vis = clamp(this.config.stencilVisibility, 0.1, 1.0);

      const card = makeCanvas(rw, rh);
      const ctx = card.getContext("2d");

      // 1. Card or frosted mylar body
      if (mode === "cardboard") {
        ctx.save();
        ctx.globalAlpha = clamp(0.76 * vis, 0.12, 0.92);
        ctx.fillStyle = ctx.createPattern(this.cardboardTile, "repeat");
        ctx.fillRect(0, 0, rw, rh);
        ctx.restore();
      } else if (mode === "cutout") {
        ctx.save();
        ctx.globalAlpha = clamp(0.56 * vis, 0.10, 0.85);
        ctx.fillStyle = ctx.createPattern(this.mylarTile, "repeat");
        ctx.fillRect(0, 0, rw, rh);
        // Subtle radial vignette so edges fade into the dark background
        const vg = ctx.createRadialGradient(
          rw * 0.5, rh * 0.5, Math.min(rw, rh) * 0.2,
          rw * 0.5, rh * 0.5, Math.hypot(rw, rh) * 0.58
        );
        vg.addColorStop(0, "rgba(180, 200, 224, 0.08)");
        vg.addColorStop(1, "rgba(0, 0, 0, 0.34)");
        ctx.fillStyle = vg;
        ctx.fillRect(0, 0, rw, rh);
        ctx.restore();
      } else if (mode === "ghost") {
        // Subtle dark veil so the cut-edge bevel reads on black glass
        ctx.fillStyle = `rgba(46, 56, 72, ${(0.15 * vis).toFixed(3)})`;
        ctx.fillRect(0, 0, rw, rh);
      }

      // 2. Punch out stencil openings
      ctx.save();
      ctx.globalCompositeOperation = "destination-out";
      ctx.drawImage(L.hardCutoutCanvas, r.x, r.y, rw, rh, 0, 0, rw, rh);
      ctx.restore();

      // 3. 1.5px edge bevel highlight along cutout rim
      const edgeC = makeCanvas(rw, rh);
      const ectx = edgeC.getContext("2d");

      // Bright cut-wall rim (shifted +1.5, +1.5 -> sits on cardboard lip facing upper-left light)
      ectx.drawImage(L.hardCutoutCanvas, r.x, r.y, rw, rh, 1.5, 1.5, rw, rh);
      ectx.globalCompositeOperation = "source-in";
      ectx.fillStyle = mode === "cardboard"
        ? `rgba(232, 214, 186, ${(0.56 * vis).toFixed(3)})`
        : `rgba(218, 232, 250, ${((mode === "ghost" ? 0.38 : 0.50) * vis).toFixed(3)})`;
      ectx.fillRect(0, 0, rw, rh);
      ectx.globalCompositeOperation = "destination-out";
      ectx.drawImage(L.hardCutoutCanvas, r.x, r.y, rw, rh, 0, 0, rw, rh);
      ctx.drawImage(edgeC, 0, 0);

      // Subtle opposing rim (shifted -1.2, -1.2 -> keeps top-left contour crisp & continuous)
      ectx.globalCompositeOperation = "source-over";
      ectx.clearRect(0, 0, rw, rh);
      ectx.drawImage(L.hardCutoutCanvas, r.x, r.y, rw, rh, -1.2, -1.2, rw, rh);
      ectx.globalCompositeOperation = "source-in";
      ectx.fillStyle = mode === "cardboard"
        ? `rgba(170, 152, 128, ${(0.30 * vis).toFixed(3)})`
        : `rgba(155, 178, 206, ${((mode === "ghost" ? 0.22 : 0.26) * vis).toFixed(3)})`;
      ectx.fillRect(0, 0, rw, rh);
      ectx.globalCompositeOperation = "destination-out";
      ectx.drawImage(L.hardCutoutCanvas, r.x, r.y, rw, rh, 0, 0, rw, rh);
      ctx.drawImage(edgeC, 0, 0);

      // 4. Soft interior cast shadow along top-left cutout rim
      if (mode !== "ghost") {
        ectx.globalCompositeOperation = "source-over";
        ectx.clearRect(0, 0, rw, rh);
        ectx.drawImage(L.hardCutoutCanvas, r.x, r.y, rw, rh, 0, 0, rw, rh);
        ectx.globalCompositeOperation = "source-in";
        ectx.fillStyle = `rgba(0, 0, 0, ${(0.48 * vis).toFixed(3)})`;
        ectx.fillRect(0, 0, rw, rh);
        // Keep only the narrow 2.5px band inside the upper-left rim of the cutout hole
        ectx.globalCompositeOperation = "destination-out";
        ectx.drawImage(L.hardCutoutCanvas, r.x, r.y, rw, rh, 2.5, 2.5, rw, rh);
        ctx.drawImage(edgeC, 0, 0);
      }

      L.stencilCardCanvas = card;
      return card;
    }

    _preparePeelBuffers(L) {
      const r = L.stencilRect;
      const rw = Math.max(4, Math.round(r.w));
      const rh = Math.max(4, Math.round(r.h));
      const mode = this.config.stencilMode;
      const vis = clamp(this.config.stencilVisibility, 0.1, 1.0);
      const card = this._ensureStencilCardCanvas(L);

      // 1. Flat front-side stencil sheet (exact replica of what was taped to the wall)
      const front = makeCanvas(rw, rh);
      const fctx = front.getContext("2d");
      fctx.drawImage(card, 0, 0);
      if (this.config.oversprayOpacity > 0.01) {
        fctx.save();
        fctx.globalAlpha = clamp(this.config.oversprayOpacity, 0, 1);
        fctx.drawImage(this.stencilOversprayCanvas, r.x, r.y, rw, rh, 0, 0, rw, rh);
        fctx.restore();
      }
      this._drawStencilChrome(fctx, { x: 0, y: 0, w: rw, h: rh }, 1.0, 0, 0, 1.0);

      // 2. Curled back-face of stencil sheet with cutouts punched through
      const back = makeCanvas(rw, rh);
      const bctx = back.getContext("2d");
      if (mode === "cardboard") {
        bctx.save();
        bctx.globalAlpha = clamp(0.88 * vis, 0.25, 0.94);
        bctx.fillStyle = bctx.createPattern(this.cardboardTile, "repeat");
        bctx.fillRect(0, 0, rw, rh);
        // Slightly darker matte underside of stiff card
        bctx.fillStyle = "rgba(18, 15, 12, 0.28)";
        bctx.fillRect(0, 0, rw, rh);
        bctx.restore();
      } else {
        bctx.save();
        bctx.globalAlpha = clamp((mode === "cutout" ? 0.78 : 0.66) * Math.max(0.65, vis), 0.25, 0.88);
        bctx.fillStyle = bctx.createPattern(this.mylarTile, "repeat");
        bctx.fillRect(0, 0, rw, rh);
        bctx.fillStyle = "rgba(16, 20, 28, 0.28)";
        bctx.fillRect(0, 0, rw, rh);
        bctx.restore();
      }

      // Faint reverse translucent overspray bleed showing through the underside
      if (this.config.oversprayOpacity > 0.01) {
        bctx.save();
        bctx.globalAlpha = clamp(this.config.oversprayOpacity * (mode === "cardboard" ? 0.22 : 0.58), 0, 0.72);
        bctx.drawImage(this.stencilOversprayCanvas, r.x, r.y, rw, rh, 0, 0, rw, rh);
        bctx.restore();
      }

      // Punch stencil openings through the underside flap
      bctx.save();
      bctx.globalCompositeOperation = "destination-out";
      bctx.drawImage(L.hardCutoutCanvas, r.x, r.y, rw, rh, 0, 0, rw, rh);
      bctx.restore();

      // Subtle rim on underside border + holes
      bctx.strokeStyle = mode === "cardboard" ? "rgba(218, 200, 174, 0.40)" : "rgba(202, 218, 238, 0.32)";
      bctx.lineWidth = 1.25;
      bctx.strokeRect(0.6, 0.6, rw - 1.2, rh - 1.2);
      this._drawStencilChrome(bctx, { x: 0, y: 0, w: rw, h: rh }, 0.85, 0, 0, 1.0);

      // 3. Geometric peel axis
      const pullRight = L.peelCorner > 0;
      const baseAngle = pullRight
        ? (Math.PI * 0.74 + (this.rng() - 0.5) * 0.16)
        : (Math.PI * 0.26 + (this.rng() - 0.5) * 0.16);
      const nx = Math.cos(baseAngle);
      const ny = Math.sin(baseAngle);
      const tx = ny;
      const ty = -nx;
      const theta = Math.atan2(ty, tx);

      const corners = [
        [r.x, r.y],
        [r.x + rw, r.y],
        [r.x + rw, r.y + rh],
        [r.x, r.y + rh],
      ];
      let dMin = Infinity, dMax = -Infinity;
      for (const [cx, cy] of corners) {
        const d = cx * nx + cy * ny;
        if (d < dMin) dMin = d;
        if (d > dMax) dMax = d;
      }

      L.peelSheetCanvas = front;
      L.peelBackCanvas = back;
      L.peelGeom = { r, rw, rh, nx, ny, tx, ty, theta, dMin, dMax, pullRight };
    }

    _renderStencilPeel(ctx, L) {
      if (!L.peelGeom) this._preparePeelBuffers(L);
      const g = L.peelGeom;
      const { r, rw, rh, nx, ny, theta, dMin, dMax } = g;
      const p = clamp(L.phaseTimer / L.peelDuration, 0, 1);

      // Continuous realistic peel kinematics:
      //  - Starts gently as corner breaks loose from gaffer tape, accelerates smoothly as less
      //    stencil remains stuck, pulling clear off the opposite corner.
      const peelEase = p < 0.25
        ? (2.0 * p * p) / 0.25 * 0.16
        : 0.16 + 0.84 * Math.pow((p - 0.25) / 0.75, 1.18);

      // Once crease passes 72% across, sheet begins lifting free off the glass as it clears the final corner
      const freeU = p > 0.72 ? clamp((p - 0.72) / 0.28, 0, 1) : 0;
      const freeEase = easeInQuad(freeU);
      const driftX = freeEase * nx * 105;
      const driftY = freeEase * (ny * 75 - 32);
      const sheetFade = p > 0.74 ? clamp(1 - easeInQuad((p - 0.74) / 0.26), 0, 1) : 1.0;

      // Moving crease sweeps from pulled corner past opposite corner
      const creaseD = lerp(dMin + 4, dMax + 18, peelEase);
      const p0x = nx * creaseD + driftX;
      const p0y = ny * creaseD + driftY;
      const big = Math.hypot(this.W, this.H) * 2.2;

      // 1. Attached half of stencil (Y_local >= 0)
      if (sheetFade > 0.01 && creaseD < dMax + 2) {
        ctx.save();
        ctx.globalAlpha = sheetFade;
        ctx.translate(p0x, p0y);
        ctx.rotate(theta);
        ctx.beginPath();
        ctx.rect(-big, 0, big * 2, big);
        ctx.clip();
        ctx.rotate(-theta);
        ctx.translate(-p0x, -p0y);
        ctx.drawImage(L.peelSheetCanvas, r.x + driftX, r.y + driftY);
        ctx.restore();
      }

      // 2. Cast shadow under lifting fold
      if (sheetFade > 0.01 && p > 0.01 && creaseD < dMax + 10) {
        const curlRadius = lerp(16, 48, Math.sin(clamp(peelEase, 0, 1) * Math.PI * 0.9));
        ctx.save();
        ctx.globalAlpha = sheetFade * clamp(p * 6, 0, 1) * clamp((dMax + 10 - creaseD) / 45, 0, 1);
        ctx.beginPath();
        ctx.rect(r.x + driftX - 8, r.y + driftY - 8, rw + 16, rh + 16);
        ctx.clip();

        ctx.translate(p0x, p0y);
        ctx.rotate(theta);
        const sGrad = ctx.createLinearGradient(0, -curlRadius * 0.65, 0, curlRadius * 1.15);
        sGrad.addColorStop(0.0, "rgba(0,0,0,0)");
        sGrad.addColorStop(0.36, "rgba(0,0,0,0.42)");
        sGrad.addColorStop(0.55, "rgba(0,0,0,0.58)");
        sGrad.addColorStop(1.0, "rgba(0,0,0,0)");
        ctx.fillStyle = sGrad;
        ctx.fillRect(-big, -curlRadius * 0.65, big * 2, curlRadius * 1.8);
        ctx.restore();
      }

      // 3. Curled back-flap reflected across the crease with cylindrical shading
      if (sheetFade > 0.01 && p > 0.005) {
        const curlSquash = lerp(0.92, 0.78, Math.sin(clamp(peelEase, 0, 1) * Math.PI));
        const curlHighlightW = lerp(22, 56, Math.sin(clamp(peelEase, 0, 1) * Math.PI * 0.88));

        ctx.save();
        ctx.globalAlpha = sheetFade;
        ctx.translate(p0x, p0y);
        ctx.rotate(theta);

        ctx.beginPath();
        ctx.rect(-big, 0, big * 2, big);
        ctx.clip();

        ctx.save();
        ctx.scale(1, -curlSquash);
        ctx.rotate(-theta);
        ctx.translate(-p0x, -p0y);

        ctx.beginPath();
        ctx.rect(r.x + driftX, r.y + driftY, rw, rh);
        ctx.clip();

        ctx.drawImage(L.peelBackCanvas, r.x + driftX, r.y + driftY);

        // Cylindrical bend shading & specular ridge catch-light strictly inside the flap
        ctx.translate(p0x, p0y);
        ctx.rotate(theta);
        const bendGrad = ctx.createLinearGradient(0, 0, 0, -curlHighlightW * 1.45);
        bendGrad.addColorStop(0.0,  "rgba(0, 0, 0, 0.50)");
        bendGrad.addColorStop(0.16, "rgba(218, 232, 248, 0.32)");
        bendGrad.addColorStop(0.38, "rgba(180, 198, 220, 0.12)");
        bendGrad.addColorStop(0.75, "rgba(0, 0, 0, 0.22)");
        bendGrad.addColorStop(1.0,  "rgba(0, 0, 0, 0.04)");
        ctx.fillStyle = bendGrad;
        ctx.fillRect(-big, -curlHighlightW * 1.5, big * 2, curlHighlightW * 1.5);

        ctx.fillStyle = "rgba(238, 246, 255, 0.24)";
        ctx.fillRect(-big, -5.5, big * 2, 2.2);

        ctx.restore();
        ctx.restore();
      }
    }

    _render() {
      if (this.state === "idle") return;
      const ctx = this.ctx;

      if (this.state === "transition") {
        const p = clamp(this.transitionT, 0, 1);
        ctx.globalCompositeOperation = "source-over";
        ctx.globalAlpha = 1.0;
        ctx.fillStyle = "#000000";
        ctx.fillRect(0, 0, this.W, this.H);

        if (this.config.transitionStyle === "roller") {
          // Buff-roller exit: 3 overlapping vertical black roller passes
          ctx.drawImage(this.wallCanvas, 0, 0);
          const cols = 3;
          const colW = this.W / cols;
          for (let c = 0; c < cols; c++) {
            const localP = clamp((p * cols) - c, 0, 1);
            if (localP <= 0) continue;
            const e = easeInOutCubic(localP);
            const goingDown = c % 2 === 0;
            const x0 = Math.floor(c * colW) - 4;
            const w = Math.ceil(colW) + 8;
            const h = Math.ceil(this.H * e);
            const y0 = goingDown ? 0 : (this.H - h);
            ctx.fillStyle = "#000000";
            ctx.fillRect(x0, y0, w, h);

            // Subtle matte roller bar edge while actively moving
            if (localP < 0.98) {
              const barY = goingDown ? h : y0;
              const grad = ctx.createLinearGradient(0, barY - 12, 0, barY + 12);
              grad.addColorStop(0, "rgba(38,42,50,0)");
              grad.addColorStop(0.5, "rgba(58,64,76,0.55)");
              grad.addColorStop(1, "rgba(38,42,50,0)");
              ctx.fillStyle = grad;
              ctx.fillRect(x0, barY - 12, w, 24);
            }
          }
        } else {
          // Smooth fade to pure #000000 mirror black
          ctx.globalAlpha = 1.0 - easeInOutCubic(p);
          ctx.drawImage(this.wallCanvas, 0, 0);
          this._drawCaption(1.0 - easeInOutCubic(p));
          ctx.globalAlpha = 1.0;
        }
        return;
      }

      const L = this.activeLayer;

      // 1. Base persistent wall canvas
      ctx.globalCompositeOperation = "source-over";
      ctx.globalAlpha = 1.0;
      ctx.drawImage(this.wallCanvas, 0, 0);

      // 2. Active layer paint accumulating cleanly through stencil cutouts
      if (L && this.state === "spraying") {
        ctx.drawImage(this.layerPaintCanvas, L.misregX, L.misregY);

        if (this.config.wetSheen && this.wetSpots.length) {
          ctx.save();
          ctx.globalCompositeOperation = "lighter";
          for (const w of this.wetSpots) {
            const life = 1 - w.age / w.maxAge;
            const a = 0.085 * life * life;
            const g = ctx.createRadialGradient(w.x, w.y, 0, w.x, w.y, w.r);
            g.addColorStop(0, `rgba(255,255,255,${a.toFixed(3)})`);
            g.addColorStop(1, "rgba(255,255,255,0)");
            ctx.fillStyle = g;
            ctx.beginPath();
            ctx.arc(w.x, w.y, w.r, 0, Math.PI * 2);
            ctx.fill();
          }
          ctx.restore();
        }
      }

      // 3. Stencil card, overspray, and diagonal peel
      if (L && L.usesStencil) {
        if (this.state === "aligning") {
          const p = clamp(L.phaseTimer / L.alignDuration, 0, 1);
          // Beat 1 (0 .. 0.55): Stencil sheet lowers onto wall (slight scale 1.035 -> 1.00 + approach)
          const dropU = clamp(p / 0.55, 0, 1);
          const dropEase = easeOutQuad(dropU);
          // Beat 2 (0.52 .. 0.78): small registration settle and corner tape press
          const nudgeU = clamp((p - 0.50) / 0.22, 0, 1);
          const nudge = Math.sin(nudgeU * Math.PI) * 2.2;
          const tapeP = clamp((p - 0.48) / 0.34, 0, 1);

          const r = L.stencilRect;
          const cx = r.x + r.w * 0.5;
          const cy = r.y + r.h * 0.5;
          const sc = lerp(1.038, 1.0, dropEase);
          const shiftX = (1 - dropEase) * (L.peelCorner * 16) + nudge;
          const shiftY = (1 - dropEase) * -18 - nudge * 0.6;
          const card = this._ensureStencilCardCanvas(L);

          ctx.save();
          ctx.globalAlpha = dropEase;
          ctx.translate(cx + shiftX, cy + shiftY);
          ctx.scale(sc, sc);
          ctx.translate(-cx, -cy);
          ctx.drawImage(card, r.x, r.y);
          this._drawStencilChrome(ctx, r, 1.0, 0, 0, tapeP);
          ctx.restore();
        } else if (this.state === "spraying") {
          const card = this._ensureStencilCardCanvas(L);
          ctx.drawImage(card, L.stencilRect.x, L.stencilRect.y);
          if (this.config.oversprayOpacity > 0.01) {
            ctx.save();
            ctx.globalAlpha = clamp(this.config.oversprayOpacity, 0, 1);
            ctx.drawImage(this.stencilOversprayCanvas, 0, 0);
            ctx.restore();
          }
          this._drawStencilChrome(ctx, L.stencilRect, 1.0, 0, 0, 1.0);
        } else if (this.state === "peeling") {
          this._renderStencilPeel(ctx, L);
        }
      }

      // 4. Live airborne aerosol mist plume at the active spray tip
      if (this.airbornePuffs.length) {
        ctx.save();
        ctx.globalCompositeOperation = "screen";
        for (const p of this.airbornePuffs) {
          const life = 1 - p.age / p.maxAge;
          const a = p.alpha * life * life;
          const g = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, p.r);
          g.addColorStop(0, `rgba(${p.color},${a.toFixed(3)})`);
          g.addColorStop(0.55, `rgba(${p.color},${(a * 0.35).toFixed(3)})`);
          g.addColorStop(1, `rgba(${p.color},0)`);
          ctx.fillStyle = g;
          ctx.beginPath();
          ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();
      }
    }
  }

  global.StreetArtEngine = StreetArtEngine;
})(window);
