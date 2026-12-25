const CONCURRENCY = 6;
const FLUSH_BYTES = 32 * 1024 * 1024; // fold chunks into disk-backed Blob parts every ~32 MB
const controllers = new Map(); // id -> AbortController

function send(msg) {
  chrome.runtime.sendMessage(msg, () => {
    void chrome.runtime.lastError;
  });
}

function resolveUrl(rel, base) {
  try {
    return new URL(rel, base).href;
  } catch (_) {
    return rel;
  }
}

class HttpError extends Error {
  constructor(status, what) {
    super(describeHttpError(status, what));
    this.status = status;
  }
}

function describeHttpError(status, what) {
  if (status === 401 || status === 403) {
    return (
      `HTTP ${status} fetching ${what}: the server refused the request (embed-only / hotlink protection ` +
      `or an expired signed link). Reload the page, press Play, then download again.`
    );
  }
  return `HTTP ${status} fetching ${what}`;
}

// Ask the service worker to extend this download's header rule to new hosts *before* we hit
// them, so the embed player's Referer/Origin is replayed on every CDN the stream touches.
async function allowHosts(sid, urls) {
  if (!sid) return;
  const byHost = new Map();
  for (const u of urls) {
    if (!u) continue;
    try {
      const host = new URL(u).hostname;
      if (!byHost.has(host)) byHost.set(host, u);
    } catch (_) {}
  }
  if (byHost.size === 0) return;
  try {
    await chrome.runtime.sendMessage({ type: "HEADER_SESSION_ADD_HOSTS", sid, urls: [...byHost.values()] });
  } catch (_) {
    // Catch-all rule still covers extension-initiated requests
  }
}

async function fetchText(url, signal) {
  const res = await fetch(url, { credentials: "include", signal });
  if (!res.ok) throw new HttpError(res.status, "playlist");
  return await res.text();
}

async function fetchBytesWithRetry(url, signal, retries = 1) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, { credentials: "include", signal });
      if (!res.ok) throw new HttpError(res.status, "video segment");
      return new Uint8Array(await res.arrayBuffer());
    } catch (err) {
      if (signal.aborted || attempt === retries) throw err;
      // 404/410 will not heal on retry; 401/403 may (redirect host just got whitelisted)
      if (err instanceof HttpError && (err.status === 404 || err.status === 410)) throw err;
      await new Promise((r) => setTimeout(r, 350));
    }
  }
}

function parseMediaPlaylist(text, baseUrl) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let initMapUrl = "";
  const segments = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith("#EXT-X-KEY") && !/METHOD=NONE/i.test(line)) {
      if (/SAMPLE-AES|widevine|playready|skd:\/\//i.test(line)) {
        throw new Error("DRM-protected stream cannot be downloaded.");
      }
      throw new Error("Encrypted HLS stream cannot be downloaded directly.");
    }

    if (line.startsWith("#EXT-X-MAP:")) {
      const m = line.match(/URI="([^"]+)"/i);
      if (m && m[1]) initMapUrl = resolveUrl(m[1], baseUrl);
      continue;
    }

    if (!line.startsWith("#")) {
      segments.push(resolveUrl(line, baseUrl));
    }
  }

  return { initMapUrl, segments };
}

function pickBestVariantFromMaster(text, baseUrl) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const variants = [];

  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith("#EXT-X-STREAM-INF")) continue;
    const attrs = lines[i];
    let nextUrl = "";
    for (let j = i + 1; j < lines.length; j++) {
      if (!lines[j].startsWith("#")) {
        nextUrl = lines[j];
        break;
      }
    }
    if (!nextUrl) continue;
    const resMatch = attrs.match(/RESOLUTION=(\d+)x(\d+)/i);
    const bwMatch = attrs.match(/(?:^|[,:])BANDWIDTH=(\d+)/i);
    const avgBwMatch = attrs.match(/AVERAGE-BANDWIDTH=(\d+)/i);
    const fpsMatch = attrs.match(/FRAME-RATE=([\d.]+)/i);
    const width = resMatch ? Number(resMatch[1]) : 0;
    const height = resMatch ? Number(resMatch[2]) : 0;
    variants.push({
      url: resolveUrl(nextUrl, baseUrl),
      height,
      pixels: width * height,
      bandwidth: bwMatch ? Number(bwMatch[1]) : 0,
      avgBandwidth: avgBwMatch ? Number(avgBwMatch[1]) : 0,
      frameRate: fpsMatch ? Math.round(parseFloat(fpsMatch[1])) : 0,
    });
  }

  variants.sort(
    (a, b) =>
      (b.height - a.height) ||
      (b.pixels - a.pixels) ||
      (b.bandwidth - a.bandwidth) ||
      (b.avgBandwidth - a.avgBandwidth) ||
      (b.frameRate - a.frameRate)
  );
  return variants.length > 0 ? variants[0].url : "";
}

// Strip MPEG-TS null stuffing packets (PID 0x1FFF, ISO/IEC 13818-1).
// These packets contain zero media data (pure CBR padding); removing them is 100%
// bit-for-bit lossless for every video/audio codec and works in every player.
function stripTsNullPackets(chunk) {
  const len = chunk.byteLength;
  if (len < 188 || len % 188 !== 0 || chunk[0] !== 0x47) {
    return { data: chunk, saved: 0 };
  }
  let nullCount = 0;
  for (let i = 0; i < len; i += 188) {
    if (chunk[i] !== 0x47) return { data: chunk, saved: 0 }; // not aligned TS
    const pid = ((chunk[i + 1] & 0x1f) << 8) | chunk[i + 2];
    if (pid === 0x1fff) nullCount++;
  }
  if (nullCount === 0) return { data: chunk, saved: 0 };

  const out = new Uint8Array(len - nullCount * 188);
  let offset = 0;
  for (let i = 0; i < len; i += 188) {
    const pid = ((chunk[i + 1] & 0x1f) << 8) | chunk[i + 2];
    if (pid === 0x1fff) continue;
    out.set(chunk.subarray(i, i + 188), offset);
    offset += 188;
  }
  return { data: out, saved: nullCount * 188 };
}

async function runHlsDownload(id, playlistUrl, filename, sid) {
  const controller = new AbortController();
  controllers.set(id, controller);
  const { signal } = controller;

  try {
    send({
      type: "OFFSCREEN_PROGRESS",
      id,
      status: "Fetching playlist...",
      percent: 0,
      done: 0,
      total: 0,
    });

    let activeUrl = playlistUrl;
    let text = await fetchText(activeUrl, signal);
    if (!text.includes("#EXTM3U")) {
      throw new Error("Invalid HLS playlist response.");
    }

    // If this is a master playlist, resolve the highest-quality media playlist
    if (text.includes("#EXT-X-STREAM-INF")) {
      const bestUrl = pickBestVariantFromMaster(text, activeUrl);
      if (!bestUrl) throw new Error("No playable variants found in playlist.");
      activeUrl = bestUrl;
      await allowHosts(sid, [activeUrl]);
      text = await fetchText(activeUrl, signal);
    }

    const { initMapUrl, segments } = parseMediaPlaylist(text, activeUrl);
    if (segments.length === 0) {
      throw new Error("No video segments found in playlist.");
    }
    await allowHosts(sid, [initMapUrl, ...segments]);

    const total = segments.length;
    const isMp4 = Boolean(initMapUrl) || /\.m4s(\?|$)/i.test(segments[0] || "") || /\.mp4(\?|$)/i.test(segments[0] || "");
    const mime = isMp4 ? "video/mp4" : "video/mp2t";
    const ext = isMp4 ? "mp4" : "ts";

    const blobParts = [];
    const readyChunks = new Map(); // idx -> Uint8Array (drained in order into disk-backed Blob parts)
    let pending = [];
    let pendingBytes = 0;
    let flushCursor = 0;
    let savedBytes = 0;
    let completed = 0;
    let nextIndex = 0;
    let lastReport = 0;

    if (initMapUrl) {
      const initBytes = await fetchBytesWithRetry(initMapUrl, signal);
      blobParts.push(new Blob([initBytes]));
    }

    function drainInOrder() {
      while (readyChunks.has(flushCursor)) {
        const chunk = readyChunks.get(flushCursor);
        readyChunks.delete(flushCursor);
        flushCursor++;
        pending.push(chunk);
        pendingBytes += chunk.byteLength;
        if (pendingBytes >= FLUSH_BYTES) {
          blobParts.push(new Blob(pending));
          pending = [];
          pendingBytes = 0;
        }
      }
    }

    function reportProgress(force = false) {
      const now = Date.now();
      if (!force && now - lastReport < 120) return;
      lastReport = now;
      const percent = Math.min(99, Math.round((completed / total) * 100));
      send({
        type: "OFFSCREEN_PROGRESS",
        id,
        status: `Downloading ${completed}/${total} chunks (${percent}%)`,
        percent,
        done: completed,
        total,
      });
    }

    reportProgress(true);

    async function worker() {
      while (true) {
        if (signal.aborted) return;
        const idx = nextIndex++;
        if (idx >= total) return;
        const raw = await fetchBytesWithRetry(segments[idx], signal);
        let data = raw;
        if (!isMp4) {
          const stripped = stripTsNullPackets(raw);
          savedBytes += stripped.saved;
          data = stripped.data;
        }
        readyChunks.set(idx, data);
        drainInOrder();
        completed++;
        reportProgress(false);
      }
    }

    const workerCount = Math.min(CONCURRENCY, total);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    if (signal.aborted) {
      send({ type: "OFFSCREEN_FAILED", id, sid, cancelled: true, error: "Cancelled" });
      return;
    }

    send({
      type: "OFFSCREEN_PROGRESS",
      id,
      status: "Stitching video...",
      percent: 99,
      done: total,
      total,
    });

    drainInOrder();
    if (pending.length) {
      blobParts.push(new Blob(pending));
      pending = [];
    }

    const blob = new Blob(blobParts, { type: mime });
    const blobUrl = URL.createObjectURL(blob);

    send({
      type: "OFFSCREEN_COMPLETE",
      id,
      sid,
      blobUrl,
      filename,
      ext,
      savedBytes,
    });
  } catch (err) {
    const cancelled = signal.aborted || (err && err.name === "AbortError");
    send({
      type: "OFFSCREEN_FAILED",
      id,
      sid,
      cancelled,
      error: cancelled ? "Cancelled" : (err && err.message ? err.message : String(err)),
    });
  } finally {
    controllers.delete(id);
  }
}

// Fallback for direct files the CDN refused to chrome.downloads: fetch here (header rules are
// guaranteed to apply to extension-page fetches), stream with progress, save as a Blob.
async function runDirectDownload(id, url, filename, ext, sid) {
  const controller = new AbortController();
  controllers.set(id, controller);
  const { signal } = controller;

  try {
    send({ type: "OFFSCREEN_PROGRESS", id, status: "Retrying with player headers...", percent: 0, done: 0, total: 0 });

    const res = await fetch(url, { credentials: "include", signal });
    if (!res.ok) throw new HttpError(res.status, "video");
    if (res.url && res.url !== url) await allowHosts(sid, [res.url]);

    const total = Number(res.headers.get("content-length")) || 0;
    const mime = (res.headers.get("content-type") || "video/mp4").split(";")[0].trim().toLowerCase();
    if (mime.startsWith("text/html")) {
      throw new Error("Server returned an HTML page instead of a video (login or permission check required).");
    }
    const reader = res.body.getReader();
    const parts = [];
    let pending = [];
    let pendingBytes = 0;
    let received = 0;
    let lastReport = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      pending.push(value);
      pendingBytes += value.byteLength;
      received += value.byteLength;
      if (pendingBytes >= FLUSH_BYTES) {
        parts.push(new Blob(pending));
        pending = [];
        pendingBytes = 0;
      }
      const now = Date.now();
      if (now - lastReport > 150) {
        lastReport = now;
        const mb = (received / (1024 * 1024)).toFixed(1);
        const percent = total ? Math.min(99, Math.round((received / total) * 100)) : 0;
        send({
          type: "OFFSCREEN_PROGRESS",
          id,
          status: total ? `Downloading ${mb} MB (${percent}%)` : `Downloading ${mb} MB`,
          percent,
          done: received,
          total,
        });
      }
    }

    if (pending.length) parts.push(new Blob(pending));
    const blobUrl = URL.createObjectURL(new Blob(parts, { type: mime }));
    send({ type: "OFFSCREEN_COMPLETE", id, sid, blobUrl, filename, ext: ext || "mp4" });
  } catch (err) {
    const cancelled = signal.aborted || (err && err.name === "AbortError");
    send({
      type: "OFFSCREEN_FAILED",
      id,
      sid,
      cancelled,
      error: cancelled ? "Cancelled" : (err && err.message ? err.message : String(err)),
    });
  } finally {
    controllers.delete(id);
  }
}

// Stream a response into a disk-backed Blob (flushing every ~32 MB) so multi-GB
// video/audio streams never accumulate as giant Uint8Arrays in the JS heap.
async function fetchBlobWithProgress(url, signal, onBytes) {
  const res = await fetch(url, { credentials: "include", signal });
  if (!res.ok) throw new HttpError(res.status, "media");
  const mime = (res.headers.get("content-type") || "video/mp4").split(";")[0].trim().toLowerCase();
  if (mime.startsWith("text/html")) {
    throw new Error("Server returned an HTML page instead of media.");
  }
  const total = Number(res.headers.get("content-length")) || 0;
  const reader = res.body.getReader();
  const parts = [];
  let pending = [];
  let pendingBytes = 0;
  let received = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    pending.push(value);
    pendingBytes += value.byteLength;
    received += value.byteLength;
    if (pendingBytes >= FLUSH_BYTES) {
      parts.push(new Blob(pending));
      pending = [];
      pendingBytes = 0;
    }
    if (onBytes) onBytes(received, total);
  }
  if (pending.length) parts.push(new Blob(pending));
  return new Blob(parts, { type: mime });
}

// Download separate video + audio MP4 streams (e.g. Facebook, Instagram, Reddit DASH)
// in parallel as disk-backed Blobs, merge them zero-copy via mp4mux.js, and save as ONE MP4.
async function runMuxedMp4Download(id, videoUrl, audioUrl, filename, sid) {
  const controller = new AbortController();
  controllers.set(id, controller);
  const { signal } = controller;

  try {
    send({
      type: "OFFSCREEN_PROGRESS",
      id,
      status: "Downloading video & audio...",
      percent: 0,
      done: 0,
      total: 0,
    });

    await allowHosts(sid, [videoUrl, audioUrl]);

    let vDone = 0, vTotal = 0, aDone = 0, aTotal = 0, lastReport = 0;
    const report = () => {
      const now = Date.now();
      if (now - lastReport < 150) return;
      lastReport = now;
      const done = vDone + aDone;
      const total = vTotal + aTotal;
      const mb = (done / (1024 * 1024)).toFixed(1);
      const percent = total > 0 ? Math.min(95, Math.round((done / total) * 95)) : 0;
      send({
        type: "OFFSCREEN_PROGRESS",
        id,
        status: total > 0 ? `Downloading video & audio (${percent}%)` : `Downloading ${mb} MB...`,
        percent,
        done,
        total,
      });
    };

    const [videoBlob, audioBlob] = await Promise.all([
      fetchBlobWithProgress(videoUrl, signal, (d, t) => {
        vDone = d;
        if (t > 0) vTotal = t;
        report();
      }),
      fetchBlobWithProgress(audioUrl, signal, (d, t) => {
        aDone = d;
        if (t > 0) aTotal = t;
        report();
      }).catch(() => null), // if audio fails, still save video rather than failing completely
    ]);

    if (signal.aborted) {
      send({ type: "OFFSCREEN_FAILED", id, sid, cancelled: true, error: "Cancelled" });
      return;
    }

    send({
      type: "OFFSCREEN_PROGRESS",
      id,
      status: "Merging video & audio...",
      percent: 97,
      done: vDone + aDone,
      total: vTotal + aTotal,
    });

    let finalBlob = videoBlob;
    if (audioBlob && audioBlob.size > 0 && typeof muxMp4Blobs === "function") {
      const muxed = await muxMp4Blobs(videoBlob, audioBlob);
      if (muxed && muxed.size > 0) {
        finalBlob = muxed;
      }
    }

    const blobUrl = URL.createObjectURL(finalBlob);
    send({ type: "OFFSCREEN_COMPLETE", id, sid, blobUrl, filename, ext: "mp4" });
  } catch (err) {
    const cancelled = signal.aborted || (err && err.name === "AbortError");
    send({
      type: "OFFSCREEN_FAILED",
      id,
      sid,
      cancelled,
      error: cancelled ? "Cancelled" : (err && err.message ? err.message : String(err)),
    });
  } finally {
    controllers.delete(id);
  }
}

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || !msg.type) return;

  if (msg.type === "OFFSCREEN_START_HLS") {
    runHlsDownload(msg.id, msg.url, msg.filename, msg.sid);
  } else if (msg.type === "OFFSCREEN_START_MUXED") {
    runMuxedMp4Download(msg.id, msg.videoUrl, msg.audioUrl, msg.filename, msg.sid);
  } else if (msg.type === "OFFSCREEN_START_DIRECT") {
    runDirectDownload(msg.id, msg.url, msg.filename, msg.ext, msg.sid);
  } else if (msg.type === "OFFSCREEN_CANCEL") {
    const ctrl = controllers.get(msg.id);
    if (ctrl) ctrl.abort();
  } else if (msg.type === "OFFSCREEN_REVOKE_URL" && msg.blobUrl) {
    try {
      URL.revokeObjectURL(msg.blobUrl);
    } catch (_) {}
  }
});
