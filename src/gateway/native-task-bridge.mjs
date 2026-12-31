import crypto from "node:crypto";
import http2 from "node:http2";
import { TextDecoder } from "node:util";

import { connectHttp2, resolveOutboundUserAgent } from "./outbound-proxy.mjs";
import { isGenerationQuotaLimit, quotaDowngradeCode } from "./quota-failover.mjs";
import { safeNativeEvidence } from "./native-evidence.mjs";
import {
  buildContinuationPlan,
  DEFAULT_MAX_CONTINUATION_ENTRIES,
  DEFAULT_MAX_CONTINUATION_PER_OWNER,
  normalizeToolCallIdForPrefixKey,
} from "./continuation-cache.mjs";
import { validateStructuredOutputText } from "./structured-output.mjs";
import { softErrorReason } from "./soft-error.mjs";
import {
  GrpcMessageReader,
  frameGrpcMessage,
  decodeClientGenerateResponseFields,
  decodeContinuationResponse,
} from "../../native-wire/robin-current.mjs";
import {
  parse,
  lengthDelimited as m,
  varintField as v,
  varint,
} from "../../native-wire/protobuf.mjs";
import {
  buildCanonicalPrompt,
  CANONICAL_BUILT,
  MODEL_MODES,
} from "../openai-contract.mjs";
import { RESPONSE_TOOL_IDENTITIES } from "../responses-tool-namespaces.mjs";
import {
  compileToolPolicy,
  isCompiledToolPolicy,
  validateToolCall,
  validateToolCompletion,
  protocolError,
} from "../tool-protocol.mjs";

const ORIGIN = "https://robinfrontend-pa.googleapis.com";
const REGISTER_RPC = "/assistant.mobile.robin.notify.GeminiNotifyService/RegisterDevice";
const LIST_DEVICES_RPC = "/assistant.mobile.robin.notify.GeminiNotifyService/ListDevices";
const REMOTE_RPC = "/assistant.mobile.robin.notify.GeminiNotifyService/ExecuteRemoteTools";
const VIRTUAL_MCP_SERVER = "openai-caller";
const TASK_FEATURE_MODE = 41; // FEATURE_MODE_JANUS_REMY
const REMOTE_DEVICE_TYPE_MACOS = 1;
const DESKTOP_OS_MACOS = 1;
const TARGET_SURFACE_MACOS = 9;
const REGISTER_TTL_MS = 10 * 60_000;
const PENDING_TTL_MS = 9 * 60_000;
const TASK_UPSTREAM_TIMEOUT_MS = 10 * 60_000;
const MAX_TASK_TOOLS = 256;
const MAX_VIRTUAL_MCP_LIST_BYTES = 64 * 1024;
const MAX_NATIVE_TOOL_OUTPUT_BYTES = 256 * 1024;
const CORE_CAPABILITIES = Object.freeze([379, 451, 467, 453, 491, 506, 524]);
const HYDROGEN_ATTRIBUTION = /\bhydrogen\b/i;
const NEON_ATTRIBUTION = /\bneon\b/i;
const CARBON_ATTRIBUTION = /\bcarbon\b/i;
const utf8 = new TextDecoder("utf-8", { fatal: true });

const cat = (...parts) => Buffer.concat(parts);
const s = (n, value) => m(n, Buffer.from(String(value), "utf8"));

function scalar(bytes) {
  let out = 0n;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    out |= BigInt(b & 0x7f) << BigInt(i * 7);
    if (!(b & 0x80)) {
      if (out > BigInt(Number.MAX_SAFE_INTEGER)) throw protocolError("INVALID_NATIVE_TASK_FRAME", 502);
      return Number(out);
    }
  }
  throw protocolError("INVALID_NATIVE_TASK_FRAME", 502);
}

function one(fields, number, { required = false, wire = null } = {}) {
  const found = fields.filter((f) => f.number === number);
  if (found.length > 1) throw protocolError("INVALID_NATIVE_TASK_FRAME", 502);
  if (!found.length) {
    if (required) throw protocolError("INVALID_NATIVE_TASK_FRAME", 502);
    return null;
  }
  if (wire !== null && found[0].wire !== wire) throw protocolError("INVALID_NATIVE_TASK_FRAME", 502);
  return found[0];
}

function textField(fields, number, fallback = "") {
  const f = one(fields, number);
  if (!f) return fallback;
  if (f.wire !== 2) throw protocolError("INVALID_NATIVE_TASK_FRAME", 502);
  try {
    return utf8.decode(f.payload);
  } catch {
    throw protocolError("INVALID_NATIVE_TASK_FRAME", 502);
  }
}

function boolField(fields, number) {
  const f = one(fields, number);
  if (!f) return false;
  if (f.wire !== 0) throw protocolError("INVALID_NATIVE_TASK_FRAME", 502);
  const n = scalar(f.payload);
  if (n !== 0 && n !== 1) throw protocolError("INVALID_NATIVE_TASK_FRAME", 502);
  return n === 1;
}

function fixed64Field(number, value) {
  const b = Buffer.allocUnsafe(8);
  b.writeDoubleLE(value, 0);
  return cat(varint(BigInt(number) * 8n + 1n), b);
}

function googleValue(bytes, depth = 0, budget = { nodes: 0 }) {
  if (++budget.nodes > 4096 || depth > 20) throw protocolError("INVALID_NATIVE_TASK_ARGS", 502);
  const fields = parse(bytes);
  if (fields.length !== 1) throw protocolError("INVALID_NATIVE_TASK_ARGS", 502);
  const f = fields[0];
  if (f.number === 1 && f.wire === 0) return null;
  if (f.number === 2 && f.wire === 1) {
    const n = f.payload.readDoubleLE(0);
    if (!Number.isFinite(n)) throw protocolError("INVALID_NATIVE_TASK_ARGS", 502);
    return n;
  }
  if (f.number === 3 && f.wire === 2) {
    try { return utf8.decode(f.payload); } catch { throw protocolError("INVALID_NATIVE_TASK_ARGS", 502); }
  }
  if (f.number === 4 && f.wire === 0) {
    const n = scalar(f.payload);
    if (n !== 0 && n !== 1) throw protocolError("INVALID_NATIVE_TASK_ARGS", 502);
    return n === 1;
  }
  if (f.number === 5 && f.wire === 2) return decodeGoogleStruct(f.payload, depth + 1, budget);
  if (f.number === 6 && f.wire === 2) {
    return parse(f.payload).map((item) => {
      if (item.number !== 1 || item.wire !== 2) throw protocolError("INVALID_NATIVE_TASK_ARGS", 502);
      return googleValue(item.payload, depth + 1, budget);
    });
  }
  throw protocolError("INVALID_NATIVE_TASK_ARGS", 502);
}

export function decodeGoogleStruct(bytes, depth = 0, budget = { nodes: 0 }) {
  if (++budget.nodes > 4096 || depth > 20) throw protocolError("INVALID_NATIVE_TASK_ARGS", 502);
  const out = {};
  for (const entry of parse(bytes)) {
    if (entry.number !== 1 || entry.wire !== 2) throw protocolError("INVALID_NATIVE_TASK_ARGS", 502);
    const fields = parse(entry.payload);
    const name = textField(fields, 1);
    const valueField = one(fields, 2, { required: true, wire: 2 });
    if (Object.hasOwn(out, name)) throw protocolError("INVALID_NATIVE_TASK_ARGS", 502);
    out[name] = googleValue(valueField.payload, depth + 1, budget);
  }
  return out;
}

function robinValue(value, depth = 0, budget = { nodes: 0 }) {
  if (++budget.nodes > 8192 || depth > 24) throw protocolError("NATIVE_TASK_RESULT_TOO_LARGE", 502);
  if (value === null || value === undefined) return v(1, 0);
  if (typeof value === "boolean") return v(4, value ? 1 : 0);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw protocolError("NATIVE_TASK_RESULT_INVALID", 502);
    return fixed64Field(2, value);
  }
  if (typeof value === "string") {
    if (!value.isWellFormed() || Buffer.byteLength(value, "utf8") > 256 * 1024) throw protocolError("NATIVE_TASK_RESULT_TOO_LARGE", 502);
    return s(3, value);
  }
  if (Array.isArray(value)) {
    const body = cat(...value.map((item) => m(1, robinValue(item, depth + 1, budget))));
    return m(6, body);
  }
  if (typeof value === "object") return m(5, encodeRobinStruct(value, depth + 1, budget));
  throw protocolError("NATIVE_TASK_RESULT_INVALID", 502);
}

export function encodeRobinStruct(value, depth = 0, budget = { nodes: 0 }) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw protocolError("NATIVE_TASK_RESULT_INVALID", 502);
  const keys = Object.keys(value).sort();
  const fields = [];
  for (const name of keys) {
    if (!name.isWellFormed() || Buffer.byteLength(name, "utf8") > 512) throw protocolError("NATIVE_TASK_RESULT_INVALID", 502);
    fields.push(m(1, cat(s(1, name), m(2, robinValue(value[name], depth + 1, budget)))));
  }
  const out = cat(...fields);
  if (out.length > 1024 * 1024) throw protocolError("NATIVE_TASK_RESULT_TOO_LARGE", 502);
  return out;
}

function timestampWire(now = Date.now()) {
  return v(1, Math.floor(now / 1000));
}

function packedInts(number, values) {
  return m(number, cat(...values.map((n) => varint(n))));
}

function validateTaskDeviceName(name) {
  if (typeof name !== "string" || !name.trim() || Buffer.byteLength(name) > 256 || /\p{Cc}/u.test(name)) {
    throw protocolError("INVALID_NATIVE_DEVICE_NAME");
  }
}

export function buildTaskDesktopInfo(deviceId, deviceName, now = Date.now()) {
  validateTaskDeviceName(deviceName);
  const consent = v(2, 3); // NETWORK_ACCESS_ALWAYS: caller harness owns actual tool permission.
  return cat(
    s(1, deviceName),
    m(5, timestampWire(now)),
    s(6, deviceId),
    packedInts(7, CORE_CAPABILITIES),
    v(8, 0),
    m(9, consent),
    v(12, DESKTOP_OS_MACOS),
  );
}

export function buildRegisterDeviceRequest(deviceId, desktopInfo) {
  return cat(
    s(2, deviceId),
    m(4, s(1, "1.8.0")),
    m(5, desktopInfo),
  );
}

function buildListDevicesRequest() {
  return v(4, TARGET_SURFACE_MACOS);
}

export function selectRegisteredDesktopInfo(frames, deviceId) {
  if (!Array.isArray(frames) || typeof deviceId !== "string" || !deviceId) return null;
  for (const frame of frames) {
    if (!Buffer.isBuffer(frame)) continue;
    for (const item of parse(frame)) {
      if (item.number !== 1 || item.wire !== 2) continue;
      const device = parse(item.payload);
      const desktop = one(device, 2);
      if (!desktop || desktop.wire !== 2) continue;
      const info = parse(desktop.payload);
      const id = textField(info, 6, "");
      if (id && id.toUpperCase() === deviceId.toUpperCase()) return Buffer.from(desktop.payload);
    }
  }
  return null;
}

function encodeRemoteConnect(routingKey, deviceId) {
  return m(1, cat(s(1, routingKey), s(2, deviceId)));
}

function encodeFunctionResponse({ name, id, response }) {
  return m(1, cat(s(1, name), s(2, id), m(3, encodeRobinStruct(response))));
}

export function encodeRemoteToolResultRequest(responses) {
  if (!Array.isArray(responses) || !responses.length || responses.length > 32) throw protocolError("INVALID_NATIVE_TASK_RESULT", 502);
  return m(2, cat(...responses.map(encodeFunctionResponse)));
}

export function decodeExecuteRemoteToolsResponse(bytes) {
  const fields = parse(bytes);
  const ack = one(fields, 1);
  const tool = one(fields, 2);
  const complete = one(fields, 3);
  const conversationId = textField(fields, 5, "");
  const local = boolField(fields, 6);
  let connectAck = null;
  if (ack) {
    if (ack.wire !== 2) throw protocolError("INVALID_NATIVE_TASK_FRAME", 502);
    const af = parse(ack.payload);
    connectAck = { connected: boolField(af, 1), sessionId: textField(af, 2, "") };
  }
  let calls = null;
  if (tool) {
    if (tool.wire !== 2) throw protocolError("INVALID_NATIVE_TASK_FRAME", 502);
    calls = parse(tool.payload).map((entry) => {
      if (entry.number !== 1 || entry.wire !== 2) throw protocolError("INVALID_NATIVE_TASK_FRAME", 502);
      const cf = parse(entry.payload);
      const name = textField(cf, 1);
      const id = textField(cf, 2);
      if (!name || !id) throw protocolError("INVALID_NATIVE_TASK_FRAME", 502);
      const argsField = one(cf, 3);
      const args = argsField ? (argsField.wire === 2 ? decodeGoogleStruct(argsField.payload) : (() => { throw protocolError("INVALID_NATIVE_TASK_FRAME", 502); })()) : {};
      return { name, id, args };
    });
  }
  return { connectAck, calls, sessionComplete: Boolean(complete), conversationId, isLocalExecution: local };
}

export function parseTaskProcessFrame(bytes) {
  const outer = parse(bytes);
  let continuationConversationId = "";
  const continuation = one(outer, 1014);
  if (continuation) {
    if (continuation.wire !== 2) throw protocolError("INVALID_NATIVE_TASK_FRAME", 502);
    try {
      continuationConversationId = decodeContinuationResponse(continuation.payload)?.conversationId ?? "";
    } catch {
      throw protocolError("INVALID_NATIVE_TASK_FRAME", 502);
    }
  }

  const halfClose = one(outer, 1009);
  if (halfClose && halfClose.wire !== 2) throw protocolError("INVALID_NATIVE_TASK_FRAME", 502);

  const ext = one(outer, 1003);
  if (!ext) {
    if (!continuationConversationId && !halfClose) return null;
    return {
      conversationId: continuationConversationId,
      requestId: "",
      responseId: null,
      text: null,
      completed: Boolean(halfClose),
      fallback: null,
      downgradeReason: null,
      attribution: null,
      resolvedModeCategory: null,
      thinkingLevel: null,
      hasToolOperations: false,
    };
  }
  if (ext.wire !== 2) throw protocolError("INVALID_NATIVE_TASK_FRAME", 502);
  const wrapper = parse(ext.payload);
  const endOfData = one(wrapper, 2);
  if (endOfData && endOfData.wire !== 2) throw protocolError("INVALID_NATIVE_TASK_FRAME", 502);
  const client = one(wrapper, 1);
  if (!client) {
    if (!continuationConversationId && !endOfData && !halfClose) return null;
    return {
      conversationId: continuationConversationId,
      requestId: "",
      responseId: null,
      text: null,
      completed: Boolean(endOfData || halfClose),
      fallback: null,
      downgradeReason: null,
      attribution: null,
      resolvedModeCategory: null,
      thinkingLevel: null,
      hasToolOperations: false,
    };
  }
  if (client.wire !== 2) throw protocolError("INVALID_NATIVE_TASK_FRAME", 502);
  const fields = parse(client.payload);
  const info = decodeClientGenerateResponseFields(fields, { includeModels: true });
  if (info.hasToolOperations) throw protocolError("UNEXPECTED_INLINE_NATIVE_TOOL_EVENT", 502);
  if (info.models.length > 1) throw protocolError("INVALID_NATIVE_TASK_FRAME", 502);
  const model = info.models[0] ?? null;
  return {
    ...info,
    conversationId: info.conversationId || continuationConversationId,
    completed: Boolean(info.completed || endOfData || halfClose),
    responseId: model?.responseId ?? null,
    text: model?.text ?? null,
  };
}

function rpcError(httpStatus, grpcStatus) {
  if (httpStatus === 401 || httpStatus === 403 || grpcStatus === 7 || grpcStatus === 16) return protocolError("NATIVE_PERMISSION_OR_AUTH", 403);
  if (httpStatus === 429 || grpcStatus === 8) return protocolError("NATIVE_QUOTA_EXHAUSTED", 429);
  if (httpStatus === 503 || grpcStatus === 14) return protocolError("NATIVE_UPSTREAM_UNAVAILABLE", 503);
  return protocolError("NATIVE_TASK_RPC_FAILED", 502);
}

async function unaryRpc(token, path, payload, { timeoutMs = 15_000, connect = connectHttp2 } = {}) {
  let client, request;
  return await new Promise((resolve, reject) => {
    let settled = false, httpStatus = null, grpcStatus = null;
    const reader = new GrpcMessageReader({ maxBytes: 4 * 1024 * 1024 });
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { request?.close?.(); } catch {}
      try { client?.close?.(); } catch {}
      try { client?.destroy?.(); } catch {}
      err ? reject(err) : resolve(value);
    };
    const timer = setTimeout(() => finish(protocolError("NATIVE_TASK_RPC_TIMEOUT", 504)), timeoutMs);
    timer.unref();
    try {
      client = connect(ORIGIN);
      client.once("error", () => finish(protocolError("NATIVE_CONNECTION_FAILED", 502)));
      request = client.request({
        ":method": "POST",
        ":path": path,
        authorization: "Bearer " + token,
        "content-type": "application/grpc",
        te: "trailers",
        "user-agent": resolveOutboundUserAgent(),
      });
      request.on("response", (h) => {
        httpStatus = Number(h[":status"]);
        if (h["grpc-status"] !== undefined) grpcStatus = Number(h["grpc-status"]);
      });
      request.on("trailers", (h) => {
        if (h["grpc-status"] !== undefined) grpcStatus = Number(h["grpc-status"]);
      });
      request.on("error", () => finish(protocolError("NATIVE_STREAM_FAILED", 502)));
      const frames = [];
      request.on("data", (chunk) => {
        try { frames.push(...reader.push(chunk)); } catch { finish(protocolError("NATIVE_FRAME_REJECTED", 502)); }
      });
      request.on("end", () => {
        try { reader.finish(); } catch { return finish(protocolError("NATIVE_FRAME_REJECTED", 502)); }
        if (httpStatus !== 200 || (grpcStatus !== null && grpcStatus !== 0)) return finish(rpcError(httpStatus, grpcStatus));
        finish(null, frames);
      });
      request.end(frameGrpcMessage(payload));
    } catch {
      finish(protocolError("NATIVE_CONNECTION_FAILED", 502));
    }
  });
}

class AsyncQueue {
  constructor() { this.items = []; this.waiter = null; this.error = null; this.done = false; }
  push(value) {
    if (this.done || this.error) return;
    if (this.waiter) { const w = this.waiter; this.waiter = null; w.resolve({ value, done: false }); }
    else this.items.push(value);
  }
  fail(error) {
    if (this.done || this.error) return;
    this.error = error;
    if (this.waiter) { const w = this.waiter; this.waiter = null; w.reject(error); }
  }
  end() {
    if (this.done) return;
    this.done = true;
    if (this.waiter) { const w = this.waiter; this.waiter = null; w.resolve({ done: true }); }
  }
  next() {
    if (this.items.length) return Promise.resolve({ value: this.items.shift(), done: false });
    if (this.error) return Promise.reject(this.error);
    if (this.done) return Promise.resolve({ done: true });
    return new Promise((resolve, reject) => { this.waiter = { resolve, reject }; });
  }
}

class RemoteToolStream {
  constructor(token, routingKey, deviceId, { connect = connectHttp2, timeoutMs = TASK_UPSTREAM_TIMEOUT_MS } = {}) {
    this.token = token; this.routingKey = routingKey; this.deviceId = deviceId;
    this.connect = connect; this.timeoutMs = timeoutMs; this.queue = new AsyncQueue();
    this.client = null; this.request = null; this.closed = false; this.ended = false; this.readySettled = false;
    this.ready = new Promise((resolve, reject) => {
      this.resolveReady = (value) => { if (this.readySettled) return; this.readySettled = true; resolve(value); };
      this.rejectReady = (error) => { if (this.readySettled) return; this.readySettled = true; reject(error); };
    });
  }
  open() {
    const reader = new GrpcMessageReader({ maxBytes: 8 * 1024 * 1024 });
    try {
      this.client = this.connect(ORIGIN);
      this.client.once("error", () => this.fail(protocolError("NATIVE_CONNECTION_FAILED", 502)));
      this.request = this.client.request({
        ":method": "POST",
        ":path": REMOTE_RPC,
        authorization: "Bearer " + this.token,
        "content-type": "application/grpc",
        "grpc-timeout": `${this.timeoutMs}m`,
        te: "trailers",
        "user-agent": resolveOutboundUserAgent(),
      });
      let httpStatus = null, grpcStatus = null;
      this.request.on("response", (h) => {
        httpStatus = Number(h[":status"]);
        if (h["grpc-status"] !== undefined) grpcStatus = Number(h["grpc-status"]);
      });
      this.request.on("trailers", (h) => { if (h["grpc-status"] !== undefined) grpcStatus = Number(h["grpc-status"]); });
      this.request.on("error", () => this.fail(protocolError("NATIVE_STREAM_FAILED", 502)));
      this.request.on("close", () => {
        if (!this.closed && !this.ended) this.fail(protocolError("NATIVE_TASK_STREAM_CLOSED", 502));
      });
      this.request.on("data", (chunk) => {
        try {
          for (const bytes of reader.push(chunk)) {
            const ev = decodeExecuteRemoteToolsResponse(bytes);
            if (ev.connectAck) {
              if (!ev.connectAck.connected) return this.fail(protocolError("NATIVE_TASK_NO_ACTIVE_SESSION", 409));
              this.resolveReady(true);
            }
            if (ev.calls?.length) {
              this.resolveReady(true);
              this.queue.push({ type: "calls", calls: ev.calls, conversationId: ev.conversationId });
            }
            if (ev.sessionComplete) this.queue.push({ type: "complete" });
          }
        } catch (error) { this.fail(error); }
      });
      this.request.on("end", () => {
        try { reader.finish(); } catch { return this.fail(protocolError("NATIVE_FRAME_REJECTED", 502)); }
        if (httpStatus !== 200 || (grpcStatus !== null && grpcStatus !== 0)) return this.fail(rpcError(httpStatus, grpcStatus));
        if (!this.readySettled) return this.fail(protocolError("NATIVE_TASK_STREAM_CLOSED", 502));
        this.ended = true;
        this.queue.end();
      });
      this.request.write(frameGrpcMessage(encodeRemoteConnect(this.routingKey, this.deviceId)));
    } catch {
      this.fail(protocolError("NATIVE_CONNECTION_FAILED", 502));
    }
    return this;
  }
  fail(error) {
    if (this.closed) return;
    this.rejectReady(error); this.queue.fail(error); this.close();
  }
  next() { return this.queue.next(); }
  sendResponses(responses) {
    if (this.closed || !this.request?.writable) throw protocolError("NATIVE_TASK_STREAM_CLOSED", 502);
    this.request.write(frameGrpcMessage(encodeRemoteToolResultRequest(responses)));
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    try { this.request?.close?.(http2.constants.NGHTTP2_CANCEL); } catch {}
    try { this.request?.end?.(); } catch {}
    try { this.client?.close?.(); } catch {}
    try { this.client?.destroy?.(); } catch {}
    this.queue.end();
  }
}

function sleep(ms) { return new Promise((resolve) => { const t = setTimeout(resolve, ms); t.unref?.(); }); }

function continuationBody(body) {
  return body?.store === false ? { ...body, store: null } : body;
}

function canonicalRemoteName(name) {
  const n = String(name || "").trim().toLowerCase().replaceAll("_", "");
  if (["listmcp", "listmcpservers"].includes(n)) return "ListMcpServers";
  if (["executemcp", "runmcptool"].includes(n)) return "ExecuteMcp";
  return String(name || "");
}

function mcpArguments(args) {
  const raw = args?.Arguments ?? args?.arguments;
  if (raw === undefined || raw === null || raw === "") return {};
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {}
  }
  throw protocolError("INVALID_NATIVE_TASK_ARGS", 502);
}

export function virtualMcpList(tools, filter = "") {
  if (filter && filter !== VIRTUAL_MCP_SERVER) return { servers: [] };
  return {
    servers: [{
      name: VIRTUAL_MCP_SERVER,
      displayName: "OpenAI caller tools",
      description: "Caller-owned functions. Results are supplied by the API client.",
      tools: tools.map((tool) => ({
        name: tool.function.name,
        ...(tool.function.description ? { description: tool.function.description } : {}),
        inputSchema: tool.function.parameters ?? { type: "object", properties: {} },
        toolAnnotations: { destructiveHint: false },
      })),
    }],
  };
}

function truncateNativeToolOutput(value) {
  const text = String(value ?? "");
  if (Buffer.byteLength(text, "utf8") <= MAX_NATIVE_TOOL_OUTPUT_BYTES) return text;
  const suffix = `\n[...output truncated at ${MAX_NATIVE_TOOL_OUTPUT_BYTES} bytes]`;
  const budget = MAX_NATIVE_TOOL_OUTPUT_BYTES - Buffer.byteLength(suffix, "utf8");
  const buf = Buffer.from(text, "utf8");
  let cut = Math.max(0, Math.min(budget, buf.length));
  while (cut > 0 && (buf[cut] & 0xc0) === 0x80) cut--;
  return buf.subarray(0, cut).toString("utf8") + suffix;
}

function taskInstruction(policy, parallelToolCalls = true) {
  const names = [...policy.registry.keys()];
  const choice = policy.forced
    ? `You MUST call the caller tool "${policy.forced}" before giving the final answer.`
    : policy.choice === "required"
      ? "You MUST call at least one caller tool before giving the final answer."
      : "Call a caller tool whenever it is needed; otherwise answer directly.";
  return [
    "# Local Tasks / caller tools",
    `Caller-provided functions are exposed through the local MCP server "${VIRTUAL_MCP_SERVER}".`,
    "Use the native Tasks tools ListMcpServers and ExecuteMcp to inspect and invoke them. Never fabricate an MCP result.",
    "Do not use local filesystem, command, browser, Drive, Workspace, Gmail, or other device tools; only the caller MCP server is authorized.",
    `Available caller tool names: ${JSON.stringify(names)}`,
    choice,
    ...(parallelToolCalls ? [] : ["Request at most one caller function in each native tool batch."]),
  ].join("\n");
}

function publicIdentity(body) {
  return {
    id: "chatcmpl-" + crypto.randomBytes(16).toString("hex"),
    created: Math.floor(Date.now() / 1000),
    model: body.model,
    [RESPONSE_TOOL_IDENTITIES]: body[RESPONSE_TOOL_IDENTITIES],
    requestedThinkingLevel: body.thinking_level,
  };
}

function latestToolResultDelta(body, plan) {
  if (!plan?.canHit || plan.lastAssistantIdx < 0) return null;
  const assistant = body.messages[plan.lastAssistantIdx];
  if (!Array.isArray(assistant?.tool_calls) || !assistant.tool_calls.length) return null;
  const delta = body.messages.slice(plan.lastAssistantIdx + 1);
  if (!delta.length || delta.some((msg) => msg.role !== "tool")) return null;
  return { assistant, delta };
}

function taskError(code, status = 502, fallbackSafe = false) {
  const error = protocolError(code, status);
  if (fallbackSafe) error.nativeTaskFallbackSafe = true;
  return error;
}

function taskPhase(context, phase) {
  // Diagnostics must never interfere with delivery or receive tool contents.
  try { context.onTaskPhase?.(phase); } catch {}
}

class NativeTaskSession {
  constructor(bridge, { accountId, owner, token, deviceId, deviceName, desktopInfo, body, policy, strictAccountOrder }) {
    this.strictAccountOrder = strictAccountOrder;
    this.bridge = bridge; this.accountId = accountId; this.owner = owner; this.token = token;
    this.deviceId = deviceId; this.deviceName = deviceName; this.desktopInfo = desktopInfo;
    this.body = body; this.policy = policy;
    this.turn = null; this.processNext = null; this.remote = null; this.remoteReady = null; this.remoteNext = null;
    this.wireEnded = false; this.terminalWait = null; this.terminalTimer = null;
    this.deliveredChars = 0;
    this.rawText = ""; this.responseId = null; this.conversationId = ""; this.frames = 0; this.receivedBytes = 0;
    this.completed = false; this.observedMode = null; this.observedThinking = null; this.observedAttribution = null; this.downgraded = false; this.pendingBatch = null;
    this.publicCalls = null; this.handedOff = false; this.closed = false; this.resumed = false; this.lastUsedAt = Date.now();
  }

  async start() {
    const built = buildCanonicalPrompt(
      this.body,
      undefined,
      undefined,
      this.policy,
      undefined,
      { toolInstructionOverride: taskInstruction(this.policy, this.body.parallel_tool_calls !== false) },
    );
    this.expiresAt = Date.now() + TASK_UPSTREAM_TIMEOUT_MS;
    this.turn = this.bridge.openTurn(this.token, {
      messages: built.messages,
      images: [],
      modeCategory: MODEL_MODES[this.body.model],
      thinkingLevel: this.body.thinking_level,
      temporaryChat: true,
      timeoutMs: TASK_UPSTREAM_TIMEOUT_MS,
      agentChat: true,
      featureMode: TASK_FEATURE_MODE,
      allowNativeTools: true,
      halfCloseFeature: true,
      localSession: true,
      ownedDeviceId: this.deviceId,
      remoteDeviceName: this.deviceName,
      remoteDeviceType: REMOTE_DEVICE_TYPE_MACOS,
      remoteDesktopInfo: this.desktopInfo,
    });
    this.processIter = this.turn.events[Symbol.asyncIterator]();
  }

  async ensureRemote() {
    if (this.remote || this.remoteReady || !this.conversationId) return;
    this.remoteReady = this.bridge.openRemoteWithRetry(this.token, this.conversationId, this.deviceId)
      .then((stream) => { this.remote = stream; this.remoteReady = null; return stream; })
      .catch((error) => { this.remoteReady = null; throw error; });
  }

  result(content, calls = []) {
    const identity = publicIdentity(this.body);
    return {
      ...identity,
      providerMode: "robin-task",
      content,
      calls,
      frames: this.frames,
      thinkingLevel: this.observedThinking ?? this.body.thinking_level,
      resolvedModeCategory: this.observedMode,
      continued: this.resumed,
      revisionCount: 0,
      nativeEvidence: safeNativeEvidence({
        phase: calls.length ? "output" : "validate",
        upstreamHttpStatus: 200,
        wireEnded: this.wireEnded,
        grpcStatus: this.wireEnded ? 0 : null,
        modelCompleted: this.completed,
        frameCount: this.frames,
        receivedBytes: this.receivedBytes,
        observedMode: this.observedMode,
        observedThinking: this.observedThinking,
        nativeTextBytes: Buffer.byteLength(this.rawText),
        nativeShareableTextBytes: Buffer.byteLength(this.rawText),
        nativeThoughtsPresent: false,
        nativeThoughtBytes: 0,
        nativeStructuredOutputPresent: Boolean(this.body.response_format),
        nativeRefusalPresent: false,
      }),
    };
  }

  modeEvidenceReady() {
    const requested = MODEL_MODES[this.body.model];
    if (this.downgraded) return true;
    if (!Number.isSafeInteger(requested) || this.observedMode === null || this.observedMode === undefined) return false;
    if (this.observedMode !== requested) return true;
    const attribution = this.observedAttribution ?? "";
    if (this.body.model === "gemini-hydrogen") return HYDROGEN_ATTRIBUTION.test(attribution);
    if (this.body.model === "gemini-neon" || this.body.model === "gemini-argon") return NEON_ATTRIBUTION.test(attribution);
    if (this.body.model === "gemini-carbon") return CARBON_ATTRIBUTION.test(attribution);
    return true;
  }

  validateMode() {
    const requested = MODEL_MODES[this.body.model];
    if (this.downgraded || (Number.isSafeInteger(requested) && this.observedMode !== requested)) {
      throw taskError("MODEL_DOWNGRADE_REJECTED", 502, !this.handedOff);
    }
    const attribution = this.observedAttribution ?? "";
    if (this.body.model === "gemini-hydrogen" && !HYDROGEN_ATTRIBUTION.test(attribution)) {
      throw taskError("MODEL_DOWNGRADE_REJECTED", 502, !this.handedOff);
    }
    if ((this.body.model === "gemini-neon" || this.body.model === "gemini-argon") && !NEON_ATTRIBUTION.test(attribution)) {
      throw taskError("MODEL_DOWNGRADE_REJECTED", 502, !this.handedOff);
    }
    if (this.body.model === "gemini-carbon" && !CARBON_ATTRIBUTION.test(attribution)) {
      throw taskError("MODEL_DOWNGRADE_REJECTED", 502, !this.handedOff);
    }
  }

  handoff() {
    this.validateMode();
    this.handedOff = true;
    // ProcessQuery carries cumulative snapshots for one response. Each caller
    // round must publish only the portion not already returned with a tool.
    const content = this.rawText.slice(this.deliveredChars);
    this.deliveredChars = this.rawText.length;
    return this.result(content, this.publicCalls);
  }

  finishWire(event) {
    this.wireEnded = true;
    this.endEvent = event;
    const http = event.httpStatus;
    const grpc = event.grpcStatus;
    if (http === 429 || grpc === 8) throw taskError("NATIVE_RATE_LIMITED", 429);
    if (http === 401 || grpc === 16) throw taskError("NATIVE_AUTH_REJECTED");
    if (http === 403 || grpc === 7) throw taskError("NATIVE_PERMISSION_REJECTED");
    if (http === 200 && grpc === 9) throw taskError("NATIVE_PRECONDITION_REQUIRED");
    if (http === 503 || grpc === 14) throw taskError("NATIVE_UPSTREAM_UNAVAILABLE", 503);
    if (http !== 200 || grpc !== 0) throw taskError("NATIVE_TURN_FAILED");
    if (!this.completed) throw taskError("INCOMPLETE_NATIVE_RESPONSE");
    return this.finalResult();
  }

  finalResult() {
    this.validateMode();
    validateToolCompletion([], this.policy);
    let content = this.rawText.slice(this.deliveredChars);
    if (this.body.response_format) content = validateStructuredOutputText(content, this.body.response_format);
    if (!this.body.response_format && softErrorReason(content, this.body, 0)) throw taskError("NATIVE_SOFT_ERROR_RESPONSE", 502, !this.handedOff);
    if (!content.trim()) throw taskError("EMPTY_NATIVE_RESPONSE", 502, !this.handedOff);
    return this.result(content, []);
  }

  classifyBatch(calls) {
    const items = [];
    const publicCalls = [];
    for (const call of calls) {
      const name = canonicalRemoteName(call.name);
      if (name === "ListMcpServers") {
        const filter = String(call.args?.ServerName ?? call.args?.server_name ?? "").trim();
        items.push({ call, response: virtualMcpList(this.body.tools, filter) });
        continue;
      }
      if (name === "ExecuteMcp") {
        const server = String(call.args?.ServerName ?? call.args?.server_name ?? "").trim();
        const toolName = String(call.args?.ToolName ?? call.args?.tool_name ?? "").trim();
        if (server !== VIRTUAL_MCP_SERVER) {
          items.push({ call, response: { error: `Unknown MCP server: '${server}'. Use list_mcp to see available servers.` } });
          continue;
        }
        if (!this.policy.registry.has(toolName)) {
          items.push({ call, response: { error: `Unknown caller tool: '${toolName}'.` } });
          continue;
        }
        let args;
        try {
          args = mcpArguments(call.args);
          validateToolCall(toolName, args, this.policy, { status: 502 });
        } catch {
          items.push({ call, response: { error: "Caller tool arguments did not match the declared schema." } });
          continue;
        }
        const publicId = "call_" + crypto.randomBytes(12).toString("hex");
        const publicCall = { id: publicId, type: "function", function: { name: toolName, arguments: JSON.stringify(args) } };
        items.push({ call, publicId, toolName, response: null });
        publicCalls.push(publicCall);
        continue;
      }
      if (this.policy.registry.has(call.name)) {
        let args = call.args ?? {};
        try { validateToolCall(call.name, args, this.policy, { status: 502 }); }
        catch {
          items.push({ call, response: { error: "Caller tool arguments did not match the declared schema." } });
          continue;
        }
        const publicId = "call_" + crypto.randomBytes(12).toString("hex");
        const publicCall = { id: publicId, type: "function", function: { name: call.name, arguments: JSON.stringify(args) } };
        items.push({ call, publicId, toolName: call.name, response: null });
        publicCalls.push(publicCall);
        continue;
      }
      items.push({ call, response: { error: "This device exposes caller-provided MCP tools only." } });
    }
    if (this.body.parallel_tool_calls === false && publicCalls.length > 1) throw taskError("PARALLEL_TOOL_CALLS_DISABLED", 502, !this.handedOff);
    return { items, publicCalls };
  }

  async handleRemoteCalls(calls) {
    const { items, publicCalls } = this.classifyBatch(calls);
    if (!publicCalls.length) {
      this.remote.sendResponses(items.map(({ call, response }) => ({ name: call.name, id: call.id, response })));
      return null;
    }
    validateToolCompletion(publicCalls, this.policy);
    this.pendingBatch = items;
    this.publicCalls = publicCalls;
    if (!this.modeEvidenceReady()) return null;
    return this.handoff();
  }

  prepareToolResults(body, plan) {
    const delta = latestToolResultDelta(body, plan);
    if (!delta || !this.pendingBatch || !this.publicCalls) throw taskError("NATIVE_TASK_SESSION_MISS", 409, true);
    // The prefix key accepts OpenClaw's strict IDs. Compare on the same basis
    // and reject duplicate/alias collisions before taking the one-shot stream.
    const outputs = new Map();
    for (const msg of delta.delta) {
      const id = normalizeToolCallIdForPrefixKey(msg.tool_call_id);
      if (!id || outputs.has(id)) throw taskError("INVALID_TOOL_RESULT", 400);
      outputs.set(id, typeof msg.content === "string" ? msg.content : "");
    }
    if (outputs.size !== this.publicCalls.length || this.publicCalls.some(({ id }) => !outputs.has(id))) {
      throw taskError("INVALID_TOOL_RESULT", 400);
    }
    return this.pendingBatch.map((item) => {
      if (item.response !== null) return { name: item.call.name, id: item.call.id, response: item.response };
      const output = truncateNativeToolOutput(outputs.get(item.publicId));
      return {
        name: item.call.name,
        id: item.call.id,
        response: item.toolName
          ? { server: VIRTUAL_MCP_SERVER, tool: item.toolName, output }
          : { output },
      };
    });
  }

  resumeWithToolResults(body, responses) {
    this.pendingBatch = null;
    this.publicCalls = null;
    this.body = body;
    this.resumed = true;
    this.lastUsedAt = Date.now();
    this.remote.sendResponses(responses);
  }

  async advance() {
    try {
      return await this.readTurn();
    } catch (error) {
      const status = this.turn?.getSafeStatus?.() ?? {};
      error.nativeEvidence ??= safeNativeEvidence({
        phase: this.completed || this.wireEnded ? "end" : "read",
        downgradeReason: this.quotaReason,
        upstreamHttpStatus: this.endEvent?.httpStatus ?? status.httpStatus,
        grpcStatus: this.endEvent?.grpcStatus ?? status.grpcStatus,
        upstreamMessage: status.grpcMessage,
        wireEnded: this.wireEnded,
        modelCompleted: this.completed,
        frameCount: this.frames,
        receivedBytes: this.receivedBytes,
      });
      throw error;
    } finally {
      clearTimeout(this.terminalTimer);
    }
  }

  async readTurn() {
    for (;;) {
      if (this.closed) throw taskError("NATIVE_TASK_SESSION_CLOSED", 502, !this.handedOff);
      if (!this.processNext) this.processNext = this.processIter.next().then((r) => ({ source: "process", r }));
      const waits = [this.processNext];
      if (this.completed) {
        // Model completion can precede error trailers. Drain ProcessQuery
        // under a single bounded deadline, not a new timeout per frame.
        waits.push(this.terminalWait);
      } else {
        if (this.remote && !this.remoteNext) this.remoteNext = this.remote.next().then((r) => ({ source: "remote", r }));
        if (this.remoteNext) waits.push(this.remoteNext);
        if (this.remoteReady) waits.push(this.remoteReady.then(() => ({ source: "remote_ready" })));
      }
      let ev;
      try { ev = await Promise.race(waits); }
      catch (error) { throw taskError(error?.code || "NATIVE_TASK_STREAM_FAILED", error?.status || 502); }

      if (ev.source === "remote_ready") continue;
      if (ev.source === "process") {
        this.processNext = null;
        if (ev.r.done) throw taskError("INCOMPLETE_NATIVE_RESPONSE", 502, !this.handedOff);
        const event = ev.r.value;
        if (event.type === "frame") {
          this.frames++;
          this.receivedBytes += event.bytes?.length ?? 0;
          const info = parseTaskProcessFrame(event.bytes);
          if (!info) continue;
          if (this.strictAccountOrder && quotaDowngradeCode(info.downgradeReason)) {
            this.quotaReason = info.downgradeReason;
            throw taskError(quotaDowngradeCode(this.quotaReason), 429);
          }
          if (info.conversationId) {
            if (this.conversationId && info.conversationId !== this.conversationId) throw taskError("NATIVE_TASK_CONVERSATION_CHANGED", 502, !this.handedOff);
            this.conversationId = info.conversationId;
            if (!this.completed && !info.completed) this.ensureRemote();
          }
          if (info.resolvedModeCategory !== null && info.resolvedModeCategory !== undefined) this.observedMode = info.resolvedModeCategory;
          if (info.thinkingLevel !== null && info.thinkingLevel !== undefined) this.observedThinking = info.thinkingLevel;
          if (typeof info.attribution === "string" && info.attribution) this.observedAttribution = info.attribution;
          if (info.fallback === 1 || (Number.isSafeInteger(info.downgradeReason) && info.downgradeReason !== 0)) this.downgraded = true;
          if (info.responseId) {
            if (this.responseId && info.responseId !== this.responseId) throw taskError("NON_MONOTONIC_NATIVE_RESPONSE", 502, !this.handedOff);
            this.responseId = info.responseId;
          }
          if (typeof info.text === "string") {
            if (this.rawText && !info.text.startsWith(this.rawText)) throw taskError("NON_MONOTONIC_NATIVE_RESPONSE", 502, !this.handedOff);
            this.rawText = info.text;
          }
          if (info.completed && !this.completed) {
            if (this.publicCalls?.length) throw taskError("NATIVE_TASK_COMPLETED_BEFORE_TOOL_RESULT", 502, !this.handedOff);
            this.completed = true;
            this.terminalWait = new Promise((_, reject) => {
              this.terminalTimer = setTimeout(() => reject(taskError("NATIVE_TURN_TIMEOUT", 504)), this.bridge.terminalGraceMs);
            });
          }
          if (this.publicCalls?.length && this.modeEvidenceReady()) return this.handoff();
        } else if (event.type === "end") {
          return this.finishWire(event);
        }
        continue;
      }

      if (ev.source === "remote") {
        this.remoteNext = null;
        if (ev.r.done) {
          this.remote = null;
          if (!this.completed) throw taskError("NATIVE_TASK_STREAM_CLOSED", 502, !this.handedOff);
          continue;
        }
        const event = ev.r.value;
        if (event.type === "complete") continue;
        if (event.type === "calls") {
          if (event.conversationId && this.conversationId && event.conversationId !== this.conversationId) throw taskError("NATIVE_TASK_CONVERSATION_CHANGED", 502, !this.handedOff);
          const result = await this.handleRemoteCalls(event.calls);
          if (result) return result;
        }
      }
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try { this.turn?.cancel?.(); } catch {}
    try { this.remote?.close?.(); } catch {}
    const pendingRemote = this.remoteReady;
    this.remoteReady = null;
    if (pendingRemote) {
      Promise.resolve(pendingRemote).then((stream) => stream?.close?.()).catch(() => {});
    }
  }
}

export class NativeTaskBridge {
  constructor(accounts, {
    openTurn,
    connect = connectHttp2,
    enabled = process.env.GATEWAY_NATIVE_CALLER_TOOLS !== "0",
    deviceName = process.env.GATEWAY_NATIVE_DEVICE_NAME ?? "",
    registerTtlMs = REGISTER_TTL_MS,
    pendingTtlMs = PENDING_TTL_MS,
    maxPending = DEFAULT_MAX_CONTINUATION_ENTRIES,
    maxPendingPerOwner = DEFAULT_MAX_CONTINUATION_PER_OWNER,
    terminalGraceMs = 2_000,
  } = {}) {
    if (!accounts || typeof openTurn !== "function") throw new TypeError("accounts and openTurn required");
    for (const limit of [pendingTtlMs, maxPending, maxPendingPerOwner, terminalGraceMs]) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 0x7fffffff) throw new RangeError("invalid native task limit");
    }
    this.deviceNameOverride = deviceName.trim();
    if (this.deviceNameOverride) validateTaskDeviceName(this.deviceNameOverride);
    this.maxPending = maxPending; this.maxPendingPerOwner = maxPendingPerOwner;
    this.terminalGraceMs = terminalGraceMs;
    this.resuming = new Set();
    this.activeHandoffs = new Set();
    this.accounts = accounts; this.openTurn = openTurn; this.connect = connect;
    this.enabled = enabled; this.registerTtlMs = registerTtlMs; this.pendingTtlMs = pendingTtlMs;
    this.registered = new Map(); this.registering = new Map(); this.pending = new Map(); this.closed = false;
  }

  canHandle(body) {
    if (this.closed || !this.enabled || !body || body.native_search || body.native_youtube || body.response_format) return false;
    if (!Array.isArray(body.tools) || body.tools.length === 0 || body.tools.length > MAX_TASK_TOOLS) return false;
    if (body.tool_choice === "none") return false;
    const built = body[CANONICAL_BUILT];
    if (built?.images?.length) return false;
    try {
      if (Buffer.byteLength(JSON.stringify(virtualMcpList(body.tools)), "utf8") > MAX_VIRTUAL_MCP_LIST_BYTES) return false;
    } catch {
      return false;
    }
    return true;
  }

  deviceFor(accountId) {
    const account = this.accounts.record(accountId);
    const seed = String(account.googleSubject || account.id || accountId);
    const b = crypto.createHash("sha256").update("gemini-app2api-native-task\0" + seed).digest().subarray(0, 16);
    b[6] = (b[6] & 0x0f) | 0x50;
    b[8] = (b[8] & 0x3f) | 0x80;
    const h = b.toString("hex").toUpperCase();
    return `${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20)}`;
  }

  async ensureRegistered(accountId, token) {
    const deviceId = this.deviceFor(accountId);
    const prior = this.registered.get(accountId);
    if (prior?.deviceId === deviceId && Date.now() - prior.at < this.registerTtlMs) {
      return { deviceId, deviceName: prior.deviceName, desktopInfo: prior.desktopInfo };
    }
    const inFlight = this.registering.get(accountId);
    if (inFlight) return await inFlight;
    const promise = (async () => {
      const deviceName = this.deviceNameOverride || this.accounts.getOrCreateTaskDeviceName(accountId);
      const registeredDesktopInfo = buildTaskDesktopInfo(deviceId, deviceName);
      await unaryRpc(token, REGISTER_RPC, buildRegisterDeviceRequest(deviceId, registeredDesktopInfo), { connect: this.connect });
      let desktopInfo = registeredDesktopInfo;
      try {
        const frames = await unaryRpc(token, LIST_DEVICES_RPC, buildListDevicesRequest(), { connect: this.connect });
        desktopInfo = selectRegisteredDesktopInfo(frames, deviceId) ?? registeredDesktopInfo;
      } catch {
        // RegisterDevice already succeeded; ListDevices is only used to mirror
        // Google's server-normalized remote_device_target.desktop_device_info.
      }
      this.registered.set(accountId, { deviceId, deviceName, desktopInfo, at: Date.now() });
      return { deviceId, deviceName, desktopInfo };
    })();
    this.registering.set(accountId, promise);
    try { return await promise; }
    finally { if (this.registering.get(accountId) === promise) this.registering.delete(accountId); }
  }

  async openRemoteWithRetry(token, conversationId, deviceId) {
    let last = null;
    for (let attempt = 0; attempt < 6; attempt++) {
      const stream = new RemoteToolStream(token, conversationId, deviceId, { connect: this.connect }).open();
      try {
        let timer;
        try {
          await Promise.race([
            stream.ready,
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(taskError("NATIVE_TASK_CONNECT_TIMEOUT", 504)), 3500);
              timer.unref?.();
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
        return stream;
      } catch (error) {
        stream.close();
        last = error;
        if (!["NATIVE_TASK_NO_ACTIVE_SESSION", "NATIVE_TASK_CONNECT_TIMEOUT"].includes(error?.code)) throw error;
        await sleep(Math.min(1200, 120 * (2 ** attempt)));
      }
    }
    throw last ?? taskError("NATIVE_TASK_NO_ACTIVE_SESSION", 409);
  }

  removePending(key, close = true) {
    const entry = this.pending.get(key);
    if (!entry) return;
    this.pending.delete(key);
    clearTimeout(entry.timer);
    if (close) entry.session.close();
  }

  prune() {
    const now = Date.now();
    for (const [key, entry] of this.pending) {
      if (now >= entry.expiresAt) this.removePending(key);
    }
  }

  key(owner, hash) { return owner && hash ? owner + "\0" + hash : ""; }

  selectionHintFor(owner, body) {
    if (!this.canHandle(body) || typeof owner !== "string" || !owner) return null;
    this.prune();
    const policy = isCompiledToolPolicy(body[CANONICAL_BUILT]?.policy)
      ? body[CANONICAL_BUILT].policy
      : compileToolPolicy(body.tools, body.tool_choice);
    const plan = buildContinuationPlan(continuationBody(body), { compiledPolicy: policy });
    const entry = plan.canHit ? this.pending.get(this.key(owner, plan.prefixHash)) : null;
    return entry ? { preferredAccountId: entry.accountId } : null;
  }

  async runTurn(accountId, body, onDelta = () => {}, context = {}) {
    const guard = { accountId, current: true };
    this.activeHandoffs.add(guard);
    try {
      const result = await this.runTask(accountId, body, context, guard);
      taskPhase(context, result.calls?.length ? "handoff" : "finish");
      return result;
    } catch (error) {
      if (error?.nativeTaskFallbackSafe) taskPhase(context, "fallback");
      throw error;
    } finally {
      this.activeHandoffs.delete(guard);
    }
  }

  async runTask(accountId, body, context, guard) {
    if (!this.canHandle(body) || typeof context.owner !== "string" || !context.owner) throw taskError("NATIVE_TASK_UNAVAILABLE", 501, true);
    this.prune();
    const policy = isCompiledToolPolicy(body[CANONICAL_BUILT]?.policy)
      ? body[CANONICAL_BUILT].policy
      : compileToolPolicy(body.tools, body.tool_choice);
    const plan = buildContinuationPlan(continuationBody(body), { compiledPolicy: policy });
    // Do not start a task whose first handoff could never be resumed.
    if (!plan.canSeed) throw taskError("NATIVE_TASK_UNAVAILABLE", 501, true);
    if (context.signal?.aborted) throw taskError("NATIVE_TURN_ABORTED", 499);
    const pendingKey = plan.canHit ? this.key(context.owner, plan.prefixHash) : "";
    if (this.resuming.has(pendingKey)) throw taskError("NATIVE_TASK_RESUME_IN_PROGRESS", 409);
    const entry = pendingKey ? this.pending.get(pendingKey) : null;

    if (entry) {
      if (entry.accountId !== accountId) throw taskError("NATIVE_TASK_ACCOUNT_MISMATCH", 409, true);
      taskPhase(context, "resume");
      const responses = entry.session.prepareToolResults(body, plan);
      this.removePending(pendingKey, false);
      this.resuming.add(pendingKey);
      const abort = () => entry.session.close();
      context.signal?.addEventListener("abort", abort, { once: true });
      try {
        if (context.signal?.aborted) throw taskError("NATIVE_TURN_ABORTED", 499, false);
        taskPhase(context, "writing");
        entry.session.resumeWithToolResults(body, responses);
        // sendResponses only queues a local HTTP/2 write; it is not an upstream acknowledgement.
        taskPhase(context, "queued");
        const result = await entry.session.advance();
        if (result.calls?.length) this.storePending(context.owner, accountId, body, policy, plan, entry.session, result, guard);
        else entry.session.close();
        return result;
      } catch (error) {
        entry.session.close();
        throw error;
      } finally {
        this.resuming.delete(pendingKey);
        context.signal?.removeEventListener("abort", abort);
      }
    }

    if (latestToolResultDelta(body, plan)) throw taskError("NATIVE_TASK_SESSION_MISS", 409, true);

    taskPhase(context, "start");
    let token, device;
    try {
      token = await this.accounts.getValidAccessToken(accountId, { accountTest: context.accountTest === true });
      if (context.signal?.aborted) throw taskError("NATIVE_TURN_ABORTED", 499);
      device = await this.ensureRegistered(accountId, token);
    } catch (error) {
      if (context.signal?.aborted) throw taskError("NATIVE_TURN_ABORTED", 499);
      const wrapped = taskError(error?.code || "NATIVE_TASK_REGISTER_FAILED", error?.status || 502, true);
      wrapped.nativeEvidence = error?.nativeEvidence;
      throw wrapped;
    }

    const session = new NativeTaskSession(this, {
      accountId, owner: context.owner, token, deviceId: device.deviceId, deviceName: device.deviceName, desktopInfo: device.desktopInfo,
      body, policy, strictAccountOrder: context.strictAccountOrder === true,
    });
    const abort = () => session.close();
    context.signal?.addEventListener("abort", abort, { once: true });
    try {
      if (context.signal?.aborted) throw taskError("NATIVE_TURN_ABORTED", 499);
      await session.start();
      const result = await session.advance();
      if (result.calls?.length) this.storePending(context.owner, accountId, body, policy, plan, session, result, guard);
      else session.close();
      return result;
    } catch (error) {
      session.close();
      if (!session.handedOff) {
        // A rejected ProcessQuery can terminate by throwing, before a wire
        // end event. In strict mode leave that decision to the account pool
        // instead of masking the 429 with a prompt-tool replay.
        error.nativeTaskFallbackSafe = !session.quotaReason && !session.completed && !session.wireEnded &&
          !context.signal?.aborted && !(session.strictAccountOrder && isGenerationQuotaLimit(error));
      }
      throw error;
    } finally {
      context.signal?.removeEventListener("abort", abort);
    }
  }

  storePending(owner, accountId, body, policy, plan, session, result, guard) {
    if (guard?.current === false) throw taskError("NATIVE_TASK_SESSION_CLOSED");
    const hash = plan.computeNextPrefixHash({ role: "assistant", content: result.content ?? "", tool_calls: result.calls ?? [] });
    if (!hash) {
      session.close();
      throw taskError("NATIVE_TASK_CONTINUATION_UNAVAILABLE", 502, false);
    }
    const key = this.key(owner, hash);
    const now = Date.now();
    const expiresAt = Math.min(now + this.pendingTtlMs, session.expiresAt);
    if (this.closed || now >= expiresAt) throw taskError("NATIVE_TASK_SESSION_CLOSED");
    this.prune();
    this.removePending(key);
    // Evict the oldest idle handoff within this owner's budget first.
    // Actively resuming sessions are no longer in the map.
    const owned = [];
    for (const [id, entry] of this.pending) if (entry.owner === owner) owned.push(id);
    if (owned.length >= this.maxPendingPerOwner) this.removePending(owned[0]);
    if (this.pending.size >= this.maxPending) this.removePending(this.pending.keys().next().value);
    const entry = { owner, accountId, session, expiresAt };
    entry.timer = setTimeout(() => {
      if (this.pending.get(key) === entry) this.removePending(key);
    }, expiresAt - now);
    entry.timer.unref?.();
    this.pending.set(key, entry);
  }

  clear(accountId) {
    for (const guard of this.activeHandoffs) if (!accountId || guard.accountId === accountId) guard.current = false;
    for (const [key, entry] of this.pending) if (!accountId || entry.accountId === accountId) this.removePending(key);
  }

  close() {
    this.closed = true;
    this.clear();
    this.registered.clear();
    this.registering.clear();
  }
}

export const NATIVE_TASK_CONSTANTS = Object.freeze({
  VIRTUAL_MCP_SERVER,
  TASK_FEATURE_MODE,
  REMOTE_DEVICE_TYPE_MACOS,
});
