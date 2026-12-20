# ⚡ Universal Direct Link & Stream Converter

[![Version](https://img.shields.io/badge/version-2.0.0-6366f1.svg)](CHANGELOG.md)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Docker](https://img.shields.io/badge/Docker-0--Config%20Ready-2496ED?logo=docker&logoColor=white)](docker-compose.yml)
[![Node.js](https://img.shields.io/badge/Node.js-v20%2B-339933?logo=node.js&logoColor=white)](package.json)
[![Providers](https://img.shields.io/badge/Providers-11%20Supported-10b981)](#-supported-file-hosts-11)
[![Status](https://img.shields.io/badge/Status-Production%20Ready-10b981)]()

> **Convert restricted cloud & file-hosting URLs (Google Drive, Gofile, Dropbox, OneDrive, MEGA, MediaFire, PixelDrain, Buzzheavier, Catbox, GitHub, AnonFilesNew) into direct, high-speed, resume-capable binary streams for Remote Upload, cURL, wget, IDM, FDM, and aria2c — with 0 disk storage.**

---

## 🎯 Why It Exists & Real-World Use Cases

Most file hosts block direct downloads behind browser session cookies, JavaScript countdowns, virus-scan confirmation forms, 302 login redirects, or encrypted client-side payloads. When you paste those links into a **remote uploader**, **seedbox**, **server CLI**, or **download manager**, you end up saving a 5 KB HTML error page instead of your file.

This server acts as a lightweight, self-hosted streaming bridge that turns those links into clean, direct HTTP byte streams:

- **Cloud-to-Cloud Remote Uploads**: Feed Gofile, Google Drive, MEGA, Buzzheavier, or OneDrive links directly into remote upload services (seedboxes, leech bots, rclone relays, cloud storage transfer tools) without downloading to your PC first.
- **500+ GB Multi-Gigabyte Archive Transfers**: Reliably pull huge backups, ISOs, game archives, and datasets across multi-hour connections without stalling, memory bloat, or 5-minute Node.js socket timeouts.
- **Multi-Threaded Download Acceleration**: Works natively with **IDM**, **aria2c** (`-s 16 -x 16`), and **FDM** using standard `Accept-Ranges: bytes` and `206 Partial Content` headers.
- **Decrypt MEGA Links on the Fly**: Stream and decrypt `mega.nz` files and folders over plain HTTP for any downloader or remote uploader — no desktop client or `megatools` required.
- **Zero-Disk VPS Relay**: Run on a cheap VPS with minimal disk space. Bytes stream directly from upstream CDNs to your client in memory with backpressure flow control — nothing is ever written to disk.
- **Automated CLI & Script Pipelines**: Resolve links programmatically via `POST /api/resolve` and pipe clean binary streams straight into `cURL`, `wget`, `aria2c`, or Python scripts.

---

## 🌟 Key Features

- 🚀 **500+ GB Multi-Gigabyte Ready**: Built with a high-throughput **64 MB** sequential chunking pipeline (configurable via `GDRIVE_CHUNK_SIZE_MB`) and Node.js default 5-minute `requestTimeout` disabled (`requestTimeout = 0`, `timeout = 0`).
- 🛡️ **Google Drive Quota & Virus Scan Bypass**: Automatically completes Google's confirmation handshake (`uuid` & `NID` cookies), detects quota-locked HTML pages early (`HTTP 429`), and uses bounded HTTP Range requests to bypass Google's `200 OK` HTML block.
- 🍪 **Bypasses Browser Session Cookies & 302 Redirects**: Fixes Gofile and other host remote-upload failures where downloaders capture HTML login pages instead of actual files.
- 💾 **Zero Disk Storage Architecture**: Pure on-the-fly memory-safe streaming. Bytes pipe directly from upstream CDNs into client connections with drain-safe Node.js backpressure (`res.write` + `drain` raced against `close`/`error`).
- 🔄 **On-The-Fly Session Auto-Recovery (All 11 Hosts)**: If a massive 500 GB file takes hours to download and connections drop, stall (`45s` idle timeout), or session tokens expire mid-stream, the engine refreshes credentials and resumes at the **exact byte offset** with exponential backoff.
- 🧩 **Stream Corruption Guard**: Pins `ETag` via `If-Range`, verifies `Content-Range` start bytes match `currentOffset`, slices any over-delivered bytes to `endLimit`, and aborts cleanly if an upstream ignores `Range` and returns `200 OK` mid-stream.
- ⏩ **Full HTTP Range & Multi-Part Acceleration**: Exposes RFC 5987 headers (`Accept-Ranges: bytes`, `206 Partial Content`, `416 Range Not Satisfiable`, `Content-Disposition`, `Content-Length`, `ETag`, `X-Accel-Buffering: no`). Fully compatible with **IDM**, **aria2c**, and **FDM**.
- 🔒 **Security Hardened in v2**: Zero `eval` / `new Function` / `vm` remote code execution, full SSRF protection (per-service domain allowlists + DNS/IP blocking on every redirect hop), XSS-safe folder UI, escaped CLI snippets, token isolation (never leaks Gofile tokens in URLs), HTTPS preservation for MediaFire, and non-root Docker execution (`USER node`).
- 📱 **Sleek Glassmorphic Web UI**: Real-time provider auto-detection across all 11 hosts, one-click clipboard paste, dynamic metrics (exact byte size, MIME type, stream pipeline), quota warning banner with bypass tip, folder browser with copy-all, and multi-tab command generator (**cURL**, **wget**, **aria2c**, **Python**).

---

## ☁️ Supported File Hosts (11)

| Provider | Input Link Format | Features Handled |
| :--- | :--- | :--- |
| **Google Drive** | `drive.google.com/file/d/<ID>` or `uc?id=<ID>` | Virus-scan confirmation handshake, **64 MB** bounded sequential chunks, quota detection (`429`), auto-session refresh |
| **Gofile** | `gofile.io/d/<ID>` or `store-*.gofile.io/download/...` | Pure SHA-256 website-token (`wt`), server-side token isolation (`tref`), 302 bypass, single-file & folder browsing |
| **Dropbox** | `dropbox.com/s/...` or `dropbox.com/scl/fi/...` | Automatic `dl=1` conversion, size/MIME/filename probe, auto-resume streaming |
| **OneDrive / SharePoint** | `1drv.ms/...`, `onedrive.live.com/...`, `*.sharepoint.com` | OneDrive Shares API (`u!` base64url token) metadata lookup & resilient content streaming |
| **MEGA.nz** | `mega.nz/file/<ID>#<KEY>` or `mega.nz/folder/...` | Sequential on-the-fly streaming decryption via `megajs`, multi-file folder browsing, `Range` & auto-resume |
| **MediaFire** | `mediafire.com/file/<ID>` or `download*.mediafire.com/...` | Dynamic HTML scraping, HTTPS-preserving CDN resolution, auto-resume streaming |
| **PixelDrain** | `pixeldrain.com/u/<ID>` or `pixeldrain.com/l/<ID>` | Official REST API integration, instant metadata lookup, multi-file lists, `HEAD` + `Range` + auto-resume |
| **Buzzheavier** | `buzzheavier.com/<ID>` or `bzzhr.co/<ID>` | `HX-Request` direct redirect resolution for large archives, auto-resume streaming |
| **Catbox / Litterbox** | `files.catbox.moe/...` or `litter.catbox.moe/...` | Direct metadata probe & resilient auto-resume streaming |
| **GitHub** | `github.com/.../releases/download/...` or `/blob/...` | Automatic `/blob/` → `raw.githubusercontent.com` conversion & resilient auto-resume streaming |
| **AnonFilesNew** | `anonfilesnew.com/<ID>/...` | Static safe link extraction (no `eval`/`Function`), redirect resolution & auto-resume streaming |

---

## 🆕 What's New in v2.0.0

See [CHANGELOG.md](CHANGELOG.md) for full details:

- Added **5 new providers**: **Dropbox**, **OneDrive / SharePoint**, **Buzzheavier**, **Catbox / Litterbox**, and **GitHub (Releases & Raw)**.
- Disabled Node.js's default 5-minute `requestTimeout` and added per-chunk idle stall detection (`45s` default).
- Added universal byte-offset auto-resume, `ETag` / `If-Range` pinning, over-delivery slicing, `416` EOF handling, and `206` corruption guard across all providers.
- Fixed the `206` 1-byte probe bug (`extractTotalSizeFromProbe`), Google Drive probe socket leaks, and MEGA async `data`/`end` race conditions.
- Removed RCE vulnerabilities (`new Function` & `vm.runInContext`), added SSRF allowlists + DNS/IP blocking, fixed folder UI XSS, escaped CLI snippets, stopped leaking Gofile tokens in URLs, and switched Docker to non-root `USER node`.

---

## 🚀 Quick Start (0-Config)

### Option 1: Docker Compose (Recommended)

Run with zero configuration:

```bash
git clone https://github.com/Nystic-Shadow/universal-direct-stream-converter.git
cd universal-direct-stream-converter
docker compose up -d --build
```

Open your browser at **`http://localhost:3000`**.

### Option 2: Docker CLI

```bash
docker run -d \
  --name direct-stream-converter \
  -p 3000:3000 \
  --restart unless-stopped \
  ghcr.io/nystic-shadow/universal-direct-stream-converter:latest
```

### Option 3: Local Node.js Setup (v20+)

```bash
git clone https://github.com/Nystic-Shadow/universal-direct-stream-converter.git
cd universal-direct-stream-converter
npm install
npm start
```

---

## 💻 CLI & Remote Upload Usage

Once resolved, you get a clean stream URL you can feed directly into any remote upload tool or terminal command:

### cURL (Resume & Auto-Retry)
```bash
curl -L -C - --retry 10 --retry-delay 5 -o "archive.zip" "http://localhost:3000/api/stream?service=gdrive&id=FILE_ID&name=archive.zip"
```

### wget (Resume & Server Filename)
```bash
wget -c --tries=10 --waitretry=5 --content-disposition "http://localhost:3000/api/stream?service=gdrive&id=FILE_ID&name=archive.zip"
```

### aria2c (16 Parallel Threads for 500+ GB)
```bash
aria2c -c -s 16 -x 16 -k 1M --file-allocation=none --max-tries=10 -o "archive.zip" "http://localhost:3000/api/stream?service=gdrive&id=FILE_ID&name=archive.zip"
```

### Python Streaming Download
```python
import requests

url = "http://localhost:3000/api/stream?service=gdrive&id=FILE_ID&name=archive.zip"
with requests.get(url, stream=True, timeout=(30, 60)) as r:
    r.raise_for_status()
    with open("archive.zip", "wb") as f:
        for chunk in r.iter_content(chunk_size=1048576): # 1 MB buffers
            if chunk:
                f.write(chunk)
```

---

## ⚙️ Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `3000` | HTTP server listen port |
| `PUBLIC_BASE_URL` | *(auto)* | Canonical public URL for generated stream links (e.g. `https://stream.example.com`) |
| `TRUST_PROXY` | `false` | Set `true` behind a trusted reverse proxy (enables `X-Forwarded-Host` / `X-Forwarded-Proto`) |
| `CORS_ORIGIN` | *(open)* | Comma-separated allowed CORS origins |
| `GDRIVE_CHUNK_SIZE_MB` | `64` | Bounded chunk size for Google Drive streaming (`1`–`256` MB) |
| `STREAM_IDLE_TIMEOUT_MS` | `45000` | Per-chunk idle stall timeout before aborting and auto-resuming |
| `STREAM_MAX_RETRIES` | `12` | Max consecutive reconnect/refresh attempts before failing |
| `META_TIMEOUT_MS` | `15000` | Timeout for upstream metadata and `HEAD` probes |
| `GOFILE_TOKEN` | *(auto)* | Optional Gofile account token |
| `GOFILE_SALT` | *(built-in)* | Optional Gofile website-token salt override |

---

## 🔌 REST API Documentation

### 1. Resolve File URL
Resolves metadata and generates a direct streaming endpoint.

- **Endpoint**: `POST /api/resolve`
- **Headers**: `Content-Type: application/json`
- **Request Body**:
  ```json
  {
    "url": "https://drive.google.com/file/d/1A2B3C4D5E6F7G8H9I0J/view"
  }
  ```
- **Response**:
  ```json
  {
    "success": true,
    "data": {
      "id": "1A2B3C4D5E6F7G8H9I0J",
      "service": "Google Drive",
      "type": "file",
      "name": "archive.zip",
      "size": 1048576000,
      "rawSize": 1048576000,
      "sizeFormatted": "1000 MB",
      "mimetype": "application/octet-stream",
      "rawLink": "https://drive.google.com/uc?id=1A2B3C4D5E6F7G8H9I0J&export=download",
      "directStreamUrl": "http://localhost:3000/api/stream?service=gdrive&id=1A2B3C4D5E6F7G8H9I0J&name=archive.zip",
      "quotaExceeded": false,
      "quotaNotice": null,
      "curlCommand": "curl -L -C - -o \"archive.zip\" \"http://localhost:3000/api/stream?service=gdrive&id=1A2B3C4D5E6F7G8H9I0J&name=archive.zip\""
    }
  }
  ```

### 2. Stream Binary Data
Streams raw bytes with HTTP Range, `HEAD`, `ETag`, `X-Accel-Buffering: no`, and flow-control support.

- **Endpoint**: `GET` / `HEAD /api/stream`
- **Query Parameters**:
  - `service`: `gdrive` | `gofile` | `mediafire` | `mega` | `pixeldrain` | `anonfiles` | `dropbox` | `onedrive` | `buzzheavier` | `catbox` | `github`
  - `id`: File ID (for `gdrive` or `pixeldrain`)
  - `url`: Upstream source link (for URL-based providers)
  - `name`: Desired output filename (automatically sanitized)

### 3. Health Check
- **Endpoint**: `GET /api/health`
- **Response**:
  ```json
  {
    "status": "ok",
    "version": "2.0.0",
    "services": [
      "Gofile",
      "Google Drive",
      "MediaFire",
      "MEGA",
      "AnonFilesNew",
      "PixelDrain",
      "Dropbox",
      "OneDrive",
      "Buzzheavier",
      "Catbox",
      "GitHub"
    ],
    "config": {
      "gdriveChunkSizeMB": 64,
      "streamIdleTimeoutMs": 45000,
      "streamMaxRetries": 12,
      "requestTimeout": "disabled (multi-hour 500GB+ ready)"
    }
  }
  ```

---

## 🛠️ Architecture & Under the Hood

```text
[Client / Remote Uploader / IDM / aria2c]
       │
       │ HTTP GET / HEAD (with optional Range: bytes=A-B)
       ▼
┌──────────────────────────────────────────────────────────┐
│ Universal Direct Stream Converter v2 (Node.js / Express) │
│ ──────────────────────────────────────────────────────── │
│ 1. SSRF Guard (domain allowlist + DNS/IP per redirect)   │
│ 2. Safe Probe (200-only Content-Length size fallback)    │
│ 3. Zero-Storage Memory Pipe (drain-safe backpressure)    │
│ 4. 64 MB Sequential Chunker + Idle Stall Timer (45s)     │
│ 5. Byte-Offset Auto-Resume + ETag / If-Range Pinning     │
│ 6. 206-vs-200 Corruption Guard + Over-Delivery Slicing   │
│ 7. X-Accel-Buffering: no  |  requestTimeout = 0          │
└──────────────────────────────────────────────────────────┘
       │
       │ Authenticated / Bounded Range / Decrypt Handshake
       ▼
[11 Cloud Storage Providers: Google Drive / Gofile / Dropbox / OneDrive / MEGA / MediaFire / PixelDrain / Buzzheavier / Catbox / GitHub / AnonFilesNew]
```

### Why Google Drive Fails on Full Downloads & How We Fix It
Google Drive limits direct downloads when an item receives high traffic ("Quota exceeded for this file"). Standard open-ended requests (`Range: bytes=0-` or no range) often return a `200 OK` HTML error page. However, Google's CDN can continue to honor **bounded HTTP Range requests** (e.g. `bytes=0-67108863`).

This server negotiates the virus-scan UUID and cookies, probes the exact file size safely (never trusting `Content-Length: 1` from a `206` probe), and streams sequential **64 MB** chunks transparently. To the downloader (`cURL`, `IDM`, `aria2c`, browser), it appears as one continuous, uninterrupted binary stream with exact `Content-Length`, `ETag`, and full resume capabilities. If Google still locks the file completely, the server returns HTTP `429` immediately and the UI shows the **"Make a copy"** bypass tip.

---

## 🩺 Troubleshooting

- **Google Drive returns HTTP `429` (Quota Exceeded)**: Open the file in Google Drive → click **"Make a copy"** to your own Drive → paste the copied link here to stream with a fresh quota.
- **Reverse proxy drops long downloads**: Make sure Nginx/Caddy respects `X-Accel-Buffering: no` and has `proxy_read_timeout` / `proxy_send_timeout` raised or disabled.
- **`aria2c` hangs before downloading 500+ GB**: Always pass `--file-allocation=none` so it doesn't stall pre-allocating disk space.

---

## 📄 License

MIT License &copy; 2026 [Nystic-Shadow](https://github.com/Nystic-Shadow). Contributions and pull requests are welcome!
