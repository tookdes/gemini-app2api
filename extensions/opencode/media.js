import { AUDIO_FORMAT_MIMES, isSupportedImageDetail } from '../../src/image-input.mjs';

const audioFormats = new Map(Object.entries(AUDIO_FORMAT_MIMES).map(([format, mime]) => [mime, format]));
audioFormats.set('audio/mp3', 'mp3');
audioFormats.set('audio/x-wav', 'wav');
audioFormats.set('audio/m4a', 'm4a');

const wrappers = {
  audio_url: ['url'],
  video_url: ['url'],
  image_url: ['url', 'detail'],
  file: ['file_data', 'filename'],
  input_audio: ['data', 'format'],
};

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isValidDocumentFilename(filename) {
  return (
    typeof filename === 'string' &&
    Boolean(filename.trim()) &&
    Buffer.byteLength(filename, 'utf8') <= 255 &&
    !/[\x00-\x1f\x7f]/u.test(filename) &&
    filename.isWellFormed()
  );
}

function normalizePart(part) {
  if (!isPlainObject(part)) return part;
  const type = part.type;
  if (typeof type !== 'string' || !Object.hasOwn(wrappers, type) || Object.keys(part).length !== 2) return part;
  const allowed = wrappers[type];
  const shorthand = typeof part[type] === 'string' && type.endsWith('_url');
  const value = shorthand ? { url: part[type] } : part[type];
  if (!isPlainObject(value)) return part;
  const url = value[allowed[0]];
  if (typeof url !== 'string') return part;
  const match = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,/i.exec(url);
  if (!match) return part;

  // Rewrite only known inline wrappers. Leave unexpected or invalid fields for
  // the strict Chat validator, which also checks base64, container signatures, and budgets.
  if (Object.keys(value).some((key) => !allowed.includes(key))) return part;
  if (!isSupportedImageDetail(value.detail)) return part;
  if (value.filename !== undefined && !isValidDocumentFilename(value.filename)) return part;

  const mime = match[1].toLowerCase();
  const format = audioFormats.get(mime);
  if (format && type !== 'video_url') {
    if (type === 'input_audio' && value.format === undefined) return part;
    if (value.format !== undefined) {
      const rawFormat =
        typeof value.format === 'string' && value.format === value.format.trim()
          ? value.format.toLowerCase()
          : '';
      if (!Object.hasOwn(AUDIO_FORMAT_MIMES, rawFormat) || AUDIO_FORMAT_MIMES[rawFormat] !== AUDIO_FORMAT_MIMES[format]) {
        return part;
      }
    }
    return { type: 'input_audio', input_audio: { data: url.slice(match[0].length), format } };
  }
  if (type === 'file' || type === 'image_url') {
    if (mime.startsWith('video/')) return { type: 'video_url', video_url: { url } };
    if (mime === 'application/pdf' && type === 'image_url') return { type: 'file', file: { file_data: url } };
    if (mime.startsWith('image/') && type === 'file') return { type: 'image_url', image_url: { url } };
  }
  return shorthand ? { type, [type]: value } : part;
}

export function normalizeMediaParts(body) {
  if (!Array.isArray(body?.messages)) return;
  for (const message of body.messages) {
    if (message?.role === 'user' && Array.isArray(message.content)) {
      message.content = message.content.map(normalizePart);
    }
  }
}
