import { fault } from './oauth-client-defaults.mjs';

// null = the ordinary product default; [] = explicitly deny all model routing.
// IDs remain private configuration, not a positional A/B label or model evidence.
export function normalizeRoutingAccountIds(value = null) {
  if (value === null) return null;
  if (!Array.isArray(value) || value.length > 128 || [...value].some(id => typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) || new Set(value).size !== value.length)
    throw fault('INVALID_ROUTING_ACCOUNT_IDS', 400);
  return Object.freeze([...value]);
}

export function parseRoutingAccountIds(value) {
  if (value === undefined) return null;
  if (typeof value !== 'string' || Buffer.byteLength(value) > 16 * 1024)
    throw fault('INVALID_ROUTING_ACCOUNT_IDS', 400);
  let parsed;
  try { parsed = JSON.parse(value); } catch { throw fault('INVALID_ROUTING_ACCOUNT_IDS', 400); }
  // An explicitly supplied null/blank must not silently disable a restriction.
  if (!Array.isArray(parsed)) throw fault('INVALID_ROUTING_ACCOUNT_IDS', 400);
  return normalizeRoutingAccountIds(parsed);
}

// Order is an independent opt-in. The deployment allowlist always remains a
// hard upper bound; changing the order of that list alone never selects a mode.
export function normalizeAccountOrder(value = null) {
  if (value === null) return null;
  if (Array.isArray(value) && value.length > 0) {
    try { return normalizeRoutingAccountIds(value); } catch { /* use the setting-specific error */ }
  }
  throw fault('INVALID_ACCOUNT_ORDER', 400);
}

export function parseAccountOrder(value) {
  if (value === undefined || value === 'round_robin') return null;
  let parsed;
  try { parsed = parseRoutingAccountIds(value); } catch { throw fault('INVALID_ACCOUNT_ORDER', 400); }
  return normalizeAccountOrder(parsed);
}

// Keep the Admin override distinct from the deployment default. In particular,
// an explicit round-robin selection must survive a restart with strict env IDs.
export function normalizeAdminAccountOrder(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !['mode', 'accountIds'].includes(key)) ||
      !Array.isArray(value.accountIds)) throw fault('INVALID_ACCOUNT_ORDER', 400);
  const { mode, accountIds } = value;
  if (mode === 'round_robin' && !accountIds.length)
    return Object.freeze({ mode, accountIds: Object.freeze([]) });
  if (mode === 'strict_order')
    return Object.freeze({ mode, accountIds: normalizeAccountOrder(accountIds) });
  throw fault('INVALID_ACCOUNT_ORDER', 400);
}
