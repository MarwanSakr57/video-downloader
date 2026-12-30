const statusBox = document.getElementById("statusBox");
const statusText = document.getElementById("statusText");
const filenameSection = document.getElementById("filenameSection");
const filenameInput = document.getElementById("filenameInput");
const mediaListEl = document.getElementById("mediaList");
const emptyStateEl = document.getElementById("emptyState");
const checkUpdateBtn = document.getElementById("checkUpdateBtn");
const refreshBtn = document.getElementById("refreshBtn");
const clearBtn = document.getElementById("clearBtn");
const feedback = document.getElementById("feedback");
const updateBanner = document.getElementById("updateBanner");
const updateText = document.getElementById("updateText");
const updateLink = document.getElementById("updateLink");
const dismissUpdateBtn = document.getElementById("dismissUpdateBtn");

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

  const cleanText = (s) =>
    String(s || "")
      .replace(/[\r\n\t]+/g, " ")
      .replace(/\s*\.\.\.\s*(see more|more)$/i, "")
      .replace(/\s*(see more|less)$/i, "")
      .replace(/\s+/g, " ")
      .trim();

  const isUiNoise = (s) => {
    if (!s || s.length < 2) return true;
    if (
      /^(facebook|watch|reels?|instagram|reddit|tiktok|snapchat|spotlight|play|pause|mute|unmute|audio|audio is muted|video|like|comment|share|save|follow|following|join|sponsored|promoted|suggested for you|most relevant|all reactions:?|live|original audio|see more|see less|more|hide|close|back|next|previous|verified|verified account|for you|explore|\d+\s*[smhdw]|\d+:\d+(\s*\/\s*\d+:\d+)?|[\d.,]+[km]?\s*(mins?|hrs?|hours?|days?|weeks?|views?|likes?|comments?|shares?|upvotes?))$/i.test(
        s
      )
    ) {
      return true;
    }
    if (!/\s/.test(s) && s.length >= 16 && /[A-Z]/.test(s) && /[a-z]/.test(s) && /\d/.test(s)) {
      return true;
    }
    return false;
  };

  function formatAuthorAndCaption(author, caption) {
    const a = cleanText(author).replace(/^@+/, "").trim();
    const c = cleanText(caption).trim();
    const hasReadable = (s) => /[\p{L}\p{N}]{2,}/u.test(s);
    const aOk = a && !isUiNoise(a) && hasReadable(a);
    const cOk = c && !isUiNoise(c) && hasReadable(c);
    if (aOk && cOk) {
      if (c.toLowerCase().startsWith(a.toLowerCase())) return c.slice(0, 85).trim();
      return `${a.slice(0, 28)} - ${c}`.slice(0, 85).trim();
    }
    if (aOk) return a.slice(0, 60).trim();
    if (cOk) return c.slice(0, 80).trim();
    return "";
  }

  function extractCaptionForVideo(v) {
    const trimLabel = (s) => s.slice(0, 85).trim();

    // --- Site-specific high-accuracy extractors (Author + Caption) ---

    // 1. Reddit (Shreddit web components + classic/new Reddit)
    if (host.includes("reddit.com")) {
      const post = closestDeep(v, 'shreddit-post, [data-testid="post-container"], article');
      if (post) {
        let title = cleanText(post.getAttribute && post.getAttribute("post-title"));
        if (isUiNoise(title)) {
          for (const sel of ['[slot="title"]', 'a[slot="full-post-link"]', 'h1', 'h3']) {
            const n = post.querySelector(sel);
            const t = cleanText(n && n.textContent);
            if (!isUiNoise(t)) { title = t; break; }
          }
        }
        const author = cleanText(post.getAttribute && post.getAttribute("author"));
        const combined = formatAuthorAndCaption(author, title);
        if (combined) return combined;
      }
    }

    // 2. Instagram (Feed posts, Reels, Stories)
    if (host.includes("instagram.com")) {
      let igBox = closestDeep(v, 'article, [role="dialog"], section, main');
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
        let author = "";
        for (const a of igBox.querySelectorAll('a[href^="/"]')) {
          const href = a.getAttribute("href") || "";
          if (/^\/(explore|reels?|p|direct|accounts|stories|tags|audio)\b/i.test(href)) continue;
          const t = cleanText(a.textContent);
          if (!isUiNoise(t) && t.length >= 2) { author = t; break; }
        }
        let caption = "";
        for (const sel of ['h1', 'span[dir="auto"]', 'div[dir="auto"]']) {
          for (const n of igBox.querySelectorAll(sel)) {
            if (n.closest("video, header, nav, button, [role='button']")) continue;
            const t = cleanText(n.textContent);
            if (!isUiNoise(t) && t.length >= 6 && /\s/.test(t)) { caption = t; break; }
          }
          if (caption) break;
        }
        const combined = formatAuthorAndCaption(author, caption);
        if (combined) return combined;
      }
    }

    // 3. X / Twitter
    if (host.includes("x.com") || host.includes("twitter.com")) {
      const tweet = closestDeep(v, 'article[data-testid="tweet"], article');
      if (tweet) {
        const userEl = tweet.querySelector('[data-testid="User-Name"] span');
        const txtEl = tweet.querySelector('[data-testid="tweetText"]');
        const combined = formatAuthorAndCaption(userEl && userEl.textContent, txtEl && txtEl.textContent);
        if (combined) return combined;
      }
    }

    // 4. TikTok (For You feed, Following, Profile modal, /video/ page)
    if (host.includes("tiktok.com")) {
      let item = closestDeep(
        v,
        '[data-e2e="recommend-list-item-container"], [data-e2e="browse-video"], article, [data-scroll-index]'
      );
      if (!item) {
        let el = v.parentElement;
        for (let d = 0; d < 10 && el; d++) {
          if (el.querySelectorAll && el.querySelectorAll("video").length > 1) break;
          item = el;
          el = el.parentElement;
        }
      }
      if (item) {
        let author = "";
        for (const sel of [
          '[data-e2e="video-author-uniqueid"]',
          '[data-e2e="browse-username"]',
          'h3[data-e2e*="author"]',
          'a[href^="/@"]',
        ]) {
          const n = item.querySelector(sel);
          if (!n) continue;
          let t = cleanText(n.textContent);
          if (!t && n.getAttribute("href")) {
            const hm = n.getAttribute("href").match(/^\/@([^/?#]+)/);
            if (hm) t = hm[1];
          }
          if (!isUiNoise(t)) { author = t; break; }
        }
        let caption = "";
        for (const sel of ['[data-e2e="video-desc"]', '[data-e2e="browse-video-desc"]', 'h1']) {
          const n = item.querySelector(sel);
          const t = cleanText(n && n.textContent);
          if (!isUiNoise(t)) { caption = t; break; }
        }
        const combined = formatAuthorAndCaption(author, caption);
        if (combined) return combined;
      }
    }

    // 5. Facebook & general embed sites (Author + Caption)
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

      let caption = "";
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
          if (!isUiNoise(t) && t.length >= 5) { caption = t; break; }
        }
        if (caption) break;
      }
      if (!caption) {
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
            caption = t;
            break;
          }
        }
      }

      let author = "";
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
          if (!isUiNoise(t)) { author = t; break; }
        }
        if (author) break;
      }

      const combined = formatAuthorAndCaption(author, caption);
      if (combined) return combined;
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
    const videoUrls = [];
    const src = v.currentSrc || v.src || "";
    if (/^https?:\/\//i.test(src)) {
      videoUrls.push(src);
      found.push({ url: src, mime: "video/mp4", reqHeaders: headersFor(src, v) });
    }
    const sources = Array.from(v.querySelectorAll("source"));
    for (const s of sources) {
      if (s.src && /^https?:\/\//i.test(s.src)) {
        videoUrls.push(s.src);
        found.push({ url: s.src, mime: s.type || "video/mp4", reqHeaders: headersFor(s.src, v) });
      }
    }

    // Score each <video> to identify which one the user is currently watching on screen.
    // Must actually be visible in the viewport (prevents off-screen preloaded TikTok/Reels videos winning).
    const rect = v.getBoundingClientRect();
    const visW = Math.max(0, Math.min(rect.right, window.innerWidth) - Math.max(rect.left, 0));
    const visH = Math.max(0, Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0));
    const visibleArea = visW * visH;
    if (visibleArea < 10000) continue;

    const isPlaying = !v.paused && !v.ended && v.readyState >= 2;
    const centerY = (rect.top + rect.bottom) / 2;
    const distFromCenter = Math.abs(centerY - window.innerHeight / 2);
    const centerBonus = Math.max(0, 500000 - distFromCenter * 500);
    const score = (isPlaying ? 1e9 : 0) + visibleArea + centerBonus;

    if (score > bestScore) {
      bestScore = score;
      let videoId = "";
      const xgWrap = closestDeep(v, '[id^="xgwrapper-"]');
      if (xgWrap && xgWrap.id) {
        const xm = xgWrap.id.match(/xgwrapper-\d+-(\d{10,})/);
        if (xm) videoId = xm[1];
      }
      if (!videoId) {
        const itemContainer = closestDeep(v, '[data-e2e="recommend-list-item-container"], [data-e2e="browse-video"], article');
        if (itemContainer) {
          const vidLink = itemContainer.querySelector('a[href*="/video/"]');
          const m = vidLink && (vidLink.getAttribute("href") || "").match(/\/video\/(\d+)/);
          if (m) videoId = m[1];
        }
      }
      if (!videoId) {
        const pm = location.pathname.match(/\/video\/(\d+)/);
        if (pm) videoId = pm[1];
      }
      activeVideo = {
        playing: isPlaying,
        caption: extractCaptionForVideo(v),
        urls: videoUrls,
        videoId,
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

  // Identify the video the user is actively watching:
  // 1) Exact or base-URL match against the on-screen <video> element's src (fixes TikTok preloading next video!)
  // 2) Video ID match if present in URL
  // 3) Fallback to most recently active stream + height match (for MSE blob: players)
  let nowPlayingId = null;
  if (currentItems.length > 0) {
    const urlBase = (u) => {
      try {
        const p = new URL(u);
        return `${p.origin}${p.pathname}`;
      } catch (_) {
        return u;
      }
    };
    const urlPath = (u) => {
      try {
        return new URL(u).pathname;
      } catch (_) {
        return "";
      }
    };

    if (activeVideoInfo && Array.isArray(activeVideoInfo.urls) && activeVideoInfo.urls.length > 0) {
      const exactSet = new Set(activeVideoInfo.urls);
      const baseSet = new Set(activeVideoInfo.urls.map(urlBase));
      const pathSet = new Set(activeVideoInfo.urls.map(urlPath).filter((p) => p.length > 20));
      const directMatch =
        currentItems.find((it) => exactSet.has(it.url)) ||
        currentItems.find((it) => baseSet.has(urlBase(it.url))) ||
        currentItems.find((it) => pathSet.has(urlPath(it.url)));
      if (directMatch) nowPlayingId = directMatch.id;
    }

    if (!nowPlayingId && activeVideoInfo && activeVideoInfo.videoId) {
      const idMatch = currentItems.find((it) => it.url && it.url.includes(activeVideoInfo.videoId));
      if (idMatch) nowPlayingId = idMatch.id;
    }

    if (!nowPlayingId) {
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

// Runs in world: "MAIN" on TikTok so we can read the exact stream URLs, username, and caption
// directly from the on-screen <video>'s React Fiber / xgplayer props (solves blob: + preloading!).
function probeActiveTikTokMainWorld() {
  if (!/tiktok\.com$/i.test(location.hostname)) return null;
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
  let videoId = "";
  let author = "";
  let desc = "";

  function inspectCandidate(obj) {
    if (!obj || typeof obj !== "object") return false;
    const item = obj.itemStruct || obj.item || obj.aweme || obj.data || obj;
    if (!item || typeof item !== "object") return false;
    const vid = item.video || (item.videoData && item.videoData.video);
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
    if (typeof item.id === "string" && /^\d{10,}$/.test(item.id) && !videoId) videoId = item.id;
    if (item.author && typeof item.author === "object" && !author) {
      author = item.author.uniqueId || item.author.nickname || "";
    } else if (typeof item.author === "string" && !author) {
      author = item.author;
    }
    if (typeof item.desc === "string" && item.desc.trim() && !desc) desc = item.desc.trim();
    return urls.length > 0 && (Boolean(author) || Boolean(desc));
  }

  // Walk DOM ancestors -> React Fiber chain (bounded to avoid slow traversal)
  let el = bestV;
  for (let depth = 0; depth < 14 && el; depth++, el = el.parentElement) {
    if (el.id && !videoId) {
      const m = el.id.match(/xgwrapper-\d+-(\d{10,})/);
      if (m) videoId = m[1];
    }
    const fiberKey = Object.keys(el).find(
      (k) => k.startsWith("__reactFiber$") || k.startsWith("__reactProps$") || k.startsWith("__reactInternalInstance$")
    );
    if (!fiberKey) continue;
    let node = el[fiberKey];
    for (let hops = 0; hops < 30 && node; hops++) {
      const props = node.memoizedProps || node;
      if (props && typeof props === "object") {
        if (inspectCandidate(props)) break;
        for (const key of ["data", "item", "itemInfo", "videoData", "aweme", "props"]) {
          if (props[key] && inspectCandidate(props[key])) break;
        }
      }
      if (urls.length > 0 && author) break;
      node = node.return;
    }
    if (urls.length > 0 && author) break;
  }

  return {
    playing: !bestV.paused && !bestV.ended && bestV.readyState >= 2,
    urls,
    videoId,
    author,
    desc,
    width: bestV.videoWidth || 0,
    height: bestV.videoHeight || 0,
    score: bestScore,
  };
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

      // On TikTok, <video> uses a blob: URL and preloads the next video underneath;
      // read the exact active video's playAddr + author + desc from React Fiber in MAIN world!
      if (/tiktok\.com/i.test(tab.url || "")) {
        try {
          const ttRes = await chrome.scripting.executeScript({
            target: { tabId: activeTabId },
            world: "MAIN",
            func: probeActiveTikTokMainWorld,
          });
          const tt = ttRes && ttRes[0] && ttRes[0].result;
          if (tt) {
            const cleanPart = (s) => String(s || "").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
            const hasReadable = (s) => /[\p{L}\p{N}]{2,}/u.test(s);
            const a = cleanPart(tt.author).replace(/^@+/, "");
            const d = cleanPart(tt.desc);
            let combinedCaption = "";
            if (a && hasReadable(a) && d && hasReadable(d)) {
              combinedCaption = `${a.slice(0, 28)} - ${d}`.slice(0, 85).trim();
            } else if (a && hasReadable(a)) {
              combinedCaption = a.slice(0, 60).trim();
            } else if (d && hasReadable(d)) {
              combinedCaption = d.slice(0, 80).trim();
            }
            activeVideoInfo = {
              ...(activeVideoInfo || {}),
              playing: tt.playing,
              urls: [...new Set([...(tt.urls || []), ...((activeVideoInfo && activeVideoInfo.urls) || [])])],
              videoId: tt.videoId || (activeVideoInfo && activeVideoInfo.videoId) || "",
              caption: combinedCaption || (activeVideoInfo && activeVideoInfo.caption) || "",
              width: tt.width || (activeVideoInfo && activeVideoInfo.width) || 0,
              height: tt.height || (activeVideoInfo && activeVideoInfo.height) || 0,
            };
          }
        } catch (_) {}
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

async function checkAndRenderUpdateBanner(force = false) {
  if (!updateBanner) return;
  if (force && checkUpdateBtn) {
    checkUpdateBtn.disabled = true;
    setFeedback("Checking for updates...");
  }
  try {
    const info = await new Promise((resolve) => {
      chrome.runtime.sendMessage({ type: "CHECK_UPDATE", force }, (resp) => {
        void chrome.runtime.lastError;
        resolve(resp || { hasUpdate: false });
      });
    });

    if (!info || !info.hasUpdate || !info.latestVersion) {
      if (force) {
        const cur = (info && info.currentVersion) || chrome.runtime.getManifest().version || "";
        setFeedback(`You're up to date (v${cur}).`, "success");
      }
      return;
    }

    if (!force) {
      const stored = await chrome.storage.local.get(["dismissedUpdateVersion"]);
      if (stored && stored.dismissedUpdateVersion === info.latestVersion) return;
    }

    updateText.textContent = `v${info.latestVersion} available`;
    updateLink.href = info.zipUrl || info.releaseUrl || "https://github.com/MarwanSakr57/video-downloader/releases/latest";
    updateBanner.classList.remove("hidden");
    if (force) {
      setFeedback(`Update v${info.latestVersion} is available!`, "success");
    }

    dismissUpdateBtn.onclick = () => {
      updateBanner.classList.add("hidden");
      chrome.storage.local.set({ dismissedUpdateVersion: info.latestVersion }).catch(() => {});
    };
  } catch (_) {
    if (force) setFeedback("Could not check for updates.", "error");
  } finally {
    if (force && checkUpdateBtn) checkUpdateBtn.disabled = false;
  }
}

if (checkUpdateBtn) {
  checkUpdateBtn.addEventListener("click", () => checkAndRenderUpdateBanner(true));
}

document.addEventListener("DOMContentLoaded", () => {
  loadTabMedia(true);
  checkAndRenderUpdateBanner(false);
});
