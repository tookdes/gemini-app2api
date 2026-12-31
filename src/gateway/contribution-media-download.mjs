/** Single-source bounded downloader for Google `contribution.usercontent.google.com/download`
 * generated media assets (shared by Lyria music generation and Veo video generation).
 * Enforces strict origin/path/query allowlist, OAuth Bearer auth, redirect: 'error',
 * strict HTTP 200 (rejects 206 Partial Content and unsolicited Content-Range),
 * strict Content-Length header validation, streaming-only byte cap with reader cancellation,
 * and binary container magic-byte verification.
 */
import { validateMediaContainer } from '../image-input.mjs';
import { fault } from './oauth-client-defaults.mjs';
import { fetchWithProxy } from './outbound-proxy.mjs';

function rejectDownload(code, message, status = 502, extra = {}) {
  const err = fault(code, status);
  err.publicMessage = message;
  err.generationCommitted = true;
  Object.assign(err, extra);
  throw err;
}

export function validateContributionDownloadUrl(
  rawUrl,
  {
    errorCode = 'UNSAFE_GENERATED_MEDIA_URL',
    mediaLabel = 'media',
  } = {},
) {
  if (typeof rawUrl !== 'string' || !rawUrl || rawUrl.length > 4096 || /[\s\x00-\x1f\x7f]/.test(rawUrl)) {
    rejectDownload(errorCode, `Upstream returned an invalid generated ${mediaLabel} URL.`, 502);
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    rejectDownload(errorCode, `Upstream returned an unparseable generated ${mediaLabel} URL.`, 502);
  }
  const cParam = parsed.searchParams.get('c');
  if (
    parsed.protocol !== 'https:' ||
    parsed.hostname !== 'contribution.usercontent.google.com' ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.hash !== '' ||
    parsed.pathname !== '/download' ||
    !cParam ||
    cParam.length > 3072
  ) {
    rejectDownload(
      errorCode,
      `Upstream generated ${mediaLabel} URL failed strict Google origin verification.`,
      502,
    );
  }
  return parsed.toString();
}

export async function downloadContributionMedia(
  rawUrl,
  accessToken,
  {
    expectedMimeType,
    maxBytes,
    timeoutMs,
    signal,
    fetchImpl = fetch,
    mediaLabel = 'media',
    itemLabel = 'file',
    codes = {},
  } = {},
) {
  const c = {
    unsafeUrl: codes.unsafeUrl || 'UNSAFE_GENERATED_MEDIA_URL',
    auth: codes.auth || 'GENERATED_MEDIA_DOWNLOAD_AUTH',
    failed: codes.failed || 'GENERATED_MEDIA_DOWNLOAD_FAILED',
    badMime: codes.badMime || 'UNSUPPORTED_MEDIA_FORMAT',
    tooLarge: codes.tooLarge || 'GENERATED_MEDIA_TOO_LARGE',
    invalidBytes: codes.invalidBytes || 'GENERATED_MEDIA_INVALID_BYTES',
    timeout: codes.timeout || 'GENERATED_MEDIA_DOWNLOAD_TIMEOUT',
  };

  if (typeof accessToken !== 'string' || !accessToken || /\s/.test(accessToken)) {
    rejectDownload('NATIVE_CREDENTIAL_REQUIRED', `Missing OAuth access token for generated ${mediaLabel} download.`, 503);
  }
  const targetUrl = validateContributionDownloadUrl(rawUrl, { errorCode: c.unsafeUrl, mediaLabel });
  if (signal?.aborted) {
    rejectDownload('REQUEST_CANCELLED', `${mediaLabel[0].toUpperCase()}${mediaLabel.slice(1)} download was cancelled.`, 499);
  }
  const boundedTimeoutMs = Math.max(1, Number.isFinite(timeoutMs) ? Math.floor(timeoutMs) : 60_000);

  const controller = new AbortController();
  const onAbort = () => controller.abort(signal.reason || new Error('Aborted'));
  signal?.addEventListener('abort', onAbort, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`Generated ${mediaLabel} download timed out`));
  }, boundedTimeoutMs);
  timer.unref?.();

  let response = null;
  let reader = null;
  let completed = false;
  try {
    response = await fetchWithProxy(
      targetUrl,
      {
        method: 'GET',
        redirect: 'error',
        headers: {
          authorization: `Bearer ${accessToken}`,
          accept: expectedMimeType,
        },
        signal: controller.signal,
      },
      { fetchImpl },
    );

    if (response.status === 401 || response.status === 403) {
      rejectDownload(
        c.auth,
        `Google rejected OAuth authorization while downloading the generated ${itemLabel}.`,
        502,
        { downloadAuthStatus: response.status },
      );
    }
    // Strictly require HTTP 200: never treat 206 Partial Content or other 2xx codes as a complete media asset.
    if (response.status !== 200) {
      rejectDownload(
        c.failed,
        `Failed to download generated ${itemLabel} (upstream HTTP ${response.status}).`,
        502,
      );
    }
    if (response.headers?.get?.('content-range')) {
      rejectDownload(
        c.failed,
        `Upstream returned an unexpected Content-Range header for generated ${itemLabel}.`,
        502,
      );
    }

    const rawCt = String(response.headers?.get?.('content-type') || '').split(';')[0].trim().toLowerCase();
    if (rawCt && rawCt !== expectedMimeType && rawCt !== 'application/octet-stream') {
      rejectDownload(
        c.badMime,
        `Upstream returned unexpected MIME type (${rawCt}) for generated ${itemLabel}.`,
        502,
      );
    }

    const declaredLen = response.headers?.get?.('content-length');
    if (declaredLen !== null && declaredLen !== undefined) {
      const trimmedLen = String(declaredLen).trim();
      if (!/^\d+$/.test(trimmedLen)) {
        rejectDownload(c.failed, `Upstream returned an invalid Content-Length header for generated ${itemLabel}.`, 502);
      }
      if (Number(trimmedLen) > maxBytes) {
        rejectDownload(c.tooLarge, `Generated ${itemLabel} exceeds the ${maxBytes}-byte safety limit.`, 502);
      }
    }

    if (!response.body || typeof response.body.getReader !== 'function') {
      rejectDownload(c.failed, `Upstream generated ${mediaLabel} response did not expose a readable stream.`, 502);
    }
    const chunks = [];
    let total = 0;
    reader = response.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
      total += chunk.length;
      if (total > maxBytes) {
        rejectDownload(c.tooLarge, `Generated ${itemLabel} exceeds the ${maxBytes}-byte safety limit.`, 502);
      }
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks, total);
    if (!bytes.length) {
      rejectDownload(c.failed, `Upstream returned an empty generated ${itemLabel}.`, 502);
    }
    try {
      validateMediaContainer(bytes, expectedMimeType);
    } catch {
      rejectDownload(
        c.invalidBytes,
        `Downloaded generated ${itemLabel} bytes failed ${expectedMimeType} container validation.`,
        502,
      );
    }
    completed = true;
    return {
      data: bytes,
      mimeType: expectedMimeType,
      targetUrl,
    };
  } catch (err) {
    if (err?.generationCommitted === true) throw err;
    if (timedOut) {
      rejectDownload(c.timeout, `Timed out while downloading generated ${itemLabel}.`, 504);
    }
    if (signal?.aborted) {
      rejectDownload('REQUEST_CANCELLED', `${mediaLabel[0].toUpperCase()}${mediaLabel.slice(1)} download was cancelled.`, 499);
    }
    rejectDownload(c.failed, `Failed to download generated ${itemLabel} from Google.`, 502);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    if (!completed) {
      try {
        if (reader) {
          void reader.cancel().catch(() => {});
        } else if (response?.body && !response.body.locked) {
          void response.body.cancel().catch(() => {});
        }
      } catch {}
      if (!controller.signal.aborted) {
        try { controller.abort(); } catch {}
      }
    }
    try { reader?.releaseLock?.(); } catch {}
  }
}
