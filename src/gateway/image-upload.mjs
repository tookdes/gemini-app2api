import crypto from 'node:crypto';
import { protocolError } from '../tool-protocol.mjs';
import { MAX_IMAGES, MAX_IMAGE_BYTES, MAX_TOTAL_IMAGE_BYTES } from '../image-input.mjs';
import { connectHttp2, resolveOutboundUserAgent } from './outbound-proxy.mjs';
import { NATIVE_ATTACHMENT_EXTENSIONS } from '../../native-wire/robin-current.mjs';

const ORIGIN = 'https://push.clients6.google.com';
export const DEFAULT_UPLOAD_CONCURRENCY = 8;
export const DEFAULT_MAX_IN_FLIGHT_BYTES = 4 * 1024 * 1024;
export const MAX_UPLOAD_TIMEOUT_MS = 600_000;
const fail = (suffix, status = 502) => { throw protocolError(`NATIVE_IMAGE_UPLOAD_${suffix}`, status); };
const mimeTypes = new Set(Object.keys(NATIVE_ATTACHMENT_EXTENSIONS));
const drainError = () => {};

/** Ephemeral in-memory per-account hash -> blobId LRU cache. Never stores image bytes or persists to disk. */
export function createImageBlobCache({ maxEntries = 2048, ttlMs = 15 * 60 * 1000, now = Date.now } = {}) {
  const entries = new Map();
  const limit = Number.isSafeInteger(maxEntries) && maxEntries > 0 ? maxEntries : 2048;
  const ttl = Number.isSafeInteger(ttlMs) && ttlMs > 0 ? ttlMs : 15 * 60 * 1000;
  function keyOf(accountId, mimeType, data) {
    const digest = crypto.createHash('sha256').update(data).digest('hex');
    return `${accountId}\0${mimeType}\0${digest}`;
  }
  function get(key) {
    const entry = entries.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= now()) {
      entries.delete(key);
      return null;
    }
    // Refresh LRU recency.
    entries.delete(key);
    entries.set(key, entry);
    return { blobId: entry.blobId, mimeType: entry.mimeType };
  }
  function set(key, { blobId, mimeType }) {
    if (typeof key !== 'string' || !key || typeof blobId !== 'string' || !blobId || !mimeTypes.has(mimeType)) return;
    entries.delete(key);
    while (entries.size >= limit) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
    entries.set(key, { blobId, mimeType, expiresAt: now() + ttl });
  }
  function del(key) { entries.delete(key); }
  function deleteAccount(accountId) {
    const prefix = `${accountId}\0`;
    for (const key of entries.keys()) if (key.startsWith(prefix)) entries.delete(key);
  }
  function clear() { entries.clear(); }
  return {
    keyOf,
    get,
    set,
    delete: del,
    deleteAccount,
    clear,
    get size() { return entries.size; },
  };
}

function validateImages(images) {
  if (!Array.isArray(images) || images.length > MAX_IMAGES) fail('INVALID_RESPONSE');
  let total = 0;
  for (const image of images) {
    if (!image || !Buffer.isBuffer(image.data) || !image.data.length || !mimeTypes.has(image.mimeType)) fail('INVALID_RESPONSE');
    if (image.data.length > MAX_IMAGE_BYTES) fail('INVALID_RESPONSE');
    total += image.data.length;
    if (total > MAX_TOTAL_IMAGE_BYTES) fail('INVALID_RESPONSE');
  }
}

function boundedLocation(value) {
  if (Array.isArray(value)) value = value.length === 1 ? value[0] : null;
  if (typeof value !== 'string' || Buffer.byteLength(value) > 8192 || /[\x00-\x20\x7f\\]/.test(value)) fail('LOCATION_REJECTED');
  let parsed;
  try { parsed = new URL(value); } catch { fail('LOCATION_REJECTED'); }
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'push.clients6.google.com' || parsed.port !== '' || parsed.username || parsed.password || parsed.hash || !parsed.pathname.startsWith('/upload/')) fail('LOCATION_REJECTED');
  return parsed;
}

export async function uploadNativeImages(
  token,
  images,
  { signal, timeoutMs = 60000, concurrency = DEFAULT_UPLOAD_CONCURRENCY, maxInFlightBytes = DEFAULT_MAX_IN_FLIGHT_BYTES, onUploaded } = {},
  { connect = connectHttp2 } = {},
) {
  validateImages(images);
  if (!images.length) return [];
  if (
    typeof token !== 'string' ||
    !token ||
    token.length > 65536 ||
    /\s|[\x00-\x1f\x7f]/u.test(token) ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > MAX_UPLOAD_TIMEOUT_MS ||
    !Number.isSafeInteger(concurrency) ||
    concurrency < 1 ||
    concurrency > 32 ||
    !Number.isSafeInteger(maxInFlightBytes) ||
    maxInFlightBytes < 1 ||
    (onUploaded !== undefined && typeof onUploaded !== 'function') ||
    (signal !== undefined && (!signal || typeof signal.addEventListener !== 'function')) ||
    typeof connect !== 'function'
  ) fail('INVALID_RESPONSE');
  if (signal?.aborted) fail('CANCELLED', 499);
  const deadline = Date.now() + timeoutMs;
  let session, timeout, sessionFailed = false, batchError = null;
  let inFlightBytes = 0, activeUploads = 0;
  const activeStops = new Set();
  const budgetWaiters = [];
  const wakeBudgetWaiters = () => {
    while (budgetWaiters.length) {
      const next = budgetWaiters[0];
      if (activeUploads === 0 || inFlightBytes + next.bytes <= maxInFlightBytes || batchError || sessionFailed || signal?.aborted) {
        budgetWaiters.shift();
        next.resolve();
      } else {
        break;
      }
    }
  };
  const acquireByteBudget = async (bytes) => {
    while (activeUploads > 0 && inFlightBytes + bytes > maxInFlightBytes && !batchError && !sessionFailed && !signal?.aborted) {
      await new Promise(resolve => budgetWaiters.push({ bytes, resolve }));
    }
    ensureAlive();
    activeUploads++;
    inFlightBytes += bytes;
  };
  const releaseByteBudget = (bytes) => {
    activeUploads = Math.max(0, activeUploads - 1);
    inFlightBytes = Math.max(0, inFlightBytes - bytes);
    wakeBudgetWaiters();
  };
  const stopAll = (err) => {
    if (!batchError) batchError = err;
    wakeBudgetWaiters();
    for (const stop of [...activeStops]) stop(err);
  };
  const abortCode = () => signal?.aborted ? ['CANCELLED', 499] : Date.now() >= deadline ? ['TIMEOUT', 504] : null;
  const ensureAlive = () => {
    if (batchError) throw batchError;
    const stopped = abortCode(); if (stopped) fail(...stopped);
    if (sessionFailed || session?.destroyed || session?.closed) fail('RESET');
  };
  const request = (headers, body, maxBody) => new Promise((resolve, reject) => {
    let stream, responseHeaders, chunks = [], size = 0, settled = false, ended = false;
    const cleanup = () => {
      activeStops.delete(onForcedStop);
      signal?.removeEventListener('abort', onAbort);
      stream?.removeListener('response', onResponse);
      stream?.removeListener('data', onData);
      stream?.removeListener('end', onEnd);
      stream?.removeListener('error', onError);
      stream?.removeListener('aborted', onAborted);
      stream?.removeListener('close', onClose);
      stream?.on('error', drainError);
    };
    const finish = (error, result) => { if (settled) return; settled = true; cleanup(); error ? reject(error) : resolve(result); };
    const onForcedStop = error => { finish(error); try { stream?.close(); } catch {} };
    const onAbort = () => { const c = abortCode() || ['CANCELLED', 499]; onForcedStop(protocolError(`NATIVE_IMAGE_UPLOAD_${c[0]}`, c[1])); };
    const onResponse = h => {
      responseHeaders = h;
      let headerBytes = 0;
      for (const [key, value] of Object.entries(h)) {
        headerBytes += Buffer.byteLength(key) + Buffer.byteLength(Array.isArray(value) ? value.join('') : String(value ?? ''));
        if (headerBytes > 8192) { finish(protocolError('NATIVE_IMAGE_UPLOAD_INVALID_RESPONSE', 502)); return; }
      }
    };
    const onData = chunk => { size += chunk.length; if (size > maxBody) { finish(protocolError('NATIVE_IMAGE_UPLOAD_INVALID_RESPONSE', 502)); try { stream.close(); } catch {} return; } chunks.push(Buffer.from(chunk)); };
    const onError = () => { const c = abortCode(); finish(c ? protocolError(`NATIVE_IMAGE_UPLOAD_${c[0]}`, c[1]) : protocolError('NATIVE_IMAGE_UPLOAD_RESET', 502)); };
    const onAborted = () => onError();
    const onEnd = () => { ended = true; };
    const onClose = () => {
      if (!ended || stream.rstCode) { onError(); return; }
      const c = abortCode(); if (c) { finish(protocolError(`NATIVE_IMAGE_UPLOAD_${c[0]}`, c[1])); return; }
      if (session?.destroyed || session?.closed || stream.rstCode) { finish(protocolError('NATIVE_IMAGE_UPLOAD_RESET', 502)); return; }
      if (!responseHeaders) { finish(protocolError('NATIVE_IMAGE_UPLOAD_INVALID_RESPONSE', 502)); return; }
      const status = Number(responseHeaders[':status']);
      if (status !== 200) { finish(protocolError('NATIVE_IMAGE_UPLOAD_INVALID_RESPONSE', status === 401 || status === 403 ? 403 : status === 429 ? 429 : 502)); return; }
      finish(null, { headers: responseHeaders, body: Buffer.concat(chunks) });
    };
    activeStops.add(onForcedStop);
    try {
      ensureAlive();
      stream = session.request(headers);
      signal?.addEventListener('abort', onAbort, { once: true });
      stream.on('response', onResponse); stream.on('data', onData); stream.on('end', onEnd); stream.on('error', onError); stream.on('aborted', onAborted); stream.on('close', onClose);
      if (signal?.aborted) onAbort();
      else if (body) stream.end(body); else stream.end();
    } catch (err) {
      if (typeof err?.code === 'string' && err.code.startsWith('NATIVE_IMAGE_UPLOAD_')) { finish(err); return; }
      const c = abortCode();
      finish(c ? protocolError(`NATIVE_IMAGE_UPLOAD_${c[0]}`, c[1]) : protocolError('NATIVE_IMAGE_UPLOAD_RESET', 502));
    }
  });
  const onSessionError = () => { sessionFailed = true; stopAll(protocolError('NATIVE_IMAGE_UPLOAD_RESET', 502)); };
  const uploadOne = async (image) => {
    await acquireByteBudget(image.data.length);
    try {
      ensureAlive();
      const userAgent = resolveOutboundUserAgent();
      const initial = await request({ ':method': 'POST', ':path': '/upload/', authorization: `Bearer ${token}`, 'content-length': '0', 'push-id': 'feeds/mcudyrk2a4khkz', 'x-tenant-id': 'bard-storage', 'x-goog-upload-protocol': 'resumable', 'x-goog-upload-command': 'start', 'x-goog-upload-content-type': image.mimeType, 'x-goog-upload-content-length': String(image.data.length), 'user-agent': userAgent }, null, 8192);
      if (String(initial.headers['x-goog-upload-status'] ?? '').toLowerCase() !== 'active') fail('INVALID_RESPONSE');
      const location = boundedLocation(initial.headers['x-goog-upload-url']);
      ensureAlive();
      const final = await request({ ':method': 'PUT', ':path': location.pathname + location.search, 'content-length': String(image.data.length), 'x-goog-upload-protocol': 'resumable', 'x-goog-upload-command': 'upload, finalize', 'x-goog-upload-offset': '0', 'user-agent': userAgent }, image.data, 4096);
      if (String(final.headers['x-goog-upload-status'] ?? '').toLowerCase() !== 'final') fail('INVALID_RESPONSE');
      let blobId;
      try { blobId = new TextDecoder('utf-8', { fatal: true }).decode(final.body); } catch { fail('INVALID_RESPONSE'); }
      if (!blobId || Buffer.byteLength(blobId) > 4096 || /\s|[\x00-\x1f\x7f]/u.test(blobId)) fail('INVALID_RESPONSE');
      ensureAlive();
      return { blobId, mimeType: image.mimeType };
    } finally {
      releaseByteBudget(image.data.length);
    }
  };
  const onSignalAbort = () => wakeBudgetWaiters();
  signal?.addEventListener('abort', onSignalAbort, { once: true });
  try {
    try { session = connect(ORIGIN, { settings: { enablePush: false, maxHeaderListSize: 8192 } }); } catch { fail('RESET'); }
    if (!session || typeof session.request !== 'function') fail('RESET');
    try { session.socket?.setKeepAlive?.(true, 15_000); } catch {}
    session.on?.('error', onSessionError);
    session.on?.('close', onSessionError);
    timeout = setTimeout(() => { stopAll(protocolError('NATIVE_IMAGE_UPLOAD_TIMEOUT', 504)); try { session.destroy(); } catch {} }, Math.max(1, deadline - Date.now()));
    const results = new Array(images.length);
    const workerCount = Math.min(concurrency, images.length);
    let nextIndex = 0;
    const worker = async () => {
      while (!batchError) {
        const index = nextIndex++;
        if (index >= images.length) return;
        try {
          const uploaded = await uploadOne(images[index]);
          results[index] = uploaded;
          try { onUploaded?.(index, uploaded); } catch {}
        } catch (err) {
          stopAll(err);
          throw err;
        }
      }
    };
    const outcomes = await Promise.allSettled(Array.from({ length: workerCount }, () => worker()));
    const failed = outcomes.find(o => o.status === 'rejected');
    if (failed) throw failed.reason;
    if (batchError) throw batchError;
    return results;
  } catch (error) {
    if (typeof error?.code === 'string' && error.code.startsWith('NATIVE_IMAGE_UPLOAD_')) throw error;
    const c = abortCode(); if (c) fail(...c);
    fail('RESET');
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', onSignalAbort);
    wakeBudgetWaiters();
    try { session?.on?.('error', drainError); session?.removeListener?.('error', onSessionError); session?.removeListener?.('close', onSessionError); } catch {}
    try { session?.destroy(); } catch {}
  }
}

/** Shared native attachment resolver used by both Chat (NativeDirectProvider) and
 * media generators (Nano Banana I2I). Provides:
 * - Per-account + token-scoped ephemeral blobCache reuse (when blobCache is provided)
 * - Intra-batch deduplication (even when blobCache is absent)
 * - Preservation of already-uploaded slots across retries via onUploaded
 * - Bounded NATIVE_IMAGE_UPLOAD_RESET recovery (up to 2 retries at concurrency: 1)
 */
export async function resolveNativeImageAttachments(
  token,
  images,
  {
    accountId = null,
    blobCache = null,
    bypassCache = false,
    uploadImages = uploadNativeImages,
    signal,
    timeoutMs = 60_000,
    maxUploadTimeoutMs = 180_000,
    retryDelayMs = 200,
    now = Date.now,
  } = {},
) {
  if (!Array.isArray(images) || !images.length) return { attachments: [], usedCachedKeys: [] };
  const uploadTimeoutMs = Math.max(1, Math.min(Math.floor(timeoutMs), maxUploadTimeoutMs));
  const cache = !bypassCache ? blobCache : null;
  const scope = `${accountId ? `${accountId}:` : ''}${crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 16)}`;
  const cacheKeys = images.map(img =>
    blobCache && Buffer.isBuffer(img?.data) ? blobCache.keyOf(scope, img.mimeType, img.data) : null,
  );
  const dedupKeys = images.map((img, i) => {
    if (cacheKeys[i]) return cacheKeys[i];
    if (Buffer.isBuffer(img?.data) && typeof img?.mimeType === 'string') {
      const digest = crypto.createHash('sha256').update(img.data).digest('hex');
      return `${img.mimeType}\0${digest}`;
    }
    return null;
  });
  const attachments = new Array(images.length);
  const usedCachedKeys = [];
  const missImages = [];
  const missKeyToSlot = new Map();
  const missSlotIndices = [];
  for (let i = 0; i < images.length; i++) {
    const cacheKey = cacheKeys[i];
    const cached = cache && cacheKey ? cache.get(cacheKey) : null;
    if (cached && cached.mimeType === images[i].mimeType) {
      attachments[i] = cached;
      usedCachedKeys.push(cacheKey);
      continue;
    }
    const dedupKey = dedupKeys[i];
    if (dedupKey && missKeyToSlot.has(dedupKey)) {
      missSlotIndices[missKeyToSlot.get(dedupKey)].push(i);
    } else {
      const slot = missImages.length;
      if (dedupKey) missKeyToSlot.set(dedupKey, slot);
      missImages.push(images[i]);
      missSlotIndices.push([i]);
    }
  }
  if (missImages.length) {
    const deadline = now() + uploadTimeoutMs;
    const completed = new Array(missImages.length);
    const recordSlot = (slot, item) => {
      if (!item || item.mimeType !== missImages[slot].mimeType || typeof item.blobId !== 'string' || !item.blobId.length) return false;
      completed[slot] = item;
      for (const targetIndex of missSlotIndices[slot]) {
        attachments[targetIndex] = item;
        const cacheKey = cacheKeys[targetIndex];
        if (blobCache && cacheKey) blobCache.set(cacheKey, item);
      }
      return true;
    };
    const invalidUpload = () => { throw protocolError('INVALID_NATIVE_IMAGE_UPLOAD', 502); };
    for (let attempt = 0; attempt < 3; attempt++) {
      const pendingSlots = [];
      for (let slot = 0; slot < missImages.length; slot++) {
        if (!completed[slot]) pendingSlots.push(slot);
      }
      if (!pendingSlots.length) break;
      const remainingMs = Math.max(1, Math.floor(deadline - now()));
      const batch = pendingSlots.map(slot => missImages[slot]);
      try {
        const uploaded = await uploadImages(token, batch, {
          ...(signal ? { signal } : {}),
          timeoutMs: remainingMs,
          ...(attempt > 0 ? { concurrency: 1 } : {}),
          onUploaded: (batchIndex, item) => {
            const slot = pendingSlots[batchIndex];
            if (slot !== undefined) recordSlot(slot, item);
          },
        });
        if (!Array.isArray(uploaded) || uploaded.length !== batch.length) invalidUpload();
        for (let batchIndex = 0; batchIndex < uploaded.length; batchIndex++) {
          if (!recordSlot(pendingSlots[batchIndex], uploaded[batchIndex])) invalidUpload();
        }
        break;
      } catch (err) {
        const retryableReset = err?.code === 'NATIVE_IMAGE_UPLOAD_RESET' && !signal?.aborted && attempt < 2 && now() + retryDelayMs + 50 < deadline;
        if (!retryableReset) throw err;
        await new Promise((resolve, reject) => {
          const onAbort = () => { clearTimeout(t); reject(protocolError('NATIVE_IMAGE_UPLOAD_CANCELLED', 499)); };
          const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, retryDelayMs);
          signal?.addEventListener('abort', onAbort, { once: true });
        });
      }
    }
  }
  return { attachments, usedCachedKeys };
}
