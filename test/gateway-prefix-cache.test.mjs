import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fixture, tools, toolBlock } from "./gateway-fixture.mjs";
import { StateStore, parsePrefixCacheEnv } from "../src/gateway/state.mjs";
import {
  ContinuationCache,
  buildContinuationPlan,
  PREFIX_CACHE_BYPASS_REASONS,
  DEFAULT_MAX_CONTINUATION_ENTRIES,
  DEFAULT_MAX_CONTINUATION_PER_OWNER,
  MAX_CONTINUATION_ENTRIES,
  PREFIX_CACHE_MAX_ENTRIES_ENV,
  PREFIX_CACHE_MAX_PER_OWNER_ENV,
  parsePrefixCacheMaxEntriesEnv,
  parsePrefixCacheMaxPerOwnerEnv,
  resolvePrefixCacheLimits,
  resolvePrefixCacheLimitsEnv,
} from "../src/gateway/continuation-cache.mjs";
import { lengthDelimited as m, varintField as v } from "../native-wire/protobuf.mjs";

const contFrame = (convId, token = "tok_opaque_1") =>
  m(1014, m(1, Buffer.concat([
    m(1, Buffer.from(convId, "utf8")),
    m(2, Buffer.from(token, "utf8")),
  ])));

const responseFrame = (text, { convId = null, mode = 3, thinking = 2, attribution = "Used 4 Neon High model", completed = true } = {}) =>
  m(1003, m(1, Buffer.concat([
    m(1, Buffer.concat([
      m(1, Buffer.from("rc_resp_1")),
      m(2, m(1, Buffer.from(text, "utf8"))),
    ])),
    ...(convId ? [m(2, Buffer.concat([m(1, Buffer.from(convId, "utf8")), m(2, Buffer.from("req_1"))]))] : []),
    ...(completed ? [v(9, 1)] : []),
    ...(attribution ? [m(30, Buffer.from(attribution, "utf8"))] : []),
    v(41, mode),
    v(42, thinking),
  ])));

const sendChat = (f, body, headers = {}) =>
  f.api("/v1/chat/completions", { method: "POST", body, headers });

const sendResponses = (f, body, headers = {}) =>
  f.api("/v1/responses", { method: "POST", body, headers });

function gateControl() {
  let release;
  const promise = new Promise((resolve) => { release = resolve; });
  return { promise, release };
}

test("prefixCacheEnabled defaults OFF, respects GATEWAY_PREFIX_CACHE env precedence, and toggles live via Admin API", async (t) => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "g2a-pc-state-"));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.equal(parsePrefixCacheEnv(undefined), undefined);
  assert.equal(parsePrefixCacheEnv("1"), true);
  assert.equal(parsePrefixCacheEnv("0"), false);
  assert.throws(() => parsePrefixCacheEnv("yes"), { code: "INVALID_PREFIX_CACHE" });

  const sEnv = new StateStore({ directory: dir, prefixCacheDefault: true });
  assert.equal(sEnv.settings().prefixCacheEnabled, true);
  assert.equal(Object.hasOwn(sEnv.data.settings, "prefixCacheEnabled"), false);
  sEnv.updateSettings({ prefixCacheEnabled: false });
  assert.equal(sEnv.settings().prefixCacheEnabled, false);

  const f = await fixture({ accountCount: 1 });
  t.after(f.close);
  assert.equal(f.store.settings().prefixCacheEnabled, false);

  // Invalid type rejected cleanly.
  const bad = await f.admin("settings", { method: "PATCH", body: { prefixCacheEnabled: "true" } });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error.code, "INVALID_SETTINGS");

  // Default OFF: no X-Gemini-Prefix-Cache header, never passes continuation.
  const seen = [];
  f.robin.openTurn = (_token, opts) => {
    seen.push(opts);
    return {
      events: {
        async *[Symbol.asyncIterator]() {
          yield { type: "frame", bytes: contFrame("c_off_1") };
          yield { type: "frame", bytes: responseFrame("Hello!", { convId: "c_off_1" }) };
          yield { type: "end", httpStatus: 200, grpcStatus: 0 };
        },
      },
      cancel() {},
    };
  };
  // store:false is irrelevant while the toggle is off: still no capture, no header.
  const offRes = await sendChat(f, { model: "gemini-neon", store: false, messages: [{ role: "user", content: "Hi" }] });
  assert.equal(offRes.status, 200);
  assert.equal(offRes.headers.get("x-gemini-prefix-cache"), null);
  assert.equal(offRes.headers.get("x-gemini-prefix-cache-reason"), null);
  assert.equal(seen[0].continuation, undefined);
  assert.equal(f.app.overview().prefixCache.enabled, false);
  assert.equal(f.app.overview().prefixCache.entries, 0);

  // Toggle ON live via Admin API.
  const onPatch = await f.admin("settings", { method: "PATCH", body: { prefixCacheEnabled: true } });
  assert.equal(onPatch.status, 200);
  assert.equal((await onPatch.json()).prefixCacheEnabled, true);
  assert.equal(f.app.overview().prefixCache.enabled, true);

  const r1 = await sendChat(f, { model: "gemini-neon", messages: [{ role: "user", content: "Seed turn" }] });
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get("x-gemini-prefix-cache"), "seed");
  assert.equal(f.app.overview().prefixCache.entries, 1);

  // Toggle OFF live -> clears in-memory cursors immediately.
  const offPatch = await f.admin("settings", { method: "PATCH", body: { prefixCacheEnabled: false } });
  assert.equal(offPatch.status, 200);
  assert.equal(f.app.overview().prefixCache.entries, 0);
});

test("multi-turn seed -> delta hit sends only delta with temporaryChat:true, keeps full prompt_tokens + cached_tokens across Chat/Responses & stream/buffered", async (t) => {
  const f = await fixture({ accountCount: 1 });
  t.after(f.close);
  f.store.updateSettings({ prefixCacheEnabled: true });

  const calls = [];
  f.robin.openTurn = (_token, opts) => {
    calls.push({
      temporaryChat: opts.temporaryChat,
      hasContinuation: Buffer.isBuffer(opts.continuation),
      wireText: opts.messages[0].content,
    });
    const idx = calls.length;
    return {
      events: {
        async *[Symbol.asyncIterator]() {
          yield { type: "frame", bytes: contFrame("c_conv_alpha", `tok_${idx}`) };
          yield { type: "frame", bytes: responseFrame(`Reply #${idx}`, { convId: "c_conv_alpha" }) };
          yield { type: "end", httpStatus: 200, grpcStatus: 0 };
        },
      },
      cancel() {},
    };
  };

  const bigSystem = "System ledger padding: " + "A".repeat(4000);
  // Turn 1: buffered Chat seed
  const r1 = await sendChat(f, {
    model: "gemini-neon",
    store: false,
    messages: [
      { role: "system", content: bigSystem },
      { role: "user", content: "First question" },
    ],
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get("x-gemini-prefix-cache"), "seed");
  assert.equal(r1.headers.get("x-gemini-prefix-cache-reason"), null);
  const j1 = await r1.json();
  assert.equal(j1.choices[0].message.content, "Reply #1");
  assert.equal(j1.usage.prompt_tokens_details, undefined);
  assert.equal(calls[0].temporaryChat, true);
  assert.equal(calls[0].hasContinuation, false);
  assert.ok(calls[0].wireText.includes(bigSystem));

  // Turn 2: buffered Chat hit (delta only, full prompt_tokens + cached_tokens > 0!)
  const r2 = await sendChat(f, {
    model: "gemini-neon",
    store: false,
    messages: [
      { role: "system", content: bigSystem },
      { role: "user", content: "First question" },
      { role: "assistant", content: "Reply #1" },
      { role: "user", content: "Second question" },
    ],
  });
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get("x-gemini-prefix-cache"), "hit");
  const j2 = await r2.json();
  assert.equal(j2.choices[0].message.content, "Reply #2");
  assert.equal(calls[1].temporaryChat, true);
  assert.equal(calls[1].hasContinuation, true);
  assert.ok(!calls[1].wireText.includes(bigSystem), "Delta wire prompt must NOT resend full system ledger");
  assert.ok(calls[1].wireText.includes("Second question"));
  assert.ok(j2.usage.prompt_tokens > 1100, `Full prompt_tokens preserved for auto-compaction: ${j2.usage.prompt_tokens}`);
  assert.ok(j2.usage.prompt_tokens_details?.cached_tokens > 900, `Expected cached_tokens > 900, got ${j2.usage.prompt_tokens_details?.cached_tokens}`);
  assert.ok(j2.usage.prompt_tokens_details.cached_tokens <= j2.usage.prompt_tokens);

  // Turn 3: streaming Chat hit from buffered Turn 2 (stream excluded from hash!)
  const r3 = await sendChat(f, {
    model: "gemini-neon",
    stream: true,
    stream_options: { include_usage: true },
    messages: [
      { role: "system", content: bigSystem },
      { role: "user", content: "First question" },
      { role: "assistant", content: "Reply #1" },
      { role: "user", content: "Second question" },
      { role: "assistant", content: "Reply #2" },
      { role: "user", content: "Third question streaming" },
    ],
  });
  assert.equal(r3.status, 200);
  assert.equal(r3.headers.get("x-gemini-prefix-cache"), "hit");
  const sse3 = await r3.text();
  assert.match(sse3, /"cached_tokens":\s*[1-9]\d*/);
  assert.equal(calls[2].hasContinuation, true);

  // Turn 4: /v1/responses non-stream hit -> input_tokens_details.cached_tokens populated!
  const r4 = await sendResponses(f, {
    model: "gemini-neon",
    store: false,
    instructions: bigSystem,
    input: [
      { role: "user", content: "First question" },
      { role: "assistant", content: "Reply #1" },
      { role: "user", content: "Second question" },
      { role: "assistant", content: "Reply #2" },
      { role: "user", content: "Third question streaming" },
      { role: "assistant", content: "Reply #3" },
      { role: "user", content: "Fourth via Responses API" },
    ],
  });
  assert.equal(r4.status, 200);
  assert.equal(r4.headers.get("x-gemini-prefix-cache"), "hit");
  const j4 = await r4.json();
  assert.ok(j4.usage.input_tokens > 1100);
  assert.ok(j4.usage.input_tokens_details?.cached_tokens > 900);
  assert.equal(f.app.overview().prefixCache.hits, 3);
  assert.ok(f.app.overview().prefixCache.savedWireBytes > 10000);
  assert.equal(f.app.overview().prefixCache.bypasses, 0);

  // A fresh Responses store:false conversation can also seed and hit on SSE.
  const options = { model: "gemini-neon", instructions: bigSystem, store: false };
  const user = { role: "user", content: "Fresh Responses turn" };
  const seed = await sendResponses(f, { ...options, input: [user] });
  assert.equal(seed.status, 200);
  assert.equal(seed.headers.get("x-gemini-prefix-cache"), "seed");
  const hit = await sendResponses(f, { ...options, stream: true, input: [
    user, { role: "assistant", content: "Reply #5" }, { role: "user", content: "Continue on SSE" },
  ] });
  assert.equal(hit.status, 200);
  assert.equal(hit.headers.get("x-gemini-prefix-cache"), "hit");
  assert.match(await hit.text(), /"cached_tokens":\s*[1-9]\d*/);
  assert.ok(!calls[5].wireText.includes(bigSystem));
  assert.equal(calls[5].temporaryChat, true);
  assert.equal(calls[5].hasContinuation, true);

  // The opt-in is only for the cursor. Neither endpoint may accept storage.
  for (const response of [
    await sendChat(f, { model: options.model, store: true, messages: [user] }),
    await sendResponses(f, { model: options.model, store: true, input: [user] }),
  ]) {
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, "UNSUPPORTED_STORE");
  }
  assert.equal(calls.length, 6);
});

test("store:false no longer bypasses the ephemeral continuation cursor: seed -> delta hit, absent store reuses the same cursor, store:true stays rejected", async (t) => {
  const f = await fixture({ accountCount: 1 });
  t.after(f.close);
  f.store.updateSettings({ prefixCacheEnabled: true });

  const calls = [];
  f.robin.openTurn = (_token, opts) => {
    const idx = calls.length + 1;
    calls.push({
      temporaryChat: opts.temporaryChat,
      hasContinuation: Buffer.isBuffer(opts.continuation),
      wireText: opts.messages[0].content,
    });
    return {
      events: {
        async *[Symbol.asyncIterator]() {
          yield { type: "frame", bytes: contFrame("c_nostore_1", `tok_${idx}`) };
          yield { type: "frame", bytes: responseFrame(`No-store reply #${idx}`, { convId: "c_nostore_1" }) };
          yield { type: "end", httpStatus: 200, grpcStatus: 0 };
        },
      },
      cancel() {},
    };
  };

  const ledger = "Store:false ledger padding: " + "B".repeat(4000);
  // Turn 1: store:false still seeds (the gateway offers no stored-response surface to decline).
  const r1 = await sendChat(f, {
    model: "gemini-neon",
    store: false,
    messages: [
      { role: "system", content: ledger },
      { role: "user", content: "First no-store question" },
    ],
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get("x-gemini-prefix-cache"), "seed");
  assert.equal(f.app.overview().prefixCache.seeds, 1);
  assert.equal(f.app.overview().prefixCache.bypasses, 0);
  assert.equal(f.app.overview().prefixCache.entries, 1);

  // Turn 2: store:false hits its own cursor and sends only the delta.
  const r2 = await sendChat(f, {
    model: "gemini-neon",
    store: false,
    messages: [
      { role: "system", content: ledger },
      { role: "user", content: "First no-store question" },
      { role: "assistant", content: "No-store reply #1" },
      { role: "user", content: "Second no-store question" },
    ],
  });
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get("x-gemini-prefix-cache"), "hit");
  assert.equal(calls[1].hasContinuation, true);
  assert.ok(!calls[1].wireText.includes(ledger), "Delta wire prompt must NOT resend the prefix");
  const j2 = await r2.json();
  assert.ok(j2.usage.prompt_tokens > 1100);
  assert.ok(j2.usage.prompt_tokens_details?.cached_tokens > 900);
  assert.equal(f.app.overview().prefixCache.bypasses, 0);

  // Turn 3: dropping `store` entirely keeps hitting the same cursor (store is not in the prefix hash).
  const r3 = await sendChat(f, {
    model: "gemini-neon",
    messages: [
      { role: "system", content: ledger },
      { role: "user", content: "First no-store question" },
      { role: "assistant", content: "No-store reply #1" },
      { role: "user", content: "Second no-store question" },
      { role: "assistant", content: "No-store reply #2" },
      { role: "user", content: "Third question without store" },
    ],
  });
  assert.equal(r3.status, 200);
  assert.equal(r3.headers.get("x-gemini-prefix-cache"), "hit");
  assert.equal(f.app.overview().prefixCache.hits, 2);
  assert.equal(f.app.overview().prefixCache.misses, 0);
  assert.equal(f.app.overview().prefixCache.bypasses, 0);

  // /v1/responses with store:false is eligible too (same planner): seed -> hit.
  const respSeed = await sendResponses(f, {
    model: "gemini-neon",
    store: false,
    instructions: ledger,
    input: [{ role: "user", content: "Responses no-store question" }],
  });
  assert.equal(respSeed.status, 200);
  assert.equal(respSeed.headers.get("x-gemini-prefix-cache"), "seed");
  const respHit = await sendResponses(f, {
    model: "gemini-neon",
    store: false,
    instructions: ledger,
    input: [
      { role: "user", content: "Responses no-store question" },
      { role: "assistant", content: "No-store reply #4" },
      { role: "user", content: "Second responses no-store question" },
    ],
  });
  assert.equal(respHit.status, 200);
  assert.equal(respHit.headers.get("x-gemini-prefix-cache"), "hit");
  const jResp = await respHit.json();
  assert.ok(jResp.usage.input_tokens_details?.cached_tokens > 900);
  assert.equal(f.app.overview().prefixCache.bypasses, 0);

  // store:true is still rejected on both surfaces with the same contract error.
  const chatTrue = await sendChat(f, {
    model: "gemini-neon",
    store: true,
    messages: [{ role: "user", content: "Nope" }],
  });
  assert.equal(chatTrue.status, 400);
  assert.equal((await chatTrue.json()).error.code, "UNSUPPORTED_STORE");
  const respTrue = await sendResponses(f, { model: "gemini-neon", store: true, input: "Nope" });
  assert.equal(respTrue.status, 400);
  assert.equal((await respTrue.json()).error.code, "UNSUPPORTED_STORE");
});

test("parallel same-name prompt tools: content:null normalization, canonical arg key order, reversed call_index+name enrichment, and Tool Protocol Reminder", async (t) => {
  const f = await fixture({ accountCount: 1 });
  t.after(f.close);
  f.store.updateSettings({ prefixCacheEnabled: true });

  const tools = [
    {
      type: "function",
      function: {
        name: "read_file",
        description: "Read file",
        parameters: {
          type: "object",
          properties: { path: { type: "string" }, encoding: { type: "string" } },
          required: ["path"],
          additionalProperties: false,
        },
      },
    },
  ];

  const seenWire = [];
  let turnNum = 0;
  f.robin.openTurn = (_token, opts) => {
    turnNum++;
    seenWire.push({ hasCont: Buffer.isBuffer(opts.continuation), text: opts.messages[0].content });
    const n = turnNum;
    return {
      events: {
        async *[Symbol.asyncIterator]() {
          yield { type: "frame", bytes: contFrame("c_tools_1", `tt_${n}`) };
          if (n === 1) {
            const fence = [
              "```tool_call",
              '{"name":"read_file","arguments":{"path":"alpha.txt","encoding":"utf8"}}',
              "```",
              "```tool_call",
              '{"name":"read_file","arguments":{"path":"beta.txt","encoding":"utf8"}}',
              "```",
            ].join("\n");
            yield { type: "frame", bytes: responseFrame(fence, { convId: "c_tools_1" }) };
          } else {
            yield { type: "frame", bytes: responseFrame("Both files verified.", { convId: "c_tools_1" }) };
          }
          yield { type: "end", httpStatus: 200, grpcStatus: 0 };
        },
      },
      cancel() {},
    };
  };

  const r1 = await sendChat(f, {
    model: "gemini-neon",
    store: false,
    tools,
    messages: [{ role: "user", content: "Read alpha and beta" }],
  });
  assert.equal(r1.status, 200);
  const j1 = await r1.json();
  const [c0, c1] = j1.choices[0].message.tool_calls;
  // Parallel fences separated by "\n" produce whitespace-only content; replaying
  // content: null (as OpenAI SDKs do) must still match the seeded prefix hash!
  assert.equal((j1.choices[0].message.content ?? "").trim(), "");

  // Turn 2: Client replays content: null (vs ""), reorders JSON argument keys, and returns tool results in REVERSE order!
  const r2 = await sendChat(f, {
    model: "gemini-neon",
    store: false,
    tools,
    messages: [
      { role: "user", content: "Read alpha and beta" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: c0.id, type: "function", function: { name: "read_file", arguments: '{"encoding":"utf8","path":"alpha.txt"}' } },
          { id: c1.id, type: "function", function: { name: "read_file", arguments: '{"encoding":"utf8","path":"beta.txt"}' } },
        ],
      },
      { role: "tool", tool_call_id: c1.id, content: "BETA_DATA" },
      { role: "tool", tool_call_id: c0.id, content: "ALPHA_DATA" },
    ],
  });
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get("x-gemini-prefix-cache"), "hit");
  assert.equal(seenWire[1].hasCont, true);
  assert.ok(seenWire[1].text.includes(`"tool_call_id":"${c1.id}","call_index":1,"name":"read_file"`));
  assert.ok(seenWire[1].text.includes(`"tool_call_id":"${c0.id}","call_index":0,"name":"read_file"`));
  assert.ok(seenWire[1].text.includes("[Tool Protocol Reminder]"));

  // Turn 3: Changing tool_choice to "none" alters policy hash -> misses cleanly (Full Replay).
  const r3 = await sendChat(f, {
    model: "gemini-neon",
    store: false,
    tools,
    tool_choice: "none",
    messages: [
      { role: "user", content: "Read alpha and beta" },
      { role: "assistant", content: "", tool_calls: [c0, c1] },
      { role: "tool", tool_call_id: c1.id, content: "BETA_DATA" },
      { role: "tool", tool_call_id: c0.id, content: "ALPHA_DATA" },
      { role: "assistant", content: "Both files verified." },
      { role: "user", content: "Summarize without tools" },
    ],
  });
  assert.equal(r3.status, 200);
  assert.equal(r3.headers.get("x-gemini-prefix-cache"), "miss");
  assert.equal(seenWire[2].hasCont, false);
});

test("pre-output stale handle (Frame 3 convId swap) and pre-output rejection fall back seamlessly to Full Replay without tainting account health", async (t) => {
  const f = await fixture({ accountCount: 1 });
  t.after(f.close);
  f.store.updateSettings({ prefixCacheEnabled: true });

  let step = 0;
  const openOpts = [];
  f.robin.openTurn = (_token, opts) => {
    step++;
    openOpts.push({ hasCont: Buffer.isBuffer(opts.continuation), len: opts.messages[0].content.length });
    const current = step;
    return {
      events: {
        async *[Symbol.asyncIterator]() {
          if (current === 1) {
            // Seed with c_original_1
            yield { type: "frame", bytes: contFrame("c_original_1", "tok_1") };
            yield { type: "frame", bytes: responseFrame("Seeded ok", { convId: "c_original_1" }) };
            yield { type: "end", httpStatus: 200, grpcStatus: 0 };
            return;
          }
          if (current === 2) {
            // Delta attempt: Frame 3 returns SWAPPED convId (expired temp chat) BEFORE first text!
            yield { type: "frame", bytes: contFrame("c_brand_new_999", "tok_new") };
            yield { type: "frame", bytes: responseFrame("NO_MEMORY", { convId: "c_brand_new_999" }) };
            yield { type: "end", httpStatus: 200, grpcStatus: 0 };
            return;
          }
          // Step 3: In-place Full Replay fallback on same account!
          yield { type: "frame", bytes: contFrame("c_reseeded_2", "tok_2") };
          yield { type: "frame", bytes: responseFrame("Recovered via full replay!", { convId: "c_reseeded_2" }) };
          yield { type: "end", httpStatus: 200, grpcStatus: 0 };
        },
      },
      cancel() {},
    };
  };

  const r1 = await sendChat(f, {
    model: "gemini-neon",
    messages: [{ role: "user", content: "Remember CODE-9911 " + "X".repeat(1500) }],
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get("x-gemini-prefix-cache"), "seed");

  const r2 = await sendChat(f, {
    model: "gemini-neon",
    messages: [
      { role: "user", content: "Remember CODE-9911 " + "X".repeat(1500) },
      { role: "assistant", content: "Seeded ok" },
      { role: "user", content: "What was the code?" },
    ],
  });
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get("x-gemini-prefix-cache"), "fallback");
  const j2 = await r2.json();
  assert.equal(j2.choices[0].message.content, "Recovered via full replay!");
  // Fallback must reset cached_tokens (no fake cache credit on Full Replay!).
  assert.equal(j2.usage.prompt_tokens_details, undefined);
  assert.equal(openOpts.length, 3);
  assert.equal(openOpts[1].hasCont, true);
  assert.equal(openOpts[2].hasCont, false);
  assert.ok(openOpts[2].len > openOpts[1].len);
  // P0-3: Account must NOT be tainted by the stale handle fallback!
  const acc = f.app.accounts.list()[0];
  assert.equal(f.app.accounts.record(acc.id).lastError ?? null, null);
  assert.equal(f.app.overview().prefixCache.fallbacks, 1);
  // Fallback re-seeded c_reseeded_2 -> entry is ready for Turn 3!
  assert.equal(f.app.overview().prefixCache.entries, 1);
});

test("fail-closed non-commit on suppressed early-stop / convId mismatch, bypasses, mid-turn developer hoist, multi-owner isolation, concurrent fork, churn breaker, and evictions", async (t) => {
  const f = await fixture({ accountCount: 1 });
  t.after(f.close);
  f.store.updateSettings({ prefixCacheEnabled: true });

  // 1) Structured output is still ineligible, including with store:false.
  f.robin.openTurn = () => ({
    events: {
      async *[Symbol.asyncIterator]() {
        yield { type: "frame", bytes: contFrame("c_bypass_1") };
        yield { type: "frame", bytes: responseFrame('{"ok":true}', { convId: "c_bypass_1" }) };
        yield { type: "end", httpStatus: 200, grpcStatus: 0 };
      },
    },
    cancel() {},
  });
  const bypassRes = await sendChat(f, {
    model: "gemini-neon",
    store: false,
    response_format: { type: "json_object" },
    messages: [{ role: "user", content: "Structured no-cache turn" }],
  });
  assert.equal(bypassRes.status, 200);
  assert.equal(bypassRes.headers.get("x-gemini-prefix-cache"), "bypass");
  assert.equal(bypassRes.headers.get("x-gemini-prefix-cache-reason"), "response_format");
  assert.equal(f.app.overview().prefixCache.bypasses, 1);
  assert.equal(f.app.overview().prefixCache.entries, 0);
  assert.equal(f.app.overview().prefixCache.bypasses, 1);

  // Unit & HTTP verification of every fixed low-cardinality bypassReason (#48).
  const bypassCases = [
    [null, "invalid_request"],
    [{ model: "gemini-neon", messages: [] }, "invalid_request"],
    [{ model: "gemini-neon", native_search: true, messages: [{ role: "user", content: "q" }] }, "native_search"],
    [{ model: "gemini-neon", native_youtube: true, messages: [{ role: "user", content: "q" }] }, "native_youtube"],
    [{ model: "gemini-neon", response_format: { type: "json_object" }, messages: [{ role: "user", content: "q" }] }, "response_format"],
    [{ model: "gemini-auto", messages: [{ role: "user", content: "q" }] }, "unsupported_model"],
    [{ model: "gemini-neon", messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] }] }, "media"],
    [{ model: "gemini-neon", messages: [{ role: "user", content: "a" }, { role: "assistant", content: "b" }] }, "trailing_assistant"],
    [{
      model: "gemini-neon",
      messages: [
        { role: "user", content: "collide" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "call_0123456789abcdef01234567", type: "function", function: { name: "f", arguments: "{}" } },
            { id: "call0123456789abcdef01234567", type: "function", function: { name: "f", arguments: "{}" } },
          ],
        },
        { role: "user", content: "next" },
      ],
    }, "tool_id_collision"],
  ];
  for (const [input, expectedReason] of bypassCases) {
    const plan = buildContinuationPlan(input);
    assert.equal(plan.eligible, false);
    assert.equal(plan.bypassReason, expectedReason);
    assert.ok(PREFIX_CACHE_BYPASS_REASONS.includes(expectedReason));
  }
  const eligiblePlan = buildContinuationPlan({ model: "gemini-neon", messages: [{ role: "user", content: "ok" }] });
  assert.equal(eligiblePlan.eligible, true);
  assert.equal(eligiblePlan.bypassReason, null);

  // Eligible seed turn must NOT emit X-Gemini-Prefix-Cache-Reason.
  f.robin.openTurn = () => ({
    events: {
      async *[Symbol.asyncIterator]() {
        yield { type: "frame", bytes: contFrame("c_seed_noreason") };
        yield { type: "frame", bytes: responseFrame("Seed reply", { convId: "c_seed_noreason" }) };
        yield { type: "end", httpStatus: 200, grpcStatus: 0 };
      },
    },
    cancel() {},
  });
  const seedNoReason = await sendChat(f, { model: "gemini-neon", messages: [{ role: "user", content: "Eligible seed no reason" }] });
  assert.equal(seedNoReason.status, 200);
  assert.equal(seedNoReason.headers.get("x-gemini-prefix-cache"), "seed");
  assert.equal(seedNoReason.headers.get("x-gemini-prefix-cache-reason"), null);
  // Clear seed so subsequent checks in this test start from the same 0-entry state.
  await f.admin("settings", { method: "PATCH", body: { prefixCacheEnabled: false } });
  await f.admin("settings", { method: "PATCH", body: { prefixCacheEnabled: true } });

  // 2) convId mismatch between 1014 and 1003 -> fail-closed non-commit (P1-4)
  f.robin.openTurn = () => ({
    events: {
      async *[Symbol.asyncIterator]() {
        yield { type: "frame", bytes: contFrame("c_1014_id") };
        yield { type: "frame", bytes: responseFrame("Mismatch reply", { convId: "c_1003_different" }) };
        yield { type: "end", httpStatus: 200, grpcStatus: 0 };
      },
    },
    cancel() {},
  });
  const mismatchRes = await sendChat(f, {
    model: "gemini-neon",
    messages: [{ role: "user", content: "Check mismatch" }],
  });
  assert.equal(mismatchRes.status, 200);
  assert.equal(f.app.overview().prefixCache.entries, 0);

  // 3) suppressed_after_valid_call -> fail-closed non-commit (P0-2)
  f.robin.openTurn = () => ({
    events: {
      async *[Symbol.asyncIterator]() {
        yield { type: "frame", bytes: contFrame("c_supp_1") };
        const hallu = [
          "```tool_call",
          '{"name":"ping","arguments":{}}',
          "```",
          "[Caller tool result]",
          '{"tool_call_id":"fake","content":"bad"}',
        ].join("\n");
        yield { type: "frame", bytes: responseFrame(hallu, { convId: "c_supp_1" }) };
        yield { type: "end", httpStatus: 200, grpcStatus: 0 };
      },
    },
    cancel() {},
  });
  const suppRes = await sendChat(f, {
    model: "gemini-neon",
    tools: [{ type: "function", function: { name: "ping", parameters: { type: "object", properties: {}, additionalProperties: false } } }],
    messages: [{ role: "user", content: "Call ping" }],
  });
  assert.equal(suppRes.status, 200);
  assert.equal(f.app.overview().prefixCache.entries, 0);

  // 4) Seed valid cursor, then test:
  //    (a) Different API key (multi-owner isolation) misses
  //    (b) Mid-conversation `developer` message in delta fails closed to Full Replay
  //    (c) Concurrent fork hits once (leased) and misses immediately for second branch
  const gates = [];
  let seq = 0;
  f.robin.openTurn = (_token, opts) => {
    seq++;
    const mySeq = seq;
    const gate = mySeq >= 4 && mySeq <= 5 ? gateControl() : null;
    if (gate) gates.push(gate);
    return {
      events: {
        async *[Symbol.asyncIterator]() {
          if (gate) await gate.promise;
          const cid = opts.continuation ? "c_shared_1" : `c_shared_${mySeq}`;
          yield { type: "frame", bytes: contFrame(cid, `t_${mySeq}`) };
          yield { type: "frame", bytes: responseFrame(`Answer ${mySeq}`, { convId: cid }) };
          yield { type: "end", httpStatus: 200, grpcStatus: 0 };
        },
      },
      cancel() { gate?.release(); },
    };
  };

  // Seed with key1
  const seedR = await sendChat(f, { model: "gemini-neon", messages: [{ role: "user", content: "Base prompt" }] });
  assert.equal(seedR.status, 200);
  assert.equal(seedR.headers.get("x-gemini-prefix-cache"), "seed");

  // (a) key2 sends exact same prefix -> MUST miss (owner isolation!)
  const key2 = f.store.createKey("second-owner");
  const owner2Res = await fetch(f.base + "/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key2.key}` },
    body: JSON.stringify({
      model: "gemini-neon",
      messages: [
        { role: "user", content: "Base prompt" },
        { role: "assistant", content: "Answer 1" },
        { role: "user", content: "Follow up from key2" },
      ],
    }),
  });
  assert.equal(owner2Res.status, 200);
  assert.equal(owner2Res.headers.get("x-gemini-prefix-cache"), "miss");

  // (b) key1 sends mid-conversation `developer` message in delta -> MUST NOT hit (Full Replay + seed!)
  const devRes = await sendChat(f, {
    model: "gemini-neon",
    messages: [
      { role: "user", content: "Base prompt" },
      { role: "assistant", content: "Answer 1" },
      { role: "developer", content: "Updated environment constraints" },
      { role: "user", content: "Continue" },
    ],
  });
  assert.equal(devRes.status, 200);
  assert.equal(devRes.headers.get("x-gemini-prefix-cache"), "seed");

  // (c) Concurrent fork on key1's original seeded prefix: 1st gets hit (leased), 2nd misses immediately (zero wait)!
  const forkA = sendChat(f, {
    model: "gemini-neon",
    messages: [
      { role: "user", content: "Base prompt" },
      { role: "assistant", content: "Answer 1" },
      { role: "user", content: "Branch A" },
    ],
  });
  while (gates.length < 1) await new Promise((r) => setTimeout(r, 5));
  const forkB = sendChat(f, {
    model: "gemini-neon",
    messages: [
      { role: "user", content: "Base prompt" },
      { role: "assistant", content: "Answer 1" },
      { role: "user", content: "Branch B" },
    ],
  });
  while (gates.length < 2) await new Promise((r) => setTimeout(r, 5));
  for (const g of gates) g.release();
  const [resA, resB] = await Promise.all([forkA, forkB]);
  assert.equal(resA.status, 200);
  assert.equal(resB.status, 200);
  assert.equal(resA.headers.get("x-gemini-prefix-cache"), "hit");
  assert.equal(resB.headers.get("x-gemini-prefix-cache"), "miss");

  // (d) Revoking key2 evicts key2's entries immediately.
  assert.ok(f.app.overview().prefixCache.entries >= 2);
  const revokeRes = await f.admin(`keys/${key2.id}`, { method: "DELETE" });
  assert.equal(revokeRes.status, 200);
  // Disabling account evicts all remaining account entries.
  const accId = f.app.accounts.list()[0].id;
  const disableAcc = await f.admin(`accounts/${accId}`, { method: "PATCH", body: { enabled: false } });
  assert.equal(disableAcc.status, 200);
  assert.equal(f.app.overview().prefixCache.entries, 0);
});

test("ContinuationCache unit: per-owner LRU bounds, 1-head-per-conversation, maxTurnsPerConversation, and churn circuit breaker", () => {
  let now = 1_000_000;
  const cache = new ContinuationCache({
    maxEntries: 4,
    maxEntriesPerOwner: 2,
    idleTtlMs: 1000,
    maxAgeMs: 5000,
    maxTurnsPerConversation: 2,
    now: () => now,
  });

  const avail = new Set(["acc-1"]);
  const e = cache.epoch;
  assert.equal(cache.commitSeed({ owner: "k1", partition: "", accountId: "acc-1", nextPrefixHash: "p1", contBytes: Buffer.from("b1"), convId: "c1", enabledEpoch: e }), true);
  assert.equal(cache.commitSeed({ owner: "k1", partition: "", accountId: "acc-1", nextPrefixHash: "p2", contBytes: Buffer.from("b2"), convId: "c2", enabledEpoch: e }), true);
  // 3rd entry for k1 evicts oldest k1 entry (p1) due to maxEntriesPerOwner=2.
  assert.equal(cache.commitSeed({ owner: "k1", partition: "", accountId: "acc-1", nextPrefixHash: "p3", contBytes: Buffer.from("b3"), convId: "c3", enabledEpoch: e }), true);
  assert.equal(cache.peekAccountId("k1", "", "p1"), null);
  assert.equal(cache.peekAccountId("k1", "", "p2"), "acc-1");
  assert.equal(cache.peekAccountId("k1", "", "p3"), "acc-1");

  // Lease p2 -> commit p2_next -> hits maxTurnsPerConversation=2 -> auto-evicts WITHOUT leaking #ownerCounts!
  const lease = cache.acquireLease({ owner: "k1", partition: "", prefixHash: "p2", availableAccountIds: avail });
  assert.ok(lease);
  assert.equal(lease.commit({ nextPrefixHash: "p2_next", nextContBytes: Buffer.from("b2n"), nextConvId: "c2", savedWireBytes: 500 }), false);
  assert.equal(cache.peekAccountId("k1", "", "p2"), null);
  assert.equal(cache.peekAccountId("k1", "", "p2_next"), null);
  // Prove owner count was decremented: k1 can still hold maxEntriesPerOwner=2 entries (p3 + p4) without evicting p3!
  assert.equal(cache.commitSeed({ owner: "k1", partition: "", accountId: "acc-1", nextPrefixHash: "p4", contBytes: Buffer.from("b4"), convId: "c4", enabledEpoch: e }), true);
  assert.equal(cache.peekAccountId("k1", "", "p3"), "acc-1");
  assert.equal(cache.peekAccountId("k1", "", "p4"), "acc-1");

  // Idle TTL expires p3/p4.
  now += 2000;
  assert.equal(cache.peekAccountId("k1", "", "p3"), null);
});

test("review regressions: missing delta convId triggers pre-output fallback, EOF flush suppression blocks commit, in-flight revoke/disable blocks late seed, recovery retry skips seed, and failover updates header", async (t) => {
  // 1) Missing 1014 and missing 1003.conversationId on delta -> pre-output fallback before any text!
  const f1 = await fixture({ accountCount: 1 });
  t.after(f1.close);
  f1.store.updateSettings({ prefixCacheEnabled: true });
  let step1 = 0;
  f1.robin.openTurn = () => {
    step1++;
    const n = step1;
    return {
      events: {
        async *[Symbol.asyncIterator]() {
          if (n === 1) {
            yield { type: "frame", bytes: contFrame("c_missing_1") };
            yield { type: "frame", bytes: responseFrame("Seed ok", { convId: "c_missing_1" }) };
          } else if (n === 2) {
            // Delta returns text with NO 1014 and NO 1003.conversationId -> must abort pre-output!
            yield { type: "frame", bytes: responseFrame("UNVERIFIED_TEXT", { convId: null }) };
          } else {
            yield { type: "frame", bytes: contFrame("c_missing_reseed") };
            yield { type: "frame", bytes: responseFrame("Verified full replay", { convId: "c_missing_reseed" }) };
          }
          yield { type: "end", httpStatus: 200, grpcStatus: 0 };
        },
      },
      cancel() {},
    };
  };
  await sendChat(f1, { model: "gemini-neon", messages: [{ role: "user", content: "Turn 1" }] });
  const rMissing = await sendChat(f1, {
    model: "gemini-neon",
    messages: [
      { role: "user", content: "Turn 1" },
      { role: "assistant", content: "Seed ok" },
      { role: "user", content: "Turn 2" },
    ],
  });
  assert.equal(rMissing.status, 200);
  assert.equal(rMissing.headers.get("x-gemini-prefix-cache"), "fallback");
  assert.equal((await rMissing.json()).choices[0].message.content, "Verified full replay");

  // 2) EOF flush-only suppression (no trailing newline on hallucinated [Caller tool result]) -> must NOT commit cursor!
  const f2 = await fixture({ accountCount: 1 });
  t.after(f2.close);
  f2.store.updateSettings({ prefixCacheEnabled: true });
  f2.robin.openTurn = () => ({
    events: {
      async *[Symbol.asyncIterator]() {
        yield { type: "frame", bytes: contFrame("c_eof_supp") };
        // No trailing LF after the marker line -> suppressed only inside flush()!
        const eofHallu = '```tool_call\n{"name":"ping","arguments":{}}\n```\n[Caller tool result]';
        yield { type: "frame", bytes: responseFrame(eofHallu, { convId: "c_eof_supp" }) };
        yield { type: "end", httpStatus: 200, grpcStatus: 0 };
      },
    },
    cancel() {},
  });
  const eofRes = await sendChat(f2, {
    model: "gemini-neon",
    tools: [{ type: "function", function: { name: "ping", parameters: { type: "object", properties: {}, additionalProperties: false } } }],
    messages: [{ role: "user", content: "Ping" }],
  });
  assert.equal(eofRes.status, 200);
  assert.equal(f2.app.overview().prefixCache.entries, 0);

  // 3) Revoking API key mid-flight blocks late seed write-back via per-owner epoch guard!
  const f3 = await fixture({ accountCount: 1 });
  t.after(f3.close);
  f3.store.updateSettings({ prefixCacheEnabled: true });
  const gate3 = gateControl();
  const tempKey = f3.store.createKey("ephemeral-owner");
  f3.robin.openTurn = () => ({
    events: {
      async *[Symbol.asyncIterator]() {
        await gate3.promise;
        yield { type: "frame", bytes: contFrame("c_revoked_inflight") };
        yield { type: "frame", bytes: responseFrame("Late finish", { convId: "c_revoked_inflight" }) };
        yield { type: "end", httpStatus: 200, grpcStatus: 0 };
      },
    },
    cancel() { gate3.release(); },
  });
  const inflightSeed = fetch(f3.base + "/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${tempKey.key}` },
    body: JSON.stringify({ model: "gemini-neon", messages: [{ role: "user", content: "Mid-flight revoke" }] }),
  });
  await new Promise((r) => setTimeout(r, 30));
  const delKey = await f3.admin(`keys/${tempKey.id}`, { method: "DELETE" });
  assert.equal(delKey.status, 200);
  gate3.release();
  assert.equal((await inflightSeed).status, 200);
  assert.equal(f3.app.overview().prefixCache.entries, 0);

  // 4) Tool recovery retry (allowAutomaticRecovery: true) succeeds WITHOUT seeding polluted prompt!
  const f4 = await fixture({ accountCount: 1, allowAutomaticRecovery: true });
  t.after(f4.close);
  f4.store.updateSettings({ prefixCacheEnabled: true });
  let recCalls = 0;
  f4.robin.openTurn = () => {
    recCalls++;
    const n = recCalls;
    return {
      events: {
        async *[Symbol.asyncIterator]() {
          yield { type: "frame", bytes: contFrame(`c_rec_${n}`) };
          if (n === 1) {
            yield { type: "frame", bytes: responseFrame('```tool_call\n{"name":"ping","arguments":{bad}}\n```', { convId: `c_rec_${n}` }) };
          } else {
            yield { type: "frame", bytes: responseFrame('```tool_call\n{"name":"ping","arguments":{}}\n```', { convId: `c_rec_${n}` }) };
          }
          yield { type: "end", httpStatus: 200, grpcStatus: 0 };
        },
      },
      cancel() {},
    };
  };
  const recRes = await sendChat(f4, {
    model: "gemini-neon",
    tools: [{ type: "function", function: { name: "ping", parameters: { type: "object", properties: {}, additionalProperties: false } } }],
    messages: [{ role: "user", content: "Run ping" }],
  });
  assert.equal(recRes.status, 200);
  assert.equal(recCalls, 2);
  assert.equal(f4.app.overview().prefixCache.entries, 0);

  // 5) Pool failover after delta 429 updates X-Gemini-Prefix-Cache from "hit" to "miss"!
  const f5 = await fixture({ accountCount: 2, allowQuotaFailover: true });
  t.after(f5.close);
  f5.store.updateSettings({ prefixCacheEnabled: true });
  let step5 = 0;
  f5.robin.openTurn = (_token, opts) => {
    step5++;
    const n = step5;
    return {
      events: {
        async *[Symbol.asyncIterator]() {
          if (n === 1) {
            yield { type: "frame", bytes: contFrame("c_fo_1") };
            yield { type: "frame", bytes: responseFrame("Seeded on acc0", { convId: "c_fo_1" }) };
            yield { type: "end", httpStatus: 200, grpcStatus: 0 };
            return;
          }
          if (n === 2) {
            assert.equal(Buffer.isBuffer(opts.continuation), true);
            yield { type: "end", httpStatus: 429, grpcStatus: 8 };
            return;
          }
          assert.equal(opts.continuation, undefined);
          yield { type: "frame", bytes: contFrame("c_fo_2") };
          yield { type: "frame", bytes: responseFrame("Succeeded on acc1", { convId: "c_fo_2" }) };
          yield { type: "end", httpStatus: 200, grpcStatus: 0 };
        },
      },
      cancel() {},
    };
  };
  await sendChat(f5, { model: "gemini-neon", messages: [{ role: "user", content: "Failover seed" }] });
  const foRes = await sendChat(f5, {
    model: "gemini-neon",
    messages: [
      { role: "user", content: "Failover seed" },
      { role: "assistant", content: "Seeded on acc0" },
      { role: "user", content: "Trigger 429 failover" },
    ],
  });
  assert.equal(foRes.status, 200);
  assert.equal(foRes.headers.get("x-gemini-prefix-cache"), "miss");
  assert.equal((await foRes.json()).usage.prompt_tokens_details, undefined);
});

test("prefix cache hits across tool-call replay when client strips underscores from call_<hex> IDs (OpenClaw strict mode)", async (t) => {
  const f = await fixture({ accountCount: 1 });
  t.after(f.close);
  f.store.updateSettings({ prefixCacheEnabled: true });

  const tools = [
    {
      type: "function",
      function: {
        name: "read_file",
        parameters: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
          additionalProperties: false,
        },
      },
    },
  ];
  let turn = 0;
  const seenTurns = [];
  f.robin.openTurn = (_token, opts) => {
    turn++;
    const n = turn;
    seenTurns.push({
      continued: Boolean(opts.continuation),
      text: opts.messages.map((m) => m.content).join("\n"),
    });
    return {
      events: {
        async *[Symbol.asyncIterator]() {
          yield { type: "frame", bytes: contFrame("c_strict_id", `t_${n}`) };
          if (n === 1) {
            const callBlock = '```tool_call\n{"name":"read_file","arguments":{"path":"README.md"}}\n```';
            yield { type: "frame", bytes: responseFrame(callBlock, { convId: "c_strict_id" }) };
          } else if (n === 2) {
            yield { type: "frame", bytes: responseFrame("Read README cleanly.", { convId: "c_strict_id" }) };
          } else {
            yield { type: "frame", bytes: responseFrame("Follow-up after strict replay.", { convId: "c_strict_id" }) };
          }
          yield { type: "end", httpStatus: 200, grpcStatus: 0 };
        },
      },
      cancel() {},
    };
  };

  // Turn 1: model emits call_<24hex>
  const r1 = await sendChat(f, {
    model: "gemini-neon",
    tools,
    messages: [{ role: "user", content: "Inspect README.md" }],
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get("x-gemini-prefix-cache"), "seed");
  const j1 = await r1.json();
  const emittedCall = j1.choices[0].message.tool_calls[0];
  assert.match(emittedCall.id, /^call_[0-9a-f]{24}$/);

  // Turn 2: client replays with OpenClaw strict mode (underscore stripped: call<24hex>) -> MUST HIT & link call_index/name!
  const strippedId = emittedCall.id.replace("_", "");
  assert.notEqual(strippedId, emittedCall.id);
  const r2 = await sendChat(f, {
    model: "gemini-neon",
    tools,
    messages: [
      { role: "user", content: "Inspect README.md" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ ...emittedCall, id: strippedId }],
      },
      { role: "tool", tool_call_id: strippedId, content: "# README contents" },
    ],
  });
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get("x-gemini-prefix-cache"), "hit");
  assert.ok(seenTurns[1].text.includes(`"tool_call_id":"${strippedId}","call_index":0,"name":"read_file"`));

  // Turn 3: switching both historical call + tool result back to original `call_<24hex>` spelling -> MUST STILL HIT!
  const r3 = await sendChat(f, {
    model: "gemini-neon",
    tools,
    messages: [
      { role: "user", content: "Inspect README.md" },
      {
        role: "assistant",
        content: null,
        tool_calls: [emittedCall],
      },
      { role: "tool", tool_call_id: emittedCall.id, content: "# README contents" },
      { role: "assistant", content: "Read README cleanly." },
      { role: "user", content: "Summarize it." },
    ],
  });
  assert.equal(r3.status, 200);
  assert.equal(r3.headers.get("x-gemini-prefix-cache"), "hit");
  assert.deepEqual(seenTurns.map((t) => t.continued), [false, true, true]);
  assert.equal(f.app.overview().prefixCache.hits, 2);
  assert.equal(f.app.overview().prefixCache.misses, 0);

  // Arbitrary distinct caller IDs (`a-b` vs `ab`) with swapped tool results MUST NOT collide!
  const planA = buildContinuationPlan({
    model: "gemini-neon",
    tools,
    messages: [
      { role: "user", content: "Compare two files" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "a-b", type: "function", function: { name: "read_file", arguments: '{"path":"A"}' } },
          { id: "ab", type: "function", function: { name: "read_file", arguments: '{"path":"B"}' } },
        ],
      },
      { role: "tool", tool_call_id: "a-b", content: "DATA_X" },
      { role: "tool", tool_call_id: "ab", content: "DATA_Y" },
      { role: "assistant", content: "Compared." },
      { role: "user", content: "Next" },
    ],
  });
  const planB = buildContinuationPlan({
    model: "gemini-neon",
    tools,
    messages: [
      { role: "user", content: "Compare two files" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "a-b", type: "function", function: { name: "read_file", arguments: '{"path":"A"}' } },
          { id: "ab", type: "function", function: { name: "read_file", arguments: '{"path":"B"}' } },
        ],
      },
      { role: "tool", tool_call_id: "ab", content: "DATA_X" },
      { role: "tool", tool_call_id: "a-b", content: "DATA_Y" },
      { role: "assistant", content: "Compared." },
      { role: "user", content: "Next" },
    ],
  });
  assert.equal(planA.canHit, true);
  assert.equal(planB.canHit, true);
  assert.notEqual(planA.prefixHash, planB.prefixHash);

  // Same-history alias collision (`call_<same24hex>` AND `call<same24hex>` both present) fails closed to ineligible.
  const sameHex = "0123456789abcdef01234567";
  const aliasCollisionPlan = buildContinuationPlan({
    model: "gemini-neon",
    tools,
    messages: [
      { role: "user", content: "Alias collision check" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: `call_${sameHex}`, type: "function", function: { name: "read_file", arguments: '{"path":"A"}' } },
          { id: `call${sameHex}`, type: "function", function: { name: "read_file", arguments: '{"path":"B"}' } },
        ],
      },
      { role: "tool", tool_call_id: `call_${sameHex}`, content: "X" },
      { role: "tool", tool_call_id: `call${sameHex}`, content: "Y" },
    ],
  });
  assert.equal(aliasCollisionPlan.eligible, false);
});

test("the continuation planner exposes only fixed bypass reasons", () => {
  const bypassCases = [
    [null, "invalid_request"],
    [{ model: "gemini-neon", messages: [] }, "invalid_request"],
    [{ model: "gemini-neon", native_search: true, messages: [{ role: "user", content: "q" }] }, "native_search"],
    [{ model: "gemini-neon", native_youtube: true, messages: [{ role: "user", content: "q" }] }, "native_youtube"],
    [{ model: "gemini-neon", response_format: { type: "json_object" }, messages: [{ role: "user", content: "q" }] }, "response_format"],
    [{ model: "gemini-auto", messages: [{ role: "user", content: "q" }] }, "unsupported_model"],
    [{ model: "gemini-neon", messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] }] }, "media"],
    [{ model: "gemini-neon", messages: [{ role: "user", content: "a" }, { role: "assistant", content: "b" }] }, "trailing_assistant"],
    [{
      model: "gemini-neon",
      messages: [
        { role: "user", content: "collide" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "call_0123456789abcdef01234567", type: "function", function: { name: "f", arguments: "{}" } },
            { id: "call0123456789abcdef01234567", type: "function", function: { name: "f", arguments: "{}" } },
          ],
        },
        { role: "user", content: "next" },
      ],
    }, "tool_id_collision"],
  ];
  for (const [input, expectedReason] of bypassCases) {
    const plan = buildContinuationPlan(input);
    assert.equal(plan.eligible, false);
    assert.equal(plan.bypassReason, expectedReason);
  }
  const eligiblePlan = buildContinuationPlan({ model: "gemini-neon", messages: [{ role: "user", content: "ok" }] });
  assert.equal(eligiblePlan.eligible, true);
  assert.equal(eligiblePlan.bypassReason, null);
});

test("prefix cache capacity limits: strict env/option validation, default 128/8, and zero ambient env bleed into standalone caches", (t) => {
  assert.deepEqual(resolvePrefixCacheLimits(), {
    maxEntries: DEFAULT_MAX_CONTINUATION_ENTRIES,
    maxEntriesPerOwner: DEFAULT_MAX_CONTINUATION_PER_OWNER,
  });
  assert.deepEqual(resolvePrefixCacheLimitsEnv({}), { maxEntries: 128, maxEntriesPerOwner: 8 });
  // Empty strings (as forwarded by compose.yaml defaults) behave as unset.
  assert.deepEqual(
    resolvePrefixCacheLimitsEnv({
      [PREFIX_CACHE_MAX_ENTRIES_ENV]: "",
      [PREFIX_CACHE_MAX_PER_OWNER_ENV]: "",
    }),
    { maxEntries: 128, maxEntriesPerOwner: 8 },
  );
  // Global below 8 clamps default per-owner to min(8, maxEntries) when per-owner is omitted.
  assert.deepEqual(
    resolvePrefixCacheLimitsEnv({ [PREFIX_CACHE_MAX_ENTRIES_ENV]: "4" }),
    { maxEntries: 4, maxEntriesPerOwner: 4 },
  );
  // Single-key fronting-proxy configuration: per-owner up to maxEntries (and up to 1024 global).
  assert.deepEqual(
    resolvePrefixCacheLimitsEnv({
      [PREFIX_CACHE_MAX_ENTRIES_ENV]: " 256 ",
      [PREFIX_CACHE_MAX_PER_OWNER_ENV]: " 128 ",
    }),
    { maxEntries: 256, maxEntriesPerOwner: 128 },
  );
  assert.deepEqual(
    resolvePrefixCacheLimitsEnv({
      [PREFIX_CACHE_MAX_ENTRIES_ENV]: String(MAX_CONTINUATION_ENTRIES),
      [PREFIX_CACHE_MAX_PER_OWNER_ENV]: String(MAX_CONTINUATION_ENTRIES),
    }),
    { maxEntries: 1024, maxEntriesPerOwner: 1024 },
  );
  assert.deepEqual(
    resolvePrefixCacheLimitsEnv({
      [PREFIX_CACHE_MAX_ENTRIES_ENV]: "1",
      [PREFIX_CACHE_MAX_PER_OWNER_ENV]: "1",
    }),
    { maxEntries: 1, maxEntriesPerOwner: 1 },
  );

  // Invalid values fail closed (no silent clamping).
  for (const bad of ["0", "-1", "1.5", "abc", "1025", "99999", " "]) {
    assert.throws(() => parsePrefixCacheMaxEntriesEnv(bad), { code: "INVALID_PREFIX_CACHE_MAX_ENTRIES" }, bad);
    assert.throws(() => parsePrefixCacheMaxPerOwnerEnv(bad), { code: "INVALID_PREFIX_CACHE_MAX_PER_OWNER" }, bad);
  }
  // Contradictory per-owner > maxEntries fails closed.
  assert.throws(
    () => resolvePrefixCacheLimitsEnv({ [PREFIX_CACHE_MAX_ENTRIES_ENV]: "16", [PREFIX_CACHE_MAX_PER_OWNER_ENV]: "32" }),
    { code: "INVALID_PREFIX_CACHE_MAX_PER_OWNER" },
  );
  assert.throws(
    () => resolvePrefixCacheLimitsEnv({ [PREFIX_CACHE_MAX_PER_OWNER_ENV]: "200" }),
    { code: "INVALID_PREFIX_CACHE_MAX_PER_OWNER" },
  );
  assert.throws(() => resolvePrefixCacheLimits("bad"), { code: "INVALID_PREFIX_CACHE_MAX_ENTRIES" });
  assert.throws(() => resolvePrefixCacheLimits([]), { code: "INVALID_PREFIX_CACHE_MAX_ENTRIES" });
  assert.throws(() => new ContinuationCache("bad"), { code: "INVALID_PREFIX_CACHE_MAX_ENTRIES" });
  assert.throws(() => new ContinuationCache([]), { code: "INVALID_PREFIX_CACHE_MAX_ENTRIES" });
  assert.throws(() => new ContinuationCache(42), { code: "INVALID_PREFIX_CACHE_MAX_ENTRIES" });
  assert.throws(() => new ContinuationCache({ maxEntries: 8, maxEntriesPerOwner: 16 }), {
    code: "INVALID_PREFIX_CACHE_MAX_PER_OWNER",
  });
  const nullCtor = new ContinuationCache(null);
  assert.equal(nullCtor.maxEntries, 128);
  assert.equal(nullCtor.maxEntriesPerOwner, 8);

  // Gateway env vars must not leak into standalone ContinuationCache instances — including on fresh module import.
  const cacheModuleUrl = new URL("../src/gateway/continuation-cache.mjs", import.meta.url).href;
  for (const probeEnv of [
    { [PREFIX_CACHE_MAX_ENTRIES_ENV]: "512", [PREFIX_CACHE_MAX_PER_OWNER_ENV]: "256" },
    { [PREFIX_CACHE_MAX_ENTRIES_ENV]: "not-a-number", [PREFIX_CACHE_MAX_PER_OWNER_ENV]: "-5" },
  ]) {
    const cleanEnv = { ...process.env };
    for (const k of Object.keys(cleanEnv)) if (k.startsWith("GATEWAY_")) delete cleanEnv[k];
    const probe = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { ContinuationCache } from ${JSON.stringify(cacheModuleUrl)}; const c = new ContinuationCache(); console.log(JSON.stringify(c.snapshot({ enabled: true })));`,
      ],
      { env: { ...cleanEnv, ...probeEnv }, encoding: "utf8", timeout: 5000 },
    );
    assert.equal(probe.status, 0, probe.stderr);
    const snap = JSON.parse(probe.stdout.trim());
    assert.equal(snap.maxEntries, 128);
    assert.equal(snap.maxEntriesPerOwner, 8);
  }

  // Real gateway-server.mjs fails fast on invalid/contradictory prefix cache capacity env in an isolated environment.
  const srvDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "g2a-pc-srv-"));
  fs.chmodSync(srvDir, 0o700);
  const envFile = path.join(srvDir, "empty.env");
  fs.writeFileSync(envFile, "# Synthetic isolated startup env\n", { mode: 0o600 });
  t.after(() => fs.rmSync(srvDir, { recursive: true, force: true }));
  const isolatedEnv = { ...process.env };
  for (const k of Object.keys(isolatedEnv)) if (k.startsWith("GATEWAY_") || k === "PORT") delete isolatedEnv[k];
  const badStart = spawnSync(process.execPath, [path.resolve("src/gateway-server.mjs")], {
    env: {
      ...isolatedEnv,
      GATEWAY_DATA_DIR: srvDir,
      GATEWAY_ENV_FILE: envFile,
      GATEWAY_PREFIX_CACHE_MAX_ENTRIES: "16",
      GATEWAY_PREFIX_CACHE_MAX_PER_OWNER: "32",
    },
    encoding: "utf8",
    timeout: 5000,
  });
  assert.equal(badStart.signal, null);
  assert.equal(badStart.status, 1);
  const startFailed = JSON.parse(badStart.stderr.trim().split("\n").pop());
  assert.equal(startFailed.event, "gateway.start_failed");
  assert.equal(startFailed.code, "INVALID_PREFIX_CACHE_MAX_PER_OWNER");
  assert.equal(fs.existsSync(path.join(srvDir, "state.json")), false);
});

test("gateway-server.mjs propagates non-default GATEWAY_PREFIX_CACHE_MAX_* env vars end-to-end to Admin overview", async (t) => {
  const srvDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "g2a-pc-e2e-"));
  fs.chmodSync(srvDir, 0o700);
  const envFile = path.join(srvDir, "empty.env");
  fs.writeFileSync(envFile, "# Synthetic isolated startup env\n", { mode: 0o600 });
  t.after(() => fs.rmSync(srvDir, { recursive: true, force: true }));
  const adminPassword = "synthetic-startup-pass-46";
  const isolatedEnv = { ...process.env };
  for (const k of Object.keys(isolatedEnv)) if (k.startsWith("GATEWAY_") || k === "PORT") delete isolatedEnv[k];
  const child = spawn(process.execPath, [path.resolve("src/gateway-server.mjs")], {
    env: {
      ...isolatedEnv,
      GATEWAY_DATA_DIR: srvDir,
      GATEWAY_ENV_FILE: envFile,
      GATEWAY_ADMIN_PASSWORD: adminPassword,
      GATEWAY_PREFIX_CACHE: "1",
      GATEWAY_PREFIX_CACHE_MAX_ENTRIES: "256",
      GATEWAY_PREFIX_CACHE_MAX_PER_OWNER: "32",
      PORT: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "", stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const exited = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await exited;
    }
  });
  let baseUrl = null;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && !baseUrl) {
    for (const line of stdout.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed.event === "gateway.started" && parsed.origin) baseUrl = parsed.origin;
      } catch {}
    }
    if (baseUrl || child.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(baseUrl, `gateway failed to start: stdout=${stdout} stderr=${stderr}`);
  const loginRes = await fetch(`${baseUrl}/admin/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: baseUrl },
    body: JSON.stringify({ password: adminPassword }),
  });
  assert.equal(loginRes.status, 200);
  const cookie = loginRes.headers.get("set-cookie").split(";")[0];
  const overviewRes = await fetch(`${baseUrl}/admin/api/overview`, {
    headers: { Cookie: cookie },
  });
  assert.equal(overviewRes.status, 200);
  const overview = await overviewRes.json();
  assert.equal(overview.prefixCache.enabled, true);
  assert.equal(overview.prefixCache.maxEntries, 256);
  assert.equal(overview.prefixCache.maxEntriesPerOwner, 32);
});

test("prefix cache capacity limits: single-key 12-conversation workload (#46), admin toggle preservation, multi-partition key revoke, and lease/multi-owner isolation", async (t) => {
  // 1) Default 128/8: 12 conversations under one API key (even with distinct X-Session-IDs) evict oldest 4.
  const fDefault = await fixture({ accountCount: 1 });
  t.after(fDefault.close);
  fDefault.store.updateSettings({ prefixCacheEnabled: true });
  let seqDefault = 0;
  fDefault.robin.openTurn = (_token, opts) => {
    const id = ++seqDefault;
    const convId = opts.continuation ? `c_def_hit_${id}` : `c_def_${id}`;
    return {
      events: {
        async *[Symbol.asyncIterator]() {
          yield { type: "frame", bytes: contFrame(convId, `tok_${id}`) };
          yield { type: "frame", bytes: responseFrame(`Reply ${id}`, { convId }) };
          yield { type: "end", httpStatus: 200, grpcStatus: 0 };
        },
      },
      cancel() {},
    };
  };
  const defReplies = [];
  for (let i = 0; i < 12; i++) {
    const res = await sendChat(
      fDefault,
      { model: "gemini-neon", messages: [{ role: "user", content: `Default conv ${i}` }] },
      { "x-session-id": `sess-def-${i}` },
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-gemini-prefix-cache"), "seed");
    const json = await res.json();
    defReplies.push(json.choices[0].message.content);
  }
  const snapDef = fDefault.app.overview().prefixCache;
  assert.equal(snapDef.entries, 8);
  assert.equal(snapDef.maxEntries, 128);
  assert.equal(snapDef.maxEntriesPerOwner, 8);
  assert.equal(snapDef.evictions, 4);

  // Oldest 4 (conv 0..3) were evicted; next 8 would hit if queried before further evictions.
  const rOldest = await sendChat(
    fDefault,
    {
      model: "gemini-neon",
      messages: [
        { role: "user", content: "Default conv 0" },
        { role: "assistant", content: defReplies[0] },
        { role: "user", content: "Followup 0" },
      ],
    },
    { "x-session-id": "sess-def-0" },
  );
  assert.equal(rOldest.status, 200);
  assert.equal(rOldest.headers.get("x-gemini-prefix-cache"), "miss");

  // 2) Configured non-default 256/32: all 12 conversations under one API key survive and hit 12/12 on turn 2.
  const fRaised = await fixture({
    accountCount: 1,
    prefixCacheLimits: { maxEntries: 256, maxEntriesPerOwner: 32 },
  });
  t.after(fRaised.close);
  fRaised.store.updateSettings({ prefixCacheEnabled: true });
  let seqRaised = 0;
  let fixedReply = null;
  const observedHits = [];
  fRaised.robin.openTurn = (_token, opts) => {
    const id = ++seqRaised;
    let convId;
    if (opts.continuation) {
      // Echo back the exact conversationId stored in the opaque continuation buffer.
      const match = opts.continuation.toString("utf8").match(/c_raised_\d+/);
      convId = match ? match[0] : `c_raised_unknown_${id}`;
      observedHits.push(convId);
    } else {
      convId = `c_raised_${id}`;
    }
    const text = fixedReply ?? `Answer ${id}`;
    return {
      events: {
        async *[Symbol.asyncIterator]() {
          yield { type: "frame", bytes: contFrame(convId, `tok_${convId}_${id}`) };
          yield { type: "frame", bytes: responseFrame(text, { convId }) };
          yield { type: "end", httpStatus: 200, grpcStatus: 0 };
        },
      },
      cancel() {},
    };
  };

  const raisedReplies = [];
  for (let i = 0; i < 12; i++) {
    const res = await sendChat(
      fRaised,
      { model: "gemini-neon", messages: [{ role: "user", content: `Raised conv ${i}` }] },
      { "x-session-id": `sess-raised-${i}` },
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-gemini-prefix-cache"), "seed");
    const json = await res.json();
    raisedReplies.push(json.choices[0].message.content);
  }
  const snapRaisedAfterSeed = fRaised.app.overview().prefixCache;
  assert.equal(snapRaisedAfterSeed.entries, 12);
  assert.equal(snapRaisedAfterSeed.maxEntries, 256);
  assert.equal(snapRaisedAfterSeed.maxEntriesPerOwner, 32);
  assert.equal(snapRaisedAfterSeed.evictions, 0);

  for (let i = 0; i < 12; i++) {
    const res = await sendChat(
      fRaised,
      {
        model: "gemini-neon",
        messages: [
          { role: "user", content: `Raised conv ${i}` },
          { role: "assistant", content: raisedReplies[i] },
          { role: "user", content: `Turn 2 for ${i}` },
        ],
      },
      { "x-session-id": `sess-raised-${i}` },
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-gemini-prefix-cache"), "hit", `conv ${i} must hit with per-owner=32`);
  }
  const snapRaisedAfterHits = fRaised.app.overview().prefixCache;
  assert.equal(snapRaisedAfterHits.hits, 12);
  assert.equal(snapRaisedAfterHits.misses, 0);
  assert.equal(snapRaisedAfterHits.evictions, 0);

  // Admin disable -> re-enable clears entries while preserving configured capacity limits.
  assert.equal((await fRaised.admin("settings", { method: "PATCH", body: { prefixCacheEnabled: false } })).status, 200);
  assert.equal(fRaised.app.overview().prefixCache.entries, 0);
  assert.equal(fRaised.app.overview().prefixCache.maxEntries, 256);
  assert.equal(fRaised.app.overview().prefixCache.maxEntriesPerOwner, 32);
  assert.equal((await fRaised.admin("settings", { method: "PATCH", body: { prefixCacheEnabled: true } })).status, 200);
  assert.equal(fRaised.app.overview().prefixCache.maxEntries, 256);
  assert.equal(fRaised.app.overview().prefixCache.maxEntriesPerOwner, 32);

  // Partition isolation on IDENTICAL user+assistant history + selective key revocation:
  // Owner A (S1, S2) and Owner B (S1) share identical prompts and replies; S3 misses, S1/S2 hit distinct cursors,
  // and revoking Owner A evicts only Owner A's 2 entries while Owner B's cursor survives and still hits.
  fixedReply = "Identical assistant reply";
  const keyA = await (await fRaised.admin("keys", { method: "POST", body: { label: "owner-a" } })).json();
  const keyB = await (await fRaised.admin("keys", { method: "POST", body: { label: "owner-b" } })).json();
  const callAs = (apiKey, sid, messages) =>
    fetch(`${fRaised.base}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
        "x-session-id": sid,
      },
      body: JSON.stringify({ model: "gemini-neon", messages }),
    });
  const sameSeedMsg = [{ role: "user", content: "Identical user prompt" }];
  const sameFollowupMsg = [
    { role: "user", content: "Identical user prompt" },
    { role: "assistant", content: "Identical assistant reply" },
    { role: "user", content: "Next turn" },
  ];
  assert.equal((await callAs(keyA.key, "S1", sameSeedMsg)).headers.get("x-gemini-prefix-cache"), "seed");
  assert.equal((await callAs(keyA.key, "S2", sameSeedMsg)).headers.get("x-gemini-prefix-cache"), "seed");
  assert.equal((await callAs(keyB.key, "S1", sameSeedMsg)).headers.get("x-gemini-prefix-cache"), "seed");
  assert.equal(fRaised.app.overview().prefixCache.entries, 3);

  // Unseeded partition S3 under Owner A must miss despite identical history.
  assert.equal((await callAs(keyA.key, "S3", sameFollowupMsg)).headers.get("x-gemini-prefix-cache"), "miss");
  observedHits.length = 0;
  assert.equal((await callAs(keyA.key, "S1", sameFollowupMsg)).headers.get("x-gemini-prefix-cache"), "hit");
  assert.equal((await callAs(keyA.key, "S2", sameFollowupMsg)).headers.get("x-gemini-prefix-cache"), "hit");
  assert.equal(observedHits.length, 2);
  assert.notEqual(observedHits[0], observedHits[1], "S1 and S2 must hit distinct cursors");

  // Revoking Owner A evicts all of Owner A's partitions (S1, S2, S3) while leaving Owner B's cursor intact.
  assert.equal((await fRaised.admin(`keys/${keyA.id}`, { method: "DELETE" })).status, 200);
  assert.equal(fRaised.app.overview().prefixCache.entries, 1);
  assert.equal((await callAs(keyB.key, "S1", sameFollowupMsg)).headers.get("x-gemini-prefix-cache"), "hit");
  fixedReply = null;

  // 3) Unit checks: multi-owner global hard cap, cross-owner isolation on identical partition+prefix,
  //    and safe seed failure when all evictable entries are leased.
  const cache = new ContinuationCache({ maxEntries: 3, maxEntriesPerOwner: 2 });
  const avail = new Set(["acc-1"]);
  const e = cache.epoch;
  assert.equal(cache.commitSeed({ owner: "owner-a", partition: "shared", accountId: "acc-1", nextPrefixHash: "same-prefix", contBytes: Buffer.from("a1"), convId: "ca1", enabledEpoch: e }), true);
  assert.equal(cache.commitSeed({ owner: "owner-b", partition: "shared", accountId: "acc-1", nextPrefixHash: "same-prefix", contBytes: Buffer.from("b1"), convId: "cb1", enabledEpoch: e }), true);
  // Both owners coexist independently despite identical partition & prefixHash.
  const leaseA = cache.acquireLease({ owner: "owner-a", partition: "shared", prefixHash: "same-prefix", availableAccountIds: avail });
  const leaseB = cache.acquireLease({ owner: "owner-b", partition: "shared", prefixHash: "same-prefix", availableAccountIds: avail });
  assert.equal(leaseA.convId, "ca1");
  assert.equal(leaseB.convId, "cb1");
  // Fill 3rd global slot and lease it too -> all 3 entries leased -> 4th seed fails safely without disrupting active leases.
  assert.equal(cache.commitSeed({ owner: "owner-c", partition: "p", accountId: "acc-1", nextPrefixHash: "p3", contBytes: Buffer.from("c1"), convId: "cc1", enabledEpoch: e }), true);
  const leaseC = cache.acquireLease({ owner: "owner-c", partition: "p", prefixHash: "p3", availableAccountIds: avail });
  assert.equal(leaseC.convId, "cc1");
  assert.equal(cache.commitSeed({ owner: "owner-d", partition: "p", accountId: "acc-1", nextPrefixHash: "p4", contBytes: Buffer.from("d1"), convId: "cd1", enabledEpoch: e }), false);
  assert.equal(cache.snapshot({ enabled: true }).entries, 3);
  assert.equal(cache.snapshot({ enabled: true }).leased, 3);
  leaseA.releaseWithoutCommit();
  leaseB.releaseWithoutCommit();
  leaseC.releaseWithoutCommit();
  // Once released, global cap (3) evicts oldest unleased entry when owner-d seeds.
  assert.equal(cache.commitSeed({ owner: "owner-d", partition: "p", accountId: "acc-1", nextPrefixHash: "p4", contBytes: Buffer.from("d1"), convId: "cd1", enabledEpoch: e }), true);
  assert.equal(cache.snapshot({ enabled: true }).entries, 3);
});

test("resumable SSE early keepalive headers strip tentative prefix-cache and attempt headers (#48 P2-1)", async (t) => {
  const f = await fixture({
    accountCount: 1,
    allowAutomaticRecovery: true,
    keepaliveHeadersDelayMs: 25,
  });
  t.after(f.close);
  f.store.updateSettings({ prefixCacheEnabled: true });

  const gate = gateControl();
  t.after(() => gate.release());
  f.robin.openTurn = () => ({
    events: {
      async *[Symbol.asyncIterator]() {
        await gate.promise;
        yield { type: "frame", bytes: responseFrame('{"ok":true}', { convId: "c_ka_1" }) };
        yield { type: "end", httpStatus: 200, grpcStatus: 0 };
      },
    },
    cancel() {},
  });

  const res = await sendChat(
    f,
    {
      model: "gemini-neon",
      stream: true,
      response_format: { type: "json_object" },
      messages: [{ role: "user", content: "Delayed structured SSE" }],
    },
    { "x-session-id": "resumable-keepalive-48" },
  );
  gate.release();
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-gemini-keepalive-headers"), "1");
  assert.equal(res.headers.get("x-gemini-prefix-cache"), null);
  assert.equal(res.headers.get("x-gemini-prefix-cache-reason"), null);
  assert.equal(res.headers.get("x-gemini-provider-attempts"), null);
  assert.equal(res.headers.get("x-gemini-failover-count"), null);
  const wire = await res.text();
  const recorded = f.app.overview().requests.find(row => row.id === res.headers.get("x-request-id"));
  assert.equal(recorded?.prefixCacheStatus, "bypass");
  assert.equal(recorded?.prefixCacheBypassReason, "response_format");
  assert.match(wire, /\\"ok\\":true/);
});

test("Web Agent and Native Tasks never claim an ordinary Robin prefix hit or discounted tokens", async (t) => {
  for (const path of ["web-agent", "robin-task"]) {
    let phase = "ordinary";
    const alternate = async (_id, body, _onDelta, ctx) => {
      if (path === "robin-task") {
        ctx.onTaskPhase("start");
        if (phase === "fallback") {
          ctx.onTaskPhase("fallback");
          throw Object.assign(new Error("fixture task unavailable"), { nativeTaskFallbackSafe: true });
        }
        ctx.onTaskPhase("finish");
      }
      return { id: "chatcmpl-alternate", model: body.model, created: 1, content: "Alternate reply",
        calls: [], providerMode: path, continued: true };
    };
    const f = await fixture({ accountCount: 1,
      nativeTaskBridge: { canHandle: () => path === "robin-task" && phase !== "ordinary", runTurn: alternate },
    });
    t.after(f.close);
    f.store.updateSettings({ prefixCacheEnabled: true });
    // Both transports share the same API contract/account; only the mock transport changes.
    const modeFor = f.app.provider.modeFor.bind(f.app.provider);
    f.app.provider.modeFor = (...args) => path === "web-agent" && phase === "alternate" ? path : modeFor(...args);
    f.app.provider.web.runTurn = alternate;
    f.robin.openTurn = () => ({
      events: (async function* () {
        yield { type: "frame", bytes: contFrame("c_transport") };
        yield { type: "frame", bytes: responseFrame("Ordinary reply", { convId: "c_transport" }) };
        yield { type: "end", httpStatus: 200, grpcStatus: 0 };
      })(), cancel() {},
    });
    const body = { model: "gemini-neon", store: false };
    const history = [{ role: "user", content: "Prefix: " + "A".repeat(800) }];
    const first = await sendChat(f, { ...body, messages: history });
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("x-gemini-prefix-cache"), "seed");
    phase = "alternate";
    const second = await sendChat(f, { ...body, messages: [
      ...history, { role: "assistant", content: "Ordinary reply" }, { role: "user", content: "Follow up" },
    ] });
    const data = await second.json();
    assert.equal(second.status, 200, JSON.stringify(data));
    assert.equal(second.headers.get("x-gemini-provider-mode"), path);
    assert.equal(second.headers.get("x-gemini-prefix-cache"), null, path);
    assert.equal(second.headers.get("x-gemini-prefix-cache-reason"), null);
    assert.equal(data.usage.prompt_tokens_details?.cached_tokens ?? 0, 0);
    const row = f.app.overview().requests[0];
    assert.equal(row.providerMode, path);
    assert.equal(row.continued, true);
    assert.equal(row.prefixCacheStatus, undefined);
    assert.equal(f.app.overview().prefixCache.savedWireBytes, 0);
    assert.equal(f.app.overview().prefixCache.hits, 0);
    assert.equal(f.app.overview().prefixCache.misses, 0);

    // The alternate transport did not advance the old Robin conversation.
    // Ordinary Robin (including a safe Task fallback) can still use its head.
    phase = path === "robin-task" ? "fallback" : "ordinary";
    const back = await sendChat(f, { ...body, messages: [
      ...history, { role: "assistant", content: "Ordinary reply" }, { role: "user", content: "Back on Robin" },
    ] });
    assert.equal(back.status, 200);
    assert.equal(back.headers.get("x-gemini-prefix-cache"), "hit");
    assert.ok((await back.json()).usage.prompt_tokens_details?.cached_tokens > 0);
    assert.equal(f.app.overview().prefixCache.hits, 1);
  }
});

test("per-account manual-model privacy persists, isolates accounts and protects model verification", async t => {
  const turns = [];
  let taskEligible = false;
  const f = await fixture({ accountCount: 2, turns, nativeTaskBridge: {
    canHandle() { return taskEligible; }, runTurn() { throw Error("ordinary chat must not enable Google native tools"); }, clear() {},
  } });
  t.after(f.close);
  const set = (id, value) => f.admin(`accounts/${id}`, { method: "PATCH", body: { manualModelTemporaryChat: value } });
  const check = async (id, model) => {
    const res = await f.admin(`accounts/${id}/test`, { method: "POST", body: { model } });
    const json = await res.json();
    assert.equal(res.status, 200, JSON.stringify(json));
    return f.seen.at(-1).temporaryChat;
  };
  assert.equal(await check("acc-0", "gemini-neon"), true);
  assert.equal((await set("acc-0", "false")).status, 400);
  assert.equal((await set("acc-0", false)).status, 200);
  const rows = (await (await f.admin("accounts")).json()).accounts;
  assert.equal(rows.find(a => a.id === "acc-0").manualModelTemporaryChat, false);
  assert.equal(rows.find(a => a.id === "acc-1").manualModelTemporaryChat, null);
  const disk = JSON.parse(fs.readFileSync(f.store.file));
  assert.equal(disk.accounts.find(a => a.id === "acc-0").manualModelTemporaryChat, false);
  assert.equal(Object.hasOwn(disk.accounts.find(a => a.id === "acc-1"), "manualModelTemporaryChat"), false);
  for (const model of ["gemini-neon", "gemini-argon", "gemini-hydrogen", "gemini-carbon"])
    assert.equal(await check("acc-0", model), false, model);
  assert.equal(await check("acc-0", "gemini-flash-lite"), true);
  assert.equal(await check("acc-1", "gemini-neon"), true);
  // Use a deterministic single account for the caller-tool test.
  assert.equal((await f.admin("accounts/acc-1", { method: "PATCH", body: { enabled: false } })).status, 200);
  taskEligible = true;
  const messages = [{role:"user",content:"Run the test tool."}];
  turns.push(toolBlock);
  const r = await sendChat(f, { model:"gemini-neon", messages, tools });
  const reply = await r.json();
  assert.equal(r.status, 200, JSON.stringify(reply));
  assert.equal(reply.choices[0].message.tool_calls[0].function.name,"fixture_lookup");
  assert.equal(f.seen.at(-1).temporaryChat,false);
  assert.notEqual(f.seen.at(-1).allowNativeTools,true);
  const toolResult = await sendChat(f,{model:"gemini-neon",tools,messages:[...messages,reply.choices[0].message,
    {role:"tool",tool_call_id:reply.choices[0].message.tool_calls[0].id,content:"OK"}]});
  assert.equal(toolResult.status,200,JSON.stringify(await toolResult.json()));
  assert.equal(f.seen.at(-1).temporaryChat,false);
  taskEligible = false;
  turns.push({ text:"wrong model", mode:6, attribution:"Used auto model selection" });
  const wrong = await f.admin("accounts/acc-0/test",{method:"POST",body:{model:"gemini-neon"}});
  assert.equal((await wrong.json()).error.code,"MODEL_DOWNGRADE_REJECTED");
  assert.equal(wrong.status,502);
  assert.equal((await set("acc-0", true)).status, 200);
  assert.equal(await check("acc-0", "gemini-neon"),true);
  assert.equal((await set("acc-0", null)).status, 200);
  assert.equal((await (await f.admin("accounts")).json()).accounts[0].manualModelTemporaryChat,null);
});

test("switching temporary mode never reuses the previous Robin prefix; same-mode reuse still works", async t => {
  const f=await fixture({accountCount:1});
  t.after(f.close);
  const set=async v=>assert.equal((await f.admin("accounts/acc-0",{method:"PATCH",body:{manualModelTemporaryChat:v}})).status,200);
  f.store.updateSettings({prefixCacheEnabled:true});
  let seq=0,cid,latest;
  f.robin.openTurn=(_,opts)=>{
    latest=opts;
    if(!opts.continuation)cid="c_policy_"+(++seq);
    const id=cid;
    return { events:(async function* () {
      yield {type:"frame",bytes:contFrame(id)};
      yield {type:"frame",bytes:responseFrame("OK",{convId:id})};
      yield {type:"end",httpStatus:200,grpcStatus:0};
    })(),cancel(){} };
  };
  const messages=[{role:"user",content:"First turn"}];
  const run=async (temp,expectedHit)=>{
    const r=await sendChat(f,{model:"gemini-neon",store:false,messages});
    assert.equal(r.status,200,JSON.stringify(await r.json()));
    assert.equal(latest.temporaryChat,temp);
    assert.equal(Boolean(latest.continuation),expectedHit);
    messages.push({role:"assistant",content:"OK"},{role:"user",content:"More details"});
  };
  await run(true,false);
  await set(false);
  await run(false,false);
  await run(false,true);
  await set(true);
  await run(true,false);
  await run(true,true);
});
