import { fault } from './state.mjs';
import { normalizeAccountOrder } from './routing-policy.mjs';
import { quotaDowngradeCode } from './quota-failover.mjs';
import { modelRoutingAllowed } from './provider-state.mjs';

// No fixed refill period is implied by a downgrade reason. Permit the next
// real request to recheck that model after a bounded hold, not a paid probe.
export const ORDERED_QUOTA_RECHECK_MS = 5 * 60_000;

// Only Robin ProcessQuery has a verified hard-exhaustion signal today. HTTP
// 429, gRPC 8, and Web bootstrap or GraphQL 429 are ambiguous. GetUsageInfo
// percentages are not keyed by model or proven to cover Web Agent.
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
  hold(id, model) {
    const entry = this.#holds.get(id)?.get(model);
    if (entry && entry.recheckAt <= this.now()) {
      this.clear(id, model);
      return null;
    }
    return entry ?? null;
  }
  noteFailure(account, model, autoRoute, error) {
    if (!isRobin(account, autoRoute) || error?.providerMode === 'web-agent' ||
        error?.status !== 429 || error.code !== 'NATIVE_QUOTA_EXHAUSTED' ||
        quotaDowngradeCode(error.nativeEvidence?.downgradeReason) !== error.code) return false;
    const id = account.id;
    this.clear(id, model);
    if (!this.#holds.has(id)) this.#holds.set(id, new Map());
    const entry = { recheckAt: this.now() + ORDERED_QUOTA_RECHECK_MS };
    this.#holds.get(id).set(model, entry);
    entry.timer = setTimeout(() => {
      if (this.#holds.get(id)?.get(model) !== entry) return;
      this.clear(id, model);
      this.onCapacityChange();
    }, ORDERED_QUOTA_RECHECK_MS);
    entry.timer.unref?.();
    return true;
  }
  clear(id, model) {
    const holds = this.#holds.get(id);
    if (!holds) return;
    if (model === undefined) {
      for (const entry of holds.values()) clearTimeout(entry.timer);
      this.#holds.delete(id);
      return;
    }
    clearTimeout(holds.get(model)?.timer);
    holds.delete(model);
    if (!holds.size) this.#holds.delete(id);
  }
  close() {
    for (const id of this.#holds.keys()) this.clear(id);
  }
  details(id) {
    const index = this.ids.indexOf(id);
    const holds = [];
    for (const model of this.#holds.get(id)?.keys() ?? []) {
      const entry = this.hold(id, model);
      if (entry) holds.push({ model, transport: 'robin', recheckAt: entry.recheckAt });
    }
    return { routingPriority: index < 0 ? null : index + 1, quotaHolds: holds };
  }

  // Resolve the intended account BEFORE capacity filtering. Empty capacity
  // means "wait for this account", never "find the next idle account".
  target(accounts, model, autoRoute, { boundAccountId, preferredAccountId } = {}) {
    const byId = new Map(accounts.map(a => [a.id, a]));
    const exhausted = a => isRobin(a, autoRoute) && this.hold(a.id, model);
    const eligible = a => a?.enabled && a.status === 'ready' && modelRoutingAllowed(a, model, autoRoute);
    if (boundAccountId) {
      const bound = byId.get(boundAccountId);
      if (!this.ids.includes(boundAccountId) || !eligible(bound)) return { error: fault('SESSION_ACCOUNT_UNAVAILABLE', 503) };
      if (exhausted(bound)) return { error: fault('NATIVE_QUOTA_EXHAUSTED', 429) };
      return { account: bound };
    }
    const preferred = byId.get(preferredAccountId);
    if (this.ids.includes(preferredAccountId) && eligible(preferred) && !exhausted(preferred)) return { account: preferred };
    let held = false;
    for (const id of this.ids) {
      const account = byId.get(id);
      // Typos, a deleted account, or broken login must not silently authorize
      // spending a later account's quota. Operators may explicitly disable it.
      if (!account) return { error: fault('ORDERED_ACCOUNT_MISSING', 503) };
      if (!account.enabled || !modelRoutingAllowed(account, model, autoRoute)) continue;
      if (account.status !== 'ready') return { error: fault('ORDERED_ACCOUNT_NOT_READY', 503) };
      if (exhausted(account)) { held = true; continue; }
      return { account };
    }
    return { error: held ? fault('NATIVE_QUOTA_EXHAUSTED', 429) : fault('NO_AVAILABLE_ACCOUNTS', 503) };
  }
}
