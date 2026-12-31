import { fault } from './state.mjs';
import { normalizeAccountOrder } from './routing-policy.mjs';
import { isGenerationQuotaLimit, quotaDowngradeCode } from './quota-failover.mjs';
import { modelRoutingAllowed, isConfirmedFreeSubscription, isConfirmedHighResImageSubscription, publishedModelRoutingAllowed } from './provider-state.mjs';

// No fixed refill period is implied by a downgrade reason. Permit the next
// real request to recheck that model after a bounded hold, not a paid probe.
export const ORDERED_QUOTA_RECHECK_MS = 5 * 60_000;

const USAGE_FRESH_MS = 5 * 60_000;
const USAGE_LOOKUP_MS = 2_000;
// GetUsageInfo encodes pctUsed as float32. Its exact 80% decodes to
// 80.0000011920929, which must NOT satisfy the strict threshold.
const USAGE_THRESHOLD = Math.fround(0.8) * 100;

// Match the Admin card by semantic label, never array index, group or budget.
// usageUpdatedAt, not a newer passive budget sample, dates this observation.
function currentUsage(quota, now) {
  if (quota?.source !== 'official' || quota.provider !== 'google-robin' ||
      quota.status !== 'ok' || !Array.isArray(quota.usageRows)) return null;
  const observed = Date.parse(quota.usageUpdatedAt);
  if (!Number.isFinite(observed) || observed > now || now - observed >= USAGE_FRESH_MS ||
      Date.parse(quota.lastAttemptAt) > observed) return null;
  const matches = quota.usageRows.filter(row => typeof row?.label === 'string' &&
    row.label.normalize('NFKC').trim().toLowerCase().replace(/[\s_-]+/g, ' ') === 'current usage');
  const row = matches.length === 1 ? matches[0] : null;
  if (row?.percentMeaning !== 'used' || !Number.isFinite(row.providerPercent) ||
      row.providerPercent < 0 || row.providerPercent > 100) return null;
  const refresh = row.timestampMeaning === 'window_refresh' && row.providerTimestamp
    ? Date.parse(row.providerTimestamp) : Infinity;
  if (!(refresh > now)) return null;
  return { percent: row.providerPercent, refresh };
}

const isRobin = (account, autoRoute) =>
  account.providerMode === 'robin' ||
  (account.providerMode !== 'web-agent' && (autoRoute ?? (account.providerMode === 'auto' ? 'web-agent' : 'robin')) !== 'web-agent');

export class OrderedRouting {
  #holds;
  constructor(ids, { now, onCapacityChange, allowlist, previous }) {
    // Each queued or running turn keeps its immutable policy while all policy
    // versions share live exhaustion evidence and the same pool counters.
    this.#holds = previous ? previous.#holds : new Map();
    this.ids = ids === null ? null
      : Object.freeze(normalizeAccountOrder(ids).filter(id => !allowlist || allowlist.has(id)));
    this.now = now;
    this.onCapacityChange = onCapacityChange;
    Object.freeze(this);
  }
  get strict() { return this.ids !== null; }
  hold(id, model, transport = 'robin') {
    const entry = this.#holds.get(id)?.get(transport + ':' + model);
    if (entry && entry.recheckAt <= this.now()) {
      this.clear(id, model, transport);
      return null;
    }
    return entry ?? null;
  }
  async noteFailure(account, model, autoRoute, error, { accounts, signal, deadlineAt }) {
    if (error?.status !== 429) return null;
    const robin = isRobin(account, autoRoute);
    const transport = robin ? 'robin' : 'web-agent';
    const actual = error.providerMode === 'web-agent' ? 'web-agent' : 'robin';
    if (actual !== transport) return null;
    const id = account.id;
    const confirmed = robin && error.code === 'NATIVE_QUOTA_EXHAUSTED' &&
      quotaDowngradeCode(error.nativeEvidence?.downgradeReason) === error.code;
    let refresh = Infinity;
    if (!confirmed) {
      if (!isGenerationQuotaLimit(error, robin) || signal?.aborted) return null;
      // The account snapshot selected before generation may no longer be the
      // latest one. Never borrow another account's usage or its weekly row.
      const current = accounts.list().find(a => a.id === id);
      if (!current?.enabled || current.status !== 'ready') return null;
      let usage = currentUsage(current.quota, this.now());
      if (!usage && accounts.refreshQuota && !error.responseStarted) {
        // Single-flight and throttling are owned by Accounts. Failure to
        // refresh must preserve the original generation error, not rotate.
        const timeout = Number.isFinite(deadlineAt)
          ? Math.min(USAGE_LOOKUP_MS, Math.floor(deadlineAt - this.now()) - 250) : USAGE_LOOKUP_MS;
        if (timeout <= 0) return null;
        const limit = AbortSignal.timeout(timeout);
        const lookup = signal ? AbortSignal.any([signal, limit]) : limit;
        try {
          const quota = await accounts.refreshQuota(id, { signal: lookup });
          if (lookup.aborted) return null;
          usage = currentUsage(quota, this.now());
        } catch { return null; }
      }
      if (!usage || usage.percent <= USAGE_THRESHOLD) return null;
      refresh = usage.refresh;
      // A concurrent confirmed hold is stronger than the policy heuristic.
      const active = this.hold(id, model, transport);
      if (active) return active.reason;
    }
    this.clear(id, model, transport);
    if (!this.#holds.has(id)) this.#holds.set(id, new Map());
    const key = transport + ':' + model;
    const now = this.now();
    const entry = {
      model, transport, reason: confirmed ? 'quota' : 'quota_usage',
      recheckAt: Math.min(now + ORDERED_QUOTA_RECHECK_MS, refresh),
    };
    this.#holds.get(id).set(key, entry);
    entry.timer = setTimeout(() => {
      if (this.#holds.get(id)?.get(key) !== entry) return;
      this.clear(id, model, transport);
      this.onCapacityChange();
    }, entry.recheckAt - now);
    entry.timer.unref?.();
    return entry.reason;
  }
  clear(id, model, transport = 'robin') {
    const holds = this.#holds.get(id);
    if (!holds) return;
    if (model === undefined) {
      for (const entry of holds.values()) clearTimeout(entry.timer);
      this.#holds.delete(id);
      return;
    }
    const key = transport + ':' + model;
    clearTimeout(holds.get(key)?.timer);
    holds.delete(key);
    if (!holds.size) this.#holds.delete(id);
  }
  close() {
    for (const id of this.#holds.keys()) this.clear(id);
  }
  details(id) {
    const index = this.ids.indexOf(id);
    const holds = [];
    for (const { model, transport } of this.#holds.get(id)?.values() ?? []) {
      const entry = this.hold(id, model, transport);
      if (entry) holds.push({ model, transport, reason: entry.reason, recheckAt: entry.recheckAt });
    }
    return { routingPriority: index < 0 ? null : index + 1, quotaHolds: holds };
  }

  // Resolve the intended account BEFORE capacity filtering. Empty capacity
  // means "wait for this account", never "find the next idle account".
  target(accounts, model, autoRoute, { boundAccountId, preferredAccountId, excludeConfirmedFree = false, requireConfirmedHighResImageTier = false, publishedModel = null, accountAllowed = () => true } = {}) {
    const byId = new Map(accounts.map(a => [a.id, a]));
    const exhausted = a => this.hold(a.id, model, isRobin(a, autoRoute) ? 'robin' : 'web-agent');
    const heldError = entry => fault(entry.reason === 'quota_usage' ? 'ORDERED_USAGE_LIMIT' : 'NATIVE_QUOTA_EXHAUSTED', 429);
    const eligible = a => a?.enabled && accountAllowed(a.id) && a.status === 'ready' && modelRoutingAllowed(a, model, autoRoute) && (!publishedModel || publishedModelRoutingAllowed(a, publishedModel, autoRoute)) && (!excludeConfirmedFree || !isConfirmedFreeSubscription(a)) && (!requireConfirmedHighResImageTier || isConfirmedHighResImageSubscription(a));
    if (boundAccountId) {
      const bound = byId.get(boundAccountId);
      if (!this.ids.includes(boundAccountId) || !eligible(bound)) return { error: fault('SESSION_ACCOUNT_UNAVAILABLE', 503) };
      const hold = exhausted(bound);
      if (hold) return { error: heldError(hold) };
      return { account: bound };
    }
    const preferred = byId.get(preferredAccountId);
    if (this.ids.includes(preferredAccountId) && eligible(preferred) && !exhausted(preferred)) return { account: preferred };
    let held = null;
    for (const id of this.ids) {
      if (!accountAllowed(id)) continue;
      const account = byId.get(id);
      // Typos, a deleted account, or broken login must not silently authorize
      // spending a later account's quota. Operators may explicitly disable it.
      if (!account) return { error: fault('ORDERED_ACCOUNT_MISSING', 503) };
      if (!account.enabled || !modelRoutingAllowed(account, model, autoRoute) || (publishedModel && !publishedModelRoutingAllowed(account, publishedModel, autoRoute)) || (excludeConfirmedFree && isConfirmedFreeSubscription(account)) || (requireConfirmedHighResImageTier && !isConfirmedHighResImageSubscription(account))) continue;
      if (account.status !== 'ready') return { error: fault('ORDERED_ACCOUNT_NOT_READY', 503) };
      const hold = exhausted(account);
      if (hold) { held = hold; continue; }
      return { account };
    }
    return { error: held ? heldError(held) : fault('NO_AVAILABLE_ACCOUNTS', 503) };
  }
}
