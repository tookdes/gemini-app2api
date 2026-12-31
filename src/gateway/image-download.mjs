import http from 'node:http';
import https from 'node:https';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { parseRemoteImageUrl, isPublicImageAddress } from '../image-url.mjs';
import { decodeImageBytes, MAX_IMAGES, MAX_IMAGE_BYTES, MAX_TOTAL_IMAGE_BYTES, SUPPORTED_IMAGE_MIMES } from '../image-input.mjs';
import { protocolError, ProtocolError } from '../tool-protocol.mjs';
const REMOTE_FETCH_USER_AGENT = 'node';

const fail = (code, status = 400) => { throw protocolError(code, status); };
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MIME = new Set(SUPPORTED_IMAGE_MIMES);
const ACCEPT_HEADER = SUPPORTED_IMAGE_MIMES.join(', ');

const DEFAULT_DOWNLOAD_CONCURRENCY = 4;
const MAX_DOWNLOAD_CONCURRENCY = 8;

/** No proxy, cookies, caller/Google headers, cache, retries or URL-bearing errors. */
export async function downloadRemoteImages(images, { signal, timeoutMs = 30000, concurrency = DEFAULT_DOWNLOAD_CONCURRENCY } = {}, {
  lookup = dnsLookup, request = (url, options, callback) => (url.protocol === 'https:' ? https : http).request(url, options, callback),
} = {}) {
  if (!Array.isArray(images) || images.length > MAX_IMAGES) fail('IMAGE_COUNT_EXCEEDED', 413);
  if (!images.some(image => image.url)) return images;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 180000) fail('INVALID_IMAGE_DOWNLOAD_TIMEOUT');
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > MAX_DOWNLOAD_CONCURRENCY) fail('INVALID_IMAGE_DOWNLOAD_CONCURRENCY');
  if (signal?.aborted) fail('IMAGE_DOWNLOAD_ABORTED', 499);
  const controller = new AbortController();
  let rejectStop;
  let stopError = null;
  const stopped = new Promise((_, reject) => { rejectStop = reject; });
  stopped.catch(() => {});
  // The shared deadline includes DNS, every redirect and every image in this batch.
  const stop = error => {
    if (!stopError) {
      stopError = error;
      rejectStop(error);
    }
    controller.abort();
  };
  const abort = () => stop(protocolError('IMAGE_DOWNLOAD_ABORTED', 499));
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => stop(protocolError('IMAGE_DOWNLOAD_TIMEOUT', 504)), timeoutMs);
  const bounded = promise => Promise.race([promise, stopped]);
  let sharedRemaining = MAX_TOTAL_IMAGE_BYTES - images.reduce((sum, image) => sum + (image.data?.length ?? 0), 0);
  try {
    if (sharedRemaining < 0) fail('IMAGES_TOO_LARGE', 413);
    const result = new Array(images.length);
    const remoteTasks = [];
    for (let index = 0; index < images.length; index++) {
      const image = images[index];
      if (!image.url) {
        result[index] = image;
        continue;
      }
      // Validate URL syntax upfront in deterministic index order before opening any socket.
      remoteTasks.push({ index, initialUrl: parseRemoteImageUrl(image.url) });
    }

    const downloadOne = async ({ index, initialUrl }) => {
      let url = initialUrl;
      for (let redirects = 0; ; redirects++) {
        if (controller.signal.aborted) await stopped;
        const host = url.hostname.replace(/^\[|\]$/g, '');
        const addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await bounded(lookup(host, { all: true, verbatim: true }));
        if (!Array.isArray(addresses) || !addresses.length || addresses.length > 16 || addresses.some(item => !isPublicImageAddress(item.address) || isIP(item.address) !== item.family)) fail('UNSAFE_IMAGE_URL');
        const pinned = addresses[0];
        const response = await bounded(new Promise((resolve, reject) => {
          let req, res, ended = false, settled = false, size = 0;
          const finish = (error, value) => {
            if (settled) return;
            settled = true;
            controller.signal.removeEventListener('abort', cancel);
            if (error) { res?.destroy(); req?.destroy(); reject(error); } else resolve(value);
          };
          const cancel = () => finish(stopError ?? protocolError('IMAGE_DOWNLOAD_ABORTED', 499));
          try {
            if (sharedRemaining <= 0) fail('IMAGES_TOO_LARGE', 413);
            req = request(url, {
              method: 'GET', agent: false, maxHeaderSize: 16384,
              headers: { accept: ACCEPT_HEADER, 'accept-encoding': 'identity', 'user-agent': REMOTE_FETCH_USER_AGENT },
              // Pin after validation; preserve original Host, SNI and certificate verification.
              lookup: (_host, options, callback) => callback(null, ...(options?.all ? [[pinned]] : [pinned.address, pinned.family])),
            }, incoming => {
              res = incoming;
              res.on('error', () => finish(protocolError('IMAGE_DOWNLOAD_FAILED', 502)));
              res.on('aborted', () => finish(protocolError('IMAGE_DOWNLOAD_FAILED', 502)));
              if (REDIRECTS.has(res.statusCode)) {
                const location = res.headers.location;
                if (redirects >= 3 || typeof location !== 'string' || Buffer.byteLength(location) > 8192 || /[\s\\\x00-\x1f\x7f]/.test(location)) { finish(protocolError('INVALID_IMAGE_REDIRECT')); return; }
                let next;
                try { next = parseRemoteImageUrl(new URL(location, url).href); }
                catch { finish(protocolError('UNSAFE_IMAGE_URL')); return; }
                if (url.protocol === 'https:' && next.protocol !== 'https:') { finish(protocolError('UNSAFE_IMAGE_URL')); return; }
                finish(null, { next }); res.destroy(); return;
              }
              const mimeType = String(res.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
              const encoding = res.headers['content-encoding'];
              const length = res.headers['content-length'];
              if (res.statusCode !== 200) { finish(protocolError('IMAGE_DOWNLOAD_HTTP_ERROR', 502)); return; }
              if (!MIME.has(mimeType) || encoding !== undefined && encoding !== 'identity') { finish(protocolError('UNSUPPORTED_IMAGE_FORMAT')); return; }
              if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > Math.min(MAX_IMAGE_BYTES, sharedRemaining))) {
                finish(protocolError('IMAGES_TOO_LARGE', 413));
                return;
              }
              const chunks = [];
              res.on('data', chunk => {
                if (settled) return;
                size += chunk.length;
                sharedRemaining -= chunk.length;
                if (size > MAX_IMAGE_BYTES || sharedRemaining < 0) {
                  finish(protocolError('IMAGES_TOO_LARGE', 413));
                  return;
                }
                chunks.push(chunk);
              });
              res.on('end', () => { ended = true; });
              res.on('close', () => {
                if (!ended || !res.complete) { finish(protocolError('IMAGE_DOWNLOAD_FAILED', 502)); return; }
                finish(null, { data: Buffer.concat(chunks, size), mimeType });
              });
            });
            req.on('error', () => finish(protocolError('IMAGE_DOWNLOAD_FAILED', 502)));
            controller.signal.addEventListener('abort', cancel, { once: true });
            if (controller.signal.aborted) cancel(); else req.end();
          } catch (error) { finish(error); }
        }));
        if (response.next) { url = response.next; continue; }
        result[index] = decodeImageBytes(response.data, response.mimeType);
        return;
      }
    };

    const workerCount = Math.min(concurrency, remoteTasks.length);
    let cursor = 0;
    const workers = Array.from({ length: workerCount }, async () => {
      while (cursor < remoteTasks.length) {
        if (controller.signal.aborted) break;
        const task = remoteTasks[cursor++];
        try {
          await downloadOne(task);
        } catch (error) {
          stop(error);
          throw error;
        }
      }
    });
    await Promise.all(workers);
    if (stopError) throw stopError;
    return result;
  } catch (error) {
    const reported = stopError ?? error;
    if (reported instanceof ProtocolError) throw reported;
    fail('IMAGE_DOWNLOAD_FAILED', 502);
  } finally {
    controller.abort();
    clearTimeout(timer); signal?.removeEventListener('abort', abort);
  }
}
