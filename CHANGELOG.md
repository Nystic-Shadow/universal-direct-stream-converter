# Changelog

All notable changes to **Universal Direct Stream Converter** are documented in this file.

## [2.0.0] - 2026-12-20

### New Cloud & File-Host Providers (11 Total)
- **Dropbox** (`dropbox.com`, `*.dropboxusercontent.com`) — automatic `dl=1` conversion, metadata probe, and auto-resume streaming.
- **OneDrive / SharePoint** (`1drv.ms`, `onedrive.live.com`, `*.sharepoint.com`) — OneDrive Shares API (`u!` base64url) metadata & content streaming.
- **Buzzheavier** (`buzzheavier.com`, `bzzhr.co`) — `HX-Request` direct redirect resolution for large archives.
- **Catbox / Litterbox** (`files.catbox.moe`, `litter.catbox.moe`) — direct metadata probe & resilient streaming.
- **GitHub Releases & Raw** (`github.com/.../releases/download/...`, `github.com/.../blob/...`, `raw.githubusercontent.com`) — automatic `/blob/` → raw conversion & resilient streaming.
- All new providers reuse the SSRF-guarded `safeFetch()` + `runResilientHttpStream()` pipeline with per-chunk idle timeouts and byte-offset auto-resume.

### Reliability & 500+ GB Streaming Fixes
- **Disabled Node.js 5-minute default `requestTimeout`** (`server.requestTimeout = 0`, `server.timeout = 0`, `res.setTimeout(0)`). In Node 18+/20+, long multi-hour downloads were previously killed at the 5-minute mark.
- **Per-chunk idle stall detection**: Added `pipeUpstreamWithIdleTimeout()` using `AbortController` so hung TCP connections abort after `STREAM_IDLE_TIMEOUT_MS` (default `45s`) and automatically retry — while active multi-hour transfers never time out.
- **Universal auto-resume across ALL providers**: Upgraded Gofile, MediaFire, AnonFilesNew, PixelDrain, Google Drive, and MEGA to resume mid-stream at the exact `currentOffset` byte with exponential backoff (up to `STREAM_MAX_RETRIES`, default `12`).
- **Stream corruption guard on resume**: If an upstream server ignores the `Range` header during a resume and returns `200 OK` instead of `206 Partial Content`, the stream aborts cleanly instead of duplicating byte 0 into the middle of the file. Also validates that `Content-Range` start byte matches `currentOffset` and pins `ETag` via `If-Range`.
- **Fixed Google Drive chunk size mismatch**: Default chunk size is now **64 MB** (`GDRIVE_CHUNK_SIZE_MB=64`) matching the documentation (was hardcoded to 32 MB in v1).
- **Fixed leaked Google Drive probe sockets**: Always cancels unused `probeRes.body` in `/api/stream` (previously only done in `/api/resolve`).
- **Drain-safe backpressure**: Races `res.once('drain')` against `close` and `error` so stalled/dropped clients can never hang a promise forever.
- **Fixed `206` 1-byte probe bug (`extractTotalSizeFromProbe`)**: Never falls back to `Content-Length` on `206 Partial Content` responses so a `bytes 0-0/*` probe can never misreport a 500+ GB file as 1 byte.
- **Fixed bounded-chunk `416` EOF handling**: When `totalSize` is unknown and bounded chunking hits HTTP `416` after receiving bytes, ends cleanly instead of retrying and failing.
- **Added over-delivery slicing**: Caps every written chunk to `endLimit - currentOffset + 1` so misbehaving CDNs can never violate `Content-Length`.
- **Fixed MEGA async `data`/`end` race condition**: Replaced `stream.on('data', async ...)` with sequential `for await (const chunk of stream)` iteration, idle stall timer, and strict byte slicing.
- **Early Google Drive `429` quota detection in `/api/stream`**: Detects silent HTML quota pages before sending `200 OK` headers.
- **Proper disconnect detection**: Switched from `req.on('close')` to `res.on('close')` (checking `!res.writableEnded`) and immediately aborts the active upstream `AbortController` to stop wasted bandwidth.
- **Reverse-proxy streaming header**: Added `X-Accel-Buffering: no`, TCP `setNoDelay(true)`, and `setKeepAlive(true, 30000)` so Nginx/Caddy proxies do not buffer 500+ GB streams to disk.
- **Complete `HEAD` and `Range` support**: Added `HEAD` handling for PixelDrain, suffix ranges (`bytes=-N`), clamping, and `416 Range Not Satisfiable` responses across all services.
- **Graceful shutdown**: Handles `SIGTERM` and `SIGINT` cleanly for Docker restarts.

### Security Fixes
- **Removed Remote Code Execution (RCE) in AnonFilesNew**: Eliminated `new Function(...)` execution on scraped `<script>` tags; replaced with pure static URL, base64 literal, and `String.fromCharCode` parsing.
- **Removed unsafe `vm.runInContext()` execution**: Eliminated downloading and executing remote `wt.obf.js` from Gofile; WT tokens are computed purely via SHA-256.
- **Added SSRF protection (`safeFetch` + `assertSafePublicUrl`)**:
  - Anchored host detection to parsed `hostname` instead of substring regexes.
  - Enforced per-service domain allowlists.
  - Blocked loopback, RFC1918 private, CGNAT, link-local/metadata (`169.254.169.254`), and multicast IPs — including IPv4-mapped IPv6 and DNS resolution checks on every redirect hop.
  - Rejected `service=generic` open-proxy requests.
- **Fixed XSS in folder listing UI**: Rewrote `renderFolderList()` in `public/app.js` using safe DOM APIs (`createElement` + `textContent`) and URL protocol validation.
- **Stopped leaking Gofile `accountToken` in URLs**: Server-cached tokens are never placed in query strings; user-supplied tokens use opaque short-lived in-memory references (`tref`).
- **Stopped downgrading MediaFire HTTPS to HTTP**: Preserves `https://` for MediaFire CDN links.
- **Sanitized filenames & `Content-Disposition`**: Prevents path traversal, CR/LF, and header injection.
- **Hardened `baseUrl` & CORS**: Added `PUBLIC_BASE_URL`, opt-in `TRUST_PROXY`, sanitized forwarded headers, and optional `CORS_ORIGIN`.
- **Non-root Docker container**: Switched `Dockerfile` to run as `USER node`.

### Bug Fixes & Cleanup
- Fixed `curl` CLI snippet to use `-C - --retry 10 -o "<filename>"` (previously `-O` saved files as `stream` with no resume).
- Added `-c` resume and `--file-allocation=none` to `aria2c` snippet (essential for 500+ GB files).
- Properly escaped shell and Python string literals in all generated CLI snippets.
- Returned clear HTTP `400` for unsupported URLs instead of falling through to `resolveGofile()`.
- Removed unused dead code and hardcoded fallback token from `public/app.js`.
- Added `clearTimeout` cleanup in `finally` blocks for all timed requests.
- Added `CHANGELOG.md` and updated `README.md` for v2.0.0.

## [1.0.0] - 2026
- Initial release with Gofile, Google Drive, MediaFire, MEGA, PixelDrain, and AnonFilesNew support.
