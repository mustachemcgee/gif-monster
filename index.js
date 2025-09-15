// index.js (ESM)
import express from "express";
import { Storage } from "@google-cloud/storage";
import { spawn } from "child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

/* ========= ENV ========= */
const PORT = process.env.PORT || 8080;
const ORIGINS_ENV =
  process.env.ALLOWED_ORIGINS ||
  process.env.ALLOWED_ORIGIN ||
  "https://gif-monster.com,https://www.gif-monster.com";
const GCS_BUCKET = process.env.GCS_BUCKET || "";
const SIGN_URL_EXPIRES_SECONDS = parseInt(process.env.SIGN_URL_EXPIRES_SECONDS || "86400", 10);
const FFMPEG_THREADS = String(process.env.FFMPEG_THREADS || "2");

console.log("[boot] PORT", PORT);
console.log("[boot] ALLOWED_ORIGINS", ORIGINS_ENV);
console.log("[boot] GCS_BUCKET", GCS_BUCKET || "(missing!)");
if (!GCS_BUCKET) process.exit(1);

/* ========= GCS ========= */
const storage = new Storage();
const bucket = storage.bucket(GCS_BUCKET);

/* ========= APP ========= */
const app = express();
app.use(express.json({ limit: "5mb" }));

/* ========= CORS (allowlist) ========= */
const ALLOWLIST = ORIGINS_ENV.split(",").map(s => s.trim()).filter(Boolean);
const pickAllowedOrigin = (o) => (o && ALLOWLIST.includes(o) ? o : null);

app.use((req, res, next) => {
  const allowed = pickAllowedOrigin(req.headers.origin);
  if (allowed) res.setHeader("Access-Control-Allow-Origin", allowed);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Requested-With");
  res.setHeader("Access-Control-Expose-Headers", "Content-Type, Content-Length");
  res.setHeader("Access-Control-Max-Age", "3600");
  if (req.method === "OPTIONS") return res.status(204).send("");
  next();
});

/* ========= Health ========= */
app.get("/healthz", (req, res) => res.status(200).send("ok"));
app.get("/", (req, res) => res.status(200).json({ ok: true, mode: "signed-upload + probe + sse-convert" }));

/* ========= Helpers ========= */
const safeName = (name = "upload.bin") =>
  `${Date.now()}-${(name.split(/[/\\]/).pop() || "upload.bin").replace(/\s+/g, "_")}`;

function toObjectKey(input) {
  if (!input) throw new Error("Missing object");
  let s = String(input).trim();
  if (s.startsWith("gs://")) s = s.replace(/^gs:\/\/[^/]+\//, "");
  if (/https?:\/\/[^/]*storage\.googleapis\.com/i.test(s)) {
    try { const u = new URL(s); s = decodeURIComponent(u.pathname.replace(/^\/+[^/]+\//, "")); } catch {}
  }
  s = s.replace(/^\/+/, "");
  if (!s || s === "." || s === ".." || s.includes("\\") || /^[A-Za-z]:/.test(s)) {
    throw new Error("Invalid object key");
  }
  return s;
}

function buildFilters({ fps = 10, width = "original", preset = "default", speed = "default" }) {
  const fpsTarget = Math.max(1, Math.min(60, Number(fps) || 10));
  const fpsFinal = (speed === "fast" && preset !== "high") ? Math.min(fpsTarget, 8) : fpsTarget;

  let scalePart = "";
  const scaler = (speed === "fast") ? "bilinear" : "lanczos";
  if (width && width !== "original") {
    const w = parseInt(width, 10);
    if (!isNaN(w) && w > 0) scalePart = `,scale=${w}:-1:flags=${scaler}`;
  } else {
    scalePart = `,scale='min(iw,1080)':-1:flags=${scaler}`;
  }

  let maxColors, statsMode, dither;
  if (preset === "high") { maxColors = 256; statsMode = (speed === "fast") ? "single" : "diff"; dither = "floyd_steinberg"; }
  else if (preset === "lofi") { maxColors = 64; statsMode = "single"; dither = "bayer:bayer_scale=5"; }
  else { maxColors = 160; statsMode = (speed === "fast") ? "single" : "diff"; dither = (speed === "fast") ? "bayer:bayer_scale=3" : "floyd_steinberg"; }

  const palettegen = `palettegen=max_colors=${maxColors}:stats_mode=${statsMode}`;
  const paletteuse = `paletteuse=dither=${dither}`;
  return `[0:v]fps=${fpsFinal}${scalePart},split[a][b];[a]${palettegen}[p];[b][p]${paletteuse}`;
}

/* ========= ffprobe helper (duration, codecs) ========= */
function ffprobeLocal(filePath) {
  return new Promise((resolve, reject) => {
    const args = ["-v","error","-show_format","-show_streams","-of","json", filePath];
    const proc = spawn("ffprobe", args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    proc.stdout.on("data", d => { out += String(d); });
    proc.stderr.on("data", d => { err += String(d); });
    proc.on("close", (code) => {
      if (code !== 0) return reject(new Error("ffprobe failed: " + err));
      try {
        const json = JSON.parse(out || "{}");
        const duration = json?.format?.duration ? Number(json.format.duration) : null;
        resolve({ duration, raw: json });
      } catch (e) { reject(new Error("ffprobe parse error: " + e.message)); }
    });
    proc.on("error", reject);
  });
}

async function ffprobeGCS(objectName) {
  // Prefer local probing, but we’ll keep a streaming fallback if needed later.
  const tmpIn = path.join("/tmp", `probe-${Date.now()}-${Math.random().toString(36).slice(2)}.bin`);
  await new Promise((res, rej) => {
    bucket.file(objectName).createReadStream()
      .on("error", rej)
      .pipe(fs.createWriteStream(tmpIn))
      .on("error", rej)
      .on("finish", res);
  });
  try {
    return await ffprobeLocal(tmpIn);
  } finally {
    try { await fsp.unlink(tmpIn); } catch {}
  }
}

/* ========= Download from GCS to /tmp ========= */
async function downloadToTmp(objectName, outPath) {
  await new Promise((res, rej) => {
    bucket.file(objectName).createReadStream()
      .on("error", rej)
      .pipe(fs.createWriteStream(outPath))
      .on("error", rej)
      .on("finish", res);
  });
}

/* ========= Convert using local temp files ========= */
async function convertLocalTmp(inPath, objectName, { start, clipDur, fps, width, preset, speed }, onProg) {
  return new Promise((resolve, reject) => {
    const stderrKeep = [];
    const keepTail = (s) => {
      stderrKeep.push(s);
      const joined = stderrKeep.join("");
      if (joined.length > 4096) stderrKeep.splice(0, stderrKeep.length, joined.slice(-4096));
    };

    const outName = (objectName.split("/").pop() || "out").replace(/\.[^.]+$/, "") + ".gif";
    const tmpOut = path.join("/tmp", `out-${Date.now()}-${Math.random().toString(36).slice(2)}.gif`);

    const args = [
      "-hide_banner","-loglevel","error","-nostdin","-y",
      "-analyzeduration","100M","-probesize","100M",
      "-threads", FFMPEG_THREADS, "-filter_threads", FFMPEG_THREADS,
      "-i", inPath,                  // local file input (seekable)
      "-ss", String(start),
      "-t", String(clipDur),
      "-filter_complex", buildFilters({ fps, width, preset, speed }),
      "-gifflags", "+transdiff",
      tmpOut
    ];

    const proc = spawn("ffmpeg", args, { stdio: ["ignore","ignore","pipe"] });

    // Progress via stderr time=
    proc.stderr.on("data", (d) => {
      const s = String(d);
      keepTail(s);
      const m = s.match(/time=(\d+):(\d+):(\d+)(?:\.(\d+))?/);
      if (m && typeof onProg === "function") {
        const hh = +m[1], mm = +m[2], ss = +m[3], ff = +(m[4] || 0);
        const sec = hh*3600 + mm*60 + ss + ff/Math.pow(10,(m[4]||"").length);
        onProg(sec);
      }
    });

    proc.on("error", (e) => reject(Object.assign(e, { stderrTail: stderrKeep.join("") })));
    proc.on("close", async (code) => {
      if (code !== 0) {
        return reject(Object.assign(new Error("ffmpeg failed " + code), { stderrTail: stderrKeep.join("") }));
      }
      try {
        // Upload to GCS
        const outFile = bucket.file(`results/${outName}`);
        await new Promise((res, rej) => {
          fs.createReadStream(tmpOut)
            .on("error", rej)
            .pipe(outFile.createWriteStream({
              resumable: false,
              contentType: "image/gif",
              metadata: { cacheControl: "public, max-age=31536000" }
            }))
            .on("error", rej)
            .on("finish", res);
        });

        // Get size and signed URL
        const [meta] = await outFile.getMetadata();
        const sizeBytes = Number(meta.size || 0);
        if (!(sizeBytes > 0)) {
          return reject(Object.assign(new Error("empty output"), { stderrTail: stderrKeep.join(""), bytesOut: 0, sizeBytes }));
        }
        const [url] = await outFile.getSignedUrl({ action: "read", expires: Date.now() + SIGN_URL_EXPIRES_SECONDS * 1000 });
        resolve({ url, sizeBytes });
      } catch (e) {
        reject(Object.assign(new Error("output finalize error"), { cause: e, stderrTail: stderrKeep.join("") }));
      } finally {
        try { await fsp.unlink(tmpOut); } catch {}
      }
    });
  });
}

/* ========= Routes ========= */

// Sign URL for browser→GCS upload (simple PUT)
async function signUploadHandler(req, res) {
  try {
    const { filename, contentType } = req.body || {};
    const name = safeName(filename || "video.bin");
    const objectName = `uploads/${name}`;
    const file = bucket.file(objectName);
    const [url] = await file.getSignedUrl({
      version: "v4",
      action: "write",
      expires: Date.now() + 10 * 60 * 1000,
      contentType: contentType || "application/octet-stream"
    });
    res.status(200).json({ ok: true, uploadUrl: url, objectName });
  } catch (e) {
    console.error("sign-upload error", e);
    res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
}
app.post("/sign-upload", signUploadHandler);
app.post("/api/sign-upload", signUploadHandler);
app.post("/gm/v1/sign-upload", signUploadHandler);

/**
 * Probe: confirm object exists, return size and duration (server-side ffprobe).
 * Optional `expectSize` to validate the uploaded size matches.
 */
app.get("/probe", async (req, res) => {
  let objectName;
  try { objectName = toObjectKey(String(req.query.object || "")); }
  catch (e) { return res.status(400).json({ ok: false, error: e.message }); }

  try {
    const file = bucket.file(objectName);
    const [exists] = await file.exists();
    if (!exists) return res.status(404).json({ ok: false, error: "Not found" });

    const [meta] = await file.getMetadata();
    const sizeBytes = Number(meta.size || 0);
    const expectSize = req.query.expectSize ? Number(req.query.expectSize) : null;

    let sizeOk = true;
    if (expectSize != null && expectSize > 0) sizeOk = (sizeBytes === expectSize);

    let duration = null;
    try {
      const info = await ffprobeGCS(objectName); // now probes a local tmp copy
      duration = info.duration ?? null;
    } catch (probeErr) {
      // duration can fail for some inputs; not fatal
    }

    res.status(200).json({ ok: true, sizeBytes, sizeOk, duration });
  } catch (e) {
    console.error("probe error", e);
    res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

// SSE convert using local tmp workflow
app.get("/convert-sse", async (req, res) => {
  // SSE headers
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  if (typeof res.flushHeaders === "function") res.flushHeaders();

  let closed = false;
  const safeWrite = (chunk) => { if (closed) return false; try { res.write(chunk); return true; } catch { return false; } };
  const send = (event, payload) => { if (closed) return; safeWrite(`event: ${event}\n`); safeWrite(`data: ${JSON.stringify(payload)}\n\n`); };
  const endNow = (ms = 100) => setTimeout(() => { if (!closed) res.end(); }, ms);

  const onClose = () => { closed = true; clearInterval(hb); };
  res.on("close", onClose);
  res.on("error", onClose);
  const hb = setInterval(() => safeWrite(": hb\n\n"), 15000);
  res.write("retry: 2000\n\n");

  // Validate inputs
  let objectName;
  try { objectName = toObjectKey(String(req.query.object || "")); }
  catch (err) { send("error", { message: err.message }); return endNow(); }

  const start   = Math.max(0, Number(req.query.start) || 0);
  const end     = Math.max(start, Number(req.query.end) || start + 3);
  const clipDur = Math.max(0.1, end - start);
  const fps     = Number(req.query.fps || 10);
  const width   = String(req.query.widthOption || "original");
  const preset  = String(req.query.preset || "default");
  const speed   = String(req.query.speed || "default");

  if (!(end > start)) { send("error", { message: "Invalid time range" }); return endNow(); }

  // Confirm object exists first
  try {
    const [exists] = await bucket.file(objectName).exists();
    if (!exists) { send("error", { message: `Input not found: gs://${GCS_BUCKET}/${objectName}` }); return endNow(); }
  } catch (e) {
    send("error", { message: "Bucket access error", detail: String(e?.message || e) });
    return endNow();
  }

  send("ack", { ok: true, object: objectName });

  // Download to /tmp, then run ffmpeg on the local file
  const tmpIn = path.join("/tmp", `in-${Date.now()}-${Math.random().toString(36).slice(2)}.bin`);
  try {
    await downloadToTmp(objectName, tmpIn);

    const t0 = Date.now();
    const onProg = (secDone) => {
      if (closed) return;
      const pct = Math.max(0, Math.min(100, (secDone / clipDur) * 100));
      const elapsed = (Date.now() - t0) / 1000;
      const eta = pct > 0 ? Math.max(0, Math.round((elapsed / pct) * (100 - pct))) : null;
      send("progress", { percent: Math.round(pct), eta, phase: "Converting…" });
    };

    const { url, sizeBytes } =
      await convertLocalTmp(tmpIn, objectName, { start, clipDur, fps, width, preset, speed }, onProg);

    if (!closed) {
      send("progress", { percent: 100, eta: 0, phase: "Complete" });
      send("done", { url, sizeBytes });
      endNow();
    }
  } catch (e) {
    console.error("convert-sse error", e);
    if (!closed) {
      const payload = { message: String(e?.message || e) };
      if (e?.stderrTail) payload.ffmpeg = e.stderrTail.slice(-600);
      send("error", payload);
      endNow();
    }
  } finally {
    try { await fsp.unlink(tmpIn); } catch {}
  }
});

/* ========= 404 ========= */
app.use((req, res) => res.status(404).json({ error: "Not found" }));

/* ========= START ========= */
app.listen(PORT, "0.0.0.0", () => {
  console.log(`[boot] Listening on 0.0.0.0:${PORT}`);
  console.log("[boot] Allowed origins:", ALLOWLIST.join(", "));
  console.log("[boot] Bucket:", GCS_BUCKET);
});

process.on("unhandledRejection", (r) => console.error("UnhandledRejection:", r));
process.on("uncaughtException", (e) => console.error("UncaughtException:", e));
