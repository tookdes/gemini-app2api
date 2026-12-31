import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse, lengthDelimited as m, varintField as v } from '../native-wire/protobuf.mjs';
import {
  buildRequestMetadata,
  buildClientGenerate,
  decodeGeneratedImagesFromClientGenerateResponse,
} from '../native-wire/robin-current.mjs';
import { buildConsumerToolInitial } from '../native-wire/consumer-tool-codec.mjs';
import {
  normalizeImageGenerationRequest,
  validateGeneratedImageUrl,
  downloadGeneratedImage,
  runNativeImageGeneration,
  classifyNativeTurnEnd,
} from '../src/gateway/native-image-generation.mjs';
import { createMcpDispatcher } from '../src/gateway/mcp-core.mjs';
import { createGateway } from '../src/gateway/app.mjs';
import { StateStore } from '../src/gateway/state.mjs';
import { createMcpToolHandlers } from '../extensions/mcp/tools.js';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG.toString('base64')}`;
const SAMPLE_GG_DL_URL =
  'https://lh3.googleusercontent.com/gg-dl/AHlF8Zd67UPyNJ2cZ3oxuGpSvcXEoJqncSx0qgU0EyrCoCl_PjMmaWHt';

function decodePackedVarints(buf) {
  const out = [];
  let i = 0;
  while (i < buf.length) {
    let val = 0;
    let shift = 0;
    while (i < buf.length) {
      const b = buf[i++];
      val |= (b & 127) << shift;
      if (!(b & 128)) break;
      shift += 7;
    }
    out.push(val);
  }
  return out;
}

function buildImageGenResponseFrame({
  url = SAMPLE_GG_DL_URL,
  mimeType = 'image/png',
  imageId = 'im_synthetic_1234',
  generator = 'imagen_default.ultra',
  width = 2048,
  height = 2048,
  fileSize = TINY_PNG.length,
  attribution = 'Used Nano Banana 3 model',
  displayName = 'Nano Banana 3',
  text = '\n\nhttp://googleusercontent.com/generated_image_content/0\n\n',
  includeImage = true,
} = {}) {
  const dims = Buffer.concat([v(1, width), v(2, height), v(3, fileSize)]);
  const asset = Buffer.concat([
    m(4, Buffer.from(url)),
    m(12, Buffer.from(mimeType)),
    m(16, dims),
  ]);
  const content31 = Buffer.concat([
    m(1, m(4, asset)),
    m(4, m(19, Buffer.from(generator))),
    m(9, Buffer.from(imageId)),
  ]);
  const genImg = Buffer.concat([
    m(1, Buffer.from(url)),
    m(3, m(1, content31)),
    m(8, m(12, Buffer.from(mimeType))),
    m(10, Buffer.from(imageId)),
  ]);
  const msgTree = m(1, m(21, m(1, genImg)));
  const modelResp = Buffer.concat([
    m(1, Buffer.from('rc_img_1')),
    m(2, m(1, Buffer.from(text))),
    ...(includeImage ? [m(5, msgTree)] : []),
  ]);
  const inner = Buffer.concat([
    m(1, modelResp),
    v(9, 1),
    m(30, Buffer.from(attribution)),
    m(52, Buffer.from(displayName)),
  ]);
  return m(1003, m(1, inner));
}

function makeFakeTurn(frames, endEvent = { type: 'end', httpStatus: 200, grpcStatus: 0 }) {
  return {
    events: (async function* () {
      for (const bytes of frames) yield { type: 'frame', bytes };
      yield endEvent;
    })(),
    cancel() {},
  };
}

test('wire codec encodes pinned [1, 374, 579] capabilities, generate_message_tree in full initial envelope, and decodes MessageTree GeneratedImage', () => {
  const meta = buildRequestMetadata({
    clientType: 21,
    languageCode: 'en',
    imageGenerationCapabilities: true,
  });
  const capWrap = parse(meta).find((f) => f.number === 6 && f.wire === 2);
  assert.ok(capWrap);
  const capPacked = parse(capWrap.payload).find((f) => f.number === 2 && f.wire === 2);
  assert.ok(capPacked);
  // Pin independently against verified wire capability enum numbers (never compare against exported constant).
  assert.deepEqual(decodePackedVarints(capPacked.payload), [1, 374, 579]);

  const cg = buildClientGenerate({
    userText: 'Generate a red apple',
    disableNativeTools: false,
    temporaryChat: true,
    generateMessageTree: true,
  });
  const rendererPrefs = parse(cg).find((f) => f.number === 8 && f.wire === 2);
  assert.ok(rendererPrefs);
  const genTree = parse(rendererPrefs.payload).find((f) => f.number === 1 && f.wire === 0);
  assert.equal(genTree?.payload?.[0], 1);

  // Parse the FULL buildConsumerToolInitial wire envelope to verify capabilities and renderer_preferences reach the final request.
  const initial = buildConsumerToolInitial({
    userText: 'Edit this apple',
    images: [{ blobId: 'blob_1', mimeType: 'image/png' }],
    modeCategory: 1,
    thinkingLevel: 0,
    temporaryChat: true,
    allowNativeTools: true,
    nativeToolMode: 'image_generation',
  });
  const ext1000 = parse(initial).find((f) => f.number === 1000 && f.wire === 2);
  assert.ok(ext1000);
  const initFields = parse(ext1000.payload);
  const topMeta = initFields.find((f) => f.number === 1 && f.wire === 2);
  const topCaps = parse(parse(topMeta.payload).find((f) => f.number === 6).payload).find((f) => f.number === 2);
  assert.deepEqual(decodePackedVarints(topCaps.payload), [1, 374, 579]);
  const ext1001 = initFields.find((f) => f.number === 1001 && f.wire === 2);
  const innerCg = parse(ext1001.payload).find((f) => f.number === 1 && f.wire === 2);
  const innerCgFields = parse(innerCg.payload);
  const innerRendererPrefs = innerCgFields.find((f) => f.number === 8 && f.wire === 2);
  assert.equal(parse(innerRendererPrefs.payload).find((f) => f.number === 1)?.payload?.[0], 1);

  assert.throws(
    () =>
      buildConsumerToolInitial({
        userText: 'Bad media',
        images: [{ blobId: 'blob_2', mimeType: 'audio/mpeg' }],
        modeCategory: 1,
        thinkingLevel: 0,
        temporaryChat: true,
        allowNativeTools: true,
        nativeToolMode: 'image_generation',
      }),
    (err) => err?.code === 'NATIVE_IMAGE_GENERATION_MEDIA_UNSUPPORTED',
  );

  // Decode generated image from synthetic response
  const frame = buildImageGenResponseFrame();
  const inner = parse(parse(frame)[0].payload)[0].payload;
  const decoded = decodeGeneratedImagesFromClientGenerateResponse(inner);
  assert.equal(decoded.length, 1);
  assert.equal(decoded[0].url, SAMPLE_GG_DL_URL);
  assert.equal(decoded[0].mimeType, 'image/png');
  assert.equal(decoded[0].imageId, 'im_synthetic_1234');
  assert.equal(decoded[0].generator, 'imagen_default.ultra');
  assert.equal(decoded[0].width, 2048);
  assert.equal(decoded[0].height, 2048);
});

test('normalizeImageGenerationRequest, classifyNativeTurnEnd, and validateGeneratedImageUrl enforce strict contracts', () => {
  const req1 = normalizeImageGenerationRequest({
    prompt: 'A cute dragon icon',
    size: '1792x1024',
  });
  assert.equal(req1.model, 'nano-banana');
  assert.equal(req1.aspectRatio, '16:9');
  assert.equal(req1.responseFormat, 'b64_json');
  assert.match(req1.effectivePrompt, /Aspect ratio: 16:9/);

  assert.throws(
    () => normalizeImageGenerationRequest({ prompt: 'x'.repeat(200) }, { maxPromptBytes: 100 }),
    (err) => err?.code === 'PROMPT_TOO_LARGE' && err?.status === 413,
  );
  assert.throws(
    () => normalizeImageGenerationRequest({ prompt: 'hi', response_format: 'url' }),
    (err) => err?.code === 'UNSUPPORTED_RESPONSE_FORMAT' && err?.status === 400,
  );
  assert.throws(
    () => normalizeImageGenerationRequest({ prompt: 'hi', n: 2 }),
    (err) => err?.code === 'UNSUPPORTED_IMAGE_COUNT' && err?.status === 400,
  );
  assert.throws(
    () => normalizeImageGenerationRequest({ prompt: 'hi', size: '1024x1024', aspect_ratio: '16:9' }),
    (err) => err?.code === 'CONFLICTING_ASPECT_RATIO' && err?.status === 400,
  );
  assert.throws(
    () =>
      normalizeImageGenerationRequest({
        prompt: 'hi',
        images: [TINY_PNG_DATA_URL, TINY_PNG_DATA_URL, TINY_PNG_DATA_URL, TINY_PNG_DATA_URL, TINY_PNG_DATA_URL],
      }),
    (err) => err?.code === 'IMAGE_COUNT_EXCEEDED' && err?.status === 413,
  );

  // Terminal status classification (P1-2)
  assert.equal(classifyNativeTurnEnd({ httpStatus: 200, grpcStatus: 0 }), null);
  assert.equal(classifyNativeTurnEnd({ httpStatus: 200, grpcStatus: 16 })?.code, 'NATIVE_PERMISSION_OR_AUTH');
  assert.equal(classifyNativeTurnEnd({ httpStatus: 200, grpcStatus: 7 })?.code, 'NATIVE_PERMISSION_OR_AUTH');
  assert.equal(classifyNativeTurnEnd({ httpStatus: 401, grpcStatus: null })?.code, 'NATIVE_PERMISSION_OR_AUTH');
  assert.equal(classifyNativeTurnEnd({ httpStatus: 200, grpcStatus: 8 })?.code, 'NATIVE_QUOTA_EXHAUSTED');
  assert.equal(classifyNativeTurnEnd({ httpStatus: 429, grpcStatus: null })?.status, 429);
  assert.equal(classifyNativeTurnEnd({ httpStatus: 200, grpcStatus: 4 })?.code, 'NATIVE_TURN_TIMEOUT');
  assert.equal(classifyNativeTurnEnd({ httpStatus: 200, grpcStatus: 1 })?.code, 'REQUEST_CANCELLED');
  assert.equal(classifyNativeTurnEnd({ httpStatus: 200, grpcStatus: 14 })?.code, 'NATIVE_UPSTREAM_UNAVAILABLE');

  // URL allowlist
  assert.equal(validateGeneratedImageUrl(SAMPLE_GG_DL_URL), `${SAMPLE_GG_DL_URL}=s0`);
  assert.equal(validateGeneratedImageUrl(`${SAMPLE_GG_DL_URL}=s0`), `${SAMPLE_GG_DL_URL}=s0`);
  for (const bad of [
    'http://lh3.googleusercontent.com/gg-dl/AHlF8Zd67UPyNJ2cZ3oxuGpSvcXEoJqnc',
    'https://evil.example.com/gg-dl/AHlF8Zd67UPyNJ2cZ3oxuGpSvcXEoJqnc',
    'https://lh3.googleusercontent.com/other/AHlF8Zd67UPyNJ2cZ3oxuGpSvcXEoJqnc',
    'https://lh3.googleusercontent.com/gg-dl/AHlF8Zd67UPyNJ2cZ3oxuGpSvcXEoJqnc?foo=1',
    'https://lh3.googleusercontent.com:8443/gg-dl/AHlF8Zd67UPyNJ2cZ3oxuGpSvcXEoJqnc',
  ]) {
    assert.throws(
      () => validateGeneratedImageUrl(bad),
      (err) => err?.code === 'UNSAFE_GENERATED_IMAGE_URL' && err?.status === 502,
      `expected rejection for ${bad}`,
    );
  }
});

test('downloadGeneratedImage validates Bearer, redirects, HTTP 200 HTML/spoofed MIME, oversized responses, and cancels unconsumed body', async () => {
  let seenInit = null;
  let seenUrl = null;
  const ok = await downloadGeneratedImage(SAMPLE_GG_DL_URL, 'tok-secret-123', {
    fetchImpl: async (url, init) => {
      seenUrl = url;
      seenInit = init;
      return new Response(TINY_PNG, {
        status: 200,
        headers: { 'content-type': 'image/png', 'content-length': String(TINY_PNG.length) },
      });
    },
  });
  assert.equal(seenUrl, `${SAMPLE_GG_DL_URL}=s0`);
  assert.equal(seenInit.redirect, 'error');
  assert.equal(seenInit.headers.authorization, 'Bearer tok-secret-123');
  assert.equal(ok.mimeType, 'image/png');
  assert.equal(ok.width, 1);
  assert.equal(ok.height, 1);

  // Simulated redirect failure (Fetch throws TypeError on redirect:'error')
  await assert.rejects(
    () =>
      downloadGeneratedImage(SAMPLE_GG_DL_URL, 'tok-secret-123', {
        fetchImpl: async () => {
          throw new TypeError('Unexpected redirect');
        },
      }),
    (err) => err?.code === 'GENERATED_IMAGE_DOWNLOAD_FAILED' && err?.generationCommitted === true,
  );

  // HTTP 200 HTML rejected + unconsumed body cancelled
  let htmlCancelled = false;
  await assert.rejects(
    () =>
      downloadGeneratedImage(SAMPLE_GG_DL_URL, 'tok-secret-123', {
        fetchImpl: async () => ({
          status: 200,
          headers: new Headers({ 'content-type': 'text/html' }),
          bodyUsed: false,
          body: {
            getReader() {
              throw new Error('should not read unsupported MIME');
            },
            async cancel() {
              htmlCancelled = true;
            },
          },
        }),
      }),
    (err) => err?.code === 'UNSUPPORTED_IMAGE_FORMAT' && err?.status === 502,
  );
  assert.equal(htmlCancelled, true);

  // HTTP 200 image/png with bogus magic bytes (spoofed MIME) rejected
  await assert.rejects(
    () =>
      downloadGeneratedImage(SAMPLE_GG_DL_URL, 'tok-secret-123', {
        fetchImpl: async () =>
          new Response(Buffer.from('<html>not a png</html>'), {
            status: 200,
            headers: { 'content-type': 'image/png' },
          }),
      }),
    (err) => err?.code === 'UNSUPPORTED_IMAGE_FORMAT' && err?.status === 502,
  );

  // Declared oversized response rejected + body cancelled
  let oversizedCancelled = false;
  await assert.rejects(
    () =>
      downloadGeneratedImage(SAMPLE_GG_DL_URL, 'tok-secret-123', {
        maxBytes: 16,
        fetchImpl: async () => ({
          status: 200,
          headers: new Headers({ 'content-type': 'image/png', 'content-length': '999999' }),
          bodyUsed: false,
          body: {
            getReader() {
              throw new Error('should not read oversized body');
            },
            async cancel() {
              oversizedCancelled = true;
            },
          },
        }),
      }),
    (err) => err?.code === 'GENERATED_IMAGE_TOO_LARGE',
  );
  assert.equal(oversizedCancelled, true);

  // Download 403 maps to GENERATED_IMAGE_DOWNLOAD_AUTH (generationCommitted) + cancels body
  let authCancelled = false;
  await assert.rejects(
    () =>
      downloadGeneratedImage(SAMPLE_GG_DL_URL, 'tok-secret-123', {
        fetchImpl: async () => ({
          status: 403,
          headers: new Headers({ 'content-type': 'text/html' }),
          bodyUsed: false,
          body: {
            getReader() {
              throw new Error('should not read 403');
            },
            async cancel() {
              authCancelled = true;
            },
          },
        }),
      }),
    (err) => err?.code === 'GENERATED_IMAGE_DOWNLOAD_AUTH' && err?.generationCommitted === true,
  );
  assert.equal(authCancelled, true);
});

test('runNativeImageGeneration separates generation vs download retry, classifies terminal gRPC statuses, and detects malformed image blocks', async () => {
  const seenTurns = [];
  const seenUploads = [];
  const normalized = normalizeImageGenerationRequest({
    prompt: 'Make it green',
    aspect_ratio: '16:9',
    images: [TINY_PNG_DATA_URL],
  });

  // 1. Download 401 -> refreshes SAME account and retries download ONLY (1 generation, 2 downloads)
  let downloadCalls = 0;
  let refreshCalls = 0;
  const result = await runNativeImageGeneration('tok-img-1', normalized, {
    uploadImages: async (token, imgs) => {
      seenUploads.push({ token, count: imgs.length, mime: imgs[0].mimeType });
      return [{ blobId: 'blob_ref_1', mimeType: imgs[0].mimeType }];
    },
    openTurn: (token, opts) => {
      seenTurns.push({ token, opts });
      return makeFakeTurn([buildImageGenResponseFrame()]);
    },
    refreshAccessToken: async () => {
      refreshCalls++;
      return 'tok-img-refreshed';
    },
    downloadImage: async (_url, token) => {
      downloadCalls++;
      if (token === 'tok-img-1') {
        const err = new Error('GENERATED_IMAGE_DOWNLOAD_AUTH');
        err.code = 'GENERATED_IMAGE_DOWNLOAD_AUTH';
        err.status = 502;
        err.generationCommitted = true;
        throw err;
      }
      return { data: TINY_PNG, mimeType: 'image/png', width: 2720, height: 1530 };
    },
  });
  assert.equal(seenUploads.length, 1);
  assert.equal(seenTurns.length, 1);
  assert.equal(refreshCalls, 1);
  assert.equal(downloadCalls, 2);
  assert.equal(seenTurns[0].opts.temporaryChat, true);
  assert.equal(seenTurns[0].opts.nativeToolMode, 'image_generation');
  assert.equal(result.images[0].width, 2720);

  // 2. Persistent download 403 -> fails with GENERATED_IMAGE_DOWNLOAD_FAILED (502), never replays generation
  let genCountPersistent = 0;
  let dlCountPersistent = 0;
  await assert.rejects(
    () =>
      runNativeImageGeneration('tok-a', normalizeImageGenerationRequest({ prompt: 'a cat' }), {
        openTurn: () => {
          genCountPersistent++;
          return makeFakeTurn([buildImageGenResponseFrame()]);
        },
        refreshAccessToken: async () => 'tok-b',
        downloadImage: async () => {
          dlCountPersistent++;
          const err = new Error('GENERATED_IMAGE_DOWNLOAD_AUTH');
          err.code = 'GENERATED_IMAGE_DOWNLOAD_AUTH';
          err.status = 502;
          err.generationCommitted = true;
          throw err;
        },
      }),
    (err) => err?.code === 'GENERATED_IMAGE_DOWNLOAD_FAILED' && err?.generationCommitted === true,
  );
  assert.equal(genCountPersistent, 1);
  assert.equal(dlCountPersistent, 2);

  // 3. Non-zero gRPC terminal endEvent preserves auth/quota/timeout semantics (P1-2)
  await assert.rejects(
    () =>
      runNativeImageGeneration('tok-a', normalizeImageGenerationRequest({ prompt: 'a cat' }), {
        openTurn: () => makeFakeTurn([], { type: 'end', httpStatus: 200, grpcStatus: 16 }),
      }),
    (err) => err?.code === 'NATIVE_PERMISSION_OR_AUTH' && err?.status === 403,
  );
  await assert.rejects(
    () =>
      runNativeImageGeneration('tok-a', normalizeImageGenerationRequest({ prompt: 'a cat' }), {
        openTurn: () => makeFakeTurn([], { type: 'end', httpStatus: 200, grpcStatus: 8 }),
      }),
    (err) => err?.code === 'NATIVE_QUOTA_EXHAUSTED' && err?.status === 429,
  );
  await assert.rejects(
    () =>
      runNativeImageGeneration('tok-a', normalizeImageGenerationRequest({ prompt: 'a cat' }), {
        openTurn: () => makeFakeTurn([], { type: 'end', httpStatus: 200, grpcStatus: 4 }),
      }),
    (err) => err?.code === 'NATIVE_TURN_TIMEOUT' && err?.status === 504,
  );

  // 4. Malformed image block -> 502 NATIVE_IMAGE_RESPONSE_INVALID (P2-5, NOT 422 refusal)
  const truncatedBlock = m(1003, m(1, Buffer.concat([
    m(1, Buffer.concat([
      m(1, Buffer.from('rc_bad')),
      m(2, m(1, Buffer.from('Some text'))),
      m(5, m(1, m(21, Buffer.from([0x0a, 0xff, 0xff])))), // truncated varint length inside ImageGenerationBlock
    ])),
    v(9, 1),
  ])));
  await assert.rejects(
    () =>
      runNativeImageGeneration('tok-a', normalizeImageGenerationRequest({ prompt: 'a cat' }), {
        openTurn: () => makeFakeTurn([truncatedBlock]),
      }),
    (err) => err?.code === 'NATIVE_IMAGE_RESPONSE_INVALID' && err?.status === 502,
  );

  // 5. Text-only refusal (no malformed frame) -> 422 IMAGE_GENERATION_NO_IMAGE
  await assert.rejects(
    () =>
      runNativeImageGeneration('tok-img-1', normalizeImageGenerationRequest({ prompt: 'blocked prompt' }), {
        openTurn: () =>
          makeFakeTurn([
            buildImageGenResponseFrame({
              includeImage: false,
              text: 'I cannot generate that image due to safety guidelines.',
            }),
          ]),
      }),
    (err) => err?.code === 'IMAGE_GENERATION_NO_IMAGE' && err?.status === 422,
  );
});

test('MCP dispatcher requires explicit UI capability (Antigravity clientInfo.name alone does NOT unlock app-only tools)', async () => {
  const dispatcher = createMcpDispatcher({
    toolHandlers: {
      tools: [
        { name: 'gemini_account', inputSchema: { type: 'object', properties: {} } },
        {
          name: 'gemini_account_ui_action',
          inputSchema: { type: 'object', properties: {} },
          _meta: { ui: { visibility: ['app'] } },
        },
      ],
      callTool: async (name) => ({ content: [{ type: 'text', text: `ran ${name}` }] }),
    },
  });

  // Antigravity client name WITHOUT UI extension -> app-only tool hidden & blocked
  await dispatcher.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', clientInfo: { name: 'antigravity-cli', version: '1.0' }, capabilities: {} },
  });
  const listNoCap = await dispatcher.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  assert.deepEqual(listNoCap.result.tools.map((t) => t.name), ['gemini_account']);
  const callNoCap = await dispatcher.handleMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'gemini_account_ui_action', arguments: {} },
  });
  assert.equal(callNoCap.result.isError, true);

  // Explicit com.google.antigravity/ui capability -> app-only tool visible & callable
  await dispatcher.handleMessage({
    jsonrpc: '2.0',
    id: 4,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: { extensions: { 'com.google.antigravity/ui': {} } },
    },
  });
  const listWithCap = await dispatcher.handleMessage({ jsonrpc: '2.0', id: 5, method: 'tools/list', params: {} });
  assert.deepEqual(listWithCap.result.tools.map((t) => t.name), ['gemini_account', 'gemini_account_ui_action']);
});

test('Gateway POST /v1/images/generations and POST /mcp enforce prompt limit, output_path block, and inline size limit', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-imggen-gw-')));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new StateStore({
    directory: dir,
    adminPassword: 'synthetic-imggen-password',
  });
  store.updateSettings({ maxPromptBytes: 256 });
  const createdKey = store.createKey('test');
  const rawKey = createdKey.key ?? createdKey;

  const accounts = {
    list: () => [
      {
        id: 'acc_pro',
        enabled: true,
        status: 'ready',
        subscription: { tier: 'pro', rpc: 'GetUserStatus' },
      },
    ],
    get: () => ({ id: 'acc_pro', enabled: true, status: 'ready', subscription: { tier: 'pro', rpc: 'GetUserStatus' } }),
    getValidAccessToken: async () => 'tok-gw-pro',
    recordProviderSuccess: () => {},
    close: () => {},
  };

  let capturedTurnOpts = null;
  let openTurnCount = 0;
  let nextDownloadBytes = TINY_PNG;
  const gw = createGateway({
    store,
    accounts,
    allowFailover: true,
    openTurn: (_token, opts) => {
      openTurnCount++;
      capturedTurnOpts = opts;
      return makeFakeTurn([buildImageGenResponseFrame()]);
    },
    downloadGeneratedImage: async () => ({
      data: nextDownloadBytes,
      mimeType: 'image/png',
      width: 2048,
      height: 2048,
    }),
  });
  const base = await gw.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => gw.close());

  // 1. POST /v1/images/generations happy path
  const res = await fetch(`${base}/v1/images/generations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rawKey}` },
    body: JSON.stringify({ prompt: 'A golden dragon sticker', size: '1024x1024' }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.model, 'nano-banana');
  assert.equal(body.data.length, 1);
  assert.equal(body.data[0].b64_json, TINY_PNG.toString('base64'));
  assert.equal(capturedTurnOpts.modeCategory, 1);
  assert.equal(capturedTurnOpts.thinkingLevel, 0);
  assert.equal(capturedTurnOpts.temporaryChat, true);

  // 2. Gateway maxPromptBytes (256) is enforced on raw UTF-8 body for /v1/images/generations
  const longPromptRes = await fetch(`${base}/v1/images/generations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rawKey}` },
    body: JSON.stringify({ prompt: 'a'.repeat(300) }),
  });
  assert.equal(longPromptRes.status, 413);
  assert.equal((await longPromptRes.json()).error.code, 'PROMPT_SIZE_LIMIT');
  assert.equal(longPromptRes.headers.get('x-should-retry'), 'false');

  // 2b. Short text prompt + inline image pushing raw HTTP body > 256 bytes also hits 413 PROMPT_SIZE_LIMIT with 0 upstream calls
  const turnsBeforeInlineLimit = openTurnCount;
  const inlineOverLimitRes = await fetch(`${base}/v1/images/generations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rawKey}` },
    body: JSON.stringify({
      prompt: 'Edit this',
      images: [`data:image/png;base64,${TINY_PNG.toString('base64')}`, `data:image/png;base64,${TINY_PNG.toString('base64')}`],
    }),
  });
  assert.equal(inlineOverLimitRes.status, 413);
  assert.equal((await inlineOverLimitRes.json()).error.code, 'PROMPT_SIZE_LIMIT');
  assert.equal(openTurnCount, turnsBeforeInlineLimit);

  // 2c. Unsupported model on /v1/images/generations reports image models (not text-only models like gemini-carbon)
  const badModelRes = await fetch(`${base}/v1/images/generations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rawKey}` },
    body: JSON.stringify({ prompt: 'A star', model: 'not-a-model' }),
  });
  assert.equal(badModelRes.status, 400);
  const badModelBody = await badModelRes.json();
  assert.equal(badModelBody.error.code, 'UNSUPPORTED_MODEL');
  assert.match(badModelBody.error.message, /nano-banana/);
  assert.doesNotMatch(badModelBody.error.message, /gemini-carbon/);

  // 2d. Gateway maxRequestImages < 4 caps reference images on /v1/images/generations
  store.updateSettings({ maxPromptBytes: 65536, maxRequestImages: 1 });
  const tooManyRefsRes = await fetch(`${base}/v1/images/generations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rawKey}` },
    body: JSON.stringify({
      prompt: 'Combine',
      images: [
        `data:image/png;base64,${TINY_PNG.toString('base64')}`,
        `data:image/png;base64,${TINY_PNG.toString('base64')}`,
      ],
    }),
  });
  assert.equal(tooManyRefsRes.status, 413);
  assert.equal((await tooManyRefsRes.json()).error.code, 'IMAGE_COUNT_EXCEEDED');
  store.updateSettings({ maxPromptBytes: 256, maxRequestImages: 16 });

  // 3. response_format=url returns 400 UNSUPPORTED_RESPONSE_FORMAT
  const badRes = await fetch(`${base}/v1/images/generations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rawKey}` },
    body: JSON.stringify({ prompt: 'A dragon', response_format: 'url' }),
  });
  assert.equal(badRes.status, 400);
  assert.equal((await badRes.json()).error.code, 'UNSUPPORTED_RESPONSE_FORMAT');

  // 4. POST /mcp rejects custom output_path without calling upstream
  const turnsBefore = openTurnCount;
  const mcpOutPathRes = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rawKey}` },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'gemini_generate_image', arguments: { prompt: 'star', output_path: '/tmp/evil.png' } },
    }),
  });
  const mcpOutPathJson = await mcpOutPathRes.json();
  assert.equal(mcpOutPathJson.result.isError, true);
  assert.match(mcpOutPathJson.result.content[0].text, /output_path/i);
  assert.equal(openTurnCount, turnsBefore);

  // 5. POST /mcp happy path
  const mcpRes = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rawKey}` },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'gemini_generate_image', arguments: { prompt: 'A cute star', aspect_ratio: '16:9' } },
    }),
  });
  assert.equal(mcpRes.status, 200);
  const mcpJson = await mcpRes.json();
  assert.equal(mcpJson.result.isError, undefined);
  assert.equal(mcpJson.result.content[1].type, 'image');
  assert.equal(mcpJson.result.content[1].data, TINY_PNG.toString('base64'));

  // 6. POST /mcp image > 10 MiB returns explicit error (P2-2, never silent text-only success)
  nextDownloadBytes = Buffer.alloc(10 * 1024 * 1024 + 16, 0x41);
  const mcpBigRes = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rawKey}` },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'gemini_generate_image', arguments: { prompt: 'huge png' } },
    }),
  });
  const mcpBigJson = await mcpBigRes.json();
  assert.equal(mcpBigJson.result.isError, true);
  assert.match(mcpBigJson.result.content[0].text, /MCP_IMAGE_RESPONSE_TOO_LARGE/);
});

test('standalone mcp-gemini-app enforces create-only output_path, hardlink/symlink refusal, gRPC 16 auth refresh, and pre-write cancellation', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-mcp-imggen-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const refPath = path.join(dir, 'ref.png');
  fs.writeFileSync(refPath, TINY_PNG);

  let authCalls = 0;
  let turnCalls = 0;
  let abortControllerForCancelTest = null;
  const handlers = createMcpToolHandlers({
    authManager: {
      getValidCredential: async ({ forceRefresh } = {}) => {
        authCalls++;
        return {
          access: forceRefresh ? 'tok-fresh' : 'tok-stale',
          subscriptionTier: 'pro',
          subscriptionRpc: 'GetUserStatus',
          accountEpoch: 1,
        };
      },
    },
    defaultOutputDir: path.join(dir, 'out'),
    uploadImages: async (_token, imgs) => [{ blobId: 'blob_local_ref', mimeType: imgs[0].mimeType }],
    openTurn: (token) => {
      turnCalls++;
      // Return real terminal gRPC 16 endEvent (P1-2) instead of throwing a synthetic exception!
      if (token === 'tok-stale') {
        return makeFakeTurn([], { type: 'end', httpStatus: 200, grpcStatus: 16 });
      }
      return makeFakeTurn([buildImageGenResponseFrame()]);
    },
    downloadGeneratedImage: async () => {
      if (abortControllerForCancelTest) {
        abortControllerForCancelTest.abort(new Error('Client cancelled right after download'));
      }
      return {
        data: TINY_PNG,
        mimeType: 'image/png',
        width: 2048,
        height: 2048,
      };
    },
  });

  // 1. Explicit new output_path + local reference image + gRPC 16 terminal auth refresh
  const customOut = path.join(dir, 'saved', 'dragon.png');
  const res = await handlers.callTool('gemini_generate_image', {
    prompt: 'Make it sparkle',
    aspect_ratio: '1:1',
    images: [{ path: refPath }],
    output_path: customOut,
  });
  assert.equal(res.isError, undefined);
  assert.equal(authCalls, 2);
  assert.equal(turnCalls, 2);
  assert.equal(res._meta.path, customOut);
  assert.deepEqual(fs.readFileSync(customOut), TINY_PNG);
  assert.equal(res.content[1].type, 'image');

  // 2. Existing file output_path refused (OUTPUT_FILE_EXISTS) and original content preserved (P1-1)
  const existingPath = path.join(dir, 'existing.txt');
  fs.writeFileSync(existingPath, 'keep-me-intact');
  const existingRes = await handlers.callTool('gemini_generate_image', {
    prompt: 'Do not overwrite',
    output_path: existingPath,
  });
  assert.equal(existingRes.isError, true);
  assert.match(existingRes.content[0].text, /OUTPUT_FILE_EXISTS/);
  assert.equal(fs.readFileSync(existingPath, 'utf8'), 'keep-me-intact');

  // 3. Hard-link output_path refused (OUTPUT_FILE_EXISTS) and original content preserved (P1-1)
  const hardlinkPath = path.join(dir, 'hardlink.txt');
  fs.linkSync(existingPath, hardlinkPath);
  const hardlinkRes = await handlers.callTool('gemini_generate_image', {
    prompt: 'Do not overwrite hardlink',
    output_path: hardlinkPath,
  });
  assert.equal(hardlinkRes.isError, true);
  assert.match(hardlinkRes.content[0].text, /OUTPUT_FILE_EXISTS/);
  assert.equal(fs.readFileSync(existingPath, 'utf8'), 'keep-me-intact');

  // 4. Symlink output_path refused (O_EXCL | O_NOFOLLOW)
  const symlinkPath = path.join(dir, 'link.png');
  fs.symlinkSync(customOut, symlinkPath);
  const symRes = await handlers.callTool('gemini_generate_image', {
    prompt: 'Try symlink',
    output_path: symlinkPath,
  });
  assert.equal(symRes.isError, true);
  assert.match(symRes.content[0].text, /OUTPUT_FILE_EXISTS|IMAGE_SAVE_FAILED/);

  // 5. Cancellation right after download prevents writing output_path (P2-6)
  const cancelOut = path.join(dir, 'never-written.png');
  abortControllerForCancelTest = new AbortController();
  const cancelRes = await handlers.callTool(
    'gemini_generate_image',
    { prompt: 'Cancelled before save', output_path: cancelOut },
    { signal: abortControllerForCancelTest.signal },
  );
  abortControllerForCancelTest = null;
  assert.equal(cancelRes.isError, true);
  assert.match(cancelRes.content[0].text, /REQUEST_CANCELLED/);
  assert.equal(fs.existsSync(cancelOut), false);

  // 6. Standalone MCP rejects >4 reference images BEFORE reading any local files or calling upstream
  const turnsBeforeTooMany = turnCalls;
  const authBeforeTooMany = authCalls;
  const tooManyLocalRes = await handlers.callTool('gemini_generate_image', {
    prompt: 'Too many refs',
    images: [
      { path: path.join(dir, 'nonexistent-1.png') },
      { path: path.join(dir, 'nonexistent-2.png') },
      { path: path.join(dir, 'nonexistent-3.png') },
      { path: path.join(dir, 'nonexistent-4.png') },
      { path: path.join(dir, 'nonexistent-5.png') },
    ],
  });
  assert.equal(tooManyLocalRes.isError, true);
  assert.match(tooManyLocalRes.content[0].text, /IMAGE_COUNT_EXCEEDED/);
  assert.equal(turnCalls, turnsBeforeTooMany);
  assert.equal(authCalls, authBeforeTooMany);
});

test('Post-image stream failure marks generationCommitted, blocks Gateway failover replay, and sets X-Should-Retry: false', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-imggen-commit-')));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new StateStore({
    directory: dir,
    adminPassword: 'synthetic-commit-password',
  });
  const createdKey = store.createKey('test');
  const rawKey = createdKey.key ?? createdKey;

  const accounts = {
    list: () => [
      { id: 'acc_a', enabled: true, status: 'ready', subscription: { tier: 'pro', rpc: 'GetUserStatus' } },
      { id: 'acc_b', enabled: true, status: 'ready', subscription: { tier: 'pro', rpc: 'GetUserStatus' } },
    ],
    get: (id) => ({ id, enabled: true, status: 'ready', subscription: { tier: 'pro', rpc: 'GetUserStatus' } }),
    getValidAccessToken: async (id) => `tok-${id}`,
    recordProviderSuccess: () => {},
    close: () => {},
  };

  let openTurnCount = 0;
  const gw = createGateway({
    store,
    accounts,
    allowFailover: true,
    openTurn: () => {
      openTurnCount += 1;
      return {
        events: (async function* () {
          yield { type: 'frame', bytes: buildImageGenResponseFrame() };
          throw Object.assign(new Error('Late stream reset'), {
            code: 'NATIVE_STREAM_FAILED',
            status: 502,
          });
        })(),
        cancel() {},
      };
    },
    downloadGeneratedImage: async () => ({
      data: TINY_PNG,
      mimeType: 'image/png',
      width: 1024,
      height: 1024,
    }),
  });
  const base = await gw.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => gw.close());

  const res = await fetch(`${base}/v1/images/generations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rawKey}` },
    body: JSON.stringify({ prompt: 'A crystal dragon' }),
  });
  assert.equal(res.status, 502);
  assert.equal(res.headers.get('x-should-retry'), 'false');
  assert.equal(openTurnCount, 1);
});
