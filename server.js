'use strict';

const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const dns = require('dns').promises;
const net = require('net');
const path = require('path');
const fs = require('fs');
const { File: MegaFile } = require('megajs');

const app = express();

// -------------------------------------------------------------
// CONFIGURATION (Environment Variables)
// -------------------------------------------------------------
const PORT = parseInt(process.env.PORT, 10) || 3000;
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
const TRUST_PROXY = process.env.TRUST_PROXY === 'true' || process.env.TRUST_PROXY === '1';
const CORS_ORIGIN = process.env.CORS_ORIGIN || '';

const DEFAULT_SALT = process.env.GOFILE_SALT || '12af056dacea0b';
const DEFAULT_USER_AGENT =
  process.env.USER_AGENT ||
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const DEFAULT_LANGUAGE = 'en-US';

const GDRIVE_CHUNK_SIZE_MB = Math.max(1, Math.min(256, parseInt(process.env.GDRIVE_CHUNK_SIZE_MB, 10) || 64));
const GDRIVE_CHUNK_SIZE = GDRIVE_CHUNK_SIZE_MB * 1024 * 1024;
const STREAM_IDLE_TIMEOUT_MS = Math.max(5000, parseInt(process.env.STREAM_IDLE_TIMEOUT_MS, 10) || 45000);
const STREAM_MAX_RETRIES = Math.max(1, Math.min(50, parseInt(process.env.STREAM_MAX_RETRIES, 10) || 12));
const META_TIMEOUT_MS = Math.max(3000, parseInt(process.env.META_TIMEOUT_MS, 10) || 15000);
const MAX_REDIRECTS = 5;
const ALLOW_PRIVATE_IPS = process.env.ALLOW_PRIVATE_IPS === 'true';

const TOKEN_CACHE_FILE = path.join(__dirname, '.gofile_token');
let cachedGofileToken = process.env.GOFILE_TOKEN || null;
if (!cachedGofileToken) {
  try {
    if (fs.existsSync(TOKEN_CACHE_FILE)) {
      const saved = fs.readFileSync(TOKEN_CACHE_FILE, 'utf8').trim();
      if (saved) cachedGofileToken = saved;
    }
  } catch (_) {}
}

// Opaque in-memory map for user-supplied Gofile tokens so raw tokens never appear in stream URLs
const ephemeralTokenStore = new Map();
const EPHEMERAL_TOKEN_TTL_MS = 6 * 60 * 60 * 1000;
const EPHEMERAL_TOKEN_MAX = 500;

function storeEphemeralToken(token) {
  if (!token || !token.trim()) return null;
  const now = Date.now();
  // Prune expired entries
  if (ephemeralTokenStore.size >= EPHEMERAL_TOKEN_MAX) {
    for (const [k, v] of ephemeralTokenStore.entries()) {
      if (v.expiresAt <= now) ephemeralTokenStore.delete(k);
    }
    if (ephemeralTokenStore.size >= EPHEMERAL_TOKEN_MAX) {
      const firstKey = ephemeralTokenStore.keys().next().value;
      if (firstKey) ephemeralTokenStore.delete(firstKey);
    }
  }
  const ref = crypto.randomBytes(16).toString('hex');
  ephemeralTokenStore.set(ref, { token: token.trim(), expiresAt: now + EPHEMERAL_TOKEN_TTL_MS });
  return ref;
}

function getEphemeralToken(ref) {
  if (!ref || typeof ref !== 'string') return null;
  const entry = ephemeralTokenStore.get(ref);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    ephemeralTokenStore.delete(ref);
    return null;
  }
  return entry.token;
}

// -------------------------------------------------------------
// EXPRESS MIDDLEWARE
// -------------------------------------------------------------
app.disable('x-powered-by');
if (TRUST_PROXY) {
  app.set('trust proxy', 1);
}
app.use(
  cors(
    CORS_ORIGIN
      ? { origin: CORS_ORIGIN.split(',').map((s) => s.trim()) }
      : undefined
  )
);
app.use(express.json({ limit: '64kb' }));
app.use(express.urlencoded({ extended: true, limit: '64kb' }));
app.use(express.static(path.join(__dirname, 'public')));

// -------------------------------------------------------------
// UTILITY HELPERS
// -------------------------------------------------------------
function formatBytes(bytes) {
  if (bytes === null || bytes === undefined || isNaN(bytes) || bytes < 0) return 'Direct stream';
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const i = Math.min(sizes.length - 1, Math.floor(Math.log(bytes) / Math.log(k)));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`;
}

function sanitizeFilename(rawName, fallback = 'download') {
  if (!rawName || typeof rawName !== 'string') return fallback;
  // Decode once if URI-encoded, safely
  let name = rawName;
  try {
    name = decodeURIComponent(rawName);
  } catch (_) {}
  // Strip directory paths, control chars, quotes, and newlines
  name = path.basename(name.replace(/\\/g, '/'));
  name = name.replace(/[\r\n\t\0-\x1f\x7f"<>:|?*]/g, '_').trim();
  if (!name || name === '.' || name === '..') return fallback;
  return name.slice(0, 240);
}

function formatContentDisposition(filename) {
  const safe = sanitizeFilename(filename, 'download');
  const asciiFallback = safe.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(safe).replace(/['()*]/g, (c) =>
    '%' + c.charCodeAt(0).toString(16).toUpperCase()
  );
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

function getBaseUrl(req) {
  if (PUBLIC_BASE_URL) return PUBLIC_BASE_URL;
  const hostHeader = (TRUST_PROXY && req.get('x-forwarded-host')) || req.get('host') || `localhost:${PORT}`;
  const rawHost = hostHeader.split(',')[0].trim();
  // Only allow valid host[:port] characters
  const safeHost = /^[a-zA-Z0-9.\-:\[\]]+$/.test(rawHost) ? rawHost : `localhost:${PORT}`;
  const rawProto = ((TRUST_PROXY && req.get('x-forwarded-proto')) || req.protocol || 'http').split(',')[0].trim().toLowerCase();
  const safeProto = rawProto === 'https' ? 'https' : 'http';
  return `${safeProto}://${safeHost}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function escapeShellArg(str) {
  return String(str || '').replace(/([\\"$`])/g, '\\$1').replace(/[\r\n\0]/g, '');
}

function parseContentRangeTotal(crHeader) {
  if (!crHeader) return null;
  const m = String(crHeader).match(/bytes\s+(?:\d+-\d+|\*)\/(\d+)/i);
  return m ? parseInt(m[1], 10) : null;
}

/**
 * Safely extracts total file size from a HEAD or Range: bytes=0-0 probe response.
 * CRITICAL: Never falls back to Content-Length on a 206 Partial Content response
 * (otherwise a 1-byte probe with unknown total would report totalSize = 1).
 */
function extractTotalSizeFromProbe(probeRes) {
  if (!probeRes) return null;
  const fromRange = parseContentRangeTotal(probeRes.headers.get('content-range'));
  if (fromRange !== null && fromRange > 0) return fromRange;
  if (probeRes.status === 200) {
    const cl = probeRes.headers.get('content-length');
    if (cl !== null) {
      const parsed = parseInt(cl, 10);
      if (!isNaN(parsed) && parsed > 0) return parsed;
    }
  }
  return null;
}

function parseContentRangeStart(crHeader) {
  if (!crHeader) return null;
  const m = String(crHeader).match(/bytes\s+(\d+)-(\d+)\/(\d+|\*)/i);
  return m ? parseInt(m[1], 10) : null;
}

/**
 * Parses an HTTP Range header against an optional totalSize.
 * Supports: bytes=start-end, bytes=start-, bytes=-suffix.
 */
function parseByteRange(rangeHeader, totalSize) {
  if (!rangeHeader) {
    return { isRange: false, start: 0, end: totalSize ? totalSize - 1 : null };
  }
  const m = String(rangeHeader).trim().match(/^bytes=(\d*)-(\d*)$/i);
  if (!m || (!m[1] && !m[2])) {
    return { invalid: true };
  }

  let start;
  let end;

  if (!m[1] && m[2]) {
    // Suffix range: bytes=-N
    if (!totalSize) return { invalid: true };
    const suffix = parseInt(m[2], 10);
    if (isNaN(suffix) || suffix <= 0) return { invalid: true };
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = parseInt(m[1], 10);
    if (isNaN(start) || start < 0) return { invalid: true };
    if (m[2]) {
      end = parseInt(m[2], 10);
      if (isNaN(end) || end < start) return { invalid: true };
      if (totalSize !== null && totalSize !== undefined) {
        end = Math.min(end, totalSize - 1);
      }
    } else {
      end = totalSize !== null && totalSize !== undefined ? totalSize - 1 : null;
    }
  }

  if (totalSize !== null && totalSize !== undefined) {
    if (start >= totalSize || (end !== null && start > end)) {
      return { invalid: true };
    }
  }

  return { isRange: true, start, end };
}

// -------------------------------------------------------------
// SSRF PROTECTION & SAFE FETCH
// -------------------------------------------------------------
const SERVICE_HOST_ALLOWLIST = {
  gdrive: [
    'drive.google.com',
    'docs.google.com',
    'drive.usercontent.google.com',
    'googleusercontent.com',
    'googleapis.com',
  ],
  gofile: ['gofile.io'],
  mediafire: ['mediafire.com'],
  anonfiles: ['anonfilesnew.com'],
  pixeldrain: ['pixeldrain.com'],
  dropbox: ['dropbox.com', 'dropboxusercontent.com'],
  onedrive: ['1drv.ms', 'onedrive.live.com', 'api.onedrive.com', 'sharepoint.com', '1drv.com', 'live.com'],
  buzzheavier: ['buzzheavier.com', 'bzzhr.co'],
  catbox: ['catbox.moe'],
  github: ['github.com', 'githubusercontent.com'],
};

function hostMatchesAllowlist(hostname, allowedDomains) {
  if (!allowedDomains || allowedDomains.length === 0) return true;
  const h = hostname.toLowerCase().replace(/\.$/, '');
  return allowedDomains.some((domain) => {
    const d = domain.toLowerCase();
    return h === d || h.endsWith(`.${d}`);
  });
}

function isPrivateIpv4(ip) {
  const parts = ip.split('.').map((p) => parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => isNaN(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0) return true;                          // 0.0.0.0/8
  if (a === 10) return true;                         // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true;                        // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true;           // 169.254.0.0/16 (link-local / metadata)
  if (a === 172 && b >= 16 && b <= 31) return true;  // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 168) return true;           // 192.168.0.0/16 (RFC1918)
  if (a === 192 && b === 0 && parts[2] === 2) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;                         // multicast & reserved
  return false;
}

function isPrivateIp(address) {
  if (!address) return true;
  const addr = address.toLowerCase().trim();
  const ver = net.isIP(addr);
  if (ver === 4) return isPrivateIpv4(addr);
  if (ver === 6) {
    // IPv4-mapped IPv6 e.g. ::ffff:127.0.0.1
    const v4Mapped = addr.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
    if (v4Mapped) return isPrivateIpv4(v4Mapped[1]);
    if (addr === '::' || addr === '::1') return true;
    if (/^f[cd][0-9a-f]{2}:/.test(addr)) return true; // ULA fc00::/7
    if (/^fe[89ab][0-9a-f]:/.test(addr)) return true; // link-local fe80::/10
    if (/^ff[0-9a-f]{2}:/.test(addr)) return true;    // multicast
    return false;
  }
  return true;
}

async function assertSafePublicUrl(rawUrl, allowedDomains = null) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch (_) {
    throw new Error('Invalid URL format.');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Disallowed URL protocol: ${parsed.protocol}`);
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  if (!hostname) throw new Error('URL is missing a hostname.');

  if (allowedDomains && !hostMatchesAllowlist(hostname, allowedDomains)) {
    throw new Error(`Host "${hostname}" is not permitted for this service.`);
  }

  if (ALLOW_PRIVATE_IPS) return parsed;

  if (hostname.toLowerCase() === 'localhost' || hostname.toLowerCase().endsWith('.localhost')) {
    throw new Error('Access to localhost addresses is blocked.');
  }

  if (net.isIP(hostname)) {
    if (isPrivateIp(hostname)) {
      throw new Error('Access to private or loopback IP addresses is blocked.');
    }
    return parsed;
  }

  let records;
  try {
    records = await dns.lookup(hostname, { all: true, verbatim: true });
  } catch (dnsErr) {
    throw new Error(`Could not resolve hostname "${hostname}": ${dnsErr.message}`);
  }

  if (!records || records.length === 0) {
    throw new Error(`Hostname "${hostname}" resolved to no addresses.`);
  }

  for (const rec of records) {
    if (isPrivateIp(rec.address)) {
      throw new Error(`Host "${hostname}" resolves to a blocked private/internal address.`);
    }
  }

  return parsed;
}

/**
 * Fetches a URL while validating initial target and every redirect hop against SSRF rules.
 * For non-streaming metadata requests, pass timeoutMs.
 * For streaming requests, pass an external signal (from an idle-stall timer).
 */
async function safeFetch(rawUrl, options = {}, config = {}) {
  const {
    allowedDomains = null,
    maxRedirects = MAX_REDIRECTS,
    timeoutMs = 0,
    onResponseHeaders = null,
    cookieJar = null,
  } = config;

  let currentUrl = rawUrl;
  let method = (options.method || 'GET').toUpperCase();
  const baseHeaders = { ...(options.headers || {}) };

  const shouldFollow = options.redirect !== 'manual';

  for (let hop = 0; hop <= maxRedirects; hop++) {
    await assertSafePublicUrl(currentUrl, allowedDomains);

    const headers = { ...baseHeaders };
    if (cookieJar) {
      const ch = cookieJar.getCookieHeader();
      if (ch) headers['Cookie'] = ch;
    }

    let timer = null;
    let controller = null;
    let signal = options.signal;

    if (timeoutMs > 0 && !signal) {
      controller = new AbortController();
      signal = controller.signal;
      timer = setTimeout(() => controller.abort(new Error(`Request timed out after ${timeoutMs}ms`)), timeoutMs);
    }

    let res;
    try {
      res = await fetch(currentUrl, {
        ...options,
        method,
        headers,
        redirect: 'manual',
        signal,
      });
    } finally {
      if (timer) clearTimeout(timer);
    }

    if (cookieJar) cookieJar.updateFromHeaders(res.headers);
    if (onResponseHeaders) onResponseHeaders(res, currentUrl);

    const isRedirect = res.status === 301 || res.status === 302 || res.status === 303 || res.status === 307 || res.status === 308;
    if (!shouldFollow || !isRedirect) {
      return { res, finalUrl: currentUrl };
    }

    const loc = res.headers.get('location');
    if (!loc) return { res, finalUrl: currentUrl };

    // Release redirect response body so the socket is freed immediately
    if (res.body) res.body.cancel().catch(() => {});

    currentUrl = new URL(loc, currentUrl).toString();
    if (res.status === 303) method = 'GET';
  }

  throw new Error(`Too many redirects (exceeded ${maxRedirects}).`);
}

function cancelBodyQuietly(res) {
  if (res && res.body) {
    try {
      res.body.cancel().catch(() => {});
    } catch (_) {}
  }
}

// -------------------------------------------------------------
// SERVICE DETECTION (Hostname-anchored, SSRF-safe)
// -------------------------------------------------------------
function detectService(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();

  // Bare Gofile ID
  if (/^[a-zA-Z0-9_-]{4,50}$/.test(trimmed)) return 'gofile';

  try {
    const parsed = new URL(trimmed.startsWith('http://') || trimmed.startsWith('https://') ? trimmed : `https://${trimmed}`);
    const h = parsed.hostname.toLowerCase();

    if (h === 'drive.google.com' || h === 'docs.google.com' || h === 'drive.usercontent.google.com' || h.endsWith('.googleusercontent.com')) {
      return 'gdrive';
    }
    if (h === 'mediafire.com' || h.endsWith('.mediafire.com')) return 'mediafire';
    if (h === 'mega.nz' || h.endsWith('.mega.nz')) return 'mega';
    if (h === 'anonfilesnew.com' || h.endsWith('.anonfilesnew.com')) return 'anonfiles';
    if (h === 'pixeldrain.com' || h.endsWith('.pixeldrain.com')) return 'pixeldrain';
    if (h === 'gofile.io' || h.endsWith('.gofile.io')) return 'gofile';
    if (h === 'dropbox.com' || h.endsWith('.dropbox.com') || h.endsWith('.dropboxusercontent.com')) return 'dropbox';
    if (h === '1drv.ms' || h === 'onedrive.live.com' || h.endsWith('.onedrive.live.com') || h.endsWith('.sharepoint.com')) return 'onedrive';
    if (h === 'buzzheavier.com' || h.endsWith('.buzzheavier.com') || h === 'bzzhr.co') return 'buzzheavier';
    if (h === 'files.catbox.moe' || h === 'litter.catbox.moe' || h === 'catbox.moe' || h.endsWith('.catbox.moe')) return 'catbox';
    if (h === 'github.com' || h === 'raw.githubusercontent.com' || h.endsWith('.githubusercontent.com')) return 'github';
  } catch (_) {
    return null;
  }

  return 'unsupported';
}

// -------------------------------------------------------------
// STREAMING ENGINE (Backpressure + Idle Timeout + Auto-Resume)
// -------------------------------------------------------------
function configureLongLivedStreamResponse(req, res) {
  res.setTimeout(0);
  if (req.socket) {
    req.socket.setTimeout(0);
    req.socket.setNoDelay(true);
    req.socket.setKeepAlive(true, 30000);
  }
  // Prevent reverse proxies (Nginx/Caddy/Cloudflare) from buffering 500GB+ to disk
  res.setHeader('X-Accel-Buffering', 'no');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'public, max-age=3600');
}

function createDisconnectTracker(req, res) {
  const state = {
    closed: false,
    activeController: null,
  };
  const markClosed = () => {
    if (!res.writableEnded) {
      state.closed = true;
      if (state.activeController) {
        try {
          state.activeController.abort(new Error('Client disconnected'));
        } catch (_) {}
      }
    }
  };
  res.on('close', markClosed);
  res.on('error', markClosed);
  return state;
}

function writeChunkWithBackpressure(res, chunk, state) {
  if (state.closed || res.destroyed || res.writableEnded) return Promise.resolve(false);
  if (res.write(chunk)) return Promise.resolve(true);

  return new Promise((resolve) => {
    const cleanup = () => {
      res.removeListener('drain', onDrain);
      res.removeListener('close', onEnd);
      res.removeListener('error', onEnd);
    };
    const onDrain = () => {
      cleanup();
      resolve(!state.closed && !res.destroyed && !res.writableEnded);
    };
    const onEnd = () => {
      cleanup();
      resolve(false);
    };
    res.once('drain', onDrain);
    res.once('close', onEnd);
    res.once('error', onEnd);
  });
}

/**
 * Reads a Fetch ReadableStream with a per-chunk idle stall timeout.
 * Resets the timer on every received chunk, so multi-hour 500GB+ transfers never
 * hit a total-duration limit while truly hung TCP connections fail fast and resume.
 */
async function pipeUpstreamWithIdleTimeout(upstreamRes, res, state, idleTimeoutMs, controller, getMaxBytes, onBytes) {
  const reader = upstreamRes.body.getReader();
  let idleTimer = null;

  const resetTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      controller.abort(new Error(`Upstream stalled (no data for ${Math.round(idleTimeoutMs / 1000)}s)`));
    }, idleTimeoutMs);
  };

  try {
    resetTimer();
    while (!state.closed) {
      const { done, value } = await reader.read();
      if (done) break;
      resetTimer();
      if (value && value.length > 0) {
        const remaining = getMaxBytes();
        if (remaining <= 0) break;
        const slice = value.length > remaining ? value.subarray(0, remaining) : value;
        const ok = await writeChunkWithBackpressure(res, slice, state);
        if (!ok) break;
        onBytes(slice.length);
        if (slice.length >= remaining) break;
      }
    }
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    try {
      await reader.cancel();
    } catch (_) {}
  }
}

/**
 * Generic resilient HTTP range-resuming stream loop for multi-hundred-GB transfers.
 */
async function runResilientHttpStream({
  req,
  res,
  state,
  startOffset,
  endLimit,
  totalSize,
  chunkSize, // null = request whole remaining range in one connection; number = bounded chunks
  getRequestSpec, // async (session) => { url, headers, allowedDomains, cookieJar }
  refreshSession, // async (currentSession, currentOffset) => newSession
  initialSession,
  expectedEtag = null,
  label = 'Stream',
}) {
  let currentOffset = startOffset;
  let currentSession = initialSession;
  let consecutiveFailures = 0;
  let lastError = null;
  let pinnedEtag = expectedEtag;

  while ((endLimit === null || currentOffset <= endLimit) && !state.closed) {
    let bytesThisCycle = 0;
    const controller = new AbortController();
    state.activeController = controller;

    try {
      const spec = await getRequestSpec(currentSession);
      const headers = { ...spec.headers };

      const wantsRange = currentOffset > 0 || chunkSize !== null || endLimit !== null;
      if (wantsRange) {
        let rangeEnd = endLimit;
        if (chunkSize !== null) {
          rangeEnd = endLimit !== null
            ? Math.min(currentOffset + chunkSize - 1, endLimit)
            : currentOffset + chunkSize - 1;
        }
        headers['Range'] = rangeEnd !== null
          ? `bytes=${currentOffset}-${rangeEnd}`
          : `bytes=${currentOffset}-`;
      }

      if (pinnedEtag && currentOffset > startOffset) {
        headers['If-Range'] = pinnedEtag;
      }

      // Apply connect/header idle timeout while establishing the upstream response
      const connectTimer = setTimeout(() => {
        controller.abort(new Error(`Upstream header timeout (${Math.round(STREAM_IDLE_TIMEOUT_MS / 1000)}s)`));
      }, STREAM_IDLE_TIMEOUT_MS);

      let upstreamRes;
      try {
        const result = await safeFetch(
          spec.url,
          {
            method: 'GET',
            headers,
            redirect: 'follow',
            signal: controller.signal,
          },
          {
            allowedDomains: spec.allowedDomains,
            cookieJar: spec.cookieJar || null,
          }
        );
        upstreamRes = result.res;
      } finally {
        clearTimeout(connectTimer);
      }

      const cType = (upstreamRes.headers.get('content-type') || '').toLowerCase();
      const cd = (upstreamRes.headers.get('content-disposition') || '').toLowerCase();

      if (upstreamRes.status === 401 || upstreamRes.status === 403 || (cType.includes('text/html') && !cd.includes('attachment'))) {
        cancelBodyQuietly(upstreamRes);
        throw new Error(`Session expired or challenged (HTTP ${upstreamRes.status}, Content-Type: ${cType || 'unknown'})`);
      }

      // In bounded-chunk mode with unknown totalSize, HTTP 416 after receiving bytes means clean EOF
      if (upstreamRes.status === 416 && endLimit === null && currentOffset > startOffset) {
        cancelBodyQuietly(upstreamRes);
        endLimit = currentOffset - 1;
        break;
      }

      if (!upstreamRes.ok && upstreamRes.status !== 206) {
        cancelBodyQuietly(upstreamRes);
        throw new Error(`Upstream returned HTTP ${upstreamRes.status}`);
      }

      // CRITICAL CORRUPTION GUARD: If we are resuming mid-stream and upstream returns 200 instead of 206,
      // it ignored our Range header and started from byte 0. Never append byte 0 into the middle of a file!
      if (currentOffset > 0 && upstreamRes.status === 200) {
        cancelBodyQuietly(upstreamRes);
        const err = new Error('Upstream ignored Range header on resume (returned HTTP 200 instead of 206).');
        err.fatal = true;
        throw err;
      }

      // Verify Content-Range starts at exact currentOffset when 206 is received
      if (upstreamRes.status === 206) {
        const cr = upstreamRes.headers.get('content-range');
        const actualStart = parseContentRangeStart(cr);
        if (actualStart !== null && actualStart !== currentOffset) {
          cancelBodyQuietly(upstreamRes);
          throw new Error(`Upstream Content-Range mismatch: expected start ${currentOffset}, got ${actualStart} (${cr})`);
        }
      }

      // Pin ETag on first successful response so subsequent resumes detect upstream file changes
      const respEtag = upstreamRes.headers.get('etag');
      if (!pinnedEtag && respEtag) {
        pinnedEtag = respEtag;
      }

      if (!upstreamRes.body) {
        throw new Error('Upstream response has no readable body.');
      }

      await pipeUpstreamWithIdleTimeout(
        upstreamRes,
        res,
        state,
        STREAM_IDLE_TIMEOUT_MS,
        controller,
        () => (endLimit !== null ? endLimit - currentOffset + 1 : Infinity),
        (n) => {
          currentOffset += n;
          bytesThisCycle += n;
        }
      );

      if (bytesThisCycle > 0) {
        consecutiveFailures = 0;
      }

      if (endLimit !== null && currentOffset > endLimit) {
        break;
      }

      // If total size was unknown and upstream returned 200 (single full stream), EOF means done
      if (endLimit === null && upstreamRes.status === 200) {
        break;
      }

      if (bytesThisCycle === 0 && !state.closed) {
        // For bounded-chunk mode without known totalSize, 0 bytes / 416 means EOF
        throw new Error('Zero bytes received from upstream connection');
      }
    } catch (err) {
      if (state.closed) break;
      lastError = err;
      if (err.fatal) break;

      consecutiveFailures++;
      console.warn(
        `[${label}] Interrupted at byte ${currentOffset}/${totalSize ?? 'unknown'}: ${err.message} (retry ${consecutiveFailures}/${STREAM_MAX_RETRIES})`
      );

      if (consecutiveFailures >= STREAM_MAX_RETRIES) break;

      const delayMs = Math.min(1000 * Math.pow(1.5, consecutiveFailures - 1), 10000);
      await sleep(delayMs);

      if (refreshSession && !state.closed) {
        try {
          currentSession = await refreshSession(currentSession, currentOffset);
        } catch (refreshErr) {
          console.warn(`[${label}] Session refresh warning: ${refreshErr.message}`);
        }
      }
    } finally {
      state.activeController = null;
    }
  }

  if (state.closed) return;

  if (endLimit !== null && currentOffset <= endLimit) {
    console.error(
      `[${label} Fatal] Incomplete transfer: ${currentOffset}/${totalSize ?? endLimit + 1} bytes. Last error: ${lastError?.message}`
    );
    if (!res.writableEnded && !res.destroyed) {
      res.destroy(new Error(`Upstream transfer truncated at byte ${currentOffset}: ${lastError?.message || 'unknown error'}`));
    }
    return;
  }

  if (!res.writableEnded && !res.destroyed) {
    res.end();
  }
}

// -------------------------------------------------------------
// COOKIE JAR HELPER
// -------------------------------------------------------------
class CookieJar {
  constructor(initialCookies = '') {
    this.cookies = new Map();
    if (initialCookies) this.parseAndAdd(initialCookies);
  }

  parseAndAdd(cookieStr) {
    if (!cookieStr) return;
    const parts = cookieStr.split(/,(?=\s*[a-zA-Z0-9_-]+=)/);
    for (const part of parts) {
      const item = part.trim().split(';')[0].trim();
      const eqIdx = item.indexOf('=');
      if (eqIdx > 0) {
        this.cookies.set(item.substring(0, eqIdx).trim(), item.substring(eqIdx + 1).trim());
      }
    }
  }

  updateFromHeaders(headers) {
    if (!headers) return;
    let rawList = [];
    if (typeof headers.getSetCookie === 'function') {
      rawList = headers.getSetCookie();
    } else {
      const single = headers.get('set-cookie');
      if (single) rawList = [single];
    }
    for (const c of rawList) this.parseAndAdd(c);
  }

  getCookieHeader() {
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }
}

// -------------------------------------------------------------
// GOFILE RESOLVER (Pure SHA-256 WT — No remote vm execution)
// -------------------------------------------------------------
function computeGofileWT(accountToken, salt = DEFAULT_SALT, userAgent = DEFAULT_USER_AGENT, lang = DEFAULT_LANGUAGE) {
  const timeWindow = Math.floor(Date.now() / 1000 / 14400).toString();
  const payload = `${userAgent}::${lang}::${accountToken || ''}::${timeWindow}::${salt}`;
  return crypto.createHash('sha256').update(payload).digest('hex');
}

async function getGofileAccountToken(customToken) {
  if (customToken && customToken.trim()) return customToken.trim();
  if (cachedGofileToken) return cachedGofileToken;

  try {
    const { res } = await safeFetch(
      'https://api.gofile.io/accounts',
      {
        method: 'POST',
        headers: { 'User-Agent': DEFAULT_USER_AGENT },
      },
      { allowedDomains: SERVICE_HOST_ALLOWLIST.gofile, timeoutMs: 8000 }
    );
    const data = await res.json();
    if (data?.status === 'ok' && data?.data?.token) {
      cachedGofileToken = data.data.token;
      try {
        fs.writeFileSync(TOKEN_CACHE_FILE, cachedGofileToken, { encoding: 'utf8', mode: 0o600 });
      } catch (_) {}
      return cachedGofileToken;
    }
  } catch (err) {
    console.warn('[Gofile] Account creation fallback:', err.message);
  }
  return cachedGofileToken || null;
}

function parseGofileUrl(input) {
  const storeMatch = input.match(/https?:\/\/([a-zA-Z0-9-]+\.gofile\.io)\/download\/(?:(?:web|direct)\/)?([a-zA-Z0-9_-]+)(?:\/([^?#]+))?/i);
  if (storeMatch) {
    return {
      type: 'store_url',
      server: storeMatch[1],
      contentId: storeMatch[2],
      filename: sanitizeFilename(storeMatch[3] || 'downloaded_file'),
      originalUrl: input,
    };
  }
  const dMatch = input.match(/gofile\.io\/d\/([a-zA-Z0-9_-]+)/i);
  if (dMatch) return { type: 'content_id', contentId: dMatch[1] };
  if (/^[a-zA-Z0-9_-]{4,50}$/.test(input)) return { type: 'content_id', contentId: input };
  return null;
}

async function resolveGofile(url, password, customToken, baseUrl) {
  const parsed = parseGofileUrl(url);
  if (!parsed) throw new Error('Invalid Gofile URL format.');

  const isCustomToken = Boolean(customToken && customToken.trim());
  const token = await getGofileAccountToken(customToken);
  const tokenRef = isCustomToken ? storeEphemeralToken(token) : null;
  const trefQuery = tokenRef ? `&tref=${encodeURIComponent(tokenRef)}` : '';

  if (parsed.type === 'store_url') {
    let probeSize = null;
    let effectiveName = parsed.filename;
    const probeHeaders = {
      'User-Agent': DEFAULT_USER_AGENT,
      Referer: 'https://gofile.io/',
      ...(token ? { Cookie: `accountToken=${token}`, Authorization: `Bearer ${token}` } : {}),
    };

    try {
      let { res: probeRes } = await safeFetch(
        parsed.originalUrl,
        { method: 'HEAD', headers: probeHeaders, redirect: 'follow' },
        { allowedDomains: SERVICE_HOST_ALLOWLIST.gofile, timeoutMs: META_TIMEOUT_MS }
      );
      if (!probeRes.ok) {
        cancelBodyQuietly(probeRes);
        ({ res: probeRes } = await safeFetch(
          parsed.originalUrl,
          { method: 'GET', headers: { ...probeHeaders, Range: 'bytes=0-0' }, redirect: 'follow' },
          { allowedDomains: SERVICE_HOST_ALLOWLIST.gofile, timeoutMs: META_TIMEOUT_MS }
        ));
      }
      if (probeRes.ok || probeRes.status === 206) {
        const ct = probeRes.headers.get('content-type') || '';
        const cd = probeRes.headers.get('content-disposition') || '';
        if (!ct.includes('text/html') || cd.includes('attachment')) {
          probeSize = extractTotalSizeFromProbe(probeRes);
          if (cd.includes('filename=')) {
            const fnMatch = cd.match(/filename\*?=(?:UTF-8'')?["']?([^"';]+)["']?/i);
            if (fnMatch) effectiveName = sanitizeFilename(fnMatch[1], effectiveName);
          }
        }
      }
      cancelBodyQuietly(probeRes);
    } catch (_) {}

    const streamUrl = `${baseUrl}/api/stream?service=gofile&url=${encodeURIComponent(parsed.originalUrl)}&name=${encodeURIComponent(effectiveName)}${trefQuery}`;
    return {
      id: parsed.contentId,
      service: 'Gofile',
      type: 'file',
      name: effectiveName,
      size: probeSize,
      rawSize: probeSize,
      sizeFormatted: probeSize ? formatBytes(probeSize) : 'Direct Stream',
      mimetype: 'application/octet-stream',
      rawLink: parsed.originalUrl,
      directStreamUrl: streamUrl,
      curlCommand: `curl -L -C - -o "${effectiveName}" "${streamUrl}"`,
    };
  }

  const contentId = parsed.contentId;
  const wt = computeGofileWT(token);
  const queryParams = new URLSearchParams({ page: '1', pageSize: '100', sortField: 'name', sortDirection: '1' });
  if (password && password.trim()) {
    queryParams.set('password', crypto.createHash('sha256').update(password.trim()).digest('hex'));
  }

  const apiUrl = `https://api.gofile.io/contents/${encodeURIComponent(contentId)}?${queryParams.toString()}`;
  const apiHeaders = {
    'X-BL': DEFAULT_LANGUAGE,
    'User-Agent': DEFAULT_USER_AGENT,
    Accept: 'application/json',
  };
  if (token) apiHeaders['Authorization'] = `Bearer ${token}`;
  if (wt) apiHeaders['X-Website-Token'] = wt;

  const { res: apiRes } = await safeFetch(
    apiUrl,
    { headers: apiHeaders },
    { allowedDomains: SERVICE_HOST_ALLOWLIST.gofile, timeoutMs: META_TIMEOUT_MS }
  );

  const result = await apiRes.json();
  if (result?.status !== 'ok') {
    throw new Error(`Gofile API returned: ${result?.status || 'Error'}`);
  }

  const itemData = result.data;

  if (itemData.type === 'file') {
    const safeName = sanitizeFilename(itemData.name, 'gofile_download');
    const streamUrl = `${baseUrl}/api/stream?service=gofile&url=${encodeURIComponent(itemData.link)}&name=${encodeURIComponent(safeName)}${trefQuery}`;
    return {
      id: itemData.id,
      service: 'Gofile',
      type: 'file',
      name: safeName,
      size: itemData.size,
      rawSize: itemData.size,
      sizeFormatted: formatBytes(itemData.size),
      mimetype: itemData.mimetype || 'application/octet-stream',
      rawLink: itemData.link,
      directStreamUrl: streamUrl,
      curlCommand: `curl -L -C - -o "${safeName}" "${streamUrl}"`,
    };
  }

  // Folder
  const files = [];
  const children = itemData.children || {};
  for (const childId of Object.keys(children)) {
    const child = children[childId];
    if (child.type === 'file') {
      const safeName = sanitizeFilename(child.name, 'gofile_download');
      const streamUrl = `${baseUrl}/api/stream?service=gofile&url=${encodeURIComponent(child.link)}&name=${encodeURIComponent(safeName)}${trefQuery}`;
      files.push({
        id: child.id,
        name: safeName,
        size: child.size,
        rawSize: child.size,
        sizeFormatted: formatBytes(child.size),
        mimetype: child.mimetype || 'application/octet-stream',
        directStreamUrl: streamUrl,
        curlCommand: `curl -L -C - -o "${safeName}" "${streamUrl}"`,
      });
    }
  }

  if (files.length === 1) {
    const single = files[0];
    return {
      ...single,
      service: 'Gofile',
      type: 'file',
      folderName: itemData.name || 'Folder',
      files,
    };
  }

  return {
    id: itemData.id,
    service: 'Gofile',
    type: 'folder',
    name: itemData.name || 'Folder',
    files,
  };
}

// -------------------------------------------------------------
// GOOGLE DRIVE RESOLVER & SESSION HANDSHAKE
// -------------------------------------------------------------
function parseGoogleDriveId(url) {
  if (!url) return null;
  const trimmed = url.trim();

  try {
    const parsed = new URL(trimmed);
    const h = parsed.hostname.toLowerCase();
    if (h === 'drive.google.com' || h === 'docs.google.com' || h === 'drive.usercontent.google.com' || h.endsWith('.googleusercontent.com')) {
      const idParam = parsed.searchParams.get('id');
      if (idParam && /^[a-zA-Z0-9_-]{20,}$/.test(idParam)) return idParam;
      const pathMatch =
        parsed.pathname.match(/\/(?:file|folders|d)\/(?:u\/\d+\/)?([a-zA-Z0-9_-]{20,})/i) ||
        parsed.pathname.match(/\/d\/([a-zA-Z0-9_-]{20,})/i);
      if (pathMatch) return pathMatch[1];
    }
  } catch (_) {}

  const match = trimmed.match(/(?:(?:drive|docs)\.google\.com\/(?:(?:file|drive)\/(?:u\/\d+\/)?(?:d|folders)\/|open\?id=|uc\?id=|file\/d\/))([a-zA-Z0-9_-]{20,})/i);
  if (match) return match[1];
  if (/^[a-zA-Z0-9_-]{25,55}$/.test(trimmed)) return trimmed;
  return null;
}

function parseSizeToBytes(sizeStr) {
  if (!sizeStr) return null;
  const m = sizeStr.trim().match(/^([\d.]+)\s*([KMGTPE]?B?)$/i);
  if (!m) return null;
  const num = parseFloat(m[1]);
  const unit = m[2].toUpperCase();
  const mult = {
    B: 1,
    K: 1024, KB: 1024,
    M: 1024 ** 2, MB: 1024 ** 2,
    G: 1024 ** 3, GB: 1024 ** 3,
    T: 1024 ** 4, TB: 1024 ** 4,
    P: 1024 ** 5, PB: 1024 ** 5,
  };
  return Math.round(num * (mult[unit] || 1));
}

async function getGDriveFileInfo(fileId) {
  let fileName = null;
  let fileSize = null;
  let sizeFormatted = null;
  const mimeType = 'application/octet-stream';
  let isPrivate = false;

  try {
    const viewUrl = `https://drive.google.com/file/d/${encodeURIComponent(fileId)}/view`;
    const { res: viewRes, finalUrl } = await safeFetch(
      viewUrl,
      { headers: { 'User-Agent': DEFAULT_USER_AGENT }, redirect: 'follow' },
      { allowedDomains: SERVICE_HOST_ALLOWLIST.gdrive, timeoutMs: META_TIMEOUT_MS }
    );

    if (finalUrl && finalUrl.includes('accounts.google.com')) {
      isPrivate = true;
      cancelBodyQuietly(viewRes);
    } else if (viewRes.ok) {
      const viewHtml = await viewRes.text();
      const ogTitle =
        viewHtml.match(/<meta\s+property="og:title"\s+content="([^"]+)"/i) ||
        viewHtml.match(/<meta\s+name="title"\s+content="([^"]+)"/i);
      if (ogTitle && ogTitle[1] && !ogTitle[1].includes('Google Drive')) {
        fileName = ogTitle[1].trim();
      }
      if (!fileName) {
        const titleMatch = viewHtml.match(/<title>([^<]+)<\/title>/i);
        if (titleMatch && titleMatch[1]) {
          const clean = titleMatch[1].replace(/\s*-\s*Google Drive\s*$/i, '').trim();
          if (clean && !clean.includes('Page not found') && !clean.includes('Error')) {
            fileName = clean;
          }
        }
      }
      const vMatch = viewHtml.match(/window\.viewerData\s*=\s*(\{[\s\S]*?\});/);
      if (vMatch) {
        const titleMatch = vMatch[1].match(/'title':\s*'([^']+)'/);
        if (titleMatch && titleMatch[1]) fileName = titleMatch[1];
      }
    } else {
      cancelBodyQuietly(viewRes);
    }
  } catch (e) {
    if (e.message.includes('not permitted')) {
      isPrivate = true;
    } else {
      console.warn('[GDrive View Notice]:', e.message);
    }
  }

  try {
    const dlUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileId)}&export=download&authuser=0`;
    const { res: dlRes } = await safeFetch(
      dlUrl,
      { headers: { 'User-Agent': DEFAULT_USER_AGENT }, redirect: 'manual' },
      { allowedDomains: SERVICE_HOST_ALLOWLIST.gdrive, timeoutMs: META_TIMEOUT_MS }
    );

    const loc = dlRes.headers.get('location');
    if (loc && loc.includes('accounts.google.com')) isPrivate = true;

    if (dlRes.headers.get('content-type')?.includes('text/html')) {
      const dlHtml = await dlRes.text();
      const ucMatch = dlHtml.match(/class="uc-name-size"[^>]*>[\s\S]*?<a[^>]*>([^<]+)<\/a>\s*\(([^)]+)\)/i);
      if (ucMatch) {
        if (!fileName || fileName.startsWith('gdrive_file_')) {
          fileName = ucMatch[1].trim();
        }
        sizeFormatted = ucMatch[2].trim();
        fileSize = parseSizeToBytes(sizeFormatted);
        if (fileSize) sizeFormatted = formatBytes(fileSize);
      }
    } else {
      cancelBodyQuietly(dlRes);
    }
  } catch (e) {
    console.warn('[GDrive DL Notice]:', e.message);
  }

  if (isPrivate) {
    throw new Error('This Google Drive file is private or requires login. Set sharing to "Anyone with the link".');
  }

  return { fileName, fileSize, sizeFormatted, mimeType };
}

async function getGDriveDownloadSession(fileId, existingJar = null) {
  const jar = existingJar || new CookieJar();
  const initUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileId)}&export=download&authuser=0`;

  const { res, finalUrl: url } = await safeFetch(
    initUrl,
    { headers: { 'User-Agent': DEFAULT_USER_AGENT }, redirect: 'follow' },
    { allowedDomains: SERVICE_HOST_ALLOWLIST.gdrive, timeoutMs: META_TIMEOUT_MS, cookieJar: jar }
  );

  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('text/html')) {
    const html = await res.text();

    const quotaMatch =
      html.match(/<p class="uc-error-subcaption">([\s\S]*?)<\/p>/i) ||
      html.match(/Too many users have viewed or downloaded this file recently/i) ||
      html.match(/Quota exceeded/i);
    if (quotaMatch) {
      const reason = typeof quotaMatch[1] === 'string'
        ? quotaMatch[1].replace(/<[^>]+>/g, '').trim()
        : 'Google Drive download quota exceeded for this file.';
      const quotaErr = new Error(`Google Drive Quota Error: ${reason}`);
      quotaErr.code = 'QUOTA_EXCEEDED';
      throw quotaErr;
    }

    let confirmUrl = null;

    const uuidMatch = html.match(/name="uuid"\s+value="([^"]+)"/i) || html.match(/"uuid"\s*:\s*"([^"]+)"/i);
    if (uuidMatch) {
      confirmUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileId)}&export=download&authuser=0&confirm=t&uuid=${encodeURIComponent(uuidMatch[1])}`;
    }

    if (!confirmUrl) {
      const formMatch =
        html.match(/<form[^>]*id="download-form"[^>]*>([\s\S]*?)<\/form>/i) ||
        html.match(/<form[^>]*action="([^"]*drive\.usercontent\.google\.com[^"]*)"[^>]*>([\s\S]*?)<\/form>/i);
      if (formMatch) {
        const formTag = formMatch[0].match(/action="([^"]+)"/i);
        let formAction = formTag ? formTag[1].replace(/&amp;/g, '&') : url;
        if (!formAction.startsWith('http')) formAction = new URL(formAction, url).toString();

        const parsedUrl = new URL(formAction);
        const inputRegex = /<input[^>]+name="([^"]+)"[^>]+value="([^"]*)"/gi;
        let inputMatch;
        while ((inputMatch = inputRegex.exec(formMatch[0])) !== null) {
          parsedUrl.searchParams.set(inputMatch[1], inputMatch[2]);
        }
        if (!parsedUrl.searchParams.has('id')) parsedUrl.searchParams.set('id', fileId);
        if (!parsedUrl.searchParams.has('confirm')) parsedUrl.searchParams.set('confirm', 't');
        confirmUrl = parsedUrl.toString();
      }
    }

    if (!confirmUrl) {
      const dlUrlMatch = html.match(/"downloadUrl"\s*:\s*"([^"]+)"/i);
      if (dlUrlMatch) {
        confirmUrl = dlUrlMatch[1].replace(/\\u003d/g, '=').replace(/\\u0026/g, '&');
      }
    }

    if (!confirmUrl) {
      const hrefMatch = html.match(/href="(\/(?:uc|download)\?[^"]*export=download[^"]*)"/i);
      if (hrefMatch) {
        confirmUrl = `https://drive.usercontent.google.com${hrefMatch[1].replace(/&amp;/g, '&')}`;
      }
    }

    if (confirmUrl) {
      const { res: finalRes, finalUrl } = await safeFetch(
        confirmUrl,
        {
          headers: { 'User-Agent': DEFAULT_USER_AGENT, Range: 'bytes=0-1023' },
          redirect: 'follow',
        },
        { allowedDomains: SERVICE_HOST_ALLOWLIST.gdrive, timeoutMs: META_TIMEOUT_MS, cookieJar: jar }
      );

      const finalCt = finalRes.headers.get('content-type') || '';
      if (finalCt.includes('text/html')) {
        const finalHtml = await finalRes.text();
        const confQuotaMatch =
          finalHtml.match(/<p class="uc-error-subcaption">([\s\S]*?)<\/p>/i) ||
          finalHtml.match(/Too many users have viewed or downloaded this file recently/i) ||
          finalHtml.match(/Quota exceeded/i);
        if (confQuotaMatch) {
          const reason = typeof confQuotaMatch[1] === 'string'
            ? confQuotaMatch[1].replace(/<[^>]+>/g, '').trim()
            : 'Too many users have viewed or downloaded this file recently.';
          const quotaErr = new Error(`Google Drive Quota Error: ${reason}`);
          quotaErr.code = 'QUOTA_EXCEEDED';
          throw quotaErr;
        }
        if (finalHtml.includes('Access denied') || finalHtml.includes('accounts.google.com')) {
          const deniedErr = new Error('This Google Drive file is private or requires Google login permissions.');
          deniedErr.code = 'ACCESS_DENIED';
          throw deniedErr;
        }
        return { url: finalUrl, cookieJar: jar, isConfirmed: true, initialResponse: null };
      }

      return { url: finalUrl, cookieJar: jar, isConfirmed: true, initialResponse: finalRes };
    }

    return { url, cookieJar: jar, isConfirmed: false, initialResponse: null };
  }

  return { url, cookieJar: jar, isConfirmed: false, initialResponse: res };
}

async function resolveGoogleDrive(url, baseUrl) {
  const fileId = parseGoogleDriveId(url);
  if (!fileId) throw new Error('Invalid Google Drive URL. Could not extract File ID.');

  const meta = await getGDriveFileInfo(fileId);

  let fileName = meta.fileName || `gdrive_file_${fileId.slice(0, 8)}`;
  let fileSize = meta.sizeFormatted || 'Direct stream';
  let totalBytes = meta.fileSize || null;
  let mimeType = meta.mimeType || 'application/octet-stream';
  let quotaExceeded = false;
  let quotaNotice = null;

  try {
    const session = await getGDriveDownloadSession(fileId);
    let probeRes = session.initialResponse;

    if (!probeRes || (!probeRes.ok && probeRes.status !== 206)) {
      cancelBodyQuietly(probeRes);
      ({ res: probeRes } = await safeFetch(
        session.url,
        { headers: { 'User-Agent': DEFAULT_USER_AGENT, Range: 'bytes=0-1023' }, redirect: 'follow' },
        { allowedDomains: SERVICE_HOST_ALLOWLIST.gdrive, timeoutMs: META_TIMEOUT_MS, cookieJar: session.cookieJar }
      ));
    }

    if (probeRes && (probeRes.ok || probeRes.status === 206)) {
      const ct = probeRes.headers.get('content-type') || '';
      const cd = probeRes.headers.get('content-disposition') || '';

      if (!ct.includes('text/html') || cd.includes('attachment')) {
        if (cd.includes('filename=')) {
          const fnMatch = cd.match(/filename\*?=(?:UTF-8'')?["']?([^"';]+)["']?/i);
          if (fnMatch) fileName = sanitizeFilename(fnMatch[1], fileName);
        }
        const total = extractTotalSizeFromProbe(probeRes);
        if (total) {
          totalBytes = total;
          fileSize = formatBytes(totalBytes);
        }
        if (ct && !ct.includes('text/html')) mimeType = ct;
      } else {
        const probeHtml = await probeRes.text().catch(() => '');
        if (probeHtml.includes('Quota exceeded') || probeHtml.includes('Too many users')) {
          quotaExceeded = true;
          quotaNotice = 'Google Drive daily download quota exceeded for this file. Open in Google Drive, click "Make a copy" to your own account, and paste the copied link here.';
        }
      }
      cancelBodyQuietly(probeRes);
    }
  } catch (probeErr) {
    console.warn('[GDrive Probe Notice]:', probeErr.message);
    if (probeErr.code === 'QUOTA_EXCEEDED' || probeErr.message.includes('Quota') || probeErr.message.includes('Too many users')) {
      quotaExceeded = true;
      quotaNotice = 'Google Drive daily download quota exceeded for this file. Open in Google Drive, click "Make a copy" to your own account, and paste the copied link here.';
    }
  }

  if (!totalBytes && meta.fileSize) {
    totalBytes = meta.fileSize;
    fileSize = meta.sizeFormatted || formatBytes(totalBytes);
  }

  const safeName = sanitizeFilename(fileName, `gdrive_${fileId.slice(0, 8)}`);
  const streamUrl = `${baseUrl}/api/stream?service=gdrive&id=${encodeURIComponent(fileId)}&name=${encodeURIComponent(safeName)}`;

  return {
    id: fileId,
    service: 'Google Drive',
    type: 'file',
    name: safeName,
    size: totalBytes,
    rawSize: totalBytes,
    sizeFormatted: fileSize,
    mimetype: mimeType,
    rawLink: `https://drive.google.com/uc?id=${encodeURIComponent(fileId)}&export=download`,
    directStreamUrl: streamUrl,
    quotaExceeded,
    quotaNotice,
    curlCommand: `curl -L -C - -o "${safeName}" "${streamUrl}"`,
  };
}

// -------------------------------------------------------------
// PIXELDRAIN RESOLVER
// -------------------------------------------------------------
function parsePixelDrain(rawUrl) {
  if (!rawUrl) return null;
  const matchFile = rawUrl.match(/pixeldrain\.com\/(?:u|api\/file)\/([a-zA-Z0-9_-]+)/i);
  if (matchFile) return { type: 'file', id: matchFile[1] };
  const matchList = rawUrl.match(/pixeldrain\.com\/(?:l|api\/list)\/([a-zA-Z0-9_-]+)/i);
  if (matchList) return { type: 'list', id: matchList[1] };
  if (/^[a-zA-Z0-9_-]{6,16}$/.test(rawUrl)) return { type: 'file', id: rawUrl };
  return null;
}

async function resolvePixelDrain(url, baseUrl) {
  const parsed = parsePixelDrain(url);
  if (!parsed) throw new Error('Invalid PixelDrain URL. Could not extract file or list ID.');

  if (parsed.type === 'list') {
    const { res: listRes } = await safeFetch(
      `https://pixeldrain.com/api/list/${encodeURIComponent(parsed.id)}`,
      { headers: { 'User-Agent': DEFAULT_USER_AGENT } },
      { allowedDomains: SERVICE_HOST_ALLOWLIST.pixeldrain, timeoutMs: META_TIMEOUT_MS }
    );
    if (!listRes.ok) throw new Error(`PixelDrain list returned HTTP ${listRes.status}`);
    const listData = await listRes.json();
    if (!listData.success) throw new Error(listData.value || 'Failed to load PixelDrain list');

    const files = (listData.files || []).map((f) => {
      const safeName = sanitizeFilename(f.name, f.id);
      const streamUrl = `${baseUrl}/api/stream?service=pixeldrain&id=${encodeURIComponent(f.id)}&name=${encodeURIComponent(safeName)}`;
      return {
        id: f.id,
        name: safeName,
        size: f.size,
        rawSize: f.size,
        sizeFormatted: formatBytes(f.size),
        mimetype: f.mime_type || 'File',
        directStreamUrl: streamUrl,
      };
    });

    return {
      service: 'PixelDrain',
      type: 'folder',
      name: listData.title || `PixelDrain List ${parsed.id}`,
      files,
    };
  }

  const { res: infoRes } = await safeFetch(
    `https://pixeldrain.com/api/file/${encodeURIComponent(parsed.id)}/info`,
    { headers: { 'User-Agent': DEFAULT_USER_AGENT } },
    { allowedDomains: SERVICE_HOST_ALLOWLIST.pixeldrain, timeoutMs: META_TIMEOUT_MS }
  );
  if (!infoRes.ok) throw new Error(`PixelDrain API returned HTTP ${infoRes.status}`);
  const info = await infoRes.json();
  if (!info.success) throw new Error(info.value || 'PixelDrain file not found or deleted');

  const safeName = sanitizeFilename(info.name, parsed.id);
  const streamUrl = `${baseUrl}/api/stream?service=pixeldrain&id=${encodeURIComponent(parsed.id)}&name=${encodeURIComponent(safeName)}`;

  return {
    id: parsed.id,
    service: 'PixelDrain',
    type: 'file',
    name: safeName,
    size: info.size,
    rawSize: info.size,
    sizeFormatted: formatBytes(info.size),
    mimetype: info.mime_type || 'application/octet-stream',
    rawLink: `https://pixeldrain.com/api/file/${encodeURIComponent(parsed.id)}?download`,
    directStreamUrl: streamUrl,
    curlCommand: `curl -L -C - -o "${safeName}" "${streamUrl}"`,
  };
}

// -------------------------------------------------------------
// MEDIAFIRE RESOLVER (Keeps HTTPS — no MITM downgrade)
// -------------------------------------------------------------
async function resolveMediaFire(url, baseUrl) {
  let parsedInput;
  try {
    parsedInput = new URL(url);
  } catch (_) {
    throw new Error('Invalid MediaFire URL.');
  }

  if (/^download\d*\.mediafire\.com$/i.test(parsedInput.hostname)) {
    const fileName = sanitizeFilename(path.basename(parsedInput.pathname) || 'mediafire_file');
    const streamUrl = `${baseUrl}/api/stream?service=mediafire&url=${encodeURIComponent(url)}&name=${encodeURIComponent(fileName)}`;
    return {
      service: 'MediaFire',
      type: 'file',
      name: fileName,
      sizeFormatted: 'Direct stream',
      mimetype: 'Direct Storage Stream',
      rawLink: url,
      directStreamUrl: streamUrl,
      curlCommand: `curl -L -C - -o "${fileName}" "${streamUrl}"`,
    };
  }

  const { res } = await safeFetch(
    url,
    {
      headers: {
        'User-Agent': DEFAULT_USER_AGENT,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
    },
    { allowedDomains: SERVICE_HOST_ALLOWLIST.mediafire, timeoutMs: META_TIMEOUT_MS }
  );

  if (!res.ok) throw new Error(`MediaFire page returned HTTP ${res.status}`);
  const html = await res.text();

  const linkMatch =
    html.match(/href="((?:https?:)?\/\/download\d*\.mediafire\.com\/[^"]+)"/i) ||
    html.match(/id="downloadButton"[^>]*href="([^"]+)"/i) ||
    html.match(/href="([^"]+)"[^>]*id="downloadButton"/i) ||
    html.match(/aria-label="Download file"[^>]*href="([^"]+)"/i) ||
    html.match(/https?:\/\/download\d*\.mediafire\.com\/[^\s"'<>]+/i);

  if (!linkMatch) throw new Error('Could not find MediaFire direct download link on the page.');
  let rawDownloadLink = linkMatch[1] || linkMatch[0];
  if (rawDownloadLink.startsWith('//')) {
    rawDownloadLink = 'https:' + rawDownloadLink;
  } else if (!rawDownloadLink.startsWith('http')) {
    rawDownloadLink = new URL(rawDownloadLink, url).toString();
  }

  const nameMatch =
    html.match(/class="filename">([^<]+)<\/div>/i) ||
    html.match(/class="dl-btn-label"\s+title="([^"]+)"/i) ||
    html.match(/<meta property="og:title" content="([^"]+)"/i);
  const fileName = sanitizeFilename(nameMatch ? nameMatch[1].trim() : 'mediafire_file');

  const sizeMatch =
    html.match(/<li>Size:\s*<span>([^<]+)<\/span>/i) ||
    html.match(/class="details">[^<]*<li><span>([0-9.]+\s*[KMGT]?B)<\/span>/i);
  const fileSize = sizeMatch ? sizeMatch[1].trim() : 'Direct stream';

  const streamUrl = `${baseUrl}/api/stream?service=mediafire&url=${encodeURIComponent(rawDownloadLink)}&name=${encodeURIComponent(fileName)}`;

  return {
    service: 'MediaFire',
    type: 'file',
    name: fileName,
    sizeFormatted: fileSize,
    mimetype: 'Direct Storage Stream',
    rawLink: rawDownloadLink,
    directStreamUrl: streamUrl,
    curlCommand: `curl -L -C - -o "${fileName}" "${streamUrl}"`,
  };
}

// -------------------------------------------------------------
// MEGA.NZ RESOLVER
// -------------------------------------------------------------
async function resolveMega(url, baseUrl) {
  const file = MegaFile.fromURL(url);
  await file.loadAttributes();

  if (file.directory) {
    const files = [];
    for (const child of file.children || []) {
      if (!child.directory) {
        const safeName = sanitizeFilename(child.name, 'mega_file');
        const childStreamUrl = `${baseUrl}/api/stream?service=mega&url=${encodeURIComponent(url)}&fileNode=${encodeURIComponent(child.nodeId || child.downloadId)}&name=${encodeURIComponent(safeName)}`;
        files.push({
          id: child.nodeId || safeName,
          name: safeName,
          size: child.size,
          rawSize: child.size,
          sizeFormatted: formatBytes(child.size),
          mimetype: 'Decrypted MEGA Stream',
          directStreamUrl: childStreamUrl,
        });
      }
    }
    return {
      service: 'MEGA',
      type: 'folder',
      name: file.name || 'MEGA Folder',
      files,
    };
  }

  const safeName = sanitizeFilename(file.name, 'mega_file');
  const streamUrl = `${baseUrl}/api/stream?service=mega&url=${encodeURIComponent(url)}&name=${encodeURIComponent(safeName)}`;

  return {
    service: 'MEGA',
    type: 'file',
    name: safeName,
    size: file.size,
    rawSize: file.size,
    sizeFormatted: formatBytes(file.size),
    mimetype: 'Decrypted MEGA Stream',
    rawLink: url,
    directStreamUrl: streamUrl,
    curlCommand: `curl -L -C - -o "${safeName}" "${streamUrl}"`,
  };
}

// -------------------------------------------------------------
// ANONFILESNEW RESOLVER (Pure static parsing — NO new Function!)
// -------------------------------------------------------------
function parseAnonFilesId(url) {
  const match = url.match(/anonfilesnew\.com\/(?:s\/)?([a-zA-Z0-9_-]+)/i);
  return match ? match[1] : null;
}

function extractAnonFilesLink(html) {
  // 1. Direct href/URL match to anonfilesnew download endpoints
  const directMatch =
    html.match(/href="(https?:\/\/[^"]*anonfilesnew\.com\/(?:download|cdn|files?)\/[^"]+)"/i) ||
    html.match(/["'](https?:\/\/[^"']*anonfilesnew\.com\/(?:download|cdn|files?)\/[^"']+)["']/i);
  if (directMatch) return directMatch[1].replace(/\\u0026/g, '&').replace(/\\\//g, '/');

  // 2. Safely inspect base64 literals inside script tags (no code execution)
  const b64Matches = html.matchAll(/atob\(\s*["']([A-Za-z0-9+/=]{16,})["']\s*\)/g);
  for (const m of b64Matches) {
    try {
      const decoded = Buffer.from(m[1], 'base64').toString('utf8');
      if (/^https?:\/\/[a-zA-Z0-9.-]*anonfilesnew\.com\//i.test(decoded)) {
        return decoded.trim();
      }
    } catch (_) {}
  }

  // 3. Safely decode String.fromCharCode(...) numeric sequences (no eval/Function)
  const charCodeMatches = html.matchAll(/String\.fromCharCode\(\s*([\d,\s]+)\s*\)/g);
  for (const m of charCodeMatches) {
    try {
      const codes = m[1].split(',').map((s) => parseInt(s.trim(), 10)).filter((n) => !isNaN(n) && n >= 0 && n <= 127);
      const decoded = String.fromCharCode(...codes);
      const urlInDecoded = decoded.match(/https?:\/\/[a-zA-Z0-9.-]*anonfilesnew\.com\/[^\s"'<>]+/i);
      if (urlInDecoded) return urlInDecoded[0];
    } catch (_) {}
  }

  return null;
}

async function resolveAnonFiles(url, baseUrl) {
  const fileId = parseAnonFilesId(url);
  if (!fileId) throw new Error('Invalid AnonFilesNew URL. Could not find file ID.');

  const pageUrl = url.startsWith('http') ? url : `https://anonfilesnew.com/${fileId}`;
  const { res: pageRes } = await safeFetch(
    pageUrl,
    {
      headers: {
        'User-Agent': DEFAULT_USER_AGENT,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
    },
    { allowedDomains: SERVICE_HOST_ALLOWLIST.anonfiles, timeoutMs: META_TIMEOUT_MS }
  );

  if (!pageRes.ok) throw new Error(`AnonFiles returned HTTP ${pageRes.status}`);
  const html = await pageRes.text();

  const nameMatch = html.match(/<h1[^>]*>([^<]+)<\/h1>/i) || html.match(/<title>([^<]+)<\/title>/i);
  const fileName = sanitizeFilename(nameMatch ? nameMatch[1].trim() : 'downloaded_file');

  const sizeMatch = html.match(/Download\s*\(([^)]+)\)/i);
  const fileSize = sizeMatch ? sizeMatch[1].trim() : 'Direct stream';

  const intermediateLink = extractAnonFilesLink(html);
  if (!intermediateLink) {
    throw new Error('Could not extract direct download link safely from AnonFiles page.');
  }

  let rawDownloadLink = intermediateLink;
  let rawBytes = null;
  try {
    const { res: headRes } = await safeFetch(
      intermediateLink,
      { method: 'HEAD', redirect: 'manual', headers: { 'User-Agent': DEFAULT_USER_AGENT, Referer: pageUrl } },
      { allowedDomains: SERVICE_HOST_ALLOWLIST.anonfiles, timeoutMs: META_TIMEOUT_MS }
    );
    const cdnLocation = headRes.headers.get('location');
    cancelBodyQuietly(headRes);
    if (cdnLocation) {
      const resolvedCdn = new URL(cdnLocation, intermediateLink).toString();
      rawDownloadLink = resolvedCdn;
      try {
        const { res: cdnHead } = await safeFetch(
          resolvedCdn,
          { method: 'HEAD', headers: { 'User-Agent': DEFAULT_USER_AGENT, Referer: pageUrl } },
          { allowedDomains: SERVICE_HOST_ALLOWLIST.anonfiles, timeoutMs: META_TIMEOUT_MS }
        );
        const cl = cdnHead.headers.get('content-length');
        if (cl) rawBytes = parseInt(cl, 10);
        cancelBodyQuietly(cdnHead);
      } catch (_) {}
    } else {
      const cl = headRes.headers.get('content-length');
      if (cl) rawBytes = parseInt(cl, 10);
    }
  } catch (redirectErr) {
    console.warn('[AnonFiles] Redirect follow warning:', redirectErr.message);
  }

  const streamUrl = `${baseUrl}/api/stream?service=anonfiles&url=${encodeURIComponent(rawDownloadLink)}&name=${encodeURIComponent(fileName)}`;

  return {
    service: 'AnonFilesNew',
    type: 'file',
    name: fileName,
    size: rawBytes,
    rawSize: rawBytes,
    sizeFormatted: rawBytes ? formatBytes(rawBytes) : fileSize,
    mimetype: 'application/octet-stream',
    rawLink: rawDownloadLink,
    directStreamUrl: streamUrl,
    curlCommand: `curl -L -C - -o "${fileName}" "${streamUrl}"`,
  };
}

// -------------------------------------------------------------
// SHARED DIRECT-URL PROBE HELPER (for Dropbox, Catbox, GitHub, etc.)
// -------------------------------------------------------------
async function probeDirectUrl(targetUrl, allowedDomains, headers = {}) {
  let probeRes = null;
  const baseHeaders = { 'User-Agent': DEFAULT_USER_AGENT, Accept: '*/*', ...headers };
  try {
    ({ res: probeRes } = await safeFetch(
      targetUrl,
      { method: 'HEAD', headers: baseHeaders, redirect: 'follow' },
      { allowedDomains, timeoutMs: META_TIMEOUT_MS }
    ));
  } catch (_) {}

  if (!probeRes || !probeRes.ok) {
    cancelBodyQuietly(probeRes);
    ({ res: probeRes } = await safeFetch(
      targetUrl,
      { method: 'GET', headers: { ...baseHeaders, Range: 'bytes=0-0' }, redirect: 'follow' },
      { allowedDomains, timeoutMs: META_TIMEOUT_MS }
    ));
  }

  let size = null;
  let mimeType = 'application/octet-stream';
  let fileName = null;

  if (probeRes && (probeRes.ok || probeRes.status === 206)) {
    const ct = probeRes.headers.get('content-type') || '';
    const cd = probeRes.headers.get('content-disposition') || '';
    if (!ct.includes('text/html') || cd.includes('attachment')) {
      size = extractTotalSizeFromProbe(probeRes);
      if (ct && !ct.includes('text/html')) mimeType = ct.split(';')[0].trim();
      if (cd.includes('filename=')) {
        const fnMatch = cd.match(/filename\*?=(?:UTF-8'')?["']?([^"';]+)["']?/i);
        if (fnMatch) fileName = sanitizeFilename(fnMatch[1]);
      }
    }
  }
  cancelBodyQuietly(probeRes);
  return { size, mimeType, fileName, status: probeRes?.status || 0 };
}

// -------------------------------------------------------------
// DROPBOX RESOLVER
// -------------------------------------------------------------
async function resolveDropbox(url, baseUrl) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch (_) {
    throw new Error('Invalid Dropbox URL.');
  }

  // Convert share link to direct download link
  if (parsed.hostname.endsWith('dropbox.com')) {
    parsed.searchParams.delete('raw');
    parsed.searchParams.set('dl', '1');
  }
  const directUrl = parsed.toString();

  await assertSafePublicUrl(directUrl, SERVICE_HOST_ALLOWLIST.dropbox);
  const pathName = sanitizeFilename(path.basename(parsed.pathname) || 'dropbox_file');

  let probe = { size: null, mimeType: 'application/octet-stream', fileName: null };
  try {
    probe = await probeDirectUrl(directUrl, SERVICE_HOST_ALLOWLIST.dropbox, { Referer: 'https://www.dropbox.com/' });
  } catch (_) {}

  const fileName = probe.fileName || pathName;
  const streamUrl = `${baseUrl}/api/stream?service=dropbox&url=${encodeURIComponent(directUrl)}&name=${encodeURIComponent(fileName)}`;

  return {
    service: 'Dropbox',
    type: 'file',
    name: fileName,
    size: probe.size,
    rawSize: probe.size,
    sizeFormatted: probe.size ? formatBytes(probe.size) : 'Direct stream',
    mimetype: probe.mimeType,
    rawLink: directUrl,
    directStreamUrl: streamUrl,
    curlCommand: `curl -L -C - -o "${fileName}" "${streamUrl}"`,
  };
}

// -------------------------------------------------------------
// ONEDRIVE / SHAREPOINT RESOLVER
// -------------------------------------------------------------
function encodeOneDriveShareToken(shareUrl) {
  const b64 = Buffer.from(shareUrl, 'utf8')
    .toString('base64')
    .replace(/=+$/, '')
    .replace(/\//g, '_')
    .replace(/\+/g, '-');
  return `u!${b64}`;
}

async function resolveOneDrive(url, baseUrl) {
  await assertSafePublicUrl(url, SERVICE_HOST_ALLOWLIST.onedrive);
  const token = encodeOneDriveShareToken(url);
  const metaApiUrl = `https://api.onedrive.com/v1.0/shares/${token}/root`;
  const contentApiUrl = `https://api.onedrive.com/v1.0/shares/${token}/root/content`;

  let fileName = 'onedrive_file';
  let fileSize = null;
  let mimeType = 'application/octet-stream';

  try {
    const { res: metaRes } = await safeFetch(
      metaApiUrl,
      { headers: { 'User-Agent': DEFAULT_USER_AGENT, Accept: 'application/json' } },
      { allowedDomains: SERVICE_HOST_ALLOWLIST.onedrive, timeoutMs: META_TIMEOUT_MS }
    );
    if (metaRes.ok) {
      const meta = await metaRes.json();
      if (meta?.name) fileName = sanitizeFilename(meta.name, fileName);
      if (meta?.size) fileSize = Number(meta.size);
      if (meta?.file?.mimeType) mimeType = meta.file.mimeType;
    } else {
      cancelBodyQuietly(metaRes);
    }
  } catch (err) {
    console.warn('[OneDrive] Meta lookup warning:', err.message);
  }

  // Fallback to direct content probe if meta API didn't return size
  if (!fileSize) {
    try {
      const probe = await probeDirectUrl(contentApiUrl, SERVICE_HOST_ALLOWLIST.onedrive);
      if (probe.size) fileSize = probe.size;
      if (probe.fileName) fileName = probe.fileName;
      if (probe.mimeType) mimeType = probe.mimeType;
    } catch (_) {}
  }

  const streamUrl = `${baseUrl}/api/stream?service=onedrive&url=${encodeURIComponent(contentApiUrl)}&name=${encodeURIComponent(fileName)}`;

  return {
    service: 'OneDrive',
    type: 'file',
    name: fileName,
    size: fileSize,
    rawSize: fileSize,
    sizeFormatted: fileSize ? formatBytes(fileSize) : 'Direct stream',
    mimetype: mimeType,
    rawLink: contentApiUrl,
    directStreamUrl: streamUrl,
    curlCommand: `curl -L -C - -o "${fileName}" "${streamUrl}"`,
  };
}

// -------------------------------------------------------------
// BUZZHEAVIER RESOLVER
// -------------------------------------------------------------
function parseBuzzheavierId(rawUrl) {
  const m = rawUrl.match(/(?:buzzheavier\.com|bzzhr\.co)\/([a-zA-Z0-9_-]{6,})/i);
  return m ? m[1] : null;
}

async function resolveBuzzheavier(url, baseUrl) {
  const fileId = parseBuzzheavierId(url);
  if (!fileId) throw new Error('Invalid Buzzheavier URL. Could not extract file ID.');

  const pageUrl = `https://buzzheavier.com/${encodeURIComponent(fileId)}`;
  const dlEndpoint = `${pageUrl}/download`;

  const { res } = await safeFetch(
    dlEndpoint,
    {
      method: 'GET',
      redirect: 'manual',
      headers: {
        'User-Agent': DEFAULT_USER_AGENT,
        'HX-Request': 'true',
        'HX-Current-URL': pageUrl,
        Referer: pageUrl,
      },
    },
    { allowedDomains: SERVICE_HOST_ALLOWLIST.buzzheavier, timeoutMs: META_TIMEOUT_MS }
  );

  const hxRedirect = res.headers.get('hx-redirect') || res.headers.get('location');
  cancelBodyQuietly(res);

  if (!hxRedirect) {
    throw new Error('Buzzheavier did not return a direct download redirect.');
  }

  const directUrl = new URL(hxRedirect, pageUrl).toString();
  await assertSafePublicUrl(directUrl, SERVICE_HOST_ALLOWLIST.buzzheavier);

  let fileName = sanitizeFilename(path.basename(new URL(directUrl).pathname) || `buzzheavier_${fileId}`);
  let fileSize = null;
  let mimeType = 'application/octet-stream';

  try {
    const probe = await probeDirectUrl(directUrl, SERVICE_HOST_ALLOWLIST.buzzheavier, { Referer: pageUrl });
    if (probe.size) fileSize = probe.size;
    if (probe.fileName) fileName = probe.fileName;
    if (probe.mimeType) mimeType = probe.mimeType;
  } catch (_) {}

  const streamUrl = `${baseUrl}/api/stream?service=buzzheavier&url=${encodeURIComponent(directUrl)}&name=${encodeURIComponent(fileName)}`;

  return {
    id: fileId,
    service: 'Buzzheavier',
    type: 'file',
    name: fileName,
    size: fileSize,
    rawSize: fileSize,
    sizeFormatted: fileSize ? formatBytes(fileSize) : 'Direct stream',
    mimetype: mimeType,
    rawLink: directUrl,
    directStreamUrl: streamUrl,
    curlCommand: `curl -L -C - -o "${fileName}" "${streamUrl}"`,
  };
}

// -------------------------------------------------------------
// CATBOX / LITTERBOX RESOLVER
// -------------------------------------------------------------
async function resolveCatbox(url, baseUrl) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch (_) {
    throw new Error('Invalid Catbox URL.');
  }

  await assertSafePublicUrl(url, SERVICE_HOST_ALLOWLIST.catbox);
  const pathName = sanitizeFilename(path.basename(parsed.pathname) || 'catbox_file');

  let probe = { size: null, mimeType: 'application/octet-stream', fileName: null };
  try {
    probe = await probeDirectUrl(url, SERVICE_HOST_ALLOWLIST.catbox, { Referer: 'https://catbox.moe/' });
  } catch (_) {}

  const fileName = probe.fileName || pathName;
  const streamUrl = `${baseUrl}/api/stream?service=catbox&url=${encodeURIComponent(url)}&name=${encodeURIComponent(fileName)}`;

  return {
    service: 'Catbox',
    type: 'file',
    name: fileName,
    size: probe.size,
    rawSize: probe.size,
    sizeFormatted: probe.size ? formatBytes(probe.size) : 'Direct stream',
    mimetype: probe.mimeType,
    rawLink: url,
    directStreamUrl: streamUrl,
    curlCommand: `curl -L -C - -o "${fileName}" "${streamUrl}"`,
  };
}

// -------------------------------------------------------------
// GITHUB RELEASES & RAW RESOLVER
// -------------------------------------------------------------
async function resolveGitHub(url, baseUrl) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch (_) {
    throw new Error('Invalid GitHub URL.');
  }

  // Convert standard blob URLs to raw.githubusercontent.com automatically
  let targetUrl = url;
  if (parsed.hostname === 'github.com' && /^\/[^/]+\/[^/]+\/blob\//.test(parsed.pathname)) {
    targetUrl = `https://raw.githubusercontent.com${parsed.pathname.replace('/blob/', '/')}`;
  }

  await assertSafePublicUrl(targetUrl, SERVICE_HOST_ALLOWLIST.github);
  const pathName = sanitizeFilename(path.basename(new URL(targetUrl).pathname) || 'github_file');

  let probe = { size: null, mimeType: 'application/octet-stream', fileName: null };
  try {
    probe = await probeDirectUrl(targetUrl, SERVICE_HOST_ALLOWLIST.github, { Referer: 'https://github.com/' });
  } catch (_) {}

  const fileName = probe.fileName || pathName;
  const streamUrl = `${baseUrl}/api/stream?service=github&url=${encodeURIComponent(targetUrl)}&name=${encodeURIComponent(fileName)}`;

  return {
    service: 'GitHub',
    type: 'file',
    name: fileName,
    size: probe.size,
    rawSize: probe.size,
    sizeFormatted: probe.size ? formatBytes(probe.size) : 'Direct stream',
    mimetype: probe.mimeType,
    rawLink: targetUrl,
    directStreamUrl: streamUrl,
    curlCommand: `curl -L -C - -o "${fileName}" "${streamUrl}"`,
  };
}

// -------------------------------------------------------------
// POST /api/resolve
// -------------------------------------------------------------
app.post('/api/resolve', async (req, res) => {
  try {
    const { url, password, token } = req.body || {};
    if (!url || typeof url !== 'string' || !url.trim()) {
      return res.status(400).json({ success: false, error: 'Please provide a valid file URL.' });
    }

    const trimmedUrl = url.trim();
    const baseUrl = getBaseUrl(req);
    const service = detectService(trimmedUrl);

    if (!service || service === 'unsupported') {
      return res.status(400).json({
        success: false,
        error: 'Unsupported URL. Supported hosts: Google Drive, Gofile, MediaFire, MEGA, PixelDrain, AnonFilesNew, Dropbox, OneDrive, Buzzheavier, Catbox, and GitHub.',
      });
    }

    let resultData;
    switch (service) {
      case 'gdrive':
        resultData = await resolveGoogleDrive(trimmedUrl, baseUrl);
        break;
      case 'mediafire':
        resultData = await resolveMediaFire(trimmedUrl, baseUrl);
        break;
      case 'mega':
        resultData = await resolveMega(trimmedUrl, baseUrl);
        break;
      case 'anonfiles':
        resultData = await resolveAnonFiles(trimmedUrl, baseUrl);
        break;
      case 'pixeldrain':
        resultData = await resolvePixelDrain(trimmedUrl, baseUrl);
        break;
      case 'gofile':
        resultData = await resolveGofile(trimmedUrl, password, token, baseUrl);
        break;
      case 'dropbox':
        resultData = await resolveDropbox(trimmedUrl, baseUrl);
        break;
      case 'onedrive':
        resultData = await resolveOneDrive(trimmedUrl, baseUrl);
        break;
      case 'buzzheavier':
        resultData = await resolveBuzzheavier(trimmedUrl, baseUrl);
        break;
      case 'catbox':
        resultData = await resolveCatbox(trimmedUrl, baseUrl);
        break;
      case 'github':
        resultData = await resolveGitHub(trimmedUrl, baseUrl);
        break;
    }

    res.json({ success: true, data: resultData });
  } catch (err) {
    console.error('[Resolve Error]:', err.message);
    const status = err.message.includes('blocked') || err.message.includes('not permitted') ? 403 : 500;
    res.status(status).json({ success: false, error: err.message });
  }
});

// -------------------------------------------------------------
// ALL /api/stream (Resilient Zero-Storage Streaming Proxy)
// -------------------------------------------------------------
app.all('/api/stream', async (req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return res.status(405).send('Method Not Allowed');
  }

  const state = createDisconnectTracker(req, res);

  try {
    const rawService = req.query.service ? String(req.query.service).toLowerCase() : detectService(String(req.query.url || ''));
    const filename = sanitizeFilename(String(req.query.name || 'download'));

    if (!rawService || rawService === 'unsupported' || rawService === 'generic') {
      return res.status(400).send('Unsupported or missing streaming service.');
    }

    configureLongLivedStreamResponse(req, res);

    // ---------------------------------------------------------
    // 1. MEGA Streaming (On-the-fly decrypt + auto-resume)
    // ---------------------------------------------------------
    if (rawService === 'mega') {
      const megaUrl = req.query.url ? String(req.query.url) : '';
      if (!megaUrl) return res.status(400).send('Missing MEGA URL');

      const file = MegaFile.fromURL(megaUrl);
      await file.loadAttributes();

      let targetFile = file;
      if (file.directory && req.query.fileNode) {
        const found = (file.children || []).find(
          (c) => String(c.nodeId || c.downloadId) === String(req.query.fileNode)
        );
        if (!found) return res.status(404).send('MEGA file node not found in folder.');
        targetFile = found;
      }

      const totalSize = targetFile.size;
      const range = parseByteRange(req.headers.range, totalSize);
      if (range.invalid) {
        res.setHeader('Content-Range', `bytes */${totalSize}`);
        return res.status(416).end();
      }

      const finalName = req.query.name ? filename : sanitizeFilename(targetFile.name || 'mega_download');
      res.setHeader('Content-Disposition', formatContentDisposition(finalName));
      res.setHeader('Content-Type', 'application/octet-stream');

      if (range.isRange) {
        res.status(206);
        res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${totalSize}`);
        res.setHeader('Content-Length', range.end - range.start + 1);
      } else {
        res.status(200);
        res.setHeader('Content-Length', totalSize);
      }

      if (req.method === 'HEAD') return res.end();

      let currentOffset = range.start;
      const endLimit = range.end;
      let failures = 0;

      while (currentOffset <= endLimit && !state.closed) {
        let bytesThisCycle = 0;
        const stream = targetFile.download({ start: currentOffset, end: endLimit });
        let idleTimer = null;

        const resetIdle = () => {
          if (idleTimer) clearTimeout(idleTimer);
          idleTimer = setTimeout(() => {
            stream.destroy(new Error(`MEGA stream stalled for ${Math.round(STREAM_IDLE_TIMEOUT_MS / 1000)}s`));
          }, STREAM_IDLE_TIMEOUT_MS);
        };

        const onClose = () => {
          if (idleTimer) clearTimeout(idleTimer);
          stream.destroy();
        };

        res.once('close', onClose);

        try {
          resetIdle();
          for await (const chunk of stream) {
            if (state.closed) break;
            resetIdle();
            const remaining = endLimit - currentOffset + 1;
            if (remaining <= 0) break;
            const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
            const ok = await writeChunkWithBackpressure(res, slice, state);
            if (!ok) break;
            bytesThisCycle += slice.length;
            currentOffset += slice.length;
            if (slice.length >= remaining) break;
          }

          if (bytesThisCycle > 0) failures = 0;
          if (currentOffset > endLimit) break;
          if (bytesThisCycle === 0) throw new Error('Zero bytes received from MEGA stream');
        } catch (err) {
          if (state.closed) break;
          failures++;
          console.warn(`[MEGA Stream] Interrupted at ${currentOffset}/${totalSize}: ${err.message} (${failures}/${STREAM_MAX_RETRIES})`);
          if (failures >= STREAM_MAX_RETRIES) {
            if (!res.writableEnded && !res.destroyed) res.destroy(err);
            return;
          }
          await sleep(Math.min(1000 * Math.pow(1.5, failures - 1), 10000));
        } finally {
          if (idleTimer) clearTimeout(idleTimer);
          res.removeListener('close', onClose);
          if (!stream.destroyed) stream.destroy();
        }
      }

      if (!state.closed && !res.writableEnded && !res.destroyed) res.end();
      return;
    }

    // ---------------------------------------------------------
    // 2. Google Drive Streaming (64 MB chunk loop + auto-refresh)
    // ---------------------------------------------------------
    if (rawService === 'gdrive') {
      const fileId = req.query.id ? String(req.query.id) : parseGoogleDriveId(String(req.query.url || ''));
      if (!fileId || !/^[a-zA-Z0-9_-]{15,}$/.test(fileId)) {
        return res.status(400).send('Invalid or missing Google Drive File ID');
      }

      let session;
      try {
        session = await getGDriveDownloadSession(fileId);
      } catch (sessionErr) {
        if (sessionErr.code === 'QUOTA_EXCEEDED' || sessionErr.message.includes('Quota') || sessionErr.message.includes('Too many users')) {
          res.status(429);
          if (req.headers.accept?.includes('application/json')) {
            return res.json({
              error: 'Google Drive Quota Exceeded',
              message: sessionErr.message,
              bypass: 'Open the file in Google Drive, select "Make a copy" to your own Google Drive, and stream from your copy.',
            });
          }
          return res.send(
            'HTTP 429 - Google Drive Download Quota Exceeded\n\nGoogle has temporarily locked downloads for this file.\n\nBypass:\n1. Open the file in Google Drive.\n2. Click "Make a copy" to your own Drive.\n3. Convert the copied link.\n'
          );
        }
        throw sessionErr;
      }

      let effectiveName = filename;
      let totalSize = null;
      let etag = null;
      let probeRes = session.initialResponse;

      if (!probeRes || (!probeRes.ok && probeRes.status !== 206)) {
        cancelBodyQuietly(probeRes);
        ({ res: probeRes } = await safeFetch(
          session.url,
          { headers: { 'User-Agent': DEFAULT_USER_AGENT, Range: 'bytes=0-1023' }, redirect: 'follow' },
          { allowedDomains: SERVICE_HOST_ALLOWLIST.gdrive, timeoutMs: META_TIMEOUT_MS, cookieJar: session.cookieJar }
        ));
      }

      if (probeRes && (probeRes.ok || probeRes.status === 206)) {
        const ct = probeRes.headers.get('content-type') || '';
        const cd = probeRes.headers.get('content-disposition') || '';
        etag = probeRes.headers.get('etag') || null;
        if (!ct.includes('text/html') || cd.includes('attachment')) {
          if (cd.includes('filename=')) {
            const fnMatch = cd.match(/filename\*?=(?:UTF-8'')?["']?([^"';]+)["']?/i);
            if (fnMatch) effectiveName = sanitizeFilename(fnMatch[1], effectiveName);
          }
          totalSize = extractTotalSizeFromProbe(probeRes);
        } else {
          const probeHtml = await probeRes.text().catch(() => '');
          if (/Quota exceeded|Too many users/i.test(probeHtml)) {
            return res.status(429).send(
              'HTTP 429 - Google Drive Download Quota Exceeded\n\nGoogle has temporarily locked downloads for this file.\n\nBypass:\n1. Open the file in Google Drive.\n2. Click "Make a copy" to your own Drive.\n3. Convert the copied link.\n'
            );
          }
        }
      }
      // Always release the probe socket/body so it never leaks!
      cancelBodyQuietly(probeRes);

      const range = parseByteRange(req.headers.range, totalSize);
      if (range.invalid) {
        if (totalSize) res.setHeader('Content-Range', `bytes */${totalSize}`);
        return res.status(416).end();
      }

      if (range.isRange) {
        res.status(206);
        if (totalSize !== null) {
          res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${totalSize}`);
          res.setHeader('Content-Length', range.end - range.start + 1);
        }
      } else {
        res.status(200);
        if (totalSize !== null) {
          res.setHeader('Content-Length', totalSize);
        }
      }

      if (etag) res.setHeader('ETag', etag);
      res.setHeader('Content-Disposition', formatContentDisposition(effectiveName));
      res.setHeader('Content-Type', 'application/octet-stream');

      if (req.method === 'HEAD') return res.end();

      return runResilientHttpStream({
        req,
        res,
        state,
        startOffset: range.start,
        endLimit: range.end,
        totalSize,
        chunkSize: GDRIVE_CHUNK_SIZE,
        initialSession: session,
        expectedEtag: etag,
        label: 'GDrive Stream',
        getRequestSpec: async (sess) => ({
          url: sess.url,
          headers: { 'User-Agent': DEFAULT_USER_AGENT },
          allowedDomains: SERVICE_HOST_ALLOWLIST.gdrive,
          cookieJar: sess.cookieJar,
        }),
        refreshSession: async (sess) => {
          const fresh = await getGDriveDownloadSession(fileId, sess.cookieJar);
          cancelBodyQuietly(fresh.initialResponse);
          fresh.initialResponse = null;
          return fresh;
        },
      });
    }

    // ---------------------------------------------------------
    // 3. PixelDrain, Gofile, MediaFire, AnonFiles (Resilient Proxy)
    // ---------------------------------------------------------
    let targetUrl;
    let allowedDomains;
    const baseHeaders = {
      'User-Agent': DEFAULT_USER_AGENT,
      Accept: '*/*',
      'Accept-Encoding': 'identity',
    };

    if (rawService === 'pixeldrain') {
      const fileId = req.query.id ? String(req.query.id) : parsePixelDrain(String(req.query.url || ''))?.id;
      if (!fileId || !/^[a-zA-Z0-9_-]{4,32}$/.test(fileId)) {
        return res.status(400).send('Invalid or missing PixelDrain file ID');
      }
      targetUrl = `https://pixeldrain.com/api/file/${encodeURIComponent(fileId)}?download`;
      allowedDomains = SERVICE_HOST_ALLOWLIST.pixeldrain;
      baseHeaders['Referer'] = 'https://pixeldrain.com/';
    } else if (rawService === 'gofile') {
      targetUrl = req.query.url ? String(req.query.url) : '';
      if (!targetUrl) return res.status(400).send('Missing target URL');
      allowedDomains = SERVICE_HOST_ALLOWLIST.gofile;
      baseHeaders['Referer'] = 'https://gofile.io/';
      const customToken = req.query.tref ? getEphemeralToken(String(req.query.tref)) : null;
      const token = customToken || cachedGofileToken;
      if (token) {
        baseHeaders['Cookie'] = `accountToken=${token}`;
        baseHeaders['Authorization'] = `Bearer ${token}`;
      }
    } else if (rawService === 'mediafire') {
      targetUrl = req.query.url ? String(req.query.url) : '';
      if (!targetUrl) return res.status(400).send('Missing target URL');
      allowedDomains = SERVICE_HOST_ALLOWLIST.mediafire;
      baseHeaders['Referer'] = 'https://www.mediafire.com/';
    } else if (rawService === 'anonfiles') {
      targetUrl = req.query.url ? String(req.query.url) : '';
      if (!targetUrl) return res.status(400).send('Missing target URL');
      allowedDomains = SERVICE_HOST_ALLOWLIST.anonfiles;
      baseHeaders['Referer'] = 'https://anonfilesnew.com/';
    } else if (rawService === 'dropbox') {
      targetUrl = req.query.url ? String(req.query.url) : '';
      if (!targetUrl) return res.status(400).send('Missing target URL');
      allowedDomains = SERVICE_HOST_ALLOWLIST.dropbox;
      baseHeaders['Referer'] = 'https://www.dropbox.com/';
    } else if (rawService === 'onedrive') {
      targetUrl = req.query.url ? String(req.query.url) : '';
      if (!targetUrl) return res.status(400).send('Missing target URL');
      allowedDomains = SERVICE_HOST_ALLOWLIST.onedrive;
      baseHeaders['Referer'] = 'https://onedrive.live.com/';
    } else if (rawService === 'buzzheavier') {
      targetUrl = req.query.url ? String(req.query.url) : '';
      if (!targetUrl) return res.status(400).send('Missing target URL');
      allowedDomains = SERVICE_HOST_ALLOWLIST.buzzheavier;
      baseHeaders['Referer'] = 'https://buzzheavier.com/';
    } else if (rawService === 'catbox') {
      targetUrl = req.query.url ? String(req.query.url) : '';
      if (!targetUrl) return res.status(400).send('Missing target URL');
      allowedDomains = SERVICE_HOST_ALLOWLIST.catbox;
      baseHeaders['Referer'] = 'https://catbox.moe/';
    } else if (rawService === 'github') {
      targetUrl = req.query.url ? String(req.query.url) : '';
      if (!targetUrl) return res.status(400).send('Missing target URL');
      allowedDomains = SERVICE_HOST_ALLOWLIST.github;
      baseHeaders['Referer'] = 'https://github.com/';
    } else {
      return res.status(400).send(`Unsupported streaming service: ${rawService}`);
    }

    // Validate URL before making any upstream call
    await assertSafePublicUrl(targetUrl, allowedDomains);

    // Probe upstream headers (HEAD, with Range: bytes=0-0 fallback)
    let probeRes = null;
    try {
      ({ res: probeRes } = await safeFetch(
        targetUrl,
        { method: 'HEAD', headers: baseHeaders, redirect: 'follow' },
        { allowedDomains, timeoutMs: META_TIMEOUT_MS }
      ));
    } catch (_) {}

    if (!probeRes || !probeRes.ok) {
      cancelBodyQuietly(probeRes);
      try {
        ({ res: probeRes } = await safeFetch(
          targetUrl,
          { method: 'GET', headers: { ...baseHeaders, Range: 'bytes=0-0' }, redirect: 'follow' },
          { allowedDomains, timeoutMs: META_TIMEOUT_MS }
        ));
      } catch (probeErr) {
        return res.status(502).send(`Upstream probe failed: ${probeErr.message}`);
      }
    }

    if (!probeRes || (!probeRes.ok && probeRes.status !== 206)) {
      const code = probeRes ? probeRes.status : 502;
      cancelBodyQuietly(probeRes);
      return res.status(code).send(`Upstream server returned HTTP ${code}`);
    }

    const totalSize = extractTotalSizeFromProbe(probeRes);
    const etag = probeRes.headers.get('etag') || null;
    const contentType = probeRes.headers.get('content-type') || 'application/octet-stream';
    const lastModified = probeRes.headers.get('last-modified') || null;
    cancelBodyQuietly(probeRes);

    const range = parseByteRange(req.headers.range, totalSize);
    if (range.invalid) {
      if (totalSize !== null) res.setHeader('Content-Range', `bytes */${totalSize}`);
      return res.status(416).end();
    }

    if (range.isRange) {
      res.status(206);
      if (totalSize !== null) {
        res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${totalSize}`);
        res.setHeader('Content-Length', range.end - range.start + 1);
      }
    } else {
      res.status(200);
      if (totalSize !== null) {
        res.setHeader('Content-Length', totalSize);
      }
    }

    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Disposition', formatContentDisposition(filename));
    if (etag) res.setHeader('ETag', etag);
    if (lastModified) res.setHeader('Last-Modified', lastModified);

    if (req.method === 'HEAD') return res.end();

    return runResilientHttpStream({
      req,
      res,
      state,
      startOffset: range.start,
      endLimit: range.end,
      totalSize,
      chunkSize: null, // Stream continuously; on drop/stall, resume automatically at exact byte offset
      initialSession: { url: targetUrl },
      expectedEtag: etag,
      label: `${rawService} Stream`,
      getRequestSpec: async (sess) => ({
        url: sess.url,
        headers: baseHeaders,
        allowedDomains,
      }),
      refreshSession: async (sess) => sess,
    });
  } catch (err) {
    console.error('[Stream Proxy Error]:', err.message);
    if (!res.headersSent) {
      const status = err.message.includes('blocked') || err.message.includes('not permitted') ? 403 : 500;
      res.status(status).send(`Streaming proxy error: ${err.message}`);
    } else if (!res.writableEnded && !res.destroyed) {
      res.destroy(err);
    }
  }
});

// -------------------------------------------------------------
// GET /api/health
// -------------------------------------------------------------
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    version: '2.0.0',
    services: [
      'Gofile',
      'Google Drive',
      'MediaFire',
      'MEGA',
      'AnonFilesNew',
      'PixelDrain',
      'Dropbox',
      'OneDrive',
      'Buzzheavier',
      'Catbox',
      'GitHub',
    ],
    config: {
      gdriveChunkSizeMB: GDRIVE_CHUNK_SIZE_MB,
      streamIdleTimeoutMs: STREAM_IDLE_TIMEOUT_MS,
      streamMaxRetries: STREAM_MAX_RETRIES,
      requestTimeout: 'disabled (multi-hour 500GB+ ready)',
    },
  });
});

// -------------------------------------------------------------
// SERVER STARTUP & GRACEFUL SHUTDOWN
// -------------------------------------------------------------
function startServer() {
  const server = app.listen(PORT, () => {
    console.log('=====================================================');
    console.log(`Universal Direct Stream Converter v2.0.0 on port ${PORT}`);
    console.log(`Local URL: http://localhost:${PORT}`);
    console.log(`Chunk Size: ${GDRIVE_CHUNK_SIZE_MB} MB | Idle Timeout: ${STREAM_IDLE_TIMEOUT_MS / 1000}s | Max Retries: ${STREAM_MAX_RETRIES}`);
    console.log('Supported (11): Google Drive, Gofile, MediaFire, MEGA, PixelDrain, AnonFilesNew, Dropbox, OneDrive, Buzzheavier, Catbox, GitHub');
    console.log('=====================================================');
  });

  // CRITICAL for 500+ GB downloads: disable Node's default 5-minute requestTimeout!
  server.requestTimeout = 0;
  server.timeout = 0;
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 70000;

  const shutdown = (signal) => {
    console.log(`\nReceived ${signal}, shutting down gracefully...`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 5000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  return server;
}

if (require.main === module) {
  startServer();
}

module.exports = {
  app,
  startServer,
  parseByteRange,
  extractTotalSizeFromProbe,
  runResilientHttpStream,
  escapeShellArg,
  isPrivateIp,
  sanitizeFilename,
  formatContentDisposition,
  detectService,
  extractAnonFilesLink,
};
