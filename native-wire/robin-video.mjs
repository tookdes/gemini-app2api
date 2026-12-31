/** Pure Veo video-generation wire helpers:
 * - ClientGetConversationTurnRequest builder (/assistant.mobile.robin.RobinService/GetConversationTurn)
 * - VideoGenerationBlock (MessageNode field 38) response decoder for ProcessQuery & GetConversationTurn
 * Kept separate from robin-current.mjs so chat-only extension packages (Pi, OpenClaw, OpenCode)
 * stay compact without bundling unused Veo polling/response codecs.
 */
import { lengthDelimited as message, parse, varintField, MAX_MESSAGE_BYTES } from './protobuf.mjs';
import { buildRequestMetadata } from './robin-current.mjs';

const utf8 = new TextDecoder('utf-8', { fatal: true });

export const VIDEO_ERROR_TYPES = Object.freeze({
  0: 'UNSPECIFIED',
  1: 'FIRST_PARTY_ERROR',
  2: 'UNSAFE_QUERY_FOR_VIDEO_GEN',
  3: 'UNSAFE_VIDEO_GENERATED',
  4: 'STORAGE_ERROR',
  5: 'OUT_OF_QUOTA',
  6: 'GENERATION_CANCELED',
});

function string(number, value) {
  if (typeof value !== 'string') throw new TypeError('Expected string');
  if (!value.isWellFormed()) throw new Error('Invalid UTF-16');
  return message(number, Buffer.from(value, 'utf8'));
}

function optionalString(fields, number) {
  const found = fields.find(f => f.number === number && f.wire === 2);
  if (!found || !found.payload.length) return null;
  try { return utf8.decode(found.payload); } catch { return null; }
}

function optionalStringStrict(fields, number) {
  const found = fields.find(f => f.number === number);
  if (!found) return { value: null, malformed: false };
  if (found.wire !== 2) return { value: null, malformed: true };
  if (!found.payload.length) return { value: null, malformed: false };
  try {
    return { value: utf8.decode(found.payload), malformed: false };
  } catch {
    return { value: null, malformed: true };
  }
}

function optionalScalar(fields, number) {
  const found = fields.find(f => f.number === number && f.wire === 0);
  if (!found) return null;
  let value = 0n, shift = 0n;
  for (const byte of found.payload) {
    value |= BigInt(byte & 127) << shift;
    if (!(byte & 128)) return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
    shift += 7n;
  }
  return null;
}

function parseMessageStrict(bytes) {
  if (!bytes || !bytes.length) return { fields: [], malformed: false };
  try { return { fields: parse(bytes), malformed: false }; } catch { return { fields: [], malformed: true }; }
}

function firstMessageFieldsStrict(fields, number) {
  const found = fields.find(f => f.number === number && f.wire === 2);
  return found ? parseMessageStrict(found.payload) : { fields: [], malformed: false };
}

/** Build ClientGetConversationTurnRequest for polling async video generation turns
 * via /assistant.mobile.robin.RobinService/GetConversationTurn.
 */
export function buildGetConversationTurnRequest({
  conversationId,
  requestId,
  responseId,
  clientMetadata,
  generateMessageTree = true,
  temporaryChat = false,
} = {}) {
  if (typeof conversationId !== 'string' || !conversationId.trim()) {
    throw new TypeError('conversationId is required');
  }
  if (typeof requestId !== 'string' || !requestId.trim()) {
    throw new TypeError('requestId is required');
  }
  const fields = [string(1, conversationId.trim()), string(2, requestId.trim())];
  if (typeof responseId === 'string' && responseId.trim()) {
    fields.push(string(3, responseId.trim()));
  }
  if (generateMessageTree) {
    fields.push(message(4, varintField(1, 1)));
  }
  if (clientMetadata !== undefined) {
    fields.push(message(6, buildRequestMetadata(clientMetadata)));
  }
  if (temporaryChat) {
    fields.push(varintField(8, 1));
  }
  const output = Buffer.concat(fields);
  if (output.length > MAX_MESSAGE_BYTES) throw new RangeError('Message exceeds budget');
  return output;
}

/** Extract Veo video blocks from ClientGenerateResponse (or ConversationTurn.response)
 * -> ModelResponse (field 1) -> message_tree (field 5) -> MessageNode (field 1)
 * -> VideoGenerationBlock (field 38) -> GeneratedVideo (field 1):
 *   - field 1: video_available (1: serving_url, 2: thumbnail_url, 3: video_metadata, 4: generated_video_metadata)
 *   - field 2: video_pending (1: status_message)
 *   - field 3: video_error (1: error_type, 2: user_message)
 */
export function decodeGeneratedVideosDetailed(fields) {
  const videos = [];
  const pending = [];
  const errors = [];
  const seenUrls = new Set();
  let malformed = false;
  let sawVideoBlock = false;
  let hasGeneratedVideoEvidence = false;

  for (const model of fields) {
    if (model.number !== 1 || model.wire !== 2) continue;
    const modelParsed = parseMessageStrict(model.payload);
    if (modelParsed.malformed) { malformed = true; continue; }
    for (const treeField of modelParsed.fields) {
      if (treeField.number !== 5 || treeField.wire !== 2) continue;
      const treeParsed = parseMessageStrict(treeField.payload);
      if (treeParsed.malformed) { malformed = true; continue; }
      for (const nodeField of treeParsed.fields) {
        if (nodeField.number !== 1 || nodeField.wire !== 2) continue;
        const nodeParsed = parseMessageStrict(nodeField.payload);
        if (nodeParsed.malformed) { malformed = true; continue; }
        for (const blockField of nodeParsed.fields) {
          if (blockField.number !== 38) continue;
          sawVideoBlock = true;
          if (blockField.wire !== 2) { malformed = true; continue; }
          const blockParsed = parseMessageStrict(blockField.payload);
          if (blockParsed.malformed) { malformed = true; continue; }
          for (const vidField of blockParsed.fields) {
            if (vidField.number !== 1) continue;
            if (vidField.wire !== 2) { malformed = true; continue; }
            const vidParsed = parseMessageStrict(vidField.payload);
            if (vidParsed.malformed) { malformed = true; continue; }
            for (const stateField of vidParsed.fields) {
              if (stateField.number === 1) {
                if (stateField.wire !== 2) { malformed = true; continue; }
                const availParsed = parseMessageStrict(stateField.payload);
                if (availParsed.malformed) { malformed = true; continue; }
                const av = availParsed.fields;
                const urlRes = optionalStringStrict(av, 1);
                const thumbRes = optionalStringStrict(av, 2);
                if (urlRes.malformed || thumbRes.malformed) malformed = true;
                const servingUrl = urlRes.value;
                const thumbnailUrl = thumbRes.value;
                const meta3Field = av.find(f => f.number === 3);
                const meta3 = !meta3Field
                  ? { fields: [], malformed: false }
                  : meta3Field.wire === 2
                    ? parseMessageStrict(meta3Field.payload)
                    : { fields: [], malformed: true };
                const dur31 = firstMessageFieldsStrict(meta3.fields, 1);
                const genMeta4 = firstMessageFieldsStrict(av, 4);
                if (meta3.malformed || dur31.malformed || genMeta4.malformed) malformed = true;
                const durationSec = optionalScalar(dur31.fields, 1);
                const durationNanos = optionalScalar(dur31.fields, 2);
                const durationMs = Number.isSafeInteger(durationSec) && durationSec >= 0
                  ? Math.round(durationSec * 1000 + (Number.isSafeInteger(durationNanos) && durationNanos >= 0 ? durationNanos / 1e6 : 0))
                  : null;
                const width = optionalScalar(meta3.fields, 2);
                const height = optionalScalar(meta3.fields, 3);
                const veoMode = optionalScalar(genMeta4.fields, 2);
                const hasRecognized = Boolean(
                  servingUrl ||
                  thumbnailUrl ||
                  (Number.isSafeInteger(durationMs) && durationMs > 0) ||
                  (Number.isSafeInteger(width) && width > 0) ||
                  (Number.isSafeInteger(height) && height > 0),
                );
                if (hasRecognized) hasGeneratedVideoEvidence = true;
                if (!servingUrl || seenUrls.has(servingUrl)) continue;
                seenUrls.add(servingUrl);
                videos.push({
                  url: servingUrl,
                  mimeType: 'video/mp4',
                  ...(thumbnailUrl ? { thumbnailUrl } : {}),
                  ...(Number.isSafeInteger(width) && width > 0 ? { width } : {}),
                  ...(Number.isSafeInteger(height) && height > 0 ? { height } : {}),
                  ...(Number.isSafeInteger(durationMs) && durationMs > 0 ? { durationMs } : {}),
                  ...(Number.isSafeInteger(veoMode) && veoMode > 0 ? { veoMode } : {}),
                });
              } else if (stateField.number === 2) {
                if (stateField.wire !== 2) { malformed = true; continue; }
                hasGeneratedVideoEvidence = true;
                const pendParsed = parseMessageStrict(stateField.payload);
                if (pendParsed.malformed) {
                  malformed = true;
                  pending.push({ statusMessage: null });
                } else {
                  const msgRes = optionalStringStrict(pendParsed.fields, 1);
                  if (msgRes.malformed) malformed = true;
                  pending.push({ statusMessage: msgRes.value || null });
                }
              } else if (stateField.number === 3) {
                if (stateField.wire !== 2) { malformed = true; continue; }
                hasGeneratedVideoEvidence = true;
                const errParsed = parseMessageStrict(stateField.payload);
                if (errParsed.malformed) {
                  malformed = true;
                  errors.push({ errorType: 0, errorName: 'UNSPECIFIED', userMessage: null });
                } else {
                  const errorType = optionalScalar(errParsed.fields, 1) ?? 0;
                  const msgRes = optionalStringStrict(errParsed.fields, 2);
                  if (msgRes.malformed) malformed = true;
                  errors.push({
                    errorType,
                    errorName: VIDEO_ERROR_TYPES[errorType] || 'UNSPECIFIED',
                    userMessage: msgRes.value || null,
                  });
                }
              }
            }
          }
        }
      }
    }
  }

  return { videos, pending, errors, malformed, sawVideoBlock, hasGeneratedVideoEvidence };
}

/** Decode ClientGetConversationTurnResponse (field 1 = ConversationTurn -> field 4 = response)
 * into Veo video blocks + attribution/text metadata.
 */
export function decodeConversationTurnVideosDetailed(bytes) {
  const top = parseMessageStrict(bytes);
  if (top.malformed) {
    return { videos: [], pending: [], errors: [], malformed: true, sawVideoBlock: false, hasGeneratedVideoEvidence: false, attribution: null, modelDisplayName: null, text: '' };
  }
  const turnField = top.fields.find(f => f.number === 1);
  if (!turnField) {
    return { videos: [], pending: [], errors: [], malformed: false, sawVideoBlock: false, hasGeneratedVideoEvidence: false, attribution: null, modelDisplayName: null, text: '' };
  }
  if (turnField.wire !== 2) {
    return { videos: [], pending: [], errors: [], malformed: true, sawVideoBlock: false, hasGeneratedVideoEvidence: false, attribution: null, modelDisplayName: null, text: '' };
  }
  const turnParsed = parseMessageStrict(turnField.payload);
  if (turnParsed.malformed) {
    return { videos: [], pending: [], errors: [], malformed: true, sawVideoBlock: false, hasGeneratedVideoEvidence: false, attribution: null, modelDisplayName: null, text: '' };
  }
  const respField = turnParsed.fields.find(f => f.number === 4);
  if (!respField) {
    return { videos: [], pending: [], errors: [], malformed: false, sawVideoBlock: false, hasGeneratedVideoEvidence: false, attribution: null, modelDisplayName: null, text: '' };
  }
  if (respField.wire !== 2) {
    return { videos: [], pending: [], errors: [], malformed: true, sawVideoBlock: false, hasGeneratedVideoEvidence: false, attribution: null, modelDisplayName: null, text: '' };
  }
  const respParsed = parseMessageStrict(respField.payload);
  if (respParsed.malformed) {
    return { videos: [], pending: [], errors: [], malformed: true, sawVideoBlock: false, hasGeneratedVideoEvidence: false, attribution: null, modelDisplayName: null, text: '' };
  }
  const detailed = decodeGeneratedVideosDetailed(respParsed.fields);
  const attribution = optionalString(respParsed.fields, 17);
  const modelDisplayName = optionalString(respParsed.fields, 30);
  let text = '';
  const mr = firstMessageFieldsStrict(respParsed.fields, 1);
  if (!mr.malformed) {
    const display = firstMessageFieldsStrict(mr.fields, 2);
    if (!display.malformed) {
      text = optionalString(display.fields, 1) || '';
    }
  }
  return {
    ...detailed,
    attribution: attribution || null,
    modelDisplayName: modelDisplayName || null,
    text,
  };
}
