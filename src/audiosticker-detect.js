'use strict';

const crypto = require('crypto');

/**
 * Deteksi & ekstraksi "audio sticker" (WhatsApp field 134 / `audioStickerMessage`).
 *
 * Baileys 7.0.0-rc14 membuang field tersebut saat decode, jadi pesan masuk
 * terlihat kosong. Modul ini memasang marker `__isAudioSticker` pada hasil
 * decode protobuf tanpa mengubah struktur pesan yang lain, sekaligus menyimpan
 * byte mentah field 134 agar audio di dalamnya bisa diunduh untuk dianalisis AI.
 *
 * Struktur yang dikirim plugin audio sticker:
 *   Message.audioStickerMessage (field 134)
 *     -> FutureProofMessage.message (field 1)
 *       -> Message.stickerMessage (field 26)
 *         -> StickerMessage.audioMessage (field 26, custom)
 */

let baileysRef = null;

function readVarint(buf, ref) {
  let value = 0;
  let shift = 0;
  let byte = 0;
  do {
    if (ref.pos >= buf.length || shift > 63) return null;
    byte = buf[ref.pos++];
    value += (byte & 0x7f) * Math.pow(2, shift);
    shift += 7;
  } while (byte & 0x80);
  return value;
}

function skipField(buf, ref, wire, end) {
  if (wire === 0) return readVarint(buf, ref) !== null;
  if (wire === 2) {
    const len = readVarint(buf, ref);
    if (len === null || len < 0) return false;
    ref.pos += len;
    return ref.pos <= end;
  }
  if (wire === 5) {
    ref.pos += 4;
    return ref.pos <= end;
  }
  if (wire === 1) {
    ref.pos += 8;
    return ref.pos <= end;
  }
  return false;
}

/** Ambil nilai (bytes) field tertentu dari protobuf dalam rentang [start, end). */
function findFieldValue(buf, start, end, wantedField, wantedWire) {
  const ref = { pos: start };
  let fields = 0;
  while (ref.pos < end && fields++ < 256) {
    const tag = readVarint(buf, ref);
    if (tag === null) return null;
    const field = Math.floor(tag / 8);
    const wire = tag % 8;

    if (field === wantedField && wire === wantedWire) {
      if (wire === 2) {
        const len = readVarint(buf, ref);
        if (len === null || len < 0) return null;
        const valueStart = ref.pos;
        const valueEnd = valueStart + len;
        if (valueEnd > end) return null;
        return Buffer.from(buf.subarray(valueStart, valueEnd));
      }
      // Marker hanya memakai field wire type 2; tipe lain tidak diperlukan.
      return Buffer.alloc(0);
    }

    if (!skipField(buf, ref, wire, end)) return null;
  }
  return null;
}

function patchAudioStickerDecode(baileys) {
  baileysRef = baileys || baileysRef;
  const Message = baileys && baileys.proto && baileys.proto.Message;
  if (!Message || Message.__audioStickerDecodePatched) return;
  const originalDecode = Message.decode;
  if (typeof originalDecode !== 'function') return;

  Message.decode = function decodeWithAudioStickerMarker(reader, length) {
    // protobufjs menerima Reader ATAU Buffer/Uint8Array. Baileys memanggil
    // `proto.Message.decode(buffer)`, jadi jangan hanya mengandalkan reader.pos:
    // pada Buffer, pos tidak ada dan marker tidak akan pernah terpasang.
    const isReader = Boolean(reader && Number.isFinite(reader.pos));
    const start = isReader ? reader.pos : 0;
    const buf = isReader
      ? reader.buf
      : reader && reader.buf
        ? reader.buf
        : reader;
    const msg = originalDecode.call(this, reader, length);
    try {
      if (msg && buf && typeof buf.length === 'number') {
        const end = isReader
          ? reader.pos
          : Math.min(buf.length, start + (Number.isFinite(length) ? length : buf.length));
        if (end > start) {
          const payload = findFieldValue(Buffer.from(buf), start, end, 134, 2);
          if (payload) {
            Object.defineProperty(msg, '__isAudioSticker', {
              value: true,
              enumerable: false,
              configurable: true,
            });
            Object.defineProperty(msg, '__audioStickerPayload', {
              value: payload,
              enumerable: false,
              configurable: true,
            });
          }
        }
      }
    } catch {
      /* jangan pernah menggagalkan decode karena marker */
    }
    return msg;
  };
  Message.__audioStickerDecodePatched = true;
}

function unwrap(raw) {
  let cur = raw;
  for (let i = 0; i < 6 && cur; i++) {
    const next =
      cur.ephemeralMessage?.message ||
      cur.viewOnceMessageV2?.message ||
      cur.viewOnceMessageV2Extension?.message ||
      cur.viewOnceMessage?.message ||
      cur.documentWithCaptionMessage?.message ||
      cur.editedMessage?.message ||
      cur.audioStickerMessage?.message;
    if (!next) break;
    cur = next;
  }
  return cur || {};
}

function isAudioStickerMessage(m, content) {
  if (!m) return false;
  const raw = m.message || m.fakeObj?.message || {};
  const candidates = [raw, content, unwrap(raw), unwrap(content)];
  for (const node of candidates) {
    if (!node) continue;
    if (node.__isAudioSticker || node.__audioStickerPayload) return true;
    if (node.audioStickerMessage) return true;
    if (node.stickerMessage && node.stickerMessage.audioMessage) return true;
  }
  return false;
}

/** Ambil payload mentah field 134 (dari marker decode) bila ada. */
function audioPayloadOf(m) {
  const raw = m && (m.message || m.fakeObj?.message);
  if (!raw) return null;
  const candidates = [raw, unwrap(raw)];
  for (const node of candidates) {
    if (node && node.__audioStickerPayload && node.__audioStickerPayload.length) {
      return node.__audioStickerPayload;
    }
  }
  return null;
}

/**
 * Hash stabil untuk mengenali stiker trap yang sama. `fileSha256` adalah hash
 * media asli (bukan hasil enkripsi), jadi tetap sama walau stiker dikirim
 * ulang dan diunggah ulang. Fallback memakai payload field 134.
 */
function audioStickerHash(m) {
  const audio = extractAudioSticker(m);
  if (audio && audio.fileSha256 && audio.fileSha256.length) {
    return crypto.createHash('sha256').update(Buffer.from(audio.fileSha256)).digest('hex');
  }
  const payload = audioPayloadOf(m);
  if (payload && payload.length) {
    return crypto.createHash('sha256').update(payload).digest('hex');
  }
  return '';
}

/**
 * Ambil objek AudioMessage dari stiker bersuara.
 * Mengembalikan objek protobuf AudioMessage atau null.
 */
function extractAudioSticker(m) {
  const raw = m && (m.message || m.fakeObj?.message);
  if (!raw) return null;

  // Jalur normal kalau proto mengerti field audioMessage.
  const direct =
    raw.stickerMessage?.audioMessage ||
    raw.audioStickerMessage?.message?.stickerMessage?.audioMessage ||
    unwrap(raw).stickerMessage?.audioMessage;
  if (direct) return direct;

  // Jalur fallback: field 134 disimpan mentah oleh patch decode.
  const payload = audioPayloadOf(m);
  if (!payload || !payload.length) return null;

  const futureProof = findFieldValue(payload, 0, payload.length, 1, 2);
  if (!futureProof) return null;
  const stickerMessage = findFieldValue(futureProof, 0, futureProof.length, 26, 2);
  if (!stickerMessage) return null;
  const audioBytes = findFieldValue(stickerMessage, 0, stickerMessage.length, 26, 2);
  if (!audioBytes || !audioBytes.length) return null;

  const AudioMessage = baileysRef && baileysRef.proto && baileysRef.proto.Message
    ? baileysRef.proto.Message.AudioMessage
    : null;
  if (!AudioMessage || typeof AudioMessage.decode !== 'function') return null;
  try {
    return AudioMessage.decode(audioBytes);
  } catch {
    return null;
  }
}

module.exports = {
  patchAudioStickerDecode,
  isAudioStickerMessage,
  extractAudioSticker,
  audioStickerHash,
};
