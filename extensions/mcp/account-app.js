export const ACCOUNT_APP_URI = 'ui://gemini-app/account.html';
export const ACCOUNT_APP_MIME_TYPE = 'text/html;profile=mcp-app';

export const ACCOUNT_APP_RESOURCE = Object.freeze({
  uri: ACCOUNT_APP_URI,
  name: 'Gemini App Account & Quota',
  description: 'Interactive OAuth sign-in, subscription tier, and live quota panel for mcp-gemini-app.',
  mimeType: ACCOUNT_APP_MIME_TYPE,
  _meta: {
    ui: {
      prefersBorder: false,
    },
  },
});

const ACCOUNT_APP_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Gemini App</title>
<style>
  :root {
    --bg: var(--color-background-primary, #ffffff);
    --bg-card: var(--color-background-secondary, #f6f7f9);
    --bg-subtle: var(--color-background-tertiary, #eef0f4);
    --fg: var(--color-text-primary, #17191c);
    --fg-muted: var(--color-text-secondary, #5a6270);
    --fg-faint: var(--color-text-tertiary, #7a8394);
    --border: var(--color-border-primary, #dfe3ea);
    --border-subtle: var(--color-border-secondary, #eceff4);
    --accent: var(--color-ring-primary, #2563eb);
    --ok-bg: var(--color-background-success, #e8f7ee);
    --ok-fg: var(--color-text-success, #157347);
    --warn-bg: var(--color-background-warning, #fef3c7);
    --warn-fg: var(--color-text-warning, #92400e);
    --err-bg: var(--color-background-danger, #fee2e2);
    --err-fg: var(--color-text-danger, #b91c1c);
    --info-bg: var(--color-background-info, #e0edff);
    --info-fg: var(--color-text-info, #1d4ed8);
    --font: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
    --radius: 12px;
  }
  @media (prefers-color-scheme: dark) {
    :root:not([data-theme="light"]) {
      --bg: var(--color-background-primary, #14161a);
      --bg-card: var(--color-background-secondary, #1c1f26);
      --bg-subtle: var(--color-background-tertiary, #252932);
      --fg: var(--color-text-primary, #f1f3f7);
      --fg-muted: var(--color-text-secondary, #9aa3b2);
      --fg-faint: var(--color-text-tertiary, #737c8c);
      --border: var(--color-border-primary, #2e3440);
      --border-subtle: var(--color-border-secondary, #242933);
      --accent: var(--color-ring-primary, #60a5fa);
      --ok-bg: var(--color-background-success, rgba(22, 163, 74, 0.18));
      --ok-fg: var(--color-text-success, #4ade80);
      --warn-bg: var(--color-background-warning, rgba(217, 119, 6, 0.2));
      --warn-fg: var(--color-text-warning, #fbbf24);
      --err-bg: var(--color-background-danger, rgba(220, 38, 38, 0.2));
      --err-fg: var(--color-text-danger, #f87171);
      --info-bg: var(--color-background-info, rgba(59, 130, 246, 0.2));
      --info-fg: var(--color-text-info, #93c5fd);
    }
  }
  :root[data-theme="dark"] {
    --bg: var(--color-background-primary, #14161a);
    --bg-card: var(--color-background-secondary, #1c1f26);
    --bg-subtle: var(--color-background-tertiary, #252932);
    --fg: var(--color-text-primary, #f1f3f7);
    --fg-muted: var(--color-text-secondary, #9aa3b2);
    --fg-faint: var(--color-text-tertiary, #737c8c);
    --border: var(--color-border-primary, #2e3440);
    --border-subtle: var(--color-border-secondary, #242933);
    --accent: var(--color-ring-primary, #60a5fa);
    --ok-bg: var(--color-background-success, rgba(22, 163, 74, 0.18));
    --ok-fg: var(--color-text-success, #4ade80);
    --warn-bg: var(--color-background-warning, rgba(217, 119, 6, 0.2));
    --warn-fg: var(--color-text-warning, #fbbf24);
    --err-bg: var(--color-background-danger, rgba(220, 38, 38, 0.2));
    --err-fg: var(--color-text-danger, #f87171);
    --info-bg: var(--color-background-info, rgba(59, 130, 246, 0.2));
    --info-fg: var(--color-text-info, #93c5fd);
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: var(--bg);
    color: var(--fg);
    font-family: var(--font);
    font-size: 13px;
    line-height: 1.45;
    -webkit-font-smoothing: antialiased;
  }
  .wrap {
    padding: 14px;
    max-width: 560px;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
  }
  .logo {
    width: 40px;
    height: 40px;
    object-fit: contain;
    flex-shrink: 0;
  }
  .title { font-weight: 650; font-size: 14px; letter-spacing: -0.01em; }
  .subtitle { font-size: 11.5px; color: var(--fg-muted); }
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 9px;
    border-radius: 999px;
    font-size: 11.5px;
    font-weight: 600;
    white-space: nowrap;
  }
  .pill.ok { background: var(--ok-bg); color: var(--ok-fg); }
  .pill.warn { background: var(--warn-bg); color: var(--warn-fg); }
  .pill.info { background: var(--info-bg); color: var(--info-fg); }
  .pill.muted { background: var(--bg-subtle); color: var(--fg-muted); }
  .dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
  .card {
    background: var(--bg-card);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 13px 14px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .section-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .section-title {
    font-size: 11.5px;
    font-weight: 650;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--fg-muted);
  }
  .banner {
    padding: 9px 11px;
    border-radius: 8px;
    font-size: 12px;
    line-height: 1.4;
    word-break: break-word;
  }
  .banner.err { background: var(--err-bg); color: var(--err-fg); }
  .banner.info { background: var(--info-bg); color: var(--info-fg); }
  .banner.ok { background: var(--ok-bg); color: var(--ok-fg); }
  .btn-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  button {
    appearance: none;
    border: 1px solid var(--border);
    background: var(--bg);
    color: var(--fg);
    border-radius: 8px;
    padding: 7px 12px;
    font: inherit;
    font-size: 12.5px;
    font-weight: 600;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    transition: opacity 0.12s ease, border-color 0.12s ease;
  }
  button:hover:not(:disabled) { border-color: var(--accent); }
  button:disabled { opacity: 0.55; cursor: not-allowed; }
  button.primary { background: var(--accent); border-color: var(--accent); color: #ffffff; }
  button.primary:hover:not(:disabled) { opacity: 0.92; }
  button.danger { color: var(--err-fg); border-color: transparent; background: var(--err-bg); }
  button.sm { padding: 4px 9px; font-size: 11.5px; }
  .check-row {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    font-size: 12px;
    color: var(--fg-muted);
    cursor: pointer;
  }
  .check-row input { margin-top: 2px; }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; }
  .chip {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 11px;
    padding: 3px 8px;
    border-radius: 6px;
    background: var(--bg-subtle);
    border: 1px solid var(--border-subtle);
    color: var(--fg);
  }
  .quota-list { display: flex; flex-direction: column; gap: 9px; }
  .quota-row { display: flex; flex-direction: column; gap: 4px; }
  .quota-meta {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: 8px;
    font-size: 12px;
  }
  .quota-label { font-weight: 600; }
  .quota-val { color: var(--fg-muted); font-variant-numeric: tabular-nums; font-size: 11.5px; }
  .bar-track { height: 7px; border-radius: 999px; background: var(--bg-subtle); overflow: hidden; }
  .bar-fill { height: 100%; border-radius: 999px; background: var(--ok-fg); transition: width 0.25s ease; }
  .bar-fill.warn { background: var(--warn-fg); }
  .bar-fill.err { background: var(--err-fg); }
  details { border-top: 1px solid var(--border-subtle); padding-top: 8px; }
  summary { font-size: 12px; color: var(--fg-muted); cursor: pointer; user-select: none; }
  .input-row { display: flex; gap: 6px; margin-top: 8px; }
  input[type="text"] {
    flex: 1;
    min-width: 0;
    border: 1px solid var(--border);
    background: var(--bg);
    color: var(--fg);
    border-radius: 8px;
    padding: 6px 9px;
    font: inherit;
    font-size: 12px;
  }
  input[type="text"]:focus { outline: 2px solid var(--accent); outline-offset: -1px; }
  .foot { font-size: 11px; color: var(--fg-faint); line-height: 1.45; }
  .account-identity {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 8px 10px;
    border-radius: 9px;
    background: var(--bg);
    border: 1px solid var(--border-subtle);
  }
  .account-email {
    font-size: 12.5px;
    font-weight: 650;
    color: var(--fg);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
  }
  .account-email.muted {
    font-weight: 500;
    color: var(--fg-muted);
  }
  .spinner {
    width: 13px;
    height: 13px;
    border: 2px solid var(--border);
    border-top-color: var(--accent);
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
    flex-shrink: 0;
  }
  @keyframes spin { to { transform: rotate(360deg); } }
  .feature-list { display: flex; flex-direction: column; gap: 10px; }
  .feature-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 8px 10px;
    border-radius: 9px;
    background: var(--bg);
    border: 1px solid var(--border-subtle);
  }
  .feature-info { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
  .feature-name { font-weight: 600; font-size: 12.5px; color: var(--fg); }
  .feature-desc { font-size: 11.5px; color: var(--fg-muted); line-height: 1.35; }
  .switch {
    position: relative;
    width: 38px;
    height: 22px;
    padding: 0;
    border-radius: 999px;
    border: 1px solid var(--border);
    background: var(--bg-subtle);
    cursor: pointer;
    flex-shrink: 0;
    transition: background 0.15s ease, border-color 0.15s ease;
  }
  .switch[aria-checked="true"] {
    background: var(--accent);
    border-color: var(--accent);
  }
  .switch:disabled { opacity: 0.5; cursor: not-allowed; }
  .switch-knob {
    position: absolute;
    top: 2px;
    left: 2px;
    width: 16px;
    height: 16px;
    border-radius: 50%;
    background: #ffffff;
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.25);
    transition: transform 0.15s ease;
  }
  .switch[aria-checked="true"] .switch-knob {
    transform: translateX(16px);
  }
  .models-details summary {
    cursor: pointer;
    font-size: 12px;
    font-weight: 600;
    color: var(--fg-muted);
    user-select: none;
  }
  .models-details .chips { margin-top: 8px; }
  select {
    appearance: none;
    border: 1px solid var(--border);
    background: var(--bg);
    color: var(--fg);
    border-radius: 8px;
    padding: 6px 26px 6px 10px;
    font: inherit;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    background-image: linear-gradient(45deg, transparent 50%, var(--fg-muted) 50%), linear-gradient(135deg, var(--fg-muted) 50%, transparent 50%);
    background-position: calc(100% - 14px) 50%, calc(100% - 9px) 50%;
    background-size: 5px 5px, 5px 5px;
    background-repeat: no-repeat;
  }
  select:hover:not(:disabled) { border-color: var(--accent); }
  select:focus { outline: 2px solid var(--accent); outline-offset: -1px; }
  select:disabled { opacity: 0.55; cursor: not-allowed; }
  .terms-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 8px;
    padding: 7px 10px;
    border-radius: 9px;
    background: var(--bg);
    border: 1px solid var(--border-subtle);
  }
  .terms-meta {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    font-size: 12px;
    color: var(--fg-muted);
  }
</style>
</head>
<body>
<div id="root" class="wrap"></div>
<script>
(() => {
  const PROTOCOL_VERSION = '2026-01-26';
  const AVATAR_DATA_URI = 'data:image/png;base64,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';
  const RPC_TIMEOUT_MS = 15000;
  const TERMS_RPC_TIMEOUT_MS = 35000;
  const COPIED_LABEL_MS = 1800;
  const POLL_DELAY_MS = 1500;
  const root = document.getElementById('root');

  const idPrefix = (() => {
    try {
      const buf = new Uint32Array(2);
      crypto.getRandomValues(buf);
      return buf[0].toString(36) + buf[1].toString(36) + '-';
    } catch {
      return Math.random().toString(36).slice(2, 10) + '-';
    }
  })();

  let nextId = 1;
  let snapshotSeq = 0;
  let lastServerSeq = 0;
  const pendingRpc = new Map();
  let trustedHostOrigin = null;
  let initialized = false;
  let disposed = false;
  let receivedInitialResult = false;
  let bootstrapTimer = null;
  let pollTimer = null;
  let pollInFlight = false;
  let copiedResetTimer = null;
  let resizeObserver = null;
  let activePendingFlowDomId = null;
  let activePendingFlowHasUrl = false;

  let state = {
    loading: true,
    busy: false,
    signedIn: false,
    readOnlyExternal: false,
    serverInstanceId: null,
    accountEpoch: 0,
    accountEmail: null,
    termsAccepted: false,
    termsVersion: null,
    subscriptionTier: 'unknown',
    tierLabel: 'Unknown',
    tierConfirmed: false,
    availableModels: [],
    eligibleModels: [],
    autoResolvedModel: null,
    quotaRows: [],
    quotaError: null,
    pendingLogin: null,
    features: null,
    acceptTerms: false,
    confirmTermsSnapshot: null,
    callbackInput: '',
    manualCopyFlowId: null,
    copiedFlowId: null,
    confirmLogoutSnapshot: null,
    banner: null,
  };

  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === 'class') node.className = v;
        else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
        else if (k in node && k !== 'list' && k !== 'type') node[k] = v;
        else node.setAttribute(k, v === true ? '' : String(v));
      }
    }
    for (const child of children) {
      if (child === undefined || child === null || child === false) continue;
      node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    }
    return node;
  }

  function isTrustedGoogleAuthUrl(raw) {
    if (typeof raw !== 'string' || !raw || raw.length > 4096) return false;
    try {
      const u = new URL(raw);
      return u.protocol === 'https:' && u.hostname === 'accounts.google.com' && u.pathname.startsWith('/o/oauth2/');
    } catch {
      return false;
    }
  }

  function applyHostContext(ctx) {
    if (!ctx || typeof ctx !== 'object') return;
    if (ctx.theme === 'dark' || ctx.theme === 'light') {
      document.documentElement.setAttribute('data-theme', ctx.theme);
    }
    const vars = ctx.styles && ctx.styles.variables;
    if (vars && typeof vars === 'object') {
      for (const [key, value] of Object.entries(vars)) {
        if (typeof key === 'string' && key.startsWith('--') && typeof value === 'string') {
          document.documentElement.style.setProperty(key, value);
        }
      }
    }
  }

  function postRpc(payload) {
    if (disposed) return;
    window.parent.postMessage(payload, trustedHostOrigin || '*');
  }

  function sendRequest(method, params, timeoutMs = RPC_TIMEOUT_MS) {
    if (disposed) return Promise.reject(new Error('View disposed'));
    const id = idPrefix + String(nextId++);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!pendingRpc.has(id)) return;
        pendingRpc.delete(id);
        reject(new Error('Host request timed out'));
      }, timeoutMs);
      pendingRpc.set(id, {
        resolve: (val) => { clearTimeout(timer); resolve(val); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });
      postRpc({ jsonrpc: '2.0', id, method, params: params || {} });
    });
  }

  function sendNotification(method, params) {
    postRpc({ jsonrpc: '2.0', method, params: params || {} });
  }

  function reportSize() {
    if (!initialized || disposed) return;
    const rect = document.documentElement.getBoundingClientRect();
    const height = Math.ceil(Math.max(document.body.scrollHeight, rect.height));
    const width = Math.ceil(rect.width);
    if (height > 0) {
      sendNotification('ui/notifications/size-changed', { width, height });
    }
  }

  function clearCopiedResetTimer() {
    if (copiedResetTimer) {
      clearTimeout(copiedResetTimer);
      copiedResetTimer = null;
    }
  }

  function clearManualCopyState() {
    clearCopiedResetTimer();
    state.manualCopyFlowId = null;
    state.copiedFlowId = null;
  }

  function clearPolling() {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function scheduleNextPoll() {
    clearPolling();
    if (disposed) return;
    const isPending = Boolean(state.pendingLogin && (state.pendingLogin.state === 'pending' || state.pendingLogin.state === 'finalizing'));
    if (!isPending) return;
    pollTimer = setTimeout(async () => {
      pollTimer = null;
      if (disposed || pollInFlight || state.busy) {
        scheduleNextPoll();
        return;
      }
      pollInFlight = true;
      try {
        await callTool('gemini_account_ui_action', { action: 'poll' }, { silent: true });
      } catch {
        // Retry on next cycle while still pending.
      } finally {
        pollInFlight = false;
        scheduleNextPoll();
      }
    }, POLL_DELAY_MS);
  }

  function teardown() {
    if (disposed) return;
    disposed = true;
    clearPolling();
    clearCopiedResetTimer();
    if (bootstrapTimer) {
      clearTimeout(bootstrapTimer);
      bootstrapTimer = null;
    }
    if (resizeObserver) {
      try { resizeObserver.disconnect(); } catch {}
      resizeObserver = null;
    }
    for (const waiter of pendingRpc.values()) {
      try { waiter.reject(new Error('View closed')); } catch {}
    }
    pendingRpc.clear();
  }

  function applyStructured(data, seq) {
    if (disposed || !data || typeof data !== 'object') return;
    const incomingServerId = typeof data.serverInstanceId === 'string' && data.serverInstanceId ? data.serverInstanceId : null;
    if (typeof data.stateSeq === 'number') {
      if (incomingServerId && state.serverInstanceId && incomingServerId !== state.serverInstanceId) {
        lastServerSeq = 0;
      }
      if (data.stateSeq < lastServerSeq) return;
      lastServerSeq = data.stateSeq;
    } else {
      if (seq !== undefined && seq < snapshotSeq) return;
      if (seq !== undefined) snapshotSeq = seq;
    }

    const prevFlowId = state.pendingLogin && state.pendingLogin.flowId;
    const prevFlowState = state.pendingLogin && state.pendingLogin.state;
    const prevEpoch = state.accountEpoch;
    const prevServerId = state.serverInstanceId;
    const wasPending = prevFlowState === 'pending' || prevFlowState === 'finalizing';
    const wasSignedIn = state.signedIn;

    state.loading = false;
    if (typeof data.signedIn === 'boolean') state.signedIn = data.signedIn;
    if (typeof data.readOnlyExternal === 'boolean') state.readOnlyExternal = data.readOnlyExternal;
    if (incomingServerId) state.serverInstanceId = incomingServerId;
    if (typeof data.accountEpoch === 'number') state.accountEpoch = data.accountEpoch;
    if ('accountEmail' in data) state.accountEmail = typeof data.accountEmail === 'string' && data.accountEmail ? data.accountEmail : null;
    if (typeof data.termsAccepted === 'boolean') state.termsAccepted = data.termsAccepted;
    if ('termsVersion' in data) state.termsVersion = typeof data.termsVersion === 'number' ? data.termsVersion : null;
    if (typeof data.subscriptionTier === 'string') state.subscriptionTier = data.subscriptionTier;
    if (typeof data.tierLabel === 'string') state.tierLabel = data.tierLabel;
    if (typeof data.tierConfirmed === 'boolean') state.tierConfirmed = data.tierConfirmed;
    if (Array.isArray(data.availableModels)) state.availableModels = data.availableModels;
    if (Array.isArray(data.eligibleModels)) state.eligibleModels = data.eligibleModels;
    if ('autoResolvedModel' in data) state.autoResolvedModel = typeof data.autoResolvedModel === 'string' && data.autoResolvedModel ? data.autoResolvedModel : null;

    const serverSwitched = Boolean(state.serverInstanceId && prevServerId && state.serverInstanceId !== prevServerId);
    const epochChanged = state.accountEpoch !== prevEpoch || serverSwitched;
    if (!state.signedIn || epochChanged) {
      state.quotaRows = [];
      state.quotaError = null;
      state.confirmTermsSnapshot = null;
      state.confirmLogoutSnapshot = null;
    }
    if (data.quotaIncluded === true) {
      state.quotaRows = Array.isArray(data.quotaRows) ? data.quotaRows : [];
      state.quotaError = data.quotaError || null;
    } else if (data.quotaIncluded === undefined) {
      if (Array.isArray(data.quotaRows) && data.quotaRows.length > 0) state.quotaRows = data.quotaRows;
      if ('quotaError' in data && data.quotaError) state.quotaError = data.quotaError;
    }
    if ('pendingLogin' in data) state.pendingLogin = data.pendingLogin || null;
    if (data.features && typeof data.features === 'object') state.features = data.features;

    const nextFlowId = state.pendingLogin && state.pendingLogin.flowId;
    const nextPending = Boolean(state.pendingLogin && (state.pendingLogin.state === 'pending' || state.pendingLogin.state === 'finalizing'));
    const nextFlowHasUrl = Boolean(nextPending && isTrustedGoogleAuthUrl(state.pendingLogin.authorizationUrl || ''));

    const nextFlowState = state.pendingLogin && state.pendingLogin.state;
    if (!nextPending || nextFlowId !== prevFlowId) {
      state.callbackInput = '';
      state.acceptTerms = false;
      clearManualCopyState();
    } else if (nextFlowState === 'finalizing') {
      clearManualCopyState();
    }
    if (!state.signedIn) {
      state.accountEmail = null;
      state.termsAccepted = false;
      state.termsVersion = null;
      state.confirmTermsSnapshot = null;
      state.confirmLogoutSnapshot = null;
    }
    if (state.termsAccepted) {
      state.confirmTermsSnapshot = null;
    }

    if (data.errorMessage) {
      state.banner = { kind: 'err', text: String(data.errorMessage) };
    } else if (data.notice) {
      state.banner = { kind: data.noticeKind || 'info', text: String(data.notice) };
    } else if (wasPending && !nextPending && state.signedIn) {
      state.banner = {
        kind: 'ok',
        text: state.accountEmail ? 'Signed in as ' + state.accountEmail + '.' : 'Signed in to Google Gemini.',
      };
    }

    const samePendingFlow =
      nextPending &&
      activePendingFlowDomId !== null &&
      activePendingFlowDomId === nextFlowId &&
      prevFlowState === (state.pendingLogin && state.pendingLogin.state) &&
      activePendingFlowHasUrl === nextFlowHasUrl;

    if (!samePendingFlow) {
      render();
    } else {
      updateBannerOnly();
    }

    scheduleNextPoll();

    const accountChanged = state.signedIn && (!wasSignedIn || epochChanged);
    if (wasPending && accountChanged && !state.quotaRows.length) {
      callTool('gemini_account_ui_action', { action: 'refresh_quota' }, { silent: true }).catch(() => {});
    }
  }

  async function callTool(name, args, { silent = false, timeoutMs = RPC_TIMEOUT_MS } = {}) {
    const reqSeq = ++snapshotSeq;
    if (!silent) {
      state.busy = true;
      state.banner = null;
      render();
    }
    try {
      const res = await sendRequest('tools/call', { name, arguments: args || {} }, timeoutMs);
      if (disposed) return res;
      if (res && res.structuredContent) {
        applyStructured(res.structuredContent, reqSeq);
      } else if (res && res.isError) {
        state.loading = false;
        const text = (res.content && res.content[0] && res.content[0].text) || 'Operation failed';
        state.banner = { kind: 'err', text };
        render();
      } else if (state.loading) {
        state.loading = false;
        render();
      }
      return res;
    } catch (err) {
      if (!disposed) {
        state.loading = false;
        if (!silent) {
          state.banner = { kind: 'err', text: (err && err.message) || 'Request failed' };
          render();
        } else if (state.loading) {
          render();
        }
      }
      throw err;
    } finally {
      if (!silent && !disposed) {
        state.busy = false;
        render();
      }
    }
  }

  async function openExternalUrl(url) {
    if (!isTrustedGoogleAuthUrl(url)) {
      state.banner = { kind: 'err', text: 'Refused to open an untrusted sign-in URL.' };
      render();
      return;
    }
    try {
      const res = await sendRequest('ui/open-link', { url });
      if (res && res.isError) {
        state.banner = { kind: 'info', text: 'Browser did not auto-open. Click "Copy Link" below and open it in your browser.' };
        render();
      }
    } catch {
      state.banner = { kind: 'info', text: 'Browser did not auto-open. Click "Copy Link" below and open it in your browser.' };
      render();
    }
  }

  async function onSignIn() {
    const acceptTerms = state.acceptTerms === true;
    state.acceptTerms = false;
    clearManualCopyState();
    // Do not auto-launch the OS default browser; let the user choose
    // "Open Google Sign-In" or "Copy Link" on the pending sign-in card (#32).
    await callTool('gemini_account_ui_action', { action: 'login', accept_terms: acceptTerms });
  }

  function copyWithExecCommand(text) {
    if (typeof document.execCommand !== 'function' || !document.body) return false;
    const prevFocus = document.activeElement;
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '-9999px';
    area.style.left = '-9999px';
    area.style.opacity = '0';
    document.body.appendChild(area);
    let copied = false;
    try {
      area.focus();
      area.select();
      if (typeof area.setSelectionRange === 'function') {
        area.setSelectionRange(0, text.length);
      }
      copied = document.execCommand('copy') === true;
    } catch {
      copied = false;
    } finally {
      try { area.remove(); } catch {}
      try {
        if (prevFocus && typeof prevFocus.focus === 'function') prevFocus.focus();
      } catch {}
    }
    return copied;
  }

  function createManualCopyBlock(safeAuthUrl) {
    const manualInput = el('input', {
      type: 'text',
      readonly: true,
      value: safeAuthUrl,
      'data-role': 'manual-copy-url',
      'aria-label': 'Google sign-in URL',
      onfocus: (e) => {
        try { e.target.select(); } catch {}
      },
      onclick: (e) => {
        try { e.target.select(); } catch {}
      },
    });
    return el('div', { class: 'input-row', 'data-role': 'manual-copy-wrap' }, manualInput);
  }

  async function onCopySignInUrl(safeAuthUrl, flowId) {
    if (!isTrustedGoogleAuthUrl(safeAuthUrl)) {
      state.banner = { kind: 'err', text: 'Refused to copy an untrusted sign-in URL.' };
      updateBannerOnly();
      return;
    }
    let copied = false;
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(safeAuthUrl);
        copied = true;
      } catch {
        copied = false;
      }
    }
    if (!copied) {
      copied = copyWithExecCommand(safeAuthUrl);
    }
    if (disposed) return;
    const currentFlowId = state.pendingLogin && state.pendingLogin.flowId;
    if (!currentFlowId || currentFlowId !== flowId || state.pendingLogin.state === 'finalizing') return;

    const btn = root.querySelector('[data-role="copy-link-btn"]');
    if (copied) {
      state.manualCopyFlowId = null;
      const existingManual = root.querySelector('[data-role="manual-copy-wrap"]');
      if (existingManual) existingManual.remove();
      state.copiedFlowId = flowId;
      if (btn) btn.textContent = 'Copied';
      clearCopiedResetTimer();
      copiedResetTimer = setTimeout(() => {
        copiedResetTimer = null;
        if (disposed) return;
        if (state.copiedFlowId === flowId) state.copiedFlowId = null;
        const activeBtn = root.querySelector('[data-role="copy-link-btn"]');
        if (activeBtn) activeBtn.textContent = 'Copy Link';
      }, COPIED_LABEL_MS);
      state.banner = { kind: 'ok', text: 'Sign-in URL copied to clipboard.' };
      updateBannerOnly();
      return;
    }

    state.copiedFlowId = null;
    if (btn) btn.textContent = 'Copy Link';
    state.manualCopyFlowId = flowId;
    state.banner = { kind: 'info', text: 'Clipboard access is blocked here. Select and copy the sign-in URL below.' };
    const card = root.querySelector('[data-role="pending-login-card"]');
    if (card && !card.querySelector('[data-role="manual-copy-wrap"]')) {
      const manualBlock = createManualCopyBlock(safeAuthUrl);
      const detailsNode = card.querySelector('details');
      if (detailsNode) card.insertBefore(manualBlock, detailsNode);
      else card.appendChild(manualBlock);
      const inputEl = manualBlock.querySelector('[data-role="manual-copy-url"]');
      try {
        inputEl && inputEl.focus();
        inputEl && inputEl.select();
      } catch {}
    }
    updateBannerOnly();
  }

  async function onSubmitCallback() {
    const val = (state.callbackInput || '').trim();
    if (!val || state.busy) return;
    const flowId = state.pendingLogin && state.pendingLogin.flowId;
    const res = await callTool('gemini_account_ui_action', {
      action: 'complete_callback',
      ...(flowId ? { flow_id: flowId } : {}),
      callback_url: val,
    });
    if (res && res.structuredContent && res.structuredContent.signedIn) {
      state.callbackInput = '';
      render();
    }
  }

  async function onCancelLogin() {
    const flowId = state.pendingLogin && state.pendingLogin.flowId;
    state.acceptTerms = false;
    state.callbackInput = '';
    clearManualCopyState();
    await callTool('gemini_account_ui_action', { action: 'cancel_login', ...(flowId ? { flow_id: flowId } : {}) });
  }

  function snapshotMatchesCurrent(snap) {
    if (!snap || !state.signedIn) return false;
    if (snap.accountEpoch !== state.accountEpoch) return false;
    if (snap.serverInstanceId && state.serverInstanceId && snap.serverInstanceId !== state.serverInstanceId) return false;
    return true;
  }

  async function onLogout() {
    if (state.busy) return;
    if (!snapshotMatchesCurrent(state.confirmLogoutSnapshot)) {
      state.confirmLogoutSnapshot = {
        accountEpoch: state.accountEpoch,
        serverInstanceId: state.serverInstanceId,
      };
      state.confirmTermsSnapshot = null;
      render();
      return;
    }
    const snap = state.confirmLogoutSnapshot;
    state.confirmLogoutSnapshot = null;
    await callTool('gemini_account_ui_action', {
      action: 'logout',
      expected_account_epoch: snap.accountEpoch,
      ...(snap.serverInstanceId ? { expected_server_instance_id: snap.serverInstanceId } : {}),
    });
  }

  async function onAcceptTerms() {
    if (state.busy) return;
    if (!snapshotMatchesCurrent(state.confirmTermsSnapshot)) {
      state.confirmTermsSnapshot = {
        accountEpoch: state.accountEpoch,
        serverInstanceId: state.serverInstanceId,
      };
      state.confirmLogoutSnapshot = null;
      render();
      return;
    }
    const snap = state.confirmTermsSnapshot;
    state.confirmTermsSnapshot = null;
    try {
      await callTool(
        'gemini_account_ui_action',
        {
          action: 'accept_terms',
          confirmed: true,
          expected_account_epoch: snap.accountEpoch,
          ...(snap.serverInstanceId ? { expected_server_instance_id: snap.serverInstanceId } : {}),
        },
        { timeoutMs: TERMS_RPC_TIMEOUT_MS },
      );
    } catch {
      // Re-sync account state so any receipt saved before a host RPC timeout is reflected cleanly.
      callTool('gemini_account_ui_action', { action: 'poll' }, { silent: true }).catch(() => {});
    }
  }

  async function onToggleFeature(featureId, nextEnabled) {
    if (state.busy) return;
    await callTool('gemini_account_ui_action', {
      action: 'set_feature',
      feature: featureId,
      enabled: Boolean(nextEnabled),
    });
  }

  async function onSetDefaultModel(modelId) {
    if (state.busy || !modelId) return;
    await callTool('gemini_account_ui_action', {
      action: 'set_default_model',
      model: String(modelId),
    });
  }

  async function onResetFeatures() {
    if (state.busy) return;
    await callTool('gemini_account_ui_action', { action: 'reset_features' });
  }

  function renderWorkerCard() {
    const features = state.features;
    if (!features) return null;
    const savedDefault = typeof features.defaultModel === 'string' && features.defaultModel ? features.defaultModel : 'auto';
    const eligible = state.signedIn && state.tierConfirmed && state.eligibleModels.length
      ? state.eligibleModels
      : state.availableModels;
    const autoResolved = state.signedIn && state.tierConfirmed ? state.autoResolvedModel : null;
    const autoLabel = autoResolved ? 'Auto (by plan: ' + autoResolved + ')' : 'Auto (by plan)';
    const savedUnavailable = savedDefault !== 'auto' && eligible.indexOf(savedDefault) === -1;

    const optionSpecs = [{ value: 'auto', label: autoLabel }];
    if (savedUnavailable) {
      optionSpecs.push({ value: savedDefault, label: savedDefault + ' (unavailable on this plan)' });
    }
    for (const id of eligible) {
      optionSpecs.push({ value: id, label: id });
    }

    const selectEl = el(
      'select',
      {
        'aria-label': 'Worker subagent default model',
        'data-role': 'worker-default-model',
        disabled: state.busy || Boolean(features.corrupt),
        onchange: (e) => onSetDefaultModel(e.target.value),
      },
      ...optionSpecs.map((opt) =>
        el('option', { value: opt.value, selected: opt.value === savedDefault }, opt.label),
      ),
    );
    selectEl.value = savedDefault;

    return el('div', { class: 'card' },
      el('div', { class: 'section-head' },
        el('span', { class: 'section-title' }, 'Worker Subagent'),
        el('span', { class: 'subtitle' }, 'gemini-app-worker'),
      ),
      el('div', { class: 'feature-row' },
        el('div', { class: 'feature-info' },
          el('div', { class: 'feature-name' }, 'Default model'),
          el('div', { class: 'feature-desc' }, 'Used when gemini-app-worker runs without an explicit model.'),
        ),
        selectEl,
      ),
      savedUnavailable && autoResolved
        ? el('div', { class: 'subtitle' }, 'Saved model "' + savedDefault + '" is unavailable on ' + (state.tierLabel || 'this plan') + '; currently falling back to ' + autoResolved + '.')
        : null,
    );
  }

  function renderFeaturesCard() {
    const features = state.features;
    if (!features || !Array.isArray(features.items)) return null;
    const toggleItems = features.items.filter((item) => item && item.id !== 'worker');
    if (!toggleItems.length) return null;
    const rows = toggleItems.map((item) => {
      const checked = Boolean(item.enabled);
      const toggle = el('button', {
        type: 'button',
        class: 'switch',
        role: 'switch',
        'aria-checked': checked ? 'true' : 'false',
        'aria-label': String(item.label || item.id),
        disabled: state.busy || Boolean(features.corrupt),
        onclick: () => onToggleFeature(item.id, !checked),
      }, el('span', { class: 'switch-knob' }));
      return el('div', { class: 'feature-row', 'data-feature': String(item.id) },
        el('div', { class: 'feature-info' },
          el('div', { class: 'feature-name' }, String(item.label || item.id)),
          el('div', { class: 'feature-desc' }, String(item.description || '')),
        ),
        toggle,
      );
    });
    return el('div', { class: 'card' },
      el('div', { class: 'section-head' },
        el('span', { class: 'section-title' }, 'Tool Routing'),
        features.profile && features.profile !== 'default'
          ? el('span', { class: 'subtitle' }, 'profile: ' + String(features.profile))
          : null,
      ),
      features.corrupt
        ? el('div', { class: 'banner err' },
            String(features.errorMessage || 'Settings file is unreadable. Reset settings to restore defaults.'),
            el('div', { class: 'btn-row', style: 'margin-top:8px' },
              el('button', { type: 'button', class: 'primary sm', disabled: state.busy, onclick: onResetFeatures }, 'Reset Settings'),
            ),
          )
        : null,
      el('div', { class: 'feature-list' }, ...rows),
      el('div', { class: 'subtitle' }, 'When ON, ask Antigravity normally to generate images, music, or videos, search the web, or summarize YouTube links; it routes through your Gemini App quota automatically. Turn OFF to use built-in tools.'),
    );
  }

  function renderQuotaRow(row) {
    const hasPct = typeof row.remainingPercent === 'number' && Number.isFinite(row.remainingPercent);
    const pct = hasPct ? Math.max(0, Math.min(100, Math.round(row.remainingPercent))) : null;
    const fillClass = pct === null ? '' : pct <= 15 ? 'err' : pct <= 35 ? 'warn' : '';
    const rightParts = [];
    if (pct !== null) rightParts.push(pct + '% left');
    else if (row.valueText) rightParts.push(String(row.valueText));
    if (row.resetText) rightParts.push('resets ' + String(row.resetText));
    let track = null;
    if (pct !== null) {
      const fill = el('div', { class: 'bar-fill ' + fillClass });
      fill.style.width = pct + '%';
      track = el('div', { class: 'bar-track' }, fill);
    }
    return el('div', { class: 'quota-row' },
      el('div', { class: 'quota-meta' },
        el('span', { class: 'quota-label' }, String(row.label || 'Usage window')),
        el('span', { class: 'quota-val' }, rightParts.join(' · ') || 'Available'),
      ),
      track,
    );
  }

  function updateBannerOnly() {
    const existing = root.querySelector('[data-role="banner"]');
    if (state.banner) {
      const node = el('div', { class: 'banner ' + state.banner.kind, 'data-role': 'banner' }, state.banner.text);
      if (existing) existing.replaceWith(node);
      else if (root.children.length > 1) root.insertBefore(node, root.children[1]);
      else root.appendChild(node);
    } else if (existing) {
      existing.remove();
    }
    reportSize();
  }

  function render() {
    root.textContent = '';
    const isPending = Boolean(state.pendingLogin && (state.pendingLogin.state === 'pending' || state.pendingLogin.state === 'finalizing'));
    activePendingFlowDomId = isPending ? (state.pendingLogin.flowId || null) : null;
    activePendingFlowHasUrl = Boolean(isPending && isTrustedGoogleAuthUrl(state.pendingLogin.authorizationUrl || ''));

    const pillClass = isPending ? 'info' : state.signedIn ? 'ok' : 'muted';
    const pillText = isPending
      ? (state.pendingLogin.state === 'finalizing' ? 'Finishing sign-in…' : 'Signing in…')
      : state.signedIn
        ? (state.tierLabel && state.tierLabel !== 'Unknown' ? state.tierLabel : 'Signed in')
        : 'Not signed in';

    root.appendChild(
      el('div', { class: 'header' },
        el('div', { class: 'brand' },
          el('img', { class: 'logo', src: AVATAR_DATA_URI, alt: 'Gemini App' }),
          el('div', null,
            el('div', { class: 'title' }, 'Gemini App'),
            el('div', { class: 'subtitle' }, 'OAuth HTTP/2 · Separate Gemini App quota'),
          ),
        ),
        el('span', { class: 'pill ' + pillClass }, el('span', { class: 'dot' }), pillText),
      ),
    );

    if (state.banner) {
      root.appendChild(el('div', { class: 'banner ' + state.banner.kind, 'data-role': 'banner' }, state.banner.text));
    }

    if (state.loading) {
      root.appendChild(
        el('div', { class: 'card' },
          el('div', { class: 'btn-row' }, el('span', { class: 'spinner' }), el('span', null, 'Checking Gemini App account status…')),
        ),
      );
      reportSize();
      return;
    }

    if (isPending) {
      const flowId = state.pendingLogin.flowId || '';
      const rawUrl = state.pendingLogin.authorizationUrl || '';
      const safeAuthUrl = isTrustedGoogleAuthUrl(rawUrl) ? rawUrl : '';
      const isFinalizing = state.pendingLogin.state === 'finalizing';
      const showCopiedLabel = !isFinalizing && Boolean(flowId) && state.copiedFlowId === flowId;
      const showManualCopy = !isFinalizing && Boolean(safeAuthUrl) && Boolean(flowId) && state.manualCopyFlowId === flowId;
      const copyBtn = el('button', {
        type: 'button',
        'data-role': 'copy-link-btn',
        disabled: !safeAuthUrl || isFinalizing,
        onclick: () => onCopySignInUrl(safeAuthUrl, flowId),
      }, showCopiedLabel ? 'Copied' : 'Copy Link');

      const callbackInput = el('input', {
        type: 'text',
        placeholder: 'http://localhost:.../callback?state=...&code=...',
        value: state.callbackInput,
        oninput: (e) => { state.callbackInput = e.target.value; },
        onkeydown: (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            onSubmitCallback();
          }
        },
      });

      root.appendChild(
        el('div', { class: 'card', 'data-role': 'pending-login-card' },
          el('div', { class: 'btn-row' },
            el('span', { class: 'spinner' }),
            el('strong', null, isFinalizing ? 'Exchanging scoped Gemini token…' : 'Choose how to open Google sign-in'),
          ),
          el('div', { class: 'subtitle' }, isFinalizing
            ? 'Almost done. Verifying subscription tier and saving local credentials.'
            : 'Open in your default browser or copy the link to paste into another browser profile. This panel updates automatically once sign-in completes.'),
          el('div', { class: 'btn-row' },
            el('button', { type: 'button', class: 'primary', disabled: state.busy || !safeAuthUrl || isFinalizing, onclick: () => openExternalUrl(safeAuthUrl) }, 'Open Google Sign-In'),
            copyBtn,
            el('button', { type: 'button', disabled: state.busy, onclick: onCancelLogin }, 'Cancel'),
          ),
          showManualCopy ? createManualCopyBlock(safeAuthUrl) : null,
          !isFinalizing
            ? el('details', null,
                el('summary', null, 'Headless / SSH? Paste localhost redirect URL'),
                el('div', { class: 'input-row' },
                  callbackInput,
                  el('button', { type: 'button', class: 'primary sm', disabled: state.busy, onclick: onSubmitCallback }, 'Submit'),
                ),
              )
            : null,
        ),
      );
    } else if (!state.signedIn) {
      root.appendChild(
        el('div', { class: 'card' },
          el('div', null, 'Sign in with your Google account to use Gemini App quota (Neon, Carbon, Hydrogen, Google Search, Nano Banana image generation, and YouTube analysis) from Antigravity.'),
          el('label', { class: 'check-row' },
            el('input', {
              type: 'checkbox',
              checked: state.acceptTerms,
              onchange: (e) => { state.acceptTerms = Boolean(e.target.checked); },
            }),
            el('span', null, 'Accept Gemini ToS (off: sign in only; you can accept later from the Account card or the official Gemini App).'),
          ),
          el('div', { class: 'btn-row' },
            el('button', { type: 'button', class: 'primary', disabled: state.busy, onclick: onSignIn }, state.busy ? 'Starting…' : 'Sign in with Google'),
          ),
        ),
      );
      const featuresCard = renderFeaturesCard();
      if (featuresCard) root.appendChild(featuresCard);
      const workerCard = renderWorkerCard();
      if (workerCard) root.appendChild(workerCard);
    } else {
      const modelsSection = state.eligibleModels.length
        ? el('details', { class: 'models-details' },
            el('summary', null, 'Available models (' + state.eligibleModels.length + ')'),
            el('div', { class: 'chips' }, ...state.eligibleModels.map((m) => el('span', { class: 'chip' }, String(m)))),
          )
        : el('div', { class: 'subtitle' }, 'Subscription tier not yet confirmed. Click Refresh to detect eligible models.');

      const quotaContent = state.quotaRows.length
        ? el('div', { class: 'quota-list' }, ...state.quotaRows.map(renderQuotaRow))
        : el('div', { class: 'subtitle' }, state.quotaError || 'Click Refresh to fetch live Google Gemini rolling usage windows.');

      const confirmingLogout = snapshotMatchesCurrent(state.confirmLogoutSnapshot);
      const confirmingTerms = snapshotMatchesCurrent(state.confirmTermsSnapshot);

      const accountActions = state.readOnlyExternal
        ? el('div', { class: 'banner info' }, 'Using a read-only external auth file (GEMINI_MCP_AUTH_PATH). Sign-in and sign-out are managed externally.')
        : el('div', { class: 'btn-row' },
            el('button', { type: 'button', class: 'danger sm', disabled: state.busy, onclick: onLogout }, confirmingLogout ? 'Confirm Sign Out' : 'Sign Out'),
            confirmingLogout
              ? el('button', { type: 'button', class: 'sm', onclick: () => { state.confirmLogoutSnapshot = null; render(); } }, 'Keep Signed In')
              : null,
          );

      const termsRow = state.termsAccepted
        ? el('div', { class: 'terms-row', 'data-role': 'terms-status' },
            el('span', { class: 'terms-meta' },
              el('span', null, 'Gemini terms'),
              el(
                'span',
                { class: 'pill ok' },
                state.termsVersion ? 'Acceptance recorded (v' + state.termsVersion + ')' : 'Acceptance recorded',
              ),
            ),
          )
        : el('details', { class: 'terms-details', 'data-role': 'terms-status', ...(confirmingTerms ? { open: true } : {}) },
            el('summary', null, 'Troubleshooting & Gemini Terms (optional)'),
            el('div', { class: 'subtitle', style: 'margin-top:6px' }, 'If Gemini already works with this account, no action is needed. Local acceptance record unavailable (not confirmed locally).'),
            el('div', { class: 'btn-row', style: 'margin-top:8px' },
              el('button', {
                type: 'button',
                class: confirmingTerms ? 'primary sm' : 'sm',
                disabled: state.busy,
                onclick: onAcceptTerms,
              }, confirmingTerms ? 'I agree · accept terms' : 'Accept terms'),
              confirmingTerms
                ? el('button', {
                    type: 'button',
                    class: 'sm',
                    disabled: state.busy,
                    onclick: () => { state.confirmTermsSnapshot = null; render(); },
                  }, 'Cancel')
                : null,
            ),
          );

      const identityRow = el('div', { class: 'account-identity' },
        el(
          'span',
          {
            class: state.accountEmail ? 'account-email' : 'account-email muted',
            'data-role': 'account-email',
            title: state.accountEmail || '',
          },
          state.accountEmail || 'Signed in (email unavailable)',
        ),
        el('span', { class: 'subtitle' }, state.tierConfirmed ? state.tierLabel : 'Unconfirmed tier'),
      );

      root.appendChild(
        el('div', { class: 'card' },
          el('div', { class: 'section-head' },
            el('span', { class: 'section-title' }, 'Account'),
            state.readOnlyExternal ? el('span', { class: 'subtitle' }, 'External auth') : null,
          ),
          identityRow,
          termsRow,
          accountActions,
        ),
      );

      const featuresCard = renderFeaturesCard();
      if (featuresCard) root.appendChild(featuresCard);
      const workerCard = renderWorkerCard();
      if (workerCard) root.appendChild(workerCard);

      root.appendChild(
        el('div', { class: 'card' },
          el('div', { class: 'section-head' },
            el('span', { class: 'section-title' }, 'Usage & Models'),
            el('button', {
              type: 'button',
              class: 'sm',
              disabled: state.busy,
              onclick: () => callTool('gemini_account_ui_action', { action: 'refresh_quota' }),
            }, state.busy ? 'Refreshing…' : 'Refresh'),
          ),
          quotaContent,
          modelsSection,
        ),
      );
    }

    root.appendChild(
      el('div', { class: 'foot' }, 'Official Google OAuth + native HTTP/2. Zero browser cookies or Keychain scraping. Unofficial interoperability tool.'),
    );
    reportSize();
  }

  // Register host message listener BEFORE sending ui/initialize so no notification is missed.
  window.addEventListener('message', (event) => {
    if (disposed) return;
    if (event.source !== window.parent) return;
    if (trustedHostOrigin && event.origin && event.origin !== trustedHostOrigin) return;
    const msg = event.data;
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return;
    if (!trustedHostOrigin && event.origin && event.origin !== 'null') {
      trustedHostOrigin = event.origin;
    }

    if (Object.prototype.hasOwnProperty.call(msg, 'id') && !msg.method) {
      const waiter = pendingRpc.get(msg.id);
      if (!waiter) return;
      pendingRpc.delete(msg.id);
      if (msg.error) waiter.reject(new Error((msg.error && msg.error.message) || 'Host RPC error'));
      else waiter.resolve(msg.result);
      return;
    }
    if (msg.method === 'ping' && Object.prototype.hasOwnProperty.call(msg, 'id')) {
      postRpc({ jsonrpc: '2.0', id: msg.id, result: {} });
      return;
    }
    if (msg.method === 'ui/resource-teardown' && Object.prototype.hasOwnProperty.call(msg, 'id')) {
      postRpc({ jsonrpc: '2.0', id: msg.id, result: {} });
      teardown();
      return;
    }
    if (msg.method === 'ui/notifications/host-context-changed') {
      applyHostContext(msg.params);
      return;
    }
    if (msg.method === 'ui/notifications/tool-input') {
      state.loading = true;
      render();
      return;
    }
    if (msg.method === 'ui/notifications/tool-result') {
      receivedInitialResult = true;
      const params = msg.params;
      if (params && params.structuredContent && typeof params.structuredContent === 'object') {
        applyStructured(params.structuredContent, ++snapshotSeq);
      } else if (params && params.isError) {
        state.loading = false;
        const text = (params.content && params.content[0] && params.content[0].text) || 'Operation failed';
        state.banner = { kind: 'err', text };
        render();
      } else {
        state.loading = false;
        render();
      }
      return;
    }
    if (msg.method === 'ui/notifications/tool-cancelled') {
      state.loading = false;
      state.busy = false;
      state.banner = { kind: 'info', text: 'Operation was cancelled.' };
      render();
    }
  });

  window.addEventListener('pagehide', teardown);

  if (typeof ResizeObserver === 'function') {
    resizeObserver = new ResizeObserver(() => reportSize());
    resizeObserver.observe(document.documentElement);
  }

  render();

  sendRequest('ui/initialize', {
    appInfo: { name: 'gemini-app-account', version: '1.0.0' },
    appCapabilities: {},
    protocolVersion: PROTOCOL_VERSION,
  })
    .then((res) => {
      if (disposed) return;
      initialized = true;
      if (res && res.hostContext) applyHostContext(res.hostContext);
      sendNotification('ui/notifications/initialized', {});
      reportSize();
      bootstrapTimer = setTimeout(() => {
        bootstrapTimer = null;
        if (!disposed && !receivedInitialResult) {
          callTool('gemini_account', { action: 'status', refresh_quota: true }, { silent: true }).catch((err) => {
            if (disposed) return;
            state.loading = false;
            state.banner = { kind: 'err', text: (err && err.message) || 'Could not load account status.' };
            render();
          });
        }
      }, 150);
    })
    .catch((err) => {
      if (disposed) return;
      state.loading = false;
      state.banner = { kind: 'err', text: 'Failed to connect to host: ' + ((err && err.message) || 'unknown error') };
      render();
    });
})();
</script>
</body>
</html>
`;

export function renderAccountAppHtml() {
  return ACCOUNT_APP_HTML;
}
