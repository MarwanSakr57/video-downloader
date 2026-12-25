// netrules.js — "Header sessions": replay the embed player's Referer/Origin on the
// extension's OWN requests (offscreen fetches, service-worker fetches, chrome.downloads).
//
// Why: many video CDNs enforce hotlink / embed-only protection and answer 403 unless the
// request carries the player's Referer (and, for CORS fetches, Origin). Extension requests
// carry no Referer and `Origin: chrome-extension://…`, and both headers are forbidden for
// fetch()/chrome.downloads to set. declarativeNetRequest session rules are the sanctioned
// MV3 mechanism, so each download opens a session that installs a scoped modifyHeaders rule
// and closes it when the download ends.
//
// Scoping (so we never touch the user's normal browsing):
//   * Per-session rule (priority 2): tabIds = [TAB_ID_NONE] + requestDomains = hosts the
//     download actually touches.
//   * Catch-all rule (priority 1): tabIds = [TAB_ID_NONE] + initiatorDomains = [our extension
//     id]. Covers CDN redirects to hosts we could not know in advance. Uses the newest session.
//
// NOTE (verified end-to-end on Chromium 159): DNR rules are NOT applied to requests made by
// chrome.downloads.download(). They do apply to fetch() from the offscreen document and the
// service worker. That's why background.js retries 401/403 direct downloads via offscreen.
//
// Loaded into the service worker via importScripts().

const NR_CATCHALL_RULE_ID = 1;
const NR_FIRST_SESSION_RULE_ID = 1000;
const NR_SESSION_MAX_AGE_MS = 12 * 60 * 60 * 1000; // safety net against leaked sessions
const NR_TAB_ID_NONE =
  chrome.tabs && typeof chrome.tabs.TAB_ID_NONE === "number" ? chrome.tabs.TAB_ID_NONE : -1;

let nrSessions = null; // { [sid]: { ruleId, headers: { referer, origin }, hosts: string[], createdAt } }
let nrLock = Promise.resolve();

// Serialize every rule mutation: updateSessionRules is async and rule ids must not race.
function nrWithLock(fn) {
  const run = nrLock.then(fn, fn);
  nrLock = run.catch(() => {});
  return run;
}

async function nrLoad() {
  if (nrSessions) return;
  try {
    const res = await chrome.storage.session.get(["headerSessions"]);
    nrSessions = res && res.headerSessions && typeof res.headerSessions === "object" ? res.headerSessions : {};
  } catch (_) {
    nrSessions = {};
  }
}

function nrPersist() {
  return chrome.storage.session.set({ headerSessions: nrSessions }).catch(() => {});
}

function nrHostOf(url) {
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:" ? u.hostname.toLowerCase() : "";
  } catch (_) {
    return "";
  }
}

function nrCleanHeaderValue(v) {
  if (typeof v !== "string") return "";
  const s = v.trim();
  // Header values must be single-line; Referer/Origin must be http(s) URLs/origins.
  if (!s || s.length > 2048 || /[\r\n\0]/.test(s) || !/^https?:\/\//i.test(s)) return "";
  return s;
}

function normalizeReqHeaders(h) {
  return {
    referer: nrCleanHeaderValue(h && h.referer),
    origin: nrCleanHeaderValue(h && h.origin).replace(/\/+$/, ""),
  };
}

function nrHeaderOps(headers) {
  // Mirror the player exactly: set what it sent, strip what it did not send.
  // Stripping matters: it removes `Origin: chrome-extension://…`, which embed-only CDNs reject.
  return [
    headers.referer
      ? { header: "referer", operation: "set", value: headers.referer }
      : { header: "referer", operation: "remove" },
    headers.origin
      ? { header: "origin", operation: "set", value: headers.origin }
      : { header: "origin", operation: "remove" },
  ];
}

function nrSessionRule(s) {
  return {
    id: s.ruleId,
    priority: 2,
    action: { type: "modifyHeaders", requestHeaders: nrHeaderOps(s.headers) },
    condition: { tabIds: [NR_TAB_ID_NONE], requestDomains: s.hosts },
  };
}

function nrCatchAllRule(s) {
  return {
    id: NR_CATCHALL_RULE_ID,
    priority: 1,
    action: { type: "modifyHeaders", requestHeaders: nrHeaderOps(s.headers) },
    condition: { tabIds: [NR_TAB_ID_NONE], initiatorDomains: [chrome.runtime.id] },
  };
}

function nrNewestSession() {
  let newest = null;
  for (const s of Object.values(nrSessions)) {
    if (!newest || s.createdAt > newest.createdAt) newest = s;
  }
  return newest;
}

// Apply rule changes and rebuild the catch-all in one atomic update.
async function nrApply(removeIds, addRules) {
  const newest = nrNewestSession();
  const rules = [...addRules];
  if (newest) rules.push(nrCatchAllRule(newest));
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [...new Set([...removeIds, NR_CATCHALL_RULE_ID])],
    addRules: rules,
  });
}

function nrNextRuleId() {
  let max = NR_FIRST_SESSION_RULE_ID - 1;
  for (const s of Object.values(nrSessions)) max = Math.max(max, s.ruleId);
  return max + 1;
}

function nrReapStale() {
  const now = Date.now();
  const removed = [];
  for (const [sid, s] of Object.entries(nrSessions)) {
    if (now - s.createdAt > NR_SESSION_MAX_AGE_MS) {
      removed.push(s.ruleId);
      delete nrSessions[sid];
    }
  }
  return removed;
}

/**
 * Open a header session for a download. Returns a session id, or null if rules could not be
 * installed (the download then proceeds without header replay rather than failing outright).
 */
function openHeaderSession(reqHeaders, urls) {
  return nrWithLock(async () => {
    await nrLoad();
    const stale = nrReapStale();
    const s = {
      ruleId: nrNextRuleId(),
      headers: normalizeReqHeaders(reqHeaders),
      hosts: [...new Set((urls || []).map(nrHostOf).filter(Boolean))],
      createdAt: Date.now(),
    };
    const sid = String(s.ruleId);
    nrSessions[sid] = s;
    try {
      await nrApply([...stale, s.ruleId], s.hosts.length ? [nrSessionRule(s)] : []);
      await nrPersist();
      return sid;
    } catch (err) {
      console.warn("[video-downloader] could not install header rules:", err);
      delete nrSessions[sid];
      await nrPersist();
      return null;
    }
  });
}

/** Extend a session to more hosts (HLS variants/segments on other CDNs). */
function addHeaderSessionHosts(sid, urls) {
  return nrWithLock(async () => {
    if (!sid) return;
    await nrLoad();
    const s = nrSessions[sid];
    if (!s) return;
    const before = s.hosts.length;
    const merged = new Set(s.hosts);
    for (const u of urls || []) {
      const h = nrHostOf(u);
      if (h) merged.add(h);
    }
    if (merged.size === before) return;
    s.hosts = [...merged];
    try {
      await nrApply([s.ruleId], [nrSessionRule(s)]);
      await nrPersist();
    } catch (err) {
      console.warn("[video-downloader] could not extend header rules:", err);
    }
  });
}

function closeHeaderSession(sid) {
  return nrWithLock(async () => {
    if (!sid) return;
    await nrLoad();
    const s = nrSessions[sid];
    if (!s) return;
    delete nrSessions[sid];
    try {
      await nrApply([s.ruleId], []);
    } catch (err) {
      console.warn("[video-downloader] could not remove header rules:", err);
    }
    await nrPersist();
  });
}

// On every service-worker start: drop orphaned rules (e.g. state lost) and rebuild the catch-all.
nrWithLock(async () => {
  await nrLoad();
  try {
    const existing = await chrome.declarativeNetRequest.getSessionRules();
    const valid = new Set(Object.values(nrSessions).map((s) => s.ruleId));
    const orphanIds = existing.map((r) => r.id).filter((id) => id !== NR_CATCHALL_RULE_ID && !valid.has(id));
    await nrApply(orphanIds, []);
  } catch (err) {
    console.warn("[video-downloader] header rule reconciliation failed:", err);
  }
});
