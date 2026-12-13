import crypto from 'node:crypto';
import { canonicalModel, NATIVE_MODELS } from '../openai-contract.mjs';
import { fault } from './state.mjs';
import { ModelTelemetry } from './model-telemetry.mjs';

const ACCOUNT_ID = 'web-agent';
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export class WebAgentPool {
  constructor({
    settings,
    isConfigured = () => false,
    onCapacityChange = () => {},
    maxInFlight = 2,
    now = () => Date.now(),
  } = {}) {
    if (typeof settings !== 'function') throw new TypeError('settings required');
    this.settings = settings;
    this.isConfigured = isConfigured;
    this.onCapacityChange = onCapacityChange;
    this.maxInFlight = maxInFlight;
    this.now = now;
    this.inFlight = 0;
    this.requests = 0;
    this.failures = 0;
    this.lastUsedAt = null;
    this.sessions = new Map();
    this.failovers = [];
    this.allowQuotaFailover = false;
    this.allowEmptyResponseFailover = false;
    this.allowAutomaticRecovery = false;
    this.downgradeBackoffRetries = 0;
    this.requiresProfile = false;
    this.telemetry = new ModelTelemetry({ now });
  }

  routingPolicy() {
    return { mode: 'web_agent_single_credential', configuredAccountCount: this.isConfigured() ? 1 : 0 };
  }

  modelTelemetry() { return this.telemetry.snapshot(); }

  setOnCapacityChange(handler) {
    this.onCapacityChange = typeof handler === 'function' ? handler : () => {};
  }

  unavailableReason() {
    return this.isConfigured() ? 'NO_ELIGIBLE_ACCOUNTS' : 'WEB_AGENT_CREDENTIAL_REQUIRED';
  }

  #account(model = 'gemini-neon') {
    const resolved = canonicalModel(model);
    if (!NATIVE_MODELS.includes(resolved) || !this.isConfigured()) return null;
    const state = { state: 'unverified', checkedAt: null, mode: null, errorCode: null };
    return {
      id: ACCOUNT_ID,
      label: 'Gemini Web Agent',
      enabled: true,
      status: 'ready',
      authenticationStatus: 'signed_in',
      source: 'web-agent-cookie',
      inFlight: this.inFlight,
      requests: this.requests,
      failures: this.failures,
      lastUsedAt: this.lastUsedAt,
      routingAllowed: true,
      routingEligibilityByModel: Object.fromEntries(NATIVE_MODELS.map((name) => [name, true])),
      planExcludedModels: [],
      modelStates: Object.fromEntries(NATIVE_MODELS.map((name) => [name, state])),
      modelTelemetry: this.telemetry.account(ACCOUNT_ID),
      routingEligible: true,
    };
  }

  hasEligibleAccount(model = 'gemini-neon') {
    return Boolean(this.#account(model));
  }

  available(model = 'gemini-neon') {
    const account = this.#account(model);
    return account && this.inFlight < this.maxInFlight ? [account] : [];
  }

  reserveSlot(model = 'gemini-neon') {
    const resolved = canonicalModel(model);
    if (!this.available(resolved).length) return null;
    this.inFlight++;
    let adopted = false;
    let released = false;
    return {
      accountId: ACCOUNT_ID,
      model: resolved,
      adopt: () => {
        if (adopted || released) return false;
        adopted = true;
        return true;
      },
      release: () => {
        if (adopted || released) return;
        released = true;
        this.#releaseSlot();
      },
    };
  }

  #releaseSlot() {
    if (this.inFlight > 0) this.inFlight--;
    this.onCapacityChange();
  }

  #sessionTtlMs() {
    const value = this.settings()?.sessionTtlMs;
    return Number.isSafeInteger(value) && value > 0 ? value : 3600000;
  }

  #maxSessions() {
    const value = this.settings()?.maxSessions;
    return Number.isSafeInteger(value) && value > 0 ? value : 256;
  }

  #prune() {
    const now = this.now();
    const ttl = this.#sessionTtlMs();
    for (const [key, session] of this.sessions) {
      if (!session.inFlight && now - session.lastUsedAt > ttl) this.sessions.delete(key);
    }
    const max = this.#maxSessions();
    while (this.sessions.size >= max) {
      const victim = [...this.sessions].find(([, session]) => !session.inFlight);
      if (!victim) throw fault('SESSION_CAPACITY', 503);
      this.sessions.delete(victim[0]);
    }
  }

  selectionHintFor(owner, sessionId, model = 'gemini-neon') {
    if (!this.hasEligibleAccount(model) || typeof owner !== 'string' || !owner || typeof sessionId !== 'string' || !sessionId) return null;
    return this.sessions.has(`${owner}\0${sessionId}`) ? ACCOUNT_ID : null;
  }

  snapshotAccounts() {
    const account = this.#account();
    if (account) return [account];
    return [{
      id: ACCOUNT_ID,
      label: 'Gemini Web Agent',
      enabled: false,
      status: 'login_required',
      authenticationStatus: 'signed_out',
      source: 'web-agent-cookie',
      inFlight: this.inFlight,
      requests: this.requests,
      failures: this.failures,
      lastUsedAt: this.lastUsedAt,
      routingAllowed: true,
      routingEligibilityByModel: Object.fromEntries(NATIVE_MODELS.map((name) => [name, false])),
      planExcludedModels: [],
      modelStates: Object.fromEntries(NATIVE_MODELS.map((name) => [name, { state: 'unverified', checkedAt: null, mode: null, errorCode: null }])),
      modelTelemetry: this.telemetry.account(ACCOUNT_ID),
      routingEligible: false,
    }];
  }

  listSessions() {
    return [...this.sessions.values()].map((session) => ({
      id: session.id,
      accountId: ACCOUNT_ID,
      turns: session.turns,
      lastUsedAt: session.lastUsedAt,
      inFlight: session.inFlight,
      inFlightCount: session.activeRequests,
    }));
  }

  forgetAccount(id) {
    if (id !== ACCOUNT_ID) return;
    this.sessions.clear();
    this.telemetry.forgetAccount(ACCOUNT_ID);
  }

  async runTest(accountId, { model, signal }, execute) {
    if (accountId !== ACCOUNT_ID) throw fault('ACCOUNT_NOT_FOUND', 404);
    const resolved = canonicalModel(model);
    if (!NATIVE_MODELS.includes(resolved)) throw fault('UNSUPPORTED_MODEL');
    if (!this.isConfigured()) throw fault('WEB_AGENT_CREDENTIAL_REQUIRED', 503);
    if (signal?.aborted) throw fault('REQUEST_CANCELLED', 499);
    if (this.inFlight >= this.maxInFlight) throw fault('ACCOUNT_BUSY', 409);
    this.inFlight++;
    this.requests++;
    this.lastUsedAt = this.now();
    this.telemetry.start(ACCOUNT_ID, resolved, { isRetry: false });
    try {
      const result = await execute(ACCOUNT_ID, { owner: 'admin-account-test', sessionId: null, signal, failover: false, accountTest: true });
      this.telemetry.succeed(ACCOUNT_ID, resolved, result);
      return { result, accountId: ACCOUNT_ID, sessionId: crypto.randomUUID() };
    } catch (error) {
      this.failures++;
      this.telemetry.fail(ACCOUNT_ID, resolved, error);
      throw error;
    } finally {
      this.#releaseSlot();
    }
  }

  async run({ owner, sessionId, signal, model = 'gemini-neon', reservation = null }, execute) {
    const resolved = canonicalModel(model);
    if (!NATIVE_MODELS.includes(resolved)) { reservation?.release(); throw fault('UNSUPPORTED_MODEL'); }
    if (typeof owner !== 'string' || !owner) { reservation?.release(); throw fault('INVALID_OWNER', 401); }
    if (sessionId !== undefined && (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId))) {
      reservation?.release();
      throw fault('INVALID_SESSION_ID');
    }
    if (!this.isConfigured()) { reservation?.release(); throw fault('WEB_AGENT_CREDENTIAL_REQUIRED', 503); }
    if (signal?.aborted) { reservation?.release(); throw fault('REQUEST_CANCELLED', 499); }

    let claimed = false;
    if (reservation) {
      if (reservation.accountId === ACCOUNT_ID && reservation.adopt()) claimed = true;
      else reservation.release();
      reservation = null;
    }
    if (!claimed) {
      if (this.inFlight >= this.maxInFlight) throw fault('NO_AVAILABLE_ACCOUNTS', 503);
      this.inFlight++;
      claimed = true;
    }

    const responseSessionId = sessionId ?? crypto.randomUUID();
    const key = sessionId === undefined ? null : `${owner}\0${sessionId}`;
    let session = key ? this.sessions.get(key) : null;
    if (session?.inFlight) {
      if (claimed) this.#releaseSlot();
      throw fault('SESSION_BUSY', 409);
    }
    if (session && !session.inFlight && this.now() - session.lastUsedAt > this.#sessionTtlMs()) {
      this.sessions.delete(key);
      session = null;
    }
    if (!session) {
      if (key) this.#prune();
      session = { id: `ses_${crypto.randomBytes(10).toString('hex')}`, turns: 0, lastUsedAt: this.now(), inFlight: false, activeRequests: 0 };
      if (key) this.sessions.set(key, session);
    }
    session.activeRequests++;
    session.inFlight = true;
    this.requests++;
    this.lastUsedAt = this.now();
    this.telemetry.start(ACCOUNT_ID, resolved, { isRetry: false });
    try {
      const result = await execute(ACCOUNT_ID, {
        owner,
        sessionId: sessionId ?? null,
        responseSessionId,
        signal,
        failover: false,
        failoverReason: null,
        recoveryCode: null,
        recoveryReason: null,
      });
      session.turns++;
      this.telemetry.succeed(ACCOUNT_ID, resolved, result);
      return { result, accountId: ACCOUNT_ID, sessionId: responseSessionId };
    } catch (error) {
      this.failures++;
      this.telemetry.fail(ACCOUNT_ID, resolved, error);
      throw error;
    } finally {
      session.activeRequests--;
      session.inFlight = session.activeRequests > 0;
      session.lastUsedAt = this.now();
      if (key && this.sessions.get(key) === session) {
        this.sessions.delete(key);
        this.sessions.set(key, session);
      }
      if (claimed) this.#releaseSlot();
    }
  }

  close() {
    this.sessions.clear();
  }
}
