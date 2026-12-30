#!/usr/bin/env python3
"""
CLI artwork importer for MMM-StreetArt (Pillow + NumPy only).

Converts either:
  1. A single source image (--image art.jpg) via border background removal and
     chroma-aware CIELAB K-means (or explicit --palette colors), or
  2. A folder of pre-separated transparent layer images (--layers ./my_layers/)

into an MMM-StreetArt artwork folder (manifest.json + 720px RGBA WebPs).

Examples:
  python3 tools/import_artwork.py --image poster.jpg --id my_poster \
      --title "My Poster" --artist "STUDIO" --year 2026 \
      --layers-count 4 --keep-bg --preview preview.png

  python3 tools/import_artwork.py --image art.png --id my_piece \
      --title "My Piece" --artist "STUDIO" --year 2026 \
      --palette "#E2E8F0,#222E40,#E11D48" --layer-types "stencil,stencil,spot"

  python3 tools/import_artwork.py --layers ./my_png_layers/ --id my_piece \
      --title "My Piece" --artist "STUDIO"
"""
import argparse
import glob
import json
import math
import os
import re
from collections import deque
import numpy as np
from PIL import Image, ImageDraw, ImageFilter


def parse_hex(hx):
    c = hx.strip().lstrip("#")
    if len(c) == 3:
        c = "".join(ch * 2 for ch in c)
    return np.array([int(c[0:2], 16), int(c[2:4], 16), int(c[4:6], 16)], dtype=np.float32)


def rgb_to_hex(rgb):
    r, g, b = [int(np.clip(round(v), 0, 255)) for v in rgb]
    return f"#{r:02X}{g:02X}{b:02X}"


def rgb_to_lab(rgb_u8):
    """Fast vectorized sRGB [0..255] -> CIELAB (L* in 0..100, a*, b* ~ -128..127)."""
    srgb = rgb_u8.astype(np.float32) / 255.0
    lin = np.where(srgb <= 0.04045, srgb / 12.92, ((srgb + 0.055) / 1.055) ** 2.4)
    r, g, b = lin[..., 0], lin[..., 1], lin[..., 2]
    x = (r * 0.4124564 + g * 0.3575761 + b * 0.1804375) / 0.95047
    y = (r * 0.2126729 + g * 0.7151522 + b * 0.0721750) / 1.00000
    z = (r * 0.0193339 + g * 0.1191920 + b * 0.9503041) / 1.08883

    eps = 0.008856
    kappa = 903.3
    fx = np.where(x > eps, np.cbrt(np.maximum(x, 0.0)), (kappa * x + 16.0) / 116.0)
    fy = np.where(y > eps, np.cbrt(np.maximum(y, 0.0)), (kappa * y + 16.0) / 116.0)
    fz = np.where(z > eps, np.cbrt(np.maximum(z, 0.0)), (kappa * z + 16.0) / 116.0)

    L = 116.0 * fy - 16.0
    a = 500.0 * (fx - fy)
    b_ch = 200.0 * (fy - fz)
    return np.stack([L, a, b_ch], axis=-1)


def border_floodfill_bg(rgb, bg_tol=28.0, explicit_bg=None):
    """
    Detect exterior background via border color median and 4-connected BFS flood fill
    so interior light details are preserved while outer margins are removed.
    """
    h, w, _ = rgb.shape
    if explicit_bg is not None:
        bg_rgb = parse_hex(explicit_bg)
    else:
        border = np.concatenate([
            rgb[0, :, :], rgb[-1, :, :], rgb[:, 0, :], rgb[:, -1, :]
        ], axis=0)
        bg_rgb = np.median(border, axis=0).astype(np.float32)

    dist = np.linalg.norm(rgb.astype(np.float32) - bg_rgb[None, None, :], axis=2)
    cand = dist <= bg_tol

    visited = np.zeros((h, w), dtype=bool)
    q = deque()
    for x in range(w):
        if cand[0, x] and not visited[0, x]:
            visited[0, x] = True; q.append((0, x))
        if cand[h - 1, x] and not visited[h - 1, x]:
            visited[h - 1, x] = True; q.append((h - 1, x))
    for y in range(h):
        if cand[y, 0] and not visited[y, 0]:
            visited[y, 0] = True; q.append((y, 0))
        if cand[y, w - 1] and not visited[y, w - 1]:
            visited[y, w - 1] = True; q.append((y, w - 1))

    while q:
        y, x = q.popleft()
        if y > 0 and cand[y - 1, x] and not visited[y - 1, x]:
            visited[y - 1, x] = True; q.append((y - 1, x))
        if y + 1 < h and cand[y + 1, x] and not visited[y + 1, x]:
            visited[y + 1, x] = True; q.append((y + 1, x))
        if x > 0 and cand[y, x - 1] and not visited[y, x - 1]:
            visited[y, x - 1] = True; q.append((y, x - 1))
        if x + 1 < w and cand[y, x + 1] and not visited[y, x + 1]:
            visited[y, x + 1] = True; q.append((y, x + 1))

    return ~visited, bg_rgb


def morph_erode(mask, r=1):
    if r <= 0:
        return mask
    im = Image.fromarray((mask.astype(np.uint8) * 255))
    im = im.filter(ImageFilter.MinFilter(r * 2 + 1))
    return np.array(im) > 127


def morph_dilate(mask, r=1):
    if r <= 0:
        return mask
    im = Image.fromarray((mask.astype(np.uint8) * 255))
    im = im.filter(ImageFilter.MaxFilter(r * 2 + 1))
    return np.array(im) > 127


def chroma_aware_kmeans(rgb_u8, fg_mask, k=4, seed=42):
    """
    Chroma-weighted CIELAB K-means++ so small saturated accent colors are not
    absorbed by dominant neutral pixels.
    """
    lab = rgb_to_lab(rgb_u8)
    pts_lab = lab[fg_mask]
    n = len(pts_lab)
    if n == 0:
        return []

    rng = np.random.default_rng(seed)
    # Sample up to 24k pixels, oversampling high-chroma pixels so small accents get cluster centers
    chroma = np.hypot(pts_lab[:, 1], pts_lab[:, 2])
    weights = 1.0 + 4.5 * np.clip(chroma / 40.0, 0.0, 2.0)
    weights /= weights.sum()
    sample_n = min(n, 24000)
    idx = rng.choice(n, size=sample_n, replace=False, p=weights)
    samp = pts_lab[idx]
    # Weight a*, b* 1.35x in clustering metric so vivid spot colors stay cleanly separated
    feat = np.stack([samp[:, 0], samp[:, 1] * 1.35, samp[:, 2] * 1.35], axis=1)

    # K-means++ init
    centers = np.empty((k, 3), dtype=np.float32)
    centers[0] = feat[rng.integers(0, sample_n)]
    min_d2 = np.full(sample_n, np.inf, dtype=np.float32)
    for c in range(1, k):
        d2 = np.sum((feat - centers[c - 1]) ** 2, axis=1)
        min_d2 = np.minimum(min_d2, d2)
        probs = min_d2 / max(1e-6, float(min_d2.sum()))
        centers[c] = feat[rng.choice(sample_n, p=probs)]

    # 18 Lloyd iterations
    for _ in range(18):
        d2 = np.sum((feat[:, None, :] - centers[None, :, :]) ** 2, axis=2)
        assign = np.argmin(d2, axis=1)
        for c in range(k):
            sel = assign == c
            if np.any(sel):
                centers[c] = feat[sel].mean(axis=0)

    # Assign ALL foreground pixels
    all_feat = np.stack([pts_lab[:, 0], pts_lab[:, 1] * 1.35, pts_lab[:, 2] * 1.35], axis=1)
    labels_fg = np.argmin(np.sum((all_feat[:, None, :] - centers[None, :, :]) ** 2, axis=2), axis=1)

    h, w = fg_mask.shape
    label_map = np.full((h, w), -1, dtype=np.int32)
    label_map[fg_mask] = labels_fg

    clusters = []
    for c in range(k):
        m = label_map == c
        cnt = int(m.sum())
        if cnt < 30:
            continue
        med_rgb = np.median(rgb_u8[m], axis=0).astype(np.float32)
        med_lab = rgb_to_lab(med_rgb[None, None, :].astype(np.uint8))[0, 0]
        chroma_c = float(math.hypot(med_lab[1], med_lab[2]))
        clusters.append({
            "mask": m,
            "rgb": med_rgb,
            "luma": float(med_lab[0]),
            "chroma": chroma_c,
            "count": cnt,
        })
    return clusters


def palette_assign(rgb_u8, fg_mask, palette_hexes):
    """Assign every foreground pixel to its closest user-specified palette color in CIELAB."""
    pal_rgb = np.array([parse_hex(h) for h in palette_hexes], dtype=np.float32)
    pal_lab = rgb_to_lab(pal_rgb[None, :, :].astype(np.uint8))[0]
    pal_feat = np.stack([pal_lab[:, 0], pal_lab[:, 1] * 1.3, pal_lab[:, 2] * 1.3], axis=1)

    lab = rgb_to_lab(rgb_u8)
    pts_lab = lab[fg_mask]
    all_feat = np.stack([pts_lab[:, 0], pts_lab[:, 1] * 1.3, pts_lab[:, 2] * 1.3], axis=1)
    labels_fg = np.argmin(np.sum((all_feat[:, None, :] - pal_feat[None, :, :]) ** 2, axis=2), axis=1)

    h, w = fg_mask.shape
    label_map = np.full((h, w), -1, dtype=np.int32)
    label_map[fg_mask] = labels_fg

    clusters = []
    for c, hx in enumerate(palette_hexes):
        m = label_map == c
        cnt = int(m.sum())
        if cnt < 20:
            continue
        clusters.append({
            "mask": m,
            "rgb": pal_rgb[c],
            "luma": float(pal_lab[c, 0]),
            "chroma": float(math.hypot(pal_lab[c, 1], pal_lab[c, 2])),
            "count": cnt,
        })
    return clusters


def find_drip_spawns(rgba, max_drips=5):
    alpha = rgba[:, :, 3] > 120
    ph, pw = alpha.shape
    if not np.any(alpha) or max_drips <= 0:
        return []
    candidates = []
    step = max(6, pw // 60)
    for x in range(4, pw - 4, step):
        ys = np.where(alpha[:, x])[0]
        if len(ys) < 10:
            continue
        for y in range(12, ph - 12):
            if alpha[y, x] and not alpha[y + 1, x]:
                thick = 0
                for dy in range(1, min(40, y)):
                    if alpha[y - dy, x]:
                        thick += 1
                    else:
                        break
                if thick >= 10:
                    candidates.append((thick + (y / ph) * 20.0, int(x), int(y), int(thick)))
    candidates.sort(reverse=True)
    picked = []
    min_dx = max(24, pw // 14)
    for _, x, y, thick in candidates:
        if all(abs(x - px) >= min_dx or abs(y - py) >= 60 for px, py, _ in picked):
            picked.append((x, y, min(95, int(22 + thick * 1.35))))
            if len(picked) >= max_drips:
                break
    return [{"x": x, "y": y, "maxLen": ml} for x, y, ml in picked]


def extract_freehand_strokes(rgba):
    alpha = rgba[:, :, 3] > 70
    ph, pw = alpha.shape
    if not np.any(alpha):
        return []
    dist = np.zeros((ph, pw), dtype=np.float32)
    cur_im = Image.fromarray((alpha.astype(np.uint8) * 255))
    for k in range(1, 14):
        arr = np.array(cur_im) > 127
        if not np.any(arr):
            break
        dist[arr] = k * 2.0
        cur_im = cur_im.filter(ImageFilter.MinFilter(5))

    pts = []
    step = 13
    for y in range(step // 2, ph, step):
        for x in range(step // 2, pw, step):
            if alpha[y, x]:
                pts.append((float(x), float(y), max(8.0, float(dist[y, x]))))
    if len(pts) < 4:
        ys, xs = np.where(alpha)
        for i in range(0, len(ys), max(1, len(ys) // 24)):
            pts.append((float(xs[i]), float(ys[i]), 10.0))
    if not pts:
        return []

    used = [False] * len(pts)
    strokes = []
    while True:
        best_i = -1
        best_key = 1e18
        for i, (x, y, r) in enumerate(pts):
            if not used[i]:
                k = x * 1.45 + y * 0.32
                if k < best_key:
                    best_key = k
                    best_i = i
        if best_i == -1:
            break
        chain = []
        cur = best_i
        prev_dx, prev_dy = 0.0, 1.0
        while cur != -1:
            used[cur] = True
            cx, cy, cr = pts[cur]
            chain.append([round(cx, 1), round(cy, 1), round(cr, 1)])
            nxt = -1
            best_d = 1e18
            for j, (jx, jy, jr) in enumerate(pts):
                if used[j]:
                    continue
                dx, dy = jx - cx, jy - cy
                d = math.hypot(dx, dy)
                if d <= 36.0:
                    dot = (dx * prev_dx + dy * prev_dy) / max(1e-3, d)
                    cost = d * (1.18 - 0.28 * dot)
                    if cost < best_d:
                        best_d = cost
                        nxt = j
            if nxt != -1:
                ndx, ndy = pts[nxt][0] - cx, pts[nxt][1] - cy
                nd = max(1e-3, math.hypot(ndx, ndy))
                prev_dx, prev_dy = ndx / nd, ndy / nd
            cur = nxt
        if len(chain) == 1:
            x0, y0, r0 = chain[0]
            strokes.append([[round(x0 - 4, 1), y0, r0], [round(x0 + 4, 1), y0, r0]])
        elif len(chain) >= 2:
            sm = []
            for k in range(len(chain)):
                k0 = max(0, k - 1)
                k1 = min(len(chain) - 1, k + 1)
                sm.append([
                    round((chain[k0][0] + chain[k][0] * 2 + chain[k1][0]) / 4.0, 1),
                    round((chain[k0][1] + chain[k][1] * 2 + chain[k1][1]) / 4.0, 1),
                    chain[k][2],
                ])
            strokes.append(sm)
    return strokes


def write_artwork_bundle(out_dir, piece_id, title, artist, year, pw, ph, layer_items, preview_path=None):
    """
    layer_items: list of dicts {name, type, cap, color, passes, angle, maxDrips, rgba (HxWx4 uint8)}
    Writes manifest.json + cropped lossless WebP layers, skipping invisible micro-debris.
    """
    pdir = os.path.join(out_dir, piece_id)
    os.makedirs(pdir, exist_ok=True)
    for old in glob.glob(os.path.join(pdir, "*")):
        os.unlink(old)

    comp_rgb = np.zeros((ph, pw, 3), dtype=np.float32)
    manifest_layers = []
    preview_thumbs = []

    for idx, item in enumerate(layer_items):
        rgba = item["rgba"]
        ys, xs = np.where(rgba[:, :, 3] > 8)
        if len(ys) == 0:
            continue

        a = rgba[:, :, 3:4].astype(np.float32) / 255.0
        new_comp = rgba[:, :, :3].astype(np.float32) * a + comp_rgb * (1.0 - a)
        vis_changed = int((np.abs(new_comp - comp_rgb).max(axis=2) > 16).sum())
        if vis_changed < 120:
            print(f"  [skip] {item['name']} ({vis_changed} visible px)")
            continue
        comp_rgb = new_comp

        x0, y0, x1, y1 = int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1
        w_frac = (x1 - x0) / pw
        h_frac = (y1 - y0) / ph
        ltype = item.get("type")
        if not ltype or ltype == "auto":
            ltype = "spot" if (w_frac < 0.42 and h_frac < 0.42) else "stencil"

        color = item.get("color")
        if not color:
            m = rgba[:, :, 3] > 60
            if not np.any(m):
                m = rgba[:, :, 3] > 8
            color = rgb_to_hex(np.median(rgba[m, :3], axis=0))

        cap = item.get("cap") or ("fat" if ltype == "mist" else ("skinny" if ltype == "freehand" else "stencil"))
        passes = item.get("passes") or (1 if ltype in ("mist", "freehand", "drip_block") else 2)
        angle = item.get("angle") if item.get("angle") is not None else (-14 if len(manifest_layers) % 2 == 0 else 15)
        max_drips = int(item.get("maxDrips", 0))

        fname = f"layer_{len(manifest_layers)}.webp"
        fpath = os.path.join(pdir, fname)
        crop = rgba[y0:y1, x0:x1]
        if ltype == "mist":
            Image.fromarray(crop, "RGBA").save(fpath, format="WEBP", quality=88, method=4)
        else:
            Image.fromarray(crop, "RGBA").save(fpath, format="WEBP", lossless=True, method=4)

        entry = {
            "id": len(manifest_layers) + 1,
            "name": item.get("name") or f"Layer {len(manifest_layers) + 1}",
            "type": ltype,
            "color": color,
            "cap": cap,
            "x": x0, "y": y0, "w": x1 - x0, "h": y1 - y0,
            "passes": passes,
            "angle": angle,
            "speed": float(item.get("speed", 1.0)),
            "drips": find_drip_spawns(rgba, max_drips=max_drips) if max_drips > 0 else [],
            "file": fname,
        }
        if ltype == "freehand":
            entry["strokes"] = extract_freehand_strokes(rgba)

        manifest_layers.append(entry)
        preview_thumbs.append((entry, rgba))
        print(f"  L{entry['id']}: {entry['name']:20s} type={ltype:10s} color={color} box=({x0},{y0},{x1-x0}x{y1-y0}) {os.path.getsize(fpath)//1024}KB")

    manifest = {
        "id": piece_id,
        "title": title,
        "artist": artist,
        "year": str(year),
        "width": pw,
        "height": ph,
        "layers": manifest_layers,
    }
    with open(os.path.join(pdir, "manifest.json"), "w") as f:
        json.dump(manifest, f, separators=(",", ":"))

    if preview_path:
        n_cells = len(preview_thumbs) + 1
        cw, ch = 220, 260
        sheet = Image.new("RGB", (cw * n_cells, ch), (12, 14, 18))
        draw = ImageDraw.Draw(sheet)
        for i, (entry, rgba) in enumerate(preview_thumbs):
            bg = Image.new("RGBA", (pw, ph), (22, 24, 30, 255))
            fg = Image.fromarray(rgba, "RGBA")
            th = Image.alpha_composite(bg, fg).convert("RGB")
            th.thumbnail((cw - 12, ch - 34))
            sheet.paste(th, (i * cw + (cw - th.width) // 2, 26 + (ch - 32 - th.height) // 2))
            draw.text((i * cw + 6, 6), f"L{entry['id']} {entry['type']} {entry['color']}", fill=(225, 232, 240))
        comp_im = Image.fromarray(np.clip(np.round(comp_rgb), 0, 255).astype(np.uint8), "RGB")
        comp_im.thumbnail((cw - 12, ch - 34))
        x0 = len(preview_thumbs) * cw
        draw.rectangle([x0 + 4, 24, x0 + cw - 4, ch - 4], fill=(0, 0, 0))
        sheet.paste(comp_im, (x0 + (cw - comp_im.width) // 2, 26 + (ch - 32 - comp_im.height) // 2))
        draw.text((x0 + 6, 6), "FINAL ON #000", fill=(110, 245, 160))
        sheet.save(preview_path)
        print(f"  Preview sheet -> {preview_path}")

    print(f"Saved {piece_id} ({len(manifest_layers)} layers) -> {pdir}")
    return manifest


def import_from_image(args):
    im = Image.open(args.image).convert("RGBA")
    if args.crop:
        c = [float(v) for v in args.crop.split(",")]
        iw, ih = im.size
        if max(c) <= 1.0:
            box = (int(c[0] * iw), int(c[1] * ih), int(c[2] * iw), int(c[3] * ih))
        else:
            box = tuple(int(v) for v in c)
        im = im.crop(box)

    # Fit cleanly inside max_px while preserving aspect ratio
    sc = args.max_px / max(im.size)
    pw = max(64, int(round(im.size[0] * sc)))
    ph = max(64, int(round(im.size[1] * sc)))
    im = im.resize((pw, ph), Image.Resampling.LANCZOS)
    arr = np.array(im)
    rgb = arr[:, :, :3]
    alpha_in = arr[:, :, 3]

    # Determine foreground mask
    if args.keep_bg:
        fg_mask = alpha_in > 20
    elif np.any(alpha_in < 240):
        # Input already has an alpha channel
        fg_mask = alpha_in > 32
    else:
        fg_mask, bg_rgb = border_floodfill_bg(rgb, bg_tol=args.bg_tol, explicit_bg=args.bg_color)
        if args.trim:
            ys, xs = np.where(fg_mask)
            if len(ys) > 0:
                pad = 12
                x0, x1 = max(0, int(xs.min()) - pad), min(pw, int(xs.max()) + 1 + pad)
                y0, y1 = max(0, int(ys.min()) - pad), min(ph, int(ys.max()) + 1 + pad)
                im = im.crop((x0, y0, x1, y1))
                sc = args.max_px / max(im.size)
                pw = max(64, int(round(im.size[0] * sc)))
                ph = max(64, int(round(im.size[1] * sc)))
                im = im.resize((pw, ph), Image.Resampling.LANCZOS)
                arr = np.array(im)
                rgb = arr[:, :, :3]
                fg_mask, bg_rgb = border_floodfill_bg(rgb, bg_tol=args.bg_tol, explicit_bg=args.bg_color)
        # Anti-halo 1px erosion on exterior edge if light paper background
        if args.anti_halo:
            fg_mask = morph_erode(fg_mask, 1)

    # Quantize foreground into stencil layers
    if args.palette:
        pal = [s.strip() for s in args.palette.split(",") if s.strip()]
        clusters = palette_assign(rgb, fg_mask, pal)
    else:
        clusters = chroma_aware_kmeans(rgb, fg_mask, k=args.layers_count, seed=args.seed)
        # Order broad base layers first and small saturated accents last
        total_fg = max(1, int(fg_mask.sum()))
        clusters.sort(key=lambda c: (
            1 if (c["chroma"] > 34 and c["count"] < total_fg * 0.28) else 0,
            -c["count"],
        ))

    # Optional dark-mirror lift so near-black stencils on black glass stay legible
    # (skipped when --keep-bg is active, since dark strokes contrast against the ground)
    layer_types = [s.strip() for s in args.layer_types.split(",")] if args.layer_types else []
    drips_list = [int(s.strip()) for s in args.drips.split(",")] if args.drips else []
    angles_list = [float(s.strip()) for s in args.angles.split(",")] if args.angles else []

    layer_items = []
    for i, cl in enumerate(clusters):
        m = cl["mask"]
        # Clean isolated 1px speckles while preserving fine edges
        if args.smooth > 0:
            m = morph_dilate(morph_erode(m, args.smooth), args.smooth)
        col = cl["rgb"].copy()
        if args.dark_mirror and not args.keep_bg and cl["luma"] < 18.0 and cl["chroma"] < 14.0:
            # Lift near-black silhouettes to slate charcoal so they remain visible on black glass
            col = np.array([34.0, 46.0, 66.0], dtype=np.float32)

        rgba = np.zeros((ph, pw, 4), dtype=np.uint8)
        rgba[m, 0] = int(np.clip(round(col[0]), 0, 255))
        rgba[m, 1] = int(np.clip(round(col[1]), 0, 255))
        rgba[m, 2] = int(np.clip(round(col[2]), 0, 255))
        rgba[m, 3] = 255

        # Gentle 0.6px anti-aliasing on mask edges for smooth spray-canvas rendering
        a_im = Image.fromarray(rgba[:, :, 3]).filter(ImageFilter.GaussianBlur(0.55))
        rgba[:, :, 3] = np.array(a_im)

        hx = rgb_to_hex(col)
        layer_items.append({
            "name": f"Layer {i + 1} ({hx})",
            "type": layer_types[i] if i < len(layer_types) else "auto",
            "color": hx,
            "angle": angles_list[i] if i < len(angles_list) else None,
            "maxDrips": drips_list[i] if i < len(drips_list) else 0,
            "rgba": rgba,
        })

    write_artwork_bundle(args.out, args.id, args.title, args.artist, args.year, pw, ph, layer_items, args.preview)


def import_from_layers(args):
    files = sorted(
        f for f in glob.glob(os.path.join(args.layers, "*"))
        if os.path.splitext(f)[1].lower() in (".png", ".webp")
    )
    if not files:
        raise SystemExit(f"No .png/.webp layer files found in {args.layers}")

    first = Image.open(files[0]).convert("RGBA")
    sc = args.max_px / max(first.size)
    pw = max(64, int(round(first.size[0] * sc)))
    ph = max(64, int(round(first.size[1] * sc)))

    layer_types = [s.strip() for s in args.layer_types.split(",")] if args.layer_types else []
    drips_list = [int(s.strip()) for s in args.drips.split(",")] if args.drips else []

    layer_items = []
    for i, fp in enumerate(files):
        im = Image.open(fp).convert("RGBA")
        if im.size != (pw, ph):
            im = im.resize((pw, ph), Image.Resampling.LANCZOS)
        base = os.path.splitext(os.path.basename(fp))[0]
        clean_name = re.sub(r"^\d+[_-]*", "", base).replace("_", " ").title() or f"Layer {i + 1}"
        # Allow filename tags like 03_pow_freehand.png or 01_halo_mist.png
        inferred = "auto"
        low = base.lower()
        for t in ("mist", "freehand", "drip_block", "spot", "stencil"):
            if t in low:
                inferred = t
                break
        layer_items.append({
            "name": clean_name,
            "type": layer_types[i] if i < len(layer_types) else inferred,
            "maxDrips": drips_list[i] if i < len(drips_list) else 0,
            "rgba": np.array(im),
        })

    write_artwork_bundle(args.out, args.id, args.title, args.artist, args.year, pw, ph, layer_items, args.preview)


def main():
    ap = argparse.ArgumentParser(description="Create MMM-StreetArt artwork packs from any image or layer folder.")
    src = ap.add_mutually_exclusive_group(required=True)
    src.add_argument("--image", help="Source image (.jpg/.png/.webp) to auto-separate into stencil layers")
    src.add_argument("--layers", help="Directory of pre-separated transparent .png/.webp layers")

    ap.add_argument("--id", required=True, help="Folder/piece ID (e.g. my_poster)")
    ap.add_argument("--title", default="", help="Display title")
    ap.add_argument("--artist", default="STREET ART", help="Artist name")
    ap.add_argument("--year", default="", help="Year")
    ap.add_argument("--out", default="artworks", help="Output artworks directory (default: artworks)")
    ap.add_argument("--max-px", type=int, default=720, help="Max dimension in px (default: 720)")

    # Image-separation options
    ap.add_argument("--layers-count", type=int, default=4, help="Number of stencil layers for auto K-means (default: 4)")
    ap.add_argument("--palette", default="", help="Comma-separated exact hex colors to separate into (overrides K-means)")
    ap.add_argument("--crop", default="", help="Optional crop box x0,y0,x1,y1 (normalized 0..1 or pixels)")
    ap.add_argument("--keep-bg", action="store_true", help="Keep full background (for full-bleed colored posters)")
    ap.add_argument("--bg-color", default=None, help="Explicit exterior background hex to flood-fill remove")
    ap.add_argument("--bg-tol", type=float, default=30.0, help="Background flood-fill RGB tolerance (default: 30)")
    ap.add_argument("--trim", action="store_true", help="Auto-trim empty outer margin after background removal")
    ap.add_argument("--anti-halo", action="store_true", help="1px exterior erosion to remove paper fringe")
    ap.add_argument("--dark-mirror", action="store_true", help="Lift near-black silhouettes to slate charcoal on #000 glass")
    ap.add_argument("--smooth", type=int, default=0, help="Morphological speckle cleanup radius (0=off, 1=light)")
    ap.add_argument("--seed", type=int, default=42, help="Random seed for K-means")

    # Choreography overrides
    ap.add_argument("--layer-types", default="", help="Comma-separated types per layer: stencil,spot,freehand,drip_block,mist")
    ap.add_argument("--drips", default="", help="Comma-separated max gravity drips per layer (e.g. 0,0,6)")
    ap.add_argument("--angles", default="", help="Comma-separated sweep angles in degrees per layer")
    ap.add_argument("--preview", default="", help="Optional output PNG path for a visual layer audit sheet")

    args = ap.parse_args()
    if not args.title:
        args.title = args.id.replace("_", " ").title()

    if args.image:
        import_from_image(args)
    else:
        import_from_layers(args)


if __name__ == "__main__":
    main()
