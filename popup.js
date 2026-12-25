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
let isYouTubeTab = false;
let userEditedFilename = false;
let activeVideoInfo = null; // { playing, caption, width, height, duration }
let currentTabTitleIsGeneric = false;

function setStatus(state, text) {
  statusBox.dataset.state = state;
  statusText.textContent = text;
}

function setFeedback(msg, type = "") {
  feedback.textContent = msg;
  feedback.className = type ? `feedback ${type}` : "feedback";
}

function isGenericSiteTitle(title = "") {
  const clean = title.replace(/^\(\d+\)\s*/, "").trim().toLowerCase();
  return (
    !clean ||
    /^(facebook|watch(\s*\|\s*facebook)?|reels?(\s*\|\s*facebook)?|video(\s*\|\s*facebook)?|instagram|reels?\s*[•·|-]\s*instagram|x|twitter|(home|explore|following|for you)\s*\/\s*x|reddit(\s*[-–—|•·]\s*.*)?|r\/[a-z0-9_]+|tiktok(\s*[-–—|•·]\s*.*)?|snapchat|spotlight\s*\|\s*snapchat|stories\s*\|\s*snapchat|google drive)$/.test(
      clean
    )
  );
}

function sanitizeBaseName(raw) {
  const cleaned = (raw || "")
    .replace(/^\(\d+\)\s*/, "")
    .replace(/\s*-\s*Google Drive$/i, "")
    .replace(/\s*\|\s*Facebook$/i, "")
    .replace(/\s*[•·|-]\s*Instagram$/i, "")
    .replace(/\s*\/\s*X$/i, "")
    .replace(/\s*:\s*r\/[a-z0-9_]+$/i, "")
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, "")
    .replace(/\s+/g, " ")
    .replace(/^[\s.]+|[\s.]+$/g, "")
    .slice(0, 90);
  return cleaned || "video";
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return "";
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatSizeLabel(bytes, estimated) {
  const txt = formatBytes(bytes);
  if (!txt) return "";
  return estimated ? `~${txt}` : txt;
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

function isYouTubeUrl(url = "") {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/.test(h);
  } catch (_) {
    return false;
  }
}

function extractDriveInfoFromUrl(u) {
  if (!u || typeof u !== "string") return null;
  const idMatch =
    u.match(/(?:drive|docs)\.google\.com\/(?:u\/\d+\/)?file\/d\/([a-zA-Z0-9_-]{10,})/i) ||
    u.match(/drive\.google\.com\/(?:u\/\d+\/)?(?:open|uc)\?[^#]*\bid=([a-zA-Z0-9_-]{10,})/i);
  if (!idMatch) return null;

  let authuser = "";
  const uPath = u.match(/\/u\/(\d+)\//i);
  const uParam = u.match(/[?&]authuser=(\d+)/i);
  if (uParam) authuser = uParam[1];
  else if (uPath) authuser = uPath[1];

  const rkMatch = u.match(/[?&]resourcekey=([^&#]+)/i);
  const resourcekey = rkMatch ? decodeURIComponent(rkMatch[1]) : "";
  return { fileId: idMatch[1], authuser, resourcekey };
}

// Injected across all frames to catch direct <video> tags, Google Drive file embeds, and DRM.
// Also records which Referer/Origin this frame's player would send, for embed-only CDNs.
function scanDomVideosInFrame() {
  const found = [];
  const driveFiles = [];
  const seenDriveIds = new Set();
  let hasDrm = false;
  // Pierce open Shadow DOMs (required for Reddit <shreddit-player> and custom web components)
  function queryAllVideosDeep(root, out = []) {
    if (!root) return out;
    if (root.querySelectorAll) {
      for (const v of root.querySelectorAll("video")) out.push(v);
      for (const el of root.querySelectorAll("*")) {
        if (el.shadowRoot) queryAllVideosDeep(el.shadowRoot, out);
      }
    }
    return out;
  }

  // Climb ancestors across Shadow DOM boundaries
  function closestDeep(el, selector) {
    let cur = el;
    while (cur) {
      if (cur.nodeType === 1 && cur.matches && cur.matches(selector)) return cur;
      if (cur.parentElement) {
        cur = cur.parentElement;
      } else {
        const root = cur.getRootNode && cur.getRootNode();
        cur = root && root.host ? root.host : null;
      }
    }
    return null;
  }

  const videos = queryAllVideosDeep(document);
  const host = (location.hostname || "").toLowerCase();
  const pageUrl = location.href.split("#")[0];
  const pageOrigin = /^https?:/.test(location.protocol) ? location.origin : "";

  function extractDrive(u) {
    if (!u || typeof u !== "string") return null;
    const idMatch =
      u.match(/(?:drive|docs)\.google\.com\/(?:u\/\d+\/)?file\/d\/([a-zA-Z0-9_-]{10,})/i) ||
      u.match(/drive\.google\.com\/(?:u\/\d+\/)?(?:open|uc)\?[^#]*\bid=([a-zA-Z0-9_-]{10,})/i);
    if (!idMatch) return null;
    let authuser = "";
    const uPath = u.match(/\/u\/(\d+)\//i);
    const uParam = u.match(/[?&]authuser=(\d+)/i);
    if (uParam) authuser = uParam[1];
    else if (uPath) authuser = uPath[1];
    const rkMatch = u.match(/[?&]resourcekey=([^&#]+)/i);
    return {
      fileId: idMatch[1],
      authuser,
      resourcekey: rkMatch ? decodeURIComponent(rkMatch[1]) : "",
    };
  }

  function addDrive(info, titleHint) {
    if (!info || !info.fileId || seenDriveIds.has(info.fileId)) return;
    seenDriveIds.add(info.fileId);
    driveFiles.push({
      fileId: info.fileId,
      authuser: info.authuser || "",
      resourcekey: info.resourcekey || "",
      titleHint: (titleHint || "").replace(/\s*-\s*Google Drive$/i, "").trim(),
      reqHeaders: { referer: "https://drive.google.com/", origin: "" },
    });
  }

  // Detect Google Drive when open directly or inside an embedded iframe
  addDrive(extractDrive(pageUrl), document.title || "");
  for (const frame of document.querySelectorAll("iframe[src]")) {
    addDrive(extractDrive(frame.getAttribute("src") || frame.src || ""), frame.title || "");
  }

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

  function extractCaptionForVideo(v) {
    const cleanText = (s) =>
      String(s || "")
        .replace(/[\r\n\t]+/g, " ")
        .replace(/\s*\.\.\.\s*(see more|more)$/i, "")
        .replace(/\s*(see more|less)$/i, "")
        .replace(/\s+/g, " ")
        .trim();

    const isUiNoise = (s) => {
      if (!s || s.length < 3) return true;
      if (
        /^(facebook|watch|reels?|instagram|reddit|tiktok|snapchat|spotlight|play|pause|mute|unmute|audio|audio is muted|video|like|comment|share|save|follow|following|join|sponsored|promoted|suggested for you|most relevant|all reactions:?|live|original audio|see more|see less|more|hide|close|back|next|previous|verified|verified account|\d+\s*[smhdw]|\d+:\d+(\s*\/\s*\d+:\d+)?|[\d.,]+[km]?\s*(mins?|hrs?|hours?|days?|weeks?|views?|likes?|comments?|shares?|upvotes?))$/i.test(
          s
        )
      ) {
        return true;
      }
      // Reject random opaque tokens with no spaces (e.g. CDN IDs or obfuscated timestamps)
      if (!/\s/.test(s) && s.length >= 16 && /[A-Z]/.test(s) && /[a-z]/.test(s) && /\d/.test(s)) {
        return true;
      }
      return false;
    };

    const trimLabel = (s) => s.slice(0, 75).trim();

    // --- Site-specific high-accuracy extractors ---

    // 1. Reddit (Shreddit web components + classic/new Reddit)
    if (host.includes("reddit.com")) {
      const post = closestDeep(v, 'shreddit-post, [data-testid="post-container"], article');
      if (post) {
        const attrTitle = cleanText(post.getAttribute && post.getAttribute("post-title"));
        if (!isUiNoise(attrTitle)) return trimLabel(attrTitle);
        for (const sel of ['[slot="title"]', 'a[slot="full-post-link"]', 'h1', 'h3']) {
          const n = post.querySelector(sel);
          const t = cleanText(n && n.textContent);
          if (!isUiNoise(t)) return trimLabel(t);
        }
        const author = cleanText(post.getAttribute && post.getAttribute("author"));
        const sub = cleanText(post.getAttribute && post.getAttribute("subreddit-prefixed-name"));
        if (!isUiNoise(author)) return trimLabel(sub ? `${author} (${sub})` : author);
      }
    }

    // 2. Instagram (Feed posts, Reels, Stories)
    if (host.includes("instagram.com")) {
      let igBox = closestDeep(v, 'article, [role="dialog"], section, main');
      // For Reels feed, walk up to the individual reel slide container (not the entire feed)
      if (!igBox || igBox.tagName === "MAIN" || igBox.tagName === "SECTION") {
        let el = v;
        for (let d = 0; d < 10 && el; d++) {
          const p = el.parentElement || (el.getRootNode && el.getRootNode().host);
          if (!p || p.tagName === "MAIN" || p.tagName === "BODY") break;
          const vidsInside = p.querySelectorAll ? p.querySelectorAll("video").length : 0;
          if (vidsInside > 1) break;
          el = p;
        }
        if (el && el !== v) igBox = el;
      }
      if (igBox) {
        // Caption first: h1 or multi-word span/div[dir="auto"] outside nav/header/buttons
        for (const sel of ['h1', 'span[dir="auto"]', 'div[dir="auto"]']) {
          for (const n of igBox.querySelectorAll(sel)) {
            if (n.closest("video, header, nav, button, [role='button']")) continue;
            const t = cleanText(n.textContent);
            if (!isUiNoise(t) && t.length >= 6 && /\s/.test(t)) return trimLabel(t);
          }
        }
        // Poster username fallback (first profile link like /username/)
        for (const a of igBox.querySelectorAll('a[href^="/"]')) {
          const href = a.getAttribute("href") || "";
          if (/^\/(explore|reels?|p|direct|accounts|stories|tags|audio)\b/i.test(href)) continue;
          const t = cleanText(a.textContent);
          if (!isUiNoise(t) && t.length >= 2) return trimLabel(t);
        }
      }
    }

    // 3. X / Twitter
    if (host.includes("x.com") || host.includes("twitter.com")) {
      const tweet = closestDeep(v, 'article[data-testid="tweet"], article');
      if (tweet) {
        const txt = tweet.querySelector('[data-testid="tweetText"]');
        const t = cleanText(txt && txt.textContent);
        if (!isUiNoise(t)) return trimLabel(t);
        const user = tweet.querySelector('[data-testid="User-Name"] span');
        const u = cleanText(user && user.textContent);
        if (!isUiNoise(u)) return trimLabel(u);
      }
    }

    // 4. TikTok
    if (host.includes("tiktok.com")) {
      const item = closestDeep(v, '[data-e2e="recommend-list-item-container"], [data-e2e="browse-video"], article');
      if (item) {
        for (const sel of ['[data-e2e="video-desc"]', '[data-e2e="browse-video-desc"]', '[data-e2e="video-author-uniqueid"]', '[data-e2e="browse-username"]']) {
          const n = item.querySelector(sel);
          const t = cleanText(n && n.textContent);
          if (!isUiNoise(t)) return trimLabel(t);
        }
      }
    }

    // 5. Facebook & general embed sites (Caption -> Poster -> Group/Heading)
    let container = closestDeep(
      v,
      '[role="article"], article, shreddit-post, [role="dialog"], [data-pagelet*="FeedUnit"], [data-pagelet*="Watch"], [data-pagelet*="Reel"]'
    );
    if (!container) {
      let el = v.parentElement || (v.getRootNode && v.getRootNode().host);
      for (let depth = 0; depth < 8 && el; depth++) {
        if (el.innerText && el.innerText.trim().length > 12) {
          container = el;
          if (el.getBoundingClientRect && el.getBoundingClientRect().height > 260) break;
        }
        el = el.parentElement || (el.getRootNode && el.getRootNode().host);
      }
    }

    if (container) {
      const postTitleAttr = cleanText(container.getAttribute && container.getAttribute("post-title"));
      if (!isUiNoise(postTitleAttr)) return trimLabel(postTitleAttr);

      const captionSelectors = [
        '[data-ad-preview="message"]',
        '[data-ad-comet-preview="message"]',
        '[data-testid="post_message"]',
        '[data-testid="tweetText"]',
        '[slot="title"]',
        'figcaption',
      ];
      for (const sel of captionSelectors) {
        for (const n of container.querySelectorAll(sel)) {
          if (n.closest("video") || n.querySelector("video")) continue;
          const t = cleanText(n.textContent);
          if (!isUiNoise(t) && t.length >= 5) return trimLabel(t);
        }
      }

      // Body caption text (div/span[dir="auto"] NOT inside headings, links, buttons, or comments)
      for (const n of container.querySelectorAll('div[dir="auto"], span[dir="auto"], p')) {
        if (
          n.closest("video") ||
          n.querySelector("video") ||
          n.closest("h1, h2, h3, h4, button, nav, a, [role='button'], [aria-label*='Comment' i]")
        ) {
          continue;
        }
        const t = cleanText(n.textContent);
        if (!isUiNoise(t) && t.length >= 8 && /\s/.test(t)) {
          return trimLabel(t);
        }
      }

      // Poster / author name -> Group / heading fallback
      const authorSelectors = [
        '[data-testid="User-Name"]',
        'h3 a[role="link"]',
        'h4 a[role="link"]',
        'strong a[role="link"]',
        'h2 a[role="link"]',
        'h1',
        'h2',
        'h3',
        'strong',
      ];
      for (const sel of authorSelectors) {
        for (const n of container.querySelectorAll(sel)) {
          if (n.closest("video") || n.closest("[aria-label*='Comment' i]")) continue;
          const t = cleanText(n.textContent);
          if (!isUiNoise(t)) return trimLabel(t);
        }
      }
    }

    for (const attr of [v.getAttribute("aria-label"), v.title]) {
      const t = cleanText(attr);
      if (!isUiNoise(t)) return trimLabel(t);
    }
    return "";
  }

  let activeVideo = null;
  let bestScore = -1;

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

    // Score each <video> to identify which one the user is currently watching on screen
    const rect = v.getBoundingClientRect();
    const visW = Math.max(0, Math.min(rect.right, window.innerWidth) - Math.max(rect.left, 0));
    const visH = Math.max(0, Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0));
    const visibleArea = visW * visH;
    const isPlaying = !v.paused && !v.ended && v.readyState >= 2;
    const score = (isPlaying ? 1e9 : 0) + visibleArea;

    if (score > bestScore && (isPlaying || visibleArea > 10000)) {
      bestScore = score;
      activeVideo = {
        playing: isPlaying,
        caption: extractCaptionForVideo(v),
        width: v.videoWidth || 0,
        height: v.videoHeight || 0,
        duration: Number.isFinite(v.duration) ? Math.round(v.duration) : 0,
        score,
      };
    }
  }

  return { found, driveFiles, activeVideo, hasDrm };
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
    } else if (isYouTubeTab) {
      setStatus("empty", "YouTube is not supported");
      emptyStateEl.querySelector(".empty-title").textContent = "YouTube / Shorts not supported";
      emptyStateEl.querySelector(".empty-hint").textContent =
        "YouTube streams use SABR/UMP and anti-bot tokens that cannot be downloaded directly by this extension.";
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

  // Identify the video the user is actively watching (most recently streaming chunk + DOM match)
  let nowPlayingId = null;
  if (currentItems.length > 0) {
    const now = Date.now();
    const recent = currentItems.filter((it) => now - (it.lastActiveAt || it.detectedAt || 0) < 90000);
    const pool = recent.length > 0 ? recent : currentItems;
    let bestItem = null;
    let bestScore = -1;
    for (const it of pool) {
      const recency = it.lastActiveAt || it.detectedAt || 0;
      const itemHeight = it.height || (it.variants && it.variants[0] && it.variants[0].height) || 0;
      const heightBonus =
        activeVideoInfo && activeVideoInfo.height && itemHeight === activeVideoInfo.height ? 5000 : 0;
      const audioBonus = it.audioUrl || it.muxed !== false ? 1000 : 0;
      const score = recency + heightBonus + audioBonus;
      if (score > bestScore) {
        bestScore = score;
        bestItem = it;
      }
    }
    if (bestItem && (activeVideoInfo || currentItems.length >= 1)) {
      nowPlayingId = bestItem.id;
    }
  }

  // Place the currently playing video at the very top so it's unmistakable in feeds
  const orderedItems = [...currentItems].sort((a, b) => {
    if (a.id === nowPlayingId) return -1;
    if (b.id === nowPlayingId) return 1;
    return (b.lastActiveAt || b.detectedAt || 0) - (a.lastActiveAt || a.detectedAt || 0);
  });

  for (let idx = 0; idx < orderedItems.length; idx++) {
    const item = orderedItems[idx];
    const isNowPlaying = item.id === nowPlayingId;
    const dlState = activeDownloads[item.id];
    const card = document.createElement("div");
    card.className = isNowPlaying ? "media-item active-playing" : "media-item";

    const top = document.createElement("div");
    top.className = "media-top";

    const badges = document.createElement("div");
    badges.className = "media-badges";

    if (isNowPlaying) {
      const playingBadge = document.createElement("span");
      playingBadge.className = "badge playing";
      playingBadge.textContent = activeVideoInfo && activeVideoInfo.playing ? "NOW PLAYING" : "ON SCREEN";
      badges.appendChild(playingBadge);
    }

    const kindBadge = document.createElement("span");
    kindBadge.className = item.drmProtected ? "badge drm" : "badge";
    kindBadge.textContent = item.drmProtected ? "DRM" : item.kind;
    badges.appendChild(kindBadge);

    const meta = document.createElement("span");
    meta.className = "media-meta";
    const renderMeta = (sizeBytes, sizeEstimated) => {
      const metaParts = [];
      if (item.qualityLabel) metaParts.push(item.qualityLabel);
      if (item.audioUrl) metaParts.push("Video + Audio");
      const sizeTxt = formatSizeLabel(sizeBytes, sizeEstimated);
      if (sizeTxt) metaParts.push(sizeTxt);
      if (item.durationSec > 0) metaParts.push(formatDuration(item.durationSec));
      if (item.isMaster && item.variants.length > 0) {
        metaParts.push(`${item.variants.length} qualities`);
      } else if (item.segmentCount > 0) {
        metaParts.push(`${item.segmentCount} chunks`);
      }
      meta.textContent = metaParts.join(" · ") || "Stream";
    };
    const initialVariant =
      (item.kind === "HLS" || item.kind === "DASH") && item.variants && item.variants.length > 0
        ? item.variants[0]
        : null;
    const initialSize = initialVariant && initialVariant.sizeBytes > 0 ? initialVariant.sizeBytes : item.sizeBytes;
    const initialEst = initialVariant && initialVariant.sizeBytes > 0
      ? Boolean(initialVariant.sizeEstimated)
      : Boolean(item.sizeEstimated);
    renderMeta(initialSize, initialEst);
    badges.appendChild(meta);

    top.appendChild(badges);
    card.appendChild(top);

    const title = document.createElement("div");
    title.className = "media-title";
    const activeCaption = isNowPlaying && activeVideoInfo && activeVideoInfo.caption ? activeVideoInfo.caption : "";
    const fallbackLabel = item.qualityLabel
      ? `Video ${idx + 1} (${item.qualityLabel})`
      : `Video ${idx + 1}`;
    const displayName = activeCaption || item.nameHint || fallbackLabel;
    title.textContent = displayName;
    title.title = displayName;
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
      let selectedVariant = null;
      const dlBtn = document.createElement("button");
      dlBtn.type = "button";
      dlBtn.className = "dl-btn";

      const updateDownloadBtnLabel = (sizeBytes, sizeEstimated) => {
        if (item.drmProtected) return;
        const sizeTxt = formatSizeLabel(sizeBytes, sizeEstimated);
        dlBtn.textContent = sizeTxt ? `Download (${sizeTxt})` : "Download";
      };

      if ((item.kind === "HLS" || item.kind === "DASH") && item.variants && item.variants.length > 0) {
        const select = document.createElement("select");
        select.className = "quality-select";
        for (const v of item.variants) {
          const opt = document.createElement("option");
          opt.value = v.url;
          opt.textContent = v.label;
          select.appendChild(opt);
        }
        selectedVariant = item.variants[0];
        selectedUrl = selectedVariant.url;
        select.addEventListener("change", () => {
          selectedUrl = select.value;
          selectedVariant = item.variants.find((v) => v.url === selectedUrl) || null;
          if (selectedVariant) {
            renderMeta(selectedVariant.sizeBytes || 0, selectedVariant.sizeEstimated !== false);
            updateDownloadBtnLabel(selectedVariant.sizeBytes || 0, selectedVariant.sizeEstimated !== false);
            if (item.kind === "HLS" && !selectedVariant.sizeSampled) {
              const chosenUrl = selectedVariant.url;
              chrome.runtime.sendMessage(
                { type: "ESTIMATE_VARIANT_SIZE", tabId: activeTabId, itemId: item.id, variantUrl: chosenUrl },
                (resp) => {
                  void chrome.runtime.lastError;
                  if (resp && resp.ok && resp.sizeBytes > 0 && selectedUrl === chosenUrl) {
                    selectedVariant.sizeBytes = resp.sizeBytes;
                    selectedVariant.sizeEstimated = resp.sizeEstimated;
                    selectedVariant.sizeSampled = true;
                    renderMeta(resp.sizeBytes, resp.sizeEstimated);
                    updateDownloadBtnLabel(resp.sizeBytes, resp.sizeEstimated);
                  }
                }
              );
            }
          }
        });
        controls.appendChild(select);
      }

      if (item.drmProtected) {
        dlBtn.textContent = "DRM Protected";
        dlBtn.disabled = true;
      } else {
        updateDownloadBtnLabel(initialSize, initialEst);
        dlBtn.addEventListener("click", () => {
          setFeedback("");
          // If the user typed a custom Save name, always use it; otherwise use this video's caption/name
          const inputVal = filenameInput.value.trim();
          const finalBase = userEditedFilename && inputVal
            ? sanitizeBaseName(inputVal)
            : sanitizeBaseName(
                activeCaption ||
                  item.nameHint ||
                  (!currentTabTitleIsGeneric && inputVal ? inputVal : displayName)
              );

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
          } else if (item.kind === "DASH") {
            chrome.runtime.sendMessage(
              {
                type: "DOWNLOAD_DASH",
                itemId: item.id,
                tabId: activeTabId,
                url: item.url,
                repId: selectedVariant ? selectedVariant.id : "",
                filename: finalBase,
              },
              (resp) => {
                if (chrome.runtime.lastError || !resp || !resp.ok) {
                  setFeedback(
                    (resp && resp.error) || "Could not start DASH download.",
                    "error"
                  );
                }
              }
            );
          } else {
            dlBtn.disabled = true;
            dlBtn.textContent = item.audioUrl ? "Merging..." : "Saving...";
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
                updateDownloadBtnLabel(initialSize, initialEst);
                if (chrome.runtime.lastError || !resp || !resp.ok) {
                  setFeedback((resp && resp.error) || "Download failed.", "error");
                } else if (resp.muxed) {
                  setFeedback("Downloading and merging video + audio...", "success");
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

      controls.appendChild(dlBtn);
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
    isYouTubeTab = isYouTubeUrl(tab.url);
    currentTabTitleIsGeneric = isGenericSiteTitle(tab.title || "");
    if (prefillName && tab.title && !currentTabTitleIsGeneric) {
      filenameInput.value = sanitizeBaseName(tab.title);
    } else if (prefillName && currentTabTitleIsGeneric) {
      filenameInput.value = "";
      filenameInput.placeholder = "Auto (uses video caption)";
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

    // 2. Also scan DOM across all frames for direct <video> URLs, Google Drive embeds, & DRM
    const driveFiles = [];
    const seenDrive = new Set();
    const tabDrive = extractDriveInfoFromUrl(tab.url || "");
    if (tabDrive && !seenDrive.has(tabDrive.fileId)) {
      seenDrive.add(tabDrive.fileId);
      driveFiles.push({
        ...tabDrive,
        titleHint: sanitizeBaseName(tab.title || ""),
        reqHeaders: { referer: "https://drive.google.com/", origin: "" },
      });
    }

    try {
      const domRes = await chrome.scripting.executeScript({
        target: { tabId: activeTabId, allFrames: true },
        func: scanDomVideosInFrame,
      });

      const directUrls = [];
      let bestActiveVideo = null;
      for (const entry of domRes || []) {
        const r = entry && entry.result;
        if (!r) continue;
        if (r.hasDrm) drmDetectedOnPage = true;
        if (r.activeVideo && (!bestActiveVideo || r.activeVideo.score > bestActiveVideo.score)) {
          bestActiveVideo = r.activeVideo;
        }
        if (Array.isArray(r.found)) {
          directUrls.push(...r.found);
        }
        if (Array.isArray(r.driveFiles)) {
          for (const df of r.driveFiles) {
            if (df && df.fileId && !seenDrive.has(df.fileId)) {
              seenDrive.add(df.fileId);
              driveFiles.push(df);
            }
          }
        }
      }

      activeVideoInfo = bestActiveVideo;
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

    if (driveFiles.length > 0) {
      const mergedDrive = await new Promise((resolve) => {
        chrome.runtime.sendMessage(
          { type: "ADD_DRIVE_FILES", tabId: activeTabId, files: driveFiles },
          (resp) => {
            void chrome.runtime.lastError;
            resolve(resp);
          }
        );
      });
      if (mergedDrive && Array.isArray(mergedDrive.items)) {
        currentItems = mergedDrive.items;
      }
    }

    // Prefill Save name from the active video caption or Drive filename when the user hasn't typed one
    if (!userEditedFilename) {
      if (activeVideoInfo && activeVideoInfo.caption) {
        filenameInput.value = sanitizeBaseName(activeVideoInfo.caption);
      } else if (!filenameInput.value || /^(video|google drive)$/i.test(filenameInput.value.trim())) {
        const named = currentItems.find((i) => i.isDriveOriginal && i.nameHint && i.nameHint !== "Google Drive Video");
        if (named) filenameInput.value = sanitizeBaseName(named.nameHint);
      }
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
      const savedTxt = msg.savedBytes > 1024 ? ` (saved ${formatBytes(msg.savedBytes)} lossless)` : "";
      setFeedback(`Saved "${msg.filename}"${savedTxt}.`, "success");
    } else if (msg.cancelled) {
      setFeedback("Download cancelled.", "warn");
    } else {
      setFeedback(msg.error || "Download failed.", "error");
    }
  }
});

filenameInput.addEventListener("input", () => {
  userEditedFilename = true;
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
