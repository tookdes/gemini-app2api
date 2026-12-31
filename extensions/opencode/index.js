import { PROVIDER_ID, mergeOpenCodeConfig, filterOpenCodeModels } from './models.js';
import { createOpenCodeAuthHook, parseOpenCodeTimeoutMs } from './auth.js';

export function createGeminiAppOpenCodePlugin(deps = {}) {
  return async function GeminiAppOpenCodePlugin(input = {}, options = {}) {
    const hostTimeoutMs = parseOpenCodeTimeoutMs(options?.timeoutMs);
    const { auth, getSubscriptionTier } = createOpenCodeAuthHook({
      client: input?.client,
      ...deps,
      ...(typeof options?.prefixCache === 'boolean' ? { prefixCache: options.prefixCache } : {}),
      ...(typeof options?.streamThoughts === 'boolean' ? { streamThoughts: options.streamThoughts } : {}),
      ...(hostTimeoutMs !== undefined ? { timeoutMs: hostTimeoutMs } : {}),
    });

    return {
      async config(cfg) {
        mergeOpenCodeConfig(cfg);
      },
      auth,
      provider: {
        id: PROVIDER_ID,
        async models(provider) {
          return filterOpenCodeModels(provider?.models, getSubscriptionTier());
        },
      },
    };
  };
}

export const GeminiAppOpenCodePlugin = createGeminiAppOpenCodePlugin();
export default GeminiAppOpenCodePlugin;
