import test from "node:test";
import assert from "node:assert/strict";

import {
  parse,
  lengthDelimited as m,
  varintField as v,
} from "../native-wire/protobuf.mjs";
import { buildConsumerToolInitial } from "../native-wire/consumer-tool-codec.mjs";
import {
  buildTaskDesktopInfo,
  buildRegisterDeviceRequest,
  selectRegisteredDesktopInfo,
  decodeExecuteRemoteToolsResponse,
  parseTaskProcessFrame,
  encodeRemoteToolResultRequest,
  virtualMcpList,
  NATIVE_TASK_CONSTANTS,
} from "../src/gateway/native-task-bridge.mjs";
import { buildCanonicalPrompt } from "../src/openai-contract.mjs";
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
  const desktopInfo = buildTaskDesktopInfo(deviceId, "gemini-app2api", 1_700_000_000_000);
  const wire = buildConsumerToolInitial({
    userText: "native task wire",
    allowNativeTools: true,
    agentChat: true,
    featureMode: NATIVE_TASK_CONSTANTS.TASK_FEATURE_MODE,
    halfCloseFeature: true,
    localSession: true,
    ownedDeviceId: deviceId,
    remoteDeviceName: "gemini-app2api",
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
  assert.equal(str(target.payload, 2), "gemini-app2api");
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
