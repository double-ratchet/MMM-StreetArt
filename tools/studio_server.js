#!/usr/bin/env node
/**
 * Local HTTP server for the MMM-StreetArt Stencil Studio.
 * Listens on 127.0.0.1 only.
 *
 * Usage:
 *   node --run studio
 *   node tools/studio_server.js [--port 8095] [--no-open]
 */
"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");

const REPO_ROOT = path.resolve(__dirname, "..");
const ARTWORKS_DIR = path.join(REPO_ROOT, "artworks");
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webp": "image/webp",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
};

const args = process.argv.slice(2);
const noOpen = args.includes("--no-open");
const portIdx = args.indexOf("--port");
const startPort = portIdx >= 0 && args[portIdx + 1] ? parseInt(args[portIdx + 1], 10) : 8095;

function sendJson(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function isLoopbackOrigin(req) {
  const host = String(req.headers.host || "");
  if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(host)) {
    return false;
  }
  const origin = req.headers.origin;
  if (origin && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin)) {
    return false;
  }
  return true;
}

function listPieces() {
  if (!fs.existsSync(ARTWORKS_DIR)) return [];
  return fs
    .readdirSync(ARTWORKS_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(ARTWORKS_DIR, e.name, "manifest.json")))
    .map((e) => e.name)
    .sort();
}

function readJsonBody(req, maxBytes = 25 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total > maxBytes) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function openBrowser(url) {
  if (noOpen) return;
  let cmd, cmdArgs;
  if (process.platform === "darwin") {
    cmd = "open";
    cmdArgs = [url];
  } else if (process.platform === "win32") {
    cmd = "cmd";
    cmdArgs = ["/c", "start", "", url];
  } else {
    cmd = "xdg-open";
    cmdArgs = [url];
  }
  try {
    const child = spawn(cmd, cmdArgs, { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
  } catch {
    // Headless environment; print URL only.
  }
}

const server = http.createServer(async (req, res) => {
  if (!isLoopbackOrigin(req)) {
    return sendJson(res, 403, { ok: false, error: "Forbidden origin" });
  }

  let pathname;
  try {
    const urlObj = new URL(req.url, "http://127.0.0.1");
    pathname = decodeURIComponent(urlObj.pathname);
  } catch {
    res.writeHead(400, { "Content-Type": "text/plain" });
    res.end("Bad request");
    return;
  }

  if (req.method === "GET" && pathname === "/api/info") {
    return sendJson(res, 200, {
      ok: true,
      mode: "server",
      existing: listPieces(),
    });
  }

  if (req.method === "POST" && pathname === "/api/save") {
    try {
      const payload = await readJsonBody(req);
      const id = String(payload.id || "").trim().replace(/[^a-zA-Z0-9_-]/g, "_").toLowerCase();
      if (!id || id === "." || id === "..") {
        return sendJson(res, 400, { ok: false, error: "Invalid piece ID" });
      }
      if (!payload.manifest || !Array.isArray(payload.layers) || payload.layers.length === 0) {
        return sendJson(res, 400, { ok: false, error: "Missing manifest or layers" });
      }

      const resolved = path.resolve(ARTWORKS_DIR, id);
      if (!resolved.startsWith(ARTWORKS_DIR + path.sep)) {
        return sendJson(res, 400, { ok: false, error: "Invalid destination path" });
      }

      // Validate all layers before modifying anything on disk
      const validated = [];
      for (const L of payload.layers) {
        const fname = path.basename(String(L.file || ""));
        if (!/^layer_\d+\.(webp|png)$/.test(fname)) {
          return sendJson(res, 400, { ok: false, error: "Invalid layer filename: " + fname });
        }
        validated.push({ fname, buf: Buffer.from(String(L.base64 || ""), "base64") });
      }

      fs.mkdirSync(resolved, { recursive: true });
      for (const old of fs.readdirSync(resolved)) {
        if (old.endsWith(".webp") || old.endsWith(".png") || old === "manifest.json") {
          fs.unlinkSync(path.join(resolved, old));
        }
      }

      for (const item of validated) {
        fs.writeFileSync(path.join(resolved, item.fname), item.buf);
      }
      fs.writeFileSync(path.join(resolved, "manifest.json"), JSON.stringify(payload.manifest));

      const relPath = `artworks/${id}`;
      console.log(`[MMM-StreetArt Studio] Saved ${relPath} (${validated.length} layers)`);
      return sendJson(res, 200, {
        ok: true,
        id,
        relPath,
        layerCount: validated.length,
      });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message });
    }
  }

  const relFile = pathname === "/" ? "tools/studio.html" : pathname.replace(/^\/+/, "");
  const segments = relFile.split("/");
  if (segments.some((s) => s.startsWith("."))) {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found");
    return;
  }

  const absFile = path.resolve(REPO_ROOT, relFile);
  if (!absFile.startsWith(REPO_ROOT + path.sep) || !fs.existsSync(absFile) || fs.statSync(absFile).isDirectory()) {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found");
    return;
  }

  const ext = path.extname(absFile).toLowerCase();
  res.writeHead(200, {
    "Content-Type": MIME[ext] || "application/octet-stream",
    "Cache-Control": "no-store",
  });
  fs.createReadStream(absFile).pipe(res);
});

server.on("listening", () => {
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}/tools/studio.html`;
  console.log(`\nMMM-StreetArt Studio running at:\n  ${url}\n\nPress Ctrl+C to stop.\n`);
  openBrowser(url);
});

function tryListen(port, attemptsLeft) {
  server.once("error", (err) => {
    if (err.code === "EADDRINUSE" && attemptsLeft > 0) {
      tryListen(port + 1, attemptsLeft - 1);
    } else {
      console.error("[MMM-StreetArt Studio] Failed to start:", err.message);
      process.exit(1);
    }
  });
  server.listen(port, "127.0.0.1");
}

tryListen(startPort, 10);
