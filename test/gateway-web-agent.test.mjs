import test from 'node:test';
import assert from 'node:assert/strict';
import { GraphQLArrayStreamParser, extractWebAgentSnapshot, WebAgentProvider } from '../src/gateway/web-agent-provider.mjs';
import { WebAgentPool } from '../src/gateway/web-agent-pool.mjs';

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
  const provider = new WebAgentProvider(null, { transport });
  const context = { owner: 'owner', sessionId: 'stable', preNormalized: false };
  const first = await provider.runTurn('web-agent', base([{ role: 'user', content: 'ping' }]), () => {}, context);
  assert.equal(first.continued, false);
  assert.deepEqual(transport.seen[0].identifiers, {});
  assert.match(transport.seen[0].prompt, /\[User\]\nping/);

  const secondBody = base([
    { role: 'user', content: 'ping' },
    { role: 'assistant', content: 'pong' },
    { role: 'user', content: 'again' },
  ]);
  const second = await provider.runTurn('web-agent', secondBody, () => {}, context);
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
  const provider = new WebAgentProvider(null, { transport });
  const context = { owner: 'owner', sessionId: 'stable' };
  await provider.runTurn('web-agent', base([{ role: 'user', content: 'ping' }]), () => {}, context);
  const divergent = base([
    { role: 'user', content: 'different root' },
    { role: 'assistant', content: 'not pong' },
    { role: 'user', content: 'continue' },
  ]);
  const result = await provider.runTurn('web-agent', divergent, () => {}, context);
  assert.equal(result.continued, false);
  assert.deepEqual(transport.seen[1].identifiers, {});
  assert.match(transport.seen[1].prompt, /different root/);
});

test('WebAgentProvider preserves the existing validated caller-tool protocol', async () => {
  const transport = new FakeTransport([{
    text: '```tool_call\n{"name":"lookup","arguments":{"key":"x"}}\n```',
    conversationId: 'conv-t', requestId: 'req-t', responseId: 'resp-t',
  }]);
  const provider = new WebAgentProvider(null, { transport });
  const events = [];
  const result = await provider.runTurn('web-agent', {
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

test('WebAgentPool exposes one virtual local credential account and session affinity', async () => {
  const settings = () => ({ sessionTtlMs: 60_000, maxSessions: 8 });
  const pool = new WebAgentPool({ settings, isConfigured: () => true });
  assert.equal(pool.requiresProfile, false);
  assert.equal(pool.available('gemini-neon').length, 1);
  const result = await pool.run({ owner: 'owner', sessionId: 's1', model: 'gemini-neon' }, async (accountId, context) => {
    assert.equal(accountId, 'web-agent');
    assert.equal(context.sessionId, 's1');
    return { content: 'ok', calls: [] };
  });
  assert.equal(result.accountId, 'web-agent');
  assert.equal(pool.listSessions().length, 1);
  assert.equal(pool.selectionHintFor('owner', 's1', 'gemini-neon'), 'web-agent');
  pool.close();
});
