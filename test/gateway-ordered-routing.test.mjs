import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { lengthDelimited as m, varintField as v } from "../native-wire/protobuf.mjs";
import { AccountPool } from "../src/gateway/pool.mjs";
import { ORDERED_QUOTA_RECHECK_MS } from "../src/gateway/ordered-routing.mjs";
import { parseAccountOrder } from "../src/gateway/routing-policy.mjs";
import { fixture, textFrame } from "./gateway-fixture.mjs";
import { WebAgentTransport } from "../src/gateway/web-agent-provider.mjs";

const order = ["acc-2", "acc-0", "acc-1"];
const [A, B, C] = order;
const model = "gemini-neon";
const req = { owner: "owner", model };
const exhausted = (reason = 6) => Object.assign(Error("fixture quota"), {
  code: "NATIVE_QUOTA_EXHAUSTED", status: 429, nativeEvidence: { downgradeReason: reason },
});
function poolFor(t, options = {}) {
  const accounts = [...order].sort().map(id => ({
    id, enabled: true, status: "ready", authenticationStatus: "signed_in", providerMode: "robin",
  }));
  const pool = new AccountPool({ list: () => accounts }, { accountOrder: order, ...options });
  t.after(() => pool.close());
  return { pool, accounts };
}
const chosen = async id => id;
const downgrade = reason => m(1003, m(1, Buffer.concat([v(9, 1), v(11, 1), v(31, reason), v(41, 6)])));
const send = f => f.api("/v1/responses", { method: "POST", body: { model, input: "Fixture" } });
async function until(fn) {
  const end = Date.now() + 2000;
  while (!fn() && Date.now() < end) await sleep(5);
  assert.ok(fn());
}

test("order is explicitly enabled, copied and distinct from the old allowlist", async t => {
  assert.equal(parseAccountOrder(), null);
  assert.equal(parseAccountOrder("round_robin"), null);
  assert.deepEqual(parseAccountOrder(JSON.stringify(order)), order);
  for (const bad of ["", "[]", "null", "{}", '["A","A"]', '["a",1]', '[" "]']) {
    assert.throws(() => parseAccountOrder(bad), { code: "INVALID_ACCOUNT_ORDER" });
  }
  const list = [...order];
  const { pool } = poolFor(t, { accountOrder: list, routingAccountIds: [C, B] });
  list.reverse();
  assert.equal(pool.routingAllowed(A), false);
  assert.deepEqual(pool.routingPolicy(), { mode: "strict_order", configuredAccountCount: 2 });
  for (let n = 0; n < 5; n++) assert.equal((await pool.run(req, chosen)).accountId, B);
  const plain = poolFor(t, { accountOrder: null, routingAccountIds: [C, B] }).pool;
  assert.deepEqual((await Promise.all([plain.run(req, chosen), plain.run(req, chosen)])).map(x => x.accountId), [B, C]);
});

test("missing or broken accounts block routing; explicit disable and incompatible provider may skip", async t => {
  const { pool, accounts } = poolFor(t);
  const a = accounts.find(x => x.id === A);
  a.status = "auth_error";
  await assert.rejects(pool.run(req, chosen), { code: "ORDERED_ACCOUNT_NOT_READY" });
  a.enabled = false;
  assert.equal((await pool.run(req, chosen)).accountId, B);
  a.enabled = true; a.status = "ready"; a.providerMode = "web-agent";
  assert.equal((await pool.run({ ...req, autoRoute: "robin-only" }, chosen)).accountId, B);
  accounts.splice(accounts.indexOf(a), 1);
  await assert.rejects(pool.run(req, chosen), { code: "ORDERED_ACCOUNT_MISSING" });
});

test("one request traverses A/B/C on proven exhaustion, skips held accounts, then rechecks without rotating sticky sessions", async t => {
  let now = 1700000000000;
  const { pool } = poolFor(t, { now: () => now });
  const seen = [];
  const session = { ...req, sessionId: "sticky" };
  const answer = await pool.run(session, async id => {
    seen.push(id);
    if (id !== C) throw exhausted(id === A ? 2 : 3);
    return id;
  });
  assert.equal(answer.accountId, C);
  assert.deepEqual(seen, order);
  assert.equal((await pool.run(req, chosen)).accountId, C);
  assert.equal((await pool.run({ ...req, model: "gemini-hydrogen" }, chosen)).accountId, A);
  now += ORDERED_QUOTA_RECHECK_MS;
  assert.equal((await pool.run(req, chosen)).accountId, A);
  assert.equal((await pool.run(session, chosen)).accountId, C);
  await assert.rejects(pool.run(req, async () => { throw exhausted(); }), { code: "NATIVE_QUOTA_EXHAUSTED" });
  await assert.rejects(pool.run(req, chosen), { code: "NATIVE_QUOTA_EXHAUSTED", status: 429 });
  assert.ok(pool.snapshotAccounts().every(a => a.inFlight === 0 && a.quotaHolds.length === 1));
  await pool.runTest(A, { model }, () => ({ model, resolvedModeCategory: 3, attribution: "Used 4 Neon High model" }));
  assert.equal((await pool.run(req, chosen)).accountId, A);
});

test("no spill on throttle, HTTP/gRPC rate codes, low budget, auth, empty and upstream failures despite recovery flags", async t => {
  const { pool } = poolFor(t, { allowAutomaticRecovery: true, allowQuotaFailover: true, allowEmptyResponseFailover: true });
  for (const failure of [
    { code: "NATIVE_QUOTA_EXHAUSTED", status: 429, grpcStatus: 8 },
    { code: "NATIVE_RATE_LIMITED", status: 429 },
    { code: "NATIVE_QUOTA_INSUFFICIENT", status: 429, nativeEvidence: { downgradeReason: 8 } },
    { code: "NATIVE_PERMISSION_OR_AUTH", status: 401 },
    { code: "NATIVE_CONNECTION_FAILED", status: 502, shortOutput: true },
    { code: "EMPTY_NATIVE_RESPONSE", status: 502 },
    { ...exhausted(), providerMode: "web-agent" },
  ]) {
    const seen = [];
    await assert.rejects(pool.run(req, async id => { seen.push(id); throw failure; }), { code: failure.code });
    assert.deepEqual(seen, [A]);
    assert.equal((await pool.run(req, chosen)).accountId, A);
  }
});

test("bound turns or published output cannot be replayed across accounts; stale reservation is released", async t => {
  for (const bound of [true, false]) {
    const { pool } = poolFor(t);
    const reservation = pool.reserveSlot(model);
    const seen = [];
    await assert.rejects(pool.run({ ...req, preferredAccountId: bound ? A : null }, async id => {
      seen.push(id); throw Object.assign(exhausted(), { responseStarted: !bound });
    }), { code: "NATIVE_QUOTA_EXHAUSTED" });
    assert.deepEqual(seen, [A]);
    await assert.rejects(pool.run({ ...req, preferredAccountId: A }, chosen), { status: 429 });
    assert.equal((await pool.run({ ...req, reservation }, chosen)).accountId, B);
    assert.equal(pool.stats(A).inFlight, 0);
    assert.equal(pool.stats(B).inFlight, 0);
    assert.equal((await pool.run({ ...req, preferredAccountId: C }, chosen)).accountId, C);
  }
});

test("strict mode without a queue returns busy instead of using the next account", async t => {
  const { pool } = poolFor(t);
  const slots = [pool.reserveSlot(model), pool.reserveSlot(model)];
  assert.equal(pool.reserveSlot(model), null);
  await assert.rejects(pool.run(req, chosen), { status: 429, code: "GATEWAY_BUSY" });
  for (const slot of slots) slot.release();
  assert.equal((await pool.run(req, chosen)).accountId, A);
});

test("HTTP: busy primary queues; an exhausted A waits for busy B under maxConcurrent=1 without spilling to C", async t => {
  const f = await fixture({ accountCount: 3, accountOrder: order, queueWaitMs: 3000 });
  t.after(f.close);
  f.store.data.settings.maxConcurrent = 1;
  const pool = f.app.pool;
  const slots = [pool.reserveSlot(model), pool.reserveSlot(model)];
  const bSlots = [0, 1].map(() => pool.reserveSlot(model, { boundAccountId: B }));
  const attempts = [];
  const original = f.app.provider.runTurn.bind(f.app.provider);
  f.app.provider.runTurn = (id, ...args) => { attempts.push(id); return original(id, ...args); };
  let i = 0;
  f.robin.openTurn = () => ({
    events: (async function* () {
      yield { type: "frame", bytes: ++i === 1 ? downgrade(6) : textFrame("recovered") };
      yield { type: "end", grpcStatus: 0, httpStatus: 200 };
    })(), cancel() {},
  });
  const response = send(f);
  await until(() => f.app.overview().metrics.queued === 1);
  assert.deepEqual(attempts, []);
  slots[0].release();
  await until(() => attempts.length === 1 && f.app.overview().metrics.queued === 1);
  assert.deepEqual(attempts, [A]);
  assert.equal(f.app.overview().metrics.active, 1);
  bSlots[0].release();
  const r = await response;
  const result = await r.json();
  assert.equal(r.status, 200, JSON.stringify(result));
  assert.equal(r.headers.get("x-gemini-failover-reason"), "quota");
  assert.deepEqual(attempts, [A, B]);
  slots[1].release(); bSlots[1].release();
  const next = await send(f); await next.text();
  assert.equal(next.status, 200);
  assert.deepEqual(attempts, [A, B, B]);
  assert.equal(f.app.overview().metrics.active, 0);
  assert.equal(f.app.overview().trafficShaping.queuedBytes, 0);
  const data = (await (await f.admin("accounts")).json()).accounts;
  assert.equal(data.find(a => a.id === A).quotaHolds[0].model, model);
  assert.equal(data.find(a => a.id === B).routingPriority, 2);
  assert.ok(data.every(a => !a.inFlight));
});

test("HTTP: provider continuation waits for its account, and queue timeout never spills", async t => {
  const f = await fixture({ accountCount: 3, accountOrder: order, queueWaitMs: 150 });
  t.after(f.close);
  f.app.provider.selectionHintFor = () => ({ preferredAccountId: B });
  const slots = [0, 1].map(() => f.app.pool.reserveSlot(model, { boundAccountId: B }));
  const timeout = await send(f);
  assert.equal(timeout.status, 429);
  assert.equal((await timeout.json()).error.code, "GATEWAY_BUSY");
  assert.equal(f.seen.length, 0);
  for (const slot of slots) slot.release();
  const next = await send(f); await next.text();
  assert.equal(next.status, 200);
  assert.equal(f.app.overview().requests[0].accountId, B);
});

test("Auto keeps the same model's Web and Robin quota scopes separate", async t => {
  const { pool, accounts } = poolFor(t);
  for (const a of accounts) a.providerMode = "auto";
  const turn = { ...req, autoRoute: "robin" };
  assert.equal((await pool.run(turn, async id => {
    if (id === A) throw exhausted();
    return id;
  })).accountId, B);
  assert.equal((await pool.run({ ...req, autoRoute: "web-agent" }, chosen)).accountId, A);
  assert.equal((await pool.run(turn, chosen)).accountId, B);
});

test("HTTP: a provider binding lost in the queue is not silently replayed on another account", async t => {
  const f = await fixture({ accountCount: 3, accountOrder: order, queueWaitMs: 2000 });
  t.after(f.close);
  const pool = f.app.pool;
  f.app.provider.selectionHintFor = () => ({ preferredAccountId: B });
  const slots = [0, 1].map(() => pool.reserveSlot(model, { boundAccountId: B }));
  const pending = send(f);
  await until(() => f.app.overview().metrics.queued === 1);
  f.app.provider.selectionHintFor = () => null;
  slots[0].release();
  const result = await pending;
  assert.equal(result.status, 503);
  assert.equal((await result.json()).error.code, "SESSION_ACCOUNT_UNAVAILABLE");
  assert.equal(f.seen.length, 0);
  slots[1].release();
  assert.equal(pool.stats(B).inFlight, 0);
  assert.equal(f.app.overview().metrics.active, 0);
});

const strict = (accountIds = order) => ({ mode: "strict_order", accountIds });
const roundRobin = { mode: "round_robin", accountIds: [] };
const readOrder = async f => (await f.admin("account-order")).json();
const patchOrder = (f, body, headers) => f.admin("account-order", { method: "PATCH", body, headers });
async function saveOrder(f, body) {
  const response = await patchOrder(f, body);
  const saved = await response.json();
  assert.equal(response.status, 200, JSON.stringify(saved));
  assert.equal(saved.source, "admin");
  assert.equal(saved.mode, body.mode);
  assert.deepEqual(saved.accountIds, body.accountIds);
  return saved;
}

test("Admin order: legacy defaults, live strict subset, health, effective queue and explicit round-robin", async t => {
  const f = await fixture({ accountCount: 3, allowAutomaticRecovery: true });
  t.after(f.close);
  const allowedAccountIds = [B, C, A];
  assert.deepEqual(await readOrder(f), {
    ...roundRobin, allowedAccountIds, missingAccountIds: [], source: "deployment", queueWaitMs: 0,
  });
  assert.equal(Object.hasOwn(f.store.data, "accountOrder"), false);
  const saved = await saveOrder(f, strict([A, C]));
  assert.equal(saved.queueWaitMs, 60000);
  assert.deepEqual(saved.allowedAccountIds, allowedAccountIds);
  assert.deepEqual(saved, await readOrder(f));
  assert.equal(f.app.overview().trafficShaping.queueEnabled, true);
  assert.equal(f.app.overview().automaticRecoveryEnabled, false);
  assert.equal((await (await f.request("/health")).json()).automaticRecoveryEnabled, false);
  const ready = await (await f.request("/ready")).json();
  assert.deepEqual(ready.routingPolicy, { mode: "strict_order", configuredAccountCount: 2 });
  assert.ok(!JSON.stringify(ready).includes(A));
  assert.equal(f.app.overview().accounts.find(a => a.id === B).routingExclusionReason, "ACCOUNT_ORDER");
  const settings = await (await f.admin("settings", { method: "PATCH", body: { maxConcurrent: 4 } })).json();
  assert.equal(settings.queueWaitMs, 60000);
  assert.equal(Object.hasOwn(f.store.data.settings, "queueWaitMs"), false);
  assert.ok(!JSON.stringify(settings).includes(A));
  for (let i = 0; i < 3; i++) {
    const r = await send(f); await r.text(); assert.equal(r.status, 200);
    assert.equal(f.app.overview().requests[0].accountId, A);
  }
  assert.equal((await saveOrder(f, roundRobin)).queueWaitMs, 0);
  assert.equal(f.app.overview().automaticRecoveryEnabled, true);
  assert.equal(f.app.overview().trafficShaping.queueEnabled, false);
  assert.equal(f.app.pool.routingAllowed(B), true);
  assert.deepEqual((await Promise.all([f.app.pool.run(req, chosen), f.app.pool.run(req, chosen)])).map(x => x.accountId), [B, C]);
  await f.admin("settings", { method: "PATCH", body: { queueWaitMs: 0 } });
  assert.equal((await saveOrder(f, strict())).queueWaitMs, 0);
  assert.equal(f.app.overview().audit.filter(a => a.action === "account-order.updated").length, 3);
});

test("Admin order: authorization, invalid and excluded IDs fail without changing deployment policy", async t => {
  const f = await fixture({ accountCount: 3, routingAccountIds: [A, B], accountOrder: [B, C] });
  t.after(f.close);
  f.store.data.accounts.find(a => a.id === A).enabled = false;
  assert.equal((await f.api("/admin/api/account-order")).status, 401);
  assert.equal((await f.request("/admin/api/account-order", { method: "PATCH", body: roundRobin,
    headers: { Origin: f.base } })).status, 401);
  for (const headers of [{ Origin: "https://wrong.invalid" }, { "X-CSRF-Token": "wrong" }])
    assert.equal((await patchOrder(f, roundRobin, headers)).status, 403);
  for (const bad of [{}, { mode: "round_robin" }, { mode: "other", accountIds: [] },
    { ...roundRobin, accountIds: [B] }, { ...strict(), source: "admin" }, strict(null), strict([]),
    strict([B, B]), strict([0]), strict(["*"]), strict(Array.from({ length: 129 }, (_, i) => "acc-" + i))]) {
    const r = await patchOrder(f, bad);
    assert.equal(r.status, 400);
    assert.equal((await r.json()).error.code, "INVALID_ACCOUNT_ORDER");
  }
  const excluded = await patchOrder(f, strict([C]));
  assert.equal(excluded.status, 403);
  assert.equal((await excluded.json()).error.code, "ORDERED_ACCOUNT_NOT_ALLOWED");
  const missing = await patchOrder(f, strict(["missing"]));
  assert.equal(missing.status, 409);
  assert.equal((await missing.json()).error.code, "ORDERED_ACCOUNT_MISSING");
  assert.equal((await f.admin("settings", { method: "PATCH", body: { accountOrder: strict() } })).status, 400);
  assert.deepEqual(await readOrder(f), {
    ...strict([B]), allowedAccountIds: [B, A], missingAccountIds: [], source: "deployment", queueWaitMs: 60000,
  });
  assert.equal(f.store.data.accountOrder, undefined);
  await saveOrder(f, strict([A, B]));
  assert.equal((await f.app.pool.run(req, chosen)).accountId, B);
  await saveOrder(f, roundRobin);
  assert.equal(f.app.pool.routingAllowed(C), false);
});

test("Admin order: removing a primary blocks its rank until explicitly repaired, never appends unselected accounts", async t => {
  const f = await fixture({ accountCount: 3 });
  t.after(f.close);
  await saveOrder(f, strict([A, C]));
  assert.equal((await f.admin("accounts/" + A, { method: "DELETE" })).status, 200);
  const blocked = await readOrder(f);
  assert.deepEqual(blocked.accountIds, [A, C]);
  assert.deepEqual(blocked.allowedAccountIds, [B, C]);
  assert.deepEqual(blocked.missingAccountIds, [A]);
  const r = await send(f);
  assert.equal(r.status, 503);
  assert.equal((await r.json()).error.code, "ORDERED_ACCOUNT_MISSING");
  assert.equal(f.seen.length, 0);
  assert.equal((await patchOrder(f, strict([A, C]))).status, 409);
  await saveOrder(f, strict([C]));
  assert.equal((await f.app.pool.run(req, chosen)).accountId, C);
  assert.equal(f.app.pool.routingAllowed(B), false);
});

test("Admin order: reordering preserves sessions, holds and the policy already queued; only new work changes", async t => {
  const f = await fixture({ accountCount: 3 });
  t.after(f.close);
  const pool = f.app.pool;
  await saveOrder(f, strict());
  const sticky = { ...req, sessionId: "admin-sticky" };
  assert.equal((await pool.run(sticky, chosen)).accountId, A);
  const busy = [pool.reserveSlot(model), pool.reserveSlot(model)];
  const pending = send(f);
  await until(() => f.app.overview().metrics.queued === 1);
  await saveOrder(f, strict([B, A, C]));
  assert.equal(f.app.overview().metrics.queued, 1);
  assert.equal((await pool.run(req, chosen)).accountId, B);
  busy[0].release();
  const result = await pending;
  assert.equal(result.status, 200);
  await result.text();
  assert.equal(f.app.overview().requests[0].accountId, A);
  busy[1].release();
  assert.equal((await pool.run(sticky, chosen)).accountId, A);
  const confirmed = await pool.run(req, async id => { if (id === B) throw exhausted(); return id; });
  assert.equal(confirmed.accountId, A);
  const holds = pool.snapshotAccounts().find(a => a.id === B).quotaHolds;
  assert.equal(holds.length, 1);
  await saveOrder(f, strict([B, C, A]));
  assert.deepEqual(pool.snapshotAccounts().find(a => a.id === B).quotaHolds, holds);
  assert.equal((await pool.run(req, chosen)).accountId, C);
  await saveOrder(f, roundRobin);
  await saveOrder(f, strict([B, A]));
  assert.equal((await pool.run(req, chosen)).accountId, A);
  await assert.rejects(pool.run({ ...req, preferredAccountId: C }, chosen), { code: "SESSION_ACCOUNT_UNAVAILABLE" });
});

test("Admin order: switching to round-robin mid-generation preserves admitted strict retry and shared capacity", async t => {
  const f = await fixture({ accountCount: 3 });
  t.after(f.close);
  await saveOrder(f, strict());
  const pool = f.app.pool;
  const slots = [0, 1].map(() => pool.reserveSlot(model, { boundAccountId: B }));
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let calls = 0;
  f.robin.openTurn = () => ({
    events: (async function* () {
      if (++calls === 1) {
        await gate;
        yield { type: "frame", bytes: downgrade(6) };
      } else {
        yield { type: "frame", bytes: textFrame("recovered") };
      }
      yield { type: "end", grpcStatus: 0, httpStatus: 200 };
    })(), cancel() { release(); },
  });
  const pending = send(f);
  await until(() => calls === 1);
  assert.equal(pool.stats(A).inFlight, 1);
  assert.equal((await saveOrder(f, roundRobin)).queueWaitMs, 0);
  release();
  await until(() => f.app.overview().metrics.queued === 1);
  assert.equal(calls, 1);
  assert.equal(pool.stats(B).inFlight, 2);
  slots[0].release();
  const response = await pending; await response.text();
  assert.equal(response.status, 200);
  assert.equal(f.app.overview().requests[0].accountId, B);
  assert.equal(calls, 2);
  slots[1].release();
  assert.ok(pool.snapshotAccounts().every(a => a.inFlight === 0));
  await saveOrder(f, strict());
  assert.equal((await pool.run(req, chosen)).accountId, B);
});

test("Admin order: a failed persistence attempt never publishes an uncommitted policy", async t => {
  const f = await fixture({ accountCount: 3, accountOrder: order });
  t.after(f.close);
  const original = f.store.save.bind(f.store);
  const before = await readOrder(f);
  f.store.save = () => { throw Error("synthetic write error"); };
  assert.equal((await patchOrder(f, roundRobin)).status, 500);
  assert.deepEqual(await readOrder(f), before);
  f.store.save = original;
  const saved = await saveOrder(f, strict([B, A]));
  f.store.save = () => { throw Error("synthetic write error"); };
  assert.equal((await patchOrder(f, roundRobin)).status, 500);
  assert.deepEqual(await readOrder(f), saved);
  f.store.save = () => { original(); throw Object.assign(Error("synthetic directory fsync"), { stateCommitted: true }); };
  assert.equal((await patchOrder(f, roundRobin)).status, 500);
  assert.equal((await readOrder(f)).mode, "round_robin");
  f.store.save = original;
});

// GetUsageInfo row.2 is a float32 fraction. Include a misleading weekly row
// first so these tests cannot pass by reading row zero or max(percentage).
function usagePayload(fraction) {
  const row = (label, value) => {
    const bytes = Buffer.alloc(5); bytes[0] = 21; bytes.writeFloatLE(value, 1);
    return m(2, Buffer.concat([bytes, m(3, Buffer.from(label))]));
  };
  return m(3, Buffer.concat([row("Weekly limit", 1), row("Current usage", fraction)]));
}
const usage = (now = Date.now(), pct = 89) => ({
  source: "official", provider: "google-robin", status: "ok",
  updatedAt: new Date(now).toISOString(), usageUpdatedAt: new Date(now).toISOString(),
  usageRows: [{
    label: " Current_Usage ", providerPercent: pct, percentMeaning: "used",
    sourcePath: "getUsageInfo.3[0].2[1]", timestampMeaning: "window_refresh",
  }],
});
const upstream429 = () => Object.assign(Error("generation"), {
  status: 429, code: "NATIVE_QUOTA_EXHAUSTED", nativeEvidence: { phase: "read", upstreamHttpStatus: 429 },
});

test("strict HTTP: 89% + upstream generation refusal tries B in the same request, without an open Admin page", async t => {
  for (const kind of ["http", "grpc", "low-budget"]) {
    let fetches = 0, attempts = 0;
    const f = await fixture({ accountCount: 3, accountOrder: order, quotaFetch: async () => {
      fetches++; return { payload: usagePayload(.89) };
    } });
    t.after(f.close);
    f.robin.openTurn = () => ({
      events: (async function* () {
        if (++attempts === 1) {
          if (kind === "low-budget") yield { type: "frame", bytes: downgrade(8) };
          else yield { type: "end", httpStatus: kind === "http" ? 429 : 200, grpcStatus: kind === "grpc" ? 8 : 0 };
          return;
        }
        yield { type: "frame", bytes: textFrame("ok") };
        yield { type: "end", httpStatus: 200, grpcStatus: 0 };
      })(), cancel() {},
    });
    const response = await send(f); await response.text();
    assert.equal(response.status, 200, kind);
    assert.equal(response.headers.get("x-gemini-failover-reason"), "quota_usage");
    assert.equal(attempts, 2);
    assert.equal(fetches, 1);
    assert.equal(f.app.overview().requests[0].accountId, B);
    const data = f.app.pool.snapshotAccounts();
    const a = data.find(a => a.id === A);
    assert.equal(a.quotaHolds[0].reason, "quota_usage");
    assert.equal(a.quotaHolds[0].transport, "robin");
    assert.equal(a.quotaHolds[0].model, model);
    assert.ok(a.quota.usageRows[1].providerPercent > 88);
    assert.ok(data.filter(a => a.id !== A).every(a => !a.quota.usageRows.length));
    assert.equal((await f.app.pool.run(req, chosen)).accountId, B);
    assert.equal((await f.app.pool.run({ ...req, model: "gemini-hydrogen" }, chosen)).accountId, A);
  }
});

test("strict HTTP: float32 exactly 80%, 79% and failed refresh do not advance; no weekly or stale fallback", async t => {
  for (const fraction of [.80, .79, null]) {
    let fetches = 0;
    const f = await fixture({ accountCount: 3, accountOrder: order, quotaFetch: async () => {
      fetches++;
      if (fraction === null) throw Object.assign(Error("quota service"), { code: "QUOTA_RATE_LIMITED", status: 429 });
      return { payload: usagePayload(fraction) };
    } });
    t.after(f.close);
    f.app.accounts.record(A).quota = usage(Date.now() - 600_000);
    f.robin.openTurn = () => ({
      events: (async function* () { yield { type: "end", httpStatus: 429, grpcStatus: 0 }; })(), cancel() {},
    });
    const response = await send(f);
    assert.equal(response.status, 429);
    assert.equal((await response.json()).error.code, "NATIVE_RATE_LIMITED");
    assert.equal(fetches, 1);
    assert.equal(f.app.overview().requests[0].providerAttempts, 1);
    assert.equal((await f.app.pool.run(req, chosen)).accountId, A);
    assert.ok(f.app.pool.snapshotAccounts().every(a => !a.quotaHolds.length));
  }
});

test("only a single fresh official used-percent Current usage row on the refusing account qualifies", async t => {
  const now = Date.now();
  const q = usage(now), [row] = q.usageRows;
  for (const invalid of [
    null, { ...q, status: "missing" }, { ...q, status: "error" }, { ...q, source: "unknown" },
    { ...q, provider: "other" }, { ...q, usageUpdatedAt: null }, usage(now + 1),
    { ...usage(now - 300000), updatedAt: q.updatedAt },
    { ...q, usageRows: [row, row] }, { ...q, usageRows: [{ ...row, label: "Weekly limit" }] },
    { ...q, usageRows: [{ ...row, percentMeaning: "remaining" }] },
    { ...q, usageRows: [{ ...row, providerTimestamp: new Date(now - 100).toISOString() }] },
    ...[null, NaN, 80, 101].map(pct => usage(now, pct)),
  ]) {
    const { pool, accounts } = poolFor(t, { now: () => now });
    for (const a of accounts) a.quota = a.id === A ? invalid : q;
    const seen = [];
    await assert.rejects(pool.run(req, async id => { seen.push(id); throw upstream429(); }), { status: 429 });
    assert.deepEqual(seen, [A]);
    assert.equal((await pool.run(req, chosen)).accountId, A);
  }
});

test("strict cached usage never turns a local busy, control-plane rejection or generic error into a switch", async t => {
  const { pool, accounts } = poolFor(t);
  for (const a of accounts) a.quota = usage();
  pool.accounts.refreshQuota = async () => assert.fail("fresh cache must not refresh");
  for (const failure of [
    { code: "GATEWAY_BUSY", status: 429 },
    { code: "QUOTA_REFRESH_THROTTLED", status: 429 },
    { code: "NATIVE_QUOTA_EXHAUSTED", status: 429 },
    { code: "NATIVE_TURN_FAILED", status: 502 },
    { ...upstream429(), nativeEvidence: { phase: "upload", upstreamHttpStatus: 429 } },
    { ...upstream429(), nativeEvidence: { phase: "auth", upstreamHttpStatus: 429 } },
  ]) {
    const seen = [];
    await assert.rejects(pool.run(req, async id => { seen.push(id); throw failure; }), { code: failure.code });
    assert.deepEqual(seen, [A]);
  }
  const busy = [pool.reserveSlot(model), pool.reserveSlot(model)];
  await assert.rejects(pool.run(req, chosen), { code: "GATEWAY_BUSY" });
  for (const slot of busy) slot.release();
  assert.equal((await pool.run(req, chosen)).accountId, A);
});

test("strict cached 89%: do not replay bound turns or started output, recheck at the earlier window change", async t => {
  for (const bound of [true, false]) {
    let now = Date.now();
    const { pool, accounts } = poolFor(t, { now: () => now });
    const a = accounts.find(a => a.id === A);
    a.quota = usage(now);
    a.quota.usageRows[0].providerTimestamp = new Date(now + 60_000).toISOString();
    const seen = [];
    await assert.rejects(pool.run({ ...req, preferredAccountId: bound ? A : null }, async id => {
      seen.push(id); throw Object.assign(upstream429(), { responseStarted: !bound });
    }), { code: "NATIVE_QUOTA_EXHAUSTED" });
    assert.deepEqual(seen, [A]);
    await assert.rejects(pool.run({ ...req, preferredAccountId: A }, chosen), { code: "ORDERED_USAGE_LIMIT", status: 429 });
    assert.equal((await pool.run(req, chosen)).accountId, B);
    now += 60_000;
    assert.equal((await pool.run(req, chosen)).accountId, A);
  }
});

test("Web 429 is eligible only at executeSubscription; Auto keeps Robin and Web holds separate", async t => {
  for (const point of ["page", "xsrf", "generation"]) {
    const f = await fixture({ accountProviderMode: "auto", accountCount: 3, accountOrder: order });
    t.after(f.close);
    const calls = [];
    f.app.accounts.record(A).quota = usage();
    f.app.provider.web.t = new WebAgentTransport({ credentialManager: {
      async get(a) { calls.push(a.id); return a.id; },
      async navigateWithCredential(id) {
        return { url: new URL("https://gemini.google.com/agent"),
          response: new Response("window.WIZ_global_data = {};", { status: point === "page" && id === A ? 429 : 200 }) };
      },
      async fetchWithCredential(id, url, options) {
        if (options.method !== "POST") return new Response("mock-xsrf", { status: point === "xsrf" && id === A ? 429 : 200 });
        if (id === A) return new Response("", { status: 429 });
        return Response.json([{ data: { generate: { phase: "COMPLETED", turn: {
          response: { modelResponses: [{ resolvedModeCategory: "MODE_CATEGORY_PRO", modelAttributionName: "4 Neon", markdownResponse: "ok" }] },
        } } } }]);
      },
    } });
    const r = await send(f);
    const result = await r.json();
    assert.equal(r.status, point === "generation" ? 200 : 429, JSON.stringify(result));
    assert.deepEqual(calls, point === "generation" ? [A, B] : [A]);
    const holds = f.app.pool.snapshotAccounts().find(a => a.id === A).quotaHolds;
    if (point === "generation") {
      assert.equal(holds[0].transport, "web-agent");
      assert.equal(holds[0].reason, "quota_usage");
      assert.equal((await f.app.pool.run({ ...req, autoRoute: "robin" }, chosen)).accountId, A);
      assert.equal((await f.app.pool.run({ ...req, autoRoute: "web-agent" }, chosen)).accountId, B);
    } else assert.deepEqual(holds, []);
  }
});

test("strict generation 429: a late usage lookup cannot replace a concurrent confirmed hold", async t => {
  const { pool } = poolFor(t);
  let finish;
  pool.accounts.refreshQuota = async () => new Promise(resolve => { finish = resolve; });
  const first = pool.run(req, async id => {
    if (id === A) throw upstream429();
    return id;
  });
  await until(() => !!finish);
  const second = await pool.run(req, async id => {
    if (id === A) throw exhausted();
    return id;
  });
  assert.equal(second.accountId, B);
  const before = pool.snapshotAccounts().find(a => a.id === A).quotaHolds;
  assert.equal(before[0].reason, "quota");
  finish(usage());
  assert.equal((await first).accountId, B);
  assert.deepEqual(pool.snapshotAccounts().find(a => a.id === A).quotaHolds, before);
});

test("strict generation 429: usage lookup is bounded by the turn deadline and preserves the upstream failure", async t => {
  const f = await fixture({ accountCount: 3, accountOrder: order, quotaFetch: async (_, { signal }) =>
    new Promise((_, reject) => signal.addEventListener("abort", () => reject(Error("cancelled")), { once: true })) });
  t.after(f.close);
  const refusal = upstream429();
  const pool = f.app.pool;
  const start = Date.now();
  await assert.rejects(pool.run({ ...req, deadlineAt: start + 450 }, async () => { throw refusal; }), e => e === refusal);
  assert.ok(Date.now() - start < 1800);
  assert.equal(f.app.accounts.quotaPending.size, 0);
  assert.equal((await pool.run(req, chosen)).accountId, A);
});

test("strict order honors the media route's explicit free-tier exclusion without changing ordinary order", async t => {
  const { pool, accounts } = poolFor(t);
  const official = nativeTier => ({ source: "official", provider: "google-robin", rpc: "GetUserStatus", status: "ok", nativeTier });
  accounts.find(a => a.id === A).subscription = official(1);
  accounts.find(a => a.id === B).subscription = official(2);
  const mediaReq = { ...req, model: "gemini-hydrogen" };
  assert.equal((await pool.run(mediaReq, chosen)).accountId, A);
  assert.equal((await pool.run({ ...mediaReq, excludeConfirmedFree: true }, chosen)).accountId, B);
  await assert.rejects(pool.run({ ...mediaReq, excludeConfirmedFree: true, preferredAccountId: A }, chosen), { code: "SESSION_ACCOUNT_UNAVAILABLE" });
});

test("high-resolution image routing respects confirmed tier under strict order", async t => {
  const { pool, accounts } = poolFor(t);
  const official = nativeTier => ({ source: "official", provider: "google-robin", rpc: "GetUserStatus", status: "ok", nativeTier });
  accounts.find(a => a.id === A).subscription = official(4);
  accounts.find(a => a.id === B).subscription = official(2);
  const mediaReq = { ...req, model: "gemini-hydrogen", requireConfirmedHighResImageTier: true };
  assert.equal((await pool.run(mediaReq, chosen)).accountId, B);
  await assert.rejects(pool.run({ ...mediaReq, preferredAccountId: A }, chosen), { code: "SESSION_ACCOUNT_UNAVAILABLE" });
});

test("Anthropic and Gemini REST admissions obey strict order and stop on an unavailable primary", async t => {
  for (const [path, body] of [
    ["/v1/messages", { model, max_tokens: 256, messages: [{ role: "user", content: "Fixture" }] }],
    ["/v1beta/models/gemini-neon:generateContent", { contents: [{ role: "user", parts: [{ text: "Fixture" }] }] }],
  ]) {
    const f = await fixture({ accountCount: 3, accountOrder: order, queueWaitMs: 0, turns: ["first", "second"] });
    t.after(f.close);
    const selected = [];
    const run = f.app.provider.runTurn.bind(f.app.provider);
    f.app.provider.runTurn = (account, ...rest) => { selected.push(account); return run(account, ...rest); };
    const send = () => f.api(path, { method: "POST", body });
    assert.equal((await send()).status, 200, path);
    assert.equal((await send()).status, 200, path);
    assert.deepEqual(selected, [A, A], path);
    f.store.data.accounts.find(x => x.id === A).status = "auth_error";
    const rejected = await send();
    assert.equal(rejected.status, 503, path);
    assert.deepEqual(selected, [A, A], path);
  }
});
