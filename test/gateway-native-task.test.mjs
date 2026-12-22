import test from "node:test";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Accounts } from "../src/gateway/accounts.mjs";
import { StateStore } from "../src/gateway/state.mjs";
import assert from "node:assert/strict";

import {
  parse,
  lengthDelimited as m,
  varintField as v,
} from "../native-wire/protobuf.mjs";
import { frameGrpcMessage } from "../native-wire/robin-current.mjs";
import { buildConsumerToolInitial } from "../native-wire/consumer-tool-codec.mjs";
import {
  buildTaskDesktopInfo,
  buildRegisterDeviceRequest,
  selectRegisteredDesktopInfo,
  decodeExecuteRemoteToolsResponse,
  parseTaskProcessFrame,
  NativeTaskBridge,
  encodeRemoteToolResultRequest,
  virtualMcpList,
  NATIVE_TASK_CONSTANTS,
} from "../src/gateway/native-task-bridge.mjs";
import { NativeDirectProvider } from "../src/native-provider.mjs";
import { buildCanonicalPrompt, normalizeChatRequest, normalizeResponsesRequest, temporaryChatForAccountModel } from "../src/openai-contract.mjs";
import { compileToolPolicy } from "../src/tool-protocol.mjs";
import { AccountProviderRouter } from "../src/gateway/web-agent-provider.mjs";

const cat = (...parts) => Buffer.concat(parts);
const s = (n, value) => m(n, Buffer.from(String(value), "utf8"));

function one(bytes, number) {
  const found = parse(bytes).filter((f) => f.number === number);
  assert.ok(found.length <= 1, `duplicate field ${number}`);
  return found[0] ?? null;
}

function scalar(field) {
  assert.equal(field?.wire, 0);
  let out = 0n;
  for (let i = 0; i < field.payload.length; i++) {
    const b = field.payload[i];
    out |= BigInt(b & 0x7f) << BigInt(i * 7);
    if (!(b & 0x80)) return Number(out);
  }
  throw new Error("bad varint");
}

function str(bytes, number) {
  const f = one(bytes, number);
  assert.equal(f?.wire, 2);
  return f.payload.toString("utf8");
}

function googleValue(value) {
  if (value === null) return v(1, 0);
  if (typeof value === "string") return s(3, value);
  if (typeof value === "boolean") return v(4, value ? 1 : 0);
  if (typeof value === "object" && !Array.isArray(value)) return m(5, googleStruct(value));
  throw new Error("unsupported test value");
}

function googleStruct(value) {
  return cat(...Object.entries(value).map(([name, item]) =>
    m(1, cat(s(1, name), m(2, googleValue(item))))));
}

test("current Desktop AgentTask ProcessQuery wire carries local remote-device target", () => {
  const deviceId = "11111111-2222-5333-8444-5555555555AA";
  const desktopInfo = buildTaskDesktopInfo(deviceId, "Q7M2N8J4LA", 1_700_000_000_000);
  const wire = buildConsumerToolInitial({
    userText: "native task wire",
    allowNativeTools: true,
    agentChat: true,
    featureMode: NATIVE_TASK_CONSTANTS.TASK_FEATURE_MODE,
    halfCloseFeature: true,
    localSession: true,
    ownedDeviceId: deviceId,
    remoteDeviceName: str(desktopInfo, 1),
    remoteDeviceType: NATIVE_TASK_CONSTANTS.REMOTE_DEVICE_TYPE_MACOS,
    remoteDesktopInfo: desktopInfo,
    modeCategory: 3,
    thinkingLevel: 2,
    temporaryChat: true,
    clientMetadata: {
      clientType: 21,
      languageCode: "en",
      interfaceLanguageCode: "en",
      clientVersion: "1.135.1.1291",
      clientInstanceId: "00000000-0000-4000-8000-000000000000",
      triggerType: 1,
      uiSource: 1,
    },
  });

  const initial = one(wire, 1000);
  assert.equal(initial?.wire, 2);
  const initialFields = parse(initial.payload);
  assert.ok(initialFields.some((f) => f.number === 1010), "half-close feature missing");
  const feature = initialFields.find((f) => f.number === 1001);
  assert.equal(feature?.wire, 2);
  const template = one(feature.payload, 1);
  assert.equal(template?.wire, 2);

  const tf = parse(template.payload);
  assert.equal(scalar(tf.find((f) => f.number === 26)), 41);
  assert.equal(scalar(tf.find((f) => f.number === 49)), 1);
  const target = tf.find((f) => f.number === 51);
  assert.equal(target?.wire, 2);
  assert.equal(str(target.payload, 1), deviceId);
  assert.equal(str(target.payload, 2), "Q7M2N8J4LA");
  assert.deepEqual(one(target.payload, 3)?.payload, desktopInfo);
  assert.equal(scalar(parse(target.payload).find((f) => f.number === 5)), 1);
  assert.equal(scalar(parse(target.payload).find((f) => f.number === 7)), 1);
});

test("ProcessQuery Task parser consumes early 1014 conversation coordinates and half-close", () => {
  const identifiers = cat(s(1, "c_early_task"), m(2, Buffer.from([1, 2, 3])));
  const early = parseTaskProcessFrame(m(1014, m(1, identifiers)));
  assert.equal(early.conversationId, "c_early_task");
  assert.equal(early.completed, false);

  const halfClose = parseTaskProcessFrame(m(1009, Buffer.alloc(0)));
  assert.equal(halfClose.completed, true);
});

test("RegisterDevice uses a deterministic DesktopInfo shape with core Tasks capabilities", () => {
  const deviceId = "AAAAAAAA-BBBB-5CCC-8DDD-EEEEEEEEEEEE";
  const desktop = buildTaskDesktopInfo(deviceId, "gateway", 1_700_000_000_000);
  const df = parse(desktop);
  assert.equal(str(desktop, 1), "gateway");
  assert.equal(str(desktop, 6), deviceId);
  assert.ok(df.some((f) => f.number === 5));
  assert.ok(df.some((f) => f.number === 7));
  assert.equal(scalar(df.find((f) => f.number === 8)), 0);
  assert.equal(scalar(df.find((f) => f.number === 12)), 1);

  const request = buildRegisterDeviceRequest(deviceId, desktop);
  assert.equal(str(request, 2), deviceId);
  assert.equal(one(request, 5)?.wire, 2);
  assert.deepEqual(one(request, 5)?.payload, desktop);
});

test("ListDevices raw DesktopInfo is selected by the registered device ID", () => {
  const wanted = "AAAAAAAA-BBBB-5CCC-8DDD-EEEEEEEEEEEE";
  const otherInfo = buildTaskDesktopInfo("11111111-2222-5333-8444-5555555555AA", "other", 1_700_000_000_000);
  const wantedInfo = buildTaskDesktopInfo(wanted, "wanted", 1_700_000_000_000);
  const listResponse = cat(
    m(1, m(2, otherInfo)),
    m(1, m(2, wantedInfo)),
  );
  assert.deepEqual(selectRegisteredDesktopInfo([listResponse], wanted), wantedInfo);
  assert.equal(selectRegisteredDesktopInfo([listResponse], "FFFFFFFF-FFFF-5FFF-8FFF-FFFFFFFFFFFF"), null);
});

test("ExecuteRemoteTools decodes native ExecuteMcp calls with nested caller arguments", () => {
  const args = googleStruct({
    ServerName: "openai-caller",
    ToolName: "lookup",
    Arguments: { query: "needle", exact: true },
  });
  const fn = cat(s(1, "ExecuteMcp"), s(2, "google-call-1"), m(3, args));
  const response = cat(
    m(2, m(1, fn)),
    s(5, "c_task"),
    v(6, 1),
  );
  const decoded = decodeExecuteRemoteToolsResponse(response);
  assert.equal(decoded.conversationId, "c_task");
  assert.equal(decoded.isLocalExecution, true);
  assert.deepEqual(decoded.calls, [{
    name: "ExecuteMcp",
    id: "google-call-1",
    args: {
      ServerName: "openai-caller",
      ToolName: "lookup",
      Arguments: { query: "needle", exact: true },
    },
  }]);
});

test("ClientFunctionCallResult preserves Google's native call identity and structured MCP output", () => {
  const request = encodeRemoteToolResultRequest([{
    name: "ExecuteMcp",
    id: "google-call-7",
    response: { server: "openai-caller", tool: "lookup", output: "found" },
  }]);
  const result = one(request, 2);
  assert.equal(result?.wire, 2);
  const fn = parse(result.payload).find((f) => f.number === 1);
  assert.equal(fn?.wire, 2);
  assert.equal(str(fn.payload, 1), "ExecuteMcp");
  assert.equal(str(fn.payload, 2), "google-call-7");
  const robinStruct = one(fn.payload, 3);
  assert.equal(robinStruct?.wire, 2);
  const names = parse(robinStruct.payload).map((field) => {
    assert.equal(field.number, 1);
    return str(field.payload, 1);
  });
  assert.deepEqual(names, ["output", "server", "tool"]);
});

test("virtual MCP exposes caller schemas without adding local execution tools", () => {
  const tools = [{
    type: "function",
    function: {
      name: "lookup",
      description: "Look up a value",
      parameters: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
        additionalProperties: false,
      },
    },
  }];
  const listed = virtualMcpList(tools);
  assert.equal(listed.servers.length, 1);
  assert.equal(listed.servers[0].name, "openai-caller");
  assert.equal(listed.servers[0].tools[0].name, "lookup");
  assert.deepEqual(listed.servers[0].tools[0].inputSchema, tools[0].function.parameters);
});

test("native Task prompt replaces fenced prompt-tool protocol instead of stacking both", () => {
  const tools = [{
    type: "function",
    function: {
      name: "lookup",
      description: "Look up",
      parameters: { type: "object", properties: { q: { type: "string" } } },
    },
  }];
  const body = {
    model: "gemini-neon",
    messages: [{ role: "user", content: "use lookup" }],
    tools,
    tool_choice: "auto",
    parallel_tool_calls: true,
  };
  const policy = compileToolPolicy(tools, "auto");
  const built = buildCanonicalPrompt(body, undefined, undefined, policy, undefined, {
    toolInstructionOverride: [
      "# Local Tasks / caller tools",
      'Caller-provided functions are exposed through the local MCP server "openai-caller".',
      "Use ListMcpServers and ExecuteMcp.",
    ].join("\n"),
  });
  assert.match(built.messages[0].content, /Local Tasks \/ caller tools/);
  assert.match(built.messages[0].content, /ExecuteMcp/);
  assert.doesNotMatch(built.messages[0].content, /```tool_call/);
  assert.doesNotMatch(built.messages[0].content, /caller-owned prompt protocol/);
});

test("auto provider routing sends caller functions to Robin and forwards pending-task affinity", () => {
  const accounts = { record: () => ({ providerMode: null }) };
  const robin = {
    runTurn: async () => ({ providerMode: "robin-task" }),
    selectionHintFor: () => ({ preferredAccountId: "acct-task" }),
    sessions: { clear() {} },
    close() {},
  };
  const web = { runTurn: async () => ({ providerMode: "web-agent" }), sessions: new Map(), close() {} };
  const router = new AccountProviderRouter(accounts, { robinProvider: robin, webAgentProvider: web });
  const tool = { type: "function", function: { name: "x", parameters: { type: "object" } } };
  assert.equal(router.modeFor("a", { tools: [tool], tool_choice: "auto" }), "robin");
  assert.equal(router.modeFor("a", { tools: [tool], tool_choice: "none" }), "web-agent");
  assert.deepEqual(router.selectionHintFor("owner", { tools: [tool] }), { preferredAccountId: "acct-task" });
});

// The lifecycle probes use real frame decoding and public request normalization.
// Device registration, ProcessQuery and ExecuteRemoteTools stay entirely local.
const user = { role: "user", content: "Look up one result." };
const lookup = { name: "lookup", parameters: { type: "object", properties: {} } };
const request = { model: "gemini-neon", store: false, messages: [user], tools: [{ type: "function", function: lookup }] };
const modelFrame = (text, done) => m(1003, m(1, cat(
  m(1, m(2, s(1, text))), v(9, done ? 1 : 0), v(11, 0), s(30, "Used 4 Neon High model"),
  v(31, 0), v(41, 3), v(42, 2),
)));
const normalEnd = { type: "end", httpStatus: 200, grpcStatus: 0 };

test("Native Tasks persist one random name per account across restarts and temporary overrides", async (t) => {
  const directory = fs.mkdtempSync(path.join(process.env.PI_SCRATCH_DIR || fs.realpathSync(os.tmpdir()), "task-name-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const original = new StateStore({ directory });
  original.data.accounts.push({ id: "acct" }, { id: "other" });
  original.save();
  const deviceId = "E58C8132-C024-57EA-BD58-156BCF4D9583"; // Existing "acct" UUID
  const previous = process.env.GATEWAY_NATIVE_DEVICE_NAME;
  t.after(() => {
    if (previous === undefined) delete process.env.GATEWAY_NATIVE_DEVICE_NAME;
    else process.env.GATEWAY_NATIVE_DEVICE_NAME = previous;
  });
  let saved;
  for (const configured of ["", "  Study-PC  ", ""]) {
    process.env.GATEWAY_NATIVE_DEVICE_NAME = configured;
    const store = new StateStore({ directory });
    const accounts = new Accounts(store);
    accounts.getValidAccessToken = async () => "fake";
    assert.equal(accounts.record("acct").nativeTaskDeviceName, saved);
    const registrations = [], turns = [];
    const listed = buildTaskDesktopInfo(deviceId, "previous name", 1_700_000_000_000);
    const bridge = new NativeTaskBridge(accounts, {
      enabled: true,
      connect() {
        const client = new EventEmitter();
        client.request = headers => {
          const stream = new EventEmitter();
          stream.end = frame => {
            stream.emit("response", { ":status": 200, "grpc-status": 0 });
            if (headers[":path"].endsWith("/RegisterDevice")) registrations.push(frame.subarray(5));
            else stream.emit("data", frameGrpcMessage(m(1, m(2, listed))));
            stream.emit("end");
          };
          return stream;
        };
        return client;
      },
      openTurn(_, options) {
        turns.push(options);
        return { events: (async function* () {
          yield { type: "frame", bytes: modelFrame("Done", true) };
          yield normalEnd;
        })() };
      },
    });
    assert.equal(registrations.length, 0);
    for (let i = 0; i < 2; i++) await bridge.runTurn("acct", normalizeChatRequest(request), undefined, { owner: "owner" });
    const reloaded = new StateStore({ directory });
    saved ??= reloaded.data.accounts[0].nativeTaskDeviceName;
    assert.match(saved, /^[A-Z][A-Z0-9]{9}$/);
    assert.equal(reloaded.data.accounts[0].nativeTaskDeviceName, saved);
    const expected = configured.trim() || saved;
    assert.equal(registrations.length, 1);
    assert.equal(str(registrations[0], 2), deviceId);
    assert.equal(str(one(registrations[0], 5).payload, 1), expected);
    assert.equal(turns.length, 2);
    for (const turn of turns) {
      assert.equal(turn.ownedDeviceId, deviceId);
      assert.equal(turn.remoteDeviceName, expected);
      assert.deepEqual(turn.remoteDesktopInfo, listed); // Preserve the server's raw normalized descriptor.
    }
    if (!configured) {
      const other = await bridge.ensureRegistered("other", "fake");
      assert.equal(other.deviceName, accounts.record("other").nativeTaskDeviceName);
      assert.notEqual(other.deviceName, saved);
    }
    bridge.close();
    await accounts.close();
  }
});

test("a failed name save never registers a transient device name", async () => {
  const account = { id: "acct" };
  const accounts = new Accounts({ data: { accounts: [account] }, save() { throw Error("disk full"); } });
  let connected = false;
  const bridge = new NativeTaskBridge(accounts, { deviceName: "", openTurn() {}, connect() { connected = true; } });
  await assert.rejects(bridge.ensureRegistered("acct", "fake"), { code: "STATE_SAVE_FAILED" });
  assert.equal(connected, false);
  assert.equal(account.nativeTaskDeviceName, undefined);
  bridge.close();
  await accounts.close();
});

function testTasks(t, { before = "", after = before + "Done", end = normalEnd, stall = false, failWrite = false, failRead = false, ...options } = {}) {
  const stats = { sent: [], phases: [], opened: 0, registered: 0, closed: 0, ended: 0 };
  const gates = new Map();
  const accounts = { getValidAccessToken: async () => "fake" };
  const bridge = new NativeTaskBridge(accounts, {
    enabled: true,
    connect() { throw Error("unexpected network"); },
    openTurn() {
      const id = "c_local_" + (++stats.opened);
      const gate = Promise.withResolvers();
      gates.set(id, gate);
      const early = m(1014, m(1, cat(s(1, id), m(2, Buffer.from([1, 2, 3])))));
      return {
        events: (async function* () {
          yield { type: "frame", bytes: cat(early, modelFrame(before, false)) };
          await gate.promise;
          if (failRead) throw Object.assign(Error("fixture read"), { code: "NATIVE_TURN_FAILED", status: 502 });
          yield { type: "frame", bytes: modelFrame(after, true) };
          if (stall) await new Promise(() => {});
          if (!end) return;
          stats.ended++;
          yield end;
        })(),
        cancel() { stats.closed++; },
      };
    },
    ...options,
  });
  bridge.ensureRegistered = async () => {
    stats.registered++;
    return { deviceId: "local", deviceName: "Test-PC", desktopInfo: Buffer.alloc(0) };
  };
  bridge.openRemoteWithRetry = async (_, id) => {
    let delivered = false;
    return {
      async next() {
        if (delivered) return new Promise(() => {});
        delivered = true;
        return { done: false, value: { type: "calls", conversationId: id, calls: [{
          name: "ExecuteMcp", id: "native-1",
          args: { ServerName: "openai-caller", ToolName: "lookup", Arguments: {} },
        }] } };
      },
      sendResponses(batch) {
        if (failWrite) throw Object.assign(Error("fixture write"), { code: "NATIVE_TASK_STREAM_CLOSED", status: 502 });
        stats.sent.push(...batch);
        gates.get(id).resolve();
      },
      close() {},
    };
  };
  t.after(() => bridge.close());
  const run = (body = normalizeChatRequest(request), owner = "owner") =>
    bridge.runTurn("acct", body, undefined, { owner, onTaskPhase: (phase) => stats.phases.push(phase) });
  return { run, stats, accounts, bridge };
}

function replay(first, strict = false) {
  const calls = structuredClone(first.calls);
  if (strict) calls[0].id = calls[0].id.replace("call_", "call");
  return normalizeChatRequest({ ...request, messages: [
    user, { role: "assistant", content: first.content, tool_calls: calls },
    { role: "tool", tool_call_id: calls[0].id, content: "found" },
  ] });
}

test("structured tools choose ordinary Robin before opening any Task", async (t) => {
  const { bridge, accounts, stats } = testTasks(t);
  const body = normalizeChatRequest({ ...request, response_format: { type: "json_object" } });
  assert.equal(bridge.canHandle(body), false);
  const provider = new NativeDirectProvider(accounts, {
    nativeTaskBridge: bridge,
    openTurn: () => ({
      events: (async function* () {
        yield { type: "frame", bytes: modelFrame('{"ok":true}', true) };
        yield normalEnd;
      })(),
      cancel() {},
    }),
  });
  const result = await provider.runTurn("acct", body, undefined, { owner: "owner", preNormalized: true });
  assert.equal(result.content, '{"ok":true}');
  assert.equal(stats.registered, 0);
  assert.equal(stats.opened, 0);
});

test("strict Chat IDs resume once and emit only the unpublished cumulative suffix", async (t) => {
  const { run, stats, bridge } = testTasks(t, { before: "Checking… " });
  const first = await run();
  assert.equal(first.content, "Checking… ");
  assert.equal(first.nativeEvidence.wireEnded, false);
  assert.equal(stats.ended, 0);
  const second = replay(first, true);
  assert.deepEqual(bridge.selectionHintFor("owner", second), { preferredAccountId: "acct" });
  assert.equal(bridge.selectionHintFor("elsewhere", second), null);
  const result = await run(second);
  assert.equal(result.continued, true);
  assert.equal(result.content, "Done");
  assert.equal(result.nativeEvidence.wireEnded, true);
  assert.equal(result.nativeEvidence.grpcStatus, 0);
  assert.equal(stats.opened, 1);
  assert.equal(stats.ended, 1);
  assert.equal(stats.closed, 1);
  assert.equal(bridge.pending.size, 0);
  assert.deepEqual(stats.phases, ["start", "handoff", "resume", "writing", "queued", "finish"]);
  assert.deepEqual(stats.sent, [{
    name: "ExecuteMcp", id: "native-1",
    response: { server: "openai-caller", tool: "lookup", output: "found" },
  }]);
});

test("Responses replay reuses a single native Task with store:false", async (t) => {
  const { run, stats } = testTasks(t);
  const payload = { model: request.model, tools: [{ type: "function", ...lookup }], store: false };
  const first = await run(normalizeResponsesRequest({ ...payload, input: [user] }).body);
  const call_id = first.calls[0].id;
  const second = normalizeResponsesRequest({ ...payload, input: [
    user, { type: "function_call", name: "lookup", arguments: "{}", call_id },
    { type: "function_call_output", call_id, output: "found" },
  ] }).body;
  const result = await run(second);
  assert.equal(result.content, "Done");
  assert.equal(result.continued, true);
  assert.equal(stats.sent.length, 1);
  assert.equal(stats.opened, 1);
});

test("an alias collision or wrong result leaves the pending stream intact; concurrent replay cannot double-send", async (t) => {
  const { run, stats, bridge } = testTasks(t);
  const second = replay(await run());
  const output = second.messages.at(-1);
  const alias = { ...output, tool_call_id: output.tool_call_id.replace("call_", "call") };
  // Internal guard: the public normalizer also rejects malformed output sets.
  for (const messages of [[...second.messages, alias], [...second.messages.slice(0, -1), { ...output, tool_call_id: "other" }]]) {
    await assert.rejects(run({ ...second, messages }), { code: "INVALID_TOOL_RESULT", status: 400 });
    assert.equal(stats.sent.length, 0);
    assert.equal(bridge.pending.size, 1);
  }
  const active = run(second);
  await assert.rejects(run(second), { code: "NATIVE_TASK_RESUME_IN_PROGRESS", status: 409 });
  assert.equal((await active).content, "Done");
  assert.equal(stats.sent.length, 1);
});

for (const [label, options, code] of [
  ["local write failure", { failWrite: true }, "NATIVE_TASK_STREAM_CLOSED"],
  ["read failure after local write", { failRead: true }, "NATIVE_TURN_FAILED"],
  ["gRPC 13 after completed", { end: { ...normalEnd, grpcStatus: 13 } }, "NATIVE_TURN_FAILED"],
  ["missing gRPC status", { end: { ...normalEnd, grpcStatus: null } }, "NATIVE_TURN_FAILED"],
  ["missing end", { end: null }, "INCOMPLETE_NATIVE_RESPONSE"],
  ["stalled end", { stall: true, terminalGraceMs: 15 }, "NATIVE_TURN_TIMEOUT"],
  ["non-cumulative snapshot", { before: "Checking… ", after: "Done" }, "NON_MONOTONIC_NATIVE_RESPONSE"],
]) {
  test("no false success or fallback on post-handoff " + label, async (t) => {
    const { run, stats, bridge } = testTasks(t, options);
    const second = replay(await run());
    await assert.rejects(run(second), (error) => {
      assert.equal(error.code, code);
      assert.notEqual(error.nativeTaskFallbackSafe, true);
      assert.equal(stats.phases.at(-1), options.failWrite ? "writing" : "queued");
      if (options.failRead) {
        assert.equal(error.nativeEvidence.phase, "read");
        assert.equal(error.nativeEvidence.wireEnded, false);
        assert.equal(error.nativeEvidence.modelCompleted, false);
      }
      if (options.end?.grpcStatus === 13) {
        assert.equal(error.nativeEvidence.phase, "end");
        assert.equal(error.nativeEvidence.grpcStatus, 13);
        assert.equal(error.nativeEvidence.wireEnded, true);
        assert.equal(error.nativeEvidence.modelCompleted, true);
      }
      return true;
    });
    assert.equal(stats.sent.length, options.failWrite ? 0 : 1);
    assert.equal(stats.closed, 1);
    assert.equal(bridge.pending.size, 0);
  });
}

test("pending Tasks expire without any follow-up traffic", async (t) => {
  const { run, stats, bridge } = testTasks(t, { pendingTtlMs: 15 });
  await run();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(bridge.pending.size, 0);
  assert.equal(stats.closed, 1);
});

test("per-owner and global budgets close oldest idle Tasks and clear cancels timers", async (t) => {
  const { run, stats, bridge } = testTasks(t, { maxPending: 2, maxPendingPerOwner: 1 });
  const a = replay(await run(undefined, "a"));
  const b = replay(await run(undefined, "b"));
  const nextA = replay(await run(undefined, "a"));
  assert.equal(bridge.selectionHintFor("a", a), null);
  assert.ok(bridge.selectionHintFor("b", b));
  await run(undefined, "c");
  assert.equal(bridge.selectionHintFor("b", b), null);
  assert.ok(bridge.selectionHintFor("a", nextA));
  assert.equal(stats.closed, 2);
  assert.equal(bridge.pending.size, 2);
  bridge.clear();
  assert.equal(stats.closed, 4);
  assert.equal(bridge.pending.size, 0);
});

test("ineligible histories fall back before registration and pre-aborted requests do not open Tasks", async (t) => {
  const { bridge, stats, run } = testTasks(t);
  const body = normalizeChatRequest(request);
  await assert.rejects(run({ ...body, messages: [...body.messages, { role: "assistant", content: "partial" }] }),
    { code: "NATIVE_TASK_UNAVAILABLE", nativeTaskFallbackSafe: true });
  await assert.rejects(bridge.runTurn("acct", body, undefined, { owner: "owner", signal: AbortSignal.abort() }),
    { code: "NATIVE_TURN_ABORTED", status: 499 });
  assert.deepEqual(stats.phases, ["fallback"]);
  assert.equal(stats.opened, 0);
  assert.equal(stats.registered, 0);
});

test("ordered mode retains native quota downgrade evidence without replaying prompt tools", async t => {
  for (const [reason, code] of [[2, "NATIVE_QUOTA_EXHAUSTED"], [8, "NATIVE_QUOTA_INSUFFICIENT"]]) {
    const { bridge, accounts } = testTasks(t, {
      openTurn() {
        return {
          events: (async function* () {
            yield { type: "frame", bytes: m(1003, m(1, cat(v(11, 1), v(31, reason), v(41, 6)))) };
          })(),
          cancel() {},
        };
      },
    });
    const provider = new NativeDirectProvider(accounts, {
      nativeTaskBridge: bridge,
      openTurn() { throw Error("unexpected prompt fallback"); },
    });
    await assert.rejects(provider.runTurn("acct", normalizeChatRequest(request), undefined,
      { owner: "owner", preNormalized: true, strictAccountOrder: true }),
      error => error.status === 429 && error.code === code && error.nativeEvidence?.downgradeReason === reason);
  }
});

test("ordered Tasks: thrown ProcessQuery HTTP 429 or gRPC 8 reaches routing instead of prompt replay", async t => {
  for (const status of [{ httpStatus: 429 }, { httpStatus: 200, grpcStatus: 8 }]) {
    const { bridge, accounts } = testTasks(t, {
      openTurn() {
        return {
          events: (async function* () { throw Object.assign(Error("synthetic"), { code: "NATIVE_QUOTA_EXHAUSTED", status: 429 }); })(),
          getSafeStatus: () => status, cancel() {},
        };
      },
    });
    let replays = 0;
    const provider = new NativeDirectProvider(accounts, {
      nativeTaskBridge: bridge, openTurn() { replays++; throw Error("unexpected prompt fallback"); },
    });
    await assert.rejects(provider.runTurn("acct", normalizeChatRequest(request), undefined,
      { owner: "owner", preNormalized: true, strictAccountOrder: true }),
      error => error.status === 429 && error.code === "NATIVE_QUOTA_EXHAUSTED" &&
        error.nativeEvidence?.upstreamHttpStatus === status.httpStatus);
    assert.equal(replays, 0);
  }
});

test("per-account privacy invalidation discards pending and late Tasks only for that account", async t => {
  const {run,bridge}=testTasks(t);
  const first=await run();
  assert.equal(bridge.selectionHintFor("owner",replay(first)).preferredAccountId,"acct");
  bridge.clear("other-account");
  assert.equal(bridge.pending.size,1);
  bridge.clear("acct");
  assert.equal(bridge.pending.size,0);
  const started=Promise.withResolvers(), release=Promise.withResolvers();
  const register=bridge.ensureRegistered.bind(bridge);
  bridge.ensureRegistered=async (...args)=>{started.resolve(); await release.promise; return register(...args);};
  const late=run();
  await started.promise;
  bridge.clear("acct"); release.resolve();
  await assert.rejects(late,{code:"NATIVE_TASK_SESSION_CLOSED"});
  assert.equal(bridge.pending.size,0);
});

test("ordinary manual Robin wire omits field 31 but keeps native tools disabled", () => {
  for (const [preference, model, expected] of [[false,"gemini-neon",false],[true,"gemini-neon",true],
     [undefined,"gemini-neon",true],[false,"gemini-flash-lite",true]]) {
    const temporaryChat=temporaryChatForAccountModel({manualModelTemporaryChat:preference},model);
    const wire=buildConsumerToolInitial({userText:"synthetic",temporaryChat,
      modeCategory:model==="gemini-neon" ? 3 : 6, allowNativeTools:false});
    const template=one(one(one(wire,1000).payload,1001).payload,1).payload;
    assert.equal(one(template,31)!==null,expected);
    assert.equal(scalar(one(template,15)),1);
  }
});
