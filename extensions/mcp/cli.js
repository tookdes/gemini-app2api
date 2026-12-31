#!/usr/bin/env node
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createMcpAuthManager } from './auth.js';
import { createMcpFeatureSettingsStore, normalizeSettingsProfile } from './settings.js';
import { createMcpToolHandlers, parseMcpNativeYoutubeEnv } from './tools.js';
import { createMcpServer, MCP_SERVER_VERSION } from './server.js';
import { SUBSCRIPTION_LABELS } from '../pi/provider.js';

const HELP_TEXT = `mcp-gemini-app v${MCP_SERVER_VERSION}
Zero-dependency native Google Gemini HTTP/2 MCP server (stdio)

Usage:
  mcp-gemini-app [serve] [--enable-youtube] [--profile <name>]  Start the MCP server over stdio (default)
  mcp-gemini-app login              Sign in to Google Gemini via localhost OAuth (accepts native Gemini Terms)
  mcp-gemini-app login --remote     Headless/VPS sign-in (paste localhost redirect URL)
  mcp-gemini-app login --no-accept-terms  Sign in only without submitting Gemini Terms acceptance
  mcp-gemini-app status          Check authentication mode and token status
  mcp-gemini-app quota           Query current subscription tier and remaining quota
  mcp-gemini-app logout          Remove locally stored OAuth credentials
  mcp-gemini-app --version       Print version
  mcp-gemini-app --help          Show this help

Optional environment variables:
  GEMINI_MCP_HOME            Custom credential directory (default: ~/.gemini-app2api-mcp)
  GEMINI_MCP_AUTH_PATH       Explicit path to auth.json
  GEMINI_MCP_NATIVE_YOUTUBE  Opt-in (1) to expose gemini_youtube (default: 0 / off)
  HTTPS_PROXY / HTTP_PROXY / NO_PROXY
`;

export async function runMcpCli(
  argv = process.argv.slice(2),
  {
    env = process.env,
    stdin = process.stdin,
    stdout = process.stdout,
    stderr = process.stderr,
    authManager,
    toolHandlers,
  } = {},
) {
  const args = [...argv];
  const command = args[0] && !args[0].startsWith('-') ? args.shift() : 'serve';

  if (args.includes('--help') || args.includes('-h') || command === 'help') {
    stdout.write(HELP_TEXT);
    return 0;
  }
  if (args.includes('--version') || args.includes('-v') || command === 'version') {
    stdout.write(`${MCP_SERVER_VERSION}\n`);
    return 0;
  }

  const auth = authManager ?? createMcpAuthManager({ env });

  if (command === 'login') {
    const allowedLoginFlags = new Set(['--remote', '--accept-terms', '--no-accept-terms']);
    for (const arg of args) {
      if (!allowedLoginFlags.has(arg)) {
        stderr.write(`Unknown argument for \`login\`: ${arg}\n`);
        return 1;
      }
    }
    const remote = args.includes('--remote');
    const explicitAccept = args.includes('--accept-terms');
    const noAccept = args.includes('--no-accept-terms');
    if (explicitAccept && noAccept) {
      stderr.write('Cannot combine --accept-terms and --no-accept-terms.\n');
      return 1;
    }
    const acceptTerms = !noAccept;
    const result = await auth.login({ remote, acceptTerms, input: stdin, output: stderr });
    const tierLabel = SUBSCRIPTION_LABELS[result.subscriptionTier] || result.subscriptionTier || 'Unknown';
    const who = result.accountEmail ? ` as ${result.accountEmail}` : '';
    stdout.write(`Signed in to Google Gemini${who} (tier: ${tierLabel}). Credentials saved to ${result.authPath}\n`);
    return 0;
  }

  if (command === 'logout') {
    const removed = auth.logout();
    stdout.write(removed ? `Removed credentials at ${auth.authPath}\n` : 'No stored credentials found.\n');
    return 0;
  }

  if (command === 'status') {
    const info = auth.status();
    stdout.write(JSON.stringify(info, null, 2) + '\n');
    return info.signedIn ? 0 : 1;
  }

  if (command === 'quota') {
    const handlers = toolHandlers ?? createMcpToolHandlers({ authManager: auth });
    const res = await handlers.callTool('gemini_quota', {});
    const text = res.content?.map((c) => c.text).join('\n') || '';
    if (res.isError) {
      stderr.write(`${text}\n`);
      return 1;
    }
    stdout.write(`${text}\n`);
    return 0;
  }

  if (command === 'serve') {
    let enableYoutubeFlag = false;
    let rawProfile = env.GEMINI_MCP_PROFILE;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === '--enable-youtube') {
        enableYoutubeFlag = true;
      } else if (arg === '--profile') {
        if (i + 1 >= args.length || !args[i + 1] || args[i + 1].startsWith('-')) {
          stderr.write('Missing value for --profile\nRun `mcp-gemini-app --help` for usage.\n');
          return 2;
        }
        rawProfile = args[++i];
      } else if (arg.startsWith('--profile=')) {
        rawProfile = arg.slice('--profile='.length);
      } else {
        stderr.write(`Unknown option for serve: ${arg}\nRun \`mcp-gemini-app --help\` for usage.\n`);
        return 2;
      }
    }
    let profile;
    try {
      profile = normalizeSettingsProfile(rawProfile);
    } catch (err) {
      stderr.write(`${err.message}\n`);
      return 2;
    }
    let enableYoutubeEnv = false;
    try {
      enableYoutubeEnv = parseMcpNativeYoutubeEnv(env.GEMINI_MCP_NATIVE_YOUTUBE);
    } catch (err) {
      stderr.write(`${err.message}\n`);
      return 2;
    }
    const enableYoutube = enableYoutubeFlag || enableYoutubeEnv;
    const featureSettings = toolHandlers
      ? undefined
      : createMcpFeatureSettingsStore({ profile, youtubeDefault: enableYoutube, env });
    const handlers = toolHandlers ?? createMcpToolHandlers({
      authManager: auth,
      enableYoutube,
      featureSettings,
    });
    const server = createMcpServer({ toolHandlers: handlers });
    const runner = server.startStdio({ input: stdin, output: stdout });
    const onSignal = () => runner.stop();
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    try {
      await runner.done;
    } finally {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
    }
    return 0;
  }

  stderr.write(`Unknown command: ${command}\nRun \`mcp-gemini-app --help\` for usage.\n`);
  return 2;
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]);
  } catch {
    return fileURLToPath(import.meta.url) === process.argv[1];
  }
}

if (isMainModule()) {
  runMcpCli().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`Error: ${err?.message || String(err)}\n`);
      process.exitCode = 1;
    },
  );
}
