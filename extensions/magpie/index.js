// Two independent Magpie-native provider hooks from the same fork. Avoid a
// default export (Magpie loads each exported function once); never mark this
// distribution as a Pi package, or the host will skip these hooks entirely.
import { createGeminiAppOpenCodePlugin } from '../opencode/plugin.js';
import { createGatewayPlugin } from './gateway.js';

export const ForkDirect = createGeminiAppOpenCodePlugin({ prefixCache: false });
export const ForkGateway = createGatewayPlugin();
