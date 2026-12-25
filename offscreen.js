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
  let mediaSequence = 0;
  let activeKey = null; // { uri, ivHex }
  const segments = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
      const seq = parseInt(line.slice(22), 10);
      if (!Number.isNaN(seq) && seq >= 0) mediaSequence = seq;
      continue;
    }

    if (line.startsWith("#EXT-X-KEY:")) {
      if (/METHOD=NONE/i.test(line)) {
        activeKey = null;
        continue;
      }
      if (/SAMPLE-AES|widevine|playready|skd:\/\//i.test(line)) {
        throw new Error("DRM-protected stream cannot be downloaded.");
      }
      if (/METHOD=AES-128/i.test(line)) {
        const uriM = line.match(/URI="([^"]+)"/i);
        const ivM = line.match(/IV=0x([0-9a-fA-F]+)/i);
        if (!uriM || !uriM[1]) {
          throw new Error("AES-128 HLS playlist is missing its key URI.");
        }
        activeKey = {
          uri: resolveUrl(uriM[1], baseUrl),
          ivHex: ivM ? ivM[1] : "",
        };
        continue;
      }
      throw new Error("Unsupported HLS encryption method.");
    }

    if (line.startsWith("#EXT-X-MAP:")) {
      const m = line.match(/URI="([^"]+)"/i);
      if (m && m[1]) initMapUrl = resolveUrl(m[1], baseUrl);
      continue;
    }

    if (!line.startsWith("#")) {
      const seqNum = mediaSequence + segments.length;
      segments.push({
        url: resolveUrl(line, baseUrl),
        key: activeKey ? { ...activeKey } : null,
        seqNum,
      });
    }
  }

  return { initMapUrl, segments };
}

function buildAesIv(ivHex, seqNum) {
  const iv = new Uint8Array(16);
  if (ivHex) {
    const padded = ivHex.padStart(32, "0").slice(-32);
    for (let i = 0; i < 16; i++) {
      iv[i] = parseInt(padded.slice(i * 2, i * 2 + 2), 16) || 0;
    }
    return iv;
  }
  // RFC 8216 Section 5.2: 128-bit big-endian media sequence number
  const dv = new DataView(iv.buffer);
  dv.setUint32(8, Math.floor(seqNum / 4294967296));
  dv.setUint32(12, seqNum >>> 0);
  return iv;
}

async function getCryptoKey(keyCache, keyUri, signal, sid) {
  if (keyCache.has(keyUri)) return keyCache.get(keyUri);
  const promise = (async () => {
    await allowHosts(sid, [keyUri]);
    const keyBytes = await fetchBytesWithRetry(keyUri, signal);
    if (keyBytes.byteLength !== 16) {
      throw new Error(`Invalid AES-128 key length (${keyBytes.byteLength} bytes).`);
    }
    return await crypto.subtle.importKey("raw", keyBytes, { name: "AES-CBC" }, false, ["decrypt"]);
  })();
  keyCache.set(keyUri, promise);
  return promise;
}

async function decryptAes128Segment(rawBytes, keyInfo, seqNum, keyCache, signal, sid) {
  const cryptoKey = await getCryptoKey(keyCache, keyInfo.uri, signal, sid);
  const iv = buildAesIv(keyInfo.ivHex, seqNum);
  const plainBuf = await crypto.subtle.decrypt({ name: "AES-CBC", iv }, cryptoKey, rawBytes);
  return new Uint8Array(plainBuf);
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
    await allowHosts(sid, [initMapUrl, ...segments.map((s) => s.url)]);

    const total = segments.length;
    const firstUrl = segments[0] ? segments[0].url : "";
    const isMp4 = Boolean(initMapUrl) || /\.m4s(\?|$)/i.test(firstUrl) || /\.mp4(\?|$)/i.test(firstUrl);
    const canTransmux = !isMp4 && typeof muxjs !== "undefined" && muxjs.mp4 && typeof muxjs.mp4.Transmuxer === "function";

    // Streaming TS -> MP4 transmuxer (lossless container change, no re-encoding!)
    let transmuxer = null;
    let transmuxFailed = false;
    let initPushed = false;
    let mp4TotalBytes = 0;
    const mp4Parts = [];
    let mp4Pending = [];
    let mp4PendingBytes = 0;

    if (canTransmux) {
      try {
        transmuxer = new muxjs.mp4.Transmuxer({ keepOriginalTimestamps: false });
        transmuxer.on("data", (segment) => {
          if (!segment) return;
          if (!initPushed && segment.initSegment && segment.initSegment.byteLength > 0) {
            mp4Pending.push(new Uint8Array(segment.initSegment));
            mp4PendingBytes += segment.initSegment.byteLength;
            mp4TotalBytes += segment.initSegment.byteLength;
            initPushed = true;
            // Transmuxer confirmed valid H.264/AAC; drop raw TS fallback buffer immediately
            blobParts.length = 0;
            pending = [];
            pendingBytes = 0;
          }
          if (segment.data && segment.data.byteLength > 0) {
            mp4Pending.push(new Uint8Array(segment.data));
            mp4PendingBytes += segment.data.byteLength;
            mp4TotalBytes += segment.data.byteLength;
          }
          if (mp4PendingBytes >= FLUSH_BYTES) {
            mp4Parts.push(new Blob(mp4Pending));
            mp4Pending = [];
            mp4PendingBytes = 0;
          }
        });
      } catch (_) {
        transmuxer = null;
      }
    }

    const blobParts = [];
    const readyChunks = new Map(); // idx -> Uint8Array (drained in order into disk-backed Blob parts)
    const keyCache = new Map(); // keyUri -> Promise<CryptoKey>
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

        if (transmuxer && !transmuxFailed) {
          try {
            transmuxer.push(chunk);
          } catch (_) {
            transmuxFailed = true;
          }
        }
        // Keep raw TS fallback only until transmuxer emits a valid MP4 initSegment
        if (!transmuxer || transmuxFailed || !initPushed) {
          pending.push(chunk);
          pendingBytes += chunk.byteLength;
          if (pendingBytes >= FLUSH_BYTES) {
            blobParts.push(new Blob(pending));
            pending = [];
            pendingBytes = 0;
          }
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
        const seg = segments[idx];
        let data = await fetchBytesWithRetry(seg.url, signal);
        if (seg.key) {
          data = await decryptAes128Segment(data, seg.key, seg.seqNum, keyCache, signal, sid);
        }
        if (!isMp4) {
          const stripped = stripTsNullPackets(data);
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
      status: transmuxer && !transmuxFailed ? "Remuxing to MP4..." : "Stitching video...",
      percent: 99,
      done: total,
      total,
    });

    drainInOrder();
    if (transmuxer && !transmuxFailed) {
      try {
        transmuxer.flush();
      } catch (_) {
        transmuxFailed = true;
      }
    }

    let finalBlob;
    let finalExt;
    if (transmuxer && !transmuxFailed && mp4TotalBytes > 0) {
      if (mp4Pending.length) {
        mp4Parts.push(new Blob(mp4Pending));
        mp4Pending = [];
      }
      finalBlob = new Blob(mp4Parts, { type: "video/mp4" });
      finalExt = "mp4";
    } else {
      if (pending.length) {
        blobParts.push(new Blob(pending));
        pending = [];
      }
      finalBlob = new Blob(blobParts, { type: isMp4 ? "video/mp4" : "video/mp2t" });
      finalExt = isMp4 ? "mp4" : "ts";
    }

    const blobUrl = URL.createObjectURL(finalBlob);

    send({
      type: "OFFSCREEN_COMPLETE",
      id,
      sid,
      blobUrl,
      filename,
      ext: finalExt,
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

function parseIsoDurationSec(iso) {
  if (!iso || typeof iso !== "string") return 0;
  const m = iso.match(/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?)?$/i);
  if (!m) return 0;
  return (
    (Number(m[1]) || 0) * 86400 +
    (Number(m[2]) || 0) * 3600 +
    (Number(m[3]) || 0) * 60 +
    (parseFloat(m[4]) || 0)
  );
}

function getDirectChildText(el, tagName) {
  for (const child of el.children || []) {
    if (child.localName === tagName) return (child.textContent || "").trim();
  }
  return "";
}

function getDirectChild(el, tagName) {
  for (const child of el.children || []) {
    if (child.localName === tagName) return child;
  }
  return null;
}

function expandDashTemplate(tmpl, repId, bandwidth, number, time) {
  return tmpl
    .replace(/\$RepresentationID\$/g, String(repId || ""))
    .replace(/\$Bandwidth\$/g, String(bandwidth || 0))
    .replace(/\$Number(?:%0(\d+)d)?\$/g, (_, pad) =>
      pad ? String(number).padStart(Number(pad), "0") : String(number)
    )
    .replace(/\$Time(?:%0(\d+)d)?\$/g, (_, pad) =>
      pad ? String(time).padStart(Number(pad), "0") : String(time)
    )
    .replace(/\$\$/g, "$");
}

function collectDashRepUrls(repEl, adaptEl, periodBase, mpdDurationSec) {
  const repId = repEl.getAttribute("id") || "";
  const bandwidth = Number(repEl.getAttribute("bandwidth")) || 0;
  const adaptBase = getDirectChildText(adaptEl, "BaseURL");
  const repBase = getDirectChildText(repEl, "BaseURL");
  let base = periodBase;
  if (adaptBase) base = resolveUrl(adaptBase, base);
  if (repBase) base = resolveUrl(repBase, base);

  // 1. SegmentTemplate (on Representation or inherited from AdaptationSet)
  const segTmpl = getDirectChild(repEl, "SegmentTemplate") || getDirectChild(adaptEl, "SegmentTemplate");
  if (segTmpl) {
    const initAttr = segTmpl.getAttribute("initialization") || "";
    const mediaAttr = segTmpl.getAttribute("media") || "";
    const timescale = Number(segTmpl.getAttribute("timescale")) || 1;
    const startNumber = Number(segTmpl.getAttribute("startNumber")) || 1;
    const segDuration = Number(segTmpl.getAttribute("duration")) || 0;

    const urls = [];
    if (initAttr) {
      urls.push(resolveUrl(expandDashTemplate(initAttr, repId, bandwidth, startNumber, 0), base));
    }
    const timeline = getDirectChild(segTmpl, "SegmentTimeline");
    if (timeline && mediaAttr) {
      let t = 0;
      let num = startNumber;
      for (const s of timeline.children || []) {
        if (s.localName !== "S") continue;
        if (s.hasAttribute("t")) t = Number(s.getAttribute("t")) || 0;
        const d = Number(s.getAttribute("d")) || 0;
        const r = Number(s.getAttribute("r")) || 0;
        const count = r >= 0 ? r + 1 : 1;
        for (let k = 0; k < count; k++) {
          urls.push(resolveUrl(expandDashTemplate(mediaAttr, repId, bandwidth, num, t), base));
          t += d;
          num++;
        }
      }
    } else if (mediaAttr && segDuration > 0 && mpdDurationSec > 0) {
      const count = Math.max(1, Math.ceil((mpdDurationSec * timescale) / segDuration));
      for (let i = 0; i < count; i++) {
        const num = startNumber + i;
        urls.push(resolveUrl(expandDashTemplate(mediaAttr, repId, bandwidth, num, i * segDuration), base));
      }
    }
    if (urls.length > 0) return urls;
  }

  // 2. SegmentList
  const segList = getDirectChild(repEl, "SegmentList") || getDirectChild(adaptEl, "SegmentList");
  if (segList) {
    const urls = [];
    const initEl = getDirectChild(segList, "Initialization");
    if (initEl && initEl.getAttribute("sourceURL")) {
      urls.push(resolveUrl(initEl.getAttribute("sourceURL"), base));
    }
    for (const child of segList.children || []) {
      if (child.localName === "SegmentURL" && child.getAttribute("media")) {
        urls.push(resolveUrl(child.getAttribute("media"), base));
      }
    }
    if (urls.length > 0) return urls;
  }

  // 3. Single BaseURL (direct MP4/fMP4)
  if (repBase || adaptBase) return [base];
  return [];
}

async function downloadDashTrackToBlob(urls, signal, sid, onProgress) {
  if (!urls || urls.length === 0) return null;
  await allowHosts(sid, urls);
  if (urls.length === 1) {
    return await fetchBlobWithProgress(urls[0], signal, (d, t) => {
      if (onProgress) onProgress(t > 0 ? Math.min(1, d / t) : 0.5);
    });
  }
  const total = urls.length;
  const blobParts = [];
  const ready = new Map();
  let pending = [];
  let pendingBytes = 0;
  let cursor = 0;
  let completed = 0;
  let nextIdx = 0;

  function drain() {
    while (ready.has(cursor)) {
      const c = ready.get(cursor);
      ready.delete(cursor);
      cursor++;
      pending.push(c);
      pendingBytes += c.byteLength;
      if (pendingBytes >= FLUSH_BYTES) {
        blobParts.push(new Blob(pending));
        pending = [];
        pendingBytes = 0;
      }
    }
  }

  async function worker() {
    while (true) {
      if (signal.aborted) return;
      const idx = nextIdx++;
      if (idx >= total) return;
      ready.set(idx, await fetchBytesWithRetry(urls[idx], signal));
      drain();
      completed++;
      if (onProgress) onProgress(completed / total);
    }
  }

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, total) }, () => worker()));
  drain();
  if (pending.length) blobParts.push(new Blob(pending));
  return new Blob(blobParts, { type: "video/mp4" });
}

async function runDashDownload(id, mpdUrl, selectedRepId, filename, sid) {
  const controller = new AbortController();
  controllers.set(id, controller);
  const { signal } = controller;

  try {
    send({ type: "OFFSCREEN_PROGRESS", id, status: "Fetching DASH manifest...", percent: 0, done: 0, total: 0 });
    await allowHosts(sid, [mpdUrl]);
    const xmlText = await fetchText(mpdUrl, signal);

    const doc = new DOMParser().parseFromString(xmlText, "application/xml");
    const mpdEl = doc.documentElement;
    if (!mpdEl || mpdEl.localName !== "MPD") {
      throw new Error("Invalid DASH manifest.");
    }

    // Refuse DRM-protected DASH (Widevine / PlayReady)
    const rawLower = xmlText.toLowerCase();
    if (
      rawLower.includes("edef8ba9-79d6-4ace-a3c8-27dcd51d21ed") ||
      rawLower.includes("9a04f079-9840-4286-ab92-e65be0885f95")
    ) {
      throw new Error("DRM-protected DASH stream cannot be downloaded.");
    }

    const mpdDurationSec = parseIsoDurationSec(mpdEl.getAttribute("mediaPresentationDuration") || "");
    const mpdBaseText = getDirectChildText(mpdEl, "BaseURL");
    const mpdBase = mpdBaseText ? resolveUrl(mpdBaseText, mpdUrl) : mpdUrl;

    const periodEl = getDirectChild(mpdEl, "Period");
    if (!periodEl) throw new Error("No Period found in DASH manifest.");
    const periodBaseText = getDirectChildText(periodEl, "BaseURL");
    const periodBase = periodBaseText ? resolveUrl(periodBaseText, mpdBase) : mpdBase;

    const videoReps = [];
    const audioReps = [];
    for (const adapt of periodEl.children || []) {
      if (adapt.localName !== "AdaptationSet") continue;
      const adaptMime = (adapt.getAttribute("mimeType") || "").toLowerCase();
      const contentType = (adapt.getAttribute("contentType") || "").toLowerCase();
      for (const rep of adapt.children || []) {
        if (rep.localName !== "Representation") continue;
        const mime = (rep.getAttribute("mimeType") || adaptMime).toLowerCase();
        const isVideo = contentType === "video" || mime.startsWith("video/") || rep.hasAttribute("height");
        const isAudio = !isVideo && (contentType === "audio" || mime.startsWith("audio/"));
        const entry = {
          id: rep.getAttribute("id") || "",
          height: Number(rep.getAttribute("height")) || 0,
          bandwidth: Number(rep.getAttribute("bandwidth")) || 0,
          rep,
          adapt,
        };
        if (isVideo) videoReps.push(entry);
        else if (isAudio) audioReps.push(entry);
      }
    }

    videoReps.sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth));
    audioReps.sort((a, b) => b.bandwidth - a.bandwidth);

    const chosenVideo = (selectedRepId && videoReps.find((r) => r.id === selectedRepId)) || videoReps[0];
    if (!chosenVideo) throw new Error("No playable video track found in DASH manifest.");
    const chosenAudio = audioReps[0] || null;

    const videoUrls = collectDashRepUrls(chosenVideo.rep, chosenVideo.adapt, periodBase, mpdDurationSec);
    const audioUrls = chosenAudio
      ? collectDashRepUrls(chosenAudio.rep, chosenAudio.adapt, periodBase, mpdDurationSec)
      : [];
    if (videoUrls.length === 0) throw new Error("Could not resolve DASH video segment URLs.");

    let vFrac = 0, aFrac = audioUrls.length ? 0 : 1, lastReport = 0;
    const report = () => {
      const now = Date.now();
      if (now - lastReport < 150) return;
      lastReport = now;
      const pct = Math.min(95, Math.round((vFrac * 0.8 + aFrac * 0.2) * 95));
      send({
        type: "OFFSCREEN_PROGRESS",
        id,
        status: audioUrls.length ? `Downloading DASH video & audio (${pct}%)` : `Downloading DASH (${pct}%)`,
        percent: pct,
        done: pct,
        total: 100,
      });
    };

    const [videoBlob, audioBlob] = await Promise.all([
      downloadDashTrackToBlob(videoUrls, signal, sid, (f) => { vFrac = f; report(); }),
      audioUrls.length
        ? downloadDashTrackToBlob(audioUrls, signal, sid, (f) => { aFrac = f; report(); }).catch(() => null)
        : Promise.resolve(null),
    ]);

    if (signal.aborted) {
      send({ type: "OFFSCREEN_FAILED", id, sid, cancelled: true, error: "Cancelled" });
      return;
    }

    send({ type: "OFFSCREEN_PROGRESS", id, status: "Merging DASH video & audio...", percent: 97, done: 97, total: 100 });
    let finalBlob = videoBlob;
    if (audioBlob && audioBlob.size > 0 && typeof muxMp4Blobs === "function") {
      const muxed = await muxMp4Blobs(videoBlob, audioBlob);
      if (muxed && muxed.size > 0) finalBlob = muxed;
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
  } else if (msg.type === "OFFSCREEN_START_DASH") {
    runDashDownload(msg.id, msg.url, msg.repId, msg.filename, msg.sid);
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
