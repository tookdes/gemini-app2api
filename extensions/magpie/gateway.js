// Magpie connector to the *fork's* gateway. The gateway owns every account,
// routing decision and upstream request. No Google credentials, admin password,
// or private files are read here; only an explicitly supplied gateway API key.
import { buildOpenCodeProviderConfig } from '../opencode/models.js';

export const GATEWAY_PROVIDER_ID = 'gemini-app2api-gateway';
const VIRTUAL_BASE = 'https://gemini-app2api-gateway.local/v1';
const KNOWN_MODELS = Object.freeze(Object.keys(buildOpenCodeProviderConfig().models));
const KEY = /^gsk_[A-Za-z0-9_-]{43}$/;
const SAFE_PREFIX = /^(?:\/[A-Za-z0-9_.~-]+)*$/;
const LOOPBACK = new Set(['127.0.0.1', '[::1]', 'localhost']);
const MAX_METADATA_BYTES = 256 * 1024;
const ALLOWED_HEADERS = ['accept', 'content-type', 'user-agent', 'anthropic-version', 'anthropic-beta', 'x-session-id', 'x-session-affinity', 'session-id', 'session_id'];
const MODELS_PATH = /^\/models\/(?:gemini-neon|gemini-carbon|gemini-helium|gemini-auto)(?::(?:generateContent|streamGenerateContent|countTokens))?$/;
const TIERS = Object.freeze({ free: 'Free', plus: 'AI Plus', pro: 'AI Pro', ultra: 'AI Ultra', ultra_neon: 'Ultra/Neon', unknown: 'Unknown' });

function fail(code, status = 400) {
  return Object.assign(new Error(code), { code, status });
}

export function gatewayBase(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 2048 || /[\\\s%?#]/.test(value.trim())) throw fail('INVALID_GATEWAY_URL');
  // Reject before URL normalizes dot segments.
  const raw = value.trim();
  if (/(?:^|\/)\.{1,2}(?:\/|$)/.test(raw)) throw fail('INVALID_GATEWAY_URL');
  let u;
  try { u = new URL(raw); } catch { throw fail('INVALID_GATEWAY_URL'); }
  if (u.username || u.password || u.search || u.hash || !['https:', 'http:'].includes(u.protocol) || (u.protocol === 'http:' && !LOOPBACK.has(u.hostname))) throw fail('GATEWAY_HTTPS_OR_LOOPBACK_REQUIRED');
  let base = u.pathname.replace(/\/+$/, '');
  if (base.endsWith('/v1') || base.endsWith('/v1beta')) base = base.replace(/\/v1(?:beta)?$/, '');
  if (!SAFE_PREFIX.test(base)) throw fail('INVALID_GATEWAY_URL');
  return `${u.origin}${base}`;
}

function credential(auth) {
  if (!auth || auth.type !== 'api' || typeof auth.key !== 'string' || !KEY.test(auth.key)) throw fail('GATEWAY_KEY_REQUIRED', 401);
  return { root: gatewayBase(auth.metadata?.baseURL), key: auth.key };
}

function checkedKey(key) {
  if (typeof key !== 'string' || !KEY.test(key.trim())) throw fail('GATEWAY_KEY_REQUIRED', 401);
  return key.trim();
}

function signalWithTimeout(signal, ms = 10_000) {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function boundedJson(res) {
  if (!res.body) throw fail('GATEWAY_INVALID_RESPONSE', 502);
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_METADATA_BYTES) { void reader.cancel().catch(() => {}); throw fail('GATEWAY_METADATA_TOO_LARGE', 502); }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw fail('GATEWAY_INVALID_RESPONSE', 502); }
}

function metadataHeaders(key) { return { authorization: `Bearer ${key}`, accept: 'application/json', 'content-type': 'application/json' }; }

async function getModelIds(fetchImpl, cred, signal) {
  const res = await fetchImpl(`${cred.root}/v1/models`, { method: 'GET', headers: metadataHeaders(cred.key), redirect: 'error', signal: signalWithTimeout(signal) });
  if (!res.ok) { await res.body?.cancel().catch(() => {}); throw fail(res.status === 401 ? 'GATEWAY_INVALID_API_KEY' : 'GATEWAY_MODEL_LIST_FAILED', res.status); }
  const json = await boundedJson(res);
  if (!Array.isArray(json?.data)) throw fail('GATEWAY_INVALID_MODEL_LIST', 502);
  return [...new Set(json.data.map(m => m?.id).filter(id => KNOWN_MODELS.includes(id)))];
}

async function getQuota(fetchImpl, cred, signal) {
  // Existing authenticated, scoped, cached quota snapshot. No admin login,
  // actual model generation, or Google quota refresh is triggered.
  const res = await fetchImpl(`${cred.root}/mcp`, { method: 'POST', headers: metadataHeaders(cred.key), redirect: 'error', signal: signalWithTimeout(signal), body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'gemini_quota', arguments: {} } }) });
  if (!res.ok) { await res.body?.cancel().catch(() => {}); throw fail(res.status === 401 ? 'GATEWAY_INVALID_API_KEY' : res.status === 403 ? 'GATEWAY_MCP_DISABLED_OR_FORBIDDEN' : 'GATEWAY_QUOTA_UNAVAILABLE', res.status); }
  const json = await boundedJson(res);
  const s = json?.result?.structuredContent;
  if (json?.error || json?.result?.isError || !s || !Array.isArray(s.tiers) || !Number.isInteger(s.totalAccounts) || s.totalAccounts < 0) throw fail('GATEWAY_QUOTA_UNAVAILABLE', 502);
  return s;
}

export function quotaCard(summary) {
  const windows = [];
  for (const t of summary.tiers.slice(0, 16)) {
    const tier = typeof t?.tier === 'string' && Object.hasOwn(TIERS, t.tier) ? TIERS[t.tier] : 'Unknown';
    const total = Number.isInteger(t?.accountCount) && t.accountCount > 0 ? t.accountCount : 0;
    for (const w of (Array.isArray(t?.windows) ? t.windows : []).slice(0, 16)) {
      const avg = w?.avgRemainingPercent;
      if (typeof avg !== 'number' || !Number.isFinite(avg) || avg < 0 || avg > 100) continue;
      const label = w.label === 'Current usage' || w.label === 'Weekly limit' ? w.label : 'Usage window';
      const count = Number.isInteger(w.accountCount) && w.accountCount > 0 ? w.accountCount : 0;
      windows.push({ name: `${tier} · ${label} (${count}/${total})`, used: 100 - avg, aside: true, display: `Average ${avg}% remaining · ${count}/${total} accounts` });
    }
  }
  // Aggregates must not cause Magpie to block the whole gateway; the fork's
  // own strict routing and quota rules govern it. Never fabricate resets.
  return { plan: `Gateway · ${summary.totalAccounts} accounts`, windows, signIn: 'kept', ...(windows.length ? {} : { error: 'No saved quota windows. Refresh quotas in the gateway admin before retrying.' }) };
}

function modelMap() {
  const p = buildOpenCodeProviderConfig();
  return Object.fromEntries(Object.entries(p.models).map(([id, model]) => [id, { ...model, also: ['@ai-sdk/openai', '@ai-sdk/anthropic', '@ai-sdk/google'] }]));
}

function targetFor(input, root, method) {
  const raw = typeof input === 'string' || input instanceof URL ? String(input) : input?.url;
  if (typeof raw !== 'string' || raw.length > 8192 || /[\\]/.test(raw)) throw fail('GATEWAY_INVALID_REQUEST_URL');
  const u = new URL(raw);
  const b = new URL(`${root}/v1`);
  // A configured endpoint is never an arbitrary URL proxy. No redirect, no
  // untrusted cookies or key/query forwarding, no cross-origin auth.
  if (u.origin !== b.origin || u.username || u.password || u.hash || !u.pathname.startsWith(`${b.pathname}/`)) throw fail('GATEWAY_REQUEST_ORIGIN_REJECTED', 403);
  const suffix = u.pathname.slice(b.pathname.length);
  let path = '/v1' + suffix;
  let query = u.search;
  if (MODELS_PATH.test(suffix)) {
    path = '/v1beta' + suffix;
    const action = suffix.includes(':');
    if ((action && method !== 'POST') || (!action && method !== 'GET')) throw fail('GATEWAY_REQUEST_METHOD_REJECTED', 405);
    if (u.searchParams.has('key')) u.searchParams.delete('key');
    if ([...u.searchParams.keys()].some(k => k !== 'alt') || u.searchParams.getAll('alt').length > 1 || (u.searchParams.has('alt') && !['sse', 'json'].includes(u.searchParams.get('alt')))) throw fail('GATEWAY_QUERY_REJECTED');
    query = u.search;
  } else if (suffix === '/models' && method === 'GET' && !query) {
    // OpenAI models.
  } else if (['/chat/completions', '/responses', '/messages', '/messages/count_tokens'].includes(suffix) && method === 'POST') {
    if (query && !(suffix.startsWith('/messages') && ['?beta=true','?beta=false'].includes(query))) throw fail('GATEWAY_QUERY_REJECTED');
  } else throw fail('GATEWAY_REQUEST_PATH_REJECTED', 403);
  return root + path + query;
}

export function createGatewayPlugin({ fetchImpl = globalThis.fetch } = {}) {
  return async function ForkGatewayPlugin() {
    return {
      async config(cfg) {
        cfg.provider ??= {};
        cfg.provider[GATEWAY_PROVIDER_ID] = { npm: '@ai-sdk/openai-compatible', name: 'Gemini App2API (tookdes Gateway)', api: VIRTUAL_BASE, models: modelMap(), ...cfg.provider[GATEWAY_PROVIDER_ID] };
      },
      auth: {
        provider: GATEWAY_PROVIDER_ID,
        // Gateway controls routing and admission; allow multiple requests without
        // using the Direct provider's two-request default. Magpie can override.
        maxConcurrency: 32,
        methods: [{ type: 'api', label: 'Connect your fork gateway', prompts: [
          { type: 'text', key: 'baseURL', message: 'Gateway URL (HTTPS or loopback HTTP)', placeholder: 'http://127.0.0.1:18764/v1' },
          { type: 'password', key: 'key', message: 'Gateway API key', placeholder: 'gsk_…' },
        ], async authorize(inputs, { signal } = {}) {
          try {
            const root = gatewayBase(inputs?.baseURL);
            const key = checkedKey(inputs?.key);
            const ids = await getModelIds(fetchImpl, { root, key }, signal);
            if (!ids.length) throw fail('GATEWAY_MODEL_LIST_EMPTY');
            return { type: 'success', key, metadata: { baseURL: `${root}/v1` } };
          } catch (e) { return { type: 'failed', error: e?.code || 'GATEWAY_CONNECT_FAILED' }; }
        } }],
        async loader(getAuth) {
          const auth = await getAuth();
          if (!auth || auth.type !== 'api') return {};
          const original = credential(auth);
          return { baseURL: `${original.root}/v1`, apiKey: original.key, async fetch(input, init = {}) {
            // Compare *after* reading account state; a switched/revoked loader
            // must never replay a user's request to another gateway/account.
            const current = credential(await getAuth());
            if (current.root !== original.root || current.key !== original.key) throw fail('GATEWAY_ACCOUNT_CHANGED', 409);
            const method = String(init.method ?? input?.method ?? 'GET').toUpperCase();
            const target = targetFor(input, current.root, method);
            const source = new Headers(init.headers ?? input?.headers);
            const headers = new Headers();
            for (const name of ALLOWED_HEADERS) if (source.has(name)) headers.set(name, source.get(name));
            headers.set('authorization', `Bearer ${current.key}`);
            const body = init.body ?? (typeof Request !== 'undefined' && input instanceof Request ? input.body : undefined);
            const res = await fetchImpl(target, { method, headers, ...(method === 'POST' && body != null ? { body, ...(typeof body?.getReader === 'function' ? { duplex: 'half' } : {}) } : {}), redirect: 'error', signal: init.signal ?? input?.signal });
            if (res.status !== 401) return res;
            // A Google account's auth error is not necessarily the gateway key's
            // expiration. Only the exact gateway error invalidates this sign-in.
            let payload;
            try { payload = await boundedJson(res.clone()); } catch {}
            const resultHeaders = new Headers(res.headers);
            resultHeaders.set('X-Magpie-Sign-In', payload?.error?.code === 'INVALID_API_KEY' || payload?.error?.message === 'INVALID_API_KEY' ? 'expired' : 'kept');
            return new Response(res.body, { status: res.status, statusText: res.statusText, headers: resultHeaders });
          } };
        },
        async usage(getAuth, providerOrOptions, maybeOptions) {
          const signal = (maybeOptions ?? providerOrOptions)?.signal;
          try {
            const original = credential(await getAuth());
            const s = await getQuota(fetchImpl, original, signal);
            const current = credential(await getAuth());
            if (original.root !== current.root || original.key !== current.key) throw fail('GATEWAY_ACCOUNT_CHANGED', 409);
            return quotaCard(s);
          } catch (e) { return { error: e?.code || 'GATEWAY_QUOTA_UNAVAILABLE', signIn: e?.code === 'GATEWAY_INVALID_API_KEY' ? 'expired' : 'kept' }; }
        },
      },
      provider: {
        id: GATEWAY_PROVIDER_ID,
        async models(provider, { auth, signal } = {}) {
          if (!auth || auth.type !== 'api') return provider?.models ?? modelMap();
          try {
            const cred = credential(auth);
            const ids = await getModelIds(fetchImpl, cred, signal);
            // The model catalog is static; the existing scoped quota summary
            // knows the key's currently eligible accounts and valid models.
            let scoped = ids;
            try {
              const s = await getQuota(fetchImpl, cred, signal);
              if (Array.isArray(s.routableModels)) scoped = ids.filter(id => s.routableModels.includes(id));
            } catch (e) { if (e?.code === 'GATEWAY_INVALID_API_KEY' || signal?.aborted) throw e; }
            const models = modelMap();
            return Object.fromEntries(scoped.map(id => [id, models[id]]));
          } catch (e) {
            if (e?.code === 'GATEWAY_INVALID_API_KEY') throw Object.assign(fail(e.code, 401), { signIn: 'expired' });
            throw fail(e?.code || 'GATEWAY_MODEL_LIST_FAILED', 502);
          }
        },
      },
      'chat.headers': async (input, output) => {
        if (input?.model?.providerID === GATEWAY_PROVIDER_ID && typeof input.sessionID === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(input.sessionID)) output.headers['x-session-id'] = input.sessionID;
      },
    };
  };
}
