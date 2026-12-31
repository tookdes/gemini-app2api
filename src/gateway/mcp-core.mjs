import { EventEmitter } from 'node:events';
import { MODEL_SPECS, canonicalModel, isNativeYoutubeModeAllowed, extractPublicYouTubeVideoId } from '../openai-contract.mjs';
import { decodeImageDataUrl } from '../image-input.mjs';
import {
  IMAGE_GEN_ASPECT_RATIOS,
  MAX_IMAGE_GEN_REFERENCE_IMAGES,
  normalizeImageGenerationRequest,
} from './native-image-generation.mjs';

export const SUPPORTED_MCP_PROTOCOL_VERSIONS = Object.freeze([
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
]);
export const DEFAULT_MCP_PROTOCOL_VERSION = SUPPORTED_MCP_PROTOCOL_VERSIONS[0];
export const MAX_MCP_TOOL_IMAGES = 16;

export const MCP_THINKING_LEVEL_MAP = Object.freeze({
  off: 0,
  none: 0,
  minimal: 0,
  low: 1,
  medium: 2,
  high: 2,
  xhigh: 2,
});

export function buildMcpToolDefinitions({ allowLocalImagePaths = false, allowOutputPath = false, models = Object.keys(MODEL_SPECS), includeYoutube = false } = {}) {
  const imageItemProperties = {
    url: {
      type: 'string',
      description: 'Inline data:image/(png|jpeg|webp|gif);base64,... URL.',
    },
    ...(allowLocalImagePaths
      ? {
          path: {
            type: 'string',
            description: 'Local file path to a PNG, JPEG, WebP, or GIF image (up to 20 MiB).',
          },
        }
      : {}),
  };

  return Object.freeze([
    {
      name: 'ask_gemini',
      description:
        'Ask Google Gemini (512k context Gemini Neon / Carbon / Hydrogen, Flash Lite, or Auto) for a second opinion, code/architecture review, long-document analysis, or multimodal image inspection.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['prompt'],
        properties: {
          prompt: {
            type: 'string',
            description: 'The prompt, question, or content to send to Gemini.',
          },
          system: {
            type: 'string',
            description: 'Optional system instructions to guide Gemini.',
          },
          model: {
            type: 'string',
            enum: [...models],
            description:
              'Model ID: gemini-neon (default, highest capability, 512k), gemini-carbon (code and complex work, eligible Google AI Pro / Ultra accounts, 512k), gemini-hydrogen (fast, 512k), gemini-flash-lite (lightweight, 128k)' +
              (models.includes('gemini-auto') ? ', or gemini-auto (dynamic routing / Free tier).' : '.'),
          },
          thinking_level: {
            oneOf: [
              { type: 'integer', minimum: 0, maximum: 2 },
              { type: 'string', enum: ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh'] },
            ],
            description: 'Thinking depth: 0/off/minimal, 1/low, or 2/medium/high (default: 2).',
          },
          images: {
            type: 'array',
            maxItems: MAX_MCP_TOOL_IMAGES,
            description: allowLocalImagePaths
              ? 'Optional images (up to 16 PNG/JPEG/WebP/GIF files or data:image/... URLs).'
              : 'Optional inline images (up to 16 PNG/JPEG/WebP/GIF data:image/... URLs).',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: imageItemProperties,
            },
          },
        },
      },
    },
    {
      name: 'gemini_search',
      description:
        'Run a Google Search-grounded query through Gemini Hydrogen (native_search) and return an answer with verified source citations.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['query'],
        properties: {
          query: {
            type: 'string',
            description: 'Public web search question or topic (max ~16 KiB).',
          },
          system: {
            type: 'string',
            description: 'Optional formatting or conciseness instructions.',
          },
        },
      },
    },
    ...(includeYoutube
      ? [
          {
            name: 'gemini_youtube',
            description:
              'Watch and analyze a public YouTube video (visuals, audio, transcript, and timestamps) via Gemini native youtube_tool with automatic conversation cleanup.',
            inputSchema: {
              type: 'object',
              additionalProperties: false,
              required: ['url'],
              properties: {
                url: {
                  type: 'string',
                  description: 'Public YouTube video URL (youtube.com/watch?v=..., youtu.be/..., youtube.com/shorts/..., or youtube.com/live/...).',
                },
                prompt: {
                  type: 'string',
                  description: 'Question or analysis request for the video (default: summarize key takeaways with timestamps).',
                },
                system: {
                  type: 'string',
                  description: 'Optional formatting or conciseness instructions.',
                },
                model: {
                  type: 'string',
                  enum: ['gemini-hydrogen', 'gemini-neon'],
                  description: 'Model ID: gemini-hydrogen (default, fast) or gemini-neon (thinking level 2).',
                },
                thinking_level: {
                  oneOf: [
                    { type: 'integer', minimum: 0, maximum: 2 },
                    { type: 'string', enum: ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh'] },
                  ],
                  description: 'Thinking depth: 0..2 on gemini-hydrogen (default: 1), or 2 on gemini-neon.',
                },
              },
            },
          },
        ]
      : []),
    {
      name: 'gemini_generate_image',
      description:
        'Generate or edit a high-resolution image using Gemini App native Nano Banana (Imagen) with temporaryChat: true (leaves no conversation history). Supports optional reference images for editing and aspect ratios.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['prompt'],
        properties: {
          prompt: {
            type: 'string',
            description: 'Description of the image to generate, or editing instructions when reference `images` are provided.',
          },
          aspect_ratio: {
            type: 'string',
            enum: [...IMAGE_GEN_ASPECT_RATIOS],
            description: 'Optional output aspect ratio (e.g. "1:1", "16:9", "9:16", "4:3", "3:4").',
          },
          images: {
            type: 'array',
            maxItems: MAX_IMAGE_GEN_REFERENCE_IMAGES,
            description: allowLocalImagePaths
              ? `Optional reference images (up to ${MAX_IMAGE_GEN_REFERENCE_IMAGES} PNG/JPEG/WebP/GIF files or data:image/... URLs) for image editing or style reference.`
              : `Optional reference images (up to ${MAX_IMAGE_GEN_REFERENCE_IMAGES} inline PNG/JPEG/WebP/GIF data:image/... URLs) for image editing or style reference.`,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: imageItemProperties,
            },
          },
          ...(allowOutputPath
            ? {
                output_path: {
                  type: 'string',
                  description:
                    'Optional local file path where the generated image should be saved (defaults to a temporary file in the system temp directory).',
                },
              }
            : {}),
        },
      },
    },
    {
      name: 'gemini_quota',
      description:
        'Check Google Gemini account/pool availability, subscription tier, and saved or live quota windows.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {},
      },
    },
  ]);
}

export function normalizeMcpThinkingLevel(raw) {
  if (raw === undefined || raw === null) return 2;
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 && raw <= 2) return raw;
  if (typeof raw === 'string') {
    const key = raw.trim().toLowerCase();
    if (Object.hasOwn(MCP_THINKING_LEVEL_MAP, key)) return MCP_THINKING_LEVEL_MAP[key];
  }
  throw Object.assign(
    new Error('Invalid `thinking_level`: expected 0..2 or one of off, none, minimal, low, medium, high, xhigh'),
    { code: 'INVALID_THINKING_LEVEL' },
  );
}

export function formatMcpCitationsMarkdown(annotations) {
  if (!Array.isArray(annotations) || !annotations.length) return '';
  const seen = new Set();
  const lines = [];
  for (const item of annotations) {
    const citation = item?.url_citation ?? item;
    const url = typeof citation?.url === 'string' ? citation.url.trim() : '';
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const title = typeof citation?.title === 'string' && citation.title.trim() ? citation.title.trim() : url;
    lines.push(`- [${title}](${url})`);
  }
  return lines.length ? `\n\n### Sources\n${lines.join('\n')}` : '';
}

export function normalizeAskGeminiArgs(args, { allowedModels = Object.keys(MODEL_SPECS), loadImages } = {}) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw Object.assign(new Error('Invalid arguments object'), { code: 'INVALID_ARGUMENTS' });
  }
  const prompt = typeof args.prompt === 'string' ? args.prompt : '';
  if (!prompt.trim()) {
    throw Object.assign(new Error('`prompt` must be a non-empty string'), { code: 'INVALID_ARGUMENTS' });
  }
  const system = args.system === undefined ? '' : typeof args.system === 'string' ? args.system : null;
  if (system === null) {
    throw Object.assign(new Error('`system` must be a string'), { code: 'INVALID_ARGUMENTS' });
  }
  const rawModel = args.model === undefined ? 'gemini-neon' : args.model;
  if (typeof rawModel !== 'string') {
    throw Object.assign(new Error('`model` must be a string'), { code: 'UNSUPPORTED_MODEL' });
  }
  const model = canonicalModel(rawModel.trim());
  if (!allowedModels.includes(model)) {
    throw Object.assign(new Error(`Unsupported model "${rawModel}". Supported: ${allowedModels.join(', ')}`), {
      code: 'UNSUPPORTED_MODEL',
    });
  }
  const thinkingLevel = normalizeMcpThinkingLevel(args.thinking_level);
  const imageParts = loadImages ? loadImages(args.images) : loadInlineOnlyImageParts(args.images);
  const messages = [];
  if (system.trim()) messages.push({ role: 'system', content: system });
  messages.push({
    role: 'user',
    content: imageParts.length ? [{ type: 'text', text: prompt }, ...imageParts] : prompt,
  });
  return {
    model,
    messages,
    ...(model === 'gemini-auto' ? {} : { thinking_level: thinkingLevel }),
  };
}

export function normalizeGeminiSearchArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw Object.assign(new Error('Invalid arguments object'), { code: 'INVALID_ARGUMENTS' });
  }
  const query = typeof args.query === 'string' ? args.query : '';
  if (!query.trim()) {
    throw Object.assign(new Error('`query` must be a non-empty string'), { code: 'INVALID_ARGUMENTS' });
  }
  const system = args.system === undefined ? '' : typeof args.system === 'string' ? args.system : null;
  if (system === null) {
    throw Object.assign(new Error('`system` must be a string'), { code: 'INVALID_ARGUMENTS' });
  }
  const messages = [];
  if (system.trim()) messages.push({ role: 'system', content: system });
  messages.push({ role: 'user', content: query });
  return {
    model: 'gemini-hydrogen',
    thinking_level: 1,
    native_search: true,
    messages,
  };
}

export function normalizeGeminiYoutubeArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw Object.assign(new Error('Invalid arguments object'), { code: 'INVALID_ARGUMENTS' });
  }
  const videoId = extractPublicYouTubeVideoId(args.url);
  if (!videoId) {
    throw Object.assign(
      new Error('Invalid `url` (INVALID_YOUTUBE_URL): expected a public YouTube video URL (youtube.com/watch?v=..., youtu.be/..., youtube.com/shorts/..., or youtube.com/live/...).'),
      { code: 'INVALID_YOUTUBE_URL', status: 400 },
    );
  }
  const canonicalUrl = `https://www.youtube.com/watch?v=${videoId}`;
  const rawPrompt = args.prompt === undefined ? '' : typeof args.prompt === 'string' ? args.prompt.trim() : null;
  if (rawPrompt === null) {
    throw Object.assign(new Error('`prompt` must be a string'), { code: 'INVALID_ARGUMENTS' });
  }
  const system = args.system === undefined ? '' : typeof args.system === 'string' ? args.system : null;
  if (system === null) {
    throw Object.assign(new Error('`system` must be a string'), { code: 'INVALID_ARGUMENTS' });
  }
  const rawModel = args.model === undefined ? 'gemini-hydrogen' : args.model;
  if (typeof rawModel !== 'string') {
    throw Object.assign(new Error('`model` must be a string'), { code: 'UNSUPPORTED_MODEL' });
  }
  const model = canonicalModel(rawModel.trim());
  const defaultThinking = model === 'gemini-hydrogen' ? 1 : 2;
  const thinkingLevel = args.thinking_level === undefined || args.thinking_level === null
    ? defaultThinking
    : normalizeMcpThinkingLevel(args.thinking_level);
  if (!isNativeYoutubeModeAllowed(model, thinkingLevel)) {
    throw Object.assign(
      new Error(`Unsupported model/thinking_level for gemini_youtube (${model}, level ${thinkingLevel}). Supported: gemini-hydrogen (0..2) or gemini-neon (2).`),
      { code: 'UNSUPPORTED_NATIVE_YOUTUBE_MODE' },
    );
  }
  const userText = rawPrompt
    ? `Analyze this YouTube video (${canonicalUrl}): ${rawPrompt}`
    : `Watch and summarize this YouTube video (${canonicalUrl}) with key takeaways and timestamps.`;
  const messages = [];
  if (system.trim()) messages.push({ role: 'system', content: system });
  messages.push({ role: 'user', content: userText });
  return {
    model,
    thinking_level: thinkingLevel,
    native_youtube: true,
    messages,
  };
}

export function normalizeGeminiGenerateImageArgs(
  args,
  {
    allowOutputPath = false,
    allowAutoModel = false,
    maxPromptBytes,
    maxReferenceImages = MAX_IMAGE_GEN_REFERENCE_IMAGES,
    defaultModel = 'nano-banana',
    loadReferenceImages,
  } = {},
) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw Object.assign(new Error('Invalid arguments object'), { code: 'INVALID_ARGUMENTS' });
  }
  const outputPath = args.output_path === undefined || args.output_path === null
    ? null
    : typeof args.output_path === 'string' && args.output_path.trim()
      ? args.output_path.trim()
      : (() => {
          throw Object.assign(new Error('`output_path` must be a non-empty string'), { code: 'INVALID_ARGUMENTS' });
        })();
  if (outputPath && !allowOutputPath) {
    throw Object.assign(
      new Error('`output_path` is only supported in local stdio MCP mode, not on HTTP /mcp.'),
      { code: 'OUTPUT_PATH_DISABLED' },
    );
  }
  const effectiveMaxRefs =
    Number.isSafeInteger(maxReferenceImages) && maxReferenceImages > 0
      ? Math.min(maxReferenceImages, MAX_IMAGE_GEN_REFERENCE_IMAGES)
      : MAX_IMAGE_GEN_REFERENCE_IMAGES;
  let rawImages;
  if (args.images !== undefined) {
    if (!Array.isArray(args.images)) {
      throw Object.assign(new Error('`images` must be an array'), { code: 'INVALID_ARGUMENTS' });
    }
    if (args.images.length > effectiveMaxRefs) {
      throw Object.assign(
        new Error(`Too many reference images (max ${effectiveMaxRefs})`),
        { code: 'IMAGE_COUNT_EXCEEDED' },
      );
    }
    rawImages = loadReferenceImages
      ? loadReferenceImages(args.images)
      : loadInlineOnlyImageParts(args.images).map((part) => part.image_url.url);
  }
  const normalized = normalizeImageGenerationRequest(
    {
      prompt: args.prompt,
      model: defaultModel,
      ...(args.aspect_ratio !== undefined ? { aspect_ratio: args.aspect_ratio } : {}),
      ...(rawImages !== undefined ? { images: rawImages } : {}),
    },
    {
      maxReferenceImages: effectiveMaxRefs,
      defaultModel,
      allowAutoModel,
      ...(maxPromptBytes !== undefined ? { maxPromptBytes } : {}),
    },
  );
  return { ...normalized, outputPath };
}

export function loadInlineOnlyImageParts(images) {
  if (images === undefined) return [];
  if (!Array.isArray(images)) {
    throw Object.assign(new Error('`images` must be an array'), { code: 'INVALID_ARGUMENTS' });
  }
  if (images.length > MAX_MCP_TOOL_IMAGES) {
    throw Object.assign(new Error(`Too many images (max ${MAX_MCP_TOOL_IMAGES})`), { code: 'IMAGE_COUNT_EXCEEDED' });
  }
  const parts = [];
  for (const item of images) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw Object.assign(new Error('Each image entry must be an object with `url`'), { code: 'INVALID_ARGUMENTS' });
    }
    if (item.path !== undefined) {
      throw Object.assign(
        new Error('Local filesystem `images[].path` is disabled on HTTP /mcp; pass inline `data:image/...` in `url` instead.'),
        { code: 'LOCAL_IMAGE_PATH_DISABLED' },
      );
    }
    if (typeof item.url !== 'string' || !item.url.trim()) {
      throw Object.assign(new Error('Each image entry must specify an inline `data:image/...` `url`'), {
        code: 'INVALID_ARGUMENTS',
      });
    }
    const decoded = decodeImageDataUrl(item.url.trim());
    parts.push({ type: 'image_url', image_url: { url: decoded.url, detail: 'auto' } });
  }
  return parts;
}

export function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

export function jsonRpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

export function createMcpDispatcher({ toolHandlers, name = 'gemini-app2api', version = '1.0.0' } = {}) {
  const hasDynamicTools = typeof toolHandlers?.getTools === 'function';
  if (
    !toolHandlers ||
    typeof toolHandlers.callTool !== 'function' ||
    (!hasDynamicTools && !Array.isArray(toolHandlers.tools))
  ) {
    throw new TypeError('toolHandlers with tools[] (or getTools()) and callTool() is required');
  }

  const resolveTools = () => {
    const raw = hasDynamicTools ? toolHandlers.getTools() : toolHandlers.tools;
    return Array.isArray(raw) ? raw : [];
  };
  const supportsToolsListChanged = typeof toolHandlers?.onToolsChanged === 'function';

  const inflight = new Map();
  let clientSupportsMcpApps = false;

  function detectMcpAppsCapability(params) {
    const caps = params?.capabilities;
    if (!caps || typeof caps !== 'object') return false;
    const ext = caps.extensions && typeof caps.extensions === 'object' ? caps.extensions : null;
    const exp = caps.experimental && typeof caps.experimental === 'object' ? caps.experimental : null;
    return Boolean(
      (ext && Object.hasOwn(ext, 'io.modelcontextprotocol/ui') && ext['io.modelcontextprotocol/ui']) ||
      (exp && Object.hasOwn(exp, 'io.modelcontextprotocol/ui') && exp['io.modelcontextprotocol/ui']) ||
      (ext && Object.hasOwn(ext, 'com.google.antigravity/ui') && ext['com.google.antigravity/ui']) ||
      (exp && Object.hasOwn(exp, 'com.google.antigravity/ui') && exp['com.google.antigravity/ui']),
    );
  }

  function isAppOnlyTool(tool) {
    const vis = tool?._meta?.ui?.visibility;
    return Array.isArray(vis) && vis.length > 0 && !vis.includes('model') && vis.includes('app');
  }

  async function handleMessage(message, { signal: outerSignal } = {}) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      return jsonRpcError(null, -32600, 'Invalid Request');
    }
    const hasId = Object.hasOwn(message, 'id') && message.id !== undefined;
    const id = hasId ? message.id : null;
    if (message.jsonrpc !== '2.0' || typeof message.method !== 'string' || !message.method) {
      return jsonRpcError(hasId ? id : null, -32600, 'Invalid Request');
    }

    const { method, params } = message;

    if (method === 'notifications/initialized') return null;
    if (method === 'notifications/cancelled') {
      const targetId = params?.requestId;
      if (targetId !== undefined && inflight.has(targetId)) {
        try {
          inflight.get(targetId).abort(new Error(params?.reason || 'Cancelled by client'));
        } catch {}
      }
      return null;
    }
    if (!hasId) return null;

    const hasResources =
      Array.isArray(toolHandlers?.resources) &&
      toolHandlers.resources.length > 0 &&
      typeof toolHandlers?.readResource === 'function';

    if (method === 'initialize') {
      const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion.trim() : '';
      const protocolVersion = SUPPORTED_MCP_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : DEFAULT_MCP_PROTOCOL_VERSION;
      clientSupportsMcpApps = detectMcpAppsCapability(params);
      return jsonRpcResult(id, {
        protocolVersion,
        capabilities: {
          tools: supportsToolsListChanged ? { listChanged: true } : {},
          ...(hasResources ? { resources: {} } : {}),
        },
        serverInfo: { name, version },
      });
    }

    if (method === 'ping') return jsonRpcResult(id, {});
    if (method === 'tools/list') {
      const list = resolveTools().filter((tool) => clientSupportsMcpApps || !isAppOnlyTool(tool));
      return jsonRpcResult(id, { tools: list });
    }

    if (hasResources && method === 'resources/list') {
      return jsonRpcResult(id, { resources: toolHandlers.resources });
    }

    if (hasResources && method === 'resources/read') {
      const uri = typeof params?.uri === 'string' ? params.uri : '';
      if (!uri) return jsonRpcError(id, -32602, 'Invalid params: resource `uri` is required');
      try {
        const result = await toolHandlers.readResource(uri);
        if (!result) return jsonRpcError(id, -32002, `Resource not found: ${uri}`);
        return jsonRpcResult(id, result);
      } catch (err) {
        return jsonRpcError(id, -32002, err?.message || `Resource not found: ${uri}`);
      }
    }

    if (method === 'tools/call') {
      const toolName = typeof params?.name === 'string' ? params.name : '';
      if (!toolName) return jsonRpcError(id, -32602, 'Invalid params: tool `name` is required');
      const toolDef = resolveTools().find((t) => t.name === toolName) ?? null;
      if (toolDef && isAppOnlyTool(toolDef) && !clientSupportsMcpApps) {
        return jsonRpcResult(id, {
          isError: true,
          content: [{ type: 'text', text: `Tool \`${toolName}\` is only available from an interactive MCP App UI.` }],
        });
      }
      const toolArgs = params?.arguments === undefined ? {} : params.arguments;
      if (!toolArgs || typeof toolArgs !== 'object' || Array.isArray(toolArgs)) {
        return jsonRpcError(id, -32602, 'Invalid params: `arguments` must be an object');
      }
      const controller = new AbortController();
      const onOuterAbort = () => controller.abort(outerSignal.reason);
      if (outerSignal) {
        if (outerSignal.aborted) controller.abort(outerSignal.reason);
        else outerSignal.addEventListener('abort', onOuterAbort, { once: true });
      }
      inflight.set(id, controller);
      try {
        const result = await toolHandlers.callTool(toolName, toolArgs, {
          signal: controller.signal,
          clientSupportsMcpApps,
        });
        if (controller.signal.aborted) return null;
        return jsonRpcResult(id, result);
      } catch (err) {
        if (controller.signal.aborted) return null;
        return jsonRpcResult(id, {
          isError: true,
          content: [{ type: 'text', text: err?.message || 'Tool execution failed' }],
        });
      } finally {
        if (outerSignal) outerSignal.removeEventListener('abort', onOuterAbort);
        inflight.delete(id);
      }
    }

    return jsonRpcError(id, -32601, `Method not found: ${method}`);
  }

  function cancelAll() {
    for (const controller of inflight.values()) {
      try {
        controller.abort(new Error('Server shutting down'));
      } catch {}
    }
    inflight.clear();
  }

  return { name, version, handleMessage, cancelAll };
}

/** In-memory HTTP response sink so Gateway POST /mcp can invoke execute() directly with zero loopback hops. */
export function createCaptureResponse() {
  const res = new EventEmitter();
  const headers = new Map();
  const chunks = [];
  res.statusCode = 200;
  res.headersSent = false;
  res.writableEnded = false;
  res.destroyed = false;
  res.writableNeedDrain = false;
  res.setHeader = (k, v) => { headers.set(String(k).toLowerCase(), v); };
  res.getHeader = (k) => headers.get(String(k).toLowerCase());
  res.writeHead = (code, hdrs = {}) => {
    res.statusCode = code;
    res.headersSent = true;
    for (const [k, v] of Object.entries(hdrs)) headers.set(String(k).toLowerCase(), v);
    return res;
  };
  res.write = (chunk) => {
    if (res.destroyed || res.writableEnded) return false;
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
    return true;
  };
  res.end = (chunk) => {
    if (chunk !== undefined) res.write(chunk);
    res.headersSent = true;
    res.writableEnded = true;
    res.emit('finish');
    return res;
  };
  res.destroy = () => {
    res.destroyed = true;
    res.emit('close');
    return res;
  };
  res.bodyText = () => Buffer.concat(chunks).toString('utf8');
  return res;
}

/** Sanitized pool-level quota summary for Gateway POST /mcp (never exposes emails, labels, tokens, or account IDs). */
export function formatGatewayPoolQuotaSummary({ overviewData, accountsList = [] } = {}) {
  const avail = overviewData?.availability || {};
  const enabledAccounts = (Array.isArray(accountsList) ? accountsList : []).filter(
    acc => acc && typeof acc === 'object' && acc.enabled !== false &&
      !(typeof acc.status === 'string' && acc.status.trim().toLowerCase() === 'disabled'),
  );
  const tierCounts = new Map();
  let remainingKnown = 0;
  let remainingSum = 0;
  let snapshotCount = 0;
  let usageRowsAccountCount = 0;
  for (const acc of enabledAccounts) {
    const tier = acc?.subscription?.tier || 'unknown';
    tierCounts.set(tier, (tierCounts.get(tier) || 0) + 1);
    const q = acc?.quota;
    const pct = q?.remainingPercent;
    const hasRows = Array.isArray(q?.usageRows) && q.usageRows.length > 0;
    const hasBudgets = Array.isArray(q?.budgets) && q.budgets.length > 0;
    const hasOfficialSnapshot = Boolean(q && (typeof pct === 'number' || hasRows || hasBudgets || q.source === 'official'));
    if (hasOfficialSnapshot) snapshotCount++;
    if (hasRows || hasBudgets) usageRowsAccountCount++;
    if (typeof pct === 'number' && Number.isFinite(pct)) {
      remainingKnown++;
      remainingSum += pct;
    }
  }
  const lines = [
    `Gemini App2API Pool Status (v${overviewData?.version || 'unknown'})`,
    `- Ready: ${overviewData?.ready ? 'yes' : 'no'}`,
    `- Eligible accounts: ${avail.eligibleAccounts ?? 0} / ${enabledAccounts.length} total (${avail.verifiedAccounts ?? 0} verified)`,
  ];
  if (tierCounts.size) {
    const tiers = [...tierCounts.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, n]) => `${k}: ${n}`)
      .join(', ');
    lines.push(`- Subscription tiers: ${tiers}`);
  }
  if (remainingKnown > 0) {
    lines.push(`- Saved remaining quota (avg across ${remainingKnown} account(s)): ${Math.round(remainingSum / remainingKnown)}%`);
  } else if (snapshotCount > 0) {
    lines.push(
      `- Saved quota snapshots: ${snapshotCount} account(s) recorded${usageRowsAccountCount ? ` (${usageRowsAccountCount} with detailed usage windows/budgets, not reducible to a single percentage; inspect in /admin Accounts)` : ''}`,
    );
  } else {
    lines.push('- Saved quota snapshots: none recorded yet (refresh in /admin Accounts to fetch live Google usage)');
  }
  return lines.join('\n');
}
