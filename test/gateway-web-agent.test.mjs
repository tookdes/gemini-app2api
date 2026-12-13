import test from 'node:test';
import assert from 'node:assert/strict';
import { AccountProviderRouter, buildWebAgentExtensionHeader, decodeGraphQLStreamItems, detectWebAgentGraphqlSignature, detectWebAgentLocale, GraphQLArrayStreamParser, extractWebAgentSnapshot, isAcceptableResolvedMode, summarizeWebAgentItems, webAgentErrorCode, webAgentSummaryFailureCode, WebAgentProvider } from '../src/gateway/web-agent-provider.mjs';
import { WebAgentCredentialManager, WebCookieJar, isGoogleCredentialHost } from '../src/gateway/web-agent-auth.mjs';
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
      authuser: '0',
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

test('Web Agent Temporary Chat sets extension header field 8 to 1', () => {
  const raw = Buffer.from(buildWebAgentExtensionHeader({ temporaryChat: true }), 'base64');
  let offset = 0;
  let temporary = null;
  const readVarint = () => {
    let value = 0;
    let shift = 0;
    while (offset < raw.length) {
      const byte = raw[offset++];
      value |= (byte & 0x7f) << shift;
      if (!(byte & 0x80)) return value;
      shift += 7;
    }
    throw new Error('truncated varint');
  };
  while (offset < raw.length) {
    const tag = readVarint();
    const field = tag >>> 3;
    const wire = tag & 7;
    if (wire === 0) {
      const value = readVarint();
      if (field === 8) temporary = value;
      continue;
    }
    if (wire === 2) {
      const size = readVarint();
      offset += size;
      continue;
    }
    throw new Error('unexpected wire type ' + wire);
  }
  assert.equal(temporary, 1);
});

test('Web Agent accepts usable text even when GraphQL includes non-fatal errors', () => {
  assert.equal(webAgentSummaryFailureCode({
    phase: 'COMPLETED',
    text: 'OK',
    errors: [{ code: 'NON_FATAL', message: 'background task warning' }],
  }), null);
  assert.equal(webAgentSummaryFailureCode({
    phase: 'FAILED',
    text: 'usable fenced tool call',
    errors: [{ code: 'PARTIAL_FAILURE' }],
  }), null);
  assert.equal(webAgentSummaryFailureCode({
    phase: 'FAILED',
    text: '',
    errors: [{ code: 'REAL_FAILURE' }],
  }), 'NATIVE_TURN_FAILED');
  assert.equal(webAgentSummaryFailureCode({
    phase: 'RUNNING',
    text: '',
    errors: [],
  }), 'INCOMPLETE_NATIVE_RESPONSE');
});

test('flash-lite accepts Hydrogen fallback while Neon and Carbon remain strict', () => {
  assert.equal(isAcceptableResolvedMode(6, 6), true);
  assert.equal(isAcceptableResolvedMode(6, 1), true);
  assert.equal(isAcceptableResolvedMode(3, 3), true);
  assert.equal(isAcceptableResolvedMode(8, 8), true);
  assert.equal(isAcceptableResolvedMode(3, 1), false);
  assert.equal(isAcceptableResolvedMode(8, 1), false);
  assert.equal(isAcceptableResolvedMode(3, 6), false);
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

test('Web Agent bootstrap discovers current GraphQL signature and account locale like agx', () => {
  const signature = '2//AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
  const html = `<html lang="ja"><script>window.WIZ_global_data={"TuX5cc":"zh-CN"};</script><script>{"graphqlSubscriptionChatTransportSubscription":"${signature}"}</script></html>`;
  assert.equal(detectWebAgentGraphqlSignature(html), signature);
  assert.equal(detectWebAgentLocale(html, { TuX5cc: 'zh-CN' }), 'zh-CN');
  assert.equal(detectWebAgentLocale('<html lang="ja-JP">', {}), 'ja-JP');
  assert.equal(detectWebAgentLocale('<html lang="../../bad">', {}), 'en-US');
});

test('Web Agent error code extraction mirrors agx BardErrorInfo fallbacks', () => {
  assert.equal(webAgentErrorCode({ code: 1061 }), '1061');
  assert.equal(webAgentErrorCode({ details: [{ metadata: { bard_error_code: 1037 } }] }), '1037');
  assert.equal(webAgentErrorCode({ extensions: { status: { details: [{ metadata: { bard_error_code: 16 } }] } } }), '16');
  assert.equal(webAgentErrorCode({ extensions: { status: { code: 'UNAUTHENTICATED' } } }), 'UNAUTHENTICATED');
});

test('Web Agent parser mirrors agx response-shape fallbacks', () => {
  const item = {
    errors: ['top warning'],
    error: 'top error',
    data: {
      generate: {
        phase: 'COMPLETED',
        error: 'generate warning',
        conversation: { id: 'conv-fallback' },
        requestId: 'req-fallback',
        turn: {
          responseId: 'resp-turn',
          response: {
            responseId: 'resp-response',
            resolvedModeCategory: 'MODE_CATEGORY_FAST',
            modelAttributionName: '4 Hydrogen',
            modelResponses: [{
              responseId: 'resp-model',
              textResponse: { unexpected: 'object without text' },
            }],
            selectedParsedResponse: {
              constrainedChildren: [
                { displayText: 'AST ' },
                { text: { displayText: 'fallback' } },
              ],
            },
          },
        },
      },
    },
  };
  const snap = extractWebAgentSnapshot(item);
  assert.equal(snap.phase, 'COMPLETED');
  assert.equal(snap.conversationId, 'conv-fallback');
  assert.equal(snap.requestId, 'req-fallback');
  assert.equal(snap.responseId, 'resp-response');
  assert.equal(snap.resolvedModeCategory, 'MODE_CATEGORY_FAST');
  assert.equal(snap.modelAttributionName, '4 Hydrogen');
  assert.equal(snap.text, 'AST \nfallback');
  assert.deepEqual(snap.errors.map((error) => error.message), ['top warning', 'top error', 'generate warning']);
  assert.equal(typeof snap.text, 'string');
});

test('Web Agent parser accepts object streams and does not require one complete JSON array', () => {
  const raw = `)]}'\n{"data":{"generate":{"phase":"RUNNING"}}}\n{"data":{"generate":{"phase":"COMPLETED","turn":{"response":{"modelResponses":[{"markdownResponse":"done"}]}}}}}`;
  const items = decodeGraphQLStreamItems(raw);
  assert.equal(items.length, 2);
  const summary = summarizeWebAgentItems(items);
  assert.equal(summary.phase, 'COMPLETED');
  assert.equal(summary.text, 'done');
});

test('Web Agent summary keeps longer progressive text but accepts a shorter terminal revision', () => {
  const make = (phase, text) => ({ data: { generate: { phase, turn: { response: { modelResponses: [{ markdownResponse: text }] } } } } });
  assert.equal(summarizeWebAgentItems([
    make('RUNNING', 'long progressive draft'),
    make('RUNNING', 'short'),
  ]).text, 'long progressive draft');
  assert.equal(summarizeWebAgentItems([
    make('RUNNING', 'long progressive draft'),
    make('COMPLETED', 'final'),
  ]).text, 'final');
});

test('WebAgentProvider continues by strict history prefix without a client session header', async () => {
  const transport = new FakeTransport([
    { text: 'pong', conversationId: 'conv-prefix', requestId: 'req-1', responseId: 'resp-1' },
    { text: 'second', conversationId: 'conv-prefix', requestId: 'req-2', responseId: 'resp-2' },
  ]);
  const provider = new WebAgentProvider(fakeAccounts(), { transport });
  const context = { owner: 'owner-without-session', preNormalized: false };
  const first = await provider.runTurn('acc-a', base([{ role: 'user', content: 'ping' }]), () => {}, context);
  assert.equal(first.continued, false);
  assert.deepEqual(transport.seen[0].identifiers, {});

  const second = await provider.runTurn('acc-a', base([
    { role: 'user', content: 'ping' },
    { role: 'assistant', content: 'pong' },
    { role: 'user', content: 'again' },
  ]), () => {}, context);
  assert.equal(second.continued, true);
  assert.deepEqual(transport.seen[1].identifiers, {
    conversationId: 'conv-prefix',
    parentRequestId: 'req-1',
    parentResponseId: 'resp-1',
  });
  assert.match(transport.seen[1].prompt, /\[User\]\nagain/);
  assert.doesNotMatch(transport.seen[1].prompt, /\[User\]\nping/);
});

test('WebAgentProvider strict-prefix continuation carries caller tool results without replaying full tool history', async () => {
  const transport = new FakeTransport([
    {
      text: '```tool_call\n{"name":"lookup","arguments":{"key":"x"}}\n```',
      conversationId: 'conv-tool', requestId: 'req-tool-1', responseId: 'resp-tool-1',
    },
    { text: 'done', conversationId: 'conv-tool', requestId: 'req-tool-2', responseId: 'resp-tool-2' },
  ]);
  const provider = new WebAgentProvider(fakeAccounts(), { transport });
  const tools = [{ type: 'function', function: { name: 'lookup', description: 'test', parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false } } }];
  const context = { owner: 'owner-tool-prefix' };
  const first = await provider.runTurn('acc-a', {
    model: 'gemini-neon', messages: [{ role: 'user', content: 'look it up' }], tools, tool_choice: 'auto', stream: false,
  }, () => {}, context);
  assert.equal(first.calls.length, 1);
  const call = first.calls[0];

  const second = await provider.runTurn('acc-a', {
    model: 'gemini-neon',
    messages: [
      { role: 'user', content: 'look it up' },
      { role: 'assistant', content: null, tool_calls: [call] },
      { role: 'tool', tool_call_id: call.id, content: '{"value":"result"}' },
    ],
    tools, tool_choice: 'auto', stream: false,
  }, () => {}, context);
  assert.equal(second.continued, true);
  assert.deepEqual(transport.seen[1].identifiers, {
    conversationId: 'conv-tool',
    parentRequestId: 'req-tool-1',
    parentResponseId: 'resp-tool-1',
  });
  assert.match(transport.seen[1].prompt, /Caller tool result/);
  assert.doesNotMatch(transport.seen[1].prompt, /look it up/);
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

test('AccountProviderRouter defaults existing accounts to Web Agent text and keeps unsupported paths on Robin', async () => {
  const accounts = new FakeAccounts([
    { id: 'acc-auto', refreshToken: 'rt-auto' },
    { id: 'acc-r', providerMode: 'robin', refreshToken: 'rt-r' },
    { id: 'acc-w', providerMode: 'web-agent', refreshToken: 'rt-w' },
  ]);
  const seen = [];
  const robinProvider = { sessions: new Map(), async runTurn(id) { seen.push(['robin', id]); return { content: 'r', calls: [] }; } };
  const webAgentProvider = { sessions: new Map(), async runTurn(id) { seen.push(['web-agent', id]); return { providerMode: 'web-agent', content: 'w', calls: [] }; }, close() {}, invalidateAccount() {} };
  const router = new AccountProviderRouter(accounts, { robinProvider, webAgentProvider });
  await router.runTurn('acc-auto', {}, () => {}, {});
  await router.runTurn('acc-auto', { native_search: true }, () => {}, {});
  await router.runTurn('acc-r', {}, () => {}, {});
  await router.runTurn('acc-w', {}, () => {}, {});
  assert.deepEqual(seen, [
    ['web-agent', 'acc-auto'],
    ['robin', 'acc-auto'],
    ['robin', 'acc-r'],
    ['web-agent', 'acc-w'],
  ]);
});


test('existing accounts default to auto and can be overridden without creating another account', async () => {
  const f = await fixture({ accountCount: 1, accountProviderMode: null });
  try {
    const id = f.store.data.accounts[0].id;
    let listed = await f.admin('accounts');
    let body = await listed.json();
    assert.equal(body.accounts.length, 1);
    assert.equal(body.accounts[0].providerMode, 'auto');

    const changed = await f.admin(`accounts/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: { providerMode: 'web-agent' },
    });
    assert.equal(changed.status, 200);
    listed = await f.admin('accounts');
    body = await listed.json();
    assert.equal(body.accounts.length, 1);
    assert.equal(body.accounts[0].id, id);
    assert.equal(body.accounts[0].providerMode, 'web-agent');

    const reset = await f.admin(`accounts/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: { providerMode: 'auto' },
    });
    assert.equal(reset.status, 200);
    listed = await f.admin('accounts');
    body = await listed.json();
    assert.equal(body.accounts[0].providerMode, 'auto');
  } finally {
    await f.close();
  }
});




test('Web Agent credential redirect allowlist accepts Google regional domains but rejects lookalikes', () => {
  for (const host of [
    'accounts.google.com',
    'www.google.com',
    'accounts.google.com.au',
    'accounts.google.com.hk',
    'accounts.google.co.jp',
    'www.google.co.uk',
    'google.de',
    'www.google.cat',
  ]) assert.equal(isGoogleCredentialHost(host), true, host);

  for (const host of [
    'google.com.evil.example',
    'accounts.google.example.com',
    'accounts.google.com.evil',
    'googleusercontent.com',
    'evilgoogle.com.au',
  ]) assert.equal(isGoogleCredentialHost(host), false, host);
});

test('WebAgentCredentialManager follows MergeSession across Google regional domains', async () => {
  const seen = [];
  const fakeFetch = async (url, init = {}) => {
    const href = String(url);
    seen.push(href);
    if (href === 'https://accounts.google.com/webcredential/scopedCredentialExchange') {
      return new Response(`)]}'\n{"cookie_url":"https://accounts.google.com/MergeSession","expires_in":3600}`, { status: 200 });
    }
    if (href === 'https://accounts.google.com/MergeSession') {
      const headers = new Headers({ Location: 'https://accounts.google.com/CheckCookie' });
      headers.append('Set-Cookie', '__Secure-1PSID=web-session; Domain=.google.com; Path=/; Secure; HttpOnly; Max-Age=3600');
      return new Response(null, { status: 302, headers });
    }
    if (href === 'https://accounts.google.com/CheckCookie') {
      const headers = new Headers({ Location: 'https://accounts.google.com.au/accounts/SetSID' });
      headers.append('Set-Cookie', 'SAPISID=sapi-session; Domain=.google.com; Path=/; Secure; Max-Age=3600');
      return new Response(null, { status: 302, headers });
    }
    if (href === 'https://accounts.google.com.au/accounts/SetSID') {
      return new Response(null, {
        status: 302,
        headers: { Location: 'https://accounts.google.com.hk/accounts/SetSID' },
      });
    }
    if (href === 'https://accounts.google.com.hk/accounts/SetSID') {
      return new Response(null, {
        status: 302,
        headers: { Location: 'https://www.google.com/' },
      });
    }
    if (href === 'https://www.google.com/') {
      assert.match(new Headers(init.headers || {}).get('cookie') || '', /__Secure-1PSID=web-session/);
      assert.match(new Headers(init.headers || {}).get('cookie') || '', /SAPISID=sapi-session/);
      return new Response('<html>ok</html>', { status: 200 });
    }
    throw new Error('unexpected URL ' + href);
  };

  const manager = new WebAgentCredentialManager({ fetchImpl: fakeFetch });
  const credential = await manager.get({ id: 'regional-account', refreshToken: 'existing-refresh-token' });
  assert.match(credential.jar.header('https://gemini.google.com/agent'), /__Secure-1PSID=web-session/);
  assert.deepEqual(seen, [
    'https://accounts.google.com/webcredential/scopedCredentialExchange',
    'https://accounts.google.com/MergeSession',
    'https://accounts.google.com/CheckCookie',
    'https://accounts.google.com.au/accounts/SetSID',
    'https://accounts.google.com.hk/accounts/SetSID',
    'https://www.google.com/',
  ]);
});



test('WebAgentCredentialManager maps proxy/fetch failures after login to transient native connection errors', async () => {
  const manager = new WebAgentCredentialManager({
    fetchImpl: async () => { throw new Error('PROXY_CONNECT_TIMEOUT'); },
  });
  const credential = {
    jar: new WebCookieJar(),
    webUserAgent: 'test-agent',
  };
  await assert.rejects(
    manager.fetchWithCredential(credential, 'https://gemini.google.com/agent'),
    (error) => {
      assert.equal(error.code, 'NATIVE_CONNECTION_FAILED');
      assert.equal(error.status, 503);
      assert.equal(error.providerMode, 'web-agent');
      assert.equal(error.nativeEvidence?.phase, 'open');
      assert.match(error.nativeEvidence?.upstreamMessage || '', /PROXY_CONNECT_TIMEOUT/);
      return true;
    },
  );
});

test('WebAgentCredentialManager completes Gemini ServiceLogin -> SetOSID bootstrap redirects', async () => {
  const seen = [];
  const fakeFetch = async (url, init = {}) => {
    const href = String(url);
    const headers = new Headers(init.headers || {});
    seen.push({ href, cookie: headers.get('cookie') || '' });

    if (href === 'https://gemini.google.com/agent') {
      if ((headers.get('cookie') || '').includes('__Secure-OSID=gemini-osid')) {
        return new Response('<html>agent</html>', { status: 200 });
      }
      return new Response(null, {
        status: 302,
        headers: { Location: 'https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fgemini.google.com%2Fagent' },
      });
    }
    if (href.startsWith('https://accounts.google.com/ServiceLogin')) {
      assert.match(headers.get('cookie') || '', /__Secure-1PSID=web-session/);
      return new Response(null, {
        status: 302,
        headers: { Location: 'https://accounts.google.com/SetOSID?continue=https%3A%2F%2Fgemini.google.com%2Fagent' },
      });
    }
    if (href.startsWith('https://accounts.google.com/SetOSID')) {
      const responseHeaders = new Headers({ Location: 'https://gemini.google.com/agent' });
      responseHeaders.append('Set-Cookie', '__Secure-OSID=gemini-osid; Domain=.google.com; Path=/; Secure; HttpOnly; Max-Age=3600');
      responseHeaders.append('Set-Cookie', 'OSID=gemini-osid-plain; Domain=.google.com; Path=/; Secure; HttpOnly; Max-Age=3600');
      return new Response(null, { status: 302, headers: responseHeaders });
    }
    throw new Error('unexpected URL ' + href);
  };

  const manager = new WebAgentCredentialManager({ fetchImpl: fakeFetch });
  const credential = {
    jar: new WebCookieJar(),
    webUserAgent: 'test-agent',
  };
  credential.jar.set('https://accounts.google.com/', '__Secure-1PSID=web-session; Domain=.google.com; Path=/; Secure; Max-Age=3600');

  const { response, url } = await manager.navigateWithCredential(credential, 'https://gemini.google.com/agent', {
    headers: { Accept: 'text/html' },
  });
  assert.equal(response.status, 200);
  assert.equal(url.href, 'https://gemini.google.com/agent');
  assert.match(credential.jar.header('https://gemini.google.com/agent'), /__Secure-OSID=gemini-osid/);
  assert.deepEqual(seen.map((entry) => entry.href), [
    'https://gemini.google.com/agent',
    'https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fgemini.google.com%2Fagent',
    'https://accounts.google.com/SetOSID?continue=https%3A%2F%2Fgemini.google.com%2Fagent',
    'https://gemini.google.com/agent',
  ]);
});

test('WebAgentCredentialManager stops when ServiceLogin becomes an interactive terminal page', async () => {
  const fakeFetch = async (url) => {
    const href = String(url);
    if (href === 'https://gemini.google.com/agent') {
      return new Response(null, { status: 302, headers: { Location: 'https://accounts.google.com/ServiceLogin' } });
    }
    if (href === 'https://accounts.google.com/ServiceLogin') {
      return new Response('<html>sign in</html>', { status: 200 });
    }
    throw new Error('unexpected URL ' + href);
  };
  const manager = new WebAgentCredentialManager({ fetchImpl: fakeFetch });
  const credential = {
    jar: new WebCookieJar(),
    webUserAgent: 'test-agent',
  };
  const { response, url } = await manager.navigateWithCredential(credential, 'https://gemini.google.com/agent');
  assert.equal(response.status, 200);
  assert.equal(url.hostname, 'accounts.google.com');
});

test('WebAgentCredentialManager derives a Gemini Web cookie jar from the existing refresh token and caches it per account', async () => {
  const calls = [];
  const fakeFetch = async (url, init = {}) => {
    const href = String(url);
    calls.push({ href, method: init.method || 'GET', body: init.body || '', cookie: new Headers(init.headers || {}).get('cookie') || '' });
    if (href === 'https://accounts.google.com/webcredential/scopedCredentialExchange') {
      assert.equal(init.method, 'POST');
      assert.match(String(init.body), /refresh_token=existing-refresh-token/);
      return new Response(`)]}'\n{"cookie_url":"https://accounts.google.com/cookie/redeem","expires_in":3600}`, { status: 200 });
    }
    if (href === 'https://accounts.google.com/cookie/redeem') {
      const headers = new Headers({ Location: 'https://gemini.google.com/' });
      headers.append('Set-Cookie', '__Secure-1PSID=web-session; Domain=.google.com; Path=/; Secure; HttpOnly; Max-Age=3600');
      return new Response(null, { status: 302, headers });
    }
    if (href === 'https://gemini.google.com/') {
      assert.match(new Headers(init.headers || {}).get('cookie') || '', /__Secure-1PSID=web-session/);
      return new Response('<html>ok</html>', { status: 200 });
    }
    throw new Error('unexpected URL ' + href);
  };

  const manager = new WebAgentCredentialManager({ fetchImpl: fakeFetch });
  const account = { id: 'acc-existing', refreshToken: 'existing-refresh-token' };
  const first = await manager.get(account);
  assert.match(first.jar.header('https://gemini.google.com/agent'), /__Secure-1PSID=web-session/);
  const second = await manager.get(account);
  assert.equal(second, first);
  assert.equal(calls.filter((call) => call.href.includes('scopedCredentialExchange')).length, 1);
});

test('WebAgentCredentialManager re-exchanges when the saved refresh token changes', async () => {
  let exchanges = 0;
  const fakeFetch = async (url, init = {}) => {
    const href = String(url);
    if (href.includes('scopedCredentialExchange')) {
      exchanges++;
      return new Response(`)]}'\n{"cookie_url":"https://accounts.google.com/cookie/redeem","expires_in":3600}`, { status: 200 });
    }
    if (href === 'https://accounts.google.com/cookie/redeem') {
      const headers = new Headers({ Location: 'https://gemini.google.com/' });
      headers.append('Set-Cookie', '__Secure-1PSID=session-' + exchanges + '; Domain=.google.com; Path=/; Secure; Max-Age=3600');
      return new Response(null, { status: 302, headers });
    }
    if (href === 'https://gemini.google.com/') return new Response('ok', { status: 200 });
    throw new Error('unexpected URL ' + href);
  };
  const manager = new WebAgentCredentialManager({ fetchImpl: fakeFetch });
  const account = { id: 'acc-existing', refreshToken: 'first-token' };
  const first = await manager.get(account);
  account.refreshToken = 'second-token';
  const second = await manager.get(account);
  assert.equal(exchanges, 2);
  assert.notEqual(second.tokenKey, first.tokenKey);
});
