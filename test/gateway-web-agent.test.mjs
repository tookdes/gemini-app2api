import test from 'node:test';
import assert from 'node:assert/strict';
import { AccountProviderRouter, buildWebAgentExtensionHeader, decodeGraphQLStreamItems, detectWebAgentGraphqlSignature, detectWebAgentLocale, GraphQLArrayStreamParser, extractWebAgentSnapshot, isAcceptableResolvedMode, summarizeWebAgentItems, webAgentErrorCode, webAgentSummaryFailureCode, WebAgentProvider, WebAgentTransport } from '../src/gateway/web-agent-provider.mjs';
import { WebAgentCredentialManager, WebCookieJar, isGoogleCredentialHost } from '../src/gateway/web-agent-auth.mjs';
import { parse } from '../native-wire/protobuf.mjs';
import { temporaryChatForAccountModel } from '../src/openai-contract.mjs';
import { fixture } from './gateway-fixture.mjs';
import { EventEmitter } from 'node:events';
import { createResponseDelivery } from '../src/gateway/response-delivery.mjs';
import { AccountPool } from '../src/gateway/pool.mjs';
import { normalizeChatRequest } from '../src/openai-contract.mjs';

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
      observedMode: input.model === 'gemini-carbon' ? 8 : ['gemini-hydrogen', 'gemini-helium', 'gemini-helium-low'].includes(input.model) ? 1 : 3,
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
  }), 'NATIVE_TURN_FAILED');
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
  assert.equal(isAcceptableResolvedMode(3, null), false);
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

// Exercise the real transport and parser with synthetic responses, never live Google.
const progress = (phase, markdownResponse, extra = {}) => ({
  data: { generate: { phase, turn: {
    currentTurnIdentifiers: { conversationId:'cid', requestId:'rid', responseId:'pid' },
    response: { modelResponses: [{ resolvedModeCategory:'MODE_CATEGORY_PRO', modelAttributionName:'4 Neon', markdownResponse, ...extra }] },
  } } },
});
function simulatedWeb(...replies) {
  const posts = [], headers = [], credential = {};
  const transport = new WebAgentTransport({ credentialManager: {
    get: async () => credential,
    invalidate() {},
    navigateWithCredential: async () => ({
      url: new URL('https://gemini.google.com/agent'),
      response: new Response('window.WIZ_global_data = {};'),
    }),
    async fetchWithCredential(_, url, options) {
      if (options.method !== 'POST') return new Response('mock-xsrf');
      posts.push(JSON.parse(options.body).variables.input.request);
      headers.push(options.headers);
      const reply = replies.shift();
      assert.notEqual(reply, undefined, 'unexpected retry');
      return reply instanceof Response ? reply : new Response(typeof reply === 'string' ? reply : JSON.stringify(reply));
    },
  } });
  const provider = new WebAgentProvider(fakeAccounts(), { transport });
  const run = (extra = {}, onDelta = () => {}) => provider.runTurn(webAccount.id,
    base([{ role: 'user', content: 'ping' }], extra), onDelta, { owner: 'worker' });
  return { run, posts, headers, provider };
}

test('incomplete Web streams cannot publish progress text, release calls, or seed the cursor', async () => {
  const draft = progress('RUNNING', '```tool_call\n{"name":"lookup","arguments":{}}\n```');
  for (const [raw,code] of [
    [[draft], 'INCOMPLETE_NATIVE_RESPONSE'],
    ['[' + JSON.stringify(draft) + ',{"data":', 'INCOMPLETE_NATIVE_RESPONSE'],
    ['[' + JSON.stringify(progress('COMPLETED','text')), 'INCOMPLETE_NATIVE_RESPONSE'],
    [[draft,{data:{generate:{phase:'FAILED',error:{code:'PARTIAL_FAILURE'}}}}], 'NATIVE_TURN_FAILED'],
    [[draft,{data:{generate:{phase:'STOPPED'}}}], 'INCOMPLETE_NATIVE_RESPONSE'],
    [[draft,{data:{generate:{phase:'REQUIRES_CLIENT_ACTION'}}}], 'NATIVE_ASYNC_RESPONSE_UNSUPPORTED'],
  ]) {
    const { run,provider } = simulatedWeb(raw);
    const emitted = [];
    const tools = [{ type:'function', function:{ name:'lookup', parameters:{type:'object',properties:{}} } }];
    await assert.rejects(run({ tools }, e => emitted.push(e)), error =>
      error.code === code && error.nativeEvidence?.modelCompleted === false);
    assert.equal(provider.sessions.size,0);
    assert.deepEqual(emitted,[]);
  }
  const warning = { ...progress('COMPLETED','ok'), errors:[{code:'WARN'}] };
  assert.equal((await simulatedWeb([warning]).run()).content,'ok');
});

test('Web Agent validates resolved mode, distinguishes missing labels from conflicts, and retains the Flash Lite fallback', async () => {
  const turn = extra => simulatedWeb([progress('COMPLETED','ok',extra)]).run;
  assert.equal((await turn({})()).nativeEvidence.attributionVerified,true);
  assert.equal((await turn({ modelAttributionName:undefined })()).nativeEvidence.attributionVerified,false);
  for (const extra of [
    { modelAttributionName:'4 Hydrogen' },
    { resolvedModeCategory:'MODE_CATEGORY_ULTRA' },
    { resolvedModeCategory:'MODE_CATEGORY_UNKNOWN' },
    { resolvedModeCategory:undefined, modelAttributionName:undefined },
  ]) await assert.rejects(turn(extra)(), {code:'MODEL_DOWNGRADE_REJECTED'});
  const fallback = await turn({resolvedModeCategory:'MODE_CATEGORY_FAST',modelAttributionName:'4 Hydrogen'})({model:'gemini-flash-lite'});
  assert.equal(fallback.resolvedModeCategory,1);
});

test('response ID conflicts do not seed a cursor; multiple unselected drafts are not guessed', async () => {
  const frame = progress('COMPLETED','answer',{responseId:'selected'});
  frame.data.generate.turn.response.selectedResponseId = 'selected';
  const {run,provider} = simulatedWeb([frame]);
  const result = await run();
  assert.equal(result.content,'answer');
  assert.equal(result.nativeEvidence.ambiguousResponseId,true);
  assert.equal(provider.sessions.size,0);
  delete frame.data.generate.turn.response.selectedResponseId;
  frame.data.generate.turn.response.modelResponses.push({responseId:'other',markdownResponse:'other answer'});
  await assert.rejects(simulatedWeb([frame]).run(), {code:'EMPTY_NATIVE_RESPONSE'});
});

test('validated JSON is identical in Chat and Responses SSE, including whitespace and sole markdown fences', async () => {
  const markedJson = JSON.stringify({ markdown: '[span_0](start_span)发布说明[span_0](end_span)' });
  const cases = [
    ['{"v":1}', '{"v":1}'],
    [' {"v":1}\n', '{"v":1}'],
    ['```json\n{"v":1}\n```', '{"v":1}'],
    [markedJson, markedJson],
    [` ${markedJson}\n`, markedJson],
    [`\`\`\`json\n${markedJson}\n\`\`\``, markedJson],
  ];
  for (const route of ['chat','responses']) for (const [text, expected] of cases) {
    const {run} = simulatedWeb([progress('COMPLETED',text)]);
    const wire = [];
    const res = Object.assign(new EventEmitter(), {
      setHeader(){}, writeHead(){}, getHeader(){}, removeHeader(){}, flushHeaders(){}, end(){},
      write(chunk){ wire.push(chunk); return true; },
    });
    const delivery = createResponseDelivery(res,{stream:true,route,model:'gemini-neon',deferEmptyStart:true,promptChars:4});
    try {
      const result = await run({stream:true,response_format:{type:'json_object'}}, event => delivery.accept(event));
      assert.equal(result.content, expected);
      await delivery.complete(result);
      const packets = wire.join('').split('\n').filter(x=>x.startsWith('data: {')).map(x=>JSON.parse(x.slice(6)));
      const actual = packets.map(x=>route==='chat' ? x.choices[0]?.delta.content :
        x.type==='response.output_text.delta' ? x.delta : '').join('');
      assert.equal(actual,result.content);
    } finally { delivery.close(); }
  }
});

test('Web Agent preserves literal markers in non-search prose, code, and caller tool arguments', async () => {
  const literal = '[span_1](start_span)';
  const text = [
    '[span_0](start_span)Checking sources[span_0](end_span)',
    `Keep \`${literal}\` as code.`,
    `    ${literal} as indented code.`,
    '```tool_call',
    JSON.stringify({ name: 'lookup', arguments: { q: literal } }),
    '```',
    '',
  ].join('\n');
  const tools = [{ type: 'function', function: { name: 'lookup', parameters: {
    type: 'object', properties: { q: { type: 'string' } }, required: ['q'], additionalProperties: false,
  } } }];
  const emitted = [];
  const result = await simulatedWeb([progress('COMPLETED', text)]).run({ tools }, event => emitted.push(event));
  assert.equal(result.content, text.slice(0, text.indexOf('```tool_call')) + '\n');
  assert.equal(emitted.map(event => event.content ?? '').join(''), result.content);
  assert.equal(result.calls.length, 1);
  assert.equal(result.calls[0].function.name, 'lookup');
  assert.deepEqual(JSON.parse(result.calls[0].function.arguments), { q: literal });
  assert.deepEqual(emitted.filter(event => event.call).map(event => event.call), result.calls);
});

test('Web retries share one turn ID, classify the next response afresh, and never follow redirects', async () => {
  const authError = [{errors:[{code:'UNAUTHENTICATED'}]}];
  for(const [responses,code] of [
    [[authError,authError],'NATIVE_PERMISSION_OR_AUTH'],
    [[new Response('XSRF token',{status:400}),new Response('XSRF token',{status:400})],'WEB_AGENT_XSRF_FAILED'],
    [[new Response('',{status:401}),new Response('',{status:429})],'NATIVE_QUOTA_EXHAUSTED'],
    [[new Response('',{status:403}),new Response('bad request',{status:400})],'WEB_AGENT_REQUEST_REJECTED'],
    [[new Response('',{status:307})],'WEB_AGENT_UNEXPECTED_REDIRECT'],
    [[new Response('',{status:503})],'NATIVE_UPSTREAM_UNAVAILABLE'],
  ]){
    const {run,posts} = simulatedWeb(...responses);
    await assert.rejects(run(),{code});
    assert.equal(posts.length,responses.length);
    assert.equal(new Set(posts.map(v=>v.clientTurnId)).size,1);
  }
});

test('Auto routes apply verified Robin plan eligibility at admission, reservation and failover', async () => {
  const accounts = new FakeAccounts([
    {id:'free',providerMode:'auto',enabled:true,status:'ready',subscription:{
      source:'official',provider:'google-robin',rpc:'GetUserStatus',status:'ok',nativeTier:1,updatedAt:'2026-11-20T12:00:00.000Z'}},
    {id:'pro',providerMode:'robin',enabled:true,status:'ready'},
    {id:'web',providerMode:'web-agent',enabled:true,status:'ready'},
  ]);
  accounts.list = () => [...accounts.records.values()];
  const pool = new AccountPool(accounts);
  const router = new AccountProviderRouter(accounts,{robinProvider:{},webAgentProvider:{}});
  const model = 'gemini-neon';
  const route = router.autoRouteFor({tools:[{type:'function'}]});
  assert.equal(route,'robin');
  const plain = pool.reserveSlot(model,{preferredAccountId:'free',autoRoute:router.autoRouteFor({})});
  assert.equal(plain.accountId,'free');
  const chosen = await pool.run({model,autoRoute:route,owner:'worker',reservation:plain},async id=>({id}));
  assert.equal(chosen.accountId,'pro');
  const media = router.autoRouteFor({native_search:true});
  assert.deepEqual(pool.available(model,media).map(a=>a.id),['pro']);
  const slot = pool.reserveSlot(model,{preferredAccountId:'free',autoRoute:media});
  assert.equal(slot.accountId,'pro');
  const attempts = [];
  await assert.rejects(pool.run({model,owner:'worker',reservation:slot,autoRoute:media},async id=>{
    attempts.push(id);throw Object.assign(new Error('offline'),{code:'NATIVE_CONNECTION_FAILED',status:503});
  }),{code:'NATIVE_CONNECTION_FAILED'});
  assert.deepEqual(attempts,['pro']);
  accounts.records.get('pro').enabled=false;
  assert.equal(pool.hasEligibleAccount(model,media),false);
  assert.equal(pool.reserveSlot(model,{autoRoute:media}),null);
  assert.equal(pool.hasEligibleAccount(model,route),true); // forced Web supports prompt tools
  pool.close();
});

test('Web prefix affinity survives a second pooled account without routing different owners or histories to the cursor', async () => {
  const accounts = new FakeAccounts(['a','b'].map(id=>({id,providerMode:'auto',enabled:true,status:'ready'})));
  accounts.list = () => [...accounts.records.values()];
  const pool = new AccountPool(accounts);
  const transport = new FakeTransport(['pong','next'].map(text=>({text,conversationId:'c',requestId:'r',responseId:'p'})));
  const web = new WebAgentProvider(accounts,{transport});
  const router = new AccountProviderRouter(accounts,{robinProvider:{},webAgentProvider:web});
  const ask = [{role:'user',content:'ping'}];
  const again = [...ask,{role:'assistant',content:'pong'},{role:'user',content:'next'}];
  for (const messages of [ask,again]) {
    const body = normalizeChatRequest(base(messages));
    assert.equal(router.selectionHintFor('other',body),null);
    const hint = router.selectionHintFor('worker',body);
    const reservation = pool.reserveSlot(body.model,hint);
    const result = await pool.run({owner:'worker',model:body.model,reservation},(id,ctx)=>
      router.runTurn(id,body,()=>{},{...ctx,preNormalized:true}));
    assert.equal(result.accountId,'a');
    assert.equal(result.result.continued,messages===again);
  }
  pool.close();
});

test('account invalidation cannot be undone by a late Web turn', async () => {
  const transport = new FakeTransport([{text:'pong',conversationId:'c',requestId:'r',responseId:'p'}]);
  const provider = new WebAgentProvider(fakeAccounts(),{transport});
  const old = provider.runTurn(webAccount.id,base([{role:'user',content:'ping'}]),()=>{},{owner:'worker',sessionId:'s'});
  provider.invalidateAccount(webAccount.id);
  await old;
  assert.equal(provider.sessions.size,0);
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

function deferredWebExchange() {
  const pending = [];
  const manager = new WebAgentCredentialManager({
    fetchImpl: async (url, init) => {
      if (init.method === 'POST') {
        assert.equal(init.redirect, 'error');
        const { promise, resolve, reject } = Promise.withResolvers();
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
        pending.push({
          signal: init.signal,
          finish: () => resolve(Response.json({ cookie_url: 'https://accounts.google.com/redeem' })),
        });
        return promise;
      }
      assert.equal(String(url), 'https://accounts.google.com/redeem');
      assert.equal(init.redirect, 'manual');
      return new Response(null, { headers: { 'Set-Cookie': 'SAPISID=mock; Path=/; Domain=.google.com; Secure' } });
    },
  });
  return { manager, pending, account: { id: 'test-account', refreshToken: 'synthetic' } };
}

test('Web Agent concurrent exchange: first and later callers can cancel independently', async () => {
  for (const cancelled of [0, 1]) {
    const { manager, account, pending } = deferredWebExchange();
    const controllers = [new AbortController(), new AbortController()];
    const requests = controllers.map(c => manager.get(account, c.signal));
    assert.equal(pending.length, 1);
    controllers[cancelled].abort(new Error('this request only'));
    await assert.rejects(requests[cancelled], /this request only/);
    assert.equal(pending[0].signal.aborted, false);
    pending[0].finish();
    const credential = await requests[1 - cancelled];
    assert.equal(await manager.get(account), credential);
    assert.equal(manager.pending.size, 0);
  }
});

test('Web Agent aborts the exchange only when the last waiter leaves', async () => {
  const { manager, account, pending } = deferredWebExchange();
  const a = new AbortController(), b = new AbortController();
  const first = manager.get(account, a.signal), second = manager.get(account, b.signal);
  a.abort();
  await assert.rejects(first, { name: 'AbortError' });
  assert.equal(pending[0].signal.aborted, false);
  b.abort();
  await assert.rejects(second, { name: 'AbortError' });
  assert.equal(pending[0].signal.aborted, true);
  assert.equal(manager.pending.size, 0);
  await assert.rejects(manager.get(account, a.signal), { name: 'AbortError' });
  assert.equal(pending.length, 1);
});

test('Web Agent invalidation and token rotation reject stale cache writes', async () => {
  const { manager, account, pending } = deferredWebExchange();
  const first = manager.get(account);
  manager.invalidate(account.id);
  pending[0].finish();
  await first;
  assert.equal(manager.cache.size, 0);
  const old = manager.get(account);
  const rotated = { ...account, refreshToken: 'new-mock-token' };
  const fresh = manager.get(rotated);
  pending[2].finish();
  const current = await fresh;
  pending[1].finish();
  await old;
  assert.equal(await manager.get(rotated), current);
  assert.equal(pending.length, 3);
});

test('Web Agent invalidation during XSRF fetch cannot recreate a slot; RPCs never auto-follow redirects', async () => {
  const { WebAgentTransport } = await import('../src/gateway/web-agent-provider.mjs');
  const { manager, account, pending } = deferredWebExchange();
  const xsrf = Promise.withResolvers(), waiting = Promise.withResolvers();
  const fetchExchange = manager.fetch;
  const redirects = [];
  manager.fetch = async (url, init) => {
    const path = new URL(url).pathname;
    if (path === '/agent') return new Response('window.WIZ_global_data={};');
    if (path.endsWith('/xsrfToken')) {
      redirects.push(init.redirect);
      waiting.resolve();
      return xsrf.promise;
    }
    if (path.endsWith('/executeSubscription')) {
      redirects.push(init.redirect);
      return new Response(null, { status: 429 });
    }
    return fetchExchange(url, init);
  };
  const transport = new WebAgentTransport({ credentialManager: manager });
  const turn = transport.runTurn({ account, model: 'gemini-neon', prompt: 'test' });
  pending[0].finish();
  await waiting.promise;
  transport.invalidateAccount(account.id);
  xsrf.resolve(new Response('mock-xsrf'));
  await assert.rejects(turn, { code: 'NATIVE_QUOTA_EXHAUSTED' });
  assert.deepEqual(redirects, ['manual', 'manual']);
  assert.equal(transport.slots.size, 0);
  assert.equal(manager.cache.size, 0);
});

test('Web Agent caps actual bytes as they arrive and decodes UTF-8 across chunks', async () => {
  const { readWebAgentText } = await import('../src/gateway/web-agent-auth.mjs');
  const bytes = Buffer.from('文');
  const split = new ReadableStream({ start(c) {
    c.enqueue(bytes.subarray(0, 1)); c.enqueue(bytes.subarray(1)); c.close();
  } });
  assert.equal(await readWebAgentText(new Response(split), 3), '文');
  let chunks = 0, cancelled = false;
  const oversized = new ReadableStream({
    pull(c) { if (++chunks > 10) c.close(); else c.enqueue(new Uint8Array(1024)); },
    cancel() { cancelled = true; },
  });
  await assert.rejects(readWebAgentText(new Response(oversized), 2048), { code: 'RESPONSE_TOO_LARGE' });
  assert.equal(cancelled, true);
  assert.ok(chunks < 10);
  const manager = new WebAgentCredentialManager({ fetchImpl: async () => new Response(new Uint8Array(1024 * 1024 + 1)) });
  await assert.rejects(manager.get({ id: 'test', refreshToken: 'mock' }), { code: 'RESPONSE_TOO_LARGE' });
});

test('Web Agent records a post-header transport failure without leaking raw error data', async () => {
  const { readWebAgentText } = await import('../src/gateway/web-agent-auth.mjs');
  let first = true;
  const stream = new ReadableStream({
    pull(c) {
      if (first) c.enqueue(Buffer.from('abc'));
      else c.error(new TypeError('sample-private-detail'));
      first = false;
    },
  });
  await assert.rejects(readWebAgentText(new Response(stream)), e => {
    assert.equal(e.code, 'NATIVE_CONNECTION_FAILED');
    assert.equal(e.status, 503);
    assert.equal(e.nativeEvidence.phase, 'read');
    assert.equal(e.nativeEvidence.upstreamHttpStatus, 200);
    assert.equal(e.nativeEvidence.receivedBytes, 3);
    assert.equal(e.nativeEvidence.wireEnded, false);
    assert.doesNotMatch(JSON.stringify(e.nativeEvidence), /sample-private-detail/);
    return true;
  });
});

test('Web Agent writes consistent account policy to payload and header; keeps the deployment default when unset', async () => {
  const {run,provider,posts,headers}=simulatedWeb(...Array.from({length:4},()=>[progress('COMPLETED','ok')]));
  const rec={...webAccount};
  provider.accounts.records.set(rec.id,rec);
  provider.t.temporaryChat=false; // a deployment with a non-default legacy Web setting
  for(const [override,expected] of [[undefined,false],[true,true],[false,false],[null,false]]) {
    rec.manualModelTemporaryChat=override;
    provider.clearSessions(rec.id); // mirrors the admin account action
    await run();
    const wire=parse(Buffer.from(headers.at(-1)['x-goog-ext-525001261-bin'],'base64'));
    assert.equal(wire.some(f=>f.number===8 && f.payload[0]===1),expected);
    assert.equal(posts.at(-1).isTemporaryChat===true,expected);
    assert.deepEqual(posts.at(-1).identifiers,{});
  }
  for(const model of ['gemini-auto','gemini-flash-lite']) {
    assert.equal(temporaryChatForAccountModel({manualModelTemporaryChat:false},model),true);
    assert.equal(temporaryChatForAccountModel({manualModelTemporaryChat:true},model,false),false);
  }
});
