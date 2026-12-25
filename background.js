importScripts("netrules.js");

const BADGE_COLOR = "#e11d48";
const MAX_ITEMS_PER_TAB = 25;
const MIN_DIRECT_VIDEO_BYTES = 120 * 1024; // skip tiny probe/chunk files < 120 KB

// In-memory cache mirrored to chrome.storage.session so MV3 worker restarts keep state
let tabMedia = {}; // { [tabId]: MediaItem[] }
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

function guessNameFromUrl(url) {
  try {
    const u = new URL(url);
    const seg = u.pathname.split("/").filter(Boolean).pop() || "";
    const decoded = decodeURIComponent(seg).replace(/\.(mp4|webm|mov|m4v|m3u8|mpd)$/i, "");
    if (decoded && decoded.length > 2 && !/^(index|master|playlist|manifest|chunklist|video|media)$/i.test(decoded)) {
      return decoded.replace(/[<>:"/\\|?*\x00-\x1F]/g, "").trim();
    }
  } catch (_) {}
  return "";
}

function classifyRequest(url, contentType) {
  const ct = (contentType || "").toLowerCase().split(";")[0].trim();
  const pathLower = cleanUrlBase(url).toLowerCase();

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

function parseM3u8Text(text, baseUrl) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const isMaster = lines.some((l) => l.startsWith("#EXT-X-STREAM-INF"));
  let drmProtected = false;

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
      const bwMatch = attrs.match(/BANDWIDTH=(\d+)/i);
      const height = resMatch ? Number(resMatch[2]) : 0;
      const width = resMatch ? Number(resMatch[1]) : 0;
      const bandwidth = bwMatch ? Number(bwMatch[1]) : 0;
      const label = height
        ? `${height}p`
        : bandwidth
        ? `${Math.round(bandwidth / 1000)} kbps`
        : `Stream ${variants.length + 1}`;

      variants.push({ label, width, height, bandwidth, url: resolved });
    }

    // Deduplicate by URL and sort highest quality first
    const unique = [];
    const seen = new Set();
    for (const v of variants) {
      if (seen.has(v.url)) continue;
      seen.add(v.url);
      unique.push(v);
    }
    unique.sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth));

    return { isMaster: true, variants: unique, durationSec: 0, segmentCount: 0, drmProtected };
  }

  let durationSec = 0;
  let segmentCount = 0;
  for (const line of lines) {
    if (line.startsWith("#EXTINF:")) {
      const val = parseFloat(line.slice(8).split(",")[0]);
      if (!Number.isNaN(val) && val > 0) durationSec += val;
      segmentCount++;
    }
  }

  return {
    isMaster: false,
    variants: [],
    durationSec: Math.round(durationSec),
    segmentCount,
    drmProtected,
  };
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

    // If this is a master playlist, remove any duplicate child variant URLs already captured separately
    if (info.isMaster && info.variants.length > 0) {
      const childUrls = new Set(info.variants.map((v) => v.url));
      tabMedia[tabId] = list.filter((m) => m.id === itemId || !childUrls.has(m.url));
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

  // Skip if this URL is already a child variant of an existing HLS master playlist
  for (const existing of list) {
    if (existing.url === item.url) {
      let changed = false;
      if (item.sizeBytes > existing.sizeBytes) {
        existing.sizeBytes = item.sizeBytes;
        changed = true;
      }
      // Headers observed on the wire beat headers inferred from the DOM
      if (item.headerSource === "captured" && existing.headerSource !== "captured") {
        existing.reqHeaders = item.reqHeaders;
        existing.headerSource = "captured";
        changed = true;
      }
      if (changed) persistTabMedia();
      return;
    }
    if (existing.variants && existing.variants.some((v) => v.url === item.url)) {
      return;
    }
  }

  list.unshift(item);
  if (list.length > MAX_ITEMS_PER_TAB) {
    list.length = MAX_ITEMS_PER_TAB;
  }

  persistTabMedia();
  updateBadge(tabId);
  broadcastMediaUpdate(tabId);

  if (item.kind === "HLS") {
    enrichHlsItem(tabId, item.id, item.url, item.reqHeaders);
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
    const classified = classifyRequest(details.url, contentType);
    if (!classified) return;

    const sizeBytes = parseTotalSize(details.responseHeaders);
    // Filter out tiny direct video probes/segments
    if (classified.kind !== "HLS" && classified.kind !== "DASH" && sizeBytes > 0 && sizeBytes < MIN_DIRECT_VIDEO_BYTES) {
      return;
    }

    const captured = capturedReqHeaders.get(details.requestId);
    const reqHeaders = normalizeReqHeaders(
      captured || inferHeadersFromInitiator(details.initiator, details.url, details.type)
    );

    const item = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      url: details.url,
      kind: classified.kind,
      ext: classified.ext,
      sizeBytes,
      nameHint: guessNameFromUrl(details.url),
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
    if (tabMedia[tabId]) {
      delete tabMedia[tabId];
      persistTabMedia();
      updateBadge(tabId);
    }
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await ensureStateLoaded();
  if (tabMedia[tabId]) {
    delete tabMedia[tabId];
    persistTabMedia();
  }
});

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

function sanitizeFilename(raw, ext) {
  const base = (raw || "video")
    .replace(/\.(mp4|webm|mov|m4v|ts|m3u8|mpd)$/i, "")
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  return `${base || "video"}.${ext || "mp4"}`;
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
    let error = delta.error && delta.error.current ? delta.error.current : "";
    if (state === "interrupted" && !error) {
      try {
        const [dl] = await chrome.downloads.search({ id: delta.id });
        error = (dl && dl.error) || "";
      } catch (_) {}
    }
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

  if (msg.type === "CLEAR_TAB_MEDIA") {
    (async () => {
      await ensureStateLoaded();
      delete tabMedia[msg.tabId];
      persistTabMedia();
      updateBadge(msg.tabId);
      sendResponse({ ok: true });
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
      const sid = await openHeaderSession(item && item.reqHeaders, [msg.url]);
      const rec = {
        sid,
        url: msg.url,
        baseName: msg.filename || "video",
        ext: msg.ext || "mp4",
        tabId: msg.tabId,
        itemId: msg.itemId || "",
      };

      chrome.downloads.download({ url: msg.url, filename, saveAs: false }, async (downloadId) => {
        const errMsg = chrome.runtime.lastError && chrome.runtime.lastError.message;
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

  if (msg.type === "HEADER_SESSION_ADD_HOSTS") {
    addHeaderSessionHosts(msg.sid, Array.isArray(msg.urls) ? msg.urls : []).then(
      () => sendResponse({ ok: true }),
      () => sendResponse({ ok: false })
    );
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
    chrome.downloads.download({ url: msg.blobUrl, filename: finalName, saveAs: false }, () => {
      // Give browser time to start reading the blob URL before revoking
      setTimeout(() => {
        chrome.runtime.sendMessage({ type: "OFFSCREEN_REVOKE_URL", blobUrl: msg.blobUrl }, () => {
          void chrome.runtime.lastError;
        });
      }, 10000);
    });
    delete activeDownloads[msg.id];
    broadcastDownloads();
    chrome.runtime.sendMessage(
      { type: "DOWNLOAD_FINISHED", id: msg.id, ok: true, filename: finalName },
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
