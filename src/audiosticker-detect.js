'use strict';

/**
 * Deteksi "audio sticker" (WhatsApp field 134 / `audioStickerMessage`).
 *
 * Baileys 7.0.0-rc14 membuang field tersebut saat decode, jadi pesan masuk
 * terlihat kosong. Modul ini memasang marker `__isAudioSticker` pada hasil
 * decode protobuf tanpa mengubah struktur pesan yang lain. Dipakai oleh
 * fitur `.antitrap` untuk mengenali stiker bersuara yang masuk.
 */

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

/** Pindai field protobuf level atas dalam rentang [start, end). */
function hasField(buf, start, end, wantedField, wantedWire) {
  const ref = { pos: start };
  let fields = 0;
  while (ref.pos < end && fields++ < 128) {
    const tag = readVarint(buf, ref);
    if (tag === null) return false;
    const field = Math.floor(tag / 8);
    const wire = tag % 8;
    if (field === wantedField && wire === wantedWire) return true;

    if (wire === 0) {
      if (readVarint(buf, ref) === null) return false;
    } else if (wire === 2) {
      const len = readVarint(buf, ref);
      if (len === null || len < 0) return false;
      ref.pos += len;
    } else if (wire === 5) {
      ref.pos += 4;
    } else if (wire === 1) {
      ref.pos += 8;
    } else {
      return false;
    }
  }
  return false;
}

function patchAudioStickerDecode(baileys) {
  const Message = baileys && baileys.proto && baileys.proto.Message;
  if (!Message || Message.__audioStickerDecodePatched) return;
  const originalDecode = Message.decode;
  if (typeof originalDecode !== 'function') return;

  Message.decode = function decodeWithAudioStickerMarker(reader, length) {
    const start = reader && Number.isFinite(reader.pos) ? reader.pos : -1;
    const msg = originalDecode.call(this, reader, length);
    try {
      const end = reader && Number.isFinite(reader.pos) ? reader.pos : -1;
      if (
        msg &&
        start >= 0 &&
        end > start &&
        reader.buf &&
        hasField(reader.buf, start, end, 134, 2)
      ) {
        Object.defineProperty(msg, '__isAudioSticker', {
          value: true,
          enumerable: false,
          configurable: true,
        });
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
    if (node.__isAudioSticker || node.audioStickerMessage) return true;
    if (node.stickerMessage && node.stickerMessage.audioMessage) return true;
  }
  return false;
}

module.exports = { patchAudioStickerDecode, isAudioStickerMessage };
