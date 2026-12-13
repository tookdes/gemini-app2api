import test from 'node:test';
import assert from 'node:assert/strict';
import { AccountProviderRouter, GraphQLArrayStreamParser, extractWebAgentSnapshot, WebAgentProvider } from '../src/gateway/web-agent-provider.mjs';
import { fixture } from './gateway-fixture.mjs';

class FakeAccounts {
  constructor(records) { this.records = new Map(records.map((a) => [a.id, a])); }
  record(id) {
    const value = this.records.get(id);
    if (!value) throw Object.assign(new Error('ACCOUNT_NOT_FOUND'), { code: 'ACCOUNT_NOT_FOUND', status: 404 });
    return value;
  }
}

const webAccount = { id: 'acc-a', label: 'a@example.invalid', googleSubject: '10001', providerMode: 'web-agent' };
const fakeAccounts = () => new FakeAccounts([webAccount]);

class FakeTransport {
  constructor(replies) { this.replies = [...replies]; this.seen = []; }
  isConfigured() { return true; }
  async runTurn(input) {
    this.seen.push(structuredClone({ ...input, signal: undefined }));
    const reply = this.replies.shift();
    if (!reply) throw new Error('NO_FAKE_REPLY');
    return {
      frames: 2,
      thinkingLevel: input.thinkingLevel,
      observedMode: input.model === 'gemini-carbon' ? 8 : input.model === 'gemini-hydrogen' ? 1 : 3,
      upstreamHttpStatus: 200,
      receivedBytes: Buffer.byteLength(reply.text),
      modelAttributionName: 'synthetic web agent',
      authuser: input.account?.webAgentAuthuser ?? '0',
      ...reply,
    };
  }
}

const base = (messages, extra = {}) => ({
  model: 'gemini-neon',
  messages,
  tools: [],
  stream: false,
  store: false,
  ...extra,
});

test('GraphQLArrayStreamParser handles fragmented Web Agent arrays', () => {
  const parser = new GraphQLArrayStreamParser();
  const raw = `)]}'\n[{"data":{"generate":{"phase":"COMPLETED","turn":{"currentTurnIdentifiers":{"conversationId":"c1","requestId":"r1","responseId":"p1"},"response":{"modelResponses":[{"responseId":"p1","markdownResponse":"pong","resolvedModeCategory":"MODE_CATEGORY_PRO"}]}}}}}]`;
  const out = [];
  for (let i = 0; i < raw.length; i += 7) out.push(...parser.push(raw.slice(i, i + 7)));
  assert.equal(out.length, 1);
  const snap = extractWebAgentSnapshot(out[0]);
  assert.equal(snap.phase, 'COMPLETED');
  assert.equal(snap.conversationId, 'c1');
  assert.equal(snap.requestId, 'r1');
  assert.equal(snap.responseId, 'p1');
  assert.equal(snap.text, 'pong');
  assert.equal(snap.resolvedModeCategory, 'MODE_CATEGORY_PRO');
});

test('WebAgentProvider continues the real upstream conversation with only the safe delta', async () => {
  const transport = new FakeTransport([
    { text: 'pong', conversationId: 'conv-1', requestId: 'req-1', responseId: 'resp-1' },
    { text: 'second', conversationId: 'conv-1', requestId: 'req-2', responseId: 'resp-2' },
  ]);
  const provider = new WebAgentProvider(fakeAccounts(), { transport });
  const context = { owner: 'owner', sessionId: 'stable', preNormalized: false };
  const first = await provider.runTurn('acc-a', base([{ role: 'user', content: 'ping' }]), () => {}, context);
  assert.equal(first.providerMode, 'web-agent');
  assert.equal(first.continued, false);
  assert.equal(transport.seen[0].account.id, 'acc-a');
  assert.deepEqual(transport.seen[0].identifiers, {});
  assert.match(transport.seen[0].prompt, /\[User\]\nping/);

  const secondBody = base([
    { role: 'user', content: 'ping' },
    { role: 'assistant', content: 'pong' },
    { role: 'user', content: 'again' },
  ]);
  const second = await provider.runTurn('acc-a', secondBody, () => {}, context);
  assert.equal(second.continued, true);
  assert.deepEqual(transport.seen[1].identifiers, {
    conversationId: 'conv-1', parentRequestId: 'req-1', parentResponseId: 'resp-1',
  });
  assert.match(transport.seen[1].prompt, /\[User\]\nagain/);
  assert.doesNotMatch(transport.seen[1].prompt, /\[User\]\nping/);
});

test('WebAgentProvider drops the cursor when caller history diverges', async () => {
  const transport = new FakeTransport([
    { text: 'pong', conversationId: 'conv-1', requestId: 'req-1', responseId: 'resp-1' },
    { text: 'fresh', conversationId: 'conv-2', requestId: 'req-2', responseId: 'resp-2' },
  ]);
  const provider = new WebAgentProvider(fakeAccounts(), { transport });
  const context = { owner: 'owner', sessionId: 'stable' };
  await provider.runTurn('acc-a', base([{ role: 'user', content: 'ping' }]), () => {}, context);
  const divergent = base([
    { role: 'user', content: 'different root' },
    { role: 'assistant', content: 'not pong' },
    { role: 'user', content: 'continue' },
  ]);
  const result = await provider.runTurn('acc-a', divergent, () => {}, context);
  assert.equal(result.continued, false);
  assert.deepEqual(transport.seen[1].identifiers, {});
  assert.match(transport.seen[1].prompt, /different root/);
});

test('WebAgentProvider preserves the existing validated caller-tool protocol', async () => {
  const transport = new FakeTransport([{
    text: '```tool_call\n{"name":"lookup","arguments":{"key":"x"}}\n```',
    conversationId: 'conv-t', requestId: 'req-t', responseId: 'resp-t',
  }]);
  const provider = new WebAgentProvider(fakeAccounts(), { transport });
  const events = [];
  const result = await provider.runTurn('acc-a', {
    model: 'gemini-neon',
    messages: [{ role: 'user', content: 'use the tool' }],
    tools: [{ type: 'function', function: { name: 'lookup', description: 'test', parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false } } }],
    tool_choice: 'auto',
    stream: true,
  }, (event) => { events.push(event); }, { owner: 'owner', sessionId: 'tools', incrementalOutput: true });
  assert.equal(result.calls.length, 1);
  assert.equal(result.calls[0].function.name, 'lookup');
  assert.equal(JSON.parse(result.calls[0].function.arguments).key, 'x');
  assert.ok(events.some((event) => event.call?.function?.name === 'lookup'));
});

test('WebAgentProvider separates upstream cursors by the existing account id', async () => {
  const accounts = new FakeAccounts([
    webAccount,
    { id: 'acc-b', label: 'b@example.invalid', googleSubject: '10002', providerMode: 'web-agent' },
  ]);
  const transport = new FakeTransport([
    { text: 'A', conversationId: 'conv-a', requestId: 'req-a', responseId: 'resp-a' },
    { text: 'B', conversationId: 'conv-b', requestId: 'req-b', responseId: 'resp-b' },
  ]);
  const provider = new WebAgentProvider(accounts, { transport });
  const context = { owner: 'owner', sessionId: 'same-client-session' };
  await provider.runTurn('acc-a', base([{ role: 'user', content: 'one' }]), () => {}, context);
  await provider.runTurn('acc-b', base([{ role: 'user', content: 'two' }]), () => {}, context);
  assert.deepEqual(transport.seen[1].identifiers, {});
  assert.equal(transport.seen[0].account.id, 'acc-a');
  assert.equal(transport.seen[1].account.id, 'acc-b');
});

test('AccountProviderRouter chooses Robin or Web Agent independently per existing account', async () => {
  const accounts = new FakeAccounts([
    { id: 'acc-r', providerMode: 'robin' },
    { id: 'acc-w', providerMode: 'web-agent' },
  ]);
  const seen = [];
  const robinProvider = { sessions: new Map(), async runTurn(id) { seen.push(['robin', id]); return { content: 'r', calls: [] }; } };
  const webAgentProvider = { sessions: new Map(), async runTurn(id) { seen.push(['web-agent', id]); return { providerMode: 'web-agent', content: 'w', calls: [] }; }, close() {}, invalidateAccount() {} };
  const router = new AccountProviderRouter(accounts, { robinProvider, webAgentProvider });
  await router.runTurn('acc-r', {}, () => {}, {});
  await router.runTurn('acc-w', {}, () => {}, {});
  assert.deepEqual(seen, [['robin', 'acc-r'], ['web-agent', 'acc-w']]);
});


test('admin can switch an existing account between Robin and Web Agent without creating a new account', async () => {
  const f = await fixture({ accountCount: 1 });
  try {
    const id = f.store.data.accounts[0].id;
    const changed = await f.admin(`accounts/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: { providerMode: 'web-agent', webAgentAuthuser: '2' },
    });
    assert.equal(changed.status, 200);
    const listed = await f.admin('accounts');
    assert.equal(listed.status, 200);
    const body = await listed.json();
    assert.equal(body.accounts.length, 1);
    assert.equal(body.accounts[0].id, id);
    assert.equal(body.accounts[0].providerMode, 'web-agent');
    assert.equal(body.accounts[0].webAgentAuthuser, '2');
  } finally {
    await f.close();
  }
});
