import crypto from 'node:crypto';
import { createGeminiOAuthAuth } from './auth.js';
import { createGeminiStreamHandler, resolvePiPrefixCache, resolvePiStreamThoughts } from './stream.js';
import { MODEL_SPECS } from '../../src/openai-contract.mjs';
import { fetchGoogleUsageInfo as defaultFetchGoogleUsageInfo } from '../../src/gateway/quota-transport.mjs';
import { fetchGoogleSubscription as defaultFetchGoogleSubscription } from '../../src/gateway/subscription-transport.mjs';
import { decodeUsageInfo as defaultDecodeUsageInfo, sortQuotaUsageRows } from '../../src/gateway/quota.mjs';
import { decodeSubscription as defaultDecodeSubscription, isModelExcludedForTier } from '../../src/gateway/subscription.mjs';

const BASE_URL = 'https://robinfrontend-pa.googleapis.com';
const PROVIDER_ID = 'gemini-app';
const API_ID = 'gemini-app-api';

export const SUBSCRIPTION_LABELS = Object.freeze({
  free: 'Free',
  plus: 'AI Plus',
  pro: 'AI Pro',
  ultra: 'AI Ultra',
  ultra_neon: 'Ultra/Neon',
});

export function filterGeminiModels(models, credential) {
  if (!Array.isArray(models)) return [];
  const tier =
    credential?.type === 'oauth' && credential.subscriptionRpc === 'GetUserStatus'
      ? credential.subscriptionTier
      : undefined;
  if (tier === 'free') {
    return models.filter((m) => m.provider !== PROVIDER_ID || m.id === 'gemini-auto');
  }
  return models.filter((m) => m.provider !== PROVIDER_ID || !isModelExcludedForTier(m.id, tier));
}

const PI_THINKING_LEVEL_MAP = Object.freeze({
  minimal: 'minimal',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
});

export const MODELS = Object.freeze(
  Object.entries(MODEL_SPECS).map(([id, spec]) => ({
    id,
    name: spec.name,
    api: API_ID,
    provider: PROVIDER_ID,
    baseUrl: BASE_URL,
    type: 'chat',
    contextWindow: spec.contextWindow,
    maxTokens: spec.maxTokens,
    input: ['text', 'image'],
    reasoning: spec.reasoning,
    ...(spec.reasoning ? { thinkingLevelMap: { ...PI_THINKING_LEVEL_MAP } } : {}),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  })),
);

export function formatQuotaDisplay(usageInfo, subscriptionInfo) {
  const tier = subscriptionInfo?.tier;
  const label = tier && tier !== 'unknown' ? SUBSCRIPTION_LABELS[tier] || tier : null;
  const header = label
    ? tier === 'free'
      ? `Gemini Subscription: ${label} (available model: gemini-auto)`
      : `Gemini Subscription: ${label}`
    : null;
  if (!usageInfo?.usageRows?.length) {
    const emptyMsg = 'No active quota limits reported for this account.';
    return header ? `${header}\n${emptyMsg}` : emptyMsg;
  }
  const lines = sortQuotaUsageRows(usageInfo.usageRows).map((row) => {
    if (row.providerPercent === null || !Number.isFinite(row.providerPercent)) {
      const reset = row.providerTimestamp ? ` (resets: ${row.providerTimestamp})` : '';
      return `• ${row.label || 'Usage'}: N/A${reset}`;
    }
    const used = Math.round(row.providerPercent);
    const remaining = Math.max(0, Math.min(100, 100 - used));
    const reset = row.providerTimestamp ? ` (resets: ${row.providerTimestamp})` : '';
    return `• ${row.label || 'Usage'}: ${remaining}% remaining (${used}% used)${reset}`;
  });
  const body = `Gemini Quota:\n${lines.join('\n')}`;
  return header ? `${header}\n${body}` : body;
}

const MAX_CREDENTIAL_LINEAGE_ENTRIES = 64;

function createCredentialLineageTracker() {
  const secret = crypto.randomBytes(32);
  const accessToLineage = new Map();
  const refreshToLineage = new Map();

  const digest = (kind, value) =>
    crypto.createHmac('sha256', secret).update(kind).update('\0').update(value).digest('hex');

  const putBounded = (map, key, val) => {
    if (map.has(key)) map.delete(key);
    map.set(key, val);
    while (map.size > MAX_CREDENTIAL_LINEAGE_ENTRIES) {
      map.delete(map.keys().next().value);
    }
  };

  const bindCredential = (cred, priorRefresh = null) => {
    if (!cred || typeof cred !== 'object') return;
    const refresh = typeof cred.refresh === 'string' && cred.refresh ? cred.refresh : null;
    const access = typeof cred.access === 'string' && cred.access ? cred.access : null;
    if (!refresh || !access) return;
    const priorKey = typeof priorRefresh === 'string' && priorRefresh ? digest('refresh', priorRefresh) : null;
    const refreshKey = digest('refresh', refresh);
    const lineage =
      (priorKey ? refreshToLineage.get(priorKey) : null) ||
      refreshToLineage.get(refreshKey) ||
      `pi-lin:${refreshKey}`;
    putBounded(refreshToLineage, refreshKey, lineage);
    putBounded(accessToLineage, digest('access', access), lineage);
  };

  const resolve = (accessToken) => {
    if (typeof accessToken !== 'string' || !accessToken) return null;
    return accessToLineage.get(digest('access', accessToken)) ?? null;
  };

  return { bindCredential, resolve };
}

export function createGeminiAppProvider({
  createProvider,
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  getCurrentTools,
  toToolDeclaration,
  auth,
  fetchGoogleSubscription,
  fetchGoogleUsageInfo,
  decodeSubscription,
  ...streamDependencies
}) {
  if (typeof createProvider !== 'function') {
    throw new TypeError('createProvider factory is required');
  }

  const lineage = createCredentialLineageTracker();
  const baseAuth =
    auth ||
    createGeminiOAuthAuth({
      ...(fetchGoogleSubscription ? { fetchGoogleSubscription } : {}),
      ...(fetchGoogleUsageInfo ? { fetchGoogleUsageInfo } : {}),
      ...(decodeSubscription ? { decodeSubscription } : {}),
    });
  const resolvedAuth = {
    ...baseAuth,
    login: async (...args) => {
      const cred = await baseAuth.login(...args);
      lineage.bindCredential(cred);
      return cred;
    },
    refresh: async (cred, ...args) => {
      const next = await baseAuth.refresh(cred, ...args);
      lineage.bindCredential(next, cred?.refresh);
      return next;
    },
    toAuth: async (cred, ...args) => {
      lineage.bindCredential(cred);
      return baseAuth.toAuth(cred, ...args);
    },
  };

  const streamHandler = createGeminiStreamHandler({
    createAssistantMessageEventStream,
    getCurrentSystemPrompt,
    getCurrentTools,
    toToolDeclaration,
    resolveCredentialIdentity: lineage.resolve,
    ...streamDependencies,
  });

  return createProvider({
    id: PROVIDER_ID,
    name: 'Google Gemini App',
    baseUrl: BASE_URL,
    auth: { oauth: resolvedAuth },
    models: MODELS,
    filterModels: filterGeminiModels,
    api: {
      stream: streamHandler.stream,
      streamSimple: streamHandler.streamSimple,
    },
  });
}

export function registerGeminiAppExtension(pi, dependencies = {}) {
  const fetchUsage = dependencies?.fetchGoogleUsageInfo || defaultFetchGoogleUsageInfo;
  const fetchSub = dependencies?.fetchGoogleSubscription || (dependencies?.fetchGoogleUsageInfo ? null : defaultFetchGoogleSubscription);
  const decodeUsage = dependencies?.decodeUsageInfo || defaultDecodeUsageInfo;
  const decodeSub = dependencies?.decodeSubscription || defaultDecodeSubscription;
  let sessionStreamThoughts =
    dependencies?.streamThoughts !== undefined
      ? Boolean(dependencies.streamThoughts)
      : resolvePiStreamThoughts(dependencies?.env ?? process.env);
  const effectiveGetStreamThoughts = dependencies?.getStreamThoughts ?? (() => sessionStreamThoughts);
  const effectivePrefixCache =
    dependencies?.prefixCache !== undefined
      ? Boolean(dependencies.prefixCache)
      : resolvePiPrefixCache(dependencies?.env ?? process.env);

  if (dependencies?.createProvider === undefined) {
    const {
      createProvider: _ignoredCreateProvider,
      auth,
      fetchGoogleSubscription: _ignoredFetchSub,
      fetchGoogleUsageInfo: _ignoredFetchUsage,
      decodeUsageInfo: _ignoredDecodeUsage,
      decodeSubscription: _ignoredDecodeSub,
      ...streamDependencies
    } = dependencies;
    const lineage = createCredentialLineageTracker();
    const resolvedAuth =
      auth ||
      createGeminiOAuthAuth({
        ...(dependencies?.fetchGoogleSubscription ? { fetchGoogleSubscription: dependencies.fetchGoogleSubscription } : {}),
        ...(dependencies?.fetchGoogleUsageInfo ? { fetchGoogleUsageInfo: dependencies.fetchGoogleUsageInfo } : {}),
        ...(dependencies?.decodeSubscription ? { decodeSubscription: dependencies.decodeSubscription } : {}),
      });
    const streamHandler = createGeminiStreamHandler({
      ...streamDependencies,
      getStreamThoughts: effectiveGetStreamThoughts,
      prefixCache: effectivePrefixCache,
      resolveCredentialIdentity: streamDependencies.resolveCredentialIdentity ?? lineage.resolve,
    });
    pi.registerProvider(PROVIDER_ID, {
      name: 'Google Gemini App',
      baseUrl: BASE_URL,
      api: API_ID,
      models: MODELS,
      streamSimple: streamHandler.streamSimple,
      oauth: {
        name: resolvedAuth.name,
        login: async (callbacks) => {
          const cred = await resolvedAuth.login({
            signal: callbacks?.signal,
            notify: (ev) => {
              if (ev.type === 'auth_url') {
                callbacks?.onAuth?.({ url: ev.url, instructions: ev.instructions });
              } else if (ev.message) {
                callbacks?.onProgress?.(ev.message);
              }
            },
            prompt: (p) =>
              p.type === 'manual_code' && typeof callbacks?.onManualCodeInput === 'function'
                ? callbacks.onManualCodeInput()
                : callbacks?.onPrompt?.({ message: p.message, placeholder: p.placeholder }),
          });
          lineage.bindCredential(cred);
          return cred;
        },
        refreshToken: async (cred, signal) => {
          const next = await resolvedAuth.refresh(cred, signal);
          lineage.bindCredential(next, cred?.refresh);
          return next;
        },
        getApiKey: (cred) => {
          lineage.bindCredential(cred);
          return cred.access;
        },
        modifyModels: filterGeminiModels,
      },
    });
  } else {
    const provider = createGeminiAppProvider({
      ...dependencies,
      getStreamThoughts: effectiveGetStreamThoughts,
      prefixCache: effectivePrefixCache,
    });
    pi.registerProvider(provider);
  }

  pi.registerCommand('gemini-quota', {
    description: 'Check Gemini account quota and rolling reset windows',
    handler: async (_args, ctx) => {
      let token;
      try {
        token = await ctx.modelRegistry?.getApiKeyForProvider?.('gemini-app');
      } catch (err) {
        ctx.ui?.notify?.(`Failed to retrieve credentials: ${err.message}`, 'error');
        return;
      }
      if (!token) {
        ctx.ui?.notify?.('No active Gemini App token. Run /login gemini-app to sign in.', 'warning');
        return;
      }
      try {
        ctx.ui?.notify?.('Fetching Gemini quota information...', 'info');
        const opts = ctx?.signal ? { signal: ctx.signal } : undefined;
        const [usageRes, subRes] = await Promise.all([
          fetchUsage(token, opts),
          fetchSub ? fetchSub(token, opts).catch(() => null) : Promise.resolve(null),
        ]);
        const decoded = decodeUsage(usageRes.payload);
        let subscription = null;
        if (fetchSub && subRes?.payload) {
          try {
            subscription = decodeSub(subRes.payload);
          } catch {}
        }
        const formatted = formatQuotaDisplay(decoded, subscription);
        ctx.ui?.notify?.(formatted, 'info');
      } catch (err) {
        ctx.ui?.notify?.(`Failed to fetch Gemini quota: ${err.message}`, 'error');
      }
    },
  });

  pi.registerCommand('gemini-thoughts', {
    description: 'Toggle live Gemini thought streaming for this session (on|off|toggle|status)',
    handler: async (args, ctx) => {
      const arg = typeof args === 'string' ? args.trim().toLowerCase() : '';
      if (!arg || arg === 'status') {
        ctx.ui?.notify?.(
          `Gemini live thought streaming is currently ${sessionStreamThoughts ? 'ON' : 'OFF'}. Usage: /gemini-thoughts on|off|toggle`,
          'info',
        );
        return;
      }
      if (arg === 'on' || arg === 'true' || arg === '1') {
        sessionStreamThoughts = true;
      } else if (arg === 'off' || arg === 'false' || arg === '0') {
        sessionStreamThoughts = false;
      } else if (arg === 'toggle') {
        sessionStreamThoughts = !sessionStreamThoughts;
      } else {
        ctx.ui?.notify?.('Invalid argument. Usage: /gemini-thoughts on|off|toggle|status', 'warning');
        return;
      }
      ctx.ui?.notify?.(
        sessionStreamThoughts
          ? 'Gemini live thought streaming enabled for this session (automatic post-thought retry is disabled once thoughts stream).'
          : 'Gemini live thought streaming disabled for this session (full automatic pre-output recovery restored).',
        'info',
      );
    },
  });
}
