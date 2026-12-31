import http from "node:http";
import fs from "node:fs";
import crypto from "node:crypto";
import net from "node:net";
import { TextDecoder } from "node:util";
import * as protocol from "../native-provider.mjs";
import {
  CANONICAL_BUILT,
  CANONICAL_PROMPT_CHARS,
  CANONICAL_IMAGE_COUNT,
  resolveNativeSearchMaxPromptBytes,
  fixedThinkingLevelFor,
  MODEL_MODES,
  temporaryChatForMode,
  temporaryChatForAccountModel,
} from "../openai-contract.mjs";
import { RESPONSE_TOOL_IDENTITIES } from "../responses-tool-namespaces.mjs";
import { resolvePromptToolLimits } from "../prompt-tool-schema.mjs";
import { Security } from "./security.mjs";
import { createUpdateChecker } from './update-check.mjs';
import { openDirectTurn } from "./native-transport.mjs";
import { runNativeToolTurn } from "./native-search-diagnostic.mjs";
import { NativeTaskBridge } from "./native-task-bridge.mjs";
import { Accounts } from "./accounts.mjs";
import { AccountProviderRouter, WebAgentProvider } from "./web-agent-provider.mjs";
import { AccountPool, DEFAULT_DOWNGRADE_BACKOFF_SCHEDULE_MS } from "./pool.mjs";
import {
  AdmissionQueue,
  DEFAULT_QUEUE_MAX_PENDING,
  DEFAULT_MAX_QUEUED_RAW_BYTES,
  DEFAULT_MAX_TOTAL_SOCKETS,
} from "./admission-queue.mjs";
import { ContinuationCache, buildContinuationPlan } from "./continuation-cache.mjs";
import {
  GATEWAY_PRE_OUTPUT_CONTINUATION_FALLBACK_CODES,
} from "./continuation-turn.mjs";
import {
  listAllNativeConversations,
  clearAllNativeConversations,
  deleteNativeConversation,
} from "./native-conversation-cleanup.mjs";
import { createConversationAutoCleanup } from "./conversation-auto-cleanup.mjs";
import { QUOTA_DOWNGRADE_REASONS, quotaDowngradeCode, isExplicitQuotaFailure } from "./quota-failover.mjs";
import { fault } from "./state.mjs";
import { normalizeAdminAccountOrder } from "./routing-policy.mjs";
import { resolveSessionIdentity, describeRequest } from "./request-identity.mjs";
import { extractSafeUpstreamMessage, safeNativeEvidence } from "./native-evidence.mjs";
import { RequestResumption } from './request-resumption.mjs';
import { QuotaRefreshJobs } from './quota-refresh-jobs.mjs';
import { NativeDiagnostic, observeNative } from './native-diagnostic.mjs';
import { createRequestTimings } from './request-timings.mjs';
import { createResponseDelivery } from './response-delivery.mjs';
import {
  SUPPORTED_MCP_PROTOCOL_VERSIONS,
  buildMcpToolDefinitions,
  createMcpDispatcher,
  createCaptureResponse,
  normalizeAskGeminiArgs,
  normalizeGeminiSearchArgs,
  normalizeGeminiYoutubeArgs,
  normalizeGeminiGenerateImageArgs,
  normalizeGeminiGenerateMusicArgs,
  normalizeGeminiGenerateVideoArgs,
  formatMcpCitationsMarkdown,
  buildGatewayPoolQuotaSummary,
  formatGatewayPoolQuotaText,
  jsonRpcError,
} from './mcp-core.mjs';
import {
  normalizeImageGenerationRequest,
  resolveImageQualityRouting,
  runNativeImageGeneration,
  downloadGeneratedImage as defaultDownloadGeneratedImage,
  MAX_IMAGE_GEN_PROMPT_BYTES,
  MAX_IMAGE_GEN_REFERENCE_IMAGES,
  MAX_HTTP_MCP_INLINE_IMAGE_BYTES,
} from './native-image-generation.mjs';
import {
  createMediaDiagnostics,
  formatMediaTimeoutMessage,
} from './native-media-turn.mjs';
import {
  normalizeMusicGenerationRequest,
  runNativeMusicGeneration,
  downloadGeneratedMusic as defaultDownloadGeneratedMusic,
  MAX_MUSIC_GEN_PROMPT_BYTES,
  MAX_HTTP_MCP_INLINE_MUSIC_BYTES,
  MAX_HTTP_MCP_TOTAL_RESPONSE_BYTES,
} from './native-music-generation.mjs';
import {
  normalizeVideoGenerationRequest,
  runNativeVideoGeneration,
  pollNativeVideoTurn as defaultPollVideoTurn,
  downloadGeneratedVideo as defaultDownloadGeneratedVideo,
  MAX_VIDEO_GEN_PROMPT_BYTES,
  MAX_VIDEO_GEN_REFERENCE_IMAGES,
  MAX_HTTP_JSON_VIDEO_BYTES,
  MAX_HTTP_MCP_INLINE_VIDEO_BYTES,
} from './native-video-generation.mjs';
const uiRoot = new URL("../admin-v2/", import.meta.url);
function readPackageVersion() {
  try {
    const raw = JSON.parse(
      fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
    );
    const v = typeof raw?.version === "string" ? raw.version.trim() : "";
    return v || "0.0.0";
  } catch {
    return "0.0.0";
  }
}
const PACKAGE_VERSION = readPackageVersion();
const assets = new Map([
  ["/admin", "index.html"],
  ["/admin/", "index.html"],
  ["/admin/index.html", "index.html"],
  ["/admin/app.js", "app.js"],
  ["/admin/styles.css", "styles.css"],
  ["/admin/logo.png", "logo.png"],
]);
const sensitiveMethods = new Set(["POST", "PATCH", "DELETE", "PUT"]);
function hasDuplicateHostHeader(rawHeaders) {
  if (!Array.isArray(rawHeaders)) return false;
  let count = 0;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (typeof rawHeaders[i] === "string" && rawHeaders[i].toLowerCase() === "host") {
      count++;
      if (count > 1) return true;
    }
  }
  return false;
}
/** Parse and canonicalize an HTTP Host header while keeping explicit default ports intact. */
function parseHostHeader(raw) {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 255)
    return null;
  if (raw.startsWith("[")) {
    const match = raw.match(/^\[([0-9a-fA-F:.]+)\](?::([1-9][0-9]{0,4}))?$/);
    if (!match || net.isIP(match[1]) !== 6) return null;
    const port = match[2] ?? "";
    if (port && (Number(port) < 1 || Number(port) > 65535)) return null;
    let parsed;
    try {
      parsed = new URL(`http://[${match[1]}]`);
    } catch {
      return null;
    }
    const hostname = parsed.hostname.toLowerCase();
    return { hostname, bareHost: hostname.slice(1, -1), port, family: 6 };
  }
  const match = raw.match(/^([A-Za-z0-9._-]+)(?::([1-9][0-9]{0,4}))?$/);
  if (!match) return null;
  const hostPart = match[1];
  const port = match[2] ?? "";
  if (port && (Number(port) < 1 || Number(port) > 65535)) return null;
  let parsed;
  try {
    parsed = new URL(`http://${hostPart}`);
  } catch {
    return null;
  }
  if (
    parsed.username ||
    parsed.password ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash ||
    parsed.port
  )
    return null;
  const hostname = parsed.hostname.toLowerCase();
  // Reject non-canonical IPv4 shorthand forms such as 127.1 or 2130706433.
  if (hostPart.toLowerCase() !== hostname) return null;
  return { hostname, bareHost: hostname, port, family: net.isIP(hostname) };
}
function isPrivateIPv4Bytes(a, b) {
  return (
    a === 127 ||
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}
function parseIPv6Words(bareHost) {
  const halves = bareHost.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves[1] ? halves[1].split(":") : [];
  const missing = halves.length === 2 ? 8 - left.length - right.length : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;
  const groups = [
    ...left,
    ...Array.from({ length: missing }, () => "0"),
    ...right,
  ];
  return groups.length === 8 ? groups.map((g) => parseInt(g, 16)) : null;
}
/** Parse optional GATEWAY_CHAT_STREAM_THOUGHTS ('0' or '1'; default false). */
export function parseChatStreamThoughtsEnv(value) {
  if (value === undefined || value === null || value === "") return false;
  if (value === "0") return false;
  if (value === "1") return true;
  throw fault("INVALID_CHAT_STREAM_THOUGHTS", 400);
}
/** Parse optional GATEWAY_ALLOWED_PROBE_HOSTS (comma-separated string or array of host[:port]). */
export function parseProbeHosts(value) {
  if (value === undefined || value === null || value === "")
    return Object.freeze([]);
  let items;
  if (Array.isArray(value)) {
    if (value.length === 0) return Object.freeze([]);
    items = value;
  } else if (typeof value === "string") {
    if (Buffer.byteLength(value) > 8192) throw fault("INVALID_PROBE_HOSTS", 400);
    items = value.split(",").map((s) => s.trim());
  } else {
    throw fault("INVALID_PROBE_HOSTS", 400);
  }
  if (items.length > 64) throw fault("INVALID_PROBE_HOSTS", 400);
  const rules = [];
  for (const entry of items) {
    let raw;
    if (typeof entry === "string") {
      raw = entry.trim();
    } else if (
      entry &&
      typeof entry === "object" &&
      !Array.isArray(entry) &&
      typeof entry.hostname === "string" &&
      typeof entry.port === "string"
    ) {
      raw = entry.port ? `${entry.hostname}:${entry.port}` : entry.hostname;
    } else {
      throw fault("INVALID_PROBE_HOSTS", 400);
    }
    const parsed = parseHostHeader(raw);
    if (!parsed) throw fault("INVALID_PROBE_HOSTS", 400);
    rules.push(Object.freeze({ hostname: parsed.hostname, port: parsed.port }));
  }
  return Object.freeze(rules);
}
/** Return true for built-in container/internal probe hosts or explicitly configured probe hosts. */
function isInternalProbeHost(parsedHost, customProbeHosts = []) {
  if (
    customProbeHosts.some(
      (rule) =>
        rule.hostname === parsedHost.hostname &&
        (rule.port === "" || (parsedHost.port || "80") === rule.port),
    )
  )
    return true;
  if (parsedHost.family === 4) {
    const [a, b] = parsedHost.bareHost.split(".").map(Number);
    return isPrivateIPv4Bytes(a, b);
  }
  if (parsedHost.family === 6) {
    const words = parseIPv6Words(parsedHost.bareHost);
    if (!words) return false;
    if (words.slice(0, 7).every((w) => w === 0) && words[7] === 1) return true;
    if (words.slice(0, 5).every((w) => w === 0) && words[5] === 0xffff)
      return isPrivateIPv4Bytes(words[6] >> 8, words[6] & 0xff);
    return (words[0] & 0xfe00) === 0xfc00 || (words[0] & 0xffc0) === 0xfe80;
  }
  return (
    parsedHost.hostname === "localhost" ||
    /^[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?$/.test(parsedHost.hostname) ||
    /\.(?:internal|local|localhost|home\.arpa|svc|svc\.cluster\.local)$/.test(
      parsedHost.hostname,
    )
  );
}
// Terminal operation failure after bounded provider recovery, never an input limit.
const NO_OUTPUT_FAILURES = new Set(['NATIVE_STREAM_CLOSED_EARLY', 'NATIVE_TURN_TIMEOUT',
  'NATIVE_STREAM_RESET', 'NATIVE_CONNECTION_FAILED', 'NATIVE_STREAM_FAILED',
  'INCOMPLETE_NATIVE_RESPONSE', 'EMPTY_NATIVE_RESPONSE']);
export function errorPayload(error) {
  const code =
    typeof error?.code === "string" && /^[A-Z0-9_]{1,80}$/.test(error.code)
      ? error.code
      : "INTERNAL_ERROR";
  const reason = error?.nativeEvidence?.downgradeReason;
  const quotaReason = isExplicitQuotaFailure(error) && quotaDowngradeCode(reason) === code
    ? QUOTA_DOWNGRADE_REASONS[reason] : null;
  const previousCode = typeof error?.previousErrorCode === "string" && /^[A-Z0-9_]{1,80}$/.test(error.previousErrorCode) ? error.previousErrorCode : null;
  const previousRequestId = typeof error?.previousRequestId === "string" && /^req_[A-Za-z0-9_-]{1,80}$/.test(error.previousRequestId) ? error.previousRequestId : null;
  const toolReason = error?.nativeEvidence?.toolProtocolReason ?? error?.toolProtocolReason;
  const upstreamMessage = ['NATIVE_TURN_FAILED', 'NATIVE_CONNECTION_FAILED', 'WEB_AGENT_REQUEST_REJECTED'].includes(code)
    ? extractSafeUpstreamMessage(error, { singleLine: true })
    : null;
  const toolProtocolReason = (code === 'MALFORMED_TOOL_CALL' || previousCode === 'MALFORMED_TOOL_CALL') &&
    ['opening_fence', 'closing_fence', 'hallucinated_caller_result'].includes(toolReason) ? toolReason : null;
  const terminal = code === 'GENERATION_FAILED' && error?.terminalNoOutput === true;
  const param =
    typeof error?.param === "string" &&
    /^[A-Za-z0-9_.\[\]-]{1,160}$/.test(error.param)
      ? error.param
      : null;
  return {
    error: {
      message: terminal ? 'Generation ended without output. Gateway recovery is exhausted; this turn has failed.'
        : code === 'MALFORMED_TOOL_CALL' && toolProtocolReason === 'hallucinated_caller_result' ? `${code}: upstream emitted a synthetic caller tool result marker. No tool call was released.`
        : code === 'MALFORMED_TOOL_CALL' && toolProtocolReason ? `${code}: invalid ${toolProtocolReason} layout. No tool call was released.`
        : code === 'UNSUPPORTED_PARAMETER' && param ? `UNSUPPORTED_PARAMETER: ${param}`
        : code === 'UNSUPPORTED_MODEL' ? (typeof error?.publicMessage === 'string' && error.publicMessage.length > 0 ? `${code}: ${error.publicMessage}` : `UNSUPPORTED_MODEL: supported models are ${protocol.NATIVE_MODELS.join(', ')} (alias: gemini-argon -> gemini-neon)`)
        : code === 'NATIVE_TURN_FAILED' && upstreamMessage ? `NATIVE_TURN_FAILED: ${upstreamMessage}`
        : code === 'NATIVE_CONNECTION_FAILED' && upstreamMessage ? `NATIVE_CONNECTION_FAILED: ${upstreamMessage}`
        : code === 'WEB_AGENT_REQUEST_REJECTED' && upstreamMessage ? `WEB_AGENT_REQUEST_REJECTED: ${upstreamMessage}`
        : code === 'NATIVE_UPSTREAM_UNAVAILABLE' ? 'NATIVE_UPSTREAM_UNAVAILABLE: upstream Google service temporarily unavailable (HTTP 503 / gRPC UNAVAILABLE)'
        : code === 'SERVER_SHUTDOWN' ? 'SERVER_SHUTDOWN: gateway is restarting; retry the request'
        : code === 'IMAGE_COUNT_EXCEEDED' ? 'IMAGE_COUNT_EXCEEDED: Request exceeds the context window image/media attachment limit (context_length_exceeded). Reduce attached files or compact conversation history, or raise maxRequestImages in gateway settings.'
        : code === 'IMAGES_TOO_LARGE' ? 'IMAGES_TOO_LARGE: Request exceeds the context window image/media payload limit (context_length_exceeded). Reduce attached files or compact conversation history.'
        : code === 'PROMPT_TOO_LARGE' ? 'PROMPT_TOO_LARGE: Request exceeds the context window limit (context_length_exceeded). Compact conversation history or reduce prompt size.'
        : code === 'PROMPT_SIZE_LIMIT' ? 'PROMPT_SIZE_LIMIT: Request exceeds the context window prompt size limit (context_length_exceeded). Compact conversation history or raise maxPromptBytes in gateway settings.'
        : code === 'REQUEST_TOO_LARGE' ? 'REQUEST_TOO_LARGE: Request exceeds the context window payload limit (context_length_exceeded). Compact conversation history or reduce request size.'
        : code === 'MODEL_DOWNGRADE_REJECTED' ? 'MODEL_DOWNGRADE_REJECTED: upstream downgraded the requested model (check account plan eligibility and ensure Gemini Apps Activity / History is enabled on the Google account).'
        : code === 'NATIVE_YOUTUBE_DISABLED' ? 'NATIVE_YOUTUBE_DISABLED: Native YouTube analysis is disabled in gateway settings. Enable nativeYoutubeEnabled in Admin Settings, set GATEWAY_NATIVE_YOUTUBE=1, or run gemini-gateway native-youtube on.'
        : code === 'NATIVE_YOUTUBE_URL_REQUIRED' ? 'NATIVE_YOUTUBE_URL_REQUIRED: native_youtube requests must include a public YouTube video URL (youtube.com/watch?v=..., youtu.be/..., youtube.com/shorts/..., or youtube.com/live/...).'
        : typeof error?.publicMessage === 'string' && error.publicMessage.length > 0 ? `${code}: ${error.publicMessage}`
        : code,
      type:
        terminal ? "server_error" : error?.status === 401
          ? "authentication_error"
          : error?.status === 429 ? "rate_limit_error"
          : error?.status < 500
            ? "invalid_request_error"
            : "server_error",
      param,
      code,
      ...(terminal ? { terminal: true, retryable: false, client_action: 'stop_turn',
        upstream_code: error.upstreamCode, upstream_status: error.upstreamStatus } : {}),
      ...(previousCode ? { previous_code: previousCode } : {}),
      ...(previousRequestId ? { previous_request_id: previousRequestId } : {}),
      ...(quotaReason ? { quota_fallback: true, quota_reason: quotaReason } : {}),
      ...(toolProtocolReason ? { tool_protocol_reason: toolProtocolReason } : {}),
    },
  };
}
function json(res, value, status = 200, extraHeaders = null) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    ...(extraHeaders ?? {}),
  });
  res.end(JSON.stringify(value));
}
function effectiveMaxImages(settings) {
  const limit = settings?.maxRequestImages;
  return Number.isSafeInteger(limit) && limit > 0 ? limit : undefined;
}
function effectiveImageGenMaxRefs(settings) {
  const opMax = effectiveMaxImages(settings);
  return opMax !== undefined ? Math.min(opMax, MAX_IMAGE_GEN_REFERENCE_IMAGES) : MAX_IMAGE_GEN_REFERENCE_IMAGES;
}
function effectiveVideoGenMaxRefs(settings) {
  const opMax = effectiveMaxImages(settings);
  return opMax !== undefined ? Math.min(opMax, MAX_VIDEO_GEN_REFERENCE_IMAGES) : MAX_VIDEO_GEN_REFERENCE_IMAGES;
}
async function readJson(req, limit, { distinguishNonObject = false, budget = null } = {}) {
  if (!/^application\/json(?:;|$)/i.test(req.headers["content-type"] ?? ""))
    throw fault("JSON_CONTENT_TYPE_REQUIRED", 415);
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > limit) {
      req.resume();
      throw fault("REQUEST_TOO_LARGE", 413);
    }
    if (budget && !budget.reserve(chunk.length)) {
      req.resume();
      throw fault("GATEWAY_BUSY", 429);
    }
    chunks.push(chunk);
  }
  let text;
  let value;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(
      Buffer.concat(chunks),
    );
    value = JSON.parse(text);
  } catch {
    throw fault("INVALID_JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw fault(distinguishNonObject ? "INVALID_REQUEST" : "INVALID_JSON");
  }
  // An operator-facing byte limit must compare UTF-8 bytes, otherwise non-ASCII input
  // is undercounted by up to 3x. `length` is the raw received body byte count.
  Object.defineProperty(value, "__promptBytes", { value: length, enumerable: false });
  return value;
}
function only(obj, keys) {
  const unexpected = Object.keys(obj).find((k) => !keys.includes(k));
  if (unexpected !== undefined) {
    const error = fault("UNSUPPORTED_PARAMETER");
    if (/^[A-Za-z0-9_.-]{1,64}$/.test(unexpected)) error.param = unexpected;
    throw error;
  }
}
export function createGateway({
  store,
  accounts,
  provider,
  checkUpdates = createUpdateChecker('gateway', { current: PACKAGE_VERSION }),
  openTurn = openDirectTurn,
  nativeTaskBridge,
  uploadImages,
  downloadImages,
  downloadGeneratedImage = defaultDownloadGeneratedImage,
  downloadGeneratedMusic = defaultDownloadGeneratedMusic,
  downloadGeneratedVideo = defaultDownloadGeneratedVideo,
  pollVideoTurn = defaultPollVideoTurn,
  videoPollIntervalMs,
  allowFailover = true,
  allowQuotaFailover = false,
  allowEmptyResponseFailover = false,
  allowAutomaticRecovery = false,
  routingAccountIds = null,
  accountOrder = null,
  probeHosts = null,
  secureCookies = false,
  publicOrigin = null,
  adminOrigin = null,
  callbackPort = 18765,
  callbackHost = "127.0.0.1",
  keepaliveHeadersDelayMs = 45000,
  maxInFlightBodyBytes = null,
  deleteConversation = undefined,
  listAllConversations = listAllNativeConversations,
  clearAllConversations = clearAllNativeConversations,
  queueWaitMs = undefined,
  queueMaxPending = undefined,
  maxQueuedRawBytes = DEFAULT_MAX_QUEUED_RAW_BYTES,
  maxTotalSockets = DEFAULT_MAX_TOTAL_SOCKETS,
  downgradeBackoffRetries = undefined,
  downgradeBackoffScheduleMs = DEFAULT_DOWNGRADE_BACKOFF_SCHEDULE_MS,
  downgradeBackoffJitter = 0.15,
  nativeSearchMaxPromptBytes = undefined,
  chatStreamThoughts = false,
  prefixCacheLimits = undefined,
  toolLimits = undefined,
} = {}) {
  if (!store) throw new TypeError("store required");
  if (typeof chatStreamThoughts !== "boolean") {
    throw fault("INVALID_CHAT_STREAM_THOUGHTS", 400);
  }
  const effectiveNativeSearchMaxPromptBytes = resolveNativeSearchMaxPromptBytes(
    nativeSearchMaxPromptBytes ?? process.env.GATEWAY_NATIVE_SEARCH_MAX_PROMPT_BYTES,
  );
  const effectiveToolLimits = toolLimits === undefined ? undefined : resolvePromptToolLimits(toolLimits);
  if (queueWaitMs !== undefined && (!Number.isSafeInteger(queueWaitMs) || (queueWaitMs !== 0 && (queueWaitMs < 100 || queueWaitMs > 90000)))) {
    throw fault("INVALID_QUEUE_WAIT_MS");
  }
  if (queueMaxPending !== undefined && (!Number.isSafeInteger(queueMaxPending) || queueMaxPending < 1 || queueMaxPending > 32)) {
    throw fault("INVALID_QUEUE_MAX_PENDING");
  }
  if (downgradeBackoffRetries !== undefined && (!Number.isSafeInteger(downgradeBackoffRetries) || downgradeBackoffRetries < 0 || downgradeBackoffRetries > 2)) {
    throw fault("INVALID_DOWNGRADE_BACKOFF_RETRIES");
  }
  const hasStoredSetting = (key) => Object.hasOwn(store.data?.settings || {}, key);
  const configuredOrder = () => {
    const saved = store.data.accountOrder;
    if (saved === undefined) return accountOrder;
    return saved.mode === "strict_order" ? saved.accountIds : null;
  };
  const liveQueueWaitMs = (routing = pool.routing) => {
    if (hasStoredSetting("queueWaitMs")) return store.settings().queueWaitMs;
    return queueWaitMs ?? store.queueWaitMsDefault ?? (routing.strict ? 60000 : 0);
  };
  const liveQueueMaxPending = () => (queueMaxPending !== undefined && !hasStoredSetting("queueMaxPending") ? queueMaxPending : store.settings().queueMaxPending);
  const liveDowngradeBackoffRetries = () => (downgradeBackoffRetries !== undefined && !hasStoredSetting("downgradeBackoffRetries") ? downgradeBackoffRetries : store.settings().downgradeBackoffRetries);
  const normalizedProbeHosts = parseProbeHosts(probeHosts);
  const startedAt = Date.now(),
    requests = [],
    audit = [];
  let active = 0,
    inFlightBodyBytes = 0,
    totalRequests = 0,
    totalErrors = 0,
    closing = false,
    // A settings write during in-flight work defers cache invalidation to the
    // first idle moment instead of disturbing accepted requests.
    settingsInvalidationPending = false,
    origin = publicOrigin;
  const controllers = new Set(),
    inFlightTasks = new Set();
  let admission = null;
  const activeTurnConvIds = new Set();
  const activeTurnsByAccount = new Map();
  const activeClearAccounts = new Set();
  const getAccountAccessToken = (accId) =>
    typeof accounts?.getValidAccessToken === "function"
      ? accounts.getValidAccessToken(accId)
      : provider?.authManager?.getValidAccessToken?.(accId);
  const effectiveDeleteConversation =
    deleteConversation ??
    (openTurn === openDirectTurn && !provider ? deleteNativeConversation : async () => ({ ok: true }));
  const conversationAutoCleanup = createConversationAutoCleanup({
    isEnabled: () => store.settings().autoDeleteConversations === true,
    isActiveConvId: (accId, convId) =>
      continuationCache.hasActiveConversation(accId, convId) || activeTurnConvIds.has(`${accId}:${convId}`),
    deleteConversation: effectiveDeleteConversation,
  });
  const continuationCache = new ContinuationCache({
    ...(prefixCacheLimits || {}),
    onRetire: ({ accountId, conversationId }) => {
      if (accountId && conversationId) conversationAutoCleanup.enqueue(accountId, conversationId);
    },
  });
  const auditEvent = (action, target = null) => {
    audit.unshift({ id: crypto.randomUUID(), at: Date.now(), action, target });
    audit.length = Math.min(audit.length, 200);
    if (target && ["account.updated", "account.removed", "account.login"].includes(action)) {
      continuationCache.evictByAccount(target);
      if (action === "account.removed") conversationAutoCleanup.removeAccount(target);
    } else if (target && action === "key.revoked") {
      continuationCache.evictByOwner(target);
    }
    admission?.pump();
  };
  accounts ??= new Accounts(store, {
    callbackPort,
    callbackHost,
    onChange: auditEvent,
  });
  if (!provider) {
    const robinProvider = new protocol.NativeDirectProvider(accounts, {
      openTurn,
      uploadImages,
      downloadImages,
      ...(deleteConversation ? { deleteConversation } : {}),
      nativeToolRunner: runNativeToolTurn,
      // Only the gateway owns Tasks. Embedders can supply a bridge or pass null for offline use.
      nativeTaskBridge: nativeTaskBridge === undefined
        ? new NativeTaskBridge(accounts, { openTurn })
        : nativeTaskBridge,
      timeoutMs: store.settings().timeoutMs,
      continuation: store.settings().continuation,
      maxSessions: store.settings().maxSessions,
      sessionTtlMs: store.settings().sessionTtlMs,
    });
    provider = new AccountProviderRouter(accounts, {
      robinProvider,
      webAgentProvider: new WebAgentProvider(accounts, {
        sessionTtlMs: store.settings().sessionTtlMs,
        maxSessions: store.settings().maxSessions,
      }),
    });
  }
  const pool = new AccountPool(accounts, {
    settings: () => store.settings(),
    allowFailover,
    allowQuotaFailover,
    allowEmptyResponseFailover,
    allowAutomaticRecovery,
    downgradeBackoffRetries: liveDowngradeBackoffRetries(),
    getDowngradeBackoffRetries: liveDowngradeBackoffRetries,
    downgradeBackoffScheduleMs,
    downgradeBackoffJitter,
    routingAccountIds,
    accountOrder: configuredOrder(),
    isAccountClearing: (id) => activeClearAccounts.has(id),
    onFailover: () => auditEvent("request.failover"),
    onCapacityChange: () => admission?.pump(),
  });
  // ---- active turn slot + deferred session invalidation (single source of truth) ----
  // Three sites share this accounting: the AdmissionQueue grant (admission-queue
  // #createGrant), the inline /v1 turn (execute) and committed native media
  // (executeCommittedNativeMedia). Keep it in one place: the deferred
  // provider-session invalidation must only flush once the last accepted turn has
  // finished, and `admission.pump()` must run after the slot is free.
  const acquireTurnSlot = () => {
    active++;
  };
  // `pump: false` is for the queue grant, whose release() pumps after decActive()
  // and after the per-account slot reservation has been released.
  const releaseTurnSlot = ({ pump = true } = {}) => {
    active--;
    if (!active && settingsInvalidationPending) {
      settingsInvalidationPending = false;
      provider.sessions?.clear();
    }
    if (pump) admission.pump();
  };
  // Admin mutations that change credentials or routing either clear provider
  // sessions now or wait for the last accepted turn to finish.
  const invalidateProviderSessions = () => {
    if (active) settingsInvalidationPending = true;
    else provider.sessions?.clear();
  };
  admission = new AdmissionQueue({
    queueWaitMs: liveQueueWaitMs(),
    maxPending: liveQueueMaxPending(),
    getQueueWaitMs: liveQueueWaitMs,
    getMaxPending: liveQueueMaxPending,
    maxQueuedBytes: maxQueuedRawBytes,
    maxTotalSockets,
    getActive: () => active,
    incActive: acquireTurnSlot,
    decActive: () => releaseTurnSlot({ pump: false }),
    getMaxConcurrent: () => store.settings().maxConcurrent,
    getUnavailableError: (model, hint) => pool.unavailableError(model, { ...hint, publishedModel: model }),
    tryReserveAccount: (model, selectionHint) => pool.reserveSlot(model, selectionHint, { publishedModel: model, excludeClearing: protocol.canonicalModel(model) !== "gemini-auto" }),
  });
  const quotaRefreshJobs = new QuotaRefreshJobs(accounts, {
    onComplete: job => auditEvent('quota.batch.' + job.status, job.id),
  });
  const configuredAdminOrigin = adminOrigin ? new URL(adminOrigin) : null;
  const security = new Security(store, { secureCookies });
  const resumption = new RequestResumption({ maxEntries: Math.min(64, store.settings().maxSessions) });
  const nativeDiagnostic = new NativeDiagnostic(store.directory);
  const effectiveSettings = () => ({
    ...store.settings(),
    queueWaitMs: liveQueueWaitMs(),
    queueMaxPending: liveQueueMaxPending(),
    downgradeBackoffRetries: liveDowngradeBackoffRetries(),
    ...(server.listening
      ? { port: server.address().port, host: server.address().address }
      : {}),
  });
  const ready = () =>
    !closing &&
    !!store.data.profile &&
    (pool.available().length > 0 ||
      (admission.enabled() && admission.canAcceptMore(0) && pool.hasEligibleAccount("gemini-neon")));
  const availability = () => {
    const eligible = pool.available("gemini-neon");
    const verified = eligible.filter(
      (a) => a.modelStates?.["gemini-neon"]?.state === "verified",
    ).length;
    return {
      defaultModel: "gemini-neon",
      eligibleAccounts: eligible.length,
      verifiedAccounts: verified,
      upstreamVerified: verified > 0,
      automaticModelProbes: false,
      routingPolicy: pool.routingPolicy(),
    };
  };
  // mode/toolProtocol remain legacy compatibility fields. This describes
  // configured capabilities, not the transport used by a specific request.
  const routingCapabilities = {
    transports: ["robin", "web-agent"],
    callerToolProtocols: process.env.GATEWAY_NATIVE_CALLER_TOOLS === "0" ? ["prompt"] : ["native-task", "prompt"],
  };
  const accountOrderView = () => {
    const allowedAccountIds = accounts.list().map(a => a.id).filter(id => pool.deploymentAllows(id));
    const accountIds = pool.routing.ids ?? [];
    return {
      mode: pool.strictOrder ? "strict_order" : "round_robin",
      accountIds, allowedAccountIds,
      missingAccountIds: accountIds.filter(id => !allowedAccountIds.includes(id)),
      source: store.data.accountOrder === undefined ? "deployment" : "admin",
      queueWaitMs: liveQueueWaitMs(),
    };
  };
  const recoveryFlags = () => ({
    generalFailoverDisabled: pool.strictOrder || !allowFailover,
    quotaFailoverEnabled: pool.strictOrder
      ? (allowFailover || pool.allowQuotaFailover || pool.allowAutomaticRecovery) : pool.allowQuotaFailover,
    emptyResponseFailoverEnabled: !pool.strictOrder && pool.allowEmptyResponseFailover,
    automaticRecoveryEnabled: !pool.strictOrder && pool.allowAutomaticRecovery,
  });
  const overview = () => {
    const times = requests.map((r) => r.durationMs).sort((a, b) => a - b),
      quantile = (p) =>
        times.length
          ? times[Math.min(times.length - 1, Math.floor(times.length * p))]
          : 0;
    return {
      version: PACKAGE_VERSION,
      uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
      mode: "native-direct",
      toolProtocol: "prompt",
      routingCapabilities,
      ...recoveryFlags(),
      requestResumption: { enabled: allowAutomaticRecovery, ...resumption.snapshot() },
      trafficShaping: {
        queueEnabled: admission.enabled(),
        downgradeBackoffRetries: pool.downgradeBackoffRetries,
        ...admission.snapshot(),
      },
      prefixCache: {
        ...continuationCache.snapshot({ enabled: store.settings().prefixCacheEnabled === true }),
        autoCleanup: conversationAutoCleanup.snapshot(),
      },
      quotaRefresh: quotaRefreshJobs.summary(),
      ready: ready(),
      availability: availability(),
      metrics: {
        requests: totalRequests,
        errors: totalErrors,
        active,
        queued: admission.size,
        successRate: totalRequests
          ? Math.round((100 * (totalRequests - totalErrors)) / totalRequests)
          : 100,
        p50Ms: quantile(0.5),
        p95Ms: quantile(0.95),
      },
      accounts: pool.snapshotAccounts(),
      sessions: pool.listSessions(),
      failovers: [...pool.failovers],
      requests: [...requests],
      audit: [...audit],
      models: protocol.NATIVE_MODELS,
      modelTelemetry: pool.modelTelemetry(),
      settings: effectiveSettings(),
      keyCount: store.listKeys().filter((k) => !k.revokedAt).length,
    };
  };
  function assertPromptByteLimit(body) {
    const promptLimit = store.settings().maxPromptBytes;
    if (
      Number.isSafeInteger(promptLimit) &&
      promptLimit > 0 &&
      Number.isInteger(body?.__promptBytes) &&
      body.__promptBytes > promptLimit
    ) {
      throw fault("PROMPT_SIZE_LIMIT", 413);
    }
  }
  const normalizeGatewayBody = (route, body, settings) => {
    const maxImages = effectiveMaxImages(settings);
    const shared = {
      maxImages,
      nativeSearchMaxPromptBytes: effectiveNativeSearchMaxPromptBytes,
      ...(effectiveToolLimits !== undefined ? { toolLimits: effectiveToolLimits } : {}),
    };
    return route === "responses"
      ? protocol.normalizeResponsesRequest(body, { ...shared, includePrompts: false }).body
      : protocol.normalizeChatRequest(body, shared);
  };
  async function execute(
    req,
    res,
    body,
    { owner, route, playground = false, mcp = false, accountTestId = null, canonical: preNormalized = null, identity: preIdentity = null, admissionGrant = null, continuationPlan: preContinuationPlan = null } = {},
  ) {
    let grant = admissionGrant;
    const routing = grant?.reservation?.routing ?? pool.routing;
    const releaseGrant = () => {
      if (!grant) return;
      const g = grant;
      grant = null;
      g.release();
    };
    if (req.aborted || res.destroyed) {
      releaseGrant();
      return;
    }
    let settings, canonical, outputStreaming;
    try {
      // A conversation can grow past the point where the upstream finishes the turn at all.
      // Rejecting it up front turns a 70-200 s dead wait into an immediate, explicit answer.
      // Disabled by default (0).
      assertPromptByteLimit(body);
      settings = store.settings();
      if (!grant && active >= settings.maxConcurrent) throw fault("GATEWAY_BUSY", 429);
      canonical = preNormalized ?? normalizeGatewayBody(route, body, settings);
      if (settings.allowRemoteImages !== true && canonical.messages.some(message =>
        Array.isArray(message.content) && message.content.some(part =>
          part.type === "image_url" && /^https?:/i.test(part.image_url.url))))
        throw fault("REMOTE_IMAGES_DISABLED", 403);
      if (canonical.native_youtube && settings.nativeYoutubeEnabled !== true)
        throw fault("NATIVE_YOUTUBE_DISABLED", 403);
      outputStreaming = !playground && body.stream === true;
    } catch (preError) {
      releaseGrant();
      throw preError;
    }
    let queueWaitMsValue = grant?.queueWaitMs ?? 0;
    const deadlineMs = settings.timeoutMs + 1000;
    const deadlineAt = Date.now() + deadlineMs;
    let hardDestroyTimer = null;
    const controller = new AbortController(),
      timer = setTimeout(() => {
        controller.abort(fault('REQUEST_DEADLINE', 504));
        if (res.headersSent && !res.destroyed && !res.writableEnded) {
          // Give delivery.interrupt() a short window to flush a clean SSE termination
          // frame (e.g. finish_reason: "tool_calls" + [DONE]); destroy immediately only
          // if the client socket is already backpressured, or after a 2s fallback.
          if (res.writableNeedDrain) {
            res.destroy?.();
          } else {
            hardDestroyTimer = setTimeout(() => {
              if (!res.destroyed && !res.writableEnded) res.destroy?.();
            }, 2000);
            hardDestroyTimer.unref?.();
          }
        }
      }, deadlineMs);
    timer.unref();
    controllers.add(controller);
    const requestTimings = createRequestTimings();
    const delivery = createResponseDelivery(res, { route, stream: outputStreaming, model: canonical.model,
      thinkingLevel: canonical.thinking_level, reasoningEffort: canonical.reasoning_effort ?? canonical.reasoning?.effort,
      ignoredTokenParameters: ['max_tokens', 'max_completion_tokens'].filter(key => canonical[key] !== undefined),
      includeUsage: body.stream_options?.include_usage === true, parallelToolCalls: canonical.parallel_tool_calls ?? true,
      responseToolIdentities: canonical[RESPONSE_TOOL_IDENTITIES],
      promptChars: canonical[CANONICAL_PROMPT_CHARS] ?? 0, imageCount: canonical[CANONICAL_IMAGE_COUNT] ?? 0,
      deferEmptyStart: !playground && !accountTestId && !canonical.native_search && !canonical.native_youtube,
      signal: controller.signal, writeTimeoutMs: Math.min(settings.timeoutMs, 30000),
      keepaliveHeadersDelayMs: route === 'chat' ? keepaliveHeadersDelayMs : 0,
      onFirstPublishedText: () => observeNative(requestTimings, 'markFirstPublishedText') });
    let resolveInFlight;
    const inFlightPromise = new Promise((r) => { resolveInFlight = r; });
    inFlightTasks.add(inFlightPromise);
    if (!grant) acquireTurnSlot();
    totalRequests++;
    const id = "req_" + crypto.randomUUID(),
      at = Date.now();
    let accountId = null,
      status = 200,
      errorCode = null,
      toolCalls = 0,
      continued = false,
      prefixCacheActive = false,
      nativeEvidence = null,
      nativeResponseRevisions = null,
      previousRequestId = null,
      identity = { sessionId: undefined, source: "generated" },
      description = null,
      providerAttempts = 0;
    let outputIncomplete = false;
    const providerFailures = [];
    // Only bounded protocol labels, never tool arguments, call IDs or user text.
    let attemptTrace = {};
    let prefixCacheHeader = null;
    let prefixCacheBypassReason = null;
    // Web Agent and Native Tasks own different continuation mechanisms. A Robin
    // cursor found during admission is not proof either path used that cursor.
    const robinCacheStatus = () => attemptTrace.providerMode === "web-agent" ||
      attemptTrace.providerMode === "robin-task" ? null : prefixCacheHeader;
    const setPrefixCacheHeaders = () => {
      const cacheStatus = robinCacheStatus();
      if (cacheStatus) res.setHeader("X-Gemini-Prefix-Cache", cacheStatus);
      else res.removeHeader?.("X-Gemini-Prefix-Cache");
      if (cacheStatus === "bypass" && prefixCacheBypassReason) {
        res.setHeader("X-Gemini-Prefix-Cache-Reason", prefixCacheBypassReason);
      } else {
        res.removeHeader?.("X-Gemini-Prefix-Cache-Reason");
      }
    };
    const recordTransport = (mode) => {
      if (mode === "robin" || mode === "robin-task" || mode === "web-agent") attemptTrace.providerMode = mode;
    };
    let diagnostic = null;
    let lease = null;
    let leaseSettled = false;
    let deltaAttemptedOnLease = false;
    let prefixCacheCommitRejection = null;
    const observedTurnConversations = [];
    res.setHeader("X-Request-ID", id);
    res.setHeader("X-Gemini-Provider-Attempts", "0");
    res.setHeader("X-Gemini-Failover-Count", "0");
    if (queueWaitMsValue > 0) res.setHeader("X-Gemini-Queue-Wait-Ms", String(queueWaitMsValue));
    const disconnect = () => {
      if (!res.writableEnded) controller.abort(fault('CLIENT_DISCONNECTED', 499));
    };
    req.once("aborted", disconnect);
    res.once("close", disconnect);
    if (req.aborted || res.destroyed) disconnect();
    try {
      const publicRequest = !accountTestId && !playground;
      identity = publicRequest ? (preIdentity ?? resolveSessionIdentity(req.headers, canonical)) : { sessionId: undefined, source: "admin" };
      const sid = identity.sessionId;
      description = describeRequest(canonical);
      if (publicRequest && canonical.model === 'gemini-neon' && !canonical.native_search && !canonical.native_youtube)
        diagnostic = nativeDiagnostic.claim(id);
      prefixCacheActive = publicRequest && !mcp && settings.prefixCacheEnabled === true;
      const isNonTemporaryTurn = canonical.model !== "gemini-auto" || canonical.native_youtube;
      const requestGuard = continuationCache.captureGuard(owner, null);
      const cachePartition = sid || "";
      const continuationPlan = prefixCacheActive
        ? (preContinuationPlan ?? buildContinuationPlan(canonical))
        : null;
      const autoRoute = provider.autoRouteFor?.(canonical);
      const providerSelectionHint = publicRequest
        ? (provider.selectionHintFor?.(owner, canonical, identity.sessionId) ?? null)
        : null;
      const boundAccountId = providerSelectionHint?.preferredAccountId ??
        (routing.strict && continuationPlan?.canHit
          ? continuationCache.peekAccountId(owner, cachePartition, continuationPlan.prefixHash)
          : null);
      if (grant?.reservation?.boundAccountId && grant.reservation.boundAccountId !== boundAccountId) {
        // A queued one-shot task expired or was consumed before dispatch.
        // Do not silently replay it through a different provider/account.
        throw fault("SESSION_ACCOUNT_UNAVAILABLE", 503);
      }
      let winningUsedDelta = false;
      let winningSavedWireBytes = 0;
      let winningSeedGuard = null;
      let winningShouldSeed = false;
      if (prefixCacheActive) {
        if (!continuationPlan?.eligible) {
          prefixCacheHeader = "bypass";
          prefixCacheBypassReason = continuationPlan?.bypassReason ?? null;
        } else if (continuationPlan.canHit) {
          const availableAccountIds = grant?.reservation?.accountId
            ? new Set([grant.reservation.accountId])
            : new Set(pool.available(canonical.model, autoRoute, { boundAccountId, routing, publishedModel: canonical.model, excludeClearing: isNonTemporaryTurn }).map((a) => a.id));
          lease = continuationCache.acquireLease({
            owner,
            partition: cachePartition,
            prefixHash: continuationPlan.prefixHash,
            availableAccountIds,
          });
          prefixCacheHeader = lease ? "hit" : "miss";
        } else {
          prefixCacheHeader = "seed";
        }
      }
      const turn = async (acc, context) => {
        if (isNonTemporaryTurn && activeClearAccounts.has(acc)) {
          throw fault("ACCOUNT_CLEAR_IN_PROGRESS", 503);
        }
        // A fresh attempt inherits nothing from a discarded short fragment.
        if (providerAttempts > 0) delivery.discard();
        accountId = acc;
        providerAttempts++;
        const trace = attemptTrace = {};
        try { recordTransport(provider.modeFor?.(acc, canonical)); } catch { /* Diagnostics never gate routing. */ }
        let attemptDiagnostic = null;
        try { attemptDiagnostic = diagnostic?.attempt(); } catch {}
        const canUseDelta = Boolean(
          lease &&
          !leaseSettled &&
          lease.isCurrent() &&
          !deltaAttemptedOnLease &&
          acc === lease.accountId &&
          trace.providerMode !== "web-agent" &&
          !context.recoveryCode &&
          !context.recoveryReason,
        );
        if (lease && !leaseSettled && !deltaAttemptedOnLease && acc !== lease.accountId) {
          lease.releaseWithoutCommit();
          leaseSettled = true;
          lease = null;
          if (prefixCacheHeader === "hit") prefixCacheHeader = "miss";
        }
        // If a prior delta attempt failed via pool failover (e.g. quota/transient),
        // this retry runs Full Replay, so clear provisional "hit" header.
        if (!canUseDelta && prefixCacheHeader === "hit") {
          prefixCacheHeader = "miss";
        }
        if (!res.headersSent) {
          res.setHeader("X-Gemini-Provider-Attempts", String(providerAttempts));
          res.setHeader("X-Gemini-Failover-Count", String(providerAttempts - 1));
          if (context.responseSessionId) res.setHeader('X-Session-ID', context.responseSessionId);
          if (context.failoverReason) res.setHeader("X-Gemini-Failover-Reason", context.failoverReason);
          if (providerFailures.length) res.setHeader('X-Gemini-Recovery-Errors', [...new Set(providerFailures.map(f => f.code))].join(','));
          setPrefixCacheHeaders();
        }
        let attemptTiming = null;
        try { attemptTiming = requestTimings.startAttempt(); } catch {}
        const includeThoughts = Boolean(
          chatStreamThoughts &&
          route === "chat" &&
          !playground &&
          !mcp &&
          !accountTestId &&
          !canonical.native_search &&
          !canonical.native_youtube,
        );
        const baseTurnOptions = {
          ...context,
          onTaskPhase(phase) {
            if (!["start", "resume", "writing", "queued", "handoff", "finish", "fallback"].includes(phase)) return;
            trace.taskPhase = phase;
            trace.providerMode = phase === "fallback" ? "robin" : "robin-task";
            if (!res.headersSent) setPrefixCacheHeaders();
            if (phase === "resume") trace.taskResumeAttempted = true;
            if (phase === "writing" || phase === "queued") trace.taskResultQueued = phase === "queued";
          },
          timeoutMs: settings.timeoutMs,
          preNormalized: true,
          nativeSearchMaxPromptBytes: effectiveNativeSearchMaxPromptBytes,
          ...(effectiveToolLimits !== undefined ? { toolLimits: effectiveToolLimits } : {}),
          incrementalOutput: true,
          includeThoughts,
          deferToolCalls: true,
          outputMode: outputStreaming ? 'stream' : 'buffered',
          getOutputCommitState: delivery.outputCommitState,
          ...(attemptTiming ? { timing: attemptTiming } : {}),
          ...(attemptDiagnostic ? { nativeDiagnostic: attemptDiagnostic } : {}),
        };
        const attemptSeedGuard = {
          ...requestGuard,
          accountEpoch: continuationCache.captureGuard(owner, acc).accountEpoch,
        };
        const shouldCaptureSeed = Boolean(
          prefixCacheActive &&
          trace.providerMode !== "web-agent" &&
          continuationPlan?.canSeed &&
          !context.recoveryCode,
        );
        try {
          const dispatch = async (wireOptions) => {
            const ordinary = Boolean(isNonTemporaryTurn && !canonical.native_search &&
              (canonical.native_youtube || !temporaryChatForAccountModel(accounts.record?.(acc), canonical.model)));
            const needsClearGuard = isNonTemporaryTurn || trace.providerMode === "web-agent";
            // Web Agent may be operating in saved-chat mode even for Auto. Never race a manual clear.
            if (needsClearGuard && activeClearAccounts.has(acc)) throw fault("ACCOUNT_CLEAR_IN_PROGRESS", 503);
            if (needsClearGuard) activeTurnsByAccount.set(acc, (activeTurnsByAccount.get(acc) || 0) + 1);
            const expectedConvId = wireOptions.continuation?.expectedConvId;
            const inFlightConvKey = expectedConvId ? `${acc}:${expectedConvId}` : null;
            if (inFlightConvKey) activeTurnConvIds.add(inFlightConvKey);
            try {
              const result = await provider.runTurn(acc, canonical, event => delivery.accept(event), wireOptions);
              if (ordinary && result?.providerMode !== "web-agent" && result?.providerMode !== "robin-task" && result?.conversationId)
                observedTurnConversations.push({ accountId: acc, conversationId: result.conversationId });
              return result;
            } catch (error) {
              if (ordinary && error?.providerMode !== "web-agent" && error?.providerMode !== "robin-task" && error?.conversationId)
                observedTurnConversations.push({ accountId: acc, conversationId: error.conversationId });
              throw error;
            } finally {
              if (inFlightConvKey) activeTurnConvIds.delete(inFlightConvKey);
              if (needsClearGuard) {
                const next = (activeTurnsByAccount.get(acc) || 0) - 1;
                if (next > 0) activeTurnsByAccount.set(acc, next);
                else activeTurnsByAccount.delete(acc);
              }
            }
          };
          if (canUseDelta) {
            deltaAttemptedOnLease = true;
            const fullWireStr = canonical[CANONICAL_BUILT]?.messages?.[0]?.content ?? "";
            const savedChars = Math.max(0, continuationPlan.fullPromptChars - continuationPlan.deltaPromptChars);
            const savedBytes = Math.max(0, Buffer.byteLength(fullWireStr, "utf8") - Buffer.byteLength(continuationPlan.deltaPrompt ?? "", "utf8"));
            try {
              const deltaResult = await dispatch({
                ...baseTurnOptions,
                wireMessages: continuationPlan.deltaMessages,
                continuation: { bytes: lease.contBytes, expectedConvId: lease.convId },
                captureContinuation: true,
              });
              recordTransport(deltaResult.providerMode);
              winningUsedDelta = robinCacheStatus() === "hit" && deltaResult.continued === true;
              delivery.setCachedPromptChars(winningUsedDelta ? savedChars : 0);
              winningSavedWireBytes = winningUsedDelta ? savedBytes : 0;
              winningShouldSeed = false;
              winningSeedGuard = null;
              observeNative(attemptTiming, 'finish', true);
              return deltaResult;
            } catch (deltaErr) {
              const disposition = delivery.attemptDisposition(deltaErr);
              const canFallbackInPlace =
                !disposition.replayBlocked &&
                !controller.signal.aborted &&
                GATEWAY_PRE_OUTPUT_CONTINUATION_FALLBACK_CODES.has(deltaErr?.code);
              if (robinCacheStatus() === null) lease.releaseWithoutCommit();
              else lease.invalidate();
              leaseSettled = true;
              lease = null;
              if (!canFallbackInPlace) throw deltaErr;
              // Pre-output stale/rejected handle: evict without tainting account health
              // and immediately run Full Replay on the same account slot.
              continuationCache.recordFallback();
              prefixCacheHeader = "fallback";
              delivery.discard();
              if (!res.headersSent) setPrefixCacheHeaders();
              const fallbackResult = await dispatch({
                ...baseTurnOptions,
                captureContinuation: shouldCaptureSeed,
              });
              winningUsedDelta = false;
              winningSavedWireBytes = 0;
              winningShouldSeed = shouldCaptureSeed;
              winningSeedGuard = attemptSeedGuard;
              observeNative(attemptTiming, 'finish', true);
              return fallbackResult;
            }
          }
          winningUsedDelta = false;
          winningSavedWireBytes = 0;
          winningShouldSeed = shouldCaptureSeed;
          winningSeedGuard = attemptSeedGuard;
          delivery.setCachedPromptChars(0);
          const turnResult = await dispatch({
            ...baseTurnOptions,
            captureContinuation: shouldCaptureSeed,
          });
          observeNative(attemptTiming, 'finish', true);
          return turnResult;
        }
        catch (error) {
          observeNative(attemptTiming, 'finish', false);
          // Delivery owns the cross-attempt commit boundary: a held tiny prefix
          // or comment-only SSE keepalive header is still replaceable without splicing output.
          const disposition = delivery.attemptDisposition(error);
          error.responseStarted = disposition.replayBlocked;
          if (disposition.shortOutput) error.shortOutput = true;
          const evidence = safeNativeEvidence(error.nativeEvidence);
          recordTransport(error.providerMode);
          const failure = { ...trace, accountId: acc, status: Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : 502,
            code: errorPayload(error).error.code, ...(evidence ? { nativeEvidence: evidence } : {}) };
          providerFailures.push(failure);
          if (evidence && error.providerMode !== "web-agent" && !(canonical.native_search && failure.code === "MODEL_DOWNGRADE_REJECTED")) try {
            accounts.recordUpstreamError(acc, { at: Date.now(), status: failure.status, code: failure.code,
              model: canonical.model, nativeEvidence: evidence });
          } catch { /* Diagnostic persistence must not replace the provider error. */ }
          throw error;
        }
      };
      const output = accountTestId
        ? await pool.runTest(accountTestId, { model: canonical.model, signal: controller.signal }, turn)
        : await pool.run({
            owner,
            sessionId: sid,
            signal: controller.signal,
            model: canonical.model,
            publishedModel: canonical.model,
            excludeClearing: isNonTemporaryTurn,
            reservation: grant?.reservation ?? null,
            deadlineAt,
            autoRoute,
            preferredAccountId: boundAccountId ?? lease?.accountId ?? null,
            acquireOrderedSlot: routing.strict && liveQueueWaitMs(routing) > 0 ? async selectionHint => {
              const waitMs = liveQueueWaitMs(routing);
              if (waitMs === 0) return null;
              const remaining = deadlineAt - Date.now();
              if (remaining <= 0) throw fault("REQUEST_DEADLINE", 504);
              const next = await admission.acquire({
                model: canonical.model, selectionHint, accountOnly: true, waitMs,
                rawBytes: body.__promptBytes ?? 0, signal: controller.signal, maxWaitMs: remaining,
              });
              queueWaitMsValue += next.queueWaitMs;
              if (queueWaitMsValue > 0 && !res.headersSent) res.setHeader("X-Gemini-Queue-Wait-Ms", String(queueWaitMsValue));
              return next.reservation;
            } : null,
          }, turn);
      if (controller.signal.aborted) throw fault("REQUEST_CANCELLED", 499);
      const result = output.result;
      recordTransport(result.providerMode);
      nativeEvidence = safeNativeEvidence(result.nativeEvidence);
      try {
        if (result.providerMode !== "web-agent") accounts.recordProviderSuccess(accountId, canonical.model, result);
      } catch {
        /* A diagnostic-state write must not fabricate an inference failure. */
      }
      toolCalls = result.calls?.length ?? 0;
      if (Number.isSafeInteger(result.revisionCount) && result.revisionCount >= 0 && result.revisionCount <= 4096) {
        nativeResponseRevisions = result.revisionCount;
        if (!res.headersSent) res.setHeader('X-Gemini-Response-Revisions', String(nativeResponseRevisions));
      }
      continued = !!result.continued;
      if (!res.headersSent) {
        res.setHeader("X-Request-ID", id);
        res.setHeader("X-Session-ID", output.sessionId);
        setPrefixCacheHeaders();
        if (typeof result.providerMode === "string" && /^[a-z0-9-]{1,32}$/.test(result.providerMode)) res.setHeader("X-Gemini-Provider-Mode", result.providerMode);
        if (Number.isSafeInteger(result.resolvedModeCategory)) res.setHeader("X-Native-Mode", String(result.resolvedModeCategory));
        if (result.thinkingLevel !== null && result.thinkingLevel !== undefined) res.setHeader("X-Thinking-Level", String(result.thinkingLevel));
      }
      await delivery.complete(result);
      if (lease && !leaseSettled && robinCacheStatus() === null) {
        lease.releaseWithoutCommit();
        leaseSettled = true;
      }
      if (prefixCacheActive && robinCacheStatus() !== null && continuationPlan?.eligible && !controller.signal.aborted && !outputIncomplete) {
        const rejectCommit = (reason) => {
          prefixCacheCommitRejection = reason;
          continuationCache.recordCommitRejection(reason);
        };
        const nextPrefixHash = continuationPlan?.computeNextPrefixHash({
          role: "assistant",
          content: result.content ?? "",
          tool_calls: result.calls ?? [],
        });
        if (result.continuationHandle && nextPrefixHash && store.settings().prefixCacheEnabled === true) {
          if (winningUsedDelta && lease && !leaseSettled) {
            lease.commit({
              nextPrefixHash,
              nextContBytes: result.continuationHandle.bytes,
              nextConvId: result.continuationHandle.conversationId,
              savedWireBytes: winningSavedWireBytes,
              onReject: rejectCommit,
            });
            leaseSettled = true;
          } else if (winningShouldSeed && winningSeedGuard) {
            continuationCache.commitSeed({
              owner,
              partition: cachePartition,
              accountId,
              nextPrefixHash,
              contBytes: result.continuationHandle.bytes,
              convId: result.continuationHandle.conversationId,
              guard: winningSeedGuard,
              onReject: rejectCommit,
            });
          }
        } else {
          rejectCommit(store.settings().prefixCacheEnabled !== true ? "disabled" : !winningUsedDelta && !winningShouldSeed ? "seed_not_armed" : !result.continuationHandle ? result.continuationHandleRejection ?? "no_handle" : "no_next_hash");
          if (lease && !leaseSettled) {
          // A separate transport never consumed this Robin conversation head.
          if (robinCacheStatus() === null) lease.releaseWithoutCommit();
          else lease.invalidate();
          leaseSettled = true;
          }
        }
      }
    } catch (error) {
      if (controller.signal.reason?.code === 'REQUEST_DEADLINE') {
        error = Object.assign(fault('NATIVE_TURN_TIMEOUT', 504), { nativeEvidence: error.nativeEvidence });
      } else if (controller.signal.reason?.code === 'SERVER_SHUTDOWN') {
        error = Object.assign(fault('SERVER_SHUTDOWN', 503), { nativeEvidence: error.nativeEvidence });
        if (!res.headersSent) res.setHeader('Retry-After', '2');
      }
      status =
        Number.isInteger(error.status) &&
        error.status >= 400 &&
        error.status <= 599
          ? error.status
          : 502;
      errorCode = errorPayload(error).error.code;
      previousRequestId = errorPayload(error).error.previous_request_id ?? null;
      // Report the actual failure. Retrying never requires a local allowance.
      nativeEvidence = safeNativeEvidence(error.nativeEvidence);
      toolCalls = delivery.callCount;
      totalErrors++;
      // Internal attempts have finished. Do not turn an empty failed operation into
      // a retryable 5xx, empty success, fabricated token limit, or model-written reply.
      if (!playground && !accountTestId && !canonical.native_search && !canonical.native_youtube && providerAttempts > 0 &&
          NO_OUTPUT_FAILURES.has(error.code) &&
          !(error.providerMode === 'web-agent' && error.code === 'NATIVE_CONNECTION_FAILED') &&
          !delivery.hasContent &&
          !error.partialResult?.content?.length && !error.partialResult?.calls?.length &&
          !res.destroyed && !res.writableEnded &&
          controller.signal.reason?.code !== 'CLIENT_DISCONNECTED') {
        // Codex treats HTTP422 as a reconnectable Responses stream failure;
        // its terminal HTTP400 path is required. Keep server_error + upstream cause.
        const terminalStatus = route === 'responses' ? 400 : 422;
        const terminal = Object.assign(fault('GENERATION_FAILED', terminalStatus), {
          terminalNoOutput: true, upstreamCode: errorCode, upstreamStatus: status, nativeEvidence,
        });
        if (!res.headersSent) {
          status = terminalStatus; errorCode = terminal.code; outputIncomplete = true; res.incomplete = true;
          res.setHeader('X-Should-Retry', 'false');
          throw terminal;
        }
        if (delivery.keepaliveOnlyHeaders) {
          error = terminal;
          errorCode = terminal.code;
        }
      }
      let interrupted = false;
      try {
        interrupted = await delivery.interrupt(error);
      } catch (interruptError) {
        error = interruptError;
        status = Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : 502;
        errorCode = errorPayload(error).error.code;
      }
      if (interrupted) { status = 200; outputIncomplete = true; return; }
      if (res.headersSent) status = res.statusCode;
      throw error;
    } finally {
      if (lease && !leaseSettled) {
        if (deltaAttemptedOnLease) lease.invalidate();
        else lease.releaseWithoutCommit();
        leaseSettled = true;
      }
      let enqueuedRetired = false;
      for (const item of observedTurnConversations) {
        if (
          item.accountId &&
          item.conversationId &&
          !continuationCache.hasActiveConversation(item.accountId, item.conversationId) &&
          !activeTurnConvIds.has(`${item.accountId}:${item.conversationId}`)
        ) {
          if (conversationAutoCleanup.enqueue(item.accountId, item.conversationId)) {
            enqueuedRetired = true;
          }
        }
      }
      if (!closing && (enqueuedRetired || (!accountTestId && !playground && !mcp))) {
        void conversationAutoCleanup.triggerSweep({ getAccessToken: getAccountAccessToken });
      }
      observeNative(diagnostic, 'finish', { status, errorCode, providerAttempts });
      if (grant) {
        releaseGrant();
      } else {
        releaseTurnSlot();
      }
      controllers.delete(controller);
      clearTimeout(timer);
      if (hardDestroyTimer !== null) clearTimeout(hardDestroyTimer);
      req.off("aborted", disconnect);
      res.off("close", disconnect);
      delivery.close();
      const timings = requestTimings.snapshot();
      const cacheStatus = robinCacheStatus();
      continuationCache.recordLookupResult(cacheStatus, continued);
      requests.unshift({
        id,
        at,
        path: accountTestId ? "/admin/api/accounts/test" : playground
          ? "/admin/api/playground"
          : mcp ? "/mcp"
          : `/v1/${route === "responses" ? "responses" : "chat/completions"}`,
        model: canonical.model ?? "gemini-neon",
        accountId,
        status,
        durationMs: timings.totalMs,
        ...(queueWaitMsValue > 0 ? { queueWaitMs: queueWaitMsValue } : {}),
        timings,
        errorCode,
        ...(controller.signal.aborted ? { cancellationSource: controller.signal.reason?.code === 'REQUEST_DEADLINE' ? 'request_deadline'
          : controller.signal.reason?.code === 'SERVER_SHUTDOWN' ? 'server_shutdown' : 'client_disconnect' } : {}),
        ...(previousRequestId ? { previousRequestId } : {}),
        toolCalls,
        continued,
        ...attemptTrace,
        ...(cacheStatus ? { prefixCacheStatus: cacheStatus } : !prefixCacheActive && attemptTrace.providerMode !== "web-agent" && attemptTrace.providerMode !== "robin-task" ? { prefixCacheStatus: "disabled" } : {}),
        ...(cacheStatus === "bypass" && prefixCacheBypassReason ? { prefixCacheBypassReason } : {}),
        ...(prefixCacheCommitRejection ? { prefixCacheCommitRejection } : {}),
        sessionSource: identity.source,
        providerAttempts,
        providerFailures,
        ...(outputIncomplete ? { outputIncomplete: true } : {}),
        ...(nativeResponseRevisions !== null ? { nativeResponseRevisions } : {}),
        ...(description ? { promptBytes: description.promptBytes, inputMessages: description.messageCount,
          declaredTools: description.toolCount, imageCount: description.imageCount } : {}),
        ...(nativeEvidence ? { nativeEvidence } : {}),
      });
      requests.length = Math.min(200, requests.length);
      inFlightTasks.delete(inFlightPromise);
      resolveInFlight();
    }
  }
  function awaitWithAbort(promise, signal) {
    if (!signal) return promise;
    if (signal.aborted) {
      promise.catch(() => {});
      return Promise.reject(signal.reason || fault("REQUEST_CANCELLED", 499));
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        reject(signal.reason || fault("REQUEST_CANCELLED", 499));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (err) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  }
  async function executeCommittedNativeMedia(
    req,
    res,
    {
      owner = "api",
      mcp = false,
      signal: outerSignal = null,
      httpPath,
      mediaLabel = "media",
      model,
      routingModel,
      excludeConfirmedFree = false,
      requireConfirmedHighResImageTier = false,
      preferTierOrder = undefined,
      imageCount = 0,
      runAccount,
    },
  ) {
    if (closing) throw fault("SERVER_SHUTDOWN", 503);
    const settings = store.settings();
    if (active >= settings.maxConcurrent) throw fault("GATEWAY_BUSY", 429);

    acquireTurnSlot();
    totalRequests++;
    let resolveInFlight;
    const inFlightPromise = new Promise((r) => {
      resolveInFlight = r;
    });
    inFlightTasks.add(inFlightPromise);
    const controller = new AbortController();
    controllers.add(controller);
    const deadlineAt = Date.now() + settings.timeoutMs;
    const timer = setTimeout(
      () => controller.abort(fault("NATIVE_TURN_TIMEOUT", 504)),
      settings.timeoutMs,
    );
    const onOuterAbort = () => controller.abort(outerSignal.reason || fault("REQUEST_CANCELLED", 499));
    if (outerSignal) {
      if (outerSignal.aborted) onOuterAbort();
      else outerSignal.addEventListener("abort", onOuterAbort, { once: true });
    }
    const disconnect = () => {
      if (!res.writableEnded) controller.abort(fault("CLIENT_DISCONNECTED", 499));
    };
    req.once("aborted", disconnect);
    res.once("close", disconnect);
    if (req.aborted || res.destroyed) disconnect();

    const id = "req_" + crypto.randomUUID().replace(/-/g, "");
    const at = Date.now();
    let accountId = null;
    let status = 200;
    let errorCode = null;
    let providerAttempts = 0;
    let generationCommitted = false;
    let lastDiagnostics = null;
    const onGenerationCommitted = () => {
      generationCommitted = true;
    };
    if (!mcp && !res.headersSent) {
      res.setHeader("X-Request-ID", id);
    }

    try {
      const output = await pool.run(
        {
          owner,
          signal: controller.signal,
          model: routingModel,
          deadlineAt,
          ...(excludeConfirmedFree ? { excludeConfirmedFree: true } : {}),
          ...(requireConfirmedHighResImageTier ? { requireConfirmedHighResImageTier: true } : {}),
          ...(preferTierOrder !== undefined ? { preferTierOrder } : {}),
        },
        async (acc, { skipImageUpscale = false }) => {
          accountId = acc;
          providerAttempts++;
          let attemptCommitted = false;
          const onAttemptCommitted = () => {
            attemptCommitted = true;
            onGenerationCommitted();
          };
          const attemptDiagnostics = createMediaDiagnostics();
          lastDiagnostics = attemptDiagnostics;
          attemptDiagnostics.setPhase("auth");
          try {
            const accessToken = await awaitWithAbort(
              accounts.getValidAccessToken(acc),
              controller.signal,
            );
            return await runAccount({
              acc,
              skipImageUpscale,
              accessToken,
              signal: controller.signal,
              deadlineAt,
              onGenerationCommitted: onAttemptCommitted,
              diagnostics: attemptDiagnostics,
            });
          } catch (attemptErr) {
            if (attemptErr?.code === "NATIVE_QUOTA_EXHAUSTED" && attemptErr?.generationCommitted === false) {
              generationCommitted = false;
              attemptCommitted = false;
            } else if ((attemptCommitted || generationCommitted) && attemptErr && typeof attemptErr === "object") {
              generationCommitted = true;
              attemptErr.generationCommitted = true;
            }
            if (attemptErr && typeof attemptErr === "object" && !attemptErr.mediaDiagnostics) {
              attemptErr.mediaDiagnostics = attemptDiagnostics.snapshot();
            }
            throw attemptErr;
          }
        },
      );
      // If the runner already produced a complete result (e.g. optional cover timed out
      // right as the overall deadline elapsed), deliver it unless the client disconnected,
      // the server is shutting down, or an outer caller explicitly cancelled.
      if (controller.signal.aborted) {
        const reasonCode = controller.signal.reason?.code;
        if (
          reasonCode === "CLIENT_DISCONNECTED" ||
          reasonCode === "SERVER_SHUTDOWN" ||
          outerSignal?.aborted
        ) {
          const cancelErr = fault(reasonCode || "REQUEST_CANCELLED", reasonCode === "SERVER_SHUTDOWN" ? 503 : 499);
          if (generationCommitted) cancelErr.generationCommitted = true;
          throw cancelErr;
        }
      }
      return output.result;
    } catch (error) {
      if (error?.generationCommitted === true) {
        generationCommitted = true;
      }
      const diagSnapshot = error?.mediaDiagnostics || lastDiagnostics?.snapshot?.() || null;
      if (diagSnapshot && generationCommitted) {
        diagSnapshot.generationCommitted = true;
      }
      if (controller.signal.reason?.code === "NATIVE_TURN_TIMEOUT") {
        const genericCancelOrTimeout =
          !error?.code ||
          error.code === "REQUEST_CANCELLED" ||
          error.code === "NATIVE_IMAGE_UPLOAD_CANCELLED" ||
          error.code === "NATIVE_TRANSPORT_TIMEOUT" ||
          error.code === "NATIVE_TURN_TIMEOUT";
        if (genericCancelOrTimeout) {
          const timeoutErr = fault("NATIVE_TURN_TIMEOUT", 504);
          timeoutErr.publicMessage = error?.publicMessage || formatMediaTimeoutMessage(mediaLabel, diagSnapshot);
          if (diagSnapshot) timeoutErr.mediaDiagnostics = diagSnapshot;
          error = timeoutErr;
        }
      } else if (controller.signal.reason?.code === "SERVER_SHUTDOWN") {
        error = fault("SERVER_SHUTDOWN", 503);
      }
      if (generationCommitted && error && typeof error === "object") {
        error.generationCommitted = true;
      }
      status =
        Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599
          ? error.status
          : 502;
      errorCode = errorPayload(error).error.code;
      totalErrors++;
      throw error;
    } finally {
      releaseTurnSlot();
      controllers.delete(controller);
      clearTimeout(timer);
      if (outerSignal) outerSignal.removeEventListener("abort", onOuterAbort);
      req.off("aborted", disconnect);
      res.off("close", disconnect);
      const finalDiag = lastDiagnostics?.snapshot?.() || null;
      if (finalDiag && generationCommitted) finalDiag.generationCommitted = true;
      requests.unshift({
        id,
        at,
        path: mcp ? "/mcp" : httpPath,
        model,
        accountId,
        status,
        durationMs: Math.max(0, Date.now() - at),
        errorCode,
        ...(controller.signal.aborted
          ? {
              cancellationSource:
                controller.signal.reason?.code === "NATIVE_TURN_TIMEOUT"
                  ? "request_deadline"
                  : controller.signal.reason?.code === "SERVER_SHUTDOWN"
                    ? "server_shutdown"
                    : "client_disconnect",
            }
          : {}),
        providerAttempts,
        imageCount,
        ...(finalDiag ? { mediaDiagnostics: finalDiag } : {}),
      });
      requests.length = Math.min(200, requests.length);
      inFlightTasks.delete(inFlightPromise);
      resolveInFlight();
    }
  }
  async function executeImageGeneration(
    req,
    res,
    body,
    { owner = "api", mcp = false, signal: outerSignal = null, normalized: preNormalized = null } = {},
  ) {
    if (closing) throw fault("SERVER_SHUTDOWN", 503);
    const settings = store.settings();
    if (!preNormalized && body) assertPromptByteLimit(body);
    const maxPromptBytes = settings.maxPromptBytes > 0
      ? Math.min(settings.maxPromptBytes, MAX_IMAGE_GEN_PROMPT_BYTES)
      : MAX_IMAGE_GEN_PROMPT_BYTES;
    const normalized = preNormalized ?? normalizeImageGenerationRequest(body, {
      maxPromptBytes,
      maxReferenceImages: effectiveImageGenMaxRefs(settings),
    });
    const qualityRouting = resolveImageQualityRouting(normalized.quality);
    return await executeCommittedNativeMedia(req, res, {
      owner,
      mcp,
      signal: outerSignal,
      httpPath: "/v1/images/generations",
      mediaLabel: "image",
      model: normalized.model,
      routingModel: normalized.modelSpec.routingModel,
      requireConfirmedHighResImageTier: qualityRouting.requireConfirmedHighResImageTier,
      preferTierOrder: qualityRouting.preferTierOrder,
      imageCount: normalized.images.length,
      runAccount: ({ acc, skipImageUpscale, accessToken, signal, deadlineAt, onGenerationCommitted, diagnostics }) =>
        runNativeImageGeneration(accessToken, skipImageUpscale ? { ...normalized, quality: 'standard' } : normalized, {
          signal,
          deadlineAt,
          timeoutMs: Math.max(1000, deadlineAt - Date.now()),
          accountId: acc,
          blobCache: provider.blobCache ?? null,
          refreshAccessToken: () =>
            awaitWithAbort(accounts.getValidAccessToken(acc, { forceRefresh: true }), signal),
          ...(uploadImages ? { uploadImages } : {}),
          openTurn,
          downloadImage: downloadGeneratedImage,
          onGenerationCommitted,
          diagnostics,
        }),
    });
  }
  async function executeMusicGeneration(
    req,
    res,
    body,
    { owner = "api", mcp = false, signal: outerSignal = null, normalized: preNormalized = null, maxBytes } = {},
  ) {
    if (closing) throw fault("SERVER_SHUTDOWN", 503);
    const settings = store.settings();
    if (!preNormalized && body) assertPromptByteLimit(body);
    const maxPromptBytes = settings.maxPromptBytes > 0
      ? Math.min(settings.maxPromptBytes, MAX_MUSIC_GEN_PROMPT_BYTES)
      : MAX_MUSIC_GEN_PROMPT_BYTES;
    const normalized = preNormalized ?? normalizeMusicGenerationRequest(body, { maxPromptBytes });
    return await executeCommittedNativeMedia(req, res, {
      owner,
      mcp,
      signal: outerSignal,
      httpPath: "/v1/music/generations",
      mediaLabel: "music",
      model: normalized.model,
      routingModel: normalized.modelSpec.routingModel,
      preferTierOrder: "lowest_first",
      imageCount: 0,
      runAccount: ({ acc, accessToken, signal, deadlineAt, onGenerationCommitted, diagnostics }) =>
        runNativeMusicGeneration(accessToken, normalized, {
          signal,
          deadlineAt,
          timeoutMs: Math.max(1000, deadlineAt - Date.now()),
          ...(maxBytes !== undefined ? { maxBytes } : {}),
          refreshAccessToken: () =>
            awaitWithAbort(accounts.getValidAccessToken(acc, { forceRefresh: true }), signal),
          openTurn,
          downloadMusic: downloadGeneratedMusic,
          downloadCover: downloadGeneratedImage,
          onGenerationCommitted,
          diagnostics,
        }),
    });
  }
  async function executeVideoGeneration(
    req,
    res,
    body,
    { owner = "api", mcp = false, signal: outerSignal = null, normalized: preNormalized = null, maxBytes } = {},
  ) {
    if (closing) throw fault("SERVER_SHUTDOWN", 503);
    const settings = store.settings();
    if (!preNormalized && body) assertPromptByteLimit(body);
    const maxPromptBytes = settings.maxPromptBytes > 0
      ? Math.min(settings.maxPromptBytes, MAX_VIDEO_GEN_PROMPT_BYTES)
      : MAX_VIDEO_GEN_PROMPT_BYTES;
    const normalized = preNormalized ?? normalizeVideoGenerationRequest(body, {
      maxPromptBytes,
      maxReferenceImages: effectiveVideoGenMaxRefs(settings),
    });
    return await executeCommittedNativeMedia(req, res, {
      owner,
      mcp,
      signal: outerSignal,
      httpPath: "/v1/videos/generations",
      mediaLabel: "video",
      model: normalized.model,
      routingModel: normalized.modelSpec.routingModel,
      excludeConfirmedFree: true,
      preferTierOrder: "lowest_first",
      imageCount: normalized.images.length,
      runAccount: ({ acc, accessToken, signal, deadlineAt, onGenerationCommitted, diagnostics }) => {
        diagnostics?.setPhase?.("generating");
        return runNativeVideoGeneration(accessToken, normalized, {
          signal,
          deadlineAt,
          timeoutMs: Math.max(1000, deadlineAt - Date.now()),
          ...(videoPollIntervalMs !== undefined ? { pollIntervalMs: videoPollIntervalMs } : {}),
          ...(maxBytes !== undefined ? { maxBytes } : {}),
          refreshAccessToken: () =>
            awaitWithAbort(accounts.getValidAccessToken(acc, { forceRefresh: true }), signal),
          ...(uploadImages ? { uploadImages } : {}),
          openTurn,
          pollTurn: pollVideoTurn,
          downloadVideo: downloadGeneratedVideo,
          downloadThumbnail: downloadGeneratedImage,
          deleteConversation: effectiveDeleteConversation,
          onGenerationCommitted,
        });
      },
    });
  }
  const server = http.createServer(async (req, res) => {
    let reservedBodyBytes = 0;
    let transferredBodyBudget = false;
    const bodyBudget = {
      reserve(n) {
        const limit = Number.isSafeInteger(maxInFlightBodyBytes) && maxInFlightBodyBytes > 0
          ? maxInFlightBodyBytes
          : Math.max(256 * 1024 * 1024, store.settings().maxBodyBytes * 2);
        if (inFlightBodyBytes + n > limit) return false;
        inFlightBodyBytes += n;
        reservedBodyBytes += n;
        return true;
      },
      release() {
        if (!transferredBodyBudget && reservedBodyBytes > 0) {
          inFlightBodyBytes = Math.max(0, inFlightBodyBytes - reservedBodyBytes);
          reservedBodyBytes = 0;
        }
      },
      transfer() {
        if (transferredBodyBudget) return () => {};
        transferredBodyBudget = true;
        let held = reservedBodyBytes;
        reservedBodyBytes = 0;
        return () => {
          if (held > 0) {
            inFlightBodyBytes = Math.max(0, inFlightBodyBytes - held);
            held = 0;
          }
        };
      },
    };
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    try {
      if (!origin) throw fault("STARTING", 503);
      if (hasDuplicateHostHeader(req.rawHeaders))
        throw fault("HOST_REJECTED", 403);
      const parsedHost = parseHostHeader(req.headers.host);
      if (!parsedHost) throw fault("HOST_REJECTED", 403);
      if (
        typeof req.url !== "string" ||
        !req.url.startsWith("/") ||
        req.url.startsWith("//") ||
        req.url.includes("\\") ||
        req.url.includes("#") ||
        /%(?![0-9A-Fa-f]{2})|%00|[\u0000-\u001f\u007f]/.test(req.url)
      )
        throw fault("ENDPOINT_NOT_FOUND", 404);
      const expected = new URL(origin);
      let url;
      try {
        url = new URL(req.url, expected.origin);
      } catch {
        throw fault("ENDPOINT_NOT_FOUND", 404);
      }
      if (url.origin !== expected.origin)
        throw fault("ENDPOINT_NOT_FOUND", 404);
      const defaultPort = expected.protocol === "https:" ? "443" : "80";
      const expectedPort = expected.port || defaultPort;
      const loopbackHosts = ["127.0.0.1", "localhost", "[::1]"];
      const expectedHostname = expected.hostname.toLowerCase();
      const expectedIsLoopbackHttp =
        expected.protocol === "http:" &&
        loopbackHosts.includes(expectedHostname);
      const adminAllowedHostnames = new Set(
        expectedIsLoopbackHttp ? loopbackHosts : [expectedHostname],
      );
      const isPublicHost =
        adminAllowedHostnames.has(parsedHost.hostname) &&
        (parsedHost.port || defaultPort) === expectedPort;
      const originPortSuffix =
        expectedPort === defaultPort ? "" : `:${expectedPort}`;
      const publicAllowedOrigins = new Set(
        expectedIsLoopbackHttp
          ? loopbackHosts.map((h) => `http://${h}${originPortSuffix}`)
          : [expected.origin],
      );
      const adminDefaultPort = configuredAdminOrigin?.protocol === "https:" ? "443" : "80";
      const isAdminHost = configuredAdminOrigin
        ? parsedHost.hostname === configuredAdminOrigin.hostname &&
          (parsedHost.port || adminDefaultPort) === (configuredAdminOrigin.port || adminDefaultPort)
        : isPublicHost;
      const adminAllowedOrigins = configuredAdminOrigin
        ? new Set([configuredAdminOrigin.origin])
        : publicAllowedOrigins;
      const p = url.pathname;
      const isApiRoute = p.startsWith("/v1/") || p === "/mcp";
      const isProbeRoute =
        req.method === "GET" && (p === "/health" || p === "/ready");
      if (isProbeRoute) {
        if (
          !isPublicHost &&
          !isInternalProbeHost(parsedHost, normalizedProbeHosts)
        )
          throw fault("HOST_REJECTED", 403);
      } else if (!isApiRoute) {
        if (!isAdminHost) throw fault("HOST_REJECTED", 403);
      }
      if (req.method === "GET" && p === "/health")
        return json(res, {
          status: "ok",
          version: PACKAGE_VERSION,
          mode: "native-direct",
          toolProtocol: "prompt",
          routingCapabilities,
          liveValidation: !allowFailover && !pool.allowQuotaFailover && !pool.allowEmptyResponseFailover && !pool.allowAutomaticRecovery,
          ...recoveryFlags(),
        });
      if (req.method === "GET" && p === "/ready")
        return json(
          res,
          {
            ready: ready(),
            ...availability(),
            reason: ready()
              ? null
              : closing
                ? "SHUTTING_DOWN"
                : !store.data.profile || accounts.list().length === 0
                  ? "ACCOUNT_OR_PROFILE_REQUIRED"
                  : "NO_ELIGIBLE_ACCOUNTS",
          },
          ready() ? 200 : 503,
        );
      if (req.method === "GET" && (p === "/" || p === "/admin")) {
        res.writeHead(302, { Location: "/admin/" + url.search });
        res.end();
        return;
      }
      if (req.method === "GET" && assets.has(p)) {
        const filename = assets.get(p);
        let bytes;
        try {
          bytes = fs.readFileSync(new URL(filename, uiRoot));
        } catch {
          throw fault("ADMIN_ASSET_UNAVAILABLE", 503);
        }
        res.writeHead(200, {
          "Content-Type": filename.endsWith(".html")
            ? "text/html; charset=utf-8"
            : filename.endsWith(".js")
              ? "text/javascript; charset=utf-8"
              : filename.endsWith(".png")
                ? "image/png"
                : "text/css; charset=utf-8",
        });
        res.end(bytes);
        return;
      }
      if (p.startsWith("/admin/api/")) {
        if (req.method === "POST" && p === "/admin/api/login") {
          security.checkOrigin(req, adminAllowedOrigins);
          const body = await readJson(req, 4096);
          if (req.aborted || res.destroyed) return;
          only(body, ["password"]);
          const login = await security.login(
            body.password,
            req.socket.remoteAddress,
          );
          if (req.aborted || res.destroyed) return;
          res.setHeader("Set-Cookie", security.cookie(login.token));
          auditEvent("admin.login");
          return json(res, { csrf: login.csrf, authRequired: security.adminAuthRequired });
        }
        if (p === "/admin/api/session" && req.method === "GET") {
          let session = security.session(req);
          if (!session && !security.adminAuthRequired) {
            const remote = req.socket.remoteAddress;
            const loopback = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
            const site = req.headers["sec-fetch-site"];
            if (
              !loopback ||
              (req.headers.origin &&
                !adminAllowedOrigins.has(req.headers.origin)) ||
              (site && site === "cross-site")
            )
              throw fault("ORIGIN_REJECTED", 403);
            if (site && !["same-origin", "none"].includes(site)) throw fault("ORIGIN_REJECTED", 403);
            if (!isAdminHost) throw fault("HOST_REJECTED", 403);
            const bootstrap = security.issueSession(remote);
            res.setHeader("Set-Cookie", security.cookie(bootstrap.token));
            session = { csrf: bootstrap.csrf };
          }
          if (!session) throw fault("ADMIN_LOGIN_REQUIRED", 401);
          return json(res, { authenticated: true, csrf: session.csrf, authRequired: security.adminAuthRequired });
        }
        const session = sensitiveMethods.has(req.method)
          ? security.requireMutation(req, adminAllowedOrigins)
          : security.requireAdmin(req);
        if (p === "/admin/api/logout" && req.method === "POST") {
          security.logout(session);
          res.setHeader("Set-Cookie", security.cookie("", { clear: true }));
          auditEvent("admin.logout");
          return json(res, { ok: true });
        }
        if (req.method === 'POST' && p === '/admin/api/updates/check') {
          const input = await readJson(req, 1024);
          if (req.aborted || res.destroyed) return;
          only(input, ['manual']);
          if (input.manual !== undefined && typeof input.manual !== 'boolean') throw fault('INVALID_REQUEST');
          return json(res, await checkUpdates({ manual: input.manual === true }));
        }
        if (req.method === "GET" && p === "/admin/api/overview")
          return json(res, overview());
        if (req.method === "GET" && p === "/admin/api/accounts")
          return json(res, { accounts: pool.snapshotAccounts() });
        if (p === "/admin/api/account-order" && req.method === "GET")
          return json(res, accountOrderView());
        if (p === "/admin/api/account-order" && req.method === "PATCH") {
          const input = await readJson(req, 32 * 1024);
          if (req.aborted || res.destroyed) return;
          const value = normalizeAdminAccountOrder(input);
          const existing = new Set(accounts.list().map(a => a.id));
          for (const id of value.accountIds) {
            if (!existing.has(id)) throw fault("ORDERED_ACCOUNT_MISSING", 409);
            if (!pool.deploymentAllows(id)) throw fault("ORDERED_ACCOUNT_NOT_ALLOWED", 403);
          }
          const before = store.data.accountOrder;
          try {
            store.updateAccountOrder(value);
          } finally {
            // A post-rename durability error can still leave the new state
            // committed. Reflect exactly the state that survived the write.
            if (store.data.accountOrder !== before) {
              pool.setAccountOrder(configuredOrder());
              auditEvent("account-order.updated");
            }
          }
          return json(res, accountOrderView());
        }
        if (req.method === 'POST' && p === '/admin/api/accounts/quota-refresh') {
          const input = await readJson(req, 4096);
          if (req.aborted || res.destroyed) return;
          only(input, ['trigger']);
          const result = quotaRefreshJobs.start(input);
          if (!result.reused) auditEvent('quota.batch.started', result.job.id);
          return json(res, result, 202);
        }
        const quotaJob = p.match(/^\/admin\/api\/accounts\/quota-refresh\/(quota_refresh_[a-f0-9-]{36})$/);
        if (quotaJob && req.method === 'GET') return json(res, { job: quotaRefreshJobs.get(quotaJob[1]) });
        if (req.method === "POST" && p === "/admin/api/accounts/login") {
          const b = await readJson(req, 4096);
          if (req.aborted || res.destroyed) return;
          only(b, ["label", "acceptTerms", "accountId"]);
          const result = await accounts.beginLogin(b.label, {
            acceptTerms: b.acceptTerms === undefined ? false : b.acceptTerms,
            ...(b.accountId !== undefined ? { accountId: b.accountId } : {}),
          });
          auditEvent("account.login.started");
          return json(res, result, 201);
        }
        const flow = p.match(
          /^\/admin\/api\/accounts\/login\/([a-zA-Z0-9-]+)$/,
        );
        if (flow && req.method === "GET")
          return json(res, accounts.flow(flow[1]));
        if (flow && req.method === "DELETE") {
          accounts.cancelFlow(flow[1]);
          auditEvent("account.login.cancelled");
          return json(res, { ok: true });
        }
        const flowCallback = p.match(
          /^\/admin\/api\/accounts\/login\/([a-zA-Z0-9-]+)\/callback$/,
        );
        if (flowCallback && req.method === "POST") {
          const b = await readJson(req, 8192);
          if (req.aborted || res.destroyed) return;
          if (
            !b ||
            typeof b !== "object" ||
            Array.isArray(b) ||
            Object.keys(b).some((k) => k !== "callbackUrl")
          ) {
            throw fault("INVALID_CALLBACK_URL", 400);
          }
          const result = await accounts.completeLogin(flowCallback[1], b.callbackUrl);
          if (req.aborted || res.destroyed) return;
          auditEvent("account.login.callback");
          return json(res, result);
        }
        const acceptTerms = p.match(/^\/admin\/api\/accounts\/([a-zA-Z0-9_-]+)\/terms\/accept$/);
        if (acceptTerms && req.method === 'POST') {
          const input = await readJson(req, 4096);
          if (req.aborted || res.destroyed) return;
          only(input, ['confirmed']);
          if (input.confirmed !== true) throw fault('CONFIRMATION_REQUIRED');
          const controller = new AbortController();
          const cancel = () => { if (!res.writableEnded) controller.abort(); };
          req.once('aborted', cancel); res.once('close', cancel); controllers.add(controller);
          if (req.aborted || res.destroyed) cancel();
          try {
            const terms = await accounts.acceptTerms(acceptTerms[1], { confirmed: true, signal: controller.signal });
            auditEvent('account.terms.accepted', acceptTerms[1]);
            return json(res, { terms, generationRequests: 0 });
          } finally {
            req.off('aborted', cancel); res.off('close', cancel); controllers.delete(controller);
          }
        }
        const identity = p.match(
          /^\/admin\/api\/accounts\/([a-zA-Z0-9_-]+)\/identity$/,
        );
        if (identity && req.method === "POST") {
          const body = await readJson(req, 4096);
          if (req.aborted || res.destroyed) return;
          only(body, []);
          const controller = new AbortController();
          const cancel = () => { if (!res.writableEnded) controller.abort(); };
          req.once("aborted", cancel); res.once("close", cancel); controllers.add(controller);
          if (req.aborted || res.destroyed) cancel();
          try {
            return json(res, await accounts.updateIdentity(identity[1], { signal: controller.signal }));
          } finally {
            req.off("aborted", cancel); res.off("close", cancel); controllers.delete(controller);
          }
        }
        const accountConversationsCount = p.match(/^\/admin\/api\/accounts\/([a-zA-Z0-9_-]+)\/conversations\/count$/);
        if (accountConversationsCount && req.method === "POST") {
          const id = accountConversationsCount[1];
          const body = await readJson(req, 4096);
          if (req.aborted || res.destroyed) return;
          only(body, []);
          accounts.record(id);
          const controller = new AbortController();
          const cancel = () => { if (!res.writableEnded) controller.abort(); };
          req.once("aborted", cancel); res.once("close", cancel); controllers.add(controller);
          if (req.aborted || res.destroyed) cancel();
          try {
            const token = await getAccountAccessToken(id);
            const listed = await listAllConversations(token, {
              maxPages: 20,
              maxConversations: 2000,
              signal: controller.signal,
            });
            return json(res, {
              ok: listed.ok,
              count: listed.conversations.length,
              truncated: listed.truncated,
              code: listed.code,
            });
          } finally {
            req.off("aborted", cancel); res.off("close", cancel); controllers.delete(controller);
          }
        }
        const accountConversationsClearAll = p.match(/^\/admin\/api\/accounts\/([a-zA-Z0-9_-]+)\/conversations\/clear-all$/);
        if (accountConversationsClearAll && req.method === "POST") {
          const id = accountConversationsClearAll[1];
          const body = await readJson(req, 4096);
          if (req.aborted || res.destroyed) return;
          only(body, ["confirmed"]);
          if (body.confirmed !== true) throw fault("CONFIRMATION_REQUIRED", 400);
          accounts.record(id);
          if (activeClearAccounts.has(id)) throw fault("CLEAR_IN_PROGRESS", 409);
          if ((activeTurnsByAccount.get(id) || 0) > 0) {
            throw Object.assign(fault("ACCOUNT_BUSY", 409), {
              publicMessage:
                "Cannot clear all conversations while a generation is active on this account; wait for active turns to finish and retry.",
            });
          }
          activeClearAccounts.add(id);
          const controller = new AbortController();
          const cancel = () => { if (!res.writableEnded) controller.abort(); };
          req.once("aborted", cancel); res.once("close", cancel); controllers.add(controller);
          if (req.aborted || res.destroyed) cancel();
          try {
            continuationCache.evictByAccount(id);
            conversationAutoCleanup.removeAccount(id);
            const excludeIds = new Set();
            const prefix = `${id}:`;
            for (const key of activeTurnConvIds) {
              if (key.startsWith(prefix)) excludeIds.add(key.slice(prefix.length));
            }
            const result = await clearAllConversations({
              getAccessToken: () => getAccountAccessToken(id),
              excludeIds,
              shouldSkipId: (cid) => continuationCache.hasActiveConversation(id, cid) || activeTurnConvIds.has(`${id}:${cid}`),
              signal: controller.signal,
            });
            auditEvent("conversations.cleared", id);
            return json(res, {
              ok: result.ok,
              discovered: result.discovered,
              attempted: result.attempted,
              deleted: result.deleted,
              skippedActive: result.skippedActive,
              failed: result.failed,
              remaining: result.remaining,
              verified: result.verified,
              truncated: result.truncated,
              code: result.code,
            });
          } finally {
            activeClearAccounts.delete(id);
            admission?.pump();
            req.off("aborted", cancel); res.off("close", cancel); controllers.delete(controller);
          }
        }
        const accountTest = p.match(/^\/admin\/api\/accounts\/([a-zA-Z0-9_-]+)\/test$/);
        if (accountTest && req.method === "POST") {
          const input = await readJson(req, 4096);
          if (req.aborted || res.destroyed) return;
          only(input, ["model"]);
          const model = protocol.canonicalModel(input.model);
          if (!protocol.NATIVE_MODELS.includes(model)) throw fault("UNSUPPORTED_MODEL");
          // A fixed-level model ignores caller thinking hints, so ask for its wire level (else the default 2).
          return await execute(req, res, { model, messages: [{ role: "user", content: "Reply with OK." }], thinking_level: fixedThinkingLevelFor(model) ?? 2 }, { owner: "admin-account-test", route: "chat", accountTestId: accountTest[1] });
        }
        const accountLookup = p.match(/^\/admin\/api\/accounts\/([a-zA-Z0-9_-]+)\/(subscription|history|memory|quota)$/);
        const updatePreference = (accountLookup?.[2] === 'memory' || accountLookup?.[2] === 'history') && req.method === 'PATCH';
        if (accountLookup && (req.method === 'POST' || updatePreference)) {
          const [, id, kind] = accountLookup;
          const body = await readJson(req, 4096);
          if (req.aborted || res.destroyed) return;
          only(body, updatePreference ? ['enabled', 'confirmed'] : []);
          const controller = new AbortController();
          const cancel = () => { if (!res.writableEnded) controller.abort(); };
          req.once("aborted", cancel); res.once("close", cancel); controllers.add(controller);
          if (req.aborted || res.destroyed) cancel();
          try {
            const options = { signal: controller.signal };
            if (updatePreference) {
              let dispatched = false;
              try {
                const updated = kind === 'memory'
                  ? await accounts.updateMemory(id, {
                      ...options,
                      enabled: body.enabled,
                      confirmed: body.confirmed,
                      onDispatch: () => {
                        dispatched = true;
                        continuationCache.evictByAccount(id);
                      },
                    })
                  : await accounts.updateHistory(id, {
                      ...options,
                      enabled: body.enabled,
                      confirmed: body.confirmed,
                      onDispatch: () => {
                        dispatched = true;
                        continuationCache.evictByAccount(id);
                      },
                    });
                auditEvent(`${kind}.updated`, id);
                return json(res, { [kind]: updated });
              } catch (error) {
                if (dispatched) auditEvent(`${kind}.unconfirmed`, id);
                throw error;
              } finally {
                if (dispatched) continuationCache.evictByAccount(id);
              }
            }
            const result = kind === 'subscription' ? await accounts.refreshSubscription(id, options)
              : kind === 'quota' ? await accounts.refreshQuota(id, options)
              : kind === 'memory' ? await accounts.checkMemory(id, options)
              : await accounts.checkHistory(id, options);
            auditEvent(`${kind}.${kind === 'subscription' || kind === 'quota' ? 'refresh' : 'check'}`, id);
            return json(res, { [kind]: result });
          } finally {
            req.off("aborted", cancel); res.off("close", cancel); controllers.delete(controller);
          }
        }
        const acc = p.match(/^\/admin\/api\/accounts\/([a-zA-Z0-9_-]+)$/);
        if (acc && req.method === "PATCH") {
          const body = await readJson(req, 4096);
          if (req.aborted || res.destroyed) return;
          try {
            accounts.update(acc[1], body);
          } catch (error) {
            // A post-rename durability failure can still commit the new policy.
            if (error?.stateCommitted) {
              provider.invalidateAccount?.(acc[1]);
              auditEvent("account.updated", acc[1]);
            }
            throw error;
          }
          if (Object.keys(body).length === 1 && Object.hasOwn(body, "manualModelTemporaryChat")) {
            provider.invalidateChatPolicy?.(acc[1]);
          } else {
            provider.invalidateAccount?.(acc[1]);
            invalidateProviderSessions();
          }
          auditEvent("account.updated", acc[1]);
          return json(res, { ok: true });
        }
        if (acc && req.method === "DELETE") {
          accounts.remove(acc[1]);
          provider.invalidateAccount?.(acc[1]);
          pool.forgetAccount(acc[1]);
          invalidateProviderSessions();
          auditEvent("account.removed", acc[1]);
          return json(res, { ok: true });
        }
        if (p === "/admin/api/keys" && req.method === "GET")
          return json(res, { keys: store.listKeys() });
        if (p === "/admin/api/keys" && req.method === "POST") {
          const b = await readJson(req, 4096);
          if (req.aborted || res.destroyed) return;
          only(b, ["label"]);
          const key = store.createKey(b.label);
          auditEvent("key.created", key.id);
          return json(res, key, 201);
        }
        const keyReveal = p.match(/^\/admin\/api\/keys\/([a-zA-Z0-9_-]+)\/reveal$/);
        if (keyReveal && req.method === "POST") {
          const b = await readJson(req, 4096);
          if (req.aborted || res.destroyed) return;
          only(b, []);
          const revealed = store.revealKey(keyReveal[1]);
          auditEvent("key.revealed", revealed.id);
          return json(res, revealed);
        }
        const key = p.match(/^\/admin\/api\/keys\/([a-zA-Z0-9_-]+)$/);
        if (key && req.method === "DELETE") {
          store.revokeKey(key[1]);
          provider.sessions?.clear();
          auditEvent("key.revoked", key[1]);
          return json(res, { ok: true });
        }
        if (p === "/admin/api/settings" && req.method === "GET")
          return json(res, effectiveSettings());
        const prefixCacheAdminSnapshot = () => {
          const snap = continuationCache.snapshot({
            enabled: store.settings().prefixCacheEnabled === true,
            includeAccounts: true,
          });
          const byId = new Map((snap.accounts || []).map((row) => [row.accountId, row]));
          const knownIds = new Set();
          const accountsList = store.data.accounts.map((a) => {
            knownIds.add(a.id);
            const stats = byId.get(a.id);
            return {
              accountId: a.id,
              entries: stats?.entries ?? 0,
              available: stats?.available ?? 0,
              leased: stats?.leased ?? 0,
              turns: stats?.turns ?? 0,
            };
          });
          for (const [accountId, stats] of byId.entries()) {
            if (!knownIds.has(accountId)) {
              accountsList.push({
                accountId,
                entries: stats.entries,
                available: stats.available,
                leased: stats.leased,
                turns: stats.turns,
              });
            }
          }
          accountsList.sort((a, b) => b.entries - a.entries || a.accountId.localeCompare(b.accountId));
          return { ...snap, accounts: accountsList, autoCleanup: conversationAutoCleanup.snapshot() };
        };
        if (p === "/admin/api/prefix-cache" && req.method === "GET")
          return json(res, prefixCacheAdminSnapshot());
        if (p === "/admin/api/prefix-cache/clear" && req.method === "POST") {
          const body = await readJson(req, 4096);
          if (req.aborted || res.destroyed) return;
          only(body, ["scope", "accountId"]);
          if (body.scope === "all") {
            if (body.accountId !== undefined) throw fault("INVALID_PREFIX_CACHE_CLEAR", 400);
            const cleared = continuationCache.clear();
            auditEvent("prefix_cache.cleared", "all");
            return json(res, { ok: true, scope: "all", cleared, prefixCache: prefixCacheAdminSnapshot() });
          }
          if (body.scope === "account") {
            if (typeof body.accountId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(body.accountId)) {
              throw fault("INVALID_PREFIX_CACHE_CLEAR", 400);
            }
            const known = store.data.accounts.some((a) => a.id === body.accountId);
            const liveBefore = continuationCache
              .snapshot({ enabled: true, includeAccounts: true })
              .accounts?.some((a) => a.accountId === body.accountId);
            if (!known && !liveBefore) throw fault("ACCOUNT_NOT_FOUND", 404);
            const cleared = continuationCache.evictByAccount(body.accountId);
            auditEvent("prefix_cache.cleared", body.accountId);
            return json(res, { ok: true, scope: "account", accountId: body.accountId, cleared, prefixCache: prefixCacheAdminSnapshot() });
          }
          throw fault("INVALID_PREFIX_CACHE_CLEAR", 400);
        }
        if (p === "/admin/api/settings" && req.method === "PATCH") {
          const body = await readJson(req, 4096);
          if (req.aborted || res.destroyed) return;
          const value = store.updateSettings(body);
          admission.reconfigure();
          if (value.prefixCacheEnabled !== true) continuationCache.clear();
          // Accepted work keeps its settings snapshot; saving never aborts it.
          invalidateProviderSessions();
          auditEvent("settings.updated");
          return json(res, effectiveSettings());
        }
        if (p === "/admin/api/diagnostics" && req.method === "GET") {
          const o = overview();
          return json(res, {
            version: o.version,
            mode: o.mode,
            toolProtocol: o.toolProtocol,
            routingCapabilities,
            ready: o.ready,
            uptimeSeconds: o.uptimeSeconds,
            metrics: o.metrics,
            prefixCache: o.prefixCache,
            modelTelemetry: o.modelTelemetry,
            counts: {
              accounts: o.accounts.length,
              sessions: o.sessions.length,
              keys: o.keyCount,
              failovers: o.failovers.length,
            },
            settings: o.settings,
            liveVerification: "not_implied_by_health",
          });
        }
        if (p === "/admin/api/playground" && req.method === "POST") {
          const b = await readJson(req, store.settings().maxBodyBytes, { budget: bodyBudget });
          if (req.aborted || res.destroyed) return;
          return await execute(req, res, b, {
            owner: "admin-playground",
            route: "chat",
            playground: true,
          });
        }
        throw fault("ENDPOINT_NOT_FOUND", 404);
      }
      if (p.startsWith("/v1/")) {
        const owner = security.apiOwner(req);
        if (url.search) throw fault("UNSUPPORTED_QUERY_PARAMETER");
        if (p === "/v1/models" && req.method === "GET") {
          return json(res, {
            object: "list",
            data: protocol.NATIVE_MODELS.map((id) => {
              const spec = protocol.MODEL_SPECS[id];
              return {
                id,
                object: "model",
                created: 0,
                owned_by: "google",
                // Advisory gateway budget, not a measured upstream token limit.
                ...(spec?.advertiseContextWindow
                  ? { context_window: spec.contextWindow }
                  : {}),
              };
            }),
          });
        }
        if (
          req.method === "POST" &&
          ["/v1/chat/completions", "/v1/responses"].includes(p)
        ) {
          void conversationAutoCleanup.triggerSweep({ getAccessToken: getAccountAccessToken });
          const settings = store.settings();
          const body = await readJson(req, settings.maxBodyBytes, { budget: bodyBudget });
          if (req.aborted || res.destroyed) return;
          assertPromptByteLimit(body);
          const route = p.endsWith('responses') ? 'responses' : 'chat';
          const bodyScope = allowAutomaticRecovery ? resumption.scopeBody(body) : null;
          // Check resumption followers before rejecting busy slots, and reject new
          // overloaded requests before expensive schema/image normalization.
          const explicitIdentity = resolveSessionIdentity(req.headers, null);
          const runResumableLeader = (input, output, opts) => {
            const releaseLeaderBody = bodyBudget.transfer();
            return (async () => {
              try { await execute(input, output, body, opts); }
              catch (error) {
                if (output.headersSent) { output.incomplete = true; output.end(); }
                else {
                  output.discard();
                  const errStatus = Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : 500;
                  json(output, errorPayload(error), errStatus, errStatus === 413 ? { "X-Should-Retry": "false" } : null);
                }
              }
              finally { releaseLeaderBody(); }
            })();
          };
          if (body?.native_youtube === true && settings.nativeYoutubeEnabled !== true) {
            throw fault("NATIVE_YOUTUBE_DISABLED", 403);
          }
          if (
            allowAutomaticRecovery &&
            resumption.size > 0 &&
            explicitIdentity.sessionId !== undefined &&
            resumption.has({ owner, sessionId: explicitIdentity.sessionId, route, body, bodyScope })
          ) {
            return await resumption.run({ req, res, owner, sessionId: explicitIdentity.sessionId, route, body, bodyScope }, (input, output) =>
              runResumableLeader(input, output, { owner, route }));
          }
          const maybePiResumptionFollower =
            allowAutomaticRecovery &&
            resumption.size > 0 &&
            explicitIdentity.sessionId === undefined &&
            typeof body.prompt_cache_key === 'string' &&
            body.prompt_cache_key.length > 0 &&
            resumption.hasBodyCandidate({ owner, route, body, bodyScope });
          const rawBodyBytes = body.__promptBytes ?? 0;
          if (
            active >= settings.maxConcurrent &&
            !maybePiResumptionFollower &&
            (!admission.enabled() || !admission.canAcceptMore(rawBodyBytes))
          ) {
            throw fault("GATEWAY_BUSY", 429);
          }
          const canonical = normalizeGatewayBody(route, body, settings);
          if (settings.allowRemoteImages !== true && canonical.messages.some(message =>
            Array.isArray(message.content) && message.content.some(part =>
              part.type === "image_url" && /^https?:/i.test(part.image_url.url)))) {
            throw fault("REMOTE_IMAGES_DISABLED", 403);
          }
          if (canonical.native_youtube && settings.nativeYoutubeEnabled !== true) {
            throw fault("NATIVE_YOUTUBE_DISABLED", 403);
          }
          const identity = explicitIdentity.sessionId !== undefined
            ? explicitIdentity
            : resolveSessionIdentity(req.headers, canonical);
          const isResumable = allowAutomaticRecovery && identity.sessionId !== undefined;
          const canAttachFollower = isResumable
            ? () => resumption.has({ owner, sessionId: identity.sessionId, route, body, bodyScope })
            : null;
          if (canAttachFollower?.()) {
            return await resumption.run({ req, res, owner, sessionId: identity.sessionId, route, body, bodyScope }, (input, output) =>
              runResumableLeader(input, output, { owner, route, canonical, identity }));
          }
          const preContinuationPlan = settings.prefixCacheEnabled === true
            ? buildContinuationPlan(canonical)
            : null;
          let admissionGrant = null;
          if (admission.enabled()) {
            const baseHint = pool.selectionHintFor(owner, identity.sessionId, canonical.model);
            const cachedAccountId = preContinuationPlan?.canHit
              ? continuationCache.peekAccountId(owner, identity.sessionId || "", preContinuationPlan.prefixHash)
              : null;
            const providerHint = provider.selectionHintFor?.(owner, canonical, identity.sessionId) ?? null;
            const preferredAccountId =
              providerHint?.preferredAccountId ??
              cachedAccountId ??
              baseHint?.preferredAccountId ??
              null;
            const selectionHint = {
              ...baseHint, preferredAccountId, fallbackPreferredAccountId: baseHint?.preferredAccountId ?? null, routing: pool.routing, autoRoute: provider.autoRouteFor?.(canonical),
              boundAccountId: providerHint?.preferredAccountId ?? cachedAccountId,
            };
            admissionGrant = await admission.acquire({
              model: canonical.model,
              selectionHint,
              rawBytes: rawBodyBytes,
              req,
              res,
              maxWaitMs: settings.timeoutMs,
              canAttachFollower,
            });
            // Either woken immediately as a follower (zero slots taken) OR an identical
            // resumable leader started while we waited -> attach cleanly without a slot.
            if (admissionGrant.attachedFollower || canAttachFollower?.()) {
              admissionGrant.release();
              return await resumption.run({ req, res, owner, sessionId: identity.sessionId, route, body, bodyScope }, (input, output) =>
                runResumableLeader(input, output, { owner, route, canonical, identity, continuationPlan: preContinuationPlan }));
            }
          } else if (active >= settings.maxConcurrent) {
            throw fault("GATEWAY_BUSY", 429);
          }
          if (isResumable) {
            let adoptedByLeader = false;
            try {
              return await resumption.run({ req, res, owner, sessionId: identity.sessionId, route, body, bodyScope }, (input, output) => {
                adoptedByLeader = true;
                // Now registered in `resumption`: immediately wake any identical queued
                // waiters so they attach as followers without waiting for another slot.
                admission.pump();
                return runResumableLeader(input, output, { owner, route, canonical, identity, admissionGrant, continuationPlan: preContinuationPlan });
              });
            } finally {
              if (!adoptedByLeader) admissionGrant?.release();
            }
          }
          return await execute(req, res, body, { owner, route, canonical, identity, admissionGrant, continuationPlan: preContinuationPlan });
        }
        if (req.method === "POST" && p === "/v1/images/generations") {
          const settings = store.settings();
          const body = await readJson(req, settings.maxBodyBytes, { budget: bodyBudget });
          if (req.aborted || res.destroyed) return;
          assertPromptByteLimit(body);
          const maxPromptBytes = settings.maxPromptBytes > 0
            ? Math.min(settings.maxPromptBytes, MAX_IMAGE_GEN_PROMPT_BYTES)
            : MAX_IMAGE_GEN_PROMPT_BYTES;
          const normalized = normalizeImageGenerationRequest(body, {
            maxPromptBytes,
            maxReferenceImages: effectiveImageGenMaxRefs(settings),
          });
          const result = await executeImageGeneration(req, res, body, { owner, normalized });
          const qualityRouting = resolveImageQualityRouting(normalized.quality);
          return json(
            res,
            {
              created: result.created,
              data: result.images.map((img) => ({
                b64_json: img.data.toString("base64"),
                mime_type: img.mimeType,
                width: img.width,
                height: img.height,
              })),
              model: result.model,
              ...(result.attribution ? { attribution: result.attribution } : {}),
            },
            200,
            {
              "X-Gemini-Image-Quality": normalized.quality,
              "X-Gemini-Image-Quality-Routing": qualityRouting.routingLabel,
              ...(result.images[0]?.downloadSource ? { "X-Gemini-Image-Download": result.images[0].downloadSource } : {}),
            },
          );
        }
        if (req.method === "POST" && p === "/v1/music/generations") {
          const settings = store.settings();
          const body = await readJson(req, settings.maxBodyBytes, { budget: bodyBudget });
          if (req.aborted || res.destroyed) return;
          assertPromptByteLimit(body);
          const maxPromptBytes = settings.maxPromptBytes > 0
            ? Math.min(settings.maxPromptBytes, MAX_MUSIC_GEN_PROMPT_BYTES)
            : MAX_MUSIC_GEN_PROMPT_BYTES;
          const normalized = normalizeMusicGenerationRequest(body, { maxPromptBytes });
          const result = await executeMusicGeneration(req, res, body, { owner, normalized });
          return json(res, {
            created: result.created,
            data: result.tracks.map((trk) => ({
              b64_json: trk.data.toString("base64"),
              format: trk.format,
              mime_type: trk.mimeType,
              filename: trk.filename,
              bytes: trk.data.length,
              ...(trk.durationMs ? { duration_ms: trk.durationMs } : {}),
              ...(trk.cover
                ? {
                    cover_b64_json: trk.cover.data.toString("base64"),
                    cover_mime_type: trk.cover.mimeType,
                    cover_width: trk.cover.width,
                    cover_height: trk.cover.height,
                  }
                : {}),
            })),
            model: result.model,
            ...(result.attribution ? { attribution: result.attribution } : {}),
          });
        }
        if (req.method === "POST" && p === "/v1/videos/generations") {
          const settings = store.settings();
          const body = await readJson(req, settings.maxBodyBytes, { budget: bodyBudget });
          if (req.aborted || res.destroyed) return;
          assertPromptByteLimit(body);
          const maxPromptBytes = settings.maxPromptBytes > 0
            ? Math.min(settings.maxPromptBytes, MAX_VIDEO_GEN_PROMPT_BYTES)
            : MAX_VIDEO_GEN_PROMPT_BYTES;
          const normalized = normalizeVideoGenerationRequest(body, {
            maxPromptBytes,
            maxReferenceImages: effectiveVideoGenMaxRefs(settings),
          });
          const result = await executeVideoGeneration(req, res, body, {
            owner,
            normalized,
            maxBytes: MAX_HTTP_JSON_VIDEO_BYTES,
          });
          return json(res, {
            created: result.created,
            data: result.videos.map((vid) => ({
              b64_json: vid.data.toString("base64"),
              format: vid.format,
              aspect_ratio: vid.aspectRatio || normalized.aspectRatio,
              mime_type: vid.mimeType,
              filename: vid.filename,
              bytes: vid.data.length,
              ...(vid.width ? { width: vid.width } : {}),
              ...(vid.height ? { height: vid.height } : {}),
              ...(vid.durationMs ? { duration_ms: vid.durationMs } : {}),
              ...(vid.thumbnail
                ? {
                    thumbnail_b64_json: vid.thumbnail.data.toString("base64"),
                    thumbnail_mime_type: vid.thumbnail.mimeType,
                    thumbnail_width: vid.thumbnail.width,
                    thumbnail_height: vid.thumbnail.height,
                  }
                : {}),
            })),
            model: result.model,
            ...(result.attribution ? { attribution: result.attribution } : {}),
          });
        }
        throw fault("UNSUPPORTED_ENDPOINT", 404);
      }
      if (p === "/mcp") {
        // DNS-rebinding defense per MCP Streamable HTTP spec: allow absent Origin
        // (native CLI/HTTP clients), reject untrusted browser Origins.
        const originHeader = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
        if (originHeader && !publicAllowedOrigins.has(originHeader)) {
          throw fault("ORIGIN_REJECTED", 403);
        }
        const owner = security.apiOwner(req);
        if (store.settings().mcpEnabled === false) {
          throw fault("MCP_DISABLED", 403);
        }
        if (url.search) throw fault("UNSUPPORTED_QUERY_PARAMETER");
        if (req.method !== "POST") {
          res.setHeader("Allow", "POST");
          return json(res, errorPayload(fault("METHOD_NOT_ALLOWED", 405)), 405);
        }
        const mcpProtoHeader = typeof req.headers["mcp-protocol-version"] === "string"
          ? req.headers["mcp-protocol-version"].trim()
          : "";
        if (mcpProtoHeader && !SUPPORTED_MCP_PROTOCOL_VERSIONS.includes(mcpProtoHeader)) {
          return json(res, errorPayload(fault("UNSUPPORTED_MCP_PROTOCOL_VERSION", 400)), 400);
        }
        let rpcMessage;
        try {
          rpcMessage = await readJson(req, store.settings().maxBodyBytes, { distinguishNonObject: true, budget: bodyBudget });
        } catch (err) {
          if (err?.code === "INVALID_JSON") {
            return json(res, jsonRpcError(null, -32700, "Parse error"), 200);
          }
          if (err?.code === "INVALID_REQUEST") {
            return json(res, jsonRpcError(null, -32600, "Invalid Request"), 200);
          }
          throw err;
        }
        if (req.aborted || res.destroyed) return;
        const rawMcpBytes = typeof rpcMessage?.__promptBytes === "number" ? rpcMessage.__promptBytes : 0;
        const assertMcpPromptLimit = () => {
          const limit = store.settings().maxPromptBytes;
          if (limit > 0 && rawMcpBytes > limit) {
            throw Object.assign(
              new Error(`MCP request body (${rawMcpBytes} bytes) exceeds maxPromptBytes (${limit} bytes)`),
              { code: "PROMPT_SIZE_LIMIT", status: 413 },
            );
          }
        };
        const runGatewayChatTool = async (chatPayload, signal) => {
          const capture = createCaptureResponse();
          const onAbort = () => capture.destroy();
          signal?.addEventListener("abort", onAbort, { once: true });
          const serialized = JSON.stringify(chatPayload);
          const payloadWithBytes = { ...chatPayload, stream: false };
          const payloadBytes = Math.max(rawMcpBytes, Buffer.byteLength(serialized, "utf8"));
          Object.defineProperty(payloadWithBytes, "__promptBytes", {
            value: payloadBytes,
            enumerable: false,
            configurable: true,
          });
          let admissionGrant = null;
          try {
            const canonical = admission.enabled()
              ? protocol.normalizeChatRequest(payloadWithBytes, { maxImages: effectiveMaxImages(store.settings()) })
              : null;
            if (canonical) {
              admissionGrant = await admission.acquire({
                model: canonical.model,
                selectionHint: { routing: pool.routing, autoRoute: provider.autoRouteFor?.(canonical) },
                rawBytes: payloadBytes,
                req,
                res,
                signal,
                maxWaitMs: store.settings().timeoutMs,
              });
            }
            await execute(req, capture, payloadWithBytes, { owner, route: "chat", mcp: true, identity: { sessionId: undefined, source: "mcp" }, admissionGrant, canonical });
            admissionGrant = null;
          } finally {
            admissionGrant?.release();
            signal?.removeEventListener("abort", onAbort);
          }
          const rawText = capture.bodyText();
          const parsed = rawText ? JSON.parse(rawText) : null;
          if (capture.statusCode >= 400) {
            const code = parsed?.error?.code || `GATEWAY_HTTP_${capture.statusCode}`;
            const msg = parsed?.error?.message || `Gateway returned HTTP ${capture.statusCode}`;
            throw Object.assign(new Error(msg), { code, status: capture.statusCode });
          }
          const msg = parsed?.choices?.[0]?.message;
          const incomplete = parsed?.status === "incomplete" || Boolean(parsed?.error);
          return {
            content: typeof msg?.content === "string" ? msg.content : "",
            model: parsed?.model || chatPayload.model,
            annotations: Array.isArray(msg?.annotations) ? msg.annotations : [],
            nativeYoutube: parsed?.native_youtube ?? null,
            usage: parsed?.usage ?? null,
            incomplete,
            incompleteReason: parsed?.error?.code || parsed?.incomplete_details?.reason || null,
          };
        };
        let mcpShutdownError = null;
        let mcpNonRetryable = false;
        const gatewayMcpTools = {
          tools: buildMcpToolDefinitions({
            allowLocalImagePaths: false,
            models: protocol.NATIVE_MODELS,
            includeYoutube: store.settings().nativeYoutubeEnabled === true,
          }),
          async callTool(name, args, { signal }) {
            try {
              if (name === "ask_gemini") {
                assertMcpPromptLimit();
                if (active >= store.settings().maxConcurrent && (!admission.enabled() || !admission.canAcceptMore(rawMcpBytes))) throw fault("GATEWAY_BUSY", 429);
                const chatPayload = normalizeAskGeminiArgs(args, {
                  allowedModels: protocol.NATIVE_MODELS,
                  deferInlineDecode: true,
                });
                const result = await runGatewayChatTool(chatPayload, signal);
                const text = result.content || "(empty response)";
                if (result.incomplete) {
                  return {
                    isError: true,
                    content: [{ type: "text", text: `[INCOMPLETE${result.incompleteReason ? `: ${result.incompleteReason}` : ""}] ${text}` }],
                    _meta: { model: result.model, incomplete: true, ...(result.usage ? { usage: result.usage } : {}) },
                  };
                }
                return {
                  content: [{ type: "text", text }],
                  _meta: {
                    model: result.model,
                    ...(result.usage ? { usage: result.usage } : {}),
                  },
                };
              }
              if (name === "gemini_search") {
                assertMcpPromptLimit();
                if (active >= store.settings().maxConcurrent && (!admission.enabled() || !admission.canAcceptMore(rawMcpBytes))) throw fault("GATEWAY_BUSY", 429);
                const chatPayload = normalizeGeminiSearchArgs(args);
                const result = await runGatewayChatTool(chatPayload, signal);
                const sourcesMd = formatMcpCitationsMarkdown(result.annotations);
                const text = (result.content || "(empty response)") + sourcesMd;
                if (result.incomplete) {
                  return {
                    isError: true,
                    content: [{ type: "text", text: `[INCOMPLETE${result.incompleteReason ? `: ${result.incompleteReason}` : ""}] ${text}` }],
                    _meta: { model: result.model, incomplete: true, citations: result.annotations.length },
                  };
                }
                return {
                  content: [{ type: "text", text }],
                  _meta: {
                    model: result.model,
                    citations: result.annotations.length,
                    ...(result.usage ? { usage: result.usage } : {}),
                  },
                };
              }
              if (name === "gemini_youtube") {
                if (store.settings().nativeYoutubeEnabled !== true) {
                  throw fault("NATIVE_YOUTUBE_DISABLED", 403);
                }
                assertMcpPromptLimit();
                if (active >= store.settings().maxConcurrent && (!admission.enabled() || !admission.canAcceptMore(rawMcpBytes))) throw fault("GATEWAY_BUSY", 429);
                const chatPayload = normalizeGeminiYoutubeArgs(args);
                const result = await runGatewayChatTool(chatPayload, signal);
                const text = result.content || "(empty response)";
                if (result.incomplete) {
                  return {
                    isError: true,
                    content: [{ type: "text", text: `[INCOMPLETE${result.incompleteReason ? `: ${result.incompleteReason}` : ""}] ${text}` }],
                    _meta: { model: result.model, incomplete: true },
                  };
                }
                return {
                  content: [{ type: "text", text }],
                  _meta: {
                    model: result.model,
                    ...(result.nativeYoutube ? { conversationCleanedUp: result.nativeYoutube.conversationCleanedUp } : {}),
                    ...(result.usage ? { usage: result.usage } : {}),
                  },
                };
              }
              if (name === "gemini_generate_image") {
                assertMcpPromptLimit();
                const settings = store.settings();
                const maxPromptBytes = settings.maxPromptBytes > 0
                  ? Math.min(settings.maxPromptBytes, MAX_IMAGE_GEN_PROMPT_BYTES)
                  : MAX_IMAGE_GEN_PROMPT_BYTES;
                const normalized = normalizeGeminiGenerateImageArgs(args, {
                  allowOutputPath: false,
                  maxPromptBytes,
                  maxReferenceImages: effectiveImageGenMaxRefs(settings),
                });
                const result = await executeImageGeneration(req, res, null, {
                  owner,
                  mcp: true,
                  signal,
                  normalized,
                });
                const first = result.images[0];
                if (first.data.length > MAX_HTTP_MCP_INLINE_IMAGE_BYTES) {
                  const err = fault("MCP_IMAGE_RESPONSE_TOO_LARGE", 502);
                  err.generationCommitted = true;
                  err.publicMessage = `Generated image (${first.data.length} bytes) exceeds HTTP /mcp inline delivery limit (${MAX_HTTP_MCP_INLINE_IMAGE_BYTES} bytes).`;
                  throw err;
                }
                const metaLine = [
                  `Generated image (${first.width}x${first.height}, ${first.mimeType}, ${first.data.length} bytes)`,
                  result.attribution ? result.attribution : null,
                ].filter(Boolean).join(" | ");
                const content = [
                  { type: "text", text: metaLine },
                  {
                    type: "image",
                    data: first.data.toString("base64"),
                    mimeType: first.mimeType,
                  },
                ];
                return {
                  content,
                  _meta: {
                    model: result.model,
                    quality: normalized.quality,
                    ...(first.downloadSource ? { downloadSource: first.downloadSource } : {}),
                    mimeType: first.mimeType,
                    width: first.width,
                    height: first.height,
                    bytes: first.data.length,
                    ...(result.attribution ? { attribution: result.attribution } : {}),
                  },
                };
              }
              if (name === "gemini_generate_music") {
                assertMcpPromptLimit();
                const settings = store.settings();
                const maxPromptBytes = settings.maxPromptBytes > 0
                  ? Math.min(settings.maxPromptBytes, MAX_MUSIC_GEN_PROMPT_BYTES)
                  : MAX_MUSIC_GEN_PROMPT_BYTES;
                const normalized = normalizeGeminiGenerateMusicArgs(args, {
                  allowOutputPath: false,
                  allowModel: false,
                  maxPromptBytes,
                });
                const result = await executeMusicGeneration(req, res, null, {
                  owner,
                  mcp: true,
                  signal,
                  normalized,
                  maxBytes: MAX_HTTP_MCP_INLINE_MUSIC_BYTES,
                });
                const first = result.tracks[0];
                if (first.data.length > MAX_HTTP_MCP_INLINE_MUSIC_BYTES) {
                  const err = fault("MCP_MUSIC_RESPONSE_TOO_LARGE", 502);
                  err.generationCommitted = true;
                  err.publicMessage = `Generated music track (${first.data.length} bytes) exceeds HTTP /mcp inline delivery limit (${MAX_HTTP_MCP_INLINE_MUSIC_BYTES} bytes).`;
                  throw err;
                }
                const durSec = first.durationMs ? `${(first.durationMs / 1000).toFixed(1)}s` : null;
                const baseMetaLine = [
                  `Generated music track (${first.filename}, ${first.mimeType}, ${first.data.length} bytes${durSec ? `, ${durSec}` : ""})`,
                  result.attribution ? result.attribution : null,
                ].filter(Boolean).join(" | ");
                const trackBlock = first.format === "mp3"
                  ? {
                      type: "audio",
                      data: first.data.toString("base64"),
                      mimeType: first.mimeType,
                    }
                  : {
                      type: "resource",
                      resource: {
                        uri: `gemini-music://generated/${encodeURIComponent(first.filename)}`,
                        mimeType: first.mimeType,
                        blob: first.data.toString("base64"),
                      },
                    };
                const resultMeta = {
                  model: result.model,
                  format: first.format,
                  mimeType: first.mimeType,
                  filename: first.filename,
                  bytes: first.data.length,
                  ...(first.durationMs ? { durationMs: first.durationMs } : {}),
                  ...(result.attribution ? { attribution: result.attribution } : {}),
                };
                const trackOnlyPayload = {
                  content: [{ type: "text", text: baseMetaLine }, trackBlock],
                  _meta: resultMeta,
                };
                const trackOnlyBytes = Buffer.byteLength(JSON.stringify(trackOnlyPayload), "utf8");
                if (trackOnlyBytes > MAX_HTTP_MCP_TOTAL_RESPONSE_BYTES) {
                  const err = fault("MCP_MUSIC_RESPONSE_TOO_LARGE", 502);
                  err.generationCommitted = true;
                  err.publicMessage = `Generated music response (${trackOnlyBytes} JSON bytes) exceeds HTTP /mcp transport budget (${MAX_HTTP_MCP_TOTAL_RESPONSE_BYTES} bytes).`;
                  throw err;
                }
                const content = [...trackOnlyPayload.content];
                if (first.cover && first.cover.data.length <= MAX_HTTP_MCP_INLINE_IMAGE_BYTES) {
                  const coverBlock = {
                    type: "image",
                    data: first.cover.data.toString("base64"),
                    mimeType: first.cover.mimeType,
                  };
                  const withCoverBytes = Buffer.byteLength(
                    JSON.stringify({ content: [...content, coverBlock], _meta: resultMeta }),
                    "utf8",
                  );
                  if (withCoverBytes <= MAX_HTTP_MCP_TOTAL_RESPONSE_BYTES) {
                    content.push(coverBlock);
                  } else {
                    content[0] = {
                      type: "text",
                      text: `${baseMetaLine} (optional cover art omitted to stay within MCP response size budget)`,
                    };
                  }
                }
                return {
                  content,
                  _meta: resultMeta,
                };
              }
              if (name === "gemini_generate_video") {
                assertMcpPromptLimit();
                const settings = store.settings();
                const maxPromptBytes = settings.maxPromptBytes > 0
                  ? Math.min(settings.maxPromptBytes, MAX_VIDEO_GEN_PROMPT_BYTES)
                  : MAX_VIDEO_GEN_PROMPT_BYTES;
                const normalized = normalizeGeminiGenerateVideoArgs(args, {
                  allowOutputPath: false,
                  allowModel: false,
                  maxPromptBytes,
                  maxReferenceImages: effectiveVideoGenMaxRefs(settings),
                });
                const result = await executeVideoGeneration(req, res, null, {
                  owner,
                  mcp: true,
                  signal,
                  normalized,
                  maxBytes: MAX_HTTP_MCP_INLINE_VIDEO_BYTES,
                });
                const first = result.videos[0];
                if (first.data.length > MAX_HTTP_MCP_INLINE_VIDEO_BYTES) {
                  const err = fault("MCP_VIDEO_RESPONSE_TOO_LARGE", 502);
                  err.generationCommitted = true;
                  err.publicMessage = `Generated video (${first.data.length} bytes) exceeds HTTP /mcp inline delivery limit (${MAX_HTTP_MCP_INLINE_VIDEO_BYTES} bytes).`;
                  throw err;
                }
                const durSec = first.durationMs ? `${(first.durationMs / 1000).toFixed(1)}s` : null;
                const dims = first.width && first.height ? `${first.width}x${first.height}` : null;
                const baseMetaLine = [
                  `Generated video (${first.filename}, ${first.mimeType}, ${first.data.length} bytes${dims ? `, ${dims}` : ""}${durSec ? `, ${durSec}` : ""})`,
                  result.attribution ? result.attribution : null,
                ].filter(Boolean).join(" | ");
                const videoBlock = {
                  type: "resource",
                  resource: {
                    uri: `gemini-video://generated/${encodeURIComponent(first.filename)}`,
                    mimeType: first.mimeType,
                    blob: first.data.toString("base64"),
                  },
                };
                const resultMeta = {
                  model: result.model,
                  format: first.format,
                  mimeType: first.mimeType,
                  filename: first.filename,
                  bytes: first.data.length,
                  ...(first.width ? { width: first.width } : {}),
                  ...(first.height ? { height: first.height } : {}),
                  ...(first.durationMs ? { durationMs: first.durationMs } : {}),
                  ...(result.attribution ? { attribution: result.attribution } : {}),
                };
                const videoOnlyPayload = {
                  content: [{ type: "text", text: baseMetaLine }, videoBlock],
                  _meta: resultMeta,
                };
                const envelopeBytes = (payload) => Buffer.byteLength(
                  JSON.stringify({ jsonrpc: "2.0", id: rpcMessage?.id ?? null, result: payload }),
                  "utf8",
                );
                const videoOnlyBytes = envelopeBytes(videoOnlyPayload);
                if (videoOnlyBytes > MAX_HTTP_MCP_TOTAL_RESPONSE_BYTES) {
                  const err = fault("MCP_VIDEO_RESPONSE_TOO_LARGE", 502);
                  err.generationCommitted = true;
                  err.publicMessage = `Generated video response (${videoOnlyBytes} JSON-RPC bytes) exceeds HTTP /mcp transport budget (${MAX_HTTP_MCP_TOTAL_RESPONSE_BYTES} bytes).`;
                  throw err;
                }
                const content = [...videoOnlyPayload.content];
                if (first.thumbnail && first.thumbnail.data.length <= MAX_HTTP_MCP_INLINE_IMAGE_BYTES) {
                  const thumbBlock = {
                    type: "image",
                    data: first.thumbnail.data.toString("base64"),
                    mimeType: first.thumbnail.mimeType,
                  };
                  const withThumbBytes = envelopeBytes({ content: [...content, thumbBlock], _meta: resultMeta });
                  if (withThumbBytes <= MAX_HTTP_MCP_TOTAL_RESPONSE_BYTES) {
                    content.push(thumbBlock);
                  } else {
                    content[0] = {
                      type: "text",
                      text: `${baseMetaLine} (optional thumbnail omitted to stay within MCP response size budget)`,
                    };
                  }
                }
                return {
                  content,
                  _meta: resultMeta,
                };
              }
              if (name === "gemini_quota") {
                const routableModels = protocol.NATIVE_MODELS.filter((id) =>
                  pool.hasEligibleAccount(id, { publishedModel: id }),
                );
                const structuredContent = buildGatewayPoolQuotaSummary({
                  overviewData: overview(),
                  accountsList: accounts.list(),
                  routableModels,
                });
                const text = formatGatewayPoolQuotaText(structuredContent);
                return { content: [{ type: "text", text }], structuredContent };
              }
              return { isError: true, content: [{ type: "text", text: `Unknown tool: ${name}` }] };
            } catch (err) {
              if (err?.code === "SERVER_SHUTDOWN") {
                mcpShutdownError = err;
              }
              const committed = err?.generationCommitted === true;
              if (committed) {
                mcpNonRetryable = true;
              }
              const code = err?.code || "";
              const msg = err?.publicMessage || err?.message || "Tool execution failed";
              const text = code && !msg.includes(code) ? `[${code}] ${msg}` : msg;
              return {
                isError: true,
                content: [{ type: "text", text }],
                ...(committed ? { _meta: { retryable: false, generationCommitted: true } } : {}),
              };
            }
          },
        };
        const mcpAbort = new AbortController();
        const onHttpClose = () => {
          if (!res.writableEnded) mcpAbort.abort(fault("CLIENT_DISCONNECTED", 499));
        };
        req.once("aborted", onHttpClose);
        res.once("close", onHttpClose);
        try {
          const dispatcher = createMcpDispatcher({
            toolHandlers: gatewayMcpTools,
            name: "gemini-app2api",
            version: PACKAGE_VERSION,
          });
          const rpcResponse = await dispatcher.handleMessage(rpcMessage, { signal: mcpAbort.signal });
          if (mcpShutdownError) throw mcpShutdownError;
          if (req.aborted || res.destroyed || res.writableEnded) return;
          if (rpcResponse === null) {
            res.writeHead(202);
            return res.end();
          }
          return json(res, rpcResponse, 200, mcpNonRetryable ? { "X-Should-Retry": "false" } : null);
        } finally {
          req.off("aborted", onHttpClose);
          res.off("close", onHttpClose);
        }
      }
      throw fault("ENDPOINT_NOT_FOUND", 404);
    } catch (error) {
      if (res.destroyed || res.writableEnded) return;
      const status =
        Number.isInteger(error.status) &&
        error.status >= 400 &&
        error.status <= 599
          ? error.status
          : 500;
      const extraHeaders = status === 413 || error?.generationCommitted === true
        ? { "X-Should-Retry": "false" }
        : (Number.isInteger(error?.retryAfterSeconds) && error.retryAfterSeconds > 0
          ? { "Retry-After": String(error.retryAfterSeconds) }
          : null);
      if (!res.headersSent) json(res, errorPayload(error), status, extraHeaders);
      else res.end();
    } finally {
      bodyBudget.release();
    }
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 15000;
  server.keepAliveTimeout = 5000;
  server.maxHeadersCount = 64;
  server.maxConnections = 128;
  return {
    server,
    store,
    accounts,
    quotaRefreshJobs,
    provider,
    pool,
    security,
    overview,
    async listen({
      host = store.settings().host,
      port = store.settings().port,
    } = {}) {
      if (!security.adminAuthRequired) {
        const loopbacks = ["127.0.0.1", "::1", "localhost"];
        let originUrl = null;
        try { originUrl = publicOrigin ? new URL(publicOrigin) : null; } catch { throw fault("ADMIN_PASSWORD_REQUIRED_FOR_REMOTE", 503); }
        if (configuredAdminOrigin || !loopbacks.includes(host) || (originUrl && (!["http:", "https:"].includes(originUrl.protocol) || ![...loopbacks, "[::1]"].includes(originUrl.hostname))))
          throw fault("ADMIN_PASSWORD_REQUIRED_FOR_REMOTE", 503);
      }
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.off("error", reject);
          resolve();
        });
      });
      if (!origin) {
        const addr = server.address();
        origin = `http://${host.includes(":") ? "[" + host + "]" : host === "0.0.0.0" ? "127.0.0.1" : host}:${addr.port}`;
      }
      return origin;
    },
    async close() {
      closing = true;
      continuationCache.clear();
      admission.close();
      pool.close();
      for (const c of controllers) c.abort(fault('SERVER_SHUTDOWN', 503));
      resumption.close();
      await quotaRefreshJobs.close();
      const shutdownTokens = new Map();
      if (accounts?.access && typeof accounts.access.entries === "function") {
        const nowMs = Date.now();
        for (const [accId, entry] of accounts.access.entries()) {
          if (typeof entry?.token === "string" && entry.token && entry.expiresAt > nowMs) {
            shutdownTokens.set(accId, entry.token);
          }
        }
      }
      try { provider.close?.(); } catch {}
      const accountsDrain = Promise.resolve(accounts.close());
      server.closeIdleConnections();
      await new Promise((resolve) => {
        const timer = setTimeout(() => server.closeAllConnections(), 1500);
        timer.unref();
        server.close(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      await Promise.allSettled([accountsDrain, ...inFlightTasks]);
      await conversationAutoCleanup.flush({
        getAccessToken: (accId) => shutdownTokens.get(accId) ?? null,
        timeoutMs: 2500,
      }).catch(() => {});
    },
  };
}
