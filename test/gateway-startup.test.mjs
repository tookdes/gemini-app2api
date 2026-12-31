// Real child-process entry checks, isolated state, no accounts or model requests.
import { describe, it, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import http from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import { StateStore } from "../src/gateway/state.mjs";
const password = "synthetic-startup-password";
function state(t) {
  const directory = fs.mkdtempSync(
    path.join(
      process.env.PI_SCRATCH_DIR || fs.realpathSync(os.tmpdir()),
      "gateway-startup-",
    ),
  );
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}
async function launch(t, directory, overrides = {}) {
  const env = { ...process.env };
  for (const name of Object.keys(env))
    if (name.startsWith("GATEWAY_") || name === "PORT") delete env[name];
  const envDirectory = fs.mkdtempSync(
    path.join(
      process.env.PI_SCRATCH_DIR || fs.realpathSync(os.tmpdir()),
      "startup-env-",
    ),
  );
  const envFile = path.join(envDirectory, ".env");
  fs.writeFileSync(envFile, "# Synthetic startup configuration only\n", {
    mode: 0o600,
  });
  t.after(() => fs.rmSync(envDirectory, { recursive: true, force: true }));
  const child = spawn(process.execPath, ["src/gateway-server.mjs"], {
    env: {
      ...env,
      GATEWAY_DATA_DIR: directory,
      GATEWAY_ENV_FILE: envFile,
      GATEWAY_ADMIN_PASSWORD: password,
      PORT: "0",
      ...overrides,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "",
    errors = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk) => {
    errors += chunk;
  });
  const exited = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await exited;
    }
  });
  const until = Date.now() + 10000;
  while (
    !output.includes("\n") &&
    child.exitCode === null &&
    Date.now() < until
  )
    await new Promise((r) => setTimeout(r, 10));
  if (!output && child.exitCode === null) throw Error("startup deadline");
  return {
    child,
    exited,
    output,
    errors,
    event: output ? JSON.parse(output.split("\n")[0]) : null,
  };
}
describe("gateway startup", { concurrency: 10 }, () => {
it("real product entry starts on loopback, readiness fails without accounts, preserves state and exits cleanly", async (t) => {
  const directory = state(t);
  const initial = new StateStore({ directory, adminPassword: password });
  initial.updateSettings({ timeoutMs: 91000 });
  const before = fs.readFileSync(path.join(directory, "state.json"));
  const running = await launch(t, directory, { GATEWAY_NATIVE_CALLER_TOOLS: "0" });
  assert.equal(running.event.mode, "native-direct");
  assert.deepEqual(running.event.routingCapabilities.callerToolProtocols, ["prompt"]);
  assert.equal(running.event.toolProtocol, "prompt");
  assert.match(running.event.origin, /^http:\/\/127\.0\.0\.1:/);
  const health = await fetch(running.event.origin + "/health");
  assert.equal(health.status, 200);
  assert.deepEqual((await health.json()).routingCapabilities, running.event.routingCapabilities);
  assert.equal((await fetch(running.event.origin + "/ready")).status, 503);
  assert.deepEqual(fs.readFileSync(path.join(directory, "state.json")), before);
  running.child.kill("SIGTERM");
  assert.deepEqual(await running.exited, [0, null]);
  assert.equal(fs.existsSync(path.join(directory, "runtime.lock")), false);
  assert.deepEqual(fs.readdirSync(directory), ["state.json"]);
});
it("invalid port, public HTTP, short password and passwordless remote bind fail safely", async (t) => {
  await Promise.all([
    [{ PORT: "invalid" }, "INVALID_SETTINGS"],
    [{ GATEWAY_NATIVE_DEVICE_NAME: "台".repeat(86) }, "INVALID_NATIVE_DEVICE_NAME"],
    [{ GATEWAY_ADMIN_ORIGIN: "http://100.64.0.10:50123/admin/" }, "INVALID_ADMIN_ORIGIN"],
    [{ GATEWAY_ADMIN_ORIGIN: "http://100.64.0.10:50123", GATEWAY_ADMIN_PASSWORD: "" }, "ADMIN_PASSWORD_REQUIRED_FOR_REMOTE"],
    [
      {
        GATEWAY_HOST: "0.0.0.0",
        GATEWAY_ALLOW_REMOTE: "1",
        GATEWAY_PUBLIC_ORIGIN: "http://example.test",
      },
      "TLS_REQUIRED",
    ],
    [{ GATEWAY_ADMIN_PASSWORD: "short" }, "ADMIN_PASSWORD_MIN_12_CHARS"],
    [
      {
        GATEWAY_ADMIN_PASSWORD: "",
        GATEWAY_HOST: "0.0.0.0",
        GATEWAY_ALLOW_REMOTE: "1",
        GATEWAY_PUBLIC_ORIGIN: "https://example.test",
      },
      "ADMIN_PASSWORD_REQUIRED_FOR_REMOTE",
    ],
  ].map(async ([overrides, expected]) => {
    const running = await launch(t, state(t), overrides);
    const [code] = await running.exited;
    assert.equal(code, 1);
    assert.equal(JSON.parse(running.errors.trim()).code, expected);
    assert.equal(running.event, null);
  }));
});
test("real entry accepts an exact remote HTTP Admin origin without changing API, MCP or probe access", async (t) => {
  const reservation = net.createServer();
  reservation.listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const port = reservation.address().port;
  await new Promise((resolve, reject) => reservation.close((error) => error ? reject(error) : resolve()));
  const adminHost = "100.64.0.10:" + port;
  const adminOrigin = "http://" + adminHost;
  const publicHost = "127.0.0.1:" + port;
  const running = await launch(t, state(t), {
    PORT: String(port),
    GATEWAY_PUBLIC_ORIGIN: "http://" + publicHost,
    GATEWAY_ADMIN_ORIGIN: adminOrigin,
  });
  assert.equal(running.event?.event, "gateway.started");
  const request = (path, {host = adminHost, method = "GET", headers = {}, payload} = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request({host: "127.0.0.1", port, path, method, headers: {Host: host, ...headers}}, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => body += chunk);
        res.on("end", () => resolve({status: res.statusCode, headers: res.headers, body}));
        res.on("error", reject);
      });
      req.setTimeout(2000, () => req.destroy(new Error("request timeout")));
      req.on("error", reject);
      req.end(payload);
    });
  assert.equal((await request("/admin/")).status, 200);
  assert.equal((await request("/admin/", {host: publicHost})).status, 403);
  assert.equal((await request("/admin/", {host: "100.64.0.10:1"})).status, 403);
  assert.equal((await request("/admin/api/session")).status, 401);
  assert.equal((await request("/health", {host: publicHost})).status, 200);
  assert.equal((await request("/v1/models", {host: "api.other.test"})).status, 401);
  const mcp = await request("/mcp", {headers: {Origin: adminOrigin}, method: "POST"});
  assert.equal(mcp.status, 403);
  assert.equal(JSON.parse(mcp.body).error.code, "ORIGIN_REJECTED");
  const login = (origin) => request("/admin/api/login", {
    method: "POST",
    headers: {Origin: origin, "Content-Type": "application/json"},
    payload: JSON.stringify({password}),
  });
  assert.equal((await login("http://evil.invalid")).status, 403);
  const signedIn = await login(adminOrigin);
  assert.equal(signedIn.status, 200);
  const cookie = signedIn.headers["set-cookie"][0];
  assert.match(cookie, /HttpOnly; SameSite=Strict/);
  assert.doesNotMatch(cookie, /; Secure/);
  const headers = {Cookie: cookie.split(";")[0], Origin: adminOrigin};
  assert.equal((await request("/admin/api/session", {headers})).status, 200);
  assert.equal((await request("/admin/api/logout", {method: "POST", headers})).status, 403);
  headers["X-CSRF-Token"] = JSON.parse(signedIn.body).csrf;
  assert.equal((await request("/admin/api/logout", {method: "POST", headers})).status, 200);
  running.child.kill("SIGTERM");
  assert.deepEqual(await running.exited, [0, null]);
});
test("occupied port exits nonzero and removes only its own state lock", async (t) => {
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const directory = state(t);
  const running = await launch(t, directory, {
    PORT: String(server.address().port),
  });
  assert.equal((await running.exited)[0], 1);
  assert.equal(JSON.parse(running.errors.trim()).code, "EADDRINUSE");
  assert.equal(fs.existsSync(path.join(directory, "runtime.lock")), false);
});

it("real entry loads private dotenv and skips password only when it is unset", async (t) => {
  const directory = state(t);
  const first = await launch(t, directory, { GATEWAY_ADMIN_PASSWORD: "" });
  assert.ok(first.event.origin);
  const bootstrap = await fetch(first.event.origin + "/admin/api/session");
  assert.equal(bootstrap.status, 200);
  assert.equal((await bootstrap.json()).authRequired, false);
  assert.ok(bootstrap.headers.get("set-cookie"));
  first.child.kill("SIGTERM");
  await first.exited;
  const envDirectory = state(t),
    file = path.join(envDirectory, ".env");
  fs.writeFileSync(
    file,
    'GATEWAY_ADMIN_PASSWORD="synthetic-dotenv-password"\n',
    { mode: 0o600 },
  );
  const second = await launch(t, directory, {
    GATEWAY_ADMIN_PASSWORD: undefined,
    GATEWAY_ENV_FILE: file,
  });
  assert.equal(
    (await fetch(second.event.origin + "/admin/api/session")).status,
    401,
  );
  const signedIn = await fetch(second.event.origin + "/admin/api/login", {
    method: "POST",
    headers: {
      Origin: second.event.origin,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ password: "synthetic-dotenv-password" }),
  });
  assert.equal(signedIn.status, 200);
  assert.equal((await signedIn.json()).authRequired, true);
  second.child.kill("SIGTERM");
  await second.exited;
});

it('entry enforces the account routing allowlist without credential requests or state changes', async t => {
  const seed = () => {
    const directory = state(t), store = new StateStore({ directory, adminPassword: password });
    store.data.profile = { context: 2, enableFst: true, clientId: 'synthetic-client', clientSecret: 'synthetic-secret', scopes: ['synthetic-scope'] };
    store.data.accounts = ['acc-0', 'acc-1'].map(id => ({ id, label: 'Synthetic', enabled: true, status: 'ready', refreshToken: 'synthetic-refresh' })); store.save();
    return { directory, before: fs.readFileSync(path.join(directory, 'state.json')) };
  };
  await Promise.all([
    ...[['["acc-0"]', 200, 1], ['[]', 503, 0], ['["no-such-account"]', 503, 0]].map(async ([ids, expectedStatus, count]) => {
      const { directory, before } = seed();
      const running = await launch(t, directory, { GATEWAY_ROUTING_ACCOUNT_IDS: ids });
      const r = await fetch(running.event.origin + '/ready'); assert.equal(r.status, expectedStatus); const ready = await r.json();
      assert.equal(ready.routingPolicy.mode, 'account_allowlist'); assert.equal(ready.eligibleAccounts, count);
      assert.deepEqual(fs.readFileSync(path.join(directory, 'state.json')), before);
      running.child.kill('SIGTERM'); await running.exited;
    }),
    ...['', 'null', '{}'].map(async (invalid) => {
      const { directory } = seed();
      const running = await launch(t, directory, { GATEWAY_ROUTING_ACCOUNT_IDS: invalid });
      assert.equal((await running.exited)[0], 1); assert.equal(JSON.parse(running.errors.trim()).code, 'INVALID_ROUTING_ACCOUNT_IDS');
      assert.equal(fs.existsSync(path.join(directory, 'runtime.lock')), false);
    }),
  ]);
});

it('entry validates and applies GATEWAY_ALLOWED_PROBE_HOSTS', async (t) => {
  await Promise.all([
    ...['bad/host', 'gateway.default,,other', '   '].map(async (invalid) => {
      const directory = state(t);
      const running = await launch(t, directory, { GATEWAY_ALLOWED_PROBE_HOSTS: invalid });
      assert.equal((await running.exited)[0], 1);
      assert.equal(JSON.parse(running.errors.trim()).code, 'INVALID_PROBE_HOSTS');
      assert.equal(fs.existsSync(path.join(directory, 'runtime.lock')), false);
    }),
    (async () => {
      const running = await launch(t, state(t), {
        GATEWAY_ALLOWED_PROBE_HOSTS: 'gateway.default,gateway.default.svc.cluster.example:18989',
      });
      const port = new URL(running.event.origin).port;
      const { get } = await import('node:http');
      for (const [host, expectedStatus] of [
        ['gateway.default', 200],
        ['gateway.default.svc.cluster.example:18989', 200],
        ['gateway.default.svc.cluster.example:9999', 403],
        ['attacker.invalid', 403],
      ]) {
        const status = await new Promise((resolve, reject) => {
          get({ hostname: '127.0.0.1', port, path: '/health', headers: { Host: host } }, (res) => {
            res.resume();
            resolve(res.statusCode);
          }).on('error', reject);
        });
        assert.equal(status, expectedStatus, host);
      }
      running.child.kill('SIGTERM');
      assert.deepEqual(await running.exited, [0, null]);
    })(),
  ]);
});

it('entry auto-recovers stale runtime.lock after SIGKILL and releases lock cleanly on SIGHUP', async (t) => {
  const directory = state(t);
  const first = await launch(t, directory);
  assert.equal(first.event.event, 'gateway.started');
  assert.equal(fs.existsSync(path.join(directory, 'runtime.lock')), true);

  first.child.kill('SIGKILL');
  const [code, signal] = await first.exited;
  assert.equal(code, null);
  assert.equal(signal, 'SIGKILL');
  assert.equal(fs.existsSync(path.join(directory, 'runtime.lock')), true);

  const recovered = await launch(t, directory);
  assert.equal(recovered.event.event, 'gateway.started');
  assert.equal((await fetch(recovered.event.origin + '/health')).status, 200);

  recovered.child.kill('SIGHUP');
  assert.deepEqual(await recovered.exited, [0, null]);
  assert.equal(fs.existsSync(path.join(directory, 'runtime.lock')), false);
});

it('repeated SIGTERM and SIGINT during in-flight connection drain do not bypass shutdown or leak runtime.lock', async (t) => {
  const directory = state(t);
  const running = await launch(t, directory);
  const port = Number(new URL(running.event.origin).port);
  const socket = net.connect(port, '127.0.0.1');
  t.after(() => socket.destroy());
  await once(socket, 'connect');
  await new Promise((resolve) => {
    socket.write(
      `POST /admin/api/login HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: ${running.event.origin}\r\nContent-Type: application/json\r\nContent-Length: 64\r\n\r\n{"password":`,
      resolve,
    );
  });
  await new Promise((r) => setTimeout(r, 40));
  running.child.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 50));
  running.child.kill('SIGINT');
  await new Promise((r) => setTimeout(r, 50));
  running.child.kill('SIGTERM');
  assert.deepEqual(await running.exited, [0, null]);
  assert.equal(fs.existsSync(path.join(directory, 'runtime.lock')), false);
  assert.deepEqual(fs.readdirSync(directory), ['state.json']);
});

it('startup failure forces nonzero exit and unlocks state even when close() rejects or hangs with surviving handles', async (t) => {
  const runFault = async (faultMode) => {
    const directory = state(t);
    const loaderDir = state(t);
    const loaderFile = path.join(loaderDir, 'fault-loader.mjs');
    fs.writeFileSync(
      loaderFile,
      `
      import http from 'node:http';
      setInterval(() => {}, 60000);
      http.Server.prototype.listen = function () {
        queueMicrotask(() => this.emit('error', Object.assign(new Error('EADDRINUSE'), { code: 'EADDRINUSE' })));
        return this;
      };
      http.Server.prototype.close = function () {
        if (process.env.SYNTHETIC_CLOSE_FAULT === 'throw') throw new Error('SYNTHETIC_CLOSE_REJECTED');
        return this;
      };
      `,
      { mode: 0o600 },
    );
    const envDir = state(t);
    const envFile = path.join(envDir, '.env');
    fs.writeFileSync(envFile, '# synthetic\n', { mode: 0o600 });
    const env = { ...process.env };
    for (const name of Object.keys(env)) {
      if (name.startsWith('GATEWAY_') || name === 'PORT') delete env[name];
    }
    const startedAt = Date.now();
    const child = spawn(
      process.execPath,
      [`--import=${pathToFileURL(loaderFile).href}`, 'src/gateway-server.mjs'],
      {
        env: {
          ...env,
          GATEWAY_DATA_DIR: directory,
          GATEWAY_ENV_FILE: envFile,
          GATEWAY_ADMIN_PASSWORD: password,
          PORT: '0',
          SYNTHETIC_CLOSE_FAULT: faultMode,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    });
    let errors = '';
    child.stderr.on('data', (chunk) => { errors += chunk; });
    const [code, signal] = await Promise.race([
      once(child, 'exit'),
      new Promise((_, reject) => setTimeout(() => reject(new Error(`${faultMode} cleanup hung`)), 12000).unref()),
    ]);
    return { elapsedMs: Date.now() - startedAt, code, signal, errors, directory };
  };

  const [rejected, hung] = await Promise.all([runFault('throw'), runFault('hang')]);
  assert.equal(rejected.code, 1);
  assert.equal(rejected.signal, null);
  assert.ok(rejected.elapsedMs < 3000, `rejected cleanup took too long: ${rejected.elapsedMs}ms`);
  assert.deepEqual(JSON.parse(rejected.errors.trim()), {
    event: 'gateway.start_failed',
    code: 'EADDRINUSE',
    cleanupCode: 'CLOSE_FAILED',
  });
  assert.equal(fs.existsSync(path.join(rejected.directory, 'runtime.lock')), false);

  assert.equal(hung.code, 1);
  assert.equal(hung.signal, null);
  assert.ok(hung.elapsedMs >= 6500 && hung.elapsedMs < 11000, `hung watchdog timing unexpected: ${hung.elapsedMs}ms`);
  assert.deepEqual(JSON.parse(hung.errors.trim()), {
    event: 'gateway.start_failed',
    code: 'EADDRINUSE',
    cleanupCode: 'SHUTDOWN_TIMEOUT',
  });
  assert.equal(fs.existsSync(path.join(hung.directory, 'runtime.lock')), false);
});

it('clean SIGTERM/SIGHUP shutdown and clean startup-failure exit promptly even with surviving ref handles (#21)', async (t) => {
  const loaderDir = state(t);
  const keepaliveLoader = path.join(loaderDir, 'keepalive-loader.mjs');
  fs.writeFileSync(
    keepaliveLoader,
    `setInterval(() => {}, 60000);\n`,
    { mode: 0o600 },
  );
  const baseEnv = { ...process.env };
  for (const name of Object.keys(baseEnv)) {
    if (name.startsWith('GATEWAY_') || name === 'PORT') delete baseEnv[name];
  }
  const makeEnvFile = () => {
    const envFile = path.join(state(t), '.env');
    fs.writeFileSync(envFile, '# synthetic\n', { mode: 0o600 });
    return envFile;
  };

  await Promise.all([
    ...['SIGTERM', 'SIGHUP'].map(async (sig) => {
      const directory = state(t);
      const child = spawn(
        process.execPath,
        [`--import=${pathToFileURL(keepaliveLoader).href}`, 'src/gateway-server.mjs'],
        {
          env: {
            ...baseEnv,
            GATEWAY_DATA_DIR: directory,
            GATEWAY_ENV_FILE: makeEnvFile(),
            GATEWAY_ADMIN_PASSWORD: password,
            PORT: '0',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      t.after(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      });
      let output = '';
      child.stdout.on('data', (c) => { output += c; });
      const until = Date.now() + 8000;
      while (!output.includes('\n') && child.exitCode === null && Date.now() < until) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.ok(output.includes('gateway.started'), `expected startup line for ${sig}`);
      const startedStopAt = Date.now();
      child.kill(sig);
      const [code, signal] = await Promise.race([
        once(child, 'exit'),
        new Promise((_, reject) => setTimeout(() => reject(new Error(`${sig} shutdown hung with surviving handle`)), 5000).unref()),
      ]);
      assert.equal(code, 0, `${sig} clean shutdown must exit 0`);
      assert.equal(signal, null);
      assert.ok(Date.now() - startedStopAt < 3000);
      assert.equal(fs.existsSync(path.join(directory, 'runtime.lock')), false);
    }),
    (async () => {
      const badDir = state(t);
      const failChild = spawn(
        process.execPath,
        [`--import=${pathToFileURL(keepaliveLoader).href}`, 'src/gateway-server.mjs'],
        {
          env: {
            ...baseEnv,
            GATEWAY_DATA_DIR: badDir,
            GATEWAY_ENV_FILE: makeEnvFile(),
            GATEWAY_ADMIN_PASSWORD: 'short',
            PORT: '0',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      t.after(() => {
        if (failChild.exitCode === null && failChild.signalCode === null) failChild.kill('SIGKILL');
      });
      const [failCode, failSignal] = await Promise.race([
        once(failChild, 'exit'),
        new Promise((_, reject) => setTimeout(() => reject(new Error('startup failure hung with surviving handle')), 5000).unref()),
      ]);
      assert.equal(failCode, 1);
      assert.equal(failSignal, null);
      assert.equal(fs.existsSync(path.join(badDir, 'runtime.lock')), false);
    })(),
  ]);
});
});

test("strict account order is opt-in at startup and uses a bounded queue unless overridden", async t => {
  const directory = state(t);
  const store = new StateStore({ directory, adminPassword: password });
  store.data.accounts = ["acc-0", "acc-1"].map(id => ({
    id, label: "Fixture", enabled: true, status: "ready", refreshToken: "synthetic-refresh",
  }));
  store.save();
  const before = fs.readFileSync(path.join(directory, "state.json"));
  for (const [override, wait] of [[{}, 60000], [{ GATEWAY_QUEUE_WAIT_MS: "0" }, 0]]) {
    const running = await launch(t, directory, { GATEWAY_ACCOUNT_ORDER: '["acc-1","acc-0"]', ...override });
    const { origin } = running.event;
    const ready = await (await fetch(origin + "/ready")).json();
    assert.deepEqual(ready.routingPolicy, { mode: "strict_order", configuredAccountCount: 2 });
    assert.equal(ready.eligibleAccounts, 1);
    assert.ok(!JSON.stringify(ready).includes("acc-1"));
    const login = await fetch(origin + "/admin/api/login", {
      method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify({ password }),
    });
    const cookie = login.headers.get("set-cookie").split(";")[0];
    await login.text();
    const settings = await (await fetch(origin + "/admin/api/settings", { headers: { Cookie: cookie } })).json();
    assert.equal(settings.queueWaitMs, wait);
    running.child.kill("SIGTERM");
    await running.exited;
  }
  const bad = await launch(t, directory, { GATEWAY_ACCOUNT_ORDER: '["acc-1","acc-1"]' });
  assert.equal((await bad.exited)[0], 1);
  assert.equal(JSON.parse(bad.errors.trim()).code, "INVALID_ACCOUNT_ORDER");
  assert.deepEqual(fs.readFileSync(path.join(directory, "state.json")), before);
});

test("Admin order survives restart, overrides deployment defaults, honors the hard allowlist and rejects corrupt state", async t => {
  const directory = state(t);
  const store = new StateStore({ directory, adminPassword: password });
  store.data.accounts = ["acc-0", "acc-1", "acc-2"].map(id => ({
    id, label: "Fixture", enabled: true, status: "ready", refreshToken: "synthetic-refresh",
  }));
  store.save();
  async function run(overrides, check) {
    const running = await launch(t, directory, overrides);
    const { origin } = running.event;
    try {
      const login = await fetch(origin + "/admin/api/login", {
        method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify({ password }),
      });
      const headers = {
        Cookie: login.headers.get("set-cookie").split(";")[0],
        "X-CSRF-Token": (await login.json()).csrf,
        Origin: origin, "Content-Type": "application/json",
      };
      await check(async body => {
        const r = await fetch(origin + "/admin/api/account-order", {
          headers, ...(body ? { method: "PATCH", body: JSON.stringify(body) } : {}),
        });
        assert.equal(r.status, 200);
        return r.json();
      });
    } finally {
      running.child.kill("SIGTERM");
      await running.exited;
    }
  }
  const deployment = { GATEWAY_ACCOUNT_ORDER: '["acc-1","acc-0"]' };
  const saved = { mode: "strict_order", accountIds: ["acc-2", "acc-1"] };
  await run(deployment, async policy => {
    assert.deepEqual((await policy()).accountIds, ["acc-1", "acc-0"]);
    assert.equal((await policy(saved)).source, "admin");
  });
  await run({}, async policy => {
    const current = await policy();
    assert.equal(current.source, "admin");
    assert.deepEqual(current.accountIds, saved.accountIds);
    assert.equal(current.queueWaitMs, 60000);
  });
  await run({ ...deployment, GATEWAY_ROUTING_ACCOUNT_IDS: '["acc-1"]', GATEWAY_QUEUE_WAIT_MS: "0" }, async policy => {
    const current = await policy();
    assert.deepEqual(current.accountIds, ["acc-1"]);
    assert.deepEqual(current.allowedAccountIds, ["acc-1"]);
    assert.equal(current.queueWaitMs, 0);
  });
  await run(deployment, async policy => {
    assert.deepEqual((await policy()).accountIds, saved.accountIds);
    assert.equal((await policy({ mode: "round_robin", accountIds: [] })).queueWaitMs, 0);
  });
  await run(deployment, async policy => {
    const current = await policy();
    assert.equal(current.source, "admin");
    assert.equal(current.mode, "round_robin");
    assert.equal(current.queueWaitMs, 0);
    assert.deepEqual(current.accountIds, []);
  });
  store.reload();
  store.data.accountOrder = { mode: "strict_order", accountIds: [] };
  store.save();
  const bad = await launch(t, directory);
  assert.equal((await bad.exited)[0], 1);
  assert.equal(JSON.parse(bad.errors.trim()).code, "INVALID_ACCOUNT_ORDER");
});
