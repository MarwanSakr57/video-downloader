const statusBox = document.getElementById("statusBox");
const statusText = document.getElementById("statusText");
const filenameSection = document.getElementById("filenameSection");
const filenameInput = document.getElementById("filenameInput");
const mediaListEl = document.getElementById("mediaList");
const emptyStateEl = document.getElementById("emptyState");
const refreshBtn = document.getElementById("refreshBtn");
const clearBtn = document.getElementById("clearBtn");
const feedback = document.getElementById("feedback");

let activeTabId = null;
let currentItems = [];
let activeDownloads = {};
let drmDetectedOnPage = false;

function setStatus(state, text) {
  statusBox.dataset.state = state;
  statusText.textContent = text;
}

function setFeedback(msg, type = "") {
  feedback.textContent = msg;
  feedback.className = type ? `feedback ${type}` : "feedback";
}

function sanitizeBaseName(raw) {
  const cleaned = (raw || "")
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 100);
  return cleaned || "video";
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return "";
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatDuration(sec) {
  if (!sec || sec <= 0) return "";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function isRestrictedUrl(url = "") {
  return (
    !url ||
    url.startsWith("edge://") ||
    url.startsWith("chrome://") ||
    url.startsWith("about:") ||
    url.startsWith("chrome-extension://") ||
    url.startsWith("extension://")
  );
}

// Injected across all frames to catch direct <video> tags and DRM (EME mediaKeys).
// Also records which Referer/Origin this frame's player would send, for embed-only CDNs.
function scanDomVideosInFrame() {
  const found = [];
  let hasDrm = false;
  const videos = Array.from(document.querySelectorAll("video"));
  const pageUrl = location.href.split("#")[0];
  const pageOrigin = /^https?:/.test(location.protocol) ? location.origin : "";

  // Default referrer policy (strict-origin-when-cross-origin): full URL same-origin, origin otherwise
  function headersFor(src, el) {
    if (!pageOrigin) return { referer: "", origin: "" };
    let sameOrigin = false;
    try {
      sameOrigin = new URL(src).origin === pageOrigin;
    } catch (_) {}
    return {
      referer: sameOrigin ? pageUrl : `${pageOrigin}/`,
      origin: el && el.crossOrigin && !sameOrigin ? pageOrigin : "",
    };
  }

  for (const v of videos) {
    if (v.mediaKeys) hasDrm = true;
    const src = v.currentSrc || v.src || "";
    if (/^https?:\/\//i.test(src)) {
      found.push({ url: src, mime: "video/mp4", reqHeaders: headersFor(src, v) });
    }
    const sources = Array.from(v.querySelectorAll("source"));
    for (const s of sources) {
      if (s.src && /^https?:\/\//i.test(s.src)) {
        found.push({ url: s.src, mime: s.type || "video/mp4", reqHeaders: headersFor(s.src, v) });
      }
    }
  }

  return { found, hasDrm };
}

function shellQuote(value) {
  return `"${String(value).replace(/["\r\n]/g, "")}"`;
}

function buildCopyText(item, chosenUrl) {
  const url = chosenUrl || item.url;
  if (item.kind === "HLS" || item.kind === "DASH") {
    const out = `${sanitizeBaseName(filenameInput.value || item.nameHint)}.mp4`;
    // Replay the embed player's identity so ffmpeg does not get the same 403
    const h = item.reqHeaders || {};
    const args = ["ffmpeg", "-user_agent", shellQuote(navigator.userAgent)];
    if (h.referer) args.push("-referer", shellQuote(h.referer));
    if (h.origin) args.push("-headers", shellQuote(`Origin: ${h.origin}`));
    args.push("-i", shellQuote(url), "-c", "copy", shellQuote(out));
    return args.join(" ");
  }
  return url;
}

function renderList() {
  mediaListEl.innerHTML = "";

  if (currentItems.length === 0) {
    filenameSection.classList.add("hidden");
    emptyStateEl.classList.remove("hidden");
    if (drmDetectedOnPage) {
      setStatus("error", "DRM-protected video detected");
      emptyStateEl.querySelector(".empty-title").textContent = "DRM-protected player detected";
      emptyStateEl.querySelector(".empty-hint").textContent =
        "This site uses encrypted DRM (Widevine/PlayReady), which cannot be downloaded.";
    } else {
      setStatus("empty", "No videos detected yet");
      emptyStateEl.querySelector(".empty-title").textContent = "No videos detected yet";
      emptyStateEl.querySelector(".empty-hint").innerHTML =
        "Press <strong>Play</strong> on the embedded video (or refresh the tab) so the extension can catch the stream.";
    }
    return;
  }

  filenameSection.classList.remove("hidden");
  emptyStateEl.classList.add("hidden");
  setStatus(
    "ready",
    currentItems.length === 1 ? "1 video detected" : `${currentItems.length} videos detected`
  );

  for (let idx = 0; idx < currentItems.length; idx++) {
    const item = currentItems[idx];
    const dlState = activeDownloads[item.id];
    const card = document.createElement("div");
    card.className = "media-item";

    const top = document.createElement("div");
    top.className = "media-top";

    const badges = document.createElement("div");
    badges.className = "media-badges";

    const kindBadge = document.createElement("span");
    kindBadge.className = item.drmProtected ? "badge drm" : "badge";
    kindBadge.textContent = item.drmProtected ? "DRM" : item.kind;
    badges.appendChild(kindBadge);

    const metaParts = [];
    if (item.sizeBytes > 0) metaParts.push(formatBytes(item.sizeBytes));
    if (item.durationSec > 0) metaParts.push(formatDuration(item.durationSec));
    if (item.isMaster && item.variants.length > 0) {
      metaParts.push(`${item.variants.length} qualities`);
    } else if (item.segmentCount > 0) {
      metaParts.push(`${item.segmentCount} chunks`);
    }

    const meta = document.createElement("span");
    meta.className = "media-meta";
    meta.textContent = metaParts.join(" · ") || "Stream";
    badges.appendChild(meta);

    top.appendChild(badges);
    card.appendChild(top);

    const title = document.createElement("div");
    title.className = "media-title";
    const displayName = item.nameHint || `Embedded Video ${idx + 1}`;
    title.textContent = displayName;
    title.title = item.url;
    card.appendChild(title);

    if (dlState) {
      const progWrap = document.createElement("div");
      progWrap.className = "progress-wrap";

      const barBg = document.createElement("div");
      barBg.className = "progress-bar-bg";
      const barFill = document.createElement("div");
      barFill.className = "progress-bar-fill";
      barFill.style.width = `${Math.max(4, dlState.percent || 0)}%`;
      barBg.appendChild(barFill);

      const progRow = document.createElement("div");
      progRow.className = "progress-row";

      const progLabel = document.createElement("span");
      progLabel.className = "progress-label";
      progLabel.textContent = dlState.status || "Downloading...";

      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "cancel-mini";
      cancelBtn.textContent = "Cancel";
      cancelBtn.addEventListener("click", () => {
        cancelBtn.disabled = true;
        chrome.runtime.sendMessage({ type: "CANCEL_DOWNLOAD", id: item.id }, () => {
          void chrome.runtime.lastError;
        });
      });

      progRow.appendChild(progLabel);
      progRow.appendChild(cancelBtn);
      progWrap.appendChild(barBg);
      progWrap.appendChild(progRow);
      card.appendChild(progWrap);
    } else {
      const controls = document.createElement("div");
      controls.className = "media-controls";

      let selectedUrl = item.url;
      let selectedQualityLabel = "";

      if (item.kind === "HLS" && item.variants && item.variants.length > 0) {
        const select = document.createElement("select");
        select.className = "quality-select";
        for (const v of item.variants) {
          const opt = document.createElement("option");
          opt.value = v.url;
          opt.textContent = v.label;
          select.appendChild(opt);
        }
        selectedUrl = item.variants[0].url;
        selectedQualityLabel = item.variants[0].label;
        select.addEventListener("change", () => {
          selectedUrl = select.value;
          const chosen = item.variants.find((v) => v.url === selectedUrl);
          selectedQualityLabel = chosen ? chosen.label : "";
        });
        controls.appendChild(select);
      }

      const dlBtn = document.createElement("button");
      dlBtn.type = "button";
      dlBtn.className = "dl-btn";

      if (item.drmProtected) {
        dlBtn.textContent = "DRM Protected";
        dlBtn.disabled = true;
      } else if (item.kind === "DASH") {
        dlBtn.textContent = "Copy ffmpeg";
        dlBtn.addEventListener("click", async () => {
          await copyToClipboard(buildCopyText(item, selectedUrl), dlBtn, "Copied!");
        });
      } else {
        dlBtn.textContent = "Download";
        dlBtn.addEventListener("click", () => {
          setFeedback("");
          const base = sanitizeBaseName(filenameInput.value || item.nameHint || `video-${idx + 1}`);
          const finalBase = selectedQualityLabel ? `${base} (${selectedQualityLabel})` : base;

          if (item.kind === "HLS") {
            chrome.runtime.sendMessage(
              {
                type: "DOWNLOAD_HLS",
                itemId: item.id,
                tabId: activeTabId,
                url: selectedUrl,
                filename: finalBase,
              },
              (resp) => {
                if (chrome.runtime.lastError || !resp || !resp.ok) {
                  setFeedback(
                    (resp && resp.error) || "Could not start HLS download.",
                    "error"
                  );
                }
              }
            );
          } else {
            dlBtn.disabled = true;
            dlBtn.textContent = "Saving...";
            chrome.runtime.sendMessage(
              {
                type: "DOWNLOAD_DIRECT",
                itemId: item.id,
                tabId: activeTabId,
                url: selectedUrl,
                filename: finalBase,
                ext: item.ext || "mp4",
              },
              (resp) => {
                dlBtn.disabled = false;
                dlBtn.textContent = "Download";
                if (chrome.runtime.lastError || !resp || !resp.ok) {
                  setFeedback((resp && resp.error) || "Download failed.", "error");
                } else if (resp.fallback) {
                  setFeedback("Server refused the direct download; retrying with player headers...", "warn");
                } else {
                  setFeedback(`Started "${resp.filename}".`, "success");
                }
              }
            );
          }
        });
      }

      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "copy-btn";
      copyBtn.textContent = item.kind === "HLS" || item.kind === "DASH" ? "ffmpeg" : "Copy URL";
      copyBtn.title = item.kind === "HLS" || item.kind === "DASH" ? "Copy ffmpeg command" : "Copy direct video URL";
      copyBtn.addEventListener("click", async () => {
        await copyToClipboard(buildCopyText(item, selectedUrl), copyBtn, "Copied");
      });

      controls.appendChild(dlBtn);
      if (item.kind !== "DASH") {
        controls.appendChild(copyBtn);
      }
      card.appendChild(controls);
    }

    mediaListEl.appendChild(card);
  }
}

async function copyToClipboard(text, btn, doneLabel) {
  try {
    await navigator.clipboard.writeText(text);
    const prev = btn.textContent;
    btn.textContent = doneLabel;
    setTimeout(() => {
      btn.textContent = prev;
    }, 1400);
  } catch (_) {
    setFeedback("Could not copy to clipboard.", "error");
  }
}

async function loadTabMedia(prefillName = false) {
  setFeedback("");
  drmDetectedOnPage = false;

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.id) {
      setStatus("error", "No active tab found.");
      return;
    }

    activeTabId = tab.id;
    if (prefillName && tab.title) {
      filenameInput.value = sanitizeBaseName(tab.title);
    }

    if (isRestrictedUrl(tab.url)) {
      currentItems = [];
      renderList();
      setStatus("error", "Cannot run on browser system pages.");
      return;
    }

    // 1. Fetch already-sniffed network streams from background
    const bgData = await new Promise((resolve) => {
      chrome.runtime.sendMessage({ type: "GET_TAB_MEDIA", tabId: activeTabId }, (resp) => {
        void chrome.runtime.lastError;
        resolve(resp || { items: [], downloads: {} });
      });
    });

    currentItems = Array.isArray(bgData.items) ? bgData.items : [];
    activeDownloads = bgData.downloads || {};

    // 2. Also scan DOM across all frames for direct <video> URLs & DRM detection
    try {
      const domRes = await chrome.scripting.executeScript({
        target: { tabId: activeTabId, allFrames: true },
        func: scanDomVideosInFrame,
      });

      const directUrls = [];
      for (const entry of domRes || []) {
        const r = entry && entry.result;
        if (!r) continue;
        if (r.hasDrm) drmDetectedOnPage = true;
        if (Array.isArray(r.found)) {
          directUrls.push(...r.found);
        }
      }

      if (directUrls.length > 0) {
        const merged = await new Promise((resolve) => {
          chrome.runtime.sendMessage(
            { type: "ADD_DOM_MEDIA", tabId: activeTabId, items: directUrls },
            (resp) => {
              void chrome.runtime.lastError;
              resolve(resp);
            }
          );
        });
        if (merged && Array.isArray(merged.items)) {
          currentItems = merged.items;
        }
      }
    } catch (_) {
      // Some sandboxed iframes block script injection; network sniffer still works
    }

    renderList();
  } catch (err) {
    setStatus("error", "Unable to inspect this tab.");
    setFeedback(err && err.message ? err.message : String(err), "error");
  }
}

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || !msg.type) return;

  if (msg.type === "MEDIA_UPDATED" && msg.tabId === activeTabId) {
    loadTabMedia(false);
  } else if (msg.type === "DOWNLOADS_UPDATED" && msg.downloads) {
    activeDownloads = msg.downloads;
    renderList();
  } else if (msg.type === "DOWNLOAD_FINISHED") {
    if (msg.ok) {
      setFeedback(`Saved "${msg.filename}".`, "success");
    } else if (msg.cancelled) {
      setFeedback("Download cancelled.", "warn");
    } else {
      setFeedback(msg.error || "Download failed.", "error");
    }
  }
});

refreshBtn.addEventListener("click", () => loadTabMedia(false));
clearBtn.addEventListener("click", () => {
  if (!activeTabId) return;
  chrome.runtime.sendMessage({ type: "CLEAR_TAB_MEDIA", tabId: activeTabId }, () => {
    void chrome.runtime.lastError;
    currentItems = [];
    setFeedback("");
    renderList();
  });
});

document.addEventListener("DOMContentLoaded", () => {
  loadTabMedia(true);
});
