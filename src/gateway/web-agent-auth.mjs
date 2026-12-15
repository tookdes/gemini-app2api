import crypto from 'node:crypto';
import { fetchWithProxy } from './outbound-proxy.mjs';
import { protocolError } from '../tool-protocol.mjs';

// Gemini Desktop uses this scoped credential exchange to turn its saved OAuth refresh token into a browser sign-in URL.
// The flow is mirrored from the MIT-licensed gemini-desktop-linux compatibility implementation.
const EXCHANGE_URL = 'https://accounts.google.com/webcredential/scopedCredentialExchange';
const EXCHANGE_UA = 'GeminiDesktop/1.150.3.1601';
const WEB_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';
const MAX_REDIRECTS = 12;
const REFRESH_MARGIN_MS = 5 * 60_000;
const EXCHANGE_MAX_BYTES = 1024 * 1024;

// This client is only used after validating the Google destination; ordinary
// gateway fetches keep their native dispatcher and process-wide header limits.
const webAgentFetch = (url, init) => fetchWithProxy(url, init, { boundedDirect: true });

function fail(code, status = 502) {
  throw protocolError(code, status);
}

function transportFailure(error, phase = 'open', status = null, receivedBytes = 0) {
  if (error?.code && /^(?:NATIVE|WEB_AGENT|ACCOUNT)_[A-Z0-9_]+$/.test(String(error.code))) throw error;
  const causeCode = error?.code ?? error?.cause?.code ?? '';
  const message = typeof error?.message === 'string' ? error.message : '';
  const detail = [causeCode, message].filter(Boolean).join(': ').slice(0, 2048);
  const wrapped = protocolError('NATIVE_CONNECTION_FAILED', 503);
  wrapped.providerMode = 'web-agent';
  wrapped.nativeEvidence = {
    phase,
    upstreamHttpStatus: status,
    receivedBytes,
    wireEnded: false,
    modelCompleted: false,
    upstreamMessage: phase === 'read'
      ? 'Web Agent upstream response interrupted'
      : detail || 'Web Agent outbound request failed',
  };
  throw wrapped;
}

// Bound actual incoming bytes, not the size of a fully buffered response.
// Exiting the async iterator early cancels the stream, including a CONNECT body.
export async function readWebAgentText(response, limit = 8 * 1024 * 1024, signal) {
  if (!response.body) return '';
  const decoder = new TextDecoder();
  let receivedBytes = 0;
  let text = '';
  try {
    for await (const chunk of response.body) {
      signal?.throwIfAborted();
      receivedBytes += chunk.byteLength;
      if (receivedBytes > limit) fail('RESPONSE_TOO_LARGE');
      text += decoder.decode(chunk, { stream: true });
    }
    signal?.throwIfAborted();
    return text + decoder.decode();
  } catch (error) {
    signal?.throwIfAborted();
    if (error?.code === 'RESPONSE_TOO_LARGE') throw error;
    transportFailure(error, 'read', response.status, receivedBytes);
  }
}

function stripXssi(raw) {
  return String(raw ?? '').trimStart().replace(/^\)\]\}'(?:\r?\n)?/, '').trim();
}

export function isGoogleCredentialHost(rawHost) {
  const host = String(rawHost ?? '').toLowerCase().replace(/\.$/, '');
  if (host === 'google.com' || host.endsWith('.google.com')) return true;
  // MergeSession can legally walk regional Google domains before returning to
  // www.google.com, for example accounts.google.com.au -> accounts.google.com.hk.
  // Accept only Google-shaped country domains, not arbitrary redirect hosts.
  return /^(?:[a-z0-9-]+\.)*google\.(?:(?:com|co)\.[a-z]{2}|[a-z]{2}|cat)$/.test(host);
}

function googleUrl(raw, base = undefined) {
  let url;
  try {
    url = base === undefined ? new URL(raw) : new URL(raw, base);
  } catch {
    fail('WEB_AGENT_COOKIE_URL_INVALID');
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    (url.port && url.port !== '443') ||
    !isGoogleCredentialHost(host)
  ) {
    fail('WEB_AGENT_COOKIE_URL_INVALID');
  }
  return url;
}

function defaultCookiePath(pathname) {
  if (!pathname?.startsWith('/') || pathname === '/') return '/';
  const slash = pathname.lastIndexOf('/');
  return slash <= 0 ? '/' : pathname.slice(0, slash);
}

function domainMatch(host, domain, hostOnly) {
  if (hostOnly) return host === domain;
  return host === domain || host.endsWith('.' + domain);
}

function pathMatch(requestPath, cookiePath) {
  if (requestPath === cookiePath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  if (cookiePath.endsWith('/')) return true;
  return requestPath[cookiePath.length] === '/';
}

function setCookieValues(headers) {
  if (typeof headers?.getSetCookie === 'function') return headers.getSetCookie();
  const single = headers?.get?.('set-cookie');
  return single ? [single] : [];
}

export class WebCookieJar {
  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
    this.cookies = new Map();
  }

  #key(name, domain, path) {
    return name + '\0' + domain + '\0' + path;
  }

  absorb(urlLike, headers) {
    const url = urlLike instanceof URL ? urlLike : new URL(urlLike);
    for (const raw of setCookieValues(headers)) this.set(url, raw);
  }

  set(urlLike, raw) {
    const url = urlLike instanceof URL ? urlLike : new URL(urlLike);
    const parts = String(raw ?? '').split(';');
    const first = parts.shift()?.trim() ?? '';
    const eq = first.indexOf('=');
    if (eq <= 0) return;
    const name = first.slice(0, eq).trim();
    const value = first.slice(eq + 1).trim();
    if (!/^[!#$%&'*+\-.^_|~0-9A-Za-z]+$/.test(name)) return;

    const host = url.hostname.toLowerCase();
    let domain = host;
    let hostOnly = true;
    let cookiePath = defaultCookiePath(url.pathname);
    let secure = false;
    let expiresAt = null;
    let maxAge = null;

    for (const attribute of parts) {
      const item = attribute.trim();
      if (!item) continue;
      const i = item.indexOf('=');
      const key = (i < 0 ? item : item.slice(0, i)).trim().toLowerCase();
      const attrValue = i < 0 ? '' : item.slice(i + 1).trim();
      if (key === 'domain') {
        const candidate = attrValue.replace(/^\./, '').toLowerCase();
        if (!candidate || !(host === candidate || host.endsWith('.' + candidate))) return;
        domain = candidate;
        hostOnly = false;
      } else if (key === 'path') {
        if (attrValue.startsWith('/')) cookiePath = attrValue;
      } else if (key === 'secure') {
        secure = true;
      } else if (key === 'max-age' && /^-?\d+$/.test(attrValue)) {
        maxAge = Number(attrValue);
      } else if (key === 'expires') {
        const parsed = Date.parse(attrValue);
        if (Number.isFinite(parsed)) expiresAt = parsed;
      }
    }

    if (maxAge !== null) expiresAt = this.now() + maxAge * 1000;
    const key = this.#key(name, domain, cookiePath);
    if ((maxAge !== null && maxAge <= 0) || (expiresAt !== null && expiresAt <= this.now())) {
      this.cookies.delete(key);
      return;
    }
    this.cookies.set(key, { name, value, domain, path: cookiePath, secure, hostOnly, expiresAt });
  }

  header(urlLike) {
    const url = urlLike instanceof URL ? urlLike : new URL(urlLike);
    const host = url.hostname.toLowerCase();
    const now = this.now();
    const matched = [];
    for (const [key, cookie] of this.cookies) {
      if (cookie.expiresAt !== null && cookie.expiresAt <= now) {
        this.cookies.delete(key);
        continue;
      }
      if (cookie.secure && url.protocol !== 'https:') continue;
      if (!domainMatch(host, cookie.domain, cookie.hostOnly)) continue;
      if (!pathMatch(url.pathname || '/', cookie.path)) continue;
      matched.push(cookie);
    }
    matched.sort((a, b) => b.path.length - a.path.length);
    return matched.map((cookie) => cookie.name + '=' + cookie.value).join('; ');
  }

  has(name) {
    const now = this.now();
    for (const [key, cookie] of this.cookies) {
      if (cookie.expiresAt !== null && cookie.expiresAt <= now) {
        this.cookies.delete(key);
        continue;
      }
      if (cookie.name === name) return true;
    }
    return false;
  }
}

export class WebAgentCredentialManager {
  constructor({
    fetchImpl = webAgentFetch,
    now = () => Date.now(),
    exchangeUserAgent = EXCHANGE_UA,
    webUserAgent = WEB_UA,
  } = {}) {
    this.fetch = fetchImpl;
    this.now = now;
    this.exchangeUserAgent = exchangeUserAgent;
    this.webUserAgent = webUserAgent;
    this.cache = new Map();
    this.pending = new Map();
  }

  invalidate(accountId) {
    this.cache.delete(accountId);
    this.pending.delete(accountId);
  }

  close() {
    this.cache.clear();
    for (const entry of this.pending.values()) entry.controller.abort();
    this.pending.clear();
  }

  #tokenKey(account) {
    if (typeof account?.refreshToken !== 'string' || !account.refreshToken) {
      fail('ACCOUNT_LOGIN_REQUIRED', 401);
    }
    return crypto.createHash('sha256').update(account.refreshToken).digest('hex');
  }

  async get(account, signal, { force = false } = {}) {
    signal?.throwIfAborted();
    const key = this.#tokenKey(account);
    const id = account.id;
    const cached = this.cache.get(id);
    if (!force && cached?.tokenKey === key && cached.expiresAt > this.now() + REFRESH_MARGIN_MS) {
      return cached;
    }
    let entry = this.pending.get(id);
    if (force || !entry || entry.tokenKey !== key || entry.controller.signal.aborted) {
      this.cache.delete(id);
      entry = { tokenKey: key, controller: new AbortController(), waiters: 0 };
      this.pending.set(id, entry);
      entry.promise = this.#exchange(account, key, entry.controller.signal)
        .then(credential => {
          // A late exchange must not repopulate an invalidated account or
          // replace a fresh credential after a token change.
          if (this.pending.get(id) === entry) this.cache.set(id, credential);
          return credential;
        })
        .finally(() => {
          entry.done = true;
          if (this.pending.get(id) === entry) this.pending.delete(id);
        });
    }

    // A request timeout/disconnect only detaches that request, not its peers.
    entry.waiters++;
    let onAbort;
    try {
      if (!signal) return await entry.promise;
      const cancelled = new Promise((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) onAbort();
      });
      return await Promise.race([entry.promise, cancelled]);
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
      if (--entry.waiters === 0 && !entry.done) {
        if (this.pending.get(id) === entry) this.pending.delete(id);
        entry.controller.abort();
      }
    }
  }

  async #exchange(account, tokenKey, signal) {
    const body = new URLSearchParams({ refresh_token: account.refreshToken }).toString();
    let response;
    try {
      response = await this.fetch(EXCHANGE_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': this.exchangeUserAgent,
        },
        body,
        redirect: 'error',
        signal,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      fail('WEB_AGENT_COOKIE_EXCHANGE_FAILED', 503);
    }

    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 400 || response.status === 401 || response.status === 403) {
        fail('NATIVE_PERMISSION_OR_AUTH', 401);
      }
      fail('WEB_AGENT_COOKIE_EXCHANGE_FAILED', 503);
    }

    const raw = await readWebAgentText(response, EXCHANGE_MAX_BYTES, signal);
    let parsed;
    try {
      parsed = JSON.parse(stripXssi(raw));
    } catch {
      fail('WEB_AGENT_COOKIE_EXCHANGE_INVALID');
    }
    if (typeof parsed?.cookie_url !== 'string' || !parsed.cookie_url) {
      fail('WEB_AGENT_COOKIE_EXCHANGE_INVALID');
    }

    const jar = new WebCookieJar({ now: this.now });
    await this.#redeem(parsed.cookie_url, jar, signal);
    if (!jar.has('__Secure-1PSID') && !jar.has('__Secure-3PSID') && !jar.has('SAPISID')) {
      fail('WEB_AGENT_COOKIE_EXCHANGE_INVALID');
    }

    const seconds = Number(parsed.expires_in);
    const ttl = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 3599_000;
    return {
      tokenKey,
      jar,
      expiresAt: this.now() + ttl,
      webUserAgent: this.webUserAgent,
    };
  }

  async #redeem(rawUrl, jar, signal) {
    let url = googleUrl(rawUrl);
    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
      const headers = {
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'User-Agent': this.webUserAgent,
      };
      const cookie = jar.header(url);
      if (cookie) headers.Cookie = cookie;

      let response;
      try {
        response = await this.fetch(url, { headers, redirect: 'manual', signal });
      } catch (error) {
        if (signal?.aborted) throw error;
        fail('WEB_AGENT_COOKIE_REDEMPTION_FAILED', 503);
      }
      jar.absorb(url, response.headers);

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        await response.body?.cancel();
        if (!location) fail('WEB_AGENT_COOKIE_REDEMPTION_FAILED');
        if (redirects === MAX_REDIRECTS) fail('WEB_AGENT_COOKIE_REDEMPTION_FAILED');
        url = googleUrl(location, url);
        continue;
      }

      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 401 || response.status === 403) fail('NATIVE_PERMISSION_OR_AUTH', 401);
        fail('WEB_AGENT_COOKIE_REDEMPTION_FAILED', 503);
      }
      await response.body?.cancel();
      return;
    }
    fail('WEB_AGENT_COOKIE_REDEMPTION_FAILED');
  }

  async fetchWithCredential(credential, urlLike, init = {}) {
    const url = urlLike instanceof URL ? urlLike : new URL(urlLike);
    googleUrl(url.href);
    const headers = new Headers(init.headers ?? {});
    if (!headers.has('User-Agent')) headers.set('User-Agent', credential.webUserAgent);
    const cookie = credential.jar.header(url);
    if (cookie) headers.set('Cookie', cookie);
    let response;
    try {
      // Only navigateWithCredential follows redirects and validates each hop.
      response = await this.fetch(url, { ...init, headers, redirect: 'manual' });
    } catch (error) {
      if (init.signal?.aborted) throw error;
      transportFailure(error, 'open');
    }
    credential.jar.absorb(url, response.headers);
    return response;
  }

  async navigateWithCredential(credential, rawUrl, init = {}) {
    let url = googleUrl(rawUrl);
    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
      const response = await this.fetchWithCredential(credential, url, {
        ...init,
        redirect: 'manual',
      });
      if (response.status < 300 || response.status >= 400) {
        return { response, url };
      }
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location || redirects === MAX_REDIRECTS) {
        fail('WEB_AGENT_LOGIN_REDIRECT_FAILED');
      }
      url = googleUrl(location, url);
    }
    fail('WEB_AGENT_LOGIN_REDIRECT_FAILED');
  }
}
