import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { NativeDirectProvider } from '../../src/native-provider.mjs';
import { openDirectTurn as defaultOpenDirectTurn } from '../../src/gateway/native-transport.mjs';
import { runNativeToolTurn } from '../../src/gateway/native-search-diagnostic.mjs';
import {
  runNativeImageGeneration,
  downloadGeneratedImage as defaultDownloadGeneratedImage,
  MAX_IMAGE_GEN_REFERENCE_IMAGES,
} from '../../src/gateway/native-image-generation.mjs';
import {
  runNativeMusicGeneration,
  downloadGeneratedMusic as defaultDownloadGeneratedMusic,
} from '../../src/gateway/native-music-generation.mjs';
import {
  runNativeVideoGeneration,
  pollNativeVideoTurn as defaultPollVideoTurn,
  downloadGeneratedVideo as defaultDownloadGeneratedVideo,
  DEFAULT_VIDEO_GEN_TIMEOUT_MS,
  MAX_VIDEO_GEN_REFERENCE_IMAGES,
} from '../../src/gateway/native-video-generation.mjs';
import { NATIVE_ATTACHMENT_EXTENSIONS } from '../../native-wire/robin-current.mjs';
import { automaticRecoveryKind } from '../../src/gateway/automatic-recovery.mjs';
import { MODEL_SPECS } from '../../src/openai-contract.mjs';
import {
  createValidatedImageCache,
  decodeDocumentDataUrl,
  decodeImageBytes,
  decodeImageDataUrl,
  decodeMediaBytes,
  MAX_IMAGE_BYTES,
  MAX_TOTAL_IMAGE_BYTES,
} from '../../src/image-input.mjs';
import { createImageBlobCache } from '../../src/gateway/image-upload.mjs';
import { fetchGoogleUsageInfo as defaultFetchGoogleUsageInfo } from '../../src/gateway/quota-transport.mjs';
import { fetchGoogleSubscription as defaultFetchGoogleSubscription } from '../../src/gateway/subscription-transport.mjs';
import { decodeUsageInfo as defaultDecodeUsageInfo } from '../../src/gateway/quota.mjs';
import {
  decodeSubscription as defaultDecodeSubscription,
  isNeonExcludedTier,
  isModelExcludedForTier,
} from '../../src/gateway/subscription.mjs';
import { extractSafeUpstreamMessage } from '../../src/gateway/native-evidence.mjs';
import {
  buildMcpToolDefinitions,
  normalizeAskGeminiArgs,
  normalizeGeminiSearchArgs,
  normalizeGeminiYoutubeArgs,
  normalizeGeminiGenerateImageArgs,
  normalizeGeminiGenerateMusicArgs,
  normalizeGeminiGenerateVideoArgs,
  formatMcpCitationsMarkdown,
  MAX_MCP_TOOL_IMAGES,
} from '../../src/gateway/mcp-core.mjs';
import { formatQuotaDisplay, SUBSCRIPTION_LABELS } from '../pi/provider.js';
import {
  ACCOUNT_APP_URI,
  ACCOUNT_APP_MIME_TYPE,
  ACCOUNT_APP_RESOURCE,
  renderAccountAppHtml,
} from './account-app.js';
import {
  ALLOWED_WORKER_DEFAULT_MODELS,
  DEFAULT_WORKER_MODEL_AUTO,
  FEATURE_BY_TOOL,
  FEATURE_DEFINITIONS,
  createMcpFeatureSettingsStore,
} from './settings.js';

const DEFAULT_TIMEOUT_MS = 180_000;
const STREAM_PREFIX_BYTES = 2048;
const ALLOWED_DIRECT_MODELS = Object.freeze(Object.keys(MODEL_SPECS));

const ACCOUNT_UI_META = Object.freeze({
  ui: { resourceUri: ACCOUNT_APP_URI },
});
const ACCOUNT_ENTRYPOINT_META = Object.freeze({
  ui: { resourceUri: ACCOUNT_APP_URI },
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'aux_pane', title: 'Gemini App' },
      { type: 'global', title: 'Gemini App' },
    ],
  },
});

function buildStandaloneToolDefinitions({ includeYoutube = false } = {}) {
  const base = buildMcpToolDefinitions({
    allowLocalImagePaths: true,
    allowOutputPath: true,
    includeYoutube,
    models: ALLOWED_DIRECT_MODELS,
  }).map((tool) =>
    tool.name === 'gemini_quota'
      ? Object.freeze({ ...tool, _meta: ACCOUNT_UI_META })
      : tool,
  );
  return Object.freeze([
    ...base,
    Object.freeze({
      name: 'gemini_account',
      description: 'Open the Gemini App account/quota panel, check status/quota, or start/cancel OAuth sign-in.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: {
            type: 'string',
            enum: ['status', 'refresh_quota', 'login', 'cancel_login'],
            description: '"status" (default), "login", "refresh_quota", or "cancel_login".',
          },
          flow_id: {
            type: 'string',
            description: 'Pending sign-in flow ID from action="login".',
          },
          refresh_quota: {
            type: 'boolean',
            description: 'Fetch live quota windows with status.',
          },
        },
      },
      _meta: ACCOUNT_ENTRYPOINT_META,
    }),
    Object.freeze({
      name: 'gemini_account_ui_action',
      description: 'App-UI-only account/settings actions.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: {
            type: 'string',
            enum: ['poll', 'refresh_quota', 'login', 'complete_callback', 'cancel_login', 'logout', 'accept_terms', 'set_feature', 'set_default_model', 'reset_features'],
          },
          accept_terms: { type: 'boolean' },
          confirmed: { type: 'boolean' },
          expected_account_epoch: { type: 'integer', minimum: 0 },
          expected_server_instance_id: { type: 'string' },
          flow_id: { type: 'string' },
          callback_url: { type: 'string' },
          feature: {
            type: 'string',
            enum: FEATURE_DEFINITIONS.map((f) => f.id),
          },
          enabled: { type: 'boolean' },
          model: {
            type: 'string',
            enum: ALLOWED_WORKER_DEFAULT_MODELS,
          },
        },
      },
      _meta: {
        ui: { visibility: ['app'] },
      },
    }),
  ]);
}

function eligibleModelsForTier(tier, subscriptionRpc) {
  const confirmed = subscriptionRpc === 'GetUserStatus' ? tier : 'unknown';
  if (confirmed === 'free') return ['gemini-auto'];
  if (confirmed === 'unknown') return [];
  return ALLOWED_DIRECT_MODELS.filter((model) => !isModelExcludedForTier(model, confirmed));
}

function autoResolvedModelForTier(tier, subscriptionRpc) {
  const confirmed = subscriptionRpc === 'GetUserStatus' ? tier : 'unknown';
  if (confirmed === 'unknown') return null;
  if (confirmed === 'free') return 'gemini-auto';
  return isModelExcludedForTier('gemini-neon', confirmed) ? 'gemini-hydrogen' : 'gemini-neon';
}

function toStructuredQuotaRows(usageInfo) {
  if (!Array.isArray(usageInfo?.usageRows)) return [];
  return usageInfo.usageRows.slice(0, 32).map((row) => {
    const hasPct = typeof row?.providerPercent === 'number' && Number.isFinite(row.providerPercent);
    const usedPercent = hasPct ? Math.max(0, Math.min(100, Math.round(row.providerPercent))) : null;
    const remainingPercent = usedPercent === null ? null : Math.max(0, Math.min(100, 100 - usedPercent));
    return {
      label: typeof row?.label === 'string' && row.label ? row.label : 'Usage window',
      remainingPercent,
      usedPercent,
      resetText: typeof row?.providerTimestamp === 'string' && row.providerTimestamp ? row.providerTimestamp : null,
      valueText: remainingPercent === null ? 'N/A' : null,
    };
  });
}

function splitCompleteCodePoints(str) {
  if (!str) return { ready: '', trailing: '' };
  const last = str.charCodeAt(str.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    const head = str.slice(0, -1);
    return {
      ready: head.isWellFormed() ? head : head.toWellFormed(),
      trailing: str.slice(-1),
    };
  }
  return {
    ready: str.isWellFormed() ? str : str.toWellFormed(),
    trailing: '',
  };
}

export const MCP_TOOL_DEFINITIONS = buildStandaloneToolDefinitions({
  includeYoutube: false,
});

export function parseMcpNativeYoutubeEnv(raw) {
  if (raw === undefined || raw === '' || raw === '0') return false;
  if (raw === '1') return true;
  throw Object.assign(
    new Error('Invalid GEMINI_MCP_NATIVE_YOUTUBE value; expected "0" or "1".'),
    { code: 'INVALID_NATIVE_YOUTUBE' },
  );
}

function detectImageMime(bytes, filePath) {
  if (bytes.length >= 8 && bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) {
    return 'image/jpeg';
  }
  if (
    bytes.length >= 12 &&
    bytes.toString('latin1', 0, 4) === 'RIFF' &&
    bytes.toString('latin1', 8, 12) === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (
    bytes.length >= 6 &&
    (bytes.toString('latin1', 0, 6) === 'GIF87a' || bytes.toString('latin1', 0, 6) === 'GIF89a')
  ) {
    return 'image/gif';
  }
  const ext = path.extname(filePath || '').toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  throw Object.assign(new Error('Unsupported image format; only PNG, JPEG, WebP, and GIF are supported.'), {
    code: 'UNSUPPORTED_IMAGE_FORMAT',
  });
}

function readLocalImageBounded(filePath, byteBudget = null) {
  const resolved = path.resolve(filePath);
  // Use O_NONBLOCK alongside O_NOFOLLOW so a FIFO path cannot stall the event loop before fstatSync rejects it.
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  let fd;
  try {
    fd = fs.openSync(resolved, flags);
  } catch (err) {
    throw Object.assign(new Error(`Image file not found or symlink refused: ${filePath}`), {
      code: 'INVALID_IMAGE_PATH',
      cause: err,
    });
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw Object.assign(new Error(`Image path is not a regular file: ${filePath}`), {
        code: 'INVALID_IMAGE_PATH',
      });
    }
    if (stat.size <= 0 || stat.size > MAX_IMAGE_BYTES) {
      throw Object.assign(new Error(`Image file size must be between 1 byte and ${MAX_IMAGE_BYTES} bytes`), {
        code: 'IMAGE_TOO_LARGE',
      });
    }
    if (byteBudget && byteBudget.usedBytes + stat.size > byteBudget.maxTotalBytes) {
      throw Object.assign(
        new Error(`Total attachments size exceeds maximum budget (${byteBudget.maxTotalBytes} bytes)`),
        { code: 'IMAGES_TOO_LARGE', status: 413 },
      );
    }
    // Bounded read directly from the validated fd to prevent TOCTOU swaps/growth.
    const chunks = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(64 * 1024);
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > MAX_IMAGE_BYTES) {
        throw Object.assign(new Error(`Image file exceeds maximum size (${MAX_IMAGE_BYTES} bytes)`), {
          code: 'IMAGE_TOO_LARGE',
        });
      }
      if (byteBudget && byteBudget.usedBytes + total > byteBudget.maxTotalBytes) {
        throw Object.assign(
          new Error(`Total attachments size exceeds maximum budget (${byteBudget.maxTotalBytes} bytes)`),
          { code: 'IMAGES_TOO_LARGE', status: 413 },
        );
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    if (total === 0) {
      throw Object.assign(new Error('Image file is empty'), { code: 'INVALID_IMAGE_BYTES' });
    }
    return Buffer.concat(chunks, total);
  } finally {
    try {
      fs.closeSync(fd);
    } catch {}
  }
}

async function readLocalImageBoundedAsync(filePath, byteBudget = null) {
  const resolved = path.resolve(filePath);
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  let handle;
  try {
    handle = await fs.promises.open(resolved, flags);
  } catch (err) {
    throw Object.assign(new Error(`Image file not found or symlink refused: ${filePath}`), {
      code: 'INVALID_IMAGE_PATH',
      cause: err,
    });
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw Object.assign(new Error(`Image path is not a regular file: ${filePath}`), {
        code: 'INVALID_IMAGE_PATH',
      });
    }
    if (stat.size <= 0 || stat.size > MAX_IMAGE_BYTES) {
      throw Object.assign(new Error(`Image file size must be between 1 byte and ${MAX_IMAGE_BYTES} bytes`), {
        code: 'IMAGE_TOO_LARGE',
      });
    }
    if (byteBudget && byteBudget.usedBytes + stat.size > byteBudget.maxTotalBytes) {
      throw Object.assign(
        new Error(`Total attachments size exceeds maximum budget (${byteBudget.maxTotalBytes} bytes)`),
        { code: 'IMAGES_TOO_LARGE', status: 413 },
      );
    }
    // Bounded read directly from the validated FileHandle to prevent TOCTOU swaps/growth.
    const chunks = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(64 * 1024);
    while (true) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_IMAGE_BYTES) {
        throw Object.assign(new Error(`Image file exceeds maximum size (${MAX_IMAGE_BYTES} bytes)`), {
          code: 'IMAGE_TOO_LARGE',
        });
      }
      if (byteBudget && byteBudget.usedBytes + total > byteBudget.maxTotalBytes) {
        throw Object.assign(
          new Error(`Total attachments size exceeds maximum budget (${byteBudget.maxTotalBytes} bytes)`),
          { code: 'IMAGES_TOO_LARGE', status: 413 },
        );
      }
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    }
    if (total === 0) {
      throw Object.assign(new Error('Image file is empty'), { code: 'INVALID_IMAGE_BYTES' });
    }
    return Buffer.concat(chunks, total);
  } finally {
    try {
      await handle.close();
    } catch {}
  }
}

function validateImageEntryList(images, { maxImages = MAX_MCP_TOOL_IMAGES } = {}) {
  if (images === undefined) return null;
  if (!Array.isArray(images)) {
    throw Object.assign(new Error('`images` must be an array'), { code: 'INVALID_ARGUMENTS' });
  }
  if (images.length > maxImages) {
    throw Object.assign(new Error(`Too many images (max ${maxImages})`), { code: 'IMAGE_COUNT_EXCEEDED' });
  }
  return images;
}

function parseImageEntry(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw Object.assign(new Error('Each image entry must be an object with `path` or `url`'), {
      code: 'INVALID_ARGUMENTS',
    });
  }
  const hasPath = typeof item.path === 'string' && item.path.trim().length > 0;
  const hasUrl = typeof item.url === 'string' && item.url.trim().length > 0;
  if (hasPath === hasUrl) {
    throw Object.assign(new Error('Each image entry must specify exactly one of `path` or `url`'), {
      code: 'INVALID_ARGUMENTS',
    });
  }
  return hasUrl ? { kind: 'url', value: item.url.trim() } : { kind: 'path', value: item.path.trim() };
}

function createAttachmentByteBudget(maxTotalBytes = MAX_TOTAL_IMAGE_BYTES) {
  return { usedBytes: 0, maxTotalBytes };
}

function consumeAttachmentBytes(budget, bytes, label = 'attachments') {
  if (!budget) return;
  budget.usedBytes += bytes;
  if (budget.usedBytes > budget.maxTotalBytes) {
    throw Object.assign(
      new Error(`Total ${label} size exceeds maximum budget (${budget.maxTotalBytes} bytes)`),
      { code: 'IMAGES_TOO_LARGE', status: 413 },
    );
  }
}

function loadLocalOrInlineImageParts(images, { imageCache, byteBudget } = {}) {
  const list = validateImageEntryList(images);
  if (!list) return [];
  const budget = byteBudget ?? createAttachmentByteBudget();
  const parts = [];
  for (const item of list) {
    const entry = parseImageEntry(item);
    if (entry.kind === 'url') {
      const decoded = decodeImageDataUrl(entry.value);
      consumeAttachmentBytes(budget, decoded.data.length);
      const url = imageCache ? imageCache.decodeDataUrl(decoded.url).url : decoded.url;
      parts.push({ type: 'image_url', image_url: { url, detail: 'auto' } });
      continue;
    }
    const bytes = readLocalImageBounded(entry.value, budget);
    consumeAttachmentBytes(budget, bytes.length);
    const mimeType = detectImageMime(bytes, entry.value);
    const url = imageCache
      ? imageCache.encodeBytes(bytes, mimeType).url
      : (decodeImageBytes(bytes, mimeType), `data:${mimeType};base64,${bytes.toString('base64')}`);
    parts.push({
      type: 'image_url',
      image_url: { url, detail: 'auto' },
    });
  }
  return parts;
}

async function loadLocalOrInlineImagePartsAsync(images, { imageCache, byteBudget } = {}) {
  const list = validateImageEntryList(images);
  if (!list) return [];
  const budget = byteBudget ?? createAttachmentByteBudget();
  const parts = [];
  for (const item of list) {
    const entry = parseImageEntry(item);
    if (entry.kind === 'url') {
      const decoded = decodeImageDataUrl(entry.value);
      consumeAttachmentBytes(budget, decoded.data.length);
      const url = imageCache ? imageCache.decodeDataUrl(decoded.url).url : decoded.url;
      parts.push({ type: 'image_url', image_url: { url, detail: 'auto' } });
      continue;
    }
    const bytes = await readLocalImageBoundedAsync(entry.value, budget);
    consumeAttachmentBytes(budget, bytes.length);
    const mimeType = detectImageMime(bytes, entry.value);
    const url = imageCache
      ? imageCache.encodeBytes(bytes, mimeType).url
      : (decodeImageBytes(bytes, mimeType), `data:${mimeType};base64,${bytes.toString('base64')}`);
    parts.push({
      type: 'image_url',
      image_url: { url, detail: 'auto' },
    });
  }
  return parts;
}

function validateDocumentEntryList(documents, { maxDocuments = MAX_MCP_TOOL_IMAGES } = {}) {
  if (documents === undefined) return null;
  if (!Array.isArray(documents)) {
    throw Object.assign(new Error('`documents` must be an array'), { code: 'INVALID_ARGUMENTS' });
  }
  if (documents.length > maxDocuments) {
    throw Object.assign(new Error(`Too many documents (max ${maxDocuments})`), { code: 'IMAGE_COUNT_EXCEEDED' });
  }
  return documents;
}

function parseDocumentEntry(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw Object.assign(new Error('Each document entry must be an object with `path` or `url`'), {
      code: 'INVALID_ARGUMENTS',
    });
  }
  const hasPath = typeof item.path === 'string' && item.path.trim().length > 0;
  const hasUrl = typeof item.url === 'string' && item.url.trim().length > 0;
  if (hasPath === hasUrl) {
    throw Object.assign(new Error('Each document entry must specify exactly one of `path` or `url`'), {
      code: 'INVALID_ARGUMENTS',
    });
  }
  return hasUrl ? { kind: 'url', value: item.url.trim() } : { kind: 'path', value: item.path.trim() };
}

function loadLocalOrInlineDocumentParts(documents, { imageCache, byteBudget } = {}) {
  const list = validateDocumentEntryList(documents);
  if (!list) return [];
  const budget = byteBudget ?? createAttachmentByteBudget();
  const parts = [];
  for (const item of list) {
    const entry = parseDocumentEntry(item);
    if (entry.kind === 'url') {
      const decoded = decodeDocumentDataUrl(entry.value, imageCache);
      consumeAttachmentBytes(budget, decoded.data.length);
      parts.push({ type: 'file', file: { file_data: decoded.url } });
      continue;
    }
    const bytes = readLocalImageBounded(entry.value, budget);
    consumeAttachmentBytes(budget, bytes.length);
    const url = imageCache
      ? imageCache.encodeDocumentBytes(bytes, 'application/pdf').url
      : (decodeMediaBytes(bytes, 'application/pdf'), `data:application/pdf;base64,${bytes.toString('base64')}`);
    parts.push({ type: 'file', file: { file_data: url } });
  }
  return parts;
}

async function loadLocalOrInlineDocumentPartsAsync(documents, { imageCache, byteBudget } = {}) {
  const list = validateDocumentEntryList(documents);
  if (!list) return [];
  const budget = byteBudget ?? createAttachmentByteBudget();
  const parts = [];
  for (const item of list) {
    const entry = parseDocumentEntry(item);
    if (entry.kind === 'url') {
      const decoded = decodeDocumentDataUrl(entry.value, imageCache);
      consumeAttachmentBytes(budget, decoded.data.length);
      parts.push({ type: 'file', file: { file_data: decoded.url } });
      continue;
    }
    const bytes = await readLocalImageBoundedAsync(entry.value, budget);
    consumeAttachmentBytes(budget, bytes.length);
    const url = imageCache
      ? imageCache.encodeDocumentBytes(bytes, 'application/pdf').url
      : (decodeMediaBytes(bytes, 'application/pdf'), `data:application/pdf;base64,${bytes.toString('base64')}`);
    parts.push({ type: 'file', file: { file_data: url } });
  }
  return parts;
}

async function loadReferenceImagesAsync(rawImages, maxImages) {
  if (rawImages === undefined) return undefined;
  const list = validateImageEntryList(rawImages, { maxImages });
  const budget = createAttachmentByteBudget();
  const loaded = [];
  for (const item of list) {
    const entry = parseImageEntry(item);
    if (entry.kind === 'url') {
      loaded.push(entry.value);
    } else {
      const bytes = await readLocalImageBoundedAsync(entry.value, budget);
      consumeAttachmentBytes(budget, bytes.length);
      const mimeType = detectImageMime(bytes, entry.value);
      loaded.push({ data: bytes, mimeType });
    }
  }
  return loaded;
}

function formatFriendlyMcpError(err, loginCommand = 'npx mcp-gemini-app login') {
  const code = err?.code || '';
  if (code === 'MCP_AUTH_REQUIRED') {
    return `[MCP_AUTH_REQUIRED] ${err.message}`;
  }
  if (
    code === 'NATIVE_PERMISSION_OR_AUTH' ||
    code === 'NATIVE_AUTH_REJECTED' ||
    code === 'NATIVE_PERMISSION_REJECTED' ||
    code === 'OAUTH_REFRESH_FAILED' ||
    code === 'QUOTA_AUTH_REJECTED'
  ) {
    return `Google authentication failed (${code}). Run \`${loginCommand}\` to sign in again.`;
  }
  if (code === 'NATIVE_QUOTA_EXHAUSTED' || code === 'QUOTA_RATE_LIMITED') {
    return `Google Gemini quota exhausted or rate-limited (${code}). Try \`gemini-hydrogen\` or wait for quota reset.`;
  }
  const upstreamMessage = extractSafeUpstreamMessage(err, { singleLine: true });
  if (code === 'NATIVE_PRECONDITION_REQUIRED') {
    const detail = upstreamMessage ? ` (upstream: ${upstreamMessage})` : '';
    return `Google rejected the request (${code})${detail}. Check account/model eligibility, or if native Gemini Terms of Service have not been accepted yet, open "Troubleshooting & Gemini Terms" in the Gemini App panel or reconnect with \`${loginCommand} --accept-terms\`.`;
  }
  const msg = err?.publicMessage || err?.message || String(err || 'Unknown error');
  const base = code && !msg.includes(code) ? `[${code}] ${msg}` : msg;
  return upstreamMessage ? `${base} (upstream: ${upstreamMessage})` : base;
}

const MAX_INLINE_MCP_IMAGE_BYTES = 512 * 1024;

export function preflightGeneratedImageOutputPath(requestedPath, baseDir = process.cwd()) {
  if (!requestedPath) return null;
  if (typeof requestedPath !== 'string' || requestedPath.includes('\0')) {
    throw Object.assign(new Error('Invalid `output_path`: contains NUL byte'), { code: 'INVALID_OUTPUT_PATH' });
  }
  const targetPath = path.resolve(baseDir, requestedPath);
  const existing = fs.lstatSync(targetPath, { throwIfNoEntry: false });
  if (existing) {
    throw Object.assign(
      new Error(`Refusing to overwrite existing file at ${targetPath}; choose a new output_path.`),
      { code: 'OUTPUT_FILE_EXISTS' },
    );
  }
  return targetPath;
}

export async function saveGeneratedMediaFile(
  bytes,
  mimeType,
  requestedPath,
  defaultDir,
  {
    filenamePrefix = 'gemini-media',
    createDefaultDirMode = 0o700,
    baseDir = process.cwd(),
    mediaLabel = 'media',
    saveErrorCode = 'MEDIA_SAVE_FAILED',
  } = {},
) {
  const ext = NATIVE_ATTACHMENT_EXTENSIONS[mimeType] || 'bin';
  const noFollow = fs.constants.O_NOFOLLOW || 0;
  const nonBlock = fs.constants.O_NONBLOCK || 0;
  // Create-only semantics (O_EXCL) prevent truncating or overwriting existing files,
  // hard-linked files, symlinks, or blocking on special files like FIFOs.
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow | nonBlock;
  let targetPath;
  if (requestedPath) {
    if (requestedPath.includes('\0')) {
      throw Object.assign(new Error('Invalid `output_path`: contains NUL byte'), { code: 'INVALID_OUTPUT_PATH' });
    }
    targetPath = path.resolve(baseDir, requestedPath);
    await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
  } else {
    await fs.promises.mkdir(defaultDir, { recursive: true, mode: createDefaultDirMode });
    const stamp = Date.now();
    const rand = crypto.randomBytes(4).toString('hex');
    targetPath = path.join(defaultDir, `${filenamePrefix}-${stamp}-${rand}.${ext}`);
  }
  let handle;
  try {
    handle = await fs.promises.open(targetPath, flags, 0o600);
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw Object.assign(new Error(`Output path is not a regular file: ${targetPath}`), {
        code: 'INVALID_OUTPUT_PATH',
      });
    }
    await handle.writeFile(bytes);
    return targetPath;
  } catch (err) {
    if (err?.code === 'INVALID_OUTPUT_PATH') throw err;
    if (err?.code === 'EEXIST') {
      throw Object.assign(
        new Error(`Refusing to overwrite existing file at ${targetPath}; choose a new output_path.`),
        { code: 'OUTPUT_FILE_EXISTS', cause: err },
      );
    }
    throw Object.assign(new Error(`Failed to save generated ${mediaLabel} to ${targetPath}: ${err?.message || err}`), {
      code: saveErrorCode,
      cause: err,
    });
  } finally {
    try {
      await handle?.close();
    } catch {}
  }
}

export async function saveGeneratedImageFile(
  bytes,
  mimeType,
  requestedPath,
  defaultDir,
  { filenamePrefix = 'gemini-img', createDefaultDirMode = 0o700, baseDir = process.cwd() } = {},
) {
  return await saveGeneratedMediaFile(bytes, mimeType, requestedPath, defaultDir, {
    filenamePrefix,
    createDefaultDirMode,
    baseDir,
    mediaLabel: 'image',
    saveErrorCode: 'IMAGE_SAVE_FAILED',
  });
}

export function createMcpToolHandlers({
  authManager,
  clientLabel = 'mcp-gemini-app',
  loginCommand = 'npx mcp-gemini-app login',
  openTurn = defaultOpenDirectTurn,
  uploadImages,
  downloadGeneratedImage = defaultDownloadGeneratedImage,
  downloadGeneratedMusic = defaultDownloadGeneratedMusic,
  downloadGeneratedVideo = defaultDownloadGeneratedVideo,
  pollVideoTurn = defaultPollVideoTurn,
  videoPollIntervalMs,
  defaultOutputDir = path.join(os.tmpdir(), 'gemini-app-images'),
  defaultMusicOutputDir = path.join(os.tmpdir(), 'gemini-app-music'),
  defaultVideoOutputDir = path.join(os.tmpdir(), 'gemini-app-videos'),
  deleteConversation,
  fetchGoogleUsageInfo,
  fetchGoogleSubscription,
  decodeUsageInfo = defaultDecodeUsageInfo,
  decodeSubscription = defaultDecodeSubscription,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  enableYoutube = false,
  featureSettings,
} = {}) {
  const youtubeEnabled = enableYoutube === true;
  const usageFetch = fetchGoogleUsageInfo || defaultFetchGoogleUsageInfo;
  const subFetch = fetchGoogleSubscription || (fetchGoogleUsageInfo ? null : defaultFetchGoogleSubscription);
  const serverInstanceId = crypto.randomBytes(8).toString('hex');
  let accountStateSeq = 0;
  const imageBlobCache = createImageBlobCache();
  const toolsChangedListeners = new Set();
  const emitToolsChanged = () => {
    for (const listener of toolsChangedListeners) {
      try {
        listener();
      } catch {}
    }
  };
  const settingsStore = featureSettings ?? createMcpFeatureSettingsStore({
    persist: false,
    youtubeDefault: youtubeEnabled,
  });
  const allTools = buildStandaloneToolDefinitions({
    includeYoutube: true,
  });
  function getTools() {
    const state = settingsStore.readState();
    return allTools.filter((tool) => settingsStore.isToolEnabled(tool.name, state));
  }
  function enabledToolsSignature() {
    return getTools().map((tool) => tool.name).join(',');
  }
  function onToolsChanged(listener) {
    if (typeof listener !== 'function') return () => {};
    toolsChangedListeners.add(listener);
    return () => {
      toolsChangedListeners.delete(listener);
    };
  }
  const resources = Object.freeze([ACCOUNT_APP_RESOURCE]);

  function readResource(uri) {
    if (uri !== ACCOUNT_APP_URI) return null;
    return {
      contents: [
        {
          uri: ACCOUNT_APP_URI,
          mimeType: ACCOUNT_APP_MIME_TYPE,
          text: renderAccountAppHtml(),
          _meta: ACCOUNT_APP_RESOURCE._meta,
        },
      ],
    };
  }

  async function callDirectNative(payload, { signal, onTextDelta, timeoutMs: reqTimeoutMs, imageCache, modelExplicit = true } = {}) {
    const cred = await authManager.getValidCredential({ signal });
    const confirmedTier = cred.subscriptionRpc === 'GetUserStatus' ? cred.subscriptionTier : 'unknown';
    const configuredDefault =
      !modelExplicit && typeof settingsStore?.readState === 'function'
        ? settingsStore.readState().defaultModel
        : DEFAULT_WORKER_MODEL_AUTO;
    const baseModel =
      !modelExplicit && configuredDefault && configuredDefault !== DEFAULT_WORKER_MODEL_AUTO
        ? configuredDefault
        : payload.model;
    const effectiveModel = !payload.native_search && !payload.native_youtube
      ? confirmedTier === 'free'
        ? 'gemini-auto'
        : !modelExplicit && isModelExcludedForTier(baseModel, confirmedTier)
          ? 'gemini-hydrogen'
          : baseModel
      : payload.model;
    const effectivePayload = {
      ...payload,
      model: effectiveModel,
    };
    if (effectiveModel === 'gemini-auto') delete effectivePayload.thinking_level;
    const effectiveTimeout = reqTimeoutMs ?? timeoutMs;
    const deadlineAt = effectiveTimeout > 0 ? Date.now() + effectiveTimeout : null;
    const remainingTimeoutMs = () => {
      if (deadlineAt === null) return effectiveTimeout;
      const left = deadlineAt - Date.now();
      if (left <= 0) {
        throw Object.assign(new Error('Direct Gemini request timed out'), { code: 'REQUEST_TIMEOUT' });
      }
      return Math.max(1, left);
    };
    const hasTools = Array.isArray(effectivePayload.tools) && effectivePayload.tools.length > 0;
    const wantStream =
      typeof onTextDelta === 'function' &&
      !effectivePayload.native_search &&
      !effectivePayload.native_youtube &&
      !effectivePayload.response_format &&
      !hasTools;
    let publishedToCallback = false;

    const invoke = async (accessToken, { recoveryCode, recoveryReason } = {}) => {
      const attemptTimeout = remainingTimeoutMs();
      let textBuffer = '';
      let pendingSurrogate = '';
      let committed = false;
      let publishedBytes = 0;

      const emitReady = (delta) => {
        if (!delta) return;
        const { ready, trailing } = splitCompleteCodePoints(pendingSurrogate + delta);
        pendingSurrogate = trailing;
        if (ready) {
          onTextDelta(ready);
          publishedBytes += Buffer.byteLength(ready, 'utf8');
          publishedToCallback = true;
        }
      };

      const onDelta = wantStream
        ? (event) => {
            if (!event || typeof event !== 'object') return;
            if (event.reset) {
              if (!committed) {
                textBuffer = '';
                pendingSurrogate = '';
                return;
              }
              throw Object.assign(
                new Error('Upstream stream reset after output already started'),
                { code: 'NON_MONOTONIC_NATIVE_RESPONSE' },
              );
            }
            if (typeof event.content === 'string' && event.content.length > 0) {
              if (committed) {
                emitReady(event.content);
              } else {
                textBuffer += event.content;
                const { ready } = splitCompleteCodePoints(textBuffer);
                if (Buffer.byteLength(ready, 'utf8') >= STREAM_PREFIX_BYTES) {
                  committed = true;
                  const toFlush = textBuffer;
                  textBuffer = '';
                  emitReady(toFlush);
                }
              }
            }
          }
        : () => {};

      const provider = new NativeDirectProvider(
        { getValidAccessToken: async () => accessToken },
        {
          openTurn,
          ...(uploadImages ? { uploadImages } : {}),
          ...(deleteConversation ? { deleteConversation } : {}),
          nativeToolRunner: runNativeToolTurn,
          blobCache: imageBlobCache,
          modelAlias: effectiveModel,
          allowAutoModel: effectiveModel === 'gemini-auto',
          timeoutMs: attemptTimeout,
        },
      );
      const turnResult = await provider.runTurn(clientLabel, effectivePayload, onDelta, {
        incrementalOutput: wantStream,
        ...(wantStream
          ? {
              getOutputCommitState: () => ({
                publishedBytes: committed ? publishedBytes : 0,
                toolCallCount: 0,
              }),
            }
          : {}),
        ...(recoveryCode ? { recoveryCode, recoveryReason } : {}),
        ...(imageCache?.size ? { imageCache } : {}),
        signal,
        timeoutMs: attemptTimeout,
      });
      const content = typeof turnResult?.content === 'string' ? turnResult.content : '';
      const toolCalls = Array.isArray(turnResult?.calls) ? turnResult.calls : [];
      const incomplete = Boolean(turnResult?.incomplete);
      if (wantStream && !incomplete) {
        if (textBuffer.length > 0) {
          committed = true;
          const toFlush = textBuffer;
          textBuffer = '';
          emitReady(toFlush);
        } else if (!committed && !publishedToCallback && content.length > 0) {
          committed = true;
          emitReady(content);
        }
        if (pendingSurrogate) {
          onTextDelta('\uFFFD');
          publishedBytes += Buffer.byteLength('\uFFFD', 'utf8');
          publishedToCallback = true;
          pendingSurrogate = '';
        }
      }
      return {
        content,
        toolCalls,
        model: turnResult?.model || effectiveModel,
        annotations: Array.isArray(turnResult?.annotations) ? turnResult.annotations : [],
        ...(turnResult?.nativeYoutube ? { nativeYoutube: turnResult.nativeYoutube } : {}),
        usage: turnResult?.usage ?? null,
        incomplete,
        incompleteReason: turnResult?.outputError?.code || turnResult?.incompleteDetails?.reason || null,
        streamed: publishedToCallback,
      };
    };

    const canRecoverProtocol = hasTools || Boolean(effectivePayload.response_format);
    const invokeWithRecovery = async (accessToken) => {
      try {
        return await invoke(accessToken);
      } catch (err) {
        const kind = canRecoverProtocol && !publishedToCallback && !signal?.aborted
          ? automaticRecoveryKind(err, effectiveModel, { allowAutoModel: effectiveModel === 'gemini-auto' })
          : null;
        if (kind === 'structured_output' || kind === 'tool_protocol') {
          return await invoke(accessToken, {
            recoveryCode: err.code,
            recoveryReason: err.toolProtocolReason ?? err.nativeEvidence?.toolProtocolReason ?? null,
          });
        }
        throw err;
      }
    };

    try {
      return await invokeWithRecovery(cred.access);
    } catch (err) {
      if (
        !publishedToCallback &&
        (err?.code === 'NATIVE_PERMISSION_OR_AUTH' ||
          err?.code === 'NATIVE_AUTH_REJECTED' ||
          err?.code === 'NATIVE_PERMISSION_REJECTED') &&
        !signal?.aborted
      ) {
        // Pin retry strictly to the original request's account epoch so switching accounts
        // between attempt 1 and retry can never send Account A's prompt/images to Account B.
        const refreshed = await authManager.getValidCredential({
          signal,
          forceRefresh: true,
          ...(cred.accountEpoch !== undefined ? { expectedAccountEpoch: cred.accountEpoch } : {}),
        });
        return await invokeWithRecovery(refreshed.access);
      }
      throw err;
    }
  }

  async function runAskGemini(args, { signal, onTextDelta, timeoutMs: reqTimeoutMs, responseFormat } = {}) {
    // Validate non-attachment args synchronously first so argument/model errors precede filesystem reads.
    let payload = normalizeAskGeminiArgs(args, {
      allowedModels: ALLOWED_DIRECT_MODELS,
      loadImages: () => [],
      loadDocuments: () => [],
    });
    let imageCache;
    if (args?.images !== undefined || args?.documents !== undefined) {
      const imgList = validateImageEntryList(args?.images);
      const docList = validateDocumentEntryList(args?.documents);
      if ((imgList?.length ?? 0) + (docList?.length ?? 0) > MAX_MCP_TOOL_IMAGES) {
        throw Object.assign(
          new Error(`Too many attachments (max ${MAX_MCP_TOOL_IMAGES} combined images and PDF documents)`),
          { code: 'IMAGE_COUNT_EXCEEDED' },
        );
      }
      imageCache = createValidatedImageCache();
      const byteBudget = createAttachmentByteBudget();
      const preloadedImages = imgList
        ? await loadLocalOrInlineImagePartsAsync(imgList, { imageCache, byteBudget })
        : [];
      const preloadedDocuments = docList
        ? await loadLocalOrInlineDocumentPartsAsync(docList, { imageCache, byteBudget })
        : [];
      if (preloadedImages.length > 0 || preloadedDocuments.length > 0) {
        payload = normalizeAskGeminiArgs(args, {
          allowedModels: ALLOWED_DIRECT_MODELS,
          loadImages: () => preloadedImages,
          loadDocuments: () => preloadedDocuments,
        });
      }
    }
    if (responseFormat) payload.response_format = responseFormat;
    const modelExplicit = args?.model !== undefined;
    return callDirectNative(payload, { signal, onTextDelta, timeoutMs: reqTimeoutMs, imageCache, modelExplicit });
  }

  async function runChatTurn(payload, { signal, onTextDelta, timeoutMs: reqTimeoutMs, imageCache, modelExplicit = true } = {}) {
    return callDirectNative(payload, { signal, onTextDelta, timeoutMs: reqTimeoutMs, imageCache, modelExplicit });
  }

  async function runGeminiSearch(args, { signal, timeoutMs: reqTimeoutMs } = {}) {
    const payload = normalizeGeminiSearchArgs(args);
    return callDirectNative(payload, { signal, timeoutMs: reqTimeoutMs });
  }

  async function runGeminiYoutube(args, { signal, timeoutMs: reqTimeoutMs } = {}) {
    const payload = normalizeGeminiYoutubeArgs(args);
    return callDirectNative(payload, { signal, timeoutMs: reqTimeoutMs });
  }

  async function handleAskGemini(args, { signal } = {}) {
    const result = await runAskGemini(args, { signal });
    const text = result.content || '(empty response)';
    if (result.incomplete) {
      return {
        isError: true,
        content: [{ type: 'text', text: `[INCOMPLETE${result.incompleteReason ? `: ${result.incompleteReason}` : ''}] ${text}` }],
        _meta: { model: result.model, incomplete: true, ...(result.usage ? { usage: result.usage } : {}) },
      };
    }
    return {
      content: [{ type: 'text', text }],
      _meta: {
        model: result.model,
        ...(result.usage ? { usage: result.usage } : {}),
      },
    };
  }

  async function handleGeminiSearch(args, { signal } = {}) {
    const result = await runGeminiSearch(args, { signal });
    const sourcesMd = formatMcpCitationsMarkdown(result.annotations);
    const text = (result.content || '(empty response)') + sourcesMd;
    if (result.incomplete) {
      return {
        isError: true,
        content: [{ type: 'text', text: `[INCOMPLETE${result.incompleteReason ? `: ${result.incompleteReason}` : ''}] ${text}` }],
        _meta: { model: result.model, incomplete: true, citations: result.annotations.length },
      };
    }
    return {
      content: [{ type: 'text', text }],
      _meta: {
        model: result.model,
        citations: result.annotations.length,
        ...(result.usage ? { usage: result.usage } : {}),
      },
    };
  }

  async function handleGeminiYoutube(args, { signal } = {}) {
    const result = await runGeminiYoutube(args, { signal });
    const text = result.content || '(empty response)';
    if (result.incomplete) {
      return {
        isError: true,
        content: [{ type: 'text', text: `[INCOMPLETE${result.incompleteReason ? `: ${result.incompleteReason}` : ''}] ${text}` }],
        _meta: { model: result.model, incomplete: true },
      };
    }
    return {
      content: [{ type: 'text', text }],
      _meta: {
        model: result.model,
        ...(result.nativeYoutube ? { conversationCleanedUp: result.nativeYoutube.conversationCleanedUp } : {}),
        ...(result.usage ? { usage: result.usage } : {}),
      },
    };
  }

  async function fetchLiveQuotaSnapshot({ signal, timeoutMs: reqTimeoutMs } = {}) {
    const quotaTimeoutMs = reqTimeoutMs ?? 10_000;
    const cred = await authManager.getValidCredential({ signal });
    const fetchSubOnly = async (accessToken) => {
      if (!subFetch) return { subscriptionInfo: null, subAuthRejected: false };
      try {
        const res = await subFetch(accessToken, { signal, timeoutMs: quotaTimeoutMs });
        if (res?.payload) {
          try {
            return { subscriptionInfo: decodeSubscription(res.payload), subAuthRejected: false };
          } catch {}
        }
        return { subscriptionInfo: null, subAuthRejected: false };
      } catch (err) {
        if (signal?.aborted) throw err;
        return { subscriptionInfo: null, subAuthRejected: err?.code === 'SUBSCRIPTION_AUTH_REJECTED' };
      }
    };
    const fetchOnce = async (accessToken) => {
      const [usageResult, subOutcome] = await Promise.all([
        usageFetch(accessToken, { signal, timeoutMs: quotaTimeoutMs }).then(
          (value) => ({ ok: true, value }),
          (error) => ({ ok: false, error }),
        ),
        fetchSubOnly(accessToken),
      ]);
      if (!usageResult.ok) throw usageResult.error;
      const usageInfo = decodeUsageInfo(usageResult.value.payload);
      return { usageInfo, subscriptionInfo: subOutcome.subscriptionInfo, subAuthRejected: subOutcome.subAuthRejected };
    };
    let quota;
    let refreshedOnce = false;
    try {
      quota = await fetchOnce(cred.access);
    } catch (err) {
      if (err?.code === 'QUOTA_AUTH_REJECTED' && !signal?.aborted) {
        refreshedOnce = true;
        const refreshed = await authManager.getValidCredential({
          signal,
          forceRefresh: true,
          expectedAccountEpoch: cred.accountEpoch,
        });
        quota = await fetchOnce(refreshed.access);
      } else {
        throw err;
      }
    }
    if (quota.subAuthRejected && !refreshedOnce && !signal?.aborted) {
      const refreshed = await authManager.getValidCredential({
        signal,
        forceRefresh: true,
        expectedAccountEpoch: cred.accountEpoch,
      });
      const retrySub = await fetchSubOnly(refreshed.access);
      quota = { ...quota, subscriptionInfo: retrySub.subscriptionInfo };
    }
    const liveTier = quota.subscriptionInfo?.tier;
    if (typeof liveTier === 'string' && liveTier && liveTier !== 'unknown') {
      authManager.recordVerifiedSubscription?.(liveTier, { expectedAccountEpoch: cred.accountEpoch });
    }
    return { ...quota, accountEpoch: cred.accountEpoch };
  }

  function buildAccountStructuredState({
    quota = null,
    quotaError = null,
    quotaErrorEpoch = undefined,
    notice = null,
    noticeKind = 'info',
    errorMessage = null,
    includeLoginUrl = false,
  } = {}) {
    const st = typeof authManager.status === 'function' ? authManager.status({ includeLoginUrl }) : { signedIn: false };
    const quotaMatchesEpoch = Boolean(
      quota &&
      st.signedIn &&
      (st.accountEpoch === undefined || quota.accountEpoch === undefined || quota.accountEpoch === st.accountEpoch),
    );
    const matchedQuota = quotaMatchesEpoch ? quota : null;
    const quotaErrorMatchesEpoch = Boolean(
      quotaError &&
      st.signedIn &&
      (st.accountEpoch === undefined || quotaErrorEpoch === undefined || quotaErrorEpoch === st.accountEpoch),
    );
    const matchedQuotaError = quotaErrorMatchesEpoch ? quotaError : null;
    const quotaIncluded = Boolean(matchedQuota || matchedQuotaError);
    const tier = matchedQuota?.subscriptionInfo?.tier && matchedQuota.subscriptionInfo.tier !== 'unknown'
      ? matchedQuota.subscriptionInfo.tier
      : (st.subscriptionTier || 'unknown');
    const subRpc = matchedQuota?.subscriptionInfo?.tier && matchedQuota.subscriptionInfo.tier !== 'unknown'
      ? 'GetUserStatus'
      : (st.subscriptionRpc || null);
    const tierLabel = SUBSCRIPTION_LABELS[tier] || (tier === 'unknown' ? 'Unknown' : tier);
    const derivedError =
      errorMessage ||
      (!notice && !st.signedIn && !st.pendingLogin && st.lastLoginOutcome && (st.lastLoginOutcome.state === 'failed' || st.lastLoginOutcome.state === 'expired')
        ? st.lastLoginOutcome.errorMessage || 'Google OAuth sign-in did not complete.'
        : null);
    return {
      stateSeq: ++accountStateSeq,
      serverInstanceId,
      signedIn: Boolean(st.signedIn),
      readOnlyExternal: Boolean(st.readOnlyExternal),
      accountEpoch: typeof st.accountEpoch === 'number' ? st.accountEpoch : 0,
      accountEmail: st.signedIn && typeof st.accountEmail === 'string' && st.accountEmail ? st.accountEmail : null,
      termsAccepted: Boolean(st.signedIn && st.termsAccepted),
      termsVersion: st.signedIn && typeof st.termsVersion === 'number' ? st.termsVersion : null,
      termsAcceptedAt: st.signedIn && typeof st.termsAcceptedAt === 'string' ? st.termsAcceptedAt : null,
      subscriptionTier: tier,
      tierLabel,
      tierConfirmed: subRpc === 'GetUserStatus' && tier !== 'unknown',
      availableModels: [...ALLOWED_DIRECT_MODELS],
      eligibleModels: st.signedIn ? eligibleModelsForTier(tier, subRpc) : [],
      autoResolvedModel: st.signedIn ? autoResolvedModelForTier(tier, subRpc) : null,
      quotaIncluded,
      quotaRows: matchedQuota ? toStructuredQuotaRows(matchedQuota.usageInfo) : [],
      quotaError: matchedQuotaError || null,
      quotaUpdatedAt: matchedQuota ? new Date().toISOString() : null,
      pendingLogin: st.pendingLogin || null,
      lastLoginOutcome: st.lastLoginOutcome || null,
      features: settingsStore.snapshotForUi(),
      ...(notice ? { notice, noticeKind } : {}),
      ...(derivedError ? { errorMessage: derivedError } : {}),
    };
  }

  async function runGeminiGenerateImage(args, { signal, timeoutMs: reqTimeoutMs } = {}) {
    if (signal?.aborted) {
      throw Object.assign(new Error('Image generation was cancelled.'), { code: 'REQUEST_CANCELLED', status: 499 });
    }
    const effectiveTimeout = reqTimeoutMs ?? timeoutMs;
    const deadlineAt = Date.now() + effectiveTimeout;
    const loadedImages = await loadReferenceImagesAsync(args?.images, MAX_IMAGE_GEN_REFERENCE_IMAGES);
    const cred = await authManager.getValidCredential({ signal });
    const confirmedTier = cred.subscriptionRpc === 'GetUserStatus' ? cred.subscriptionTier : 'unknown';
    const defaultModel = confirmedTier === 'free' ? 'gemini-auto' : 'nano-banana';
    const requestedModel = typeof args?.model === 'string' && args.model.trim() ? args.model.trim() : defaultModel;
    const normalized = normalizeGeminiGenerateImageArgs(
      { ...args, ...(loadedImages !== undefined ? { images: loadedImages } : {}) },
      {
        allowOutputPath: true,
        allowAutoModel: true,
        defaultModel: requestedModel,
        loadReferenceImages: (items) => items,
      },
    );

    const refreshSameAccount = async () => {
      const refreshed = await authManager.getValidCredential({
        signal,
        forceRefresh: true,
        expectedAccountEpoch: cred.accountEpoch,
      });
      return refreshed.access;
    };

    const runOnce = (accessToken, allowDownloadRefresh) =>
      runNativeImageGeneration(accessToken, normalized, {
        signal,
        deadlineAt,
        timeoutMs: Math.max(1, deadlineAt - Date.now()),
        ...(allowDownloadRefresh ? { refreshAccessToken: refreshSameAccount } : {}),
        ...(uploadImages ? { uploadImages } : {}),
        openTurn,
        downloadImage: downloadGeneratedImage,
      });

    let result;
    try {
      result = await runOnce(cred.access, true);
    } catch (err) {
      // Only retry full generation on pre-generation auth failures; never replay a committed generation.
      if (!err?.generationCommitted && err?.code === 'NATIVE_PERMISSION_OR_AUTH' && !signal?.aborted && Date.now() < deadlineAt) {
        const freshAccess = await refreshSameAccount();
        result = await runOnce(freshAccess, false);
      } else {
        throw err;
      }
    }

    const first = result.images[0];
    return {
      data: first.data,
      mimeType: first.mimeType,
      width: first.width,
      height: first.height,
      model: result.model,
      attribution: result.attribution,
      outputPath: normalized.outputPath,
      ...(first.imageId ? { imageId: first.imageId } : {}),
      ...(first.generator ? { generator: first.generator } : {}),
    };
  }

  async function handleGeminiGenerateImage(args, { signal, timeoutMs: reqTimeoutMs } = {}) {
    if (typeof args?.output_path === 'string' && args.output_path.trim()) {
      preflightGeneratedImageOutputPath(args.output_path.trim());
    }
    const generated = await runGeminiGenerateImage(args, { signal, timeoutMs: reqTimeoutMs });
    if (signal?.aborted) {
      throw Object.assign(new Error('Image generation was cancelled before saving file.'), {
        code: 'REQUEST_CANCELLED',
        status: 499,
      });
    }

    const savedPath = await saveGeneratedImageFile(
      generated.data,
      generated.mimeType,
      generated.outputPath,
      defaultOutputDir,
    );
    const lines = [
      `Generated image saved to: ${savedPath}`,
      `Dimensions: ${generated.width}x${generated.height} (${generated.mimeType}, ${generated.data.length} bytes)`,
      ...(generated.attribution ? [`Model: ${generated.attribution}`] : []),
    ];
    const content = [{ type: 'text', text: lines.join('\n') }];
    if (generated.data.length <= MAX_INLINE_MCP_IMAGE_BYTES) {
      content.push({
        type: 'image',
        data: generated.data.toString('base64'),
        mimeType: generated.mimeType,
      });
    }
    return {
      content,
      _meta: {
        path: savedPath,
        mimeType: generated.mimeType,
        width: generated.width,
        height: generated.height,
        bytes: generated.data.length,
        model: generated.model,
        ...(generated.attribution ? { attribution: generated.attribution } : {}),
        ...(generated.conversationCleanedUp !== null && generated.conversationCleanedUp !== undefined
          ? { conversationCleanedUp: generated.conversationCleanedUp }
          : {}),
      },
    };
  }

  async function runGeminiGenerateMusic(args, { signal, timeoutMs: reqTimeoutMs, allowModel = false } = {}) {
    const effectiveTimeoutMs = reqTimeoutMs ?? timeoutMs;
    const deadlineAt = Date.now() + effectiveTimeoutMs;
    const cred = await authManager.getValidCredential({ signal });
    const confirmedTier = cred.subscriptionRpc === 'GetUserStatus' ? cred.subscriptionTier : 'unknown';
    const defaultModel = confirmedTier === 'free' ? 'gemini-auto' : 'lyria';
    const normalized = normalizeGeminiGenerateMusicArgs(
      args,
      {
        allowOutputPath: true,
        allowModel,
        allowAutoModel: true,
        defaultModel,
      },
    );

    const refreshSameAccount = async () => {
      const refreshed = await authManager.getValidCredential({
        signal,
        forceRefresh: true,
        expectedAccountEpoch: cred.accountEpoch,
      });
      return refreshed.access;
    };

    const runOnce = (accessToken, allowDownloadRefresh) =>
      runNativeMusicGeneration(accessToken, normalized, {
        signal,
        deadlineAt,
        timeoutMs: Math.max(1, deadlineAt - Date.now()),
        ...(allowDownloadRefresh ? { refreshAccessToken: refreshSameAccount } : {}),
        openTurn,
        downloadMusic: downloadGeneratedMusic,
        downloadCover: downloadGeneratedImage,
      });

    let result;
    try {
      result = await runOnce(cred.access, true);
    } catch (err) {
      // Only retry full generation on pre-generation auth failures; never replay a committed generation.
      if (!err?.generationCommitted && err?.code === 'NATIVE_PERMISSION_OR_AUTH' && !signal?.aborted && Date.now() < deadlineAt) {
        const freshAccess = await refreshSameAccount();
        result = await runOnce(freshAccess, false);
      } else {
        throw err;
      }
    }

    const first = result.tracks[0];
    return {
      data: first.data,
      format: first.format,
      mimeType: first.mimeType,
      filename: first.filename,
      ...(first.durationMs ? { durationMs: first.durationMs } : {}),
      ...(first.cover ? { cover: first.cover } : {}),
      model: result.model,
      attribution: result.attribution,
      outputPath: normalized.outputPath,
      coverOutputPath: normalized.coverOutputPath,
    };
  }

  async function handleGeminiGenerateMusic(args, { signal, timeoutMs: reqTimeoutMs } = {}) {
    const preflightOut = typeof args?.output_path === 'string' && args.output_path.trim()
      ? preflightGeneratedImageOutputPath(args.output_path.trim())
      : null;
    const preflightCover = typeof args?.cover_output_path === 'string' && args.cover_output_path.trim()
      ? preflightGeneratedImageOutputPath(args.cover_output_path.trim())
      : null;
    if (preflightOut && preflightCover && preflightOut === preflightCover) {
      throw Object.assign(new Error('`output_path` and `cover_output_path` must be distinct paths.'), {
        code: 'INVALID_OUTPUT_PATH',
      });
    }
    const generated = await runGeminiGenerateMusic(args, { signal, timeoutMs: reqTimeoutMs });
    if (signal?.aborted) {
      throw Object.assign(new Error('Music generation was cancelled before saving file.'), {
        code: 'REQUEST_CANCELLED',
        status: 499,
      });
    }

    const savedPath = await saveGeneratedMediaFile(
      generated.data,
      generated.mimeType,
      generated.outputPath,
      defaultMusicOutputDir,
      { filenamePrefix: 'gemini-music', mediaLabel: 'music', saveErrorCode: 'MUSIC_SAVE_FAILED' },
    );
    let savedCoverPath = null;
    let coverWarning = null;
    if (generated.cover && (generated.coverOutputPath || args?.include_cover === true)) {
      try {
        savedCoverPath = await saveGeneratedMediaFile(
          generated.cover.data,
          generated.cover.mimeType,
          generated.coverOutputPath,
          defaultMusicOutputDir,
          { filenamePrefix: 'gemini-music-cover', mediaLabel: 'cover art', saveErrorCode: 'IMAGE_SAVE_FAILED' },
        );
      } catch (coverSaveErr) {
        // Supplemental cover save failure must never discard or obscure the saved primary track.
        coverWarning = `Failed to save optional cover art: ${coverSaveErr?.message || coverSaveErr}`;
      }
    }
    const durSec = generated.durationMs ? `${(generated.durationMs / 1000).toFixed(1)}s` : null;
    const lines = [
      `Generated music track saved to: ${savedPath}`,
      `Track: ${generated.filename} (${generated.mimeType}, ${generated.data.length} bytes${durSec ? `, ${durSec}` : ''})`,
      ...(savedCoverPath ? [`Cover art saved to: ${savedCoverPath} (${generated.cover.width}x${generated.cover.height})`] : []),
      ...(coverWarning ? [`Warning: ${coverWarning}`] : []),
      ...(generated.attribution ? [`Model: ${generated.attribution}`] : []),
    ];
    const content = [{ type: 'text', text: lines.join('\n') }];
    if (generated.cover && generated.cover.data.length <= MAX_INLINE_MCP_IMAGE_BYTES) {
      content.push({
        type: 'image',
        data: generated.cover.data.toString('base64'),
        mimeType: generated.cover.mimeType,
      });
    }
    return {
      content,
      _meta: {
        path: savedPath,
        ...(savedCoverPath ? { coverPath: savedCoverPath } : {}),
        ...(coverWarning ? { coverWarning } : {}),
        format: generated.format,
        mimeType: generated.mimeType,
        filename: generated.filename,
        bytes: generated.data.length,
        ...(generated.durationMs ? { durationMs: generated.durationMs } : {}),
        model: generated.model,
        ...(generated.attribution ? { attribution: generated.attribution } : {}),
        ...(generated.conversationCleanedUp !== null && generated.conversationCleanedUp !== undefined
          ? { conversationCleanedUp: generated.conversationCleanedUp }
          : {}),
      },
    };
  }

  async function runGeminiGenerateVideo(args, { signal, timeoutMs: reqTimeoutMs, allowModel = false } = {}) {
    if (signal?.aborted) {
      throw Object.assign(new Error('Video generation was cancelled.'), { code: 'REQUEST_CANCELLED', status: 499 });
    }
    const effectiveTimeoutMs = reqTimeoutMs ?? Math.max(timeoutMs, DEFAULT_VIDEO_GEN_TIMEOUT_MS);
    const deadlineAt = Date.now() + effectiveTimeoutMs;
    const loadedImages = await loadReferenceImagesAsync(args?.images, MAX_VIDEO_GEN_REFERENCE_IMAGES);
    const cred = await authManager.getValidCredential({ signal });
    const normalized = normalizeGeminiGenerateVideoArgs(
      { ...args, ...(loadedImages !== undefined ? { images: loadedImages } : {}) },
      {
        allowOutputPath: true,
        allowModel,
        defaultModel: 'veo',
        loadReferenceImages: (items) => items,
      },
    );

    const refreshSameAccount = async () => {
      const refreshed = await authManager.getValidCredential({
        signal,
        forceRefresh: true,
        expectedAccountEpoch: cred.accountEpoch,
      });
      return refreshed.access;
    };

    const runOnce = (accessToken, allowDownloadRefresh) =>
      runNativeVideoGeneration(accessToken, normalized, {
        signal,
        deadlineAt,
        timeoutMs: Math.max(1, deadlineAt - Date.now()),
        ...(videoPollIntervalMs !== undefined ? { pollIntervalMs: videoPollIntervalMs } : {}),
        ...(allowDownloadRefresh ? { refreshAccessToken: refreshSameAccount } : {}),
        ...(uploadImages ? { uploadImages } : {}),
        openTurn,
        pollTurn: pollVideoTurn,
        downloadVideo: downloadGeneratedVideo,
        downloadThumbnail: downloadGeneratedImage,
        ...(deleteConversation ? { deleteConversation } : {}),
      });

    let result;
    try {
      result = await runOnce(cred.access, true);
    } catch (err) {
      // Only retry full generation on pre-commit auth failures; never replay a committed Veo job.
      if (!err?.generationCommitted && err?.code === 'NATIVE_PERMISSION_OR_AUTH' && !signal?.aborted && Date.now() < deadlineAt) {
        const freshAccess = await refreshSameAccount();
        result = await runOnce(freshAccess, false);
      } else {
        throw err;
      }
    }

    const first = result.videos[0];
    return {
      data: first.data,
      format: first.format,
      aspectRatio: first.aspectRatio || normalized.aspectRatio,
      mimeType: first.mimeType,
      filename: first.filename,
      ...(first.width ? { width: first.width } : {}),
      ...(first.height ? { height: first.height } : {}),
      ...(first.durationMs ? { durationMs: first.durationMs } : {}),
      ...(first.thumbnail ? { thumbnail: first.thumbnail } : {}),
      model: result.model,
      attribution: result.attribution,
      conversationCleanedUp: result.conversationCleanedUp ?? null,
      outputPath: normalized.outputPath,
      thumbnailOutputPath: normalized.thumbnailOutputPath,
    };
  }

  async function handleGeminiGenerateVideo(args, { signal, timeoutMs: reqTimeoutMs } = {}) {
    const preflightOut = typeof args?.output_path === 'string' && args.output_path.trim()
      ? preflightGeneratedImageOutputPath(args.output_path.trim())
      : null;
    const preflightThumb = typeof args?.thumbnail_output_path === 'string' && args.thumbnail_output_path.trim()
      ? preflightGeneratedImageOutputPath(args.thumbnail_output_path.trim())
      : null;
    if (preflightOut && preflightThumb && preflightOut === preflightThumb) {
      throw Object.assign(new Error('`output_path` and `thumbnail_output_path` must be distinct paths.'), {
        code: 'INVALID_OUTPUT_PATH',
      });
    }
    const generated = await runGeminiGenerateVideo(args, { signal, timeoutMs: reqTimeoutMs });
    if (signal?.aborted) {
      throw Object.assign(new Error('Video generation was cancelled before saving file.'), {
        code: 'REQUEST_CANCELLED',
        status: 499,
        generationCommitted: true,
      });
    }

    let savedPath;
    try {
      savedPath = await saveGeneratedMediaFile(
        generated.data,
        generated.mimeType,
        generated.outputPath,
        defaultVideoOutputDir,
        { filenamePrefix: 'gemini-video', mediaLabel: 'video', saveErrorCode: 'VIDEO_SAVE_FAILED' },
      );
    } catch (saveErr) {
      if (saveErr && typeof saveErr === 'object') saveErr.generationCommitted = true;
      throw saveErr;
    }
    let savedThumbnailPath = null;
    let thumbnailWarning = null;
    if (generated.thumbnail && (generated.thumbnailOutputPath || args?.include_thumbnail === true)) {
      try {
        savedThumbnailPath = await saveGeneratedMediaFile(
          generated.thumbnail.data,
          generated.thumbnail.mimeType,
          generated.thumbnailOutputPath,
          defaultVideoOutputDir,
          { filenamePrefix: 'gemini-video-thumb', mediaLabel: 'thumbnail', saveErrorCode: 'IMAGE_SAVE_FAILED' },
        );
      } catch (thumbSaveErr) {
        thumbnailWarning = `Failed to save optional thumbnail: ${thumbSaveErr?.message || thumbSaveErr}`;
      }
    }
    const durSec = generated.durationMs ? `${(generated.durationMs / 1000).toFixed(1)}s` : null;
    const dims = generated.width && generated.height ? `${generated.width}x${generated.height}` : null;
    const lines = [
      `Generated video saved to: ${savedPath}`,
      `Video: ${generated.filename} (${generated.mimeType}, ${generated.data.length} bytes${dims ? `, ${dims}` : ''}${durSec ? `, ${durSec}` : ''})`,
      ...(savedThumbnailPath ? [`Thumbnail saved to: ${savedThumbnailPath} (${generated.thumbnail.width}x${generated.thumbnail.height})`] : []),
      ...(thumbnailWarning ? [`Warning: ${thumbnailWarning}`] : []),
      ...(generated.attribution ? [`Model: ${generated.attribution}`] : []),
    ];
    const content = [{ type: 'text', text: lines.join('\n') }];
    if (generated.thumbnail && generated.thumbnail.data.length <= MAX_INLINE_MCP_IMAGE_BYTES) {
      content.push({
        type: 'image',
        data: generated.thumbnail.data.toString('base64'),
        mimeType: generated.thumbnail.mimeType,
      });
    }
    return {
      content,
      _meta: {
        path: savedPath,
        ...(savedThumbnailPath ? { thumbnailPath: savedThumbnailPath } : {}),
        ...(thumbnailWarning ? { thumbnailWarning } : {}),
        format: generated.format,
        mimeType: generated.mimeType,
        filename: generated.filename,
        bytes: generated.data.length,
        ...(generated.width ? { width: generated.width } : {}),
        ...(generated.height ? { height: generated.height } : {}),
        ...(generated.durationMs ? { durationMs: generated.durationMs } : {}),
        model: generated.model,
        ...(generated.attribution ? { attribution: generated.attribution } : {}),
        ...(generated.conversationCleanedUp !== null && generated.conversationCleanedUp !== undefined
          ? { conversationCleanedUp: generated.conversationCleanedUp }
          : {}),
      },
    };
  }

  async function handleGeminiQuota(_args, { signal, timeoutMs: reqTimeoutMs } = {}) {
    const stBefore = typeof authManager.status === 'function' ? authManager.status({ includeLoginUrl: false }) : { signedIn: false };
    const backfillEmail =
      stBefore.signedIn && !stBefore.accountEmail && typeof authManager.ensureAccountEmail === 'function'
        ? authManager.ensureAccountEmail({ signal }).catch(() => null)
        : Promise.resolve(null);
    const [quota] = await Promise.all([
      fetchLiveQuotaSnapshot({ signal, timeoutMs: reqTimeoutMs }),
      backfillEmail,
    ]);
    const tierLabel = SUBSCRIPTION_LABELS[quota.subscriptionInfo?.tier] || quota.subscriptionInfo?.tier || 'Unknown';
    const structuredContent = buildAccountStructuredState({ quota, includeLoginUrl: false });
    if (
      stBefore.signedIn &&
      quota.accountEpoch !== undefined &&
      (!structuredContent.signedIn || structuredContent.accountEpoch !== quota.accountEpoch)
    ) {
      throw Object.assign(new Error('Google Gemini account changed while fetching quota; please retry.'), {
        code: 'OAUTH_ACCOUNT_CHANGED',
      });
    }
    const quotaText = formatQuotaDisplay(quota.usageInfo, quota.subscriptionInfo);
    const text = structuredContent.accountEmail ? `Account: ${structuredContent.accountEmail}\n${quotaText}` : quotaText;
    return {
      content: [{ type: 'text', text }],
      structuredContent,
      _meta: {
        subscriptionTier: quota.subscriptionInfo?.tier || 'unknown',
        tierLabel,
        ...(structuredContent.accountEmail ? { accountEmail: structuredContent.accountEmail } : {}),
      },
    };
  }

  async function runAccountLogin({ acceptTerms = false } = {}) {
    if (typeof authManager.beginLogin !== 'function') {
      throw Object.assign(new Error(`Interactive OAuth login is unavailable. Run \`${loginCommand}\` in your terminal.`), {
        code: 'OAUTH_LOGIN_FAILED',
      });
    }
    const flow = await authManager.beginLogin({ acceptTerms: acceptTerms === true });
    const structuredContent = buildAccountStructuredState({
      notice: 'Google OAuth sign-in ready. Click "Open Google Sign-In" or "Copy Link" to continue in your browser.',
      noticeKind: 'info',
      includeLoginUrl: true,
    });
    structuredContent.pendingLogin = flow;
    return {
      content: [
        {
          type: 'text',
          text: `Google Gemini OAuth Sign-In started.\nOpen this URL in your browser to sign in:\n${flow.authorizationUrl}\n\nFlow ID: ${flow.flowId}\n(For headless/SSH environments without a local browser, open the Gemini App UI panel to paste the redirect URL, or run \`${loginCommand} --remote\` in your terminal.)`,
        },
      ],
      structuredContent,
    };
  }

  async function handleGeminiAccount(args = {}, { signal } = {}) {
    const action = typeof args?.action === 'string' && args.action.trim() ? args.action.trim() : 'status';
    if (!['status', 'refresh_quota', 'login', 'cancel_login'].includes(action)) {
      throw Object.assign(new Error(`Invalid gemini_account action: ${action}`), { code: 'INVALID_ARGUMENTS' });
    }

    if (action === 'login') {
      // Model-visible login NEVER silently submits legal terms acceptance; terms opt-in is strictly UI/CLI only.
      return await runAccountLogin({ acceptTerms: false });
    }

    if (action === 'cancel_login') {
      const flowId = typeof args?.flow_id === 'string' && args.flow_id.trim() ? args.flow_id.trim() : undefined;
      authManager.cancelLogin?.(flowId);
      const structuredContent = buildAccountStructuredState({
        notice: 'Pending Google sign-in cancelled.',
        noticeKind: 'info',
      });
      return {
        content: [{ type: 'text', text: 'Pending Google Gemini sign-in cancelled.' }],
        structuredContent,
      };
    }

    const st = typeof authManager.status === 'function' ? authManager.status({ includeLoginUrl: false }) : { signedIn: false };
    const wantQuota = st.signedIn && (action === 'refresh_quota' || args?.refresh_quota === true || Object.keys(args || {}).length === 0);
    const backfillEmail =
      st.signedIn && !st.accountEmail && typeof authManager.ensureAccountEmail === 'function'
        ? authManager.ensureAccountEmail({ signal, force: action === 'refresh_quota' }).catch(() => null)
        : Promise.resolve(null);
    let quota = null;
    let quotaError = null;
    if (wantQuota) {
      const [quotaRes] = await Promise.all([
        fetchLiveQuotaSnapshot({ signal, timeoutMs: 10_000 }).then(
          (val) => ({ ok: true, val }),
          (err) => ({ ok: false, err }),
        ),
        backfillEmail,
      ]);
      if (quotaRes.ok) {
        quota = quotaRes.val;
      } else {
        if (signal?.aborted) throw quotaRes.err;
        quotaError = formatFriendlyMcpError(quotaRes.err, loginCommand);
      }
    } else {
      await backfillEmail;
    }
    const structuredContent = buildAccountStructuredState({
      quota,
      quotaError,
      quotaErrorEpoch: st.accountEpoch,
      includeLoginUrl: false,
    });
    const quotaMatched = Boolean(quota && structuredContent.quotaUpdatedAt);
    const emailPrefix = structuredContent.accountEmail ? `Account: ${structuredContent.accountEmail}\n` : '';
    const emailClause = structuredContent.accountEmail ? ` as ${structuredContent.accountEmail}` : '';
    const summaryText = structuredContent.pendingLogin?.state === 'pending'
      ? `Google Gemini sign-in is pending (flow ${structuredContent.pendingLogin.flowId}). Complete sign-in in your browser or open the Gemini App panel.`
      : structuredContent.signedIn
        ? quotaMatched
          ? `${emailPrefix}${formatQuotaDisplay(quota.usageInfo, quota.subscriptionInfo)}`
          : `Signed in to Google Gemini${emailClause} (${structuredContent.tierLabel}).${structuredContent.eligibleModels.length ? ` Eligible models: ${structuredContent.eligibleModels.join(', ')}.` : ''}${quotaError ? `\nQuota refresh note: ${quotaError}` : ''}`
        : `Not signed in to Google Gemini. Open the Gemini App panel to click "Sign in with Google", call gemini_account with action="login" to get a browser sign-in link, or run \`${loginCommand}\`.`;
    return {
      content: [{ type: 'text', text: summaryText }],
      structuredContent,
    };
  }

  async function handleGeminiAccountUiAction(args = {}, { signal } = {}) {
    const action = typeof args?.action === 'string' && args.action.trim() ? args.action.trim() : '';
    if (!['poll', 'refresh_quota', 'login', 'complete_callback', 'cancel_login', 'logout', 'accept_terms', 'set_feature', 'set_default_model', 'reset_features'].includes(action)) {
      throw Object.assign(new Error(`Invalid gemini_account_ui_action: ${action}`), { code: 'INVALID_ARGUMENTS' });
    }
    if (action === 'set_default_model') {
      const modelId = typeof args?.model === 'string' ? args.model.trim() : '';
      if (!modelId) {
        throw Object.assign(
          new Error(`Invalid default model. Supported values: ${ALLOWED_WORKER_DEFAULT_MODELS.join(', ')}`),
          { code: 'INVALID_MODEL' },
        );
      }
      const next = settingsStore.setDefaultModel(modelId);
      const label = next.defaultModel === DEFAULT_WORKER_MODEL_AUTO ? 'Auto (by plan)' : next.defaultModel;
      const structuredContent = buildAccountStructuredState({
        notice: `Worker default model set to ${label}.`,
        noticeKind: 'ok',
        includeLoginUrl: true,
      });
      return {
        content: [{ type: 'text', text: `Worker default model is now ${label}.` }],
        structuredContent,
      };
    }
    if (action === 'accept_terms') {
      if (args?.confirmed !== true) {
        throw Object.assign(new Error('Explicit user confirmation (`confirmed: true`) is required to accept Gemini Terms of Service.'), {
          code: 'INVALID_TOS_CONSENT',
        });
      }
      const expectedAccountEpoch = args?.expected_account_epoch;
      if (!Number.isSafeInteger(expectedAccountEpoch) || expectedAccountEpoch < 0) {
        throw Object.assign(new Error('Expected account snapshot (`expected_account_epoch`) is required to confirm Terms of Service acceptance.'), {
          code: 'INVALID_TOS_CONSENT',
        });
      }
      if (
        args?.expected_server_instance_id !== undefined &&
        args.expected_server_instance_id !== serverInstanceId
      ) {
        const msg = 'MCP server reconnected since this panel loaded. Review the active account and confirm again if needed.';
        return {
          isError: true,
          content: [{ type: 'text', text: `[OAUTH_ACCOUNT_CHANGED] ${msg}` }],
          structuredContent: buildAccountStructuredState({ errorMessage: msg }),
        };
      }
      if (typeof authManager.acceptTermsNow !== 'function') {
        throw Object.assign(new Error('Gemini Terms of Service acceptance is unavailable.'), {
          code: 'TOS_COMPLETION_FAILED',
        });
      }
      let receipt;
      try {
        receipt = await authManager.acceptTermsNow({ signal, expectedAccountEpoch });
      } catch (err) {
        if (err?.code === 'OAUTH_ACCOUNT_CHANGED' || err?.code === 'OAUTH_LOGGED_OUT') {
          const msg = 'Active Google account changed before Terms acceptance completed. Review the active account and confirm again if needed.';
          return {
            isError: true,
            content: [{ type: 'text', text: `[${err.code}] ${msg}` }],
            structuredContent: buildAccountStructuredState({ errorMessage: msg }),
          };
        }
        throw err;
      }
      const structuredContent = buildAccountStructuredState({
        notice: receipt.version
          ? `Gemini Terms of Service accepted (v${receipt.version}).`
          : 'Gemini Terms of Service accepted.',
        noticeKind: 'ok',
      });
      return {
        content: [{ type: 'text', text: structuredContent.notice }],
        structuredContent,
      };
    }
    if (action === 'set_feature') {
      const featureId = typeof args?.feature === 'string' ? args.feature.trim() : '';
      const enabled = args?.enabled;
      const beforeSig = enabledToolsSignature();
      const next = settingsStore.setFeature(featureId, enabled);
      if (enabledToolsSignature() !== beforeSig) emitToolsChanged();
      const def = FEATURE_DEFINITIONS.find((f) => f.id === featureId);
      const label = def ? def.label : featureId;
      const structuredContent = buildAccountStructuredState({
        notice: `${label} ${next.features[featureId] ? 'enabled' : 'disabled'}.`,
        noticeKind: 'ok',
        includeLoginUrl: true,
      });
      return {
        content: [{ type: 'text', text: `${label} is now ${next.features[featureId] ? 'enabled' : 'disabled'}.` }],
        structuredContent,
      };
    }
    if (action === 'reset_features') {
      const beforeSig = enabledToolsSignature();
      settingsStore.resetFeatures();
      if (enabledToolsSignature() !== beforeSig) emitToolsChanged();
      const structuredContent = buildAccountStructuredState({
        notice: 'Feature settings reset to defaults.',
        noticeKind: 'ok',
        includeLoginUrl: true,
      });
      return {
        content: [{ type: 'text', text: 'Feature settings reset to defaults.' }],
        structuredContent,
      };
    }
    if (action === 'login') {
      return await runAccountLogin({ acceptTerms: args?.accept_terms === true });
    }
    if (action === 'cancel_login') {
      const flowId = typeof args?.flow_id === 'string' && args.flow_id.trim() ? args.flow_id.trim() : undefined;
      authManager.cancelLogin?.(flowId);
      const structuredContent = buildAccountStructuredState({
        notice: 'Pending Google sign-in cancelled.',
        noticeKind: 'info',
      });
      return { content: [{ type: 'text', text: 'Pending Google Gemini sign-in cancelled.' }], structuredContent };
    }
    if (action === 'complete_callback') {
      if (typeof authManager.completeLoginCallback !== 'function') {
        throw Object.assign(new Error('Interactive OAuth callback completion is unavailable.'), {
          code: 'OAUTH_LOGIN_FAILED',
        });
      }
      const callbackUrl = typeof args?.callback_url === 'string' ? args.callback_url.trim() : '';
      if (!callbackUrl) {
        throw Object.assign(new Error('Invalid localhost redirect URL.'), { code: 'INVALID_CALLBACK_URL' });
      }
      const flowId = typeof args?.flow_id === 'string' && args.flow_id.trim() ? args.flow_id.trim() : undefined;
      const flow = await authManager.completeLoginCallback(flowId, callbackUrl);
      if (flow?.state === 'failed' || flow?.state === 'expired' || flow?.state === 'cancelled') {
        const structuredContent = buildAccountStructuredState({
          errorMessage: flow.errorMessage || 'Google OAuth sign-in did not complete.',
        });
        return {
          isError: true,
          content: [{ type: 'text', text: structuredContent.errorMessage }],
          structuredContent,
        };
      }
      let quota = null;
      let quotaError = null;
      try {
        quota = await fetchLiveQuotaSnapshot({ signal, timeoutMs: 10_000 });
      } catch (err) {
        if (!signal?.aborted) quotaError = formatFriendlyMcpError(err, loginCommand);
      }
      const stAfterLogin = typeof authManager.status === 'function' ? authManager.status({ includeLoginUrl: false }) : {};
      const signedInNotice = stAfterLogin.accountEmail
        ? `Signed in to Google Gemini as ${stAfterLogin.accountEmail}.`
        : 'Signed in to Google Gemini.';
      const structuredContent = buildAccountStructuredState({
        quota,
        quotaError,
        quotaErrorEpoch: stAfterLogin.accountEpoch,
        notice: signedInNotice,
        noticeKind: 'ok',
      });
      return {
        content: [{ type: 'text', text: `${signedInNotice} (${structuredContent.tierLabel}).` }],
        structuredContent,
      };
    }
    if (action === 'logout') {
      if (
        args?.expected_server_instance_id !== undefined &&
        args.expected_server_instance_id !== serverInstanceId
      ) {
        const msg = 'MCP server reconnected since this panel loaded. Review the active account and confirm sign-out again if needed.';
        return {
          isError: true,
          content: [{ type: 'text', text: `[OAUTH_ACCOUNT_CHANGED] ${msg}` }],
          structuredContent: buildAccountStructuredState({ errorMessage: msg }),
        };
      }
      const expectedAccountEpoch = args?.expected_account_epoch;
      if (
        expectedAccountEpoch !== undefined &&
        (!Number.isSafeInteger(expectedAccountEpoch) || expectedAccountEpoch < 0)
      ) {
        throw Object.assign(new Error('Invalid expected account snapshot (`expected_account_epoch`) for sign-out.'), {
          code: 'INVALID_ACCOUNT_SNAPSHOT',
        });
      }
      const st = typeof authManager.status === 'function' ? authManager.status() : { signedIn: false };
      if (st.readOnlyExternal) {
        const msg = 'Cannot sign out of a read-only external auth file (GEMINI_MCP_AUTH_PATH).';
        return {
          isError: true,
          content: [{ type: 'text', text: msg }],
          structuredContent: buildAccountStructuredState({ errorMessage: msg }),
        };
      }
      try {
        authManager.logout?.(
          expectedAccountEpoch !== undefined ? { expectedAccountEpoch } : undefined,
        );
      } catch (err) {
        if (err?.code === 'OAUTH_ACCOUNT_CHANGED' || err?.code === 'OAUTH_LOGGED_OUT') {
          const msg =
            err.code === 'OAUTH_LOGGED_OUT'
              ? 'Google Gemini session was already signed out.'
              : 'Active Google account changed before sign-out completed. Review the active account and confirm again if needed.';
          return {
            isError: true,
            content: [{ type: 'text', text: `[${err.code}] ${msg}` }],
            structuredContent: buildAccountStructuredState({ errorMessage: msg }),
          };
        }
        throw err;
      }
      const structuredContent = buildAccountStructuredState({
        notice: 'Signed out of Google Gemini.',
        noticeKind: 'info',
      });
      return {
        content: [{ type: 'text', text: 'Signed out of Google Gemini.' }],
        structuredContent,
      };
    }
    if (action === 'refresh_quota') {
      return await handleGeminiAccount({ action: 'refresh_quota' }, { signal });
    }
    // action === 'poll'
    const structuredContent = buildAccountStructuredState({ includeLoginUrl: true });
    return {
      content: [{ type: 'text', text: structuredContent.signedIn ? 'Signed in.' : 'Not signed in.' }],
      structuredContent,
    };
  }

  function featureDisabledResult(toolName) {
    const def = FEATURE_BY_TOOL[toolName];
    if (!def) return null;
    if (settingsStore.isToolEnabled(toolName)) return null;
    if (toolName === 'gemini_youtube') {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: '[FEATURE_DISABLED] (NATIVE_YOUTUBE_DISABLED) YouTube Summary is disabled in Gemini App settings. Enable it in the Gemini App panel under Tool Routing (or set GEMINI_MCP_NATIVE_YOUTUBE=1 / --enable-youtube).',
          },
        ],
      };
    }
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: `[FEATURE_DISABLED] ${def.label} is disabled in Gemini App settings. Enable it in the Gemini App panel under Tool Routing, or fall back to built-in tools.`,
        },
      ],
    };
  }

  async function callTool(name, args, { signal, clientSupportsMcpApps = false } = {}) {
    try {
      const disabled = featureDisabledResult(name);
      if (disabled) return disabled;
      if (name === 'ask_gemini') return await handleAskGemini(args, { signal });
      if (name === 'gemini_search') return await handleGeminiSearch(args, { signal });
      if (name === 'gemini_youtube') return await handleGeminiYoutube(args, { signal });
      if (name === 'gemini_generate_image') return await handleGeminiGenerateImage(args, { signal });
      if (name === 'gemini_generate_music') return await handleGeminiGenerateMusic(args, { signal });
      if (name === 'gemini_generate_video') return await handleGeminiGenerateVideo(args, { signal });
      if (name === 'gemini_quota') return await handleGeminiQuota(args, { signal });
      if (name === 'gemini_account') return await handleGeminiAccount(args, { signal });
      if (name === 'gemini_account_ui_action') {
        if (!clientSupportsMcpApps) {
          return {
            isError: true,
            content: [{ type: 'text', text: 'Tool `gemini_account_ui_action` is only available from an interactive MCP App UI.' }],
          };
        }
        return await handleGeminiAccountUiAction(args, { signal });
      }
      return {
        isError: true,
        content: [{ type: 'text', text: `Unknown tool: ${name}` }],
      };
    } catch (err) {
      const committed = err?.generationCommitted === true;
      const baseText = formatFriendlyMcpError(err, loginCommand);
      const text = committed
        ? `${baseText} (Generation already committed upstream; do not blindly retry.)`
        : baseText;
      return {
        isError: true,
        content: [{ type: 'text', text }],
        ...(committed ? { _meta: { retryable: false, generationCommitted: true } } : {}),
      };
    }
  }

  function dispose() {
    authManager.dispose?.();
  }

  return {
    get tools() {
      return getTools();
    },
    getTools,
    onToolsChanged,
    featureSettings: settingsStore,
    resources,
    readResource,
    callTool,
    dispose,
    runAskGemini,
    runChatTurn,
    runGeminiSearch,
    runGeminiYoutube,
    runGeminiGenerateImage,
    runGeminiGenerateMusic,
    runGeminiGenerateVideo,
    handleAskGemini,
    handleGeminiSearch,
    handleGeminiYoutube,
    handleGeminiGenerateImage,
    handleGeminiGenerateMusic,
    handleGeminiGenerateVideo,
    handleGeminiQuota,
    handleGeminiAccount,
    handleGeminiAccountUiAction,
    loadLocalOrInlineImageParts,
    loadLocalOrInlineImagePartsAsync,
    loadLocalOrInlineDocumentParts,
    loadLocalOrInlineDocumentPartsAsync,
    createAttachmentByteBudget,
    createImageCache: createValidatedImageCache,
    formatError: (err) => formatFriendlyMcpError(err, loginCommand),
  };
}
