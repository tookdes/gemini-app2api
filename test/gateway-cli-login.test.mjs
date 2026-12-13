import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fixture, PASSWORD } from "./gateway-fixture.mjs";
import { startLoopbackLogin } from "../native-wire/oauth-loopback.mjs";
import { StateStore } from "../src/gateway/state.mjs";
import {
  parseLoginArgs,
  parseGatewayOrigin,
  promptHiddenPassword,
  runCliLogin,
  runLiveLogin,
  runOfflineLogin,
} from "../src/gateway/cli-login.mjs";

const scratchBase = () => process.env.PI_SCRATCH_DIR || fs.realpathSync(os.tmpdir());

function makeIo() {
  const input = new PassThrough();
  let outputText = "";
  const output = {
    write(chunk) {
      outputText += String(chunk);
      return true;
    },
  };
  return {
    input,
    output,
    get text() {
      return outputText;
    },
  };
}

function makeTempDir(t, prefix = "cli-login-") {
  const dir = fs.mkdtempSync(path.join(scratchBase(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function stubLoopbackLogin(fetchImpl) {
  return (cfg) =>
    startLoopbackLogin(
      { ...cfg, clientId: "1234567890-synthetic.apps.googleusercontent.com", port: 0 },
      { fetchImpl },
    );
}

test("parseLoginArgs and parseGatewayOrigin validate minimal flags and enforce safe origins", () => {
  assert.deepEqual(parseLoginArgs([]), {
    acceptTerms: false,
    url: undefined,
  });
  assert.deepEqual(
    parseLoginArgs([
      "--accept-terms",
      "--url=https://gateway.example.test/",
    ]),
    {
      acceptTerms: true,
      url: "https://gateway.example.test",
    },
  );
  assert.equal(parseGatewayOrigin("http://127.0.0.1:18989"), "http://127.0.0.1:18989");
  assert.equal(parseGatewayOrigin("http://localhost:18989/"), "http://localhost:18989");
  assert.throws(() => parseGatewayOrigin("http://remote.example.test"), (e) => e.code === "INVALID_GATEWAY_URL");
  assert.throws(() => parseGatewayOrigin("https://user:pass@remote.example.test"), (e) => e.code === "INVALID_GATEWAY_URL");
  assert.throws(() => parseGatewayOrigin("https://remote.example.test/admin"), (e) => e.code === "INVALID_GATEWAY_URL");
  assert.throws(() => parseLoginArgs(["--unknown"]), (e) => e.code === "UNSUPPORTED_ARGUMENT");
  assert.throws(() => parseLoginArgs(["--accept-terms", "--accept-terms"]), (e) => e.code === "UNSUPPORTED_ARGUMENT");
});

test("live CLI login authenticates via password, recovers from bad callback paste, completes, and logs out cleanly", async (t) => {
  const f = await fixture({ accountCount: 0 });
  t.after(f.close);
  f.app.accounts.login = stubLoopbackLogin(async () =>
    Response.json({
      access_token: "SYNTHETIC_CLI_LIVE_ACCESS",
      refresh_token: "SYNTHETIC_CLI_LIVE_REFRESH",
      expires_in: 3600,
    }),
  );
  f.app.accounts.identify = async () => ({
    email: "cli-live@example.invalid",
    subject: "sub-cli-live-1",
  });

  const io = makeIo();
  const loginPromise = runCliLogin(["--url", f.base], {
    env: { GATEWAY_ADMIN_PASSWORD: PASSWORD },
    input: io.input,
    output: io.output,
    pollIntervalMs: 25,
  });

  // Wait for authorization URL to appear in output.
  for (let i = 0; i < 40 && !io.text.includes("https://accounts.google.com/"); i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
  const match = io.text.match(/https:\/\/accounts\.google\.com\/\S+/);
  assert.ok(match, "expected Google auth URL in CLI output");
  const realState = new URL(match[0]).searchParams.get("state");
  assert.ok(realState);

  // First paste a wrong state -> CLI recovers and re-prompts without echoing secrets.
  io.input.write("http://localhost:18765/?state=wrong-state&code=SECRET_WRONG_CLI_CODE\n");
  for (let i = 0; i < 40 && !io.text.includes("does not match"); i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.match(io.text, /does not match/);
  assert.doesNotMatch(io.text, /SECRET_WRONG_CLI_CODE|wrong-state/);

  // Second paste valid query string -> completes flow.
  io.input.write(`?state=${realState}&code=SECRET_VALID_CLI_CODE\n`);
  io.input.end();

  const result = await loginPromise;
  assert.deepEqual(result, {
    ok: true,
    mode: "live",
    status: "completed",
    termsStatus: "unknown",
  });
  assert.equal(f.store.data.accounts.length, 1);
  assert.equal(f.store.data.accounts[0].label, "cli-live@example.invalid");
  assert.doesNotMatch(
    io.text + JSON.stringify(result),
    /SYNTHETIC_CLI_LIVE_ACCESS|SYNTHETIC_CLI_LIVE_REFRESH|SECRET_VALID_CLI_CODE|SECRET_WRONG_CLI_CODE/,
  );
  // Session must be logged out cleanly (only the fixture's own admin session remains).
  assert.equal(f.app.security.sessions.size, 1);
});

test("live CLI login supports passwordless local gateway, --accept-terms, and loopback auto-complete", async (t) => {
  const f = await fixture({ accountCount: 0, adminPassword: "" });
  t.after(f.close);
  f.app.accounts.login = stubLoopbackLogin(async () =>
    Response.json({
      access_token: "SYNTHETIC_PWLESS_ACCESS",
      refresh_token: "SYNTHETIC_PWLESS_REFRESH",
      expires_in: 3600,
    }),
  );
  f.app.accounts.identify = async () => ({
    email: "cli-pwless@example.invalid",
    subject: "sub-cli-pwless",
  });
  f.app.accounts.termsAccept = async () => ({
    status: "accepted",
    acceptedAt: new Date().toISOString(),
    version: 1,
    legacyVersion: null,
  });

  // EOF stdin + automatic loopback callback + --accept-terms
  const io1 = makeIo();
  io1.input.end(); // Immediate EOF must NOT cancel loopback completion!
  const p1 = runLiveLogin({
    origin: f.base,
    acceptTerms: true,
    env: {},
    input: io1.input,
    output: io1.output,
    pollIntervalMs: 25,
  });
  for (let i = 0; i < 40 && !io1.text.includes("https://accounts.google.com/"); i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
  const authUrl1 = new URL(io1.text.match(/https:\/\/accounts\.google\.com\/\S+/)[0]);
  const redirect1 = authUrl1.searchParams.get("redirect_uri");
  const state1 = authUrl1.searchParams.get("state");
  const cbRes = await fetch(`${redirect1}?state=${encodeURIComponent(state1)}&code=loopback-ok`);
  assert.equal(cbRes.status, 200);
  const res1 = await p1;
  assert.deepEqual(res1, {
    ok: true,
    mode: "live",
    status: "completed",
    termsStatus: "accepted",
  });
  assert.equal(f.store.data.accounts.length, 1);
  assert.equal(f.store.data.accounts[0].googleSubject, "sub-cli-pwless");
});

test("live CLI login abort cancels remote flow and logs out session", async (t) => {
  const f = await fixture({ accountCount: 0 });
  t.after(f.close);
  f.app.accounts.login = stubLoopbackLogin(async () => Response.json({}));
  const io = makeIo();
  const abortController = new AbortController();
  const promise = runLiveLogin({
    origin: f.base,
    env: { GATEWAY_ADMIN_PASSWORD: PASSWORD },
    input: io.input,
    output: io.output,
    signal: abortController.signal,
    pollIntervalMs: 50,
  });
  for (let i = 0; i < 40 && !io.text.includes("https://accounts.google.com/"); i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
  abortController.abort();
  await assert.rejects(promise, (e) => e.code === "OAUTH_CANCELLED");
  const flow = [...f.app.accounts.flows.values()][0];
  assert.equal(flow.status, "cancelled");
  assert.equal(f.app.security.sessions.size, 1);
});

test("offline CLI login works with zero flags on a fresh uninitialized state dir and detects locked unreachable gateway", async (t) => {
  const dir = makeTempDir(t, "cli-offline-");

  const io = makeIo();
  const offlinePromise = runCliLogin([], {
    env: { GATEWAY_CALLBACK_PORT: "18765", GATEWAY_CALLBACK_HOST: "127.0.0.1" },
    input: io.input,
    output: io.output,
    pollIntervalMs: 25,
    storeOptions: { directory: dir },
    accountsOptions: {
      login: stubLoopbackLogin(async () =>
        Response.json({
          access_token: "SYNTHETIC_OFFLINE_ACCESS",
          refresh_token: "SYNTHETIC_OFFLINE_REFRESH",
          expires_in: 3600,
        }),
      ),
      identify: async () => ({
        email: "offline-cli@example.invalid",
        subject: "sub-offline-1",
      }),
    },
  });

  for (let i = 0; i < 40 && !io.text.includes("https://accounts.google.com/"); i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
  const state = new URL(io.text.match(/https:\/\/accounts\.google\.com\/\S+/)[0]).searchParams.get("state");
  io.input.write(`http://localhost:18765/?state=${state}&code=offline-code\n`);
  io.input.end();

  const result = await offlinePromise;
  assert.deepEqual(result, {
    ok: true,
    mode: "offline",
    status: "completed",
    termsStatus: "unknown",
  });
  assert.equal(fs.existsSync(path.join(dir, "runtime.lock")), false);
  const reloaded = new StateStore({ directory: dir, createIfMissing: false });
  assert.equal(reloaded.data.accounts.length, 1);
  assert.equal(reloaded.data.accounts[0].label, "offline-cli@example.invalid");

  // Auto-fallback when unreachable while state is locked by another running server must report GATEWAY_UNREACHABLE_WHILE_LOCKED
  reloaded.lock();
  t.after(() => reloaded.unlock());
  const ioLocked = makeIo();
  await assert.rejects(
    runCliLogin([], {
      env: { PORT: "1" },
      input: ioLocked.input,
      output: ioLocked.output,
      fetchImpl: async () => {
        throw new TypeError("fetch failed");
      },
      storeOptions: { directory: dir },
    }),
    (e) => e.code === "GATEWAY_UNREACHABLE_WHILE_LOCKED",
  );
  assert.match(ioLocked.text, /locked by a running server/i);
});

test("bin/gemini-gateway login child process completes end-to-end against live gateway with zero flags", async (t) => {
  const f = await fixture({ accountCount: 0 });
  t.after(f.close);
  f.store.lock();
  t.after(() => f.store.unlock());
  f.app.accounts.login = stubLoopbackLogin(async () =>
    Response.json({
      access_token: "SYNTHETIC_CHILD_ACCESS",
      refresh_token: "SYNTHETIC_CHILD_REFRESH",
      expires_in: 3600,
    }),
  );
  f.app.accounts.identify = async () => ({
    email: "child-cli@example.invalid",
    subject: "sub-child-1",
  });

  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (k.startsWith("GATEWAY_") || k === "PORT" || k === "GEMINI_GATEWAY_URL") delete env[k];
  }
  const envFile = path.join(makeTempDir(t, "cli-env-"), ".env");
  fs.writeFileSync(envFile, "# empty\n", { mode: 0o600 });

  const child = spawn(
    process.execPath,
    ["bin/gemini-gateway", "login"],
    {
      env: {
        ...env,
        GATEWAY_ENV_FILE: envFile,
        GATEWAY_DATA_DIR: f.store.directory,
        GATEWAY_ADMIN_PASSWORD: PASSWORD,
        PORT: new URL(f.base).port,
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c) => { stdout += c; });
  child.stderr.on("data", (c) => { stderr += c; });
  const exited = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await exited;
    }
  });

  const until = Date.now() + 8000;
  while (!stderr.includes("https://accounts.google.com/") && child.exitCode === null && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 20));
  }
  const match = stderr.match(/https:\/\/accounts\.google\.com\/\S+/);
  assert.ok(match, `expected auth URL on stderr, got: ${stderr}`);
  const state = new URL(match[0]).searchParams.get("state");
  child.stdin.write(`?state=${state}&code=child-code\n`);
  child.stdin.end();

  const [code] = await exited;
  assert.equal(code, 0, `expected exit 0, stderr=${stderr}`);
  const parsed = JSON.parse(stdout.trim());
  assert.deepEqual(parsed, {
    ok: true,
    mode: "live",
    status: "completed",
    termsStatus: "unknown",
  });
  assert.equal(f.store.data.accounts.length, 1);
  assert.equal(f.store.data.accounts[0].label, "child-cli@example.invalid");
  assert.doesNotMatch(stdout + stderr, /SYNTHETIC_CHILD_ACCESS|SYNTHETIC_CHILD_REFRESH|child-code/);
});

test("CLI login refuses non-Gateway 401 without sending password, suppresses TTY callback echo, fails closed on broken raw mode, and cleans up flow cancelled mid-creation", async (t) => {
  // 1. Non-Gateway 401 must NEVER receive GATEWAY_ADMIN_PASSWORD
  const seenUrls = [];
  const ioForeign = makeIo();
  await assert.rejects(
    runLiveLogin({
      origin: "http://127.0.0.1:18989",
      env: { GATEWAY_ADMIN_PASSWORD: "SECRET_MUST_NOT_LEAK" },
      input: ioForeign.input,
      output: ioForeign.output,
      fetchImpl: async (url) => {
        seenUrls.push(String(url));
        return new Response(JSON.stringify({ error: "foreign unauthorized" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      },
    }),
    (e) => e.code === "UNEXPECTED_GATEWAY_RESPONSE",
  );
  assert.deepEqual(seenUrls, ["http://127.0.0.1:18989/admin/api/session"]);

  // 2. Broken TTY setRawMode must fail closed without reading or echoing password
  const brokenTtyInput = new PassThrough();
  brokenTtyInput.isTTY = true;
  brokenTtyInput.setRawMode = () => {
    throw new Error("ENOTTY");
  };
  const ioBrokenTty = makeIo();
  await assert.rejects(
    runLiveLogin({
      origin: "http://127.0.0.1:18989",
      env: {},
      input: brokenTtyInput,
      output: ioBrokenTty.output,
      fetchImpl: async () =>
        Response.json({ error: { code: "ADMIN_LOGIN_REQUIRED" } }, { status: 401 }),
    }),
    (e) => e.code === "TTY_RAW_MODE_UNAVAILABLE",
  );

  // 3. Redirected output (!output.isTTY) suppresses callback URL/code echo even when stdin is a TTY
  const f = await fixture({ accountCount: 0 });
  t.after(f.close);
  f.app.accounts.login = stubLoopbackLogin(async () =>
    Response.json({
      access_token: "SYNTHETIC_TTY_ACCESS",
      refresh_token: "SYNTHETIC_TTY_REFRESH",
      expires_in: 3600,
    }),
  );
  f.app.accounts.identify = async () => ({
    email: "tty-user@example.invalid",
    subject: "sub-tty-1",
  });
  const ttyInput = new PassThrough();
  ttyInput.isTTY = true;
  const ioTty = makeIo(); // output.isTTY is undefined -> simulates redirected stderr/log file
  const ttyPromise = runLiveLogin({
    origin: f.base,
    env: { GATEWAY_ADMIN_PASSWORD: PASSWORD },
    input: ttyInput,
    output: ioTty.output,
    pollIntervalMs: 25,
  });
  for (let i = 0; i < 40 && !ioTty.text.includes("https://accounts.google.com/"); i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
  const ttyState = new URL(ioTty.text.match(/https:\/\/accounts\.google\.com\/\S+/)[0]).searchParams.get("state");
  ttyInput.write(`http://localhost:18765/?state=${ttyState}&code=SECRET_TTY_PASTE_CODE\n`);
  const ttyRes = await ttyPromise;
  assert.equal(ttyRes.status, "completed");
  assert.doesNotMatch(ioTty.text, /SECRET_TTY_PASTE_CODE/);

  // 4. Abort while POST /admin/api/accounts/login is in flight still deletes the created flow ONCE and logs out cleanly
  const fCancel = await fixture({ accountCount: 0 });
  t.after(fCancel.close);
  let releaseStart;
  const startGate = new Promise((r) => { releaseStart = r; });
  const origBegin = fCancel.app.accounts.beginLogin.bind(fCancel.app.accounts);
  let notifyBeginEntered;
  const beginEntered = new Promise((r) => { notifyBeginEntered = r; });
  fCancel.app.accounts.login = stubLoopbackLogin(async () => Response.json({}));
  fCancel.app.accounts.beginLogin = async (...a) => {
    notifyBeginEntered();
    await startGate;
    return origBegin(...a);
  };
  let deleteCount = 0;
  const countingFetch = (url, opts) => {
    if (opts?.method === "DELETE" && String(url).includes("/admin/api/accounts/login/")) {
      deleteCount++;
    }
    return fetch(url, opts);
  };
  const ac = new AbortController();
  const ioMid = makeIo();
  const midPromise = runLiveLogin({
    origin: fCancel.base,
    env: { GATEWAY_ADMIN_PASSWORD: PASSWORD },
    input: ioMid.input,
    output: ioMid.output,
    signal: ac.signal,
    fetchImpl: countingFetch,
    pollIntervalMs: 25,
  });
  await beginEntered;
  ac.abort();
  releaseStart();
  await assert.rejects(midPromise, (e) => e.code === "OAUTH_CANCELLED");
  const createdFlow = [...fCancel.app.accounts.flows.values()][0];
  assert.equal(createdFlow.status, "cancelled");
  assert.equal(deleteCount, 1, "DELETE must be sent at most once on abort");
  assert.equal(fCancel.app.security.sessions.size, 1);
});

test("fresh-dir lock contention and pre-completion cancel never create state.json on disk (P1-1)", async (t) => {
  // 1. Fresh directory already locked by another process (no state.json yet) -> CLI must NOT write state.json
  const lockedDir = makeTempDir(t, "cli-fresh-locked-");
  const holder = new StateStore({ directory: lockedDir, createIfMissing: false });
  holder.lock();
  t.after(() => holder.unlock());
  assert.equal(fs.existsSync(path.join(lockedDir, "state.json")), false);

  const ioLocked = makeIo();
  await assert.rejects(
    runCliLogin([], {
      env: { GATEWAY_DATA_DIR: lockedDir },
      input: ioLocked.input,
      output: ioLocked.output,
      fetchImpl: async () => {
        throw new TypeError("fetch failed");
      },
    }),
    (e) => e.code === "GATEWAY_UNREACHABLE_WHILE_LOCKED",
  );
  assert.equal(fs.existsSync(path.join(lockedDir, "state.json")), false);

  // 2. Cancelled offline login on fresh directory leaves zero state.json and releases lock
  const freshDir = makeTempDir(t, "cli-fresh-cancel-");
  const ac = new AbortController();
  const ioCancel = makeIo();
  const p = runOfflineLogin({
    env: { GATEWAY_DATA_DIR: freshDir, GATEWAY_CALLBACK_PORT: "18765" },
    input: ioCancel.input,
    output: ioCancel.output,
    signal: ac.signal,
    pollIntervalMs: 25,
    accountsOptions: {
      login: stubLoopbackLogin(async () => Response.json({})),
    },
  });
  for (let i = 0; i < 40 && !ioCancel.text.includes("https://accounts.google.com/"); i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
  ac.abort();
  await assert.rejects(p, (e) => e.code === "OAUTH_CANCELLED");
  assert.equal(fs.existsSync(path.join(freshDir, "state.json")), false);
  assert.equal(fs.existsSync(path.join(freshDir, "runtime.lock")), false);
});

test("locked gateway resolves persisted custom settings.port and never posts password to default 18989 (P1-2)", async (t) => {
  const f = await fixture({ accountCount: 0 });
  t.after(f.close);
  const realPort = Number(new URL(f.base).port);
  f.store.data.settings.port = realPort;
  f.store.save();
  f.store.lock();
  t.after(() => f.store.unlock());
  f.app.accounts.login = stubLoopbackLogin(async () =>
    Response.json({
      access_token: "SYNTHETIC_PORT_ACCESS",
      refresh_token: "SYNTHETIC_PORT_REFRESH",
      expires_in: 3600,
    }),
  );
  f.app.accounts.identify = async () => ({
    email: "persisted-port@example.invalid",
    subject: "sub-persisted-port",
  });

  let defaultPortCalls = 0;
  const trackingFetch = (url, opts) => {
    if (String(url).startsWith("http://127.0.0.1:18989")) defaultPortCalls++;
    return fetch(url, opts);
  };
  const io = makeIo();
  const p = runCliLogin([], {
    env: { GATEWAY_DATA_DIR: f.store.directory, GATEWAY_ADMIN_PASSWORD: PASSWORD },
    input: io.input,
    output: io.output,
    fetchImpl: trackingFetch,
    pollIntervalMs: 25,
  });
  for (let i = 0; i < 40 && !io.text.includes("https://accounts.google.com/"); i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.match(io.text, new RegExp(`Target: live gateway \\(http://127\\.0\\.0\\.1:${realPort}\\)`));
  const state = new URL(io.text.match(/https:\/\/accounts\.google\.com\/\S+/)[0]).searchParams.get("state");
  io.input.write(`?state=${state}&code=port-ok\n`);
  io.input.end();
  const res = await p;
  assert.equal(res.mode, "live");
  assert.equal(res.status, "completed");
  assert.equal(defaultPortCalls, 0);
});

test("CLI sanitizes untrusted error.code, bounds response size, logs out aborted passwordless bootstrap, and filters CSI escapes in hidden password prompt (P2-1..P2-4)", async (t) => {
  // 1. Unsanitized remote error.code must NOT inject ANSI/arbitrary text to stderr
  const ioAnsi = makeIo();
  await assert.rejects(
    runLiveLogin({
      origin: "http://127.0.0.1:18989",
      env: {},
      input: ioAnsi.input,
      output: ioAnsi.output,
      fetchImpl: async () =>
        Response.json(
          { error: { code: "\u001b[31mINJECTED_EVIL\u001b[0m" } },
          { status: 500 },
        ),
    }),
    (e) => e.code === "UNEXPECTED_GATEWAY_RESPONSE",
  );
  assert.doesNotMatch(ioAnsi.text, /INJECTED_EVIL|\u001b/);

  // 2. Oversized remote response (>64 KiB) rejected cleanly with INVALID_RESPONSE
  const ioHuge = makeIo();
  await assert.rejects(
    runLiveLogin({
      origin: "http://127.0.0.1:18989",
      env: {},
      input: ioHuge.input,
      output: ioHuge.output,
      fetchImpl: async () => new Response("x".repeat(70_000), { status: 200 }),
    }),
    (e) => e.code === "INVALID_RESPONSE",
  );

  // 3. Passwordless GET /admin/api/session aborted mid-flight still logs out cleanly
  const fPwless = await fixture({ accountCount: 0, adminPassword: "" });
  t.after(fPwless.close);
  let releaseSession, notifySessionEntered;
  const sessionEntered = new Promise((r) => { notifySessionEntered = r; });
  const sessionGate = new Promise((r) => { releaseSession = r; });
  const ac = new AbortController();
  const ioPwless = makeIo();
  const pwlessPromise = runLiveLogin({
    origin: fPwless.base,
    env: {},
    input: ioPwless.input,
    output: ioPwless.output,
    signal: ac.signal,
    fetchImpl: async (url, opts) => {
      if (String(url).endsWith("/admin/api/session")) {
        const res = await fetch(url, opts);
        notifySessionEntered();
        await sessionGate;
        return res;
      }
      return fetch(url, opts);
    },
  });
  await sessionEntered;
  ac.abort();
  releaseSession();
  await assert.rejects(pwlessPromise, (e) => e.code === "OAUTH_CANCELLED");
  assert.equal(fPwless.app.security.sessions.size, 0);

  // 4. promptHiddenPassword filters arrow keys & bracketed paste markers, handles Backspace, and never echoes password
  const tty = new PassThrough();
  tty.isTTY = true;
  tty.isRaw = false;
  tty.setRawMode = (mode) => { tty.isRaw = mode; };
  const ioPass = makeIo();
  const passPromise = promptHiddenPassword(tty, ioPass.output);
  tty.write("\u001b[200~my-secr");
  tty.write("\u001b[A"); // Up arrow CSI sequence -> ignored
  tty.write("x\u007fet-pass\u001b[201~\r"); // typo + Backspace + rest + bracketed paste end + Enter
  const pass = await passPromise;
  assert.equal(pass, "my-secret-pass");
  assert.equal(tty.isRaw, false);
  assert.doesNotMatch(ioPass.text, /my-secret-pass/);

  // 5. promptHiddenPassword Ctrl-C aborts cleanly with OAUTH_CANCELLED
  const ttyCtrlC = new PassThrough();
  ttyCtrlC.isTTY = true;
  ttyCtrlC.setRawMode = () => {};
  const ioCtrlC = makeIo();
  const ctrlCPromise = promptHiddenPassword(ttyCtrlC, ioCtrlC.output);
  ttyCtrlC.write("abc\u0003");
  await assert.rejects(ctrlCPromise, (e) => e.code === "OAUTH_CANCELLED");
});

test("live login pins independently configured Admin origin and never forwards secrets to an API host", async () => {
  for (const origin of ["https://admin.example.test", "http://100.64.0.10:18989", "http://192.168.1.20", "http://[fd7a:115c:a1e0::1234]:18989"]) {
    const seen = [];
    const io = makeIo();
    const env = {
      GATEWAY_ADMIN_ORIGIN: origin + "/",
      GATEWAY_PUBLIC_ORIGIN: "https://public.example.test",
      GEMINI_GATEWAY_URL: "https://api.example.test",
      GATEWAY_ADMIN_PASSWORD: PASSWORD,
    };
    const fetchImpl = async (url, init) => {
      seen.push([url, init.headers.Origin, init.redirect, !!init.body]);
      return Response.json({error: {code: init.body ? "INVALID_PASSWORD" : "ADMIN_LOGIN_REQUIRED"}}, { status: 401 });
    };
    for (const args of [[], ["--url", origin]]) {
      seen.length = 0;
      await assert.rejects(runCliLogin(args, { env, fetchImpl, ...io }), e => e.code === "INVALID_PASSWORD");
      assert.deepEqual(seen, [
        [origin + "/admin/api/session", origin, "error", false],
        [origin + "/admin/api/login", origin, "error", true],
      ]);
    }
    seen.length = 0;
    await assert.rejects(runCliLogin(["--url", "https://other.example.test"], { env, fetchImpl, ...io }), e => e.code === "INVALID_GATEWAY_URL");
    assert.equal(seen.length, 0);
  }
  for (const url of ["http://example.test", "http://100.128.0.1", "http://8.8.8.8", "http://user@10.2.0.1", "http://10.2.0.1/admin/"]) {
    await assert.rejects(runCliLogin([], {
      env: { GATEWAY_ADMIN_ORIGIN: url }, fetchImpl: async () => assert.fail("unexpected request"),
    }), e => e.code === "INVALID_GATEWAY_URL");
  }
  assert.throws(() => parseLoginArgs(["--url", "http://100.64.0.10:18989"]), e => e.code === "INVALID_GATEWAY_URL");
});
