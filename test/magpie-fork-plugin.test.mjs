import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { fixture } from './gateway-fixture.mjs';
import { createGatewayPlugin, GATEWAY_PROVIDER_ID, gatewayBase, quotaCard } from '../extensions/magpie/gateway.js';
import { buildMagpiePackage } from '../scripts/build-magpie-package.mjs';

const SYNTHETIC_KEY = 'gsk_' + 'x'.repeat(43);
const jsonResponse = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

test('distribution is a real OpenCode/Magpie package, not Pi; both provider hooks exist', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-package-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const outDir = path.join(dir, 'package');
  const built = buildMagpiePackage({ outDir });
  const m = JSON.parse(fs.readFileSync(path.join(outDir, 'package.json'), 'utf8'));
  assert.equal(m.name, 'magpie-gemini-app2api-tookdes');
  assert.equal(m.repository.url, 'git+https://github.com/tookdes/gemini-app2api.git');
  assert.ok(!m.pi && !m.keywords.includes('pi-package') && !m.peerDependencies);
  assert.deepEqual(m.dependencies, {});
  assert.equal(built.files, m.files.length + 1);
  assert.equal(fs.existsSync(path.join(outDir, 'extensions/cli/readonly-tools.js')), false);
  assert.equal(fs.existsSync(path.join(outDir, 'extensions/pi/index.js')), false);
  assert.equal(fs.existsSync(path.join(outDir, '.opencode-package-build-marker')), false);
  const mod = await import(pathToFileURL(path.join(outDir, m.exports['./server'])));
  // Exactly how Magpie detects named provider factories.
  assert.deepEqual(Object.keys(mod).sort(), ['ForkDirect', 'ForkGateway']);
  const hooks = await Promise.all(Object.values(mod).map(fn => fn({})));
  const cfg = {};
  for (const h of hooks) { assert.equal(typeof h.auth.usage, 'function'); await h.config(cfg); }
  assert.equal(hooks[0].auth.provider, 'gemini-app');
  assert.equal(hooks[1].auth.provider, GATEWAY_PROVIDER_ID);
  assert.deepEqual(Object.keys(cfg.provider[GATEWAY_PROVIDER_ID].models['gemini-auto'].also).length, 3);
  assert.equal(typeof hooks[1].auth.methods[0].authorize, 'function');
});

test('gateway base validation, origin pinning, redirects disabled and no unrelated credential forwarding', async () => {
  assert.equal(gatewayBase('https://example.test/gemini/v1/'), 'https://example.test/gemini');
  assert.equal(gatewayBase('http://127.0.0.1:12345/v1beta'), 'http://127.0.0.1:12345');
  for (const url of ['http://example.test', 'https://user:pass@example.test', 'https://example.test?a=key', 'https://example.test/#secret', 'https://example.test/a/../b', 'https://example.test/%2e%2e', 'file:///tmp', 'https://example.test\\evil']) assert.throws(() => gatewayBase(url));
  const calls = [];
  const plugin = await createGatewayPlugin({ fetchImpl: async (url, init) => { calls.push({ url, init }); return jsonResponse({ data: [{ id: 'gemini-auto' }] }); } })();
  const account = { type: 'api', key: SYNTHETIC_KEY, metadata: { baseURL: 'https://example.test/gemini/v1' } };
  const loader = await plugin.auth.loader(async () => account);
  const post = { method: 'POST', body: '{"model":"gemini-auto"}', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer unrelated', Cookie: 'private', 'x-api-key': 'private', 'x-goog-api-key': 'private', 'x-session-id': 'thread-1', 'x-private': 'secret' } };
  await loader.fetch(`${loader.baseURL}/chat/completions`, post);
  assert.equal(calls[0].url, 'https://example.test/gemini/v1/chat/completions');
  assert.equal(calls[0].init.redirect, 'error');
  assert.equal(calls[0].init.headers.get('authorization'), `Bearer ${SYNTHETIC_KEY}`);
  assert.equal(calls[0].init.headers.get('cookie'), null);
  assert.equal(calls[0].init.headers.get('x-api-key'), null);
  assert.equal(calls[0].init.headers.get('x-goog-api-key'), null);
  assert.equal(calls[0].init.headers.get('x-private'), null);
  assert.equal(calls[0].init.headers.get('x-session-id'), 'thread-1');
  await loader.fetch(`${loader.baseURL}/models/gemini-auto:streamGenerateContent?alt=sse&key=not-saved`, post);
  assert.equal(calls[1].url, 'https://example.test/gemini/v1beta/models/gemini-auto:streamGenerateContent?alt=sse');
  const before = calls.length;
  for (const url of ['https://evil.test/gemini/v1/chat/completions', 'https://example.test/gemini/v1/../admin/api/accounts', 'https://example.test/gemini/v1/mcp', 'https://example.test/gemini/v1/chat/completions?key=secret']) await assert.rejects(loader.fetch(url, post));
  assert.equal(calls.length, before);
  account.key = 'gsk_' + 'y'.repeat(43);
  await assert.rejects(loader.fetch(`${loader.baseURL}/chat/completions`, post), /GATEWAY_ACCOUNT_CHANGED/);
  assert.equal(calls.length, before);
});

test('full gateway connector retains real strict order and key scope through all four protocols, quota and revocation', async t => {
  const f = await fixture({ accountCount: 3, accountOrder: ['acc-2','acc-1','acc-0'], turns: ['one','two','three','four'] });
  t.after(f.close);
  for (const i of [0,1,2]) {
    f.store.data.accounts[i].subscription = { source: 'official', provider: 'google-robin', rpc: 'GetUserStatus', status: 'ok', nativeTier: 2, updatedAt: new Date().toISOString() };
    f.store.data.accounts[i].quota = { source: 'official', provider: 'google-robin', status: 'ok', remainingPercent: null, usageRows: [{ label: 'Weekly limit', providerPercent: 10 * (i+1), percentMeaning: 'used', sourcePath: 'getUsageInfo.3[0].2[0]' }], updatedAt: new Date().toISOString() };
  }
  f.store.save();
  const scoped = f.store.createKey('Scoped synthetic', { allowedAccountIds: ['acc-0','acc-1'] });
  const plugin = await createGatewayPlugin()();
  const authorize = plugin.auth.methods[0].authorize;
  const login = await authorize({ baseURL: `${f.base}/v1`, key: scoped.key });
  assert.equal(login.type, 'success');
  assert.equal(login.metadata.baseURL, `${f.base}/v1`);
  assert.deepEqual(Object.keys(login.metadata), ['baseURL']);
  const auth = { type: 'api', key: login.key, metadata: login.metadata };
  const quota = await plugin.auth.usage(async () => auth);
  assert.equal(quota.plan, 'Gateway · 2 accounts');
  assert.deepEqual(quota.windows, [{ name: 'AI Pro · Weekly limit (2/2)', used: 15, aside: true, display: 'Average 85% remaining · 2/2 accounts' }]);
  assert.equal(f.seen.length, 0, 'quota retrieval must not generate a chat');
  const models = await plugin.provider.models({}, { auth });
  assert.ok(models['gemini-auto']);
  const loader = await plugin.auth.loader(async () => auth);
  for (const [p, body] of [
    ['/chat/completions', { model:'gemini-auto', messages:[{ role:'user',content:'hi' }] }],
    ['/responses', { model:'gemini-auto', input:'hi' }],
    ['/messages?beta=true', { model:'gemini-auto',max_tokens:64,messages:[{role:'user',content:'hi'}] }],
    ['/models/gemini-auto:generateContent', {contents:[{role:'user',parts:[{text:'hi'}]}]}],
  ]) {
    const res = await loader.fetch(loader.baseURL+p, { method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(body) });
    assert.equal(res.status,200, await res.clone().text());
    await res.text();
  }
  assert.deepEqual(f.app.overview().requests.slice(0,4).map(r=>r.accountId), Array(4).fill('acc-1'));
  // Key loses its scope when revoked, even a retained loader cannot generate.
  const del = await f.admin(`keys/${scoped.id}`, { method:'DELETE' });
  assert.equal(del.status,200);
  const res = await loader.fetch(loader.baseURL+'/chat/completions', {method:'POST',headers:{'content-type':'application/json'},body:'{"model":"gemini-auto","messages":[{"role":"user","content":"hi"}]}'});
  assert.equal(res.status,401); assert.equal(res.headers.get('x-magpie-sign-in'),'expired'); await res.text();
  assert.equal((await plugin.auth.usage(async()=>auth)).signIn,'expired');
});

test('gateway quota card never invents usage/reset or constrains whole pool', async () => {
  assert.equal(quotaCard({totalAccounts:1,tiers:[]}).windows.length,0);
  const card = quotaCard({totalAccounts:1,tiers:[{tier:'pro',accountCount:1,windows:[{label:'Current usage',accountCount:1,avgRemainingPercent:0},{label:'private-label',avgRemainingPercent:NaN}]}]});
  assert.equal(card.windows[0].used,100); assert.equal(card.windows[0].aside,true); assert.ok(!('resetsAt' in card.windows[0]));
  let calls = 0;
  const plugin = await createGatewayPlugin({ fetchImpl:async (url)=>{ calls++; return url.endsWith('/mcp') ? jsonResponse({},403) : jsonResponse({data:[{id:'gemini-auto'}]}); } })();
  const auth={type:'api',key:SYNTHETIC_KEY,metadata:{baseURL:'https://example.test/v1'}};
  const q=await plugin.auth.usage(async()=>auth); assert.equal(q.error,'GATEWAY_MCP_DISABLED_OR_FORBIDDEN');
  assert.equal(q.signIn,'kept'); assert.ok((await plugin.provider.models({}, {auth}))['gemini-auto']);
  assert.equal(calls,3);
  const authErrorPlugin = await createGatewayPlugin({fetchImpl: async()=>jsonResponse({error:{code:'ACCOUNT_LOGIN_REQUIRED'}},401)})();
  const loader = await authErrorPlugin.auth.loader(async()=>auth);
  const res=await loader.fetch(loader.baseURL+'/chat/completions',{method:'POST',body:'{}'});
  assert.equal(res.headers.get('x-magpie-sign-in'),'kept'); assert.equal((await res.json()).error.code,'ACCOUNT_LOGIN_REQUIRED');
});
