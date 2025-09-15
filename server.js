// server.js (ESM) — Monster backend: WebP + Video→GIF with SSE + fallback
// Env:
//   PORT=8080
//   BUCKET=gif-maker-ryan-1234567
//   CORS_ORIGINS=https://gif.ryannickell.com
//   FFMPEG_THREADS=2
//   MAX_DURATION_SECONDS=60

import express from 'express';
import crypto from 'node:crypto';
import { Storage } from '@google-cloud/storage';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import fssync from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const execFileAsync = promisify(execFile);

const PORT = process.env.PORT || 8080;
const BUCKET = process.env.BUCKET;
if (!BUCKET) {
  console.error('Missing BUCKET env');
  process.exit(1);
}

const FFMPEG_THREADS = parseInt(process.env.FFMPEG_THREADS || '2', 10);
const MAX_DURATION_SECONDS = parseInt(process.env.MAX_DURATION_SECONDS || '60', 10);
const CORS_ORIGINS = (process.env.CORS_ORIGINS || '')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);

const app = express();
app.use(express.json({ limit: '25mb' }));

// --------- CORS (reflect allowed origins) ----------
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && CORS_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,OPTIONS,HEAD');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,x-goog-resumable');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Type,Content-Disposition,Content-Length');
  }
  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }
  next();
});

// --------- Helpers ----------
const storage = new Storage();
const bucket = storage.bucket(BUCKET);

const sanitizeName = (name) =>
  (name || 'file')
    .replace(/[^\w.\- ]+/g, '_')
    .replace(/\s+/g, '_');

const shortId = () => crypto.randomUUID().split('-')[0];

const v4PutSignedUrl = async ({ object, contentType }) => {
  const file = bucket.file(object);
  const [url] = await file.getSignedUrl({
    version: 'v4',
    action: 'write',
    expires: Date.now() + 15 * 60 * 1000,
    contentType, // must match on PUT
  });
  return url;
};

const v4GetSignedUrl = async ({ object, filename }) => {
  const file = bucket.file(object);
  const [url] = await file.getSignedUrl({
    version: 'v4',
    action: 'read',
    expires: Date.now() + 60 * 60 * 1000,
    promptSaveAs: filename ? filename : undefined,
    responseDisposition: filename ? `attachment; filename="${filename}"` : undefined,
  });
  return url;
};

const downloadToTmp = async (gcsObject) => {
  const tmp = path.join(os.tmpdir(), path.basename(gcsObject));
  await bucket.file(gcsObject).download({ destination: tmp });
  return tmp;
};

const uploadFromTmp = async (tmpPath, destObject, contentType) => {
  await bucket.upload(tmpPath, {
    destination: destObject,
    metadata: { contentType, cacheControl: 'no-store' },
  });
};

const probeVideo = async (filePath) => {
  const info = { duration: 0, width: 0, height: 0 };
  try {
    const { stdout: dim } = await execFileAsync('ffprobe', [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height',
      '-of', 'csv=p=0:s=x',
      filePath
    ]);
    const [w, h] = dim.trim().split('x').map(Number);
    info.width = w || 0;
    info.height = h || 0;
  } catch {}
  try {
    const { stdout: dur } = await execFileAsync('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=nw=1:nk=1',
      filePath
    ]);
    info.duration = Math.max(0, Number(dur.trim()) || 0);
  } catch {}
  return info;
};

const buildGifArgs = ({ inPath, palettePath, outPath, opts }) => {
  const { start, end, fps, widthOption, preset, speed } = opts;

  // duration handling (End(s) semantics)
  const tArgs = [];
  if (start > 0) tArgs.push('-ss', String(start));
  if (end > 0) tArgs.push('-t', String(Math.max(0.1, end - Math.max(0, start))));

  // width
  let scaleExpr = 'scale=iw:-1:flags=lanczos';
  if (widthOption === '540') scaleExpr = 'scale=540:-1:flags=fast_bilinear';
  else if (widthOption === '300') scaleExpr = 'scale=300:-1:flags=fast_bilinear';
  else if (widthOption === 'original') scaleExpr = 'scale=\'min(iw,1080)\':-1:flags=fast_bilinear';

  // preset params
  let maxColors = 128, statsMode = 'full', dither = 'bayer:bayer_scale=5:diff_mode=rectangle';
  if (preset === 'high') { maxColors = 256; dither = 'floyd_steinberg'; }
  if (preset === 'lofi') { maxColors = 64; dither = 'none'; }

  const fpsExpr = `fps=${Math.max(1, Math.min(60, fps))}`;
  const flags = (speed === 'fast') ? 'fast_bilinear' : 'lanczos';

  // Palettegen
  const pass1 = [
    ...tArgs,
    '-i', inPath,
    '-y',
    '-filter:v', `${fpsExpr},${scaleExpr.replace('lanczos', flags)},palettegen=stats_mode=${statsMode}:max_colors=${maxColors}:reserve_transparent=0`,
    '-frames:v', '1',
    '-f', 'image2',
    palettePath,
    '-hide_banner', '-v', 'error'
  ];

  // Encode
  const pass2 = [
    ...tArgs,
    '-i', inPath,
    '-i', palettePath,
    '-y',
    '-filter_complex', `[0:v]${fpsExpr},${scaleExpr.replace('lanczos', flags)}[x];[x][1:v]paletteuse=dither=${dither}`,
    '-loop', '0',
    outPath,
    '-hide_banner',
    '-v', 'info'
  ];

  return { pass1, pass2 };
};

// Count frames in GIF (best-effort)
const countGifFrames = async (gifPath) => {
  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-count_frames', '1',
      '-show_entries', 'stream=nb_read_frames',
      '-of', 'default=nw=1:nk=1',
      gifPath
    ]);
    const n = parseInt(stdout.trim(), 10);
    if (Number.isFinite(n) && n > 0) return n;
  } catch {}
  return null;
};

// ---------- Root ----------
app.get('/', (req, res) => {
  res.json({
    ok: true,
    service: 'monster-service',
    bucket: BUCKET,
    cors_origins: CORS_ORIGINS,
  });
});

// ---------- WebP: sign-upload-simple ----------
app.post('/sign-upload-simple', async (req, res) => {
  try {
    const { filename, contentType } = req.body || {};
    if (!filename || !contentType) {
      return res.status(400).json({ error: 'filename & contentType required' });
    }
    const safe = sanitizeName(filename);
    const object = `uploads/${safe}`; // keep original name (no timestamp prefix)
    const url = await v4PutSignedUrl({ object, contentType });
    res.json({ url, object });
  } catch (err) {
    console.error('sign-upload-simple error', err);
    res.status(500).json({ error: 'signing failed' });
  }
});

// ---------- WebP: convert-images (scale variations) ----------
app.post('/convert-images', async (req, res) => {
  try {
    const { jobs, scales, quality } = req.body || {};
    if (!Array.isArray(jobs) || jobs.length === 0) {
      return res.status(400).json({ error: 'jobs[] required' });
    }
    const uniqueScales = (Array.isArray(scales) && scales.length)
      ? [...new Set(scales.map(Number).filter(s => s > 0 && isFinite(s)))]
      : [1];
    const q = Math.max(0, Math.min(100, Number(quality ?? 80)));

    const results = [];

    for (const job of jobs) {
      const { object, filename } = job || {};
      if (!object || !filename) continue;

      const srcTmp = await downloadToTmp(object);

      // Probe dimensions
      let origW = 0, origH = 0;
      try {
        const { stdout } = await execFileAsync('ffprobe', [
          '-v', 'error',
          '-select_streams', 'v:0',
          '-show_entries', 'stream=width,height',
          '-of', 'csv=p=0:s=x',
          srcTmp
        ]);
        const [w, h] = stdout.trim().split('x').map(Number);
        origW = w || 0;
        origH = h || 0;
      } catch (e) {
        console.warn('ffprobe failed (webp probe non-fatal):', e?.message || e);
      }

      const base = sanitizeName(filename.replace(/\.[^.]+$/,''));
      const outGroup = [];

      for (const s of uniqueScales) {
        let scaleExpr = 'scale=iw:ih';
        let outW = origW, outH = origH;
        if (origW && origH && s !== 1) {
          outW = Math.max(1, Math.round(origW * s));
          outH = Math.max(1, Math.round(origH * s));
          scaleExpr = `scale=${outW}:${outH}:flags=bilinear`;
        }

        const outName = `${base}-${String(s).replace('.', '_')}x.webp`;
        const outTmp = path.join(os.tmpdir(), `${crypto.randomUUID()}.webp`);
        const outObject = `webp/${outName}`;

        const ffArgs = [
          '-y',
          '-i', srcTmp,
          '-vf', scaleExpr,
          '-c:v', 'libwebp',
          '-lossless', '0',
          '-qscale', String(q),
          '-threads', String(FFMPEG_THREADS),
          outTmp
        ];

        const { stdout, stderr } = await execFileAsync('ffmpeg', ffArgs, { maxBuffer: 10 * 1024 * 1024 });
        if (stdout) console.log('[webp ffmpeg out]', stdout);
        if (stderr) console.log('[webp ffmpeg err]', stderr);

        await uploadFromTmp(outTmp, outObject, 'image/webp');
        await fs.rm(outTmp, { force: true });

        const url = await v4GetSignedUrl({ object: outObject, filename: outName });
        outGroup.push({ scale: s, width: outW || null, height: outH || null, object: outObject, url });
      }

      await fs.rm(srcTmp, { force: true });
      results.push({ base: filename, outputs: outGroup });
    }

    res.json({ ok: true, results });
  } catch (err) {
    console.error('convert-images error', err);
    res.status(500).json({ error: 'convert failed' });
  }
});

// ===================== Video → GIF endpoints =====================

// --- sign-upload (video) ---
app.post('/sign-upload', async (req, res) => {
  try {
    const { filename, contentType } = req.body || {};
    if (!filename || !contentType) {
      return res.status(400).json({ error: 'filename & contentType required' });
    }
    const safe = sanitizeName(filename);
    const object = `uploads/${safe}`; // keep original name, no timestamp prefix
    const url = await v4PutSignedUrl({ object, contentType });
    res.json({ url, object });
  } catch (err) {
    console.error('sign-upload error', err);
    res.status(500).json({ error: 'signing failed' });
  }
});

// --- probe ---
app.get('/probe', async (req, res) => {
  try {
    const { object } = req.query || {};
    if (!object) return res.status(400).json({ error: 'object required' });
    const tmp = await downloadToTmp(object);
    const meta = await probeVideo(tmp);
    await fs.rm(tmp, { force: true });
    res.json({ ok: true, meta });
  } catch (err) {
    console.error('probe error', err);
    res.status(500).json({ error: 'probe failed' });
  }
});

// SSE helpers
function sseWrite(res, obj){ res.write(`data: ${JSON.stringify(obj)}\n\n`); }
function sseProgress(res, pct, phase='Converting…', eta=null){ sseWrite(res, { type:'progress', pct, phase, eta }); }
function sseError(res, message){ sseWrite(res, { type:'error', message: String(message || 'failed') }); try{ res.end(); }catch{} }
function sseDone(res, gif){ sseWrite(res, { type:'done', gif }); try{ res.end(); }catch{} }

// --- convert-sse ---
app.get('/convert-sse', async (req, res) => {
  // SSE headers
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  if (res.flushHeaders) res.flushHeaders();

  const hb = setInterval(()=> { try{ res.write(': ping\n\n'); }catch{} }, 15000);
  req.on('close', ()=> clearInterval(hb));

  try {
    const q = req.query || {};
    const object = String(q.object || '');
    if (!object) return sseError(res, 'missing object');

    const start = Math.max(0, Number(q.start || 0));
    const end   = Math.max(0, Number(q.end   || 0));
    const dur   = end > 0 ? Math.max(0.1, end - start) : 0;
    if (dur > MAX_DURATION_SECONDS) return sseError(res, `duration exceeds limit ${MAX_DURATION_SECONDS}s`);

    const fps   = Math.max(1, Math.min(60, Number(q.fps || 10)));
    const loop  = Math.max(0, Number(q.loop || 0));
    const preset = (q.preset || 'default').toString();
    const widthOption = (q.widthOption || 'original').toString();
    const speed = (q.speed || 'fast').toString();

    sseProgress(res, 1, 'Downloading…');
    const inPath = await downloadToTmp(object);

    const palettePath = path.join(os.tmpdir(), `palette-${shortId()}.png`);
    const outTmp = path.join(os.tmpdir(), `out-${shortId()}.gif`);

    const args = buildGifArgs({
      inPath,
      palettePath,
      outPath: outTmp,
      opts: { start, end, fps, widthOption, preset, speed }
    });

    sseProgress(res, 10, 'Generating palette…');
    await execFileAsync('ffmpeg', args.pass1, { maxBuffer: 10 * 1024 * 1024 });

    sseProgress(res, 60, 'Encoding GIF…');
    await execFileAsync('ffmpeg', args.pass2, { maxBuffer: 32 * 1024 * 1024 });

    // loop count (0 forever)
    if (loop > 0) {
      // Re-mux with gifsicle if available; otherwise we leave -loop 0 (forever)
      // Skipping loop rewrite if gifsicle not present on base image.
    }

    const stat = fssync.statSync(outTmp);
    const frames = await countGifFrames(outTmp);

    // Build nice filename: OriginalBase-3HM-<id>.gif
    const baseName = sanitizeName(path.basename(object).replace(/\.[^.]+$/,''));
    const finalName = `${baseName}-3HM-${shortId()}.gif`;
    const outObject = `gifs/${finalName}`;

    await uploadFromTmp(outTmp, outObject, 'image/gif');
    await Promise.all([
      fs.rm(inPath, { force: true }),
      fs.rm(palettePath, { force: true }),
      fs.rm(outTmp, { force: true }),
    ]);

    const url = await v4GetSignedUrl({ object: outObject, filename: finalName });

    sseProgress(res, 100, 'Finalizing…', 0);
    sseDone(res, {
      url,
      filename: finalName,
      size: stat.size,
      frames: frames ?? null
    });

  } catch (err) {
    console.error('/convert-sse error', err);
    try { sseError(res, err.message || 'convert failed'); } catch {}
  }
});

// --- convert (fallback, no progress) ---
app.post('/convert', async (req, res) => {
  try {
    const { object, start=0, end=0, fps=10, loop=0, preset='default', widthOption='original', speed='fast' } = req.body || {};
    if (!object) return res.status(400).json({ error:'object required' });

    const inPath = await downloadToTmp(object);
    const palettePath = path.join(os.tmpdir(), `palette-${shortId()}.png`);
    const outTmp = path.join(os.tmpdir(), `out-${shortId()}.gif`);

    const args = buildGifArgs({
      inPath,
      palettePath,
      outPath: outTmp,
      opts: { start: Number(start)||0, end: Number(end)||0, fps: Number(fps)||10, widthOption, preset, speed }
    });

    await execFileAsync('ffmpeg', args.pass1, { maxBuffer: 10 * 1024 * 1024 });
    await execFileAsync('ffmpeg', args.pass2, { maxBuffer: 32 * 1024 * 1024 });

    const stat = fssync.statSync(outTmp);
    const frames = await countGifFrames(outTmp);

    const baseName = sanitizeName(path.basename(object).replace(/\.[^.]+$/,''));
    const finalName = `${baseName}-3HM-${shortId()}.gif`;
    const outObject = `gifs/${finalName}`;

    await uploadFromTmp(outTmp, outObject, 'image/gif');
    await Promise.all([
      fs.rm(inPath, { force: true }),
      fs.rm(palettePath, { force: true }),
      fs.rm(outTmp, { force: true }),
    ]);

    const url = await v4GetSignedUrl({ object: outObject, filename: finalName });

    res.json({ ok:true, gif: { url, filename: finalName, size: stat.size, frames: frames ?? null } });
  } catch (err) {
    console.error('/convert error', err);
    res.status(500).json({ error: 'convert failed' });
  }
});

// --------- Start ----------
app.listen(PORT, () => {
  console.log(`listening on ${PORT}`);
});
