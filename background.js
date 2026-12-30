importScripts("netrules.js");

const BADGE_COLOR = "#e11d48";
const MAX_ITEMS_PER_TAB = 25;
const MIN_DIRECT_VIDEO_BYTES = 120 * 1024; // skip tiny probe/chunk files < 120 KB

// In-memory cache mirrored to chrome.storage.session so MV3 worker restarts keep state
let tabMedia = {}; // { [tabId]: MediaItem[] }
let tabAudio = {}; // { [tabId]: { [pairKey]: { url, reqHeaders } } } for demuxed DASH (Reddit/FB/IG)
let activeDownloads = {}; // { [id]: { id, tabId, filename, status, percent, done, total, error } }
let stateLoaded = false;

async function ensureStateLoaded() {
  if (stateLoaded) return;
  stateLoaded = true;
  try {
    const res = await chrome.storage.session.get(["tabMedia"]);
    if (res && res.tabMedia && typeof res.tabMedia === "object") {
      tabMedia = res.tabMedia;
    }
  } catch (_) {}
}

function persistTabMedia() {
  try {
    chrome.storage.session.set({ tabMedia });
  } catch (_) {}
}

function updateBadge(tabId) {
  if (typeof tabId !== "number" || tabId < 0) return;
  const list = tabMedia[tabId] || [];
  const text = list.length > 0 ? String(list.length) : "";
  chrome.action.setBadgeBackgroundColor({ tabId, color: BADGE_COLOR }).catch(() => {});
  chrome.action.setBadgeText({ tabId, text }).catch(() => {});
}

function getHeader(headers, name) {
  if (!Array.isArray(headers)) return "";
  const lower = name.toLowerCase();
  const h = headers.find((item) => item.name && item.name.toLowerCase() === lower);
  return h && h.value ? h.value : "";
}

function parseTotalSize(headers) {
  const contentRange = getHeader(headers, "content-range");
  if (contentRange) {
    const m = contentRange.match(/\/(\d+)$/);
    if (m) return Number(m[1]) || 0;
  }
  const contentLength = getHeader(headers, "content-length");
  return Number(contentLength) || 0;
}

function cleanUrlBase(url) {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch (_) {
    return url;
  }
}

function isRandomCdnToken(name) {
  if (!name || name.length < 3) return true;
  if (/^(index|master|playlist|manifest|chunklist|video|media|videoplayback|download|hlsplaylist|dash_\d+|cmaf_\d+|clip|stream)$/i.test(name)) {
    return true;
  }
  // Purely numeric / Facebook-style numeric IDs (e.g. 472819384_1029384756_n)
  if (/^[\d_-]+n?$/i.test(name)) return true;
  // UUIDs or long hex hashes
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(name)) return true;
  if (/^[0-9a-f]{16,}$/i.test(name)) return true;
  // Long single-token base64 / opaque CDN hashes (e.g. Facebook AQNp8xK3mZ9vR2wL...)
  if (!/\s/.test(name) && name.length >= 16) {
    const wordSepCount = (name.match(/[-_]/g) || []).length;
    const transitions = (name.match(/[a-z][A-Z]|[A-Z][0-9]|[0-9][A-Za-z]|[a-z][0-9]/g) || []).length;
    if (transitions >= 5) return true;
    if (wordSepCount === 0 && name.length >= 20) return true;
  }
  return false;
}

function guessNameFromUrl(url) {
  try {
    const u = new URL(url);
    const seg = u.pathname.split("/").filter(Boolean).pop() || "";
    const decoded = decodeURIComponent(seg)
      .replace(/\.(mp4|webm|mov|m4v|mkv|m3u8|mpd)$/i, "")
      .replace(/[<>:"/\\|?*\x00-\x1F]/g, "")
      .trim();
    if (!isRandomCdnToken(decoded)) {
      return decoded;
    }
  } catch (_) {}
  return "";
}

// Known Google/Drive videoplayback itags -> quality metadata
const GOOGLE_AUDIO_ITAGS = new Set(["139", "140", "141", "249", "250", "251", "327", "328", "380"]);
const GOOGLE_VIDEO_ITAGS = {
  // Muxed (video + audio)
  "37": { height: 1080, label: "1080p", muxed: true },
  "22": { height: 720, label: "720p", muxed: true },
  "59": { height: 480, label: "480p", muxed: true },
  "18": { height: 360, label: "360p", muxed: true },
  // Video-only DASH
  "313": { height: 2160, label: "2160p", muxed: false },
  "266": { height: 2160, label: "2160p", muxed: false },
  "401": { height: 2160, label: "2160p", muxed: false },
  "271": { height: 1440, label: "1440p", muxed: false },
  "264": { height: 1440, label: "1440p", muxed: false },
  "400": { height: 1440, label: "1440p", muxed: false },
  "299": { height: 1080, label: "1080p60", muxed: false },
  "303": { height: 1080, label: "1080p60", muxed: false },
  "137": { height: 1080, label: "1080p", muxed: false },
  "248": { height: 1080, label: "1080p", muxed: false },
  "399": { height: 1080, label: "1080p", muxed: false },
  "298": { height: 720, label: "720p60", muxed: false },
  "302": { height: 720, label: "720p60", muxed: false },
  "136": { height: 720, label: "720p", muxed: false },
  "247": { height: 720, label: "720p", muxed: false },
  "398": { height: 720, label: "720p", muxed: false },
  "135": { height: 480, label: "480p", muxed: false },
  "244": { height: 480, label: "480p", muxed: false },
  "397": { height: 480, label: "480p", muxed: false },
  "134": { height: 360, label: "360p", muxed: false },
  "243": { height: 360, label: "360p", muxed: false },
  "396": { height: 360, label: "360p", muxed: false },
  "133": { height: 240, label: "240p", muxed: false },
  "242": { height: 240, label: "240p", muxed: false },
  "160": { height: 144, label: "144p", muxed: false },
};

function parseGoogleVideoPlayback(url, contentType, initiator) {
  try {
    const u = new URL(url);
    if (!/(^|\.)(googlevideo\.com|googleusercontent\.com|google\.com)$/i.test(u.hostname)) return null;
    if (!/\/videoplayback$/i.test(u.pathname)) return null;

    // YouTube / YouTube Shorts use SABR/UMP + BotGuard anti-bot tokens; raw videoplayback
    // URLs only return a ~3 KB stub/redirect, so only capture Google Drive streams here.
    const initHost = (() => {
      try {
        return initiator ? new URL(initiator).hostname.toLowerCase() : "";
      } catch (_) {
        return "";
      }
    })();
    if (/(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/i.test(initHost)) {
      return null;
    }

    const mime = (u.searchParams.get("mime") || contentType || "").toLowerCase();
    const itag = u.searchParams.get("itag") || "";
    if (mime.startsWith("audio/") || GOOGLE_AUDIO_ITAGS.has(itag)) return null;

    // Respect signed query parameters (`sparams`): deleting any signed param causes 403!
    const signedParams = new Set(
      (u.searchParams.get("sparams") || "")
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
    );
    const fullUrl = new URL(u.href);
    for (const p of ["range", "rn", "rbuf", "ump", "srfvp", "alr"]) {
      if (!signedParams.has(p)) {
        fullUrl.searchParams.delete(p);
      }
    }

    const isWebm = mime.includes("webm");
    const info = GOOGLE_VIDEO_ITAGS[itag] || null;
    const docId = u.searchParams.get("docid") || u.searchParams.get("driveid") || u.searchParams.get("id") || u.pathname;
    const qualityLabel = info
      ? info.muxed
        ? info.label
        : `${info.label} (video only)`
      : "";

    return {
      kind: isWebm ? "WEBM" : "MP4",
      ext: isWebm ? "webm" : "mp4",
      normalizedUrl: fullUrl.href,
      dedupeKey: `gvp:${docId}:${itag || (isWebm ? "webm" : "mp4")}`,
      qualityLabel,
      height: info ? info.height : 0,
      muxed: info ? info.muxed : true,
      skipMinSize: true,
    };
  } catch (_) {
    return null;
  }
}

function parseFbcdnMedia(url, contentType) {
  try {
    const u = new URL(url);
    if (!/(^|\.)(fbcdn\.net|cdninstagram\.com)$/i.test(u.hostname)) return null;
    const ct = (contentType || "").toLowerCase().split(";")[0].trim();
    const pathLower = u.pathname.toLowerCase();
    if (!pathLower.endsWith(".mp4") && !ct.startsWith("video/") && !ct.startsWith("audio/")) return null;

    // Decode Facebook/Instagram base64 `efg` metadata to detect audio vs video, resolution, and asset ID
    let vencodeTag = "";
    let assetId = "";
    const efg = u.searchParams.get("efg");
    if (efg) {
      try {
        const padded = efg.replace(/-/g, "+").replace(/_/g, "/");
        const meta = JSON.parse(atob(padded));
        vencodeTag = String(meta.vencode_tag || "").toLowerCase();
        assetId = String(meta.xpv_asset_id || meta.video_id || "");
      } catch (_) {}
    }

    // Strip MSE byte-range params so downloading fetches the complete file instead of a tiny fragment
    const fullUrl = new URL(u.href);
    fullUrl.searchParams.delete("bytestart");
    fullUrl.searchParams.delete("byteend");

    const isAudio = ct.startsWith("audio/") || /audio|heaac|aac|opus/i.test(vencodeTag);
    // Use assetId when present; otherwise use a tab-scoped fallback key so audio still pairs
    const pairKey = assetId ? `fb:${assetId}` : "fb:latest";
    if (isAudio) {
      return { isAudioOnly: true, pairKey, normalizedUrl: fullUrl.href };
    }

    const resMatch = vencodeTag.match(/(\d{3,4})p/i);
    const height = resMatch ? Number(resMatch[1]) : 0;
    const isDash = vencodeTag.includes("dash") || u.searchParams.has("bytestart");
    const qualityLabel = height ? `${height}p` : "";

    return {
      kind: "MP4",
      ext: "mp4",
      normalizedUrl: fullUrl.href,
      dedupeKey: assetId ? `fb:${assetId}` : `fb:${cleanUrlBase(u.href)}`,
      pairKey,
      qualityLabel,
      height,
      muxed: !isDash,
      skipMinSize: true,
    };
  } catch (_) {
    return null;
  }
}

function parseRedditMedia(url, contentType) {
  try {
    const u = new URL(url);
    if (!/(^|\.)v\.redd\.it$/i.test(u.hostname)) return null;
    const parts = u.pathname.split("/").filter(Boolean);
    if (parts.length < 2) return null;
    const mediaId = parts[0];
    const file = parts[parts.length - 1];
    const fileLower = file.toLowerCase();
    const ct = (contentType || "").toLowerCase().split(";")[0].trim();

    if (fileLower.endsWith(".m3u8") || ct === "application/vnd.apple.mpegurl") {
      return { kind: "HLS", ext: "ts", dedupeKey: `reddit:hls:${mediaId}`, pairKey: `reddit:${mediaId}` };
    }
    if (fileLower.endsWith(".mpd") || ct === "application/dash+xml") {
      return { kind: "DASH", ext: "mp4", dedupeKey: `reddit:dash:${mediaId}`, pairKey: `reddit:${mediaId}` };
    }
    if (/^(?:dash|cmaf)_audio/i.test(file) || ct.startsWith("audio/")) {
      return { isAudioOnly: true, pairKey: `reddit:${mediaId}`, normalizedUrl: `${u.origin}${u.pathname}` };
    }
    if (/^(?:dash|cmaf)_(\d+)\.mp4$/i.test(file)) {
      const height = Number(file.match(/(\d+)/)[1]) || 0;
      return {
        kind: "MP4",
        ext: "mp4",
        normalizedUrl: `${u.origin}${u.pathname}`,
        dedupeKey: `reddit:mp4:${mediaId}`,
        pairKey: `reddit:${mediaId}`,
        qualityLabel: height ? `${height}p` : "",
        height,
        muxed: false,
        skipMinSize: true,
      };
    }
    return null;
  } catch (_) {
    return null;
  }
}

function parseTwitterMedia(url, contentType) {
  try {
    const u = new URL(url);
    if (!/(^|\.)video\.twimg\.com$/i.test(u.hostname)) return null;
    const ct = (contentType || "").toLowerCase().split(";")[0].trim();
    const pathLower = u.pathname.toLowerCase();
    if (pathLower.endsWith(".m3u8") || ct === "application/vnd.apple.mpegurl") {
      return { kind: "HLS", ext: "ts" };
    }
    if (pathLower.endsWith(".mp4") || ct === "video/mp4") {
      const resMatch = u.pathname.match(/\/(\d{3,4})x(\d{3,4})\//);
      const height = resMatch ? Math.min(Number(resMatch[1]), Number(resMatch[2])) : 0;
      return {
        kind: "MP4",
        ext: "mp4",
        qualityLabel: height ? `${height}p` : "",
        height,
        muxed: true,
      };
    }
    return null;
  } catch (_) {
    return null;
  }
}

function classifyRequest(url, contentType, initiator) {
  const gvp = parseGoogleVideoPlayback(url, contentType, initiator);
  if (gvp) return gvp;

  const fb = parseFbcdnMedia(url, contentType);
  if (fb) return fb;

  const reddit = parseRedditMedia(url, contentType);
  if (reddit) return reddit;

  const tw = parseTwitterMedia(url, contentType);
  if (tw) return tw;

  const ct = (contentType || "").toLowerCase().split(";")[0].trim();
  const pathLower = cleanUrlBase(url).toLowerCase();

  // Never classify PDFs, images, text, fonts, or audio-only responses as video
  if (
    ct === "application/pdf" ||
    ct.startsWith("image/") ||
    ct.startsWith("text/") ||
    ct.startsWith("font/") ||
    (ct.startsWith("audio/") && ct !== "audio/mpegurl")
  ) {
    return null;
  }

  // Skip individual HLS/DASH segments so the list stays clean
  if (/\.(ts|m4s|m4a|vtt|srt|key|aac|mp3|jpg|jpeg|png|webp|gif)$/.test(pathLower)) {
    return null;
  }

  if (
    pathLower.endsWith(".m3u8") ||
    /[?&](format|type)=m3u8/i.test(url) ||
    ct === "application/vnd.apple.mpegurl" ||
    ct === "application/x-mpegurl" ||
    ct === "audio/mpegurl"
  ) {
    return { kind: "HLS", ext: "ts" };
  }

  if (pathLower.endsWith(".mpd") || ct === "application/dash+xml") {
    return { kind: "DASH", ext: "mp4" };
  }

  if (pathLower.endsWith(".mp4") || ct === "video/mp4") {
    return { kind: "MP4", ext: "mp4" };
  }
  if (pathLower.endsWith(".webm") || ct === "video/webm") {
    return { kind: "WEBM", ext: "webm" };
  }
  if (pathLower.endsWith(".mov") || ct === "video/quicktime") {
    return { kind: "MOV", ext: "mov" };
  }
  if (pathLower.endsWith(".m4v") || ct === "video/x-m4v") {
    return { kind: "MP4", ext: "mp4" };
  }
  if (ct.startsWith("video/") && ct !== "video/mp2t") {
    return { kind: "VIDEO", ext: "mp4" };
  }

  return null;
}

function formatBitrate(bps) {
  if (!bps || bps <= 0) return "";
  if (bps >= 1000000) return `${(bps / 1000000).toFixed(1)} Mbps`;
  return `${Math.round(bps / 1000)} kbps`;
}

function parseM3u8Text(text, baseUrl) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const isMaster = lines.some((l) => l.startsWith("#EXT-X-STREAM-INF"));
  let drmProtected = false;

  // Map AUDIO group-id -> external audio playlist URI (when audio is demuxed)
  const audioGroupUris = new Map();

  for (const line of lines) {
    if (
      line.startsWith("#EXT-X-KEY") &&
      (/METHOD=SAMPLE-AES/i.test(line) || /widevine|playready|skd:\/\//i.test(line))
    ) {
      drmProtected = true;
    }
    if (line.startsWith("#EXT-X-SESSION-KEY") && /widevine|playready|skd:\/\//i.test(line)) {
      drmProtected = true;
    }
    if (line.startsWith("#EXT-X-MEDIA:") && /TYPE=AUDIO/i.test(line)) {
      const grp = line.match(/GROUP-ID="([^"]+)"/i);
      const uri = line.match(/URI="([^"]+)"/i);
      if (grp && uri) {
        const isDefault = /DEFAULT=YES/i.test(line);
        if (!audioGroupUris.has(grp[1]) || isDefault) {
          let resolvedAudio = uri[1];
          try {
            resolvedAudio = new URL(uri[1], baseUrl).href;
          } catch (_) {}
          audioGroupUris.set(grp[1], resolvedAudio);
        }
      }
    }
  }

  if (isMaster) {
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

      let resolved = nextUrl;
      try {
        resolved = new URL(nextUrl, baseUrl).href;
      } catch (_) {}

      const resMatch = attrs.match(/RESOLUTION=(\d+)x(\d+)/i);
      const bwMatch = attrs.match(/(?:^|[,:])BANDWIDTH=(\d+)/i);
      const avgBwMatch = attrs.match(/AVERAGE-BANDWIDTH=(\d+)/i);
      const fpsMatch = attrs.match(/FRAME-RATE=([\d.]+)/i);
      const audioMatch = attrs.match(/AUDIO="([^"]+)"/i);

      const width = resMatch ? Number(resMatch[1]) : 0;
      const height = resMatch ? Number(resMatch[2]) : 0;
      const pixels = width * height;
      const bandwidth = bwMatch ? Number(bwMatch[1]) : 0;
      const avgBandwidth = avgBwMatch ? Number(avgBwMatch[1]) : 0;
      const frameRate = fpsMatch ? Math.round(parseFloat(fpsMatch[1])) : 0;
      const audioUrl = audioMatch && audioGroupUris.has(audioMatch[1]) ? audioGroupUris.get(audioMatch[1]) : "";
      const effectiveBw = bandwidth || avgBandwidth;

      const resPart = height ? `${height}p${frameRate >= 48 ? frameRate : ""}` : "";
      const bwPart = formatBitrate(effectiveBw);
      let label = [resPart, bwPart].filter(Boolean).join(" · ") || `Stream ${variants.length + 1}`;
      if (audioUrl) label += " (video)";

      variants.push({
        label,
        width,
        height,
        pixels,
        bandwidth,
        avgBandwidth,
        frameRate,
        audioUrl,
        url: resolved,
      });
    }

    // Deduplicate by URL and sort highest resolution, then highest bitrate, then frame rate
    const unique = [];
    const seen = new Set();
    for (const v of variants) {
      if (seen.has(v.url)) continue;
      seen.add(v.url);
      unique.push(v);
    }
    unique.sort(
      (a, b) =>
        (b.height - a.height) ||
        (b.pixels - a.pixels) ||
        (Number(!b.audioUrl) - Number(!a.audioUrl)) ||
        (b.bandwidth - a.bandwidth) ||
        (b.avgBandwidth - a.avgBandwidth) ||
        (b.frameRate - a.frameRate)
    );

    return { isMaster: true, variants: unique, durationSec: 0, segmentCount: 0, drmProtected };
  }

  let durationSec = 0;
  let segmentCount = 0;
  let totalByteRangeBytes = 0;
  let allByteRange = true;
  const segments = [];
  let pendingDur = 0;
  let pendingRangeBytes = 0;

  for (const line of lines) {
    if (line.startsWith("#EXTINF:")) {
      const val = parseFloat(line.slice(8).split(",")[0]);
      pendingDur = !Number.isNaN(val) && val > 0 ? val : 0;
      durationSec += pendingDur;
      segmentCount++;
    } else if (line.startsWith("#EXT-X-BYTERANGE:")) {
      const m = line.slice(17).match(/^(\d+)/);
      pendingRangeBytes = m ? Number(m[1]) || 0 : 0;
    } else if (!line.startsWith("#")) {
      let resolved = line;
      try {
        resolved = new URL(line, baseUrl).href;
      } catch (_) {}
      segments.push({ url: resolved, duration: pendingDur });
      if (pendingRangeBytes > 0) {
        totalByteRangeBytes += pendingRangeBytes;
      } else {
        allByteRange = false;
      }
      pendingDur = 0;
      pendingRangeBytes = 0;
    }
  }

  return {
    isMaster: false,
    variants: [],
    durationSec: Math.round(durationSec),
    exactDurationSec: durationSec,
    segmentCount,
    segments,
    exactBytes: allByteRange && segments.length > 0 ? totalByteRangeBytes : 0,
    drmProtected,
  };
}

async function headContentLength(url) {
  try {
    const res = await fetch(url, { method: "HEAD", credentials: "include" });
    if (res.ok) {
      const len = Number(res.headers.get("content-length")) || 0;
      if (len > 0) return len;
    }
  } catch (_) {}
  return 0;
}

// Estimate total bytes of a media playlist by (1) summing #EXT-X-BYTERANGE if present,
// (2) sampling 3 evenly spaced segments via HEAD to measure actual VBR bytes/sec,
// or (3) falling back to AVERAGE-BANDWIDTH / 0.85 * peak BANDWIDTH.
async function estimateMediaPlaylistSize(info, bitrateHint, sid) {
  if (info.exactBytes > 0) {
    return { sizeBytes: info.exactBytes, sizeEstimated: false };
  }

  const segs = info.segments || [];
  const totalDur = info.exactDurationSec || info.durationSec || 0;
  if (segs.length > 0 && totalDur > 0) {
    const indices = [...new Set([
      Math.floor(segs.length * 0.2),
      Math.floor(segs.length * 0.5),
      Math.floor(segs.length * 0.8),
    ])].filter((i) => i >= 0 && i < segs.length);

    const sampleSegs = indices.map((i) => segs[i]);
    if (sid) await addHeaderSessionHosts(sid, sampleSegs.map((s) => s.url));

    const lengths = await Promise.all(sampleSegs.map((s) => headContentLength(s.url)));
    let sampledBytes = 0;
    let sampledDur = 0;
    let sampledCount = 0;
    for (let i = 0; i < sampleSegs.length; i++) {
      if (lengths[i] > 0) {
        sampledBytes += lengths[i];
        sampledDur += sampleSegs[i].duration || 0;
        sampledCount++;
      }
    }
    if (sampledBytes > 0) {
      const est = sampledDur > 0
        ? Math.round((sampledBytes / sampledDur) * totalDur)
        : Math.round((sampledBytes / sampledCount) * segs.length);
      if (est > 0) return { sizeBytes: est, sizeEstimated: true };
    }
  }

  if (bitrateHint > 0 && totalDur > 0) {
    return { sizeBytes: Math.round((bitrateHint * totalDur) / 8), sizeEstimated: true };
  }
  return { sizeBytes: 0, sizeEstimated: true };
}

async function enrichDirectSize(tabId, itemId, url, reqHeaders) {
  let sid = null;
  try {
    sid = await openHeaderSession(reqHeaders, [url]);
    let sizeBytes = await headContentLength(url);
    if (!sizeBytes) {
      const res = await fetch(url, {
        method: "GET",
        headers: { Range: "bytes=0-0" },
        credentials: "include",
      });
      if (res.ok) {
        const cr = res.headers.get("content-range") || "";
        const m = cr.match(/\/(\d+)$/);
        sizeBytes = m ? Number(m[1]) || 0 : Number(res.headers.get("content-length")) || 0;
      }
    }
    if (!sizeBytes) return;

    const list = tabMedia[tabId];
    if (!list) return;
    const target = list.find((m) => m.id === itemId);
    if (!target || target.sizeBytes > 0) return;

    target.sizeBytes = sizeBytes;
    target.sizeEstimated = false;
    sortTabMedia(tabId);
    persistTabMedia();
    broadcastMediaUpdate(tabId);
  } catch (_) {
    // Non-fatal: item remains downloadable without a pre-fetched size
  } finally {
    if (sid) closeHeaderSession(sid);
  }
}

async function enrichHlsItem(tabId, itemId, url, reqHeaders) {
  let sid = null;
  try {
    // Same embed-only protection applies to the playlist probe, so replay player headers here too
    sid = await openHeaderSession(reqHeaders, [url]);
    const res = await fetch(url, { credentials: "include" });
    if (!res.ok) return;
    const text = await res.text();
    if (!text.includes("#EXTM3U")) return;

    const info = parseM3u8Text(text, url);
    const list = tabMedia[tabId];
    if (!list) return;
    const target = list.find((m) => m.id === itemId);
    if (!target) return;

    target.isMaster = info.isMaster;
    target.variants = info.variants;
    target.durationSec = info.durationSec;
    target.segmentCount = info.segmentCount;
    target.drmProtected = info.drmProtected;

    // Probe size accurately before downloading
    if (info.isMaster && info.variants.length > 0) {
      const top = info.variants[0];
      await addHeaderSessionHosts(sid, [top.url]);
      try {
        const vRes = await fetch(top.url, { credentials: "include" });
        if (vRes.ok) {
          const vText = await vRes.text();
          if (vText.includes("#EXTM3U")) {
            const vInfo = parseM3u8Text(vText, top.url);
            target.durationSec = vInfo.durationSec;
            target.segmentCount = vInfo.segmentCount;
            const topBitrate = top.avgBandwidth || (top.bandwidth ? Math.round(top.bandwidth * 0.85) : 0);
            const est = await estimateMediaPlaylistSize(vInfo, topBitrate, sid);
            top.sizeBytes = est.sizeBytes;
            top.sizeEstimated = est.sizeEstimated;
            top.sizeSampled = true;
            target.sizeBytes = est.sizeBytes;
            target.sizeEstimated = est.sizeEstimated;

            // Populate instant bitrate-based estimates for all other variants using exact duration
            const dur = vInfo.exactDurationSec || vInfo.durationSec || 0;
            for (let i = 1; i < info.variants.length; i++) {
              const v = info.variants[i];
              const bps = v.avgBandwidth || (v.bandwidth ? Math.round(v.bandwidth * 0.85) : 0);
              v.sizeBytes = bps > 0 && dur > 0 ? Math.round((bps * dur) / 8) : 0;
              v.sizeEstimated = true;
            }
          }
        }
      } catch (_) {}
    } else if (!info.isMaster) {
      const est = await estimateMediaPlaylistSize(info, 0, sid);
      target.sizeBytes = est.sizeBytes;
      target.sizeEstimated = est.sizeEstimated;
    }

    // If this is a master playlist, remove any duplicate child variant URLs already captured separately
    if (info.isMaster && info.variants.length > 0) {
      const childUrls = new Set(info.variants.map((v) => v.url));
      const childBases = new Set(info.variants.map((v) => cleanUrlBase(v.url)));
      tabMedia[tabId] = list.filter(
        (m) => m.id === itemId || (!childUrls.has(m.url) && !childBases.has(cleanUrlBase(m.url)))
      );
      sortTabMedia(tabId);
      updateBadge(tabId);
    }

    persistTabMedia();
    broadcastMediaUpdate(tabId);
  } catch (_) {
    // Keep the item listed with Copy URL/ffmpeg fallback
  } finally {
    if (sid) closeHeaderSession(sid);
  }
}

function rankMediaItem(m) {
  if (m.isDriveOriginal) return 100000;
  if (m.kind === "HLS" && m.isMaster && m.variants && m.variants.length > 0) {
    const top = m.variants[0];
    return 50000 + (top.height || 0) * 10 + Math.min(999, Math.round((top.bandwidth || 0) / 100000));
  }
  if (m.kind === "HLS") return 30000 + (m.segmentCount || 0);
  const muxBonus = m.muxed === false ? 0 : 10000;
  return muxBonus + (m.height || 0) * 10 + Math.min(999, Math.round((m.sizeBytes || 0) / (1024 * 1024)));
}

function sortTabMedia(tabId) {
  const list = tabMedia[tabId];
  if (!Array.isArray(list) || list.length < 2) return;
  list.sort((a, b) => rankMediaItem(b) - rankMediaItem(a) || (b.detectedAt || 0) - (a.detectedAt || 0));
}

function broadcastMediaUpdate(tabId) {
  chrome.runtime.sendMessage({ type: "MEDIA_UPDATED", tabId }, () => {
    void chrome.runtime.lastError;
  });
}

function broadcastDownloads() {
  chrome.runtime.sendMessage({ type: "DOWNLOADS_UPDATED", downloads: { ...activeDownloads } }, () => {
    void chrome.runtime.lastError;
  });
}

async function addMediaItem(tabId, item) {
  await ensureStateLoaded();
  if (!tabMedia[tabId]) tabMedia[tabId] = [];
  const list = tabMedia[tabId];

  // Skip if this URL or dedupeKey already exists, or is a child variant of an existing HLS master
  const itemBase = cleanUrlBase(item.url);
  for (const existing of list) {
    const same =
      existing.url === item.url ||
      (item.dedupeKey && existing.dedupeKey && existing.dedupeKey === item.dedupeKey);
    if (same) {
      let changed = false;
      // Always bump lastActiveAt so we know which video is actively streaming right now
      const prevActive = existing.lastActiveAt || 0;
      existing.lastActiveAt = Date.now();
      if (existing.lastActiveAt - prevActive > 2500) changed = true;

      if (item.sizeBytes > existing.sizeBytes) {
        existing.sizeBytes = item.sizeBytes;
        changed = true;
      }
      // If same assetId/mediaId reports a HIGHER resolution (ABR upshift on Facebook/Reddit),
      // upgrade the primary URL & qualityLabel so we always download the best quality!
      if (item.dedupeKey && item.url !== existing.url) {
        if ((item.height || 0) >= (existing.height || 0)) {
          existing.url = item.url;
          if (item.height > (existing.height || 0)) {
            existing.height = item.height;
            existing.qualityLabel = item.qualityLabel || existing.qualityLabel;
            existing.sizeBytes = 0; // re-probe size for higher resolution
            enrichDirectSize(tabId, existing.id, existing.url, existing.reqHeaders);
          }
          changed = true;
        }
      }
      // Headers observed on the wire beat headers inferred from the DOM
      if (item.headerSource === "captured" && existing.headerSource !== "captured") {
        existing.reqHeaders = item.reqHeaders;
        existing.headerSource = "captured";
        changed = true;
      }
      if (changed) {
        sortTabMedia(tabId);
        persistTabMedia();
        broadcastMediaUpdate(tabId);
      }
      return;
    }
    if (
      existing.variants &&
      existing.variants.some((v) => v.url === item.url || cleanUrlBase(v.url) === itemBase)
    ) {
      existing.lastActiveAt = Date.now();
      return;
    }
  }

  // Attach any previously captured paired audio track (e.g. Reddit/Facebook/Instagram DASH)
  if (item.pairKey && !item.audioUrl && tabAudio[tabId]) {
    const exactAudio = tabAudio[tabId][item.pairKey];
    const fallbackAudio = item.pairKey.startsWith("fb:") ? tabAudio[tabId]["fb:latest"] : null;
    const audioEntry = exactAudio || (fallbackAudio && Date.now() - fallbackAudio.seenAt < 15000 ? fallbackAudio : null);
    if (audioEntry) item.audioUrl = audioEntry.url;
  }

  if (!item.lastActiveAt) item.lastActiveAt = Date.now();
  list.unshift(item);
  sortTabMedia(tabId);
  if (list.length > MAX_ITEMS_PER_TAB) {
    list.length = MAX_ITEMS_PER_TAB;
  }

  persistTabMedia();
  updateBadge(tabId);
  broadcastMediaUpdate(tabId);

function parseIsoDurationSecBg(iso) {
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

function parseMpdSummary(xmlText) {
  const lower = xmlText.toLowerCase();
  const drmProtected =
    lower.includes("edef8ba9-79d6-4ace-a3c8-27dcd51d21ed") ||
    lower.includes("9a04f079-9840-4286-ab92-e65be0885f95");

  const durM = xmlText.match(/mediaPresentationDuration="([^"]+)"/i);
  const durationSec = durM ? Math.round(parseIsoDurationSecBg(durM[1])) : 0;

  const variants = [];
  let maxAudioBw = 0;
  const repRe = /<Representation\b([^>]*)>/gi;
  let m;
  while ((m = repRe.exec(xmlText)) !== null) {
    const attrs = m[1];
    const id = (attrs.match(/\bid="([^"]+)"/i) || [])[1] || "";
    const bw = Number((attrs.match(/\bbandwidth="(\d+)"/i) || [])[1]) || 0;
    const height = Number((attrs.match(/\bheight="(\d+)"/i) || [])[1]) || 0;
    const width = Number((attrs.match(/\bwidth="(\d+)"/i) || [])[1]) || 0;
    const mime = ((attrs.match(/\bmimeType="([^"]+)"/i) || [])[1] || "").toLowerCase();
    const isAudio = mime.startsWith("audio/") || (!height && !width && !mime.startsWith("video/"));
    if (isAudio) {
      if (bw > maxAudioBw) maxAudioBw = bw;
      continue;
    }
    const resPart = height ? `${height}p` : "";
    const bwPart = formatBitrate(bw);
    const label = [resPart, bwPart].filter(Boolean).join(" · ") || `Track ${variants.length + 1}`;
    variants.push({
      id,
      url: id, // repId selected in dropdown
      label,
      width,
      height,
      pixels: width * height,
      bandwidth: bw,
      sizeBytes: 0,
      sizeEstimated: true,
    });
  }

  variants.sort((a, b) => (b.height - a.height) || (b.pixels - a.pixels) || (b.bandwidth - a.bandwidth));
  for (const v of variants) {
    const totalBw = (v.bandwidth || 0) + maxAudioBw;
    if (totalBw > 0 && durationSec > 0) {
      v.sizeBytes = Math.round((totalBw * durationSec) / 8);
    }
  }

  return {
    drmProtected,
    durationSec,
    variants,
    sizeBytes: variants[0] ? variants[0].sizeBytes : 0,
    sizeEstimated: true,
  };
}

async function enrichDashItem(tabId, itemId, url, reqHeaders) {
  let sid = null;
  try {
    sid = await openHeaderSession(reqHeaders, [url]);
    const res = await fetch(url, { credentials: "include" });
    if (!res.ok) return;
    const text = await res.text();
    if (!text.includes("<MPD")) return;

    const info = parseMpdSummary(text);
    const list = tabMedia[tabId];
    if (!list) return;
    const target = list.find((m) => m.id === itemId);
    if (!target) return;

    target.drmProtected = info.drmProtected;
    target.durationSec = info.durationSec;
    target.variants = info.variants;
    target.isMaster = info.variants.length > 0;
    target.sizeBytes = info.sizeBytes;
    target.sizeEstimated = info.sizeEstimated;
    sortTabMedia(tabId);
    persistTabMedia();
    broadcastMediaUpdate(tabId);
  } catch (_) {
  } finally {
    if (sid) closeHeaderSession(sid);
  }
}

  if (item.kind === "HLS") {
    enrichHlsItem(tabId, item.id, item.url, item.reqHeaders);
  } else if (item.kind === "DASH") {
    enrichDashItem(tabId, item.id, item.url, item.reqHeaders);
  } else if (!item.sizeBytes || item.sizeBytes <= 0) {
    enrichDirectSize(tabId, item.id, item.url, item.reqHeaders);
  }
}

function findMediaItem(tabId, itemId) {
  const list = tabMedia[tabId];
  return (list && list.find((m) => m.id === itemId)) || null;
}

// ---------------------------------------------------------------------------
// Capture the exact Referer/Origin the embed player sends for each media request.
// Embed-only CDNs validate these; we replay them at download time (see netrules.js).
// "extraHeaders" is required for Chrome to expose Referer to webRequest.
// ---------------------------------------------------------------------------
const capturedReqHeaders = new Map(); // requestId -> { referer, origin }
const MAX_CAPTURED = 1000;
const CAPTURE_FILTER = { urls: ["<all_urls>"], types: ["media", "xmlhttprequest", "object", "other"] };

chrome.webRequest.onSendHeaders.addListener(
  (details) => {
    if (details.tabId < 0) return; // our own downloads run with tabId -1
    capturedReqHeaders.set(details.requestId, {
      referer: getHeader(details.requestHeaders, "referer"),
      origin: getHeader(details.requestHeaders, "origin"),
    });
    if (capturedReqHeaders.size > MAX_CAPTURED) {
      capturedReqHeaders.delete(capturedReqHeaders.keys().next().value);
    }
  },
  CAPTURE_FILTER,
  ["requestHeaders", "extraHeaders"]
);

const forgetCapturedHeaders = (details) => capturedReqHeaders.delete(details.requestId);
chrome.webRequest.onCompleted.addListener(forgetCapturedHeaders, CAPTURE_FILTER);
chrome.webRequest.onErrorOccurred.addListener(forgetCapturedHeaders, CAPTURE_FILTER);

// Fallback when the request headers were not observed (e.g. worker restarted mid-request).
// Under the default strict-origin-when-cross-origin policy a cross-origin player sends its origin.
function inferHeadersFromInitiator(initiator, url, type) {
  if (!initiator || initiator === "null" || !/^https?:\/\//i.test(initiator)) {
    return { referer: "", origin: "" };
  }
  let crossOrigin = true;
  try {
    crossOrigin = new URL(url).origin !== initiator;
  } catch (_) {}
  return {
    referer: `${initiator}/`,
    origin: type === "xmlhttprequest" && crossOrigin ? initiator : "",
  };
}

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0) return;
    if (details.statusCode < 200 || details.statusCode >= 400) return;
    if (details.url.startsWith("chrome-extension://") || details.url.startsWith("extension://")) return;

    const contentType = getHeader(details.responseHeaders, "content-type");
    const classified = classifyRequest(details.url, contentType, details.initiator);
    if (!classified) return;

    const captured = capturedReqHeaders.get(details.requestId);
    const reqHeaders = normalizeReqHeaders(
      captured || inferHeadersFromInitiator(details.initiator, details.url, details.type)
    );

    // Record audio-only DASH tracks (Reddit/Facebook/Instagram) and pair them with matching video items
    if (classified.isAudioOnly) {
      if (classified.pairKey) {
        if (!tabAudio[details.tabId]) tabAudio[details.tabId] = {};
        const audioUrl = classified.normalizedUrl || details.url;
        const entry = { url: audioUrl, reqHeaders, seenAt: Date.now() };
        tabAudio[details.tabId][classified.pairKey] = entry;
        if (classified.pairKey.startsWith("fb:")) {
          tabAudio[details.tabId]["fb:latest"] = entry;
        }
        const list = tabMedia[details.tabId];
        if (Array.isArray(list)) {
          let updated = false;
          for (const m of list) {
            const matchExact = m.pairKey === classified.pairKey;
            const matchFbFallback =
              classified.pairKey === "fb:latest" && m.pairKey && m.pairKey.startsWith("fb:") && !m.audioUrl;
            if ((matchExact || matchFbFallback) && m.audioUrl !== audioUrl) {
              m.audioUrl = audioUrl;
              updated = true;
            }
          }
          if (updated) {
            persistTabMedia();
            broadcastMediaUpdate(details.tabId);
          }
        }
      }
      return;
    }

    const sizeBytes = parseTotalSize(details.responseHeaders);
    // Filter out tiny direct video probes/segments (skip for MSE chunked streams like Google Drive/FB/Reddit)
    if (
      !classified.skipMinSize &&
      classified.kind !== "HLS" &&
      classified.kind !== "DASH" &&
      sizeBytes > 0 &&
      sizeBytes < MIN_DIRECT_VIDEO_BYTES
    ) {
      return;
    }

    const finalUrl = classified.normalizedUrl || details.url;

    const item = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      url: finalUrl,
      dedupeKey: classified.dedupeKey || "",
      pairKey: classified.pairKey || "",
      audioUrl: "",
      kind: classified.kind,
      ext: classified.ext,
      sizeBytes: classified.skipMinSize ? 0 : sizeBytes,
      nameHint: guessNameFromUrl(finalUrl),
      qualityLabel: classified.qualityLabel || "",
      height: classified.height || 0,
      muxed: classified.muxed !== false,
      isMaster: false,
      variants: [],
      durationSec: 0,
      segmentCount: 0,
      drmProtected: false,
      reqHeaders,
      headerSource: captured ? "captured" : "inferred",
      detectedAt: Date.now(),
    };

    addMediaItem(details.tabId, item);
  },
  { urls: ["<all_urls>"] },
  ["responseHeaders"]
);

// Clear tab media when navigating to a new page
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  if (changeInfo.url) {
    await ensureStateLoaded();
    probedDriveFiles.delete(tabId);
    delete tabAudio[tabId];
    if (tabMedia[tabId]) {
      delete tabMedia[tabId];
      persistTabMedia();
      updateBadge(tabId);
    }
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await ensureStateLoaded();
  probedDriveFiles.delete(tabId);
  delete tabAudio[tabId];
  if (tabMedia[tabId]) {
    delete tabMedia[tabId];
    persistTabMedia();
  }
});

// ---------------------------------------------------------------------------
// Google Drive original-file probe: when a Drive file page or embedded Drive
// iframe is detected, probe the direct download endpoint with a 1-byte Range
// request using the user's session cookies. If Drive allows download, this
// yields the untouched original resolution & bitrate; if view-only, we fall
// back silently to the sniffed videoplayback streams.
// ---------------------------------------------------------------------------
const probedDriveFiles = new Map(); // tabId -> Set<fileId>

function parseDispositionFilename(header) {
  if (!header) return "";
  const star = header.match(/filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i);
  if (star && star[1]) {
    try {
      return decodeURIComponent(star[1].trim().replace(/^"|"$/g, ""));
    } catch (_) {}
  }
  const plain = header.match(/filename\s*=\s*"?([^";\r\n]+)"?/i);
  return plain && plain[1] ? plain[1].trim() : "";
}

function parseDriveConfirmForm(html, fallbackAction) {
  // Google Drive serves an HTML virus-scan confirmation form for large (>100 MB) downloadable files
  const formMatch = html.match(/<form[^>]*id=["']download-form["'][^>]*>([\s\S]*?)<\/form>/i) ||
    html.match(/<form[^>]*action=["']([^"']*usercontent\.google\.com\/download[^"']*)["'][^>]*>([\s\S]*?)<\/form>/i);
  if (!formMatch) return "";

  const formTag = formMatch[0];
  const actionMatch = formTag.match(/action=["']([^"']+)["']/i);
  const action = (actionMatch ? actionMatch[1] : fallbackAction).replace(/&amp;/g, "&");
  const params = new URLSearchParams();
  const inputRe = /<input[^>]*>/gi;
  let m;
  while ((m = inputRe.exec(formTag)) !== null) {
    const tag = m[0];
    const nameM = tag.match(/\bname=["']([^"']+)["']/i);
    const valM = tag.match(/\bvalue=["']([^"']*)["']/i);
    if (nameM && valM) {
      params.set(nameM[1], valM[1].replace(/&amp;/g, "&"));
    }
  }
  if (!params.has("id")) return "";
  try {
    const u = new URL(action);
    for (const [k, v] of params.entries()) u.searchParams.set(k, v);
    return u.href;
  } catch (_) {
    return "";
  }
}

async function probeDriveUrl(url) {
  // Abort right after headers arrive so we never pull the whole video during probing
  const ctrl = new AbortController();
  try {
    const res = await fetch(url, {
      method: "GET",
      credentials: "include",
      redirect: "follow",
      signal: ctrl.signal,
    });
    const ct = (res.headers.get("content-type") || "").toLowerCase().split(";")[0].trim();
    const disp = res.headers.get("content-disposition") || "";
    const contentLength = Number(res.headers.get("content-length")) || 0;
    const finalUrl = res.url || url;

    if (res.ok && ct.startsWith("text/html")) {
      const html = await res.text();
      return { ok: true, isHtml: true, html, finalUrl, ct, disp, contentLength };
    }
    ctrl.abort();
    return { ok: res.ok, status: res.status, isHtml: false, html: "", finalUrl, ct, disp, contentLength };
  } catch (err) {
    return { ok: false, error: err };
  }
}

async function probeGoogleDriveFile(tabId, fileInfo) {
  const fileId = fileInfo && fileInfo.fileId;
  if (!fileId) return;
  const authuser = fileInfo.authuser != null && fileInfo.authuser !== "" ? String(fileInfo.authuser) : "";
  const resourcekey = fileInfo.resourcekey || "";
  const titleHint = fileInfo.titleHint || "";

  let seen = probedDriveFiles.get(tabId);
  if (!seen) {
    seen = new Set();
    probedDriveFiles.set(tabId, seen);
  }
  const cacheKey = `${fileId}:${authuser}`;
  if (seen.has(cacheKey)) return;
  seen.add(cacheKey);

  const buildUrl = (base) => {
    const u = new URL(base);
    u.searchParams.set("id", fileId);
    u.searchParams.set("export", "download");
    u.searchParams.set("confirm", "t");
    if (authuser) u.searchParams.set("authuser", authuser);
    if (resourcekey) u.searchParams.set("resourcekey", resourcekey);
    return u.href;
  };

  let targetUrl = buildUrl("https://drive.usercontent.google.com/download");
  let probe = await probeDriveUrl(targetUrl);

  // If Google returned the large-file virus-scan HTML page, extract the confirmed download URL
  if (probe.ok && probe.isHtml && probe.html) {
    const confirmedUrl = parseDriveConfirmForm(probe.html, "https://drive.usercontent.google.com/download");
    if (confirmedUrl) {
      targetUrl = confirmedUrl;
      probe = await probeDriveUrl(targetUrl);
    }
  }

  // Fallback to drive.google.com/uc (handles some workspace / authuser redirects)
  if (!probe.ok || probe.isHtml) {
    const ucUrl = buildUrl("https://drive.google.com/uc");
    const ucProbe = await probeDriveUrl(ucUrl);
    if (ucProbe.ok && ucProbe.isHtml && ucProbe.html) {
      const confirmedUrl = parseDriveConfirmForm(ucProbe.html, "https://drive.usercontent.google.com/download");
      if (confirmedUrl) {
        targetUrl = confirmedUrl;
        probe = await probeDriveUrl(targetUrl);
      }
    } else if (ucProbe.ok && !ucProbe.isHtml) {
      targetUrl = ucProbe.finalUrl || ucUrl;
      probe = ucProbe;
    }
  }

  if (!probe.ok || probe.isHtml || !probe.ct) {
    // Allow re-probing on refresh if the user just signed in or switched accounts
    seen.delete(cacheKey);
    return;
  }

  const dispName = parseDispositionFilename(probe.disp);
  const rawName = dispName || titleHint || "";
  const VIDEO_EXT_RE = /\.(mp4|webm|mov|m4v|mkv|avi|flv|wmv|ts|ogv|3gp)$/i;
  const isVideoMime = probe.ct.startsWith("video/");
  const isOctetVideo =
    (probe.ct === "application/octet-stream" || probe.ct === "binary/octet-stream") &&
    VIDEO_EXT_RE.test(rawName);

  // Strictly only accept actual videos (never PDFs, docs, images, or archives on Google Drive!)
  if (!isVideoMime && !isOctetVideo) {
    return;
  }

  const extMatch = rawName.match(/\.(mp4|webm|mov|m4v|mkv)$/i);
  let ext = extMatch ? extMatch[1].toLowerCase() : "mp4";
  if (!extMatch) {
    if (probe.ct === "video/webm") ext = "webm";
    else if (probe.ct === "video/quicktime") ext = "mov";
    else if (probe.ct === "video/x-matroska") ext = "mkv";
  }

  const cleanHint = rawName.replace(/\.(mp4|webm|mov|m4v|mkv)$/i, "").trim();

  await addMediaItem(tabId, {
    id: `gdrive-${fileId}`,
    url: probe.finalUrl || targetUrl,
    dedupeKey: `gdrive:${fileId}`,
    kind: ext === "webm" ? "WEBM" : ext === "mov" ? "MOV" : "MP4",
    ext,
    sizeBytes: probe.contentLength,
    nameHint: cleanHint || "Google Drive Video",
    qualityLabel: "Original",
    height: 9999,
    muxed: true,
    isDriveOriginal: true,
    isMaster: false,
    variants: [],
    durationSec: 0,
    segmentCount: 0,
    drmProtected: false,
    // Plain Drive navigation Referer with NO Origin header so Drive doesn't reject as cross-origin
    reqHeaders: { referer: "https://drive.google.com/", origin: "" },
    headerSource: "inferred",
    detectedAt: Date.now(),
  });
}

// Offscreen document helper for parallel HLS fetching & Blob URL creation
let creatingOffscreen = null;
async function ensureOffscreenDocument() {
  const offscreenUrl = chrome.runtime.getURL("offscreen.html");
  if (chrome.runtime.getContexts) {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
      documentUrls: [offscreenUrl],
    });
    if (contexts.length > 0) return;
  }

  if (creatingOffscreen) {
    await creatingOffscreen;
    return;
  }

  creatingOffscreen = chrome.offscreen.createDocument({
    url: "offscreen.html",
    reasons: ["BLOBS"],
    justification: "Download and stitch HLS video segments into a local Blob URL for saving.",
  });

  try {
    await creatingOffscreen;
  } finally {
    creatingOffscreen = null;
  }
}

const WINDOWS_RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

function sanitizeFilename(raw, ext) {
  let base = (raw || "video")
    .replace(/\.(mp4|webm|mov|m4v|mkv|ts|m3u8|mpd)$/i, "")
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, "")
    .replace(/\s+/g, " ")
    .replace(/^[\s.]+|[\s.]+$/g, "")
    .slice(0, 120);
  if (!base || WINDOWS_RESERVED_NAMES.test(base)) {
    base = base ? `${base}_video` : "video";
  }
  const safeExt = (ext || "mp4").replace(/[^a-z0-9]/gi, "").toLowerCase() || "mp4";
  return `${base}.${safeExt}`;
}

// ---------------------------------------------------------------------------
// Enforce the user's chosen filename via onDeterminingFilename.
// Chromium/Edge can otherwise ignore the `filename` passed to downloads.download()
// for blob: URLs (saving a UUID) or override it with a server Content-Disposition.
// ---------------------------------------------------------------------------
const desiredFilenamesById = new Map(); // downloadId -> filename
const desiredFilenamesByUrl = new Map(); // url -> filename
const blobUrlsByDownloadId = new Map(); // downloadId -> blobUrl (revoked as soon as download ends)

chrome.downloads.onDeterminingFilename.addListener((downloadItem, suggest) => {
  if (downloadItem.byExtensionId !== chrome.runtime.id) return;
  const desired =
    desiredFilenamesById.get(downloadItem.id) ||
    desiredFilenamesByUrl.get(downloadItem.url) ||
    desiredFilenamesByUrl.get(downloadItem.finalUrl);
  if (desired) {
    suggest({ filename: desired, conflictAction: "uniquify" });
  }
});

function startTrackedBrowserDownload(url, filename, callback) {
  desiredFilenamesByUrl.set(url, filename);
  chrome.downloads.download(
    { url, filename, conflictAction: "uniquify", saveAs: false },
    (downloadId) => {
      const errMsg = chrome.runtime.lastError && chrome.runtime.lastError.message;
      if (downloadId && !errMsg) {
        desiredFilenamesById.set(downloadId, filename);
      } else {
        desiredFilenamesByUrl.delete(url);
      }
      if (callback) callback(downloadId, errMsg);
    }
  );
}

// ---------------------------------------------------------------------------
// Direct (MP4/WebM) downloads: chrome.downloads is preferred (streams to disk, resumable).
// If the server still answers 401/403, retry once through the offscreen document, where
// fetch() is guaranteed to pass through our header rules, then save the result as a Blob.
// Records live in storage.session so a service-worker restart mid-download is harmless.
// ---------------------------------------------------------------------------
const AUTH_FAILURES = new Set(["SERVER_FORBIDDEN", "SERVER_UNAUTHORIZED"]);
let directDownloads = null; // { [downloadId]: rec }

async function loadDirectDownloads() {
  if (directDownloads) return;
  try {
    const res = await chrome.storage.session.get(["directDownloads"]);
    directDownloads = (res && res.directDownloads) || {};
  } catch (_) {
    directDownloads = {};
  }
}

function persistDirectDownloads() {
  chrome.storage.session.set({ directDownloads }).catch(() => {});
}

async function trackDirectDownload(downloadId, rec) {
  await loadDirectDownloads();
  directDownloads[downloadId] = rec;
  persistDirectDownloads();
  // The download may already have finished/failed before we started tracking it
  try {
    const [dl] = await chrome.downloads.search({ id: downloadId });
    if (dl && (dl.state === "complete" || dl.state === "interrupted")) {
      await handleDirectDownloadEnd(downloadId, dl.state, dl.error || "");
    }
  } catch (_) {}
}

async function handleDirectDownloadEnd(downloadId, state, error) {
  await loadDirectDownloads();
  const rec = directDownloads[downloadId];
  if (!rec) return; // not ours, or already handled (idempotent)
  delete directDownloads[downloadId];
  persistDirectDownloads();

  if (state === "interrupted" && AUTH_FAILURES.has(error)) {
    chrome.downloads.erase({ id: downloadId }).catch(() => {}); // drop the failed shelf entry
    await startDirectFallback(rec);
    return;
  }
  await closeHeaderSession(rec.sid);
}

async function startDirectFallback(rec) {
  const id = rec.itemId || `direct-${Date.now()}`;
  try {
    await ensureOffscreenDocument();
  } catch (err) {
    await closeHeaderSession(rec.sid);
    chrome.runtime.sendMessage(
      { type: "DOWNLOAD_FINISHED", id, ok: false, error: "Server returned 403 and the fallback could not start." },
      () => void chrome.runtime.lastError
    );
    return;
  }
  activeDownloads[id] = {
    id,
    tabId: rec.tabId,
    filename: rec.baseName,
    status: "Retrying with player headers...",
    percent: 0,
    done: 0,
    total: 0,
    error: "",
    sid: rec.sid,
  };
  broadcastDownloads();
  chrome.runtime.sendMessage(
    {
      type: "OFFSCREEN_START_DIRECT",
      id,
      url: rec.url,
      filename: rec.baseName,
      ext: rec.ext,
      sid: rec.sid,
    },
    () => void chrome.runtime.lastError
  );
}

chrome.downloads.onChanged.addListener((delta) => {
  if (!delta || !delta.state) return;
  const state = delta.state.current;
  if (state !== "complete" && state !== "interrupted") return;
  (async () => {
    desiredFilenamesById.delete(delta.id);
    const blobToRevoke = blobUrlsByDownloadId.get(delta.id);
    if (blobToRevoke) {
      blobUrlsByDownloadId.delete(delta.id);
      chrome.runtime.sendMessage({ type: "OFFSCREEN_REVOKE_URL", blobUrl: blobToRevoke }, () => {
        void chrome.runtime.lastError;
      });
    }
    let error = delta.error && delta.error.current ? delta.error.current : "";
    try {
      const [dl] = await chrome.downloads.search({ id: delta.id });
      if (dl) {
        if (dl.url) desiredFilenamesByUrl.delete(dl.url);
        if (dl.finalUrl) desiredFilenamesByUrl.delete(dl.finalUrl);
        if (state === "interrupted" && !error) error = dl.error || "";
      }
    } catch (_) {}
    await handleDirectDownloadEnd(delta.id, state, error);
  })();
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || !msg.type) return;

  if (msg.type === "GET_TAB_MEDIA") {
    (async () => {
      await ensureStateLoaded();
      sendResponse({
        items: tabMedia[msg.tabId] || [],
        downloads: { ...activeDownloads },
      });
    })();
    return true;
  }

  if (msg.type === "CHECK_UPDATE") {
    checkForGithubUpdate(Boolean(msg.force)).then(
      (info) => sendResponse(info),
      () => sendResponse({ hasUpdate: false })
    );
    return true;
  }

  if (msg.type === "CLEAR_TAB_MEDIA") {
    (async () => {
      await ensureStateLoaded();
      probedDriveFiles.delete(msg.tabId);
      delete tabAudio[msg.tabId];
      delete tabMedia[msg.tabId];
      persistTabMedia();
      updateBadge(msg.tabId);
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.type === "ADD_DRIVE_FILES" && Array.isArray(msg.files)) {
    (async () => {
      await ensureStateLoaded();
      await Promise.all(
        msg.files.map((f) => (f && f.fileId ? probeGoogleDriveFile(msg.tabId, f) : null))
      );
      sendResponse({ items: tabMedia[msg.tabId] || [] });
    })();
    return true;
  }

  if (msg.type === "ADD_DOM_MEDIA" && Array.isArray(msg.items)) {
    (async () => {
      for (const raw of msg.items) {
        if (!raw || !raw.url || !/^https?:\/\//i.test(raw.url)) continue;
        const classified = classifyRequest(raw.url, raw.mime || "video/mp4") || { kind: "MP4", ext: "mp4" };
        await addMediaItem(msg.tabId, {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          url: raw.url,
          kind: classified.kind,
          ext: classified.ext,
          sizeBytes: 0,
          nameHint: guessNameFromUrl(raw.url),
          isMaster: false,
          variants: [],
          durationSec: 0,
          segmentCount: 0,
          drmProtected: false,
          reqHeaders: normalizeReqHeaders(raw.reqHeaders),
          headerSource: "inferred",
          detectedAt: Date.now(),
        });
      }
      sendResponse({ items: tabMedia[msg.tabId] || [] });
    })();
    return true;
  }

  if (msg.type === "DOWNLOAD_DIRECT") {
    (async () => {
      await ensureStateLoaded();
      const item = findMediaItem(msg.tabId, msg.itemId);
      const filename = sanitizeFilename(msg.filename, msg.ext || "mp4");

      // If this video has a paired separate audio track (Facebook, Instagram, Reddit DASH),
      // download both in offscreen.js and mux them losslessly into ONE playable MP4 with sound!
      const pairedAudio = item && item.audioUrl;
      if (pairedAudio) {
        let sid = null;
        try {
          await ensureOffscreenDocument();
          sid = await openHeaderSession(item.reqHeaders, [msg.url, pairedAudio]);
          const downloadId = msg.itemId || `mux-${Date.now()}`;
          activeDownloads[downloadId] = {
            id: downloadId,
            tabId: msg.tabId,
            filename: msg.filename || "video",
            status: "Downloading video & audio...",
            percent: 0,
            done: 0,
            total: 0,
            error: "",
            sid,
          };
          broadcastDownloads();
          chrome.runtime.sendMessage(
            {
              type: "OFFSCREEN_START_MUXED",
              id: downloadId,
              videoUrl: msg.url,
              audioUrl: pairedAudio,
              filename: msg.filename || "video",
              sid,
            },
            () => void chrome.runtime.lastError
          );
          sendResponse({ ok: true, muxed: true, id: downloadId, filename });
        } catch (err) {
          if (sid) closeHeaderSession(sid);
          sendResponse({ ok: false, error: err && err.message ? err.message : String(err) });
        }
        return;
      }

      const sid = await openHeaderSession(item && item.reqHeaders, [msg.url]);
      const rec = {
        sid,
        url: msg.url,
        baseName: msg.filename || "video",
        ext: msg.ext || "mp4",
        tabId: msg.tabId,
        itemId: msg.itemId || "",
      };

      startTrackedBrowserDownload(msg.url, filename, async (downloadId, errMsg) => {
        if (errMsg || !downloadId) {
          if (/SERVER_(FORBIDDEN|UNAUTHORIZED)/i.test(errMsg || "")) {
            // Rejected before a download item existed: go straight to the offscreen path
            await startDirectFallback(rec);
            sendResponse({ ok: true, fallback: true, filename });
            return;
          }
          await closeHeaderSession(sid);
          sendResponse({ ok: false, error: errMsg || "Download failed" });
          return;
        }
        await trackDirectDownload(downloadId, rec);
        sendResponse({ ok: true, downloadId, filename });
      });
    })();
    return true;
  }

  if (msg.type === "ESTIMATE_VARIANT_SIZE") {
    (async () => {
      await ensureStateLoaded();
      const item = findMediaItem(msg.tabId, msg.itemId);
      const variant = item && Array.isArray(item.variants)
        ? item.variants.find((v) => v.url === msg.variantUrl)
        : null;
      if (!item || !variant) {
        sendResponse({ ok: false });
        return;
      }
      if (variant.sizeSampled) {
        sendResponse({ ok: true, sizeBytes: variant.sizeBytes || 0, sizeEstimated: Boolean(variant.sizeEstimated) });
        return;
      }
      let sid = null;
      try {
        sid = await openHeaderSession(item.reqHeaders, [variant.url]);
        const res = await fetch(variant.url, { credentials: "include" });
        if (!res.ok) {
          sendResponse({ ok: false });
          return;
        }
        const text = await res.text();
        if (!text.includes("#EXTM3U")) {
          sendResponse({ ok: false });
          return;
        }
        const vInfo = parseM3u8Text(text, variant.url);
        const bps = variant.avgBandwidth || (variant.bandwidth ? Math.round(variant.bandwidth * 0.85) : 0);
        const est = await estimateMediaPlaylistSize(vInfo, bps, sid);
        variant.sizeBytes = est.sizeBytes;
        variant.sizeEstimated = est.sizeEstimated;
        variant.sizeSampled = true;
        persistTabMedia();
        sendResponse({ ok: true, sizeBytes: est.sizeBytes, sizeEstimated: est.sizeEstimated });
      } catch (_) {
        sendResponse({ ok: false });
      } finally {
        if (sid) closeHeaderSession(sid);
      }
    })();
    return true;
  }

  if (msg.type === "HEADER_SESSION_ADD_HOSTS") {
    addHeaderSessionHosts(msg.sid, Array.isArray(msg.urls) ? msg.urls : []).then(
      () => sendResponse({ ok: true }),
      () => sendResponse({ ok: false })
    );
    return true;
  }

  if (msg.type === "DOWNLOAD_DASH") {
    (async () => {
      let sid = null;
      try {
        await ensureStateLoaded();
        await ensureOffscreenDocument();
        const item = findMediaItem(msg.tabId, msg.itemId);
        sid = await openHeaderSession(item && item.reqHeaders, [msg.url]);
        const downloadId = msg.itemId || `dash-${Date.now()}`;
        activeDownloads[downloadId] = {
          id: downloadId,
          tabId: msg.tabId,
          filename: msg.filename || "video",
          status: "Fetching DASH manifest...",
          percent: 0,
          done: 0,
          total: 0,
          error: "",
          sid,
        };
        broadcastDownloads();

        chrome.runtime.sendMessage(
          {
            type: "OFFSCREEN_START_DASH",
            id: downloadId,
            url: msg.url,
            repId: msg.repId || "",
            filename: msg.filename || "video",
            sid,
          },
          () => void chrome.runtime.lastError
        );
        sendResponse({ ok: true, id: downloadId });
      } catch (err) {
        if (sid) closeHeaderSession(sid);
        sendResponse({ ok: false, error: err && err.message ? err.message : String(err) });
      }
    })();
    return true;
  }

  if (msg.type === "DOWNLOAD_HLS") {
    (async () => {
      let sid = null;
      try {
        await ensureStateLoaded();
        await ensureOffscreenDocument();
        const item = findMediaItem(msg.tabId, msg.itemId);
        sid = await openHeaderSession(item && item.reqHeaders, [msg.url]);
        const downloadId = msg.itemId || `hls-${Date.now()}`;
        activeDownloads[downloadId] = {
          id: downloadId,
          tabId: msg.tabId,
          filename: msg.filename || "video",
          status: "Fetching playlist...",
          percent: 0,
          done: 0,
          total: 0,
          error: "",
          sid,
        };
        broadcastDownloads();

        chrome.runtime.sendMessage(
          {
            type: "OFFSCREEN_START_HLS",
            id: downloadId,
            url: msg.url,
            filename: msg.filename || "video",
            sid,
          },
          () => {
            void chrome.runtime.lastError;
          }
        );
        sendResponse({ ok: true, id: downloadId });
      } catch (err) {
        if (sid) closeHeaderSession(sid);
        sendResponse({ ok: false, error: err && err.message ? err.message : String(err) });
      }
    })();
    return true;
  }

  if (msg.type === "CANCEL_DOWNLOAD") {
    chrome.runtime.sendMessage({ type: "OFFSCREEN_CANCEL", id: msg.id }, () => {
      void chrome.runtime.lastError;
    });
    if (activeDownloads[msg.id]) {
      activeDownloads[msg.id].status = "Cancelling...";
      broadcastDownloads();
    }
    sendResponse({ ok: true });
    return;
  }

  if (msg.type === "OFFSCREEN_PROGRESS") {
    if (activeDownloads[msg.id]) {
      activeDownloads[msg.id] = {
        ...activeDownloads[msg.id],
        status: msg.status,
        percent: msg.percent,
        done: msg.done,
        total: msg.total,
      };
      broadcastDownloads();
    }
    return;
  }

  if (msg.type === "OFFSCREEN_COMPLETE") {
    const info = activeDownloads[msg.id];
    closeHeaderSession(msg.sid || (info && info.sid));
    const finalName = sanitizeFilename(msg.filename || (info && info.filename) || "video", msg.ext || "ts");
    startTrackedBrowserDownload(msg.blobUrl, finalName, (downloadId) => {
      if (downloadId) {
        blobUrlsByDownloadId.set(downloadId, msg.blobUrl);
      }
      // Safety net in case the download event is missed; normal path revokes immediately on completion
      setTimeout(() => {
        if (downloadId && !blobUrlsByDownloadId.has(downloadId)) return;
        if (downloadId) blobUrlsByDownloadId.delete(downloadId);
        chrome.runtime.sendMessage({ type: "OFFSCREEN_REVOKE_URL", blobUrl: msg.blobUrl }, () => {
          void chrome.runtime.lastError;
        });
      }, 60000);
    });
    delete activeDownloads[msg.id];
    broadcastDownloads();
    chrome.runtime.sendMessage(
      { type: "DOWNLOAD_FINISHED", id: msg.id, ok: true, filename: finalName, savedBytes: msg.savedBytes || 0 },
      () => {
        void chrome.runtime.lastError;
      }
    );
    return;
  }

  if (msg.type === "OFFSCREEN_FAILED") {
    const info = activeDownloads[msg.id];
    closeHeaderSession(msg.sid || (info && info.sid));
    delete activeDownloads[msg.id];
    broadcastDownloads();
    chrome.runtime.sendMessage(
      {
        type: "DOWNLOAD_FINISHED",
        id: msg.id,
        ok: false,
        cancelled: Boolean(msg.cancelled),
        error: msg.error || "HLS download failed",
      },
      () => {
        void chrome.runtime.lastError;
      }
    );
  }
});

// ---------------------------------------------------------------------------
// Unpacked build update notifier (checks GitHub Releases at most once / 24h)
// ---------------------------------------------------------------------------
const GITHUB_LATEST_RELEASE_API = "https://api.github.com/repos/MarwanSakr57/video-downloader/releases/latest";
const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

function isNewerVersion(latest, current) {
  const a = String(latest || "").replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
  const b = String(current || "").replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const x = a[i] || 0;
    const y = b[i] || 0;
    if (x > y) return true;
    if (x < y) return false;
  }
  return false;
}

async function checkForGithubUpdate(force = false) {
  const currentVersion = chrome.runtime.getManifest().version || "0.0.0";
  let cached = null;
  try {
    const res = await chrome.storage.local.get(["updateCheckCache"]);
    cached = res && res.updateCheckCache ? res.updateCheckCache : null;
  } catch (_) {}

  if (!force && cached && Date.now() - (cached.checkedAt || 0) < UPDATE_CHECK_INTERVAL_MS) {
    return {
      hasUpdate: isNewerVersion(cached.latestVersion, currentVersion),
      currentVersion,
      latestVersion: cached.latestVersion || currentVersion,
      releaseUrl: cached.releaseUrl || "",
      zipUrl: cached.zipUrl || "",
    };
  }

  try {
    const res = await fetch(GITHUB_LATEST_RELEASE_API, {
      headers: { Accept: "application/vnd.github+json" },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const latestVersion = String(data.tag_name || "").replace(/^v/i, "").trim();
    const releaseUrl = data.html_url || "https://github.com/MarwanSakr57/video-downloader/releases/latest";
    const zipAsset = Array.isArray(data.assets)
      ? data.assets.find((a) => a && typeof a.browser_download_url === "string" && a.name && a.name.endsWith(".zip"))
      : null;
    const zipUrl = zipAsset ? zipAsset.browser_download_url : releaseUrl;

    const record = { checkedAt: Date.now(), latestVersion, releaseUrl, zipUrl };
    chrome.storage.local.set({ updateCheckCache: record }).catch(() => {});

    return {
      hasUpdate: isNewerVersion(latestVersion, currentVersion),
      currentVersion,
      latestVersion: latestVersion || currentVersion,
      releaseUrl,
      zipUrl,
    };
  } catch (_) {
    // Offline or rate-limited: fall back to cached result if any
    return {
      hasUpdate: cached ? isNewerVersion(cached.latestVersion, currentVersion) : false,
      currentVersion,
      latestVersion: (cached && cached.latestVersion) || currentVersion,
      releaseUrl: (cached && cached.releaseUrl) || "",
      zipUrl: (cached && cached.zipUrl) || "",
    };
  }
}

// ---------------------------------------------------------------------------
// Keyboard shortcut (Alt+V): quick-download the active / top video on the tab
// ---------------------------------------------------------------------------
chrome.commands.onCommand.addListener(async (command) => {
  if (command !== "quick-download-video") return;
  await ensureStateLoaded();
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id) return;

  const list = (tabMedia[tab.id] || []).filter((m) => !m.drmProtected);
  if (list.length === 0) {
    chrome.action.setBadgeText({ tabId: tab.id, text: "0" }).catch(() => {});
    setTimeout(() => updateBadge(tab.id), 1400);
    return;
  }

  // Try matching the exact <video> currently visible & playing on screen first (fixes TikTok preloading!)
  let item = null;
  let domNameHint = "";
  try {
    const isTikTok = /tiktok\.com/i.test(tab.url || "");
    const res = await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: !isTikTok },
      world: isTikTok ? "MAIN" : "ISOLATED",
      func: () => {
        let bestV = null;
        let bestScore = -1;
        for (const v of document.querySelectorAll("video")) {
          const r = v.getBoundingClientRect();
          const visW = Math.max(0, Math.min(r.right, window.innerWidth) - Math.max(r.left, 0));
          const visH = Math.max(0, Math.min(r.bottom, window.innerHeight) - Math.max(r.top, 0));
          const area = visW * visH;
          if (area < 10000) continue;
          const playing = !v.paused && !v.ended && v.readyState >= 2;
          const dist = Math.abs((r.top + r.bottom) / 2 - window.innerHeight / 2);
          const score = (playing ? 1e9 : 0) + area + Math.max(0, 500000 - dist * 500);
          if (score > bestScore) {
            bestScore = score;
            bestV = v;
          }
        }
        if (!bestV) return null;
        const urls = [];
        const addUrl = (u) => {
          if (typeof u === "string" && /^https?:\/\//i.test(u) && !urls.includes(u)) urls.push(u);
        };
        addUrl(bestV.currentSrc || bestV.src);
        for (const s of bestV.querySelectorAll("source")) addUrl(s.src);

        let videoId = "";
        let author = "";
        let desc = "";
        if (/tiktok\.com$/i.test(location.hostname)) {
          const inspect = (obj) => {
            if (!obj || typeof obj !== "object") return false;
            const it = obj.itemStruct || obj.item || obj.aweme || obj.data || obj;
            if (!it || typeof it !== "object") return false;
            const vid = it.video || (it.videoData && it.videoData.video);
            if (vid && typeof vid === "object") {
              addUrl(vid.playAddr);
              addUrl(vid.downloadAddr);
              if (Array.isArray(vid.playAddr)) vid.playAddr.forEach(addUrl);
              if (vid.PlayAddr && Array.isArray(vid.PlayAddr.UrlList)) vid.PlayAddr.UrlList.forEach(addUrl);
              if (Array.isArray(vid.bitrateInfo)) {
                for (const b of vid.bitrateInfo) {
                  if (b && b.PlayAddr && Array.isArray(b.PlayAddr.UrlList)) b.PlayAddr.UrlList.forEach(addUrl);
                }
              }
            }
            if (typeof it.id === "string" && /^\d{10,}$/.test(it.id) && !videoId) videoId = it.id;
            if (it.author && typeof it.author === "object" && !author) author = it.author.uniqueId || it.author.nickname || "";
            if (typeof it.desc === "string" && it.desc.trim() && !desc) desc = it.desc.trim();
            return urls.length > 0 && Boolean(author);
          };
          let el = bestV;
          for (let d = 0; d < 14 && el; d++, el = el.parentElement) {
            if (el.id && !videoId) {
              const m = el.id.match(/xgwrapper-\d+-(\d{10,})/);
              if (m) videoId = m[1];
            }
            const fk = Object.keys(el).find(
              (k) => k.startsWith("__reactFiber$") || k.startsWith("__reactProps$") || k.startsWith("__reactInternalInstance$")
            );
            if (!fk) continue;
            let node = el[fk];
            for (let h = 0; h < 30 && node; h++, node = node.return) {
              const p = node.memoizedProps || node;
              if (p && typeof p === "object") {
                if (inspect(p)) break;
                for (const k of ["data", "item", "itemInfo", "videoData", "aweme", "props"]) {
                  if (p[k] && inspect(p[k])) break;
                }
              }
              if (urls.length > 0 && author) break;
            }
            if (urls.length > 0 && author) break;
          }
        }
        return { urls, videoId, author, desc, score: bestScore };
      },
    });
    const bestDom = (res || [])
      .map((e) => e && e.result)
      .filter(Boolean)
      .sort((a, b) => b.score - a.score)[0];
    if (bestDom) {
      const a = String(bestDom.author || "").replace(/^@+/, "").trim();
      const d = String(bestDom.desc || "").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
      if (a && d && /[\p{L}\p{N}]{2,}/u.test(d)) domNameHint = `${a.slice(0, 28)} - ${d}`.slice(0, 85).trim();
      else if (a) domNameHint = a.slice(0, 60).trim();
      else if (d) domNameHint = d.slice(0, 80).trim();

      if (bestDom.urls && bestDom.urls.length > 0) {
        const urlPath = (u) => { try { return new URL(u).pathname; } catch (_) { return ""; } };
        const exactSet = new Set(bestDom.urls);
        const baseSet = new Set(bestDom.urls.map(cleanUrlBase));
        const pathSet = new Set(bestDom.urls.map(urlPath).filter((p) => p.length > 20));
        item =
          list.find((m) => exactSet.has(m.url)) ||
          list.find((m) => baseSet.has(cleanUrlBase(m.url))) ||
          list.find((m) => pathSet.has(urlPath(m.url))) ||
          null;
      }
      if (!item && bestDom.videoId) {
        item = list.find((m) => m.url && m.url.includes(bestDom.videoId)) || null;
      }
    }
  } catch (_) {}

  // Fallback to most recently active video (for MSE blob: players)
  if (!item) {
    const now = Date.now();
    const recent = list.filter((m) => now - (m.lastActiveAt || m.detectedAt || 0) < 90000);
    item = (recent.length > 0 ? recent : list).reduce((best, cur) =>
      (cur.lastActiveAt || cur.detectedAt || 0) > (best.lastActiveAt || best.detectedAt || 0) ? cur : best
    );
  }

  const rawTitle = (tab.title || "")
    .replace(/^\(\d+\)\s*/, "")
    .replace(/\s*-\s*Google Drive$/i, "")
    .replace(/\s*\|\s*Facebook$/i, "")
    .trim();
  const baseName =
    domNameHint ||
    item.nameHint ||
    (rawTitle && !/^(facebook|instagram|reddit|x|tiktok(\s*[-–—|•·]\s*.*)?|snapchat)$/i.test(rawTitle) ? rawTitle : "video");

  chrome.action.setBadgeText({ tabId: tab.id, text: "↓" }).catch(() => {});
  setTimeout(() => updateBadge(tab.id), 1800);

  if (item.kind === "HLS") {
    const targetUrl = item.variants && item.variants[0] ? item.variants[0].url : item.url;
    let sid = null;
    try {
      await ensureOffscreenDocument();
      sid = await openHeaderSession(item.reqHeaders, [targetUrl]);
      activeDownloads[item.id] = {
        id: item.id, tabId: tab.id, filename: baseName,
        status: "Fetching playlist...", percent: 0, done: 0, total: 0, error: "", sid,
      };
      broadcastDownloads();
      chrome.runtime.sendMessage(
        { type: "OFFSCREEN_START_HLS", id: item.id, url: targetUrl, filename: baseName, sid },
        () => void chrome.runtime.lastError
      );
    } catch (_) {
      if (sid) closeHeaderSession(sid);
    }
  } else if (item.kind === "DASH") {
    const repId = item.variants && item.variants[0] ? item.variants[0].id : "";
    let sid = null;
    try {
      await ensureOffscreenDocument();
      sid = await openHeaderSession(item.reqHeaders, [item.url]);
      activeDownloads[item.id] = {
        id: item.id, tabId: tab.id, filename: baseName,
        status: "Fetching DASH manifest...", percent: 0, done: 0, total: 0, error: "", sid,
      };
      broadcastDownloads();
      chrome.runtime.sendMessage(
        { type: "OFFSCREEN_START_DASH", id: item.id, url: item.url, repId, filename: baseName, sid },
        () => void chrome.runtime.lastError
      );
    } catch (_) {
      if (sid) closeHeaderSession(sid);
    }
  } else if (item.audioUrl) {
    let sid = null;
    try {
      await ensureOffscreenDocument();
      sid = await openHeaderSession(item.reqHeaders, [item.url, item.audioUrl]);
      activeDownloads[item.id] = {
        id: item.id, tabId: tab.id, filename: baseName,
        status: "Downloading video & audio...", percent: 0, done: 0, total: 0, error: "", sid,
      };
      broadcastDownloads();
      chrome.runtime.sendMessage(
        { type: "OFFSCREEN_START_MUXED", id: item.id, videoUrl: item.url, audioUrl: item.audioUrl, filename: baseName, sid },
        () => void chrome.runtime.lastError
      );
    } catch (_) {
      if (sid) closeHeaderSession(sid);
    }
  } else {
    const filename = sanitizeFilename(baseName, item.ext || "mp4");
    const sid = await openHeaderSession(item.reqHeaders, [item.url]);
    const rec = { sid, url: item.url, baseName, ext: item.ext || "mp4", tabId: tab.id, itemId: item.id };
    startTrackedBrowserDownload(item.url, filename, async (downloadId, errMsg) => {
      if (errMsg || !downloadId) {
        if (/SERVER_(FORBIDDEN|UNAUTHORIZED)/i.test(errMsg || "")) {
          await startDirectFallback(rec);
          return;
        }
        await closeHeaderSession(sid);
        return;
      }
      await trackDirectDownload(downloadId, rec);
    });
  }
});
