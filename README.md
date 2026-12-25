<div align="center">
  <img src="icons/icon128.png" alt="Video Downloader Logo" width="84" height="84" />
  <h1>Video Downloader</h1>
  <p><strong>Detect and download embedded MP4, WebM, HLS, DASH, and Google Drive videos in highest quality — 100% local.</strong></p>

  <p>
    <a href="https://github.com/MarwanSakr57/video-downloader/releases/latest">
      <img src="https://img.shields.io/badge/Download-v1.4.1%20(.zip)-e11d48?style=for-the-badge&logo=googlechrome&logoColor=white" alt="Download Latest Release" />
    </a>
    <a href="https://marwansakr57.github.io/video-downloader/">
      <img src="https://img.shields.io/badge/Website-GitHub%20Pages-f97316?style=for-the-badge" alt="Website" />
    </a>
    <img src="https://img.shields.io/badge/Edge%20%7C%20Chrome%20%7C%20Brave-Manifest%20V3-0ea5e9?style=for-the-badge" alt="Edge, Chrome, Brave" />
  </p>
</div>

---

## Install in 30 Seconds

> [!TIP]
> **New here?** No coding or store account needed — just download, unzip, and load.

1. **[Download `video-downloader-v1.4.1.zip`](https://github.com/MarwanSakr57/video-downloader/releases/latest)** and **unzip** it into a folder you won't delete.
2. Open **`edge://extensions`** *(or `chrome://extensions` / `brave://extensions`)* and turn on **Developer mode**.
3. Click **Load unpacked** and select the unzipped folder — **done!**

---

## Why Use It?

- **Best Resolution & Bitrate First** — Automatically parses HLS master playlists and ranks variants by resolution, peak/average bitrate, and frame rate (`1080p60 · 6.5 Mbps`, `720p`, etc.) so the highest quality is always pre-selected.
- **Works on Embed-Only CDNs (No 403 Errors)** — Captures the embed player's `Referer` and `Origin` headers and replays them via scoped Manifest V3 `declarativeNetRequest` session rules, with automatic offscreen fallback.
- **Accurate Pre-Download Size Estimates** — Shows exact file sizes for direct videos and measured VBR size estimates (via segment `HEAD` sampling) for HLS streams before you click download, updating live when you switch qualities.
- **Custom Save Names That Stick** — Enforces your exact save name via `onDeterminingFilename` so browser UUIDs or server headers never override it.
- **Social Media & Google Drive Support (With Sound!)** — Automatically merges separate video + audio MP4/fMP4 tracks right in your browser (losslessly, zero external tools) for Facebook, Instagram, and Reddit, plus X, Snapchat, TikTok, and Google Drive originals.
- **Now Playing Highlight & Auto Caption Names** — Detects the video you are actively watching on screen, pins & highlights it at the top with a `NOW PLAYING` badge, collapses duplicate resolutions into one card, and names downloads from the post caption instead of generic `"Facebook"`.
- **Always Saves Playable `.mp4` (TS → MP4 + AES-128 + DASH)** — Losslessly remuxes HLS MPEG-TS streams to universal `.mp4` in-browser (`mux.js`), decrypts non-DRM AES-128 HLS via WebCrypto, and parses & merges DASH (`.mpd`) video + audio streams automatically.
- **100% Local & Private** — Runs entirely inside your browser with zero tracking and zero external servers. *(Respects DRM — Widevine/PlayReady and YouTube anti-bot streams are not supported.)*
