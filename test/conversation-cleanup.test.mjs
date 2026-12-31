import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.mjs';
import { frameGrpcMessage } from '../native-wire/robin-current.mjs';
import {
  DELETE_CONVERSATION_RPC,
  LIST_CONVERSATIONS_RPC,
  listNativeConversationsPage,
  listAllNativeConversations,
  clearAllNativeConversations,
} from '../src/gateway/native-conversation-cleanup.mjs';
import { createConversationAutoCleanup } from '../src/gateway/conversation-auto-cleanup.mjs';
import { NativeDirectProvider } from '../src/native-provider.mjs';
import { ContinuationCache } from '../src/gateway/continuation-cache.mjs';
import { StateStore, parseAutoDeleteConversationsEnv } from '../src/gateway/state.mjs';
import { Accounts } from '../src/gateway/accounts.mjs';
import { createGateway } from '../src/gateway/app.mjs';
import { runGeminiCli } from '../extensions/cli/cli.js';
import { runMcpCli } from '../extensions/mcp/cli.js';
import { createMcpToolHandlers } from '../extensions/mcp/tools.js';
import { createMcpDispatcher } from '../src/gateway/mcp-core.mjs';
import { registerGeminiAppExtension } from '../extensions/pi/provider.js';
import { createGeminiStreamHandler } from '../extensions/pi/stream.js';
import { createOpenCodeFetch } from '../extensions/opencode/fetch.js';
import { VIRTUAL_BASE_URL } from '../extensions/opencode/models.js';
import { createGeminiAppOpenClawPlugin } from '../extensions/openclaw/index.js';

const tmpDir = (t, prefix) => {
  const dir = fs.mkdtempSync(path.join(process.env.PI_SCRATCH_DIR || fs.realpathSync(os.tmpdir()), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const bufSink = () => {
  let out = '';
  const s = new Writable({ write(c, _e, cb) { out += c.toString('utf8'); cb(); } });
  return { stream: s, text: () => out };
};
const fakeH2Connect = (handler) => () => {
  const client = new EventEmitter();
  client.destroy = () => {};
  client.request = (headers) => {
    const req = new EventEmitter();
    req.rstCode = 0;
    req.close = () => {};
    const chunks = [];
    req.on('data', () => {});
    req.write = (c) => chunks.push(Buffer.from(c));
    req.end = (c) => {
      if (c) chunks.push(Buffer.from(c));
      const body = Buffer.concat(chunks);
      queueMicrotask(async () => {
        try {
          const res = await handler({ path: headers[':path'], body });
          if (res.closeEarly) { req.emit('close'); return; }
          req.emit('response', { ':status': String(res.httpStatus ?? 200) });
          if (res.frame) req.emit('data', frameGrpcMessage(res.frame));
          req.emit('trailers', { 'grpc-status': String(res.grpcStatus ?? 0) });
          req.emit('end');
        } catch {
          req.emit('error', new Error('mock h2 error'));
        }
      });
    };
    return req;
  };
  return client;
};
const encodeListResp = (items, nextToken = null) => Buffer.concat([
  ...items.map(({ id, ts, secretTitle }) => m(1, Buffer.concat([
    m(1, Buffer.from(id)),
    ...(secretTitle ? [m(2, Buffer.from(secretTitle)), m(3, Buffer.from('Secret snippet'))] : []),
    ...(ts !== undefined ? [m(6, v(1, ts))] : []),
  ]))),
  ...(nextToken ? [m(2, Buffer.from(nextToken))] : []),
]);

test('listNativeConversationsPage and listAllNativeConversations paginate, guard loops, and never extract titles', async () => {
  const connect = fakeH2Connect(({ path: rpcPath, body }) => {
    assert.equal(rpcPath, LIST_CONVERSATIONS_RPC);
    const hasTok = body.subarray(5).includes(Buffer.from('page-2'));
    return hasTok
      ? { frame: encodeListResp([{ id: 'conv-2', ts: 1700000002 }, { id: 'conv-3', ts: 1700000003, secretTitle: 'TOP_SECRET_TITLE_B' }]) }
      : { frame: encodeListResp([{ id: 'conv-1', ts: 1700000001, secretTitle: 'TOP_SECRET_TITLE_A' }, { id: 'conv-2', ts: 1700000002 }], 'page-2') };
  });
  const p1 = await listNativeConversationsPage('tok_ok', { connect });
  assert.equal(p1.ok, true);
  assert.equal(p1.conversations.length, 2);
  const all = await listAllNativeConversations('tok_ok', { connect });
  assert.equal(all.ok, true);
  assert.equal(all.truncated, false);
  assert.equal(all.pages, 2);
  assert.deepEqual(all.conversations, [
    { conversationId: 'conv-1', updatedAtMs: 1700000001000 },
    { conversationId: 'conv-2', updatedAtMs: 1700000002000 },
    { conversationId: 'conv-3', updatedAtMs: 1700000003000 },
  ]);
  assert.doesNotMatch(JSON.stringify(all), /TOP_SECRET_TITLE|Secret snippet/);

  const loopConnect = fakeH2Connect(() => ({ frame: encodeListResp([{ id: 'conv-loop' }], 'same-tok') }));
  const looped = await listAllNativeConversations('tok_ok', { connect: loopConnect, maxPages: 10 });
  assert.equal(looped.ok, true);
  assert.equal(looped.truncated, true);
  assert.equal(looped.pages, 2);
});

test('clearAllNativeConversations enforces bounded concurrency, transient retry, excludeIds, and reconciliation', async () => {
  let listCalls = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  let c3Attempts = 0;
  let remainingAfter = ['c2'];
  const deletedOrder = [];
  const connect = fakeH2Connect(async ({ path: rpcPath, body }) => {
    if (rpcPath === LIST_CONVERSATIONS_RPC) {
      listCalls += 1;
      const ids = listCalls === 1 ? ['c1', 'c2', 'c3', 'c4', 'c5'] : remainingAfter;
      return { frame: encodeListResp(ids.map((id) => ({ id }))) };
    }
    assert.equal(rpcPath, DELETE_CONVERSATION_RPC);
    const id = body.subarray(7).toString('utf8');
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 15));
    inFlight -= 1;
    if (id === 'c3' && c3Attempts++ === 0) return { closeEarly: true };
    deletedOrder.push(id);
    return { httpStatus: 200, grpcStatus: 0 };
  });

  const okRes = await clearAllNativeConversations({
    getAccessToken: async () => 'tok_ok',
    excludeIds: ['c2'],
    concurrency: 2,
    delayMs: 5,
    connect,
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.discovered, 5);
  assert.equal(okRes.skippedActive, 1);
  assert.equal(okRes.attempted, 4);
  assert.equal(okRes.deleted, 4);
  assert.equal(okRes.failed, 0);
  assert.equal(okRes.remaining, 0);
  assert.equal(okRes.verified, true);
  assert.equal(maxInFlight <= 2, true);
  assert.equal(c3Attempts, 2);
  assert.equal(deletedOrder.includes('c2'), false);

  listCalls = 0;
  remainingAfter = ['c2', 'c5'];
  const remRes = await clearAllNativeConversations({
    getAccessToken: async () => 'tok_ok',
    excludeIds: new Set(['c2']),
    concurrency: 2,
    delayMs: 0,
    connect,
  });
  assert.equal(remRes.ok, false);
  assert.equal(remRes.verified, true);
  assert.equal(remRes.remaining, 1);
  assert.equal(remRes.code, 'CLEANUP_REMAINING');
});

test('createConversationAutoCleanup single-flight sweep, dedup, cap, flush, and ContinuationCache onRetire', async () => {
  const deleted = [];
  let releaseFirst;
  const firstGate = new Promise((r) => { releaseFirst = r; });
  const cleanup = createConversationAutoCleanup({
    maxQueueSize: 3,
    maxPerTrigger: 2,
    delayMs: 0,
    isActiveConvId: (_acc, id) => id === 'conv-active',
    deleteConversation: async (_tok, id) => {
      if (id === 'conv-2') await firstGate;
      deleted.push(id);
      return { ok: true };
    },
  });
  assert.equal(cleanup.enqueue('a1', 'conv-1'), true);
  assert.equal(cleanup.enqueue('a1', 'conv-1'), false);
  assert.equal(cleanup.enqueue('a1', 'conv-2'), true);
  assert.equal(cleanup.enqueue('a1', 'conv-active'), true);
  assert.equal(cleanup.enqueue('a1', 'conv-4'), true); // drops oldest conv-1
  assert.equal(cleanup.snapshot().dropped, 1);
  assert.equal(cleanup.snapshot().pending, 3);

  const sweep1 = cleanup.triggerSweep({ getAccessToken: async () => 'tok_1' });
  const sweep2 = cleanup.triggerSweep({ getAccessToken: async () => 'tok_1' });
  releaseFirst();
  await Promise.all([sweep1, sweep2]);
  assert.deepEqual(deleted, ['conv-2']);
  assert.equal(cleanup.snapshot().skippedActive, 1);
  assert.equal(cleanup.snapshot().pending, 1);

  const flushed = await cleanup.flush({ getAccessToken: async () => 'tok_1', timeoutMs: 1000 });
  assert.equal(flushed.pending, 0);
  assert.equal(flushed.deleted, 2);
  assert.deepEqual(deleted, ['conv-2', 'conv-4']);

  let now = 1000;
  const retired = [];
  const cache = new ContinuationCache({
    maxEntries: 2,
    maxEntriesPerOwner: 2,
    idleTtlMs: 50,
    now: () => now,
    onRetire: (ev) => retired.push(ev),
  });
  const guard = cache.captureGuard('o1', 'a1');
  assert.equal(cache.commitSeed({ owner: 'o1', accountId: 'a1', nextPrefixHash: 'h1', contBytes: Buffer.from('1'), convId: 'c1', guard }), true);
  assert.equal(cache.commitSeed({ owner: 'o1', accountId: 'a1', nextPrefixHash: 'h1b', contBytes: Buffer.from('1b'), convId: 'c1', guard }), true);
  assert.equal(retired.length, 0, 'same-convId re-seed must suppress onRetire');
  assert.equal(cache.commitSeed({ owner: 'o1', accountId: 'a1', nextPrefixHash: 'h2', contBytes: Buffer.from('2'), convId: 'c2', guard }), true);
  now += 30;
  assert.equal(cache.commitSeed({ owner: 'o1', accountId: 'a1', nextPrefixHash: 'h3', contBytes: Buffer.from('3'), convId: 'c3', guard }), true);
  assert.deepEqual(retired, [{ accountId: 'a1', conversationId: 'c1', reason: 'evicted' }]);
  now += 30;
  cache.acquireLease({ owner: 'o1', prefixHash: 'h2' });
  assert.equal(retired.some((r) => r.conversationId === 'c2' && r.reason === 'expired'), true);
  cache.clear();
  assert.equal(retired.some((r) => r.conversationId === 'c3' && r.reason === 'clear'), true);
});

test('Gateway Admin /conversations/count, /clear-all, prefix cache eviction, and autoDeleteConversations setting', async (t) => {
  assert.equal(parseAutoDeleteConversationsEnv(undefined), undefined);
  assert.equal(parseAutoDeleteConversationsEnv('0'), false);
  assert.equal(parseAutoDeleteConversationsEnv('1'), true);
  assert.throws(() => parseAutoDeleteConversationsEnv('maybe'), { code: 'INVALID_AUTO_DELETE_CONVERSATIONS' });

  const dir0 = tmpDir(t, 'gw-autodel-env-');
  const envOffStore = new StateStore({ directory: dir0, adminPassword: 'synthetic-admin-password-only', autoDeleteConversationsDefault: false });
  assert.equal(envOffStore.settings().autoDeleteConversations, false);

  const dir = tmpDir(t, 'gw-conv-cleanup-');
  const store = new StateStore({ directory: dir, adminPassword: 'synthetic-admin-password-only' });
  store.data.profile = { context: 2, enableFst: true, clientId: 'cid', clientSecret: 'sec', scopes: ['s'] };
  store.data.accounts.push({ id: 'acc-0', label: 'A0', enabled: true, status: 'ready', providerMode: 'robin', manualModelTemporaryChat: false, refreshToken: 'rt0', createdAt: Date.now() });
  store.updateSettings({ prefixCacheEnabled: true });
  store.save();
  const accounts = new Accounts(store, {
    identify: async () => ({ email: 'a0@example.invalid', subject: 's0' }),
    refresh: async () => ({ accessToken: 'tok-acc-0', expiresInSeconds: 3600 }),
    quotaFetch: async () => ({ payload: Buffer.alloc(0), observedAt: new Date().toISOString() }),
    subscriptionFetch: async () => ({ payload: Buffer.alloc(0), observedAt: new Date().toISOString() }),
  });
  let clearCalls = 0;
  const app = createGateway({
    store,
    accounts,
    openTurn: () => ({
      events: (async function* () {
        yield { type: 'frame', bytes: m(1003, m(1, Buffer.concat([
          m(1, Buffer.concat([m(1, Buffer.from('r1')), m(2, m(1, Buffer.from('Hi')))])),
          m(2, Buffer.concat([m(1, Buffer.from('conv-gw-1')), m(2, Buffer.from('req1'))])),
          v(9, 1), m(30, Buffer.from('Used 4 Neon High model')), v(41, 3), v(42, 2),
        ]))) };
        yield { type: 'frame', bytes: m(1014, m(1, Buffer.concat([m(1, Buffer.from('conv-gw-1')), m(2, Buffer.from('tok1'))]))) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
      cancel() {},
    }),
    listAllConversations: async () => ({ ok: true, conversations: [{ conversationId: 'conv-1' }, { conversationId: 'conv-2' }, { conversationId: 'conv-3' }], truncated: false, pages: 1, code: null }),
    clearAllConversations: async () => {
      clearCalls += 1;
      return { ok: true, discovered: 3, attempted: 3, deleted: 3, skippedActive: 0, failed: 0, remaining: 0, verified: true, truncated: false, code: null };
    },
  });
  t.after(() => app.close());
  const base = await app.listen({ host: '127.0.0.1', port: 0 });
  const apiKey = store.createKey('k1').key;
  const chatRes = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(chatRes.status, 200);
  await chatRes.json();

  const loginRes = await fetch(`${base}/admin/api/login`, {
    method: 'POST',
    headers: { Origin: base, 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'synthetic-admin-password-only' }),
  });
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];
  const { csrf } = await loginRes.json();
  const admin = (p, method = 'GET', body, withCsrf = true) => fetch(`${base}/admin/api/${p}`, {
    method,
    headers: { Cookie: cookie, Origin: base, ...(withCsrf ? { 'X-CSRF-Token': csrf } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

  const s0 = await (await admin('settings')).json();
  assert.equal(s0.autoDeleteConversations, false);
  assert.equal((await admin('settings', 'PATCH', { autoDeleteConversations: 'yes' })).status, 400);
  assert.equal((await admin('settings', 'PATCH', { autoDeleteConversations: false })).status, 200);
  assert.equal((await (await admin('settings')).json()).autoDeleteConversations, false);

  assert.equal((await (await admin('prefix-cache')).json()).entries, 1);
  assert.equal((await admin('accounts/acc-0/conversations/clear-all', 'POST', { confirmed: true }, false)).status, 403);
  const countRes = await admin('accounts/acc-0/conversations/count', 'POST', {});
  assert.equal(countRes.status, 200);
  assert.deepEqual(await countRes.json(), { ok: true, count: 3, truncated: false, code: null });

  const unconfirmed = await admin('accounts/acc-0/conversations/clear-all', 'POST', {});
  assert.equal(unconfirmed.status, 400);
  assert.equal((await unconfirmed.json()).error.code, 'CONFIRMATION_REQUIRED');
  assert.equal(clearCalls, 0);

  const cleared = await admin('accounts/acc-0/conversations/clear-all', 'POST', { confirmed: true });
  assert.equal(cleared.status, 200);
  assert.equal((await cleared.json()).deleted, 3);
  assert.equal(clearCalls, 1);
  assert.equal((await (await admin('prefix-cache')).json()).entries, 0);
});

test('Human-only surfaces: CLI, MCP CLI, MCP App-only UI action, Pi, and OpenClaw /gemini-clear-chats', async (t) => {
  const authMock = {
    status: () => ({ signedIn: true, accountEpoch: 2, accountEmail: 'u@example.com', subscriptionTier: 'pro', subscriptionRpc: 'GetUserStatus', termsAccepted: true }),
    getValidCredential: async () => ({ access: 'tok_human', accountEpoch: 2 }),
    ensureAccountEmail: async () => null,
    recordVerifiedSubscription: () => true,
  };
  let cliClears = 0;
  const cliClearFn = async () => { cliClears += 1; return { ok: true, discovered: 2, attempted: 2, deleted: 2, skippedActive: 0, failed: 0, remaining: 0, verified: true, truncated: false, code: null }; };
  const s1 = bufSink(); const e1 = bufSink();
  assert.equal(await runGeminiCli(['conversations', 'clear-all'], { authManager: authMock, stdin: { isTTY: false }, stdout: s1.stream, stderr: e1.stream, clearAllConversations: cliClearFn }), 2);
  assert.equal(cliClears, 0);
  const s2 = bufSink(); const e2 = bufSink();
  assert.equal(await runGeminiCli(['conversations', 'clear-all', '--yes', '--json'], { authManager: authMock, stdin: { isTTY: false }, stdout: s2.stream, stderr: e2.stream, clearAllConversations: cliClearFn }), 0);
  assert.equal(JSON.parse(s2.text()).deleted, 2);

  let mcpClears = 0;
  const mcpClearFn = async () => { mcpClears += 1; return { ok: true, discovered: 1, attempted: 1, deleted: 1, skippedActive: 0, failed: 0, remaining: 0, verified: true, truncated: false, code: null }; };
  const ms1 = bufSink(); const me1 = bufSink();
  assert.equal(await runMcpCli(['conversations', 'clear-all'], { authManager: authMock, stdin: { isTTY: false }, stdout: ms1.stream, stderr: me1.stream, clearAllConversations: mcpClearFn }), 2);
  assert.equal(mcpClears, 0);
  const ms2 = bufSink(); const me2 = bufSink();
  assert.equal(await runMcpCli(['conversations', 'clear-all', '--yes', '--json'], { authManager: authMock, stdin: { isTTY: false }, stdout: ms2.stream, stderr: me2.stream, clearAllConversations: mcpClearFn }), 0);
  assert.equal(JSON.parse(ms2.text()).deleted, 1);

  const handlers = createMcpToolHandlers({
    authManager: authMock,
    clearAllConversations: async () => ({ ok: true, discovered: 4, attempted: 4, deleted: 4, skippedActive: 0, failed: 0, remaining: 0, verified: true, truncated: false, code: null }),
  });
  t.after(() => handlers.dispose());
  const modelTools = (await createMcpDispatcher({ toolHandlers: handlers }).handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })).result.tools;
  assert.equal(modelTools.some((tool) => tool.name === 'gemini_account_ui_action'), false);
  const acctDef = handlers.getTools().find((tool) => tool.name === 'gemini_account');
  assert.equal(acctDef.inputSchema.properties.action.enum.includes('clear_all_conversations'), false);
  assert.equal((await handlers.callTool('gemini_account', { action: 'clear_all_conversations' })).isError, true);
  assert.equal((await handlers.callTool('gemini_account_ui_action', { action: 'clear_all_conversations', confirmed: true })).isError, true);
  const uiPoll = await handlers.callTool('gemini_account_ui_action', { action: 'poll' }, { clientSupportsMcpApps: true });
  const srvId = uiPoll.structuredContent.serverInstanceId;
  assert.equal((await handlers.callTool('gemini_account_ui_action', { action: 'clear_all_conversations', expected_account_epoch: 2, expected_server_instance_id: srvId }, { clientSupportsMcpApps: true })).isError, true);
  const uiOk = await handlers.callTool('gemini_account_ui_action', { action: 'clear_all_conversations', confirmed: true, expected_account_epoch: 2, expected_server_instance_id: srvId }, { clientSupportsMcpApps: true });
  assert.equal(uiOk.isError, undefined);
  assert.match(uiOk.content[0].text, /deleted 4/);

  const piCmds = new Map();
  let piCleared = 0;
  registerGeminiAppExtension(
    { registerProvider() {}, registerCommand(n, s) { piCmds.set(n, s); } },
    { listAllNativeConversations: async () => ({ ok: true, conversations: [{ conversationId: 'p1' }], truncated: false }), clearAllNativeConversations: async () => { piCleared += 1; return { ok: true, deleted: 1, failed: 0, remaining: 0, verified: true }; } },
  );
  const piNotices = [];
  const piCtx = { modelRegistry: { getApiKeyForProvider: async () => 'tok_pi' }, ui: { notify: (m, l) => piNotices.push({ m, l }) } };
  await piCmds.get('gemini-clear-chats').handler('', piCtx);
  assert.equal(piCleared, 0);
  assert.match(piNotices.at(-1).m, /--confirm/);
  await piCmds.get('gemini-clear-chats').handler('--confirm', piCtx);
  assert.equal(piCleared, 1);

  const ocCmds = [];
  let ocCleared = 0;
  createGeminiAppOpenClawPlugin({
    listAllNativeConversations: async () => ({ ok: true, conversations: [{ conversationId: 'o1' }, { conversationId: 'o2' }], truncated: false }),
    clearAllNativeConversations: async () => { ocCleared += 1; return { ok: true, discovered: 2, deleted: 2, failed: 0, remaining: 0, verified: true }; },
  }).register({ registerProvider() {}, registerCommand: (c) => ocCmds.push(c) });
  const ocClear = ocCmds.find((c) => c.name === 'gemini-clear-chats');
  const preview = await ocClear.handler({ token: 'tok_oc', args: '' });
  assert.equal(ocCleared, 0);
  assert.match(preview.text, /DANGER: Found 2/);
  const executed = await ocClear.handler({ token: 'tok_oc', args: 'confirm' });
  assert.equal(ocCleared, 1);
  assert.match(executed.text, /deleted=2/);
});

test('Regression: auto-cleanup flush respects disabled flag and hard timeout budget', async () => {
  let enabled = true;
  const deleted = [];
  const cleanupDisabled = createConversationAutoCleanup({
    isEnabled: () => enabled,
    delayMs: 0,
    deleteConversation: async (_tok, id) => {
      deleted.push(id);
      return { ok: true };
    },
  });
  assert.equal(cleanupDisabled.enqueue('a1', 'conv-1'), true);
  assert.equal(cleanupDisabled.enqueue('a1', 'conv-2'), true);
  enabled = false;
  const disabledSnap = await cleanupDisabled.flush({ getAccessToken: async () => 'tok', timeoutMs: 500 });
  assert.deepEqual(deleted, []);
  assert.equal(disabledSnap.pending, 2);
  assert.equal(disabledSnap.deleted, 0);

  const seenCalls = [];
  const cleanupBudget = createConversationAutoCleanup({
    delayMs: 50,
    deleteConversation: async (_tok, id, opts) => {
      seenCalls.push({ id, timeoutMs: opts.timeoutMs });
      await new Promise((r) => setTimeout(r, 70));
      return { ok: false, code: 'CLEANUP_STREAM_FAILED' }; // transient failure; retry must be skipped when budget < 150ms
    },
  });
  assert.equal(cleanupBudget.enqueue('a1', 'b1'), true);
  assert.equal(cleanupBudget.enqueue('a1', 'b2'), true);
  const tightSnap = await cleanupBudget.flush({ getAccessToken: async () => 'tok', timeoutMs: 140 });
  assert.equal(seenCalls.length, 1);
  assert.equal(seenCalls[0].id, 'b1');
  assert.equal(seenCalls[0].timeoutMs <= 140 && seenCalls[0].timeoutMs >= 1, true);
  assert.equal(tightSnap.pending, 1);
  assert.equal(tightSnap.failed, 1);
});

test('Regression: native-provider fails closed (no conversationId) on expectedConvId mismatch', async () => {
  const authMock = { getValidAccessToken: async () => 'tok_ok' };
  const makeFrame1014 = (convId) => ({
    type: 'frame',
    bytes: m(1014, m(1, Buffer.concat([m(1, Buffer.from(convId)), m(2, Buffer.from('tok1'))]))),
  });
  const makeFrame1003 = (convId) => ({
    type: 'frame',
    bytes: m(1003, m(1, Buffer.concat([
      m(1, Buffer.concat([m(1, Buffer.from('r1')), m(2, m(1, Buffer.from('Hi')))])),
      m(2, Buffer.concat([m(1, Buffer.from(convId)), m(2, Buffer.from('req1'))])),
      v(9, 1), m(30, Buffer.from('Used 4 Neon High model')), v(41, 3), v(42, 2),
    ]))),
  });

  // 1014 matches expectedConvId, then 1003 mismatches -> must fail closed with conversationId === undefined
  const p1 = new NativeDirectProvider(authMock, {
    openTurn: () => ({
      events: (async function* () {
        yield makeFrame1014('conv-expected');
        yield makeFrame1003('conv-wrong');
      })(),
      cancel() {},
    }),
  });
  await assert.rejects(
    () => p1.runTurn('acc-0', { model: 'gemini-neon', messages: [{ role: 'user', content: 'hi' }] }, () => {}, {
      continuation: { expectedConvId: 'conv-expected', bytes: Buffer.from('seed') },
    }),
    (err) => err?.code === 'CONTINUATION_STALE_HANDLE' && err?.conversationId === undefined,
  );

  // 1014 directly mismatches expectedConvId -> must fail closed with conversationId === undefined
  const p2 = new NativeDirectProvider(authMock, {
    openTurn: () => ({
      events: (async function* () {
        yield makeFrame1014('conv-wrong');
      })(),
      cancel() {},
    }),
  });
  await assert.rejects(
    () => p2.runTurn('acc-0', { model: 'gemini-neon', messages: [{ role: 'user', content: 'hi' }] }, () => {}, {
      continuation: { expectedConvId: 'conv-expected', bytes: Buffer.from('seed') },
    }),
    (err) => err?.code === 'CONTINUATION_STALE_HANDLE' && err?.conversationId === undefined,
  );
});

test('Regression: clearAllNativeConversations shouldSkipId and Gateway/MCP busy guards during active turns', async (t) => {
  const dynamicSkip = new Set();
  const deletedOrder = [];
  let listPass = 0;
  const connect = fakeH2Connect(async ({ path: rpcPath, body }) => {
    if (rpcPath === LIST_CONVERSATIONS_RPC) {
      listPass += 1;
      const ids = listPass === 1 ? ['c1', 'c2', 'c3'] : ['c2', 'c3'];
      return { frame: encodeListResp(ids.map((id) => ({ id }))) };
    }
    assert.equal(rpcPath, DELETE_CONVERSATION_RPC);
    const id = body.subarray(7).toString('utf8');
    if (id === 'c1') dynamicSkip.add('c3'); // becomes active before second batch
    deletedOrder.push(id);
    return { httpStatus: 200, grpcStatus: 0 };
  });
  const skipRes = await clearAllNativeConversations({
    getAccessToken: async () => 'tok_ok',
    excludeIds: ['c2'],
    shouldSkipId: (id) => dynamicSkip.has(id),
    concurrency: 1,
    delayMs: 0,
    connect,
  });
  assert.equal(skipRes.ok, true);
  assert.deepEqual(deletedOrder, ['c1']);
  assert.equal(skipRes.skippedActive, 2);
  assert.equal(skipRes.remaining, 0);

  // Gateway 409 ACCOUNT_BUSY while a non-temporary turn is in flight on acc-0
  const dir = tmpDir(t, 'gw-busy-clear-');
  const store = new StateStore({ directory: dir, adminPassword: 'synthetic-admin-password-only' });
  store.data.profile = { context: 2, enableFst: true, clientId: 'cid', clientSecret: 'sec', scopes: ['s'] };
  store.data.accounts.push({ id: 'acc-0', label: 'A0', enabled: true, status: 'ready', providerMode: 'robin', manualModelTemporaryChat: false, refreshToken: 'rt0', createdAt: Date.now() });
  store.save();
  const accounts = new Accounts(store, {
    identify: async () => ({ email: 'a0@example.invalid', subject: 's0' }),
    refresh: async () => ({ accessToken: 'tok-acc-0', expiresInSeconds: 3600 }),
    quotaFetch: async () => ({ payload: Buffer.alloc(0), observedAt: new Date().toISOString() }),
    subscriptionFetch: async () => ({ payload: Buffer.alloc(0), observedAt: new Date().toISOString() }),
  });
  let releaseTurn;
  let turnEntered;
  const turnEnteredPromise = new Promise((r) => { turnEntered = r; });
  const turnGate = new Promise((r) => { releaseTurn = r; });
  let gwClearCalls = 0;
  const app = createGateway({
    store,
    accounts,
    openTurn: () => ({
      events: (async function* () {
        turnEntered();
        await turnGate;
        yield { type: 'frame', bytes: m(1003, m(1, Buffer.concat([
          m(1, Buffer.concat([m(1, Buffer.from('r1')), m(2, m(1, Buffer.from('Hi')))])),
          m(2, Buffer.concat([m(1, Buffer.from('conv-busy-1')), m(2, Buffer.from('req1'))])),
          v(9, 1), m(30, Buffer.from('Used 4 Neon High model')), v(41, 3), v(42, 2),
        ]))) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
      cancel() {},
    }),
    clearAllConversations: async () => {
      gwClearCalls += 1;
      return { ok: true, discovered: 1, attempted: 1, deleted: 1, skippedActive: 0, failed: 0, remaining: 0, verified: true, truncated: false, code: null };
    },
  });
  t.after(() => app.close());
  const base = await app.listen({ host: '127.0.0.1', port: 0 });
  const apiKey = store.createKey('k1').key;
  const loginRes = await fetch(`${base}/admin/api/login`, {
    method: 'POST',
    headers: { Origin: base, 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'synthetic-admin-password-only' }),
  });
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];
  const { csrf } = await loginRes.json();

  const chatPromise = fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', messages: [{ role: 'user', content: 'hi' }] }),
  });
  await turnEnteredPromise;

  const busyRes = await fetch(`${base}/admin/api/accounts/acc-0/conversations/clear-all`, {
    method: 'POST',
    headers: { Cookie: cookie, Origin: base, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirmed: true }),
  });
  assert.equal(busyRes.status, 409);
  assert.equal((await busyRes.json()).error.code, 'ACCOUNT_BUSY');
  assert.equal(gwClearCalls, 0);

  releaseTurn();
  const chatDone = await chatPromise;
  assert.equal(chatDone.status, 200);
  await chatDone.json();

  const okClear = await fetch(`${base}/admin/api/accounts/acc-0/conversations/clear-all`, {
    method: 'POST',
    headers: { Cookie: cookie, Origin: base, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirmed: true }),
  });
  assert.equal(okClear.status, 200);
  assert.equal(gwClearCalls, 1);

  // MCP [CONVERSATIONS_BUSY] while a direct generation is active
  let mcpTurnEntered;
  let mcpReleaseTurn;
  const mcpEnteredPromise = new Promise((r) => { mcpTurnEntered = r; });
  const mcpGate = new Promise((r) => { mcpReleaseTurn = r; });
  const mcpAuth = {
    status: () => ({ signedIn: true, accountEpoch: 2, accountEmail: 'u@example.com', subscriptionTier: 'pro', subscriptionRpc: 'GetUserStatus', termsAccepted: true }),
    getValidCredential: async () => ({ access: 'tok_human', accountEpoch: 2, subscriptionTier: 'pro', subscriptionRpc: 'GetUserStatus' }),
    ensureAccountEmail: async () => null,
    recordVerifiedSubscription: () => true,
  };
  let mcpClearCalls = 0;
  const handlers = createMcpToolHandlers({
    authManager: mcpAuth,
    openTurn: () => ({
      events: (async function* () {
        mcpTurnEntered();
        await mcpGate;
        yield { type: 'frame', bytes: m(1003, m(1, Buffer.concat([
          m(1, Buffer.concat([m(1, Buffer.from('r1')), m(2, m(1, Buffer.from('Hi')))])),
          m(2, Buffer.concat([m(1, Buffer.from('conv-mcp-1')), m(2, Buffer.from('req1'))])),
          v(9, 1), m(30, Buffer.from('Used 4 Neon High model')), v(41, 3), v(42, 2),
        ]))) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
      cancel() {},
    }),
    clearAllConversations: async () => {
      mcpClearCalls += 1;
      return { ok: true, discovered: 1, attempted: 1, deleted: 1, skippedActive: 0, failed: 0, remaining: 0, verified: true, truncated: false, code: null };
    },
  });
  t.after(() => handlers.dispose());
  const uiPoll = await handlers.callTool('gemini_account_ui_action', { action: 'poll' }, { clientSupportsMcpApps: true });
  const srvId = uiPoll.structuredContent.serverInstanceId;
  const askPromise = handlers.callTool('ask_gemini', { prompt: 'hi', model: 'gemini-neon' });
  await mcpEnteredPromise;
  const mcpBusy = await handlers.callTool(
    'gemini_account_ui_action',
    { action: 'clear_all_conversations', confirmed: true, expected_account_epoch: 2, expected_server_instance_id: srvId },
    { clientSupportsMcpApps: true },
  );
  assert.equal(mcpBusy.isError, true);
  assert.match(mcpBusy.content[0].text, /^\[CONVERSATIONS_BUSY\]/);
  assert.equal(mcpClearCalls, 0);
  mcpReleaseTurn();
  await askPromise;
});

test('Regression P1-3: Clear ALL in flight blocks new non-temporary turns on Gateway account (ACCOUNT_CLEAR_IN_PROGRESS) and MCP Direct (CONVERSATIONS_BUSY)', async (t) => {
  // 1. Single-account Gateway: Clear ALL in flight rejects non-temporary turn with 503 ACCOUNT_CLEAR_IN_PROGRESS
  const dir1 = tmpDir(t, 'gw-clear-blocks-turn-');
  const store1 = new StateStore({ directory: dir1, adminPassword: 'synthetic-admin-password-only' });
  store1.data.profile = { context: 2, enableFst: true, clientId: 'cid', clientSecret: 'sec', scopes: ['s'] };
  store1.data.accounts.push({ id: 'acc-0', label: 'A0', enabled: true, status: 'ready', providerMode: 'robin', manualModelTemporaryChat: false, refreshToken: 'rt0', createdAt: Date.now() });
  store1.save();
  const accounts1 = new Accounts(store1, {
    identify: async () => ({ email: 'a0@example.invalid', subject: 's0' }),
    refresh: async () => ({ accessToken: 'tok-acc-0', expiresInSeconds: 3600 }),
    quotaFetch: async () => ({ payload: Buffer.alloc(0), observedAt: new Date().toISOString() }),
    subscriptionFetch: async () => ({ payload: Buffer.alloc(0), observedAt: new Date().toISOString() }),
  });
  let clearEntered;
  let releaseClear;
  const clearEnteredPromise = new Promise((r) => { clearEntered = r; });
  const clearGate = new Promise((r) => { releaseClear = r; });
  let openTurnCalls = 0;
  const app1 = createGateway({
    store: store1,
    accounts: accounts1,
    openTurn: () => {
      openTurnCalls += 1;
      return {
        events: (async function* () {
          yield { type: 'frame', bytes: m(1003, m(1, Buffer.concat([
            m(1, Buffer.concat([m(1, Buffer.from('r1')), m(2, m(1, Buffer.from('OK')))])),
            m(2, Buffer.concat([m(1, Buffer.from('conv-after-clear')), m(2, Buffer.from('req1'))])),
            v(9, 1), m(30, Buffer.from('Used 4 Neon High model')), v(41, 3), v(42, 2),
          ]))) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
        cancel() {},
      };
    },
    clearAllConversations: async () => {
      clearEntered();
      await clearGate;
      return { ok: true, discovered: 1, attempted: 1, deleted: 1, skippedActive: 0, failed: 0, remaining: 0, verified: true, truncated: false, code: null };
    },
  });
  t.after(() => app1.close());
  const base1 = await app1.listen({ host: '127.0.0.1', port: 0 });
  const key1 = store1.createKey('k1').key;
  const login1 = await fetch(`${base1}/admin/api/login`, {
    method: 'POST',
    headers: { Origin: base1, 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'synthetic-admin-password-only' }),
  });
  const cookie1 = login1.headers.get('set-cookie').split(';')[0];
  const { csrf: csrf1 } = await login1.json();

  const clearPromise = fetch(`${base1}/admin/api/accounts/acc-0/conversations/clear-all`, {
    method: 'POST',
    headers: { Cookie: cookie1, Origin: base1, 'X-CSRF-Token': csrf1, 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirmed: true }),
  });
  await clearEnteredPromise;

  const blockedRes = await fetch(`${base1}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key1}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(blockedRes.status, 503);
  assert.equal((await blockedRes.json()).error.code, 'ACCOUNT_CLEAR_IN_PROGRESS');
  assert.equal(openTurnCalls, 0);

  releaseClear();
  const clearDone = await clearPromise;
  assert.equal(clearDone.status, 200);

  const okAfter = await fetch(`${base1}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key1}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(okAfter.status, 200);
  assert.equal(openTurnCalls, 1);

  // 2. Multi-account Gateway: while acc-0 is clearing, turns route to acc-1 without touching acc-0
  const dir2 = tmpDir(t, 'gw-clear-routes-away-');
  const store2 = new StateStore({ directory: dir2, adminPassword: 'synthetic-admin-password-only' });
  store2.data.profile = { context: 2, enableFst: true, clientId: 'cid', clientSecret: 'sec', scopes: ['s'] };
  store2.data.accounts.push(
    { id: 'acc-0', label: 'A0', enabled: true, status: 'ready', providerMode: 'robin', manualModelTemporaryChat: false, refreshToken: 'rt0', createdAt: Date.now() },
    { id: 'acc-1', label: 'A1', enabled: true, status: 'ready', providerMode: 'robin', manualModelTemporaryChat: false, refreshToken: 'rt1', createdAt: Date.now() },
  );
  store2.save();
  const accounts2 = new Accounts(store2, {
    identify: async () => ({ email: 'a@example.invalid', subject: 's' }),
    refresh: async (rt) => ({ accessToken: rt === 'rt0' ? 'tok-0' : 'tok-1', expiresInSeconds: 3600 }),
    quotaFetch: async () => ({ payload: Buffer.alloc(0), observedAt: new Date().toISOString() }),
    subscriptionFetch: async () => ({ payload: Buffer.alloc(0), observedAt: new Date().toISOString() }),
  });
  let clear2Entered;
  let releaseClear2;
  const clear2EnteredPromise = new Promise((r) => { clear2Entered = r; });
  const clear2Gate = new Promise((r) => { releaseClear2 = r; });
  const seenTokens = [];
  const app2 = createGateway({
    store: store2,
    accounts: accounts2,
    openTurn: (tok) => {
      seenTokens.push(tok);
      return {
        events: (async function* () {
          yield { type: 'frame', bytes: m(1003, m(1, Buffer.concat([
            m(1, Buffer.concat([m(1, Buffer.from('r1')), m(2, m(1, Buffer.from('Routed')))])),
            m(2, Buffer.concat([m(1, Buffer.from('conv-acc-1')), m(2, Buffer.from('req1'))])),
            v(9, 1), m(30, Buffer.from('Used 4 Neon High model')), v(41, 3), v(42, 2),
          ]))) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
        cancel() {},
      };
    },
    clearAllConversations: async () => {
      clear2Entered();
      await clear2Gate;
      return { ok: true, discovered: 0, attempted: 0, deleted: 0, skippedActive: 0, failed: 0, remaining: 0, verified: true, truncated: false, code: null };
    },
  });
  t.after(() => app2.close());
  const base2 = await app2.listen({ host: '127.0.0.1', port: 0 });
  const key2 = store2.createKey('k2').key;
  const login2 = await fetch(`${base2}/admin/api/login`, {
    method: 'POST',
    headers: { Origin: base2, 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'synthetic-admin-password-only' }),
  });
  const cookie2 = login2.headers.get('set-cookie').split(';')[0];
  const { csrf: csrf2 } = await login2.json();

  const clear2Promise = fetch(`${base2}/admin/api/accounts/acc-0/conversations/clear-all`, {
    method: 'POST',
    headers: { Cookie: cookie2, Origin: base2, 'X-CSRF-Token': csrf2, 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirmed: true }),
  });
  await clear2EnteredPromise;

  const routedRes = await fetch(`${base2}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key2}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(routedRes.status, 200);
  assert.deepEqual(seenTokens, ['tok-1']);
  releaseClear2();
  await clear2Promise;

  // 3. MCP Direct: while Clear ALL is in flight, starting ask_gemini rejects with [CONVERSATIONS_BUSY]
  let mcpClearEntered;
  let releaseMcpClear;
  const mcpClearEnteredPromise = new Promise((r) => { mcpClearEntered = r; });
  const mcpClearGate = new Promise((r) => { releaseMcpClear = r; });
  let mcpOpenCalls = 0;
  const mcpAuth = {
    status: () => ({ signedIn: true, accountEpoch: 2, accountEmail: 'u@example.com', subscriptionTier: 'pro', subscriptionRpc: 'GetUserStatus', termsAccepted: true }),
    getValidCredential: async () => ({ access: 'tok_human', accountEpoch: 2, subscriptionTier: 'pro', subscriptionRpc: 'GetUserStatus' }),
    ensureAccountEmail: async () => null,
    recordVerifiedSubscription: () => true,
  };
  const handlers = createMcpToolHandlers({
    authManager: mcpAuth,
    openTurn: () => {
      mcpOpenCalls += 1;
      return { events: (async function* () { yield { type: 'end', httpStatus: 200, grpcStatus: 0 }; })(), cancel() {} };
    },
    clearAllConversations: async () => {
      mcpClearEntered();
      await mcpClearGate;
      return { ok: true, discovered: 1, attempted: 1, deleted: 1, skippedActive: 0, failed: 0, remaining: 0, verified: true, truncated: false, code: null };
    },
  });
  t.after(() => handlers.dispose());
  const uiPoll = await handlers.callTool('gemini_account_ui_action', { action: 'poll' }, { clientSupportsMcpApps: true });
  const srvId = uiPoll.structuredContent.serverInstanceId;
  const mcpClearPromise = handlers.callTool(
    'gemini_account_ui_action',
    { action: 'clear_all_conversations', confirmed: true, expected_account_epoch: 2, expected_server_instance_id: srvId },
    { clientSupportsMcpApps: true },
  );
  await mcpClearEnteredPromise;
  const busyAsk = await handlers.callTool('ask_gemini', { prompt: 'hi', model: 'gemini-neon' });
  assert.equal(busyAsk.isError, true);
  assert.match(busyAsk.content[0].text, /^\[CONVERSATIONS_BUSY\]/);
  assert.equal(mcpOpenCalls, 0);
  releaseMcpClear();
  await mcpClearPromise;
});

test('Regression P1-1: standalone Pi and OpenCode auto-delete never enqueue mismatched CONTINUATION_STALE_HANDLE or temporary gemini-auto conversation IDs', async () => {
  const makeCont = (convId, tok = 'tok_c') =>
    m(1014, m(1, Buffer.concat([m(1, Buffer.from(convId)), m(2, Buffer.from(tok))])));
  const makeResp = (text, convId, { mode = 3, attribution = 'Used 4 Neon High model' } = {}) =>
    m(1003, m(1, Buffer.concat([
      m(1, Buffer.concat([m(1, Buffer.from('r1')), m(2, m(1, Buffer.from(text)))])),
      m(2, Buffer.concat([m(1, Buffer.from(convId)), m(2, Buffer.from('req1'))])),
      v(9, 1),
      ...(attribution ? [m(30, Buffer.from(attribution))] : []),
      v(41, mode),
      v(42, 2),
    ])));

  // 1. Pi standalone stream handler
  class TestPiStream {
    constructor() {
      this.events = [];
      this.ended = false;
      this._waiters = [];
      this._res = new Promise((r) => { this._resolve = r; });
    }
    push(ev) {
      if (this.ended) return;
      this.events.push(ev);
      if (ev.type === 'done') this._resolve(ev.message);
      if (ev.type === 'error') this._resolve(ev.error);
      this._waiters.shift()?.({ value: ev, done: false });
    }
    end() {
      if (this.ended) return;
      this.ended = true;
      while (this._waiters.length) this._waiters.shift()({ value: undefined, done: true });
    }
    result() { return this._res; }
    async *[Symbol.asyncIterator]() {
      let i = 0;
      while (true) {
        if (i < this.events.length) { yield this.events[i++]; continue; }
        if (this.ended) return;
        const n = await new Promise((r) => this._waiters.push(r));
        if (n.done) return;
        yield n.value;
        i++;
      }
    }
  }

  const piDeleted = [];
  let piPhase = 'seed';
  const piHandler = createGeminiStreamHandler({
    createAssistantMessageEventStream: () => new TestPiStream(),
    getCurrentSystemPrompt: () => '',
    getCurrentTools: () => [],
    toToolDeclaration: () => ({}),
    prefixCache: true,
    autoDeleteConversations: true,
    deleteConversation: async (_tok, cid) => {
      piDeleted.push(cid);
      return { ok: true };
    },
    openTurn: (_tok, opts) => ({
      cancel() {},
      events: (async function* () {
        if (piPhase === 'seed') {
          yield { type: 'frame', bytes: makeCont('c_pi_seed') };
          yield { type: 'frame', bytes: makeResp('Seed OK', 'c_pi_seed') };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
          return;
        }
        if (piPhase === 'stale_then_fallback') {
          if (opts.continuation) {
            yield { type: 'frame', bytes: makeCont('c_pi_mismatched_stale') };
            yield { type: 'frame', bytes: makeResp('Stale wrong', 'c_pi_mismatched_stale') };
            yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
            return;
          }
          yield { type: 'frame', bytes: makeCont('c_pi_fallback') };
          yield { type: 'frame', bytes: makeResp('Fallback OK', 'c_pi_fallback') };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
          return;
        }
        // gemini-auto temporary turn
        assert.equal(opts.temporaryChat, true);
        yield { type: 'frame', bytes: makeCont('c_pi_temp_auto') };
        yield { type: 'frame', bytes: makeResp('Auto OK', 'c_pi_temp_auto', { mode: 6, attribution: null }) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
    }),
  });
  const piNeon = { id: 'gemini-neon', provider: 'gemini-app', api: 'gemini-app-api' };
  const piAuto = { id: 'gemini-auto', provider: 'gemini-app', api: 'gemini-app-api' };
  for await (const _ of piHandler.streamSimple(piNeon, { messages: [{ role: 'user', content: 'Turn 1' }] }, { apiKey: 'tok-pi', sessionId: 's-pi' })) {}
  piPhase = 'stale_then_fallback';
  for await (const _ of piHandler.streamSimple(piNeon, {
    messages: [
      { role: 'user', content: 'Turn 1' },
      { role: 'assistant', content: [{ type: 'text', text: 'Seed OK' }] },
      { role: 'user', content: 'Turn 2' },
    ],
  }, { apiKey: 'tok-pi', sessionId: 's-pi' })) {}
  piPhase = 'auto';
  for await (const _ of piHandler.streamSimple(piAuto, { messages: [{ role: 'user', content: 'Auto turn' }] }, { apiKey: 'tok-pi', sessionId: 's-pi-auto' })) {}
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(piDeleted.includes('c_pi_mismatched_stale'), false);
  assert.equal(piDeleted.includes('c_pi_temp_auto'), false);

  // 2. OpenCode standalone fetch
  const ocDeleted = [];
  let ocPhase = 'seed';
  const ocFetch = createOpenCodeFetch({
    prefixCache: true,
    autoDeleteConversations: true,
    resolveAccessToken: async () => ({ accessToken: 'tok-oc', subscriptionTier: 'pro', accountEpoch: 1 }),
    deleteConversation: async (_tok, cid) => {
      ocDeleted.push(cid);
      return { ok: true };
    },
    openTurn: (_tok, opts) => ({
      cancel() {},
      events: (async function* () {
        if (ocPhase === 'seed') {
          yield { type: 'frame', bytes: makeCont('c_oc_seed') };
          yield { type: 'frame', bytes: makeResp('OC Seed', 'c_oc_seed') };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
          return;
        }
        if (ocPhase === 'stale_then_fallback') {
          if (opts.continuation) {
            yield { type: 'frame', bytes: makeCont('c_oc_mismatched_stale') };
            yield { type: 'frame', bytes: makeResp('OC Stale', 'c_oc_mismatched_stale') };
            yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
            return;
          }
          yield { type: 'frame', bytes: makeCont('c_oc_fallback') };
          yield { type: 'frame', bytes: makeResp('OC Fallback', 'c_oc_fallback') };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
          return;
        }
        assert.equal(opts.temporaryChat, true);
        yield { type: 'frame', bytes: makeCont('c_oc_temp_auto') };
        yield { type: 'frame', bytes: makeResp('OC Auto', 'c_oc_temp_auto', { mode: 6, attribution: null }) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
    }),
  });
  await ocFetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'Turn 1' }] }),
  });
  ocPhase = 'stale_then_fallback';
  await ocFetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: false,
      messages: [
        { role: 'user', content: 'Turn 1' },
        { role: 'assistant', content: 'OC Seed' },
        { role: 'user', content: 'Turn 2' },
      ],
    }),
  });
  ocPhase = 'auto';
  await ocFetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-auto', stream: false, messages: [{ role: 'user', content: 'Auto turn' }] }),
  });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(ocDeleted.includes('c_oc_mismatched_stale'), false);
  assert.equal(ocDeleted.includes('c_oc_temp_auto'), false);
});

test('Regression P1-2: Clear ALL in CLI, MCP CLI, Pi, and OpenClaw fails closed if account identity changes between confirmation preview and execution', async () => {
  // 1. CLI interactive confirmation: epoch changes from 2 to 3 before execution
  let cliEpoch = 2;
  let cliRpcCalls = 0;
  const cliIn = new PassThrough();
  cliIn.isTTY = true;
  const cliAuth = {
    status: () => ({ signedIn: true, accountEpoch: cliEpoch, accountEmail: `u${cliEpoch}@example.com`, subscriptionTier: 'pro', subscriptionRpc: 'GetUserStatus', termsAccepted: true }),
    getValidCredential: async () => ({ access: `tok_cli_${cliEpoch}`, accountEpoch: cliEpoch }),
    ensureAccountEmail: async () => null,
    recordVerifiedSubscription: () => true,
  };
  const cliOut = bufSink();
  const cliErr = bufSink();
  const cliPromise = runGeminiCli(['conversations', 'clear-all'], {
    authManager: cliAuth,
    stdin: cliIn,
    stdout: cliOut.stream,
    stderr: cliErr.stream,
    clearAllConversations: (opts) => clearAllNativeConversations({
      ...opts,
      connect: fakeH2Connect(() => {
        cliRpcCalls += 1;
        return { frame: encodeListResp([{ id: 'c-cli' }]) };
      }),
    }),
  });
  await new Promise((r) => setTimeout(r, 20));
  cliEpoch = 3;
  cliIn.end('DELETE ALL\n');
  const cliCode = await cliPromise;
  assert.notEqual(cliCode, 0);
  assert.equal(cliRpcCalls, 0);
  assert.match(cliErr.text(), /OAUTH_ACCOUNT_CHANGED/);

  // 2. MCP CLI interactive confirmation: epoch changes from 2 to 3 before execution
  let mcpEpoch = 2;
  let mcpRpcCalls = 0;
  const mcpIn = new PassThrough();
  mcpIn.isTTY = true;
  const mcpAuth = {
    status: () => ({ signedIn: true, accountEpoch: mcpEpoch, accountEmail: `m${mcpEpoch}@example.com`, subscriptionTier: 'pro', subscriptionRpc: 'GetUserStatus', termsAccepted: true }),
    getValidCredential: async () => ({ access: `tok_mcp_${mcpEpoch}`, accountEpoch: mcpEpoch }),
    ensureAccountEmail: async () => null,
    recordVerifiedSubscription: () => true,
  };
  const mcpOut = bufSink();
  const mcpErr = bufSink();
  const mcpPromise = runMcpCli(['conversations', 'clear-all'], {
    authManager: mcpAuth,
    stdin: mcpIn,
    stdout: mcpOut.stream,
    stderr: mcpErr.stream,
    clearAllConversations: (opts) => clearAllNativeConversations({
      ...opts,
      connect: fakeH2Connect(() => {
        mcpRpcCalls += 1;
        return { frame: encodeListResp([{ id: 'c-mcp' }]) };
      }),
    }),
  });
  await new Promise((r) => setTimeout(r, 20));
  mcpEpoch = 3;
  mcpIn.end('DELETE ALL\n');
  const mcpCode = await mcpPromise;
  assert.notEqual(mcpCode, 0);
  assert.equal(mcpRpcCalls, 0);
  assert.match(mcpErr.text(), /OAUTH_ACCOUNT_CHANGED/);

  // 3. Pi /gemini-clear-chats: token/account switches while ui.confirm dialog is open
  const piCmds = new Map();
  let piCleared = 0;
  let piToken = 'tok_pi_A';
  registerGeminiAppExtension(
    { registerProvider() {}, registerCommand(n, s) { piCmds.set(n, s); } },
    {
      listAllNativeConversations: async () => ({ ok: true, conversations: [{ conversationId: 'p1' }], truncated: false }),
      clearAllNativeConversations: async () => { piCleared += 1; return { ok: true, deleted: 1, failed: 0, remaining: 0, verified: true }; },
    },
  );
  const piNotices = [];
  await piCmds.get('gemini-clear-chats').handler('', {
    modelRegistry: { getApiKeyForProvider: async () => piToken },
    ui: {
      notify: (msg, level) => piNotices.push({ msg, level }),
      confirm: async () => {
        piToken = 'tok_pi_B';
        return true;
      },
    },
  });
  assert.equal(piCleared, 0);

  // 4. OpenClaw /gemini-clear-chats: account switches between preview ('') and 'confirm'
  const ocCmds = [];
  let ocCleared = 0;
  createGeminiAppOpenClawPlugin({
    listAllNativeConversations: async () => ({ ok: true, conversations: [{ conversationId: 'o1' }], truncated: false }),
    clearAllNativeConversations: async () => { ocCleared += 1; return { ok: true, discovered: 1, deleted: 1, failed: 0, remaining: 0, verified: true }; },
  }).register({ registerProvider() {}, registerCommand: (c) => ocCmds.push(c) });
  const ocClear = ocCmds.find((c) => c.name === 'gemini-clear-chats');
  await ocClear.handler({ token: 'tok_oc_A', args: '' });
  await ocClear.handler({ token: 'tok_oc_B', args: 'confirm' });
  assert.equal(ocCleared, 0);
});

test('fork upgrades never activate cleanup or cache for an absent legacy setting; explicit values survive restart', async t => {
  const directory = tmpDir(t, 'gw-legacy-upgrade-');
  const store = new StateStore({ directory, adminPassword: 'synthetic-admin-password-only' });
  delete store.data.settings.prefixCacheEnabled;
  delete store.data.settings.autoDeleteConversations;
  store.save();
  let reloaded = new StateStore({ directory, adminPassword: 'synthetic-admin-password-only' });
  assert.equal(reloaded.settings().prefixCacheEnabled, false);
  assert.equal(reloaded.settings().autoDeleteConversations, false);
  let deletes = 0;
  const cleanup = createConversationAutoCleanup({
    isEnabled: () => reloaded.settings().autoDeleteConversations,
    delayMs: 0,
    deleteConversation: async () => { deletes++; return { ok: true }; },
  });
  assert.equal(cleanup.enqueue('acc-0', 'c_legacy'), false);
  await cleanup.triggerSweep({ getAccessToken: async () => 'synthetic-token' });
  assert.equal(deletes, 0);
  reloaded.updateSettings({ prefixCacheEnabled: false, autoDeleteConversations: false });
  reloaded = new StateStore({ directory, adminPassword: 'synthetic-admin-password-only' });
  assert.equal(reloaded.settings().prefixCacheEnabled, false);
  assert.equal(reloaded.settings().autoDeleteConversations, false);
  reloaded.updateSettings({ prefixCacheEnabled: true, autoDeleteConversations: true });
  reloaded = new StateStore({ directory, adminPassword: 'synthetic-admin-password-only' });
  assert.equal(reloaded.settings().prefixCacheEnabled, true);
  assert.equal(reloaded.settings().autoDeleteConversations, true);
  assert.equal(deletes, 0);
});
