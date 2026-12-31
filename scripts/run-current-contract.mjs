#!/usr/bin/env node
// Explicit, fixed-list current-contract regression. NOT the full product/release suite.
// No npm lifecycle, old test discovery, client binaries, real accounts or live calls.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const files = Object.freeze([
  'test/models-metadata-offline.mjs',
  'test/responses-delivery-offline.mjs',
  'test/responses-namespaces-offline.mjs',
  'test/zero-output-terminal-offline.mjs',
  'test/nonmonotonic-commit-boundary-offline.mjs',
  'scripts/verify-prompt-byte-limit.mjs',
]);

function runChild(command, args, options, { timeoutMs = 45000, maxBytes = 2 * 1024 * 1024 } = {}) {
  return new Promise(resolve => {
    let bytes = 0, stdout = '', stderr = '', error = null, settled = false;
    const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const stop = () => { try { child.kill('SIGKILL'); } catch {} };
    const timer = setTimeout(() => { error = Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }); stop(); }, timeoutMs);
    const collect = (isErr) => (chunk) => {
      bytes += chunk.length;
      if (bytes > maxBytes) { error = Object.assign(new Error('OUTPUT_LIMIT'), { code: 'OUTPUT_LIMIT' }); stop(); return; }
      if (isErr) stderr += chunk.toString('utf8');
      else stdout += chunk.toString('utf8');
    };
    child.stdout.on('data', collect(false));
    child.stderr.on('data', collect(true));
    const finish = (status, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status, signal, stdout, stderr, error });
    };
    child.once('error', err => { error = err; finish(null, null); });
    child.once('close', finish);
  });
}

const args = process.argv.slice(2);
if (args.length !== 1 || !['--run', '--list'].includes(args[0])) {
  console.error('Usage: node scripts/run-current-contract.mjs --list|--run\nScoped synthetic-only contract checks; NOT full product/release acceptance.');
  process.exitCode = 2;
} else if (args[0] === '--list') {
  console.log(JSON.stringify({ scope: 'current-contract-only', fullReleaseAcceptance: false, files }, null, 2));
} else {
  const scratchRoot = process.env.PI_SCRATCH_DIR || fs.realpathSync(os.tmpdir());
  if (!path.isAbsolute(scratchRoot) || !fs.statSync(scratchRoot).isDirectory()) throw Error('ABSOLUTE_EXISTING_SCRATCH_REQUIRED');
  const directory = fs.mkdtempSync(path.join(scratchRoot, 'current-contract-'));
  fs.chmodSync(directory, 0o700);
  const home = path.join(directory, 'home'), agent = path.join(home, 'agent');
  fs.mkdirSync(agent, { recursive: true, mode: 0o700 });
  const report = { scope: 'current-contract-only', fullReleaseAcceptance: false, historicalSuiteExecuted: false,
    realClientsExecuted: false, passed: false, startedAt: new Date().toISOString(), node: process.version, checks: [] };
  const winEnv = process.platform === 'win32'
    ? Object.fromEntries(['SystemRoot', 'WINDIR', 'ComSpec'].filter(k => process.env[k]).map(k => [k, process.env[k]]))
    : {};
  const env = {
    ...winEnv,
    PATH: process.env.PATH || '/usr/bin:/bin', HOME: home, USERPROFILE: home, TMPDIR: directory, TEMP: directory, TMP: directory,
    PI_CODING_AGENT_DIR: agent, PI_SCRATCH_DIR: directory, PI_OFFLINE: '1', NO_PROXY: 'localhost,127.0.0.1,::1', LANG: 'C',
  };
  const guardUrl = pathToFileURL(path.join(root, 'scripts/offline-contract-network-guard.mjs')).href;
  const tasks = files.map((relative, index) => {
    const full = path.join(root, relative), stat = fs.lstatSync(full);
    if (!stat.isFile() || stat.isSymbolicLink()) throw Error('UNSAFE_TEST_FILE');
    const sourceSha256 = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
    const childHome = path.join(directory, `home-${index + 1}`), childAgent = path.join(childHome, 'agent');
    fs.mkdirSync(childAgent, { recursive: true, mode: 0o700 });
    return { relative, index, full, sourceSha256, childHome, childAgent };
  });
  const settled = await Promise.all(tasks.map(async (task) => {
    const start = Date.now();
    const result = await runChild(process.execPath, ['--import', guardUrl, task.full], {
      cwd: root, env: { ...env, HOME: task.childHome, USERPROFILE: task.childHome, PI_CODING_AGENT_DIR: task.childAgent },
    });
    const stdout = result.stdout || '', stderr = result.stderr || '';
    fs.writeFileSync(path.join(directory, `${task.index + 1}.log`), stdout + stderr, { mode: 0o600 });
    const passed = !result.error && result.status === 0 && !`${stdout}\n${stderr}`.includes('OFFLINE_NETWORK_DENIED');
    return {
      check: {
        file: task.relative, sourceSha256: task.sourceSha256, passed, exitCode: result.status, signal: result.signal,
        durationMs: Date.now() - start, ...(result.error ? { errorCode: result.error.code ?? result.error.name } : {}),
      },
      stdout,
      stderr,
    };
  }));
  for (const item of settled) {
    report.checks.push(item.check);
    console.log(`${item.check.passed ? 'PASS' : 'FAIL'} ${item.check.file}`);
    if (!item.check.passed) console.error((item.stderr || item.stdout).slice(-2000));
  }
  report.passed = report.checks.length === files.length && report.checks.every(c => c.passed);
  report.finishedAt = new Date().toISOString();
  const output = path.join(directory, 'result.json');
  fs.writeFileSync(output, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  console.log(JSON.stringify({ passed: report.passed, programsRun: report.checks.length, programsPlanned: files.length,
    scope: report.scope, fullReleaseAcceptance: false, report: output }));
  if (!report.passed) process.exitCode = 1;
}
