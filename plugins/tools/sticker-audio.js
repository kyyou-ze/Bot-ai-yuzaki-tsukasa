/*
 * Name   : Audio Sticker (Static & Animated GIF)
 * Type   : Plugin ESM
 * Note   : diadaptasi dari kode Nimzz; bagian handler yang terpotong
 *          dilengkapi dari implementasi saudio yang setara.
 * Author : Nimzz
 * Desc   : Stiker bersuara maks 25 detik (auto-animate video & session foto 60 detik)
 */

import {
  prepareWAMessageMedia,
  proto,
  downloadMediaMessage,
  downloadContentFromMessage,
} from '@whiskeysockets/baileys';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { wrapClassic } from '../../lib/engine/plugins.js';

const require = createRequire(import.meta.url);
const execFileAsync = promisify(execFile);
const MAX_DURATION = 25;
const SESSION_SECONDS = 60;

function ffmpegBin() {
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
  for (const pkg of ['@ffmpeg-installer/ffmpeg', 'ffmpeg-static']) {
    try {
      const bin = require(pkg).path;
      if (bin) return bin;
    } catch {
      /* ignore */
    }
  }
  return 'ffmpeg';
}

function runFfmpeg(args) {
  return execFileAsync(ffmpegBin(), args, { maxBuffer: 32 * 1024 * 1024 });
}

if (!globalThis.__audioStickerSessions) {
  globalThis.__audioStickerSessions = new Map();
}
const sessions = globalThis.__audioStickerSessions;

function patchProtoInstance(p) {
  const M = p?.Message;
  if (!M || M.__audioStickerPatchedV3) return;

  if (M.StickerMessage) {
    const prevStickerEncode = M.StickerMessage.encode;
    M.StickerMessage.encode = function (message, writer) {
      const audio = message?.audioMessage;
      if (audio && Object.prototype.hasOwnProperty.call(message, 'audioMessage')) {
        delete message.audioMessage;
      }
      const w = prevStickerEncode.call(this, message, writer);
      if (audio && M.AudioMessage) {
        message.audioMessage = audio;
        M.AudioMessage.encode(audio, w.uint32(210).fork()).ldelim();
      }
      return w;
    };

    if (typeof M.StickerMessage.fromObject === 'function') {
      const prevStickerFromObj = M.StickerMessage.fromObject;
      M.StickerMessage.fromObject = function (object) {
        const msg = prevStickerFromObj.call(this, object);
        if (object?.audioMessage) {
          msg.audioMessage = M.AudioMessage?.fromObject
            ? M.AudioMessage.fromObject(object.audioMessage)
            : object.audioMessage;
        }
        return msg;
      };
    }
  }

  const prevMsgEncode = M.encode;
  M.encode = function (message, writer) {
    const asm = message?.audioStickerMessage;
    if (asm) {
      if (Object.prototype.hasOwnProperty.call(message, 'stickerMessage')) {
        delete message.stickerMessage;
      }
      if (Object.prototype.hasOwnProperty.call(message, 'audioStickerMessage')) {
        delete message.audioStickerMessage;
      }
    }
    const w = prevMsgEncode.call(this, message, writer);
    if (asm && M.FutureProofMessage) {
      message.audioStickerMessage = asm;
      M.FutureProofMessage.encode(asm, w.uint32(1074).fork()).ldelim();
    }
    return w;
  };

  if (typeof M.fromObject === 'function') {
    const prevMsgFromObj = M.fromObject;
    M.fromObject = function (object) {
      const msg = prevMsgFromObj.call(this, object);
      if (object?.audioStickerMessage) {
        const inner = object.audioStickerMessage.message || object.audioStickerMessage;
        if (
          inner?.stickerMessage &&
          object.audioStickerMessage.message?.stickerMessage?.audioMessage
        ) {
          inner.stickerMessage.audioMessage =
            object.audioStickerMessage.message.stickerMessage.audioMessage;
        }
        msg.audioStickerMessage = { message: inner };
        delete msg.stickerMessage;
        if (inner) {
          Object.setPrototypeOf(msg, inner);
        }
      }
      return msg;
    };
  }

  M.__audioStickerPatchedV3 = true;
}

async function ensurePatched() {
  patchProtoInstance(proto);
  for (const pkg of ['@whiskeysockets/baileys', 'baileys']) {
    try {
      const mod = await import(pkg);
      if (mod?.proto) patchProtoInstance(mod.proto);
      if (mod?.default?.proto) patchProtoInstance(mod.default.proto);
    } catch {
      /* ignore */
    }
  }
}

function getSessionKey(m) {
  return `${m.chat}:${m.sender}`;
}

function clearUserSession(key) {
  const existing = sessions.get(key);
  if (existing?.timer) clearTimeout(existing.timer);
  sessions.delete(key);
}

function unwrapMessageContainer(raw) {
  let cur = raw;
  for (let i = 0; i < 6 && cur; i++) {
    const next =
      cur.ephemeralMessage?.message ||
      cur.viewOnceMessageV2?.message ||
      cur.viewOnceMessageV2Extension?.message ||
      cur.viewOnceMessage?.message ||
      cur.documentWithCaptionMessage?.message ||
      cur.editedMessage?.message;
    if (!next) break;
    cur = next;
  }
  return cur || {};
}

function detectMediaInfo(node) {
  if (!node) return { kind: null, mime: '', seconds: 0, mediaObj: null, dlType: null };

  const container = unwrapMessageContainer(node.message || node.fakeObj?.message || {});
  const mtype =
    node.mtype ||
    node.type ||
    Object.keys(container).find((k) =>
      /imageMessage|videoMessage|stickerMessage|audioMessage|documentMessage/i.test(k)
    ) ||
    '';

  const directMsg =
    node.msg &&
    typeof node.msg === 'object' &&
    (node.msg.mediaKey || node.msg.url || node.msg.directPath || node.msg.mimetype)
      ? node.msg
      : null;

  const mediaObj =
    directMsg ||
    container[mtype] ||
    container.videoMessage ||
    container.imageMessage ||
    container.stickerMessage ||
    container.audioMessage ||
    container.documentMessage ||
    (node.mediaKey || node.url || node.directPath ? node : null);

  const mime = String(node.mimetype || mediaObj?.mimetype || '').toLowerCase();
  const seconds = Number(mediaObj?.seconds || node.seconds || node.msg?.seconds || 0);

  if (/video/i.test(mime) || /videoMessage/i.test(mtype)) {
    const dlType = /documentMessage/i.test(mtype) ? 'document' : 'video';
    return { kind: 'video', mime: mime || 'video/mp4', seconds, mediaObj, dlType };
  }
  if (/webp/i.test(mime) || /stickerMessage/i.test(mtype)) {
    const isAnim = Boolean(mediaObj?.isAnimated);
    return {
      kind: 'webp',
      mime: 'image/webp',
      seconds,
      isAnimated: isAnim,
      mediaObj,
      dlType: 'sticker',
    };
  }
  if (/image/i.test(mime) || /imageMessage/i.test(mtype)) {
    const dlType = /documentMessage/i.test(mtype) ? 'document' : 'image';
    return { kind: 'image', mime: mime || 'image/jpeg', seconds: 0, mediaObj, dlType };
  }
  if (/audio|ogg|opus|mpeg|mp3|wav|m4a|aac/i.test(mime) || /audioMessage/i.test(mtype)) {
    const dlType = /documentMessage/i.test(mtype) ? 'document' : 'audio';
    return { kind: 'audio', mime: mime || 'audio/mpeg', seconds, mediaObj, dlType };
  }
  return { kind: null, mime: '', seconds: 0, mediaObj: null, dlType: null };
}

async function downloadBuffer(node, info, client) {
  if (!node) return null;

  if (
    info?.mediaObj &&
    info?.dlType &&
    (info.mediaObj.mediaKey || info.mediaObj.directPath || info.mediaObj.url)
  ) {
    try {
      const stream = await downloadContentFromMessage(info.mediaObj, info.dlType);
      const chunks = [];
      for await (const chunk of stream) {
        chunks.push(chunk);
      }
      const buf = Buffer.concat(chunks);
      if (buf.length) return buf;
    } catch {
      /* ignore */
    }
  }

  if (node.fakeObj?.message || node.message) {
    try {
      const msgObj = node.fakeObj?.message ? node.fakeObj : node;
      const buf = await downloadMediaMessage(msgObj, 'buffer', {}, {
        logger: { info: () => {}, error: () => {}, warn: () => {} },
        reuploadRequest: client?.updateMediaMessage,
      });
      if (buf?.length) return buf;
    } catch {
      /* ignore */
    }
  }

  if (info?.mediaObj && info?.dlType) {
    try {
      const synthetic = {
        key: node.key || { remoteJid: node.chat || 'status@broadcast', id: '0' },
        message: { [`${info.dlType}Message`]: info.mediaObj },
      };
      const buf = await downloadMediaMessage(synthetic, 'buffer', {}, {
        logger: { info: () => {}, error: () => {}, warn: () => {} },
        reuploadRequest: client?.updateMediaMessage,
      });
      if (buf?.length) return buf;
    } catch {
      /* ignore */
    }
  }

  if (typeof node.download === 'function') {
    try {
      const buf = await node.download();
      if (buf?.length) return buf;
    } catch {
      /* ignore */
    }
  }

  return null;
}

function buildExifPayload(packname, author) {
  const json = {
    'sticker-pack-id': 'com.alya.ai.audiosticker',
    'sticker-pack-name': String(packname ?? ''),
    'sticker-pack-publisher': String(author ?? ''),
    emojis: ['🔊'],
  };
  const exifAttr = Buffer.from([
    0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x41, 0x57,
    0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x16, 0x00, 0x00, 0x00,
  ]);
  const jsonBuff = Buffer.from(JSON.stringify(json), 'utf-8');
  const exif = Buffer.concat([exifAttr, jsonBuff]);
  exif.writeUIntLE(jsonBuff.length, 14, 4);
  return exif;
}

function injectExifRiffFallback(webpBuffer, exifData) {
  if (
    !Buffer.isBuffer(webpBuffer) ||
    webpBuffer.length < 16 ||
    webpBuffer.toString('ascii', 0, 4) !== 'RIFF' ||
    webpBuffer.toString('ascii', 8, 12) !== 'WEBP'
  ) {
    return webpBuffer;
  }

  const chunks = [];
  let offset = 12;
  let hasVp8x = false;
  let isAnim = false;

  while (offset + 8 <= webpBuffer.length) {
    const id = webpBuffer.toString('ascii', offset, offset + 4);
    const size = webpBuffer.readUInt32LE(offset + 4);
    const padded = size + (size % 2);
    const end = Math.min(webpBuffer.length, offset + 8 + padded);
    const rawChunk = Buffer.from(webpBuffer.subarray(offset, end));

    if (id === 'VP8X') hasVp8x = true;
    if (id === 'ANIM' || id === 'ANMF') isAnim = true;
    if (id !== 'EXIF') chunks.push({ id, rawChunk });

    offset = end;
  }

  if (!hasVp8x) {
    const vp8x = Buffer.alloc(18);
    vp8x.write('VP8X', 0, 4, 'ascii');
    vp8x.writeUInt32LE(10, 4);
    vp8x[8] = 0x18;
    vp8x.writeUIntLE(511, 12, 3);
    vp8x.writeUIntLE(511, 15, 3);
    chunks.unshift({ id: 'VP8X', rawChunk: vp8x });
  } else {
    const vp8xEntry = chunks.find((c) => c.id === 'VP8X');
    if (vp8xEntry && vp8xEntry.rawChunk.length >= 18) {
      vp8xEntry.rawChunk[8] |= 0x08;
      if (isAnim) vp8xEntry.rawChunk[8] |= 0x02;
    }
  }

  const padByte = exifData.length % 2 === 1 ? Buffer.from([0x00]) : Buffer.alloc(0);
  const exifHeader = Buffer.alloc(8);
  exifHeader.write('EXIF', 0, 4, 'ascii');
  exifHeader.writeUInt32LE(exifData.length, 4);
  chunks.push({ id: 'EXIF', rawChunk: Buffer.concat([exifHeader, exifData, padByte]) });

  const body = Buffer.concat(chunks.map((c) => c.rawChunk));
  const header = Buffer.alloc(12);
  header.write('RIFF', 0, 4, 'ascii');
  header.writeUInt32LE(body.length + 4, 4);
  header.write('WEBP', 8, 4, 'ascii');

  return Buffer.concat([header, body]);
}

async function addStickerExif(webpBuffer, packname, author) {
  const exifData = buildExifPayload(packname, author);
  try {
    const webpMod = await import('node-webpmux');
    const WebpImage = webpMod.default?.Image || webpMod.Image || webpMod.default;
    if (WebpImage) {
      const img = new WebpImage();
      await img.load(webpBuffer);
      img.exif = exifData;
      return await img.save(null);
    }
  } catch {
    /* ignore */
  }
  return injectExifRiffFallback(webpBuffer, exifData);
}

function isWebpAnimated(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) return false;
  if (buf.toString('ascii', 12, 16) === 'VP8X' && (buf[20] & 0x02) !== 0) return true;
  return buf.includes(Buffer.from('ANIM'));
}

async function videoBufferToAnimatedWebp(buffer) {
  const tmpId = randomBytes(6).toString('hex');
  const inPath = path.join(os.tmpdir(), `as_vid_${tmpId}.mp4`);
  const outPath = path.join(os.tmpdir(), `as_out_${tmpId}.webp`);

  const encodeAttempt = async (fps, qv) => {
    await runFfmpeg([
      '-y',
      '-i',
      inPath,
      '-t',
      String(MAX_DURATION),
      '-vf',
      `fps=${fps},scale=512:512:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000,setsar=1`,
      '-c:v',
      'libwebp',
      '-lossless',
      '0',
      '-compression_level',
      '6',
      '-q:v',
      String(qv),
      '-loop',
      '0',
      '-preset',
      'picture',
      '-an',
      '-vsync',
      '0',
      outPath,
    ]);
    return await fs.readFile(outPath);
  };

  try {
    await fs.writeFile(inPath, buffer);
    const profiles = [
      [10, 50],
      [8, 36],
      [6, 24],
      [5, 16],
    ];
    let webp = null;
    for (const [fps, qv] of profiles) {
      webp = await encodeAttempt(fps, qv);
      if (webp.length <= 880 * 1024) break;
    }
    return webp;
  } finally {
    await fs.unlink(inPath).catch(() => {});
    await fs.unlink(outPath).catch(() => {});
  }
}

async function imageBufferToWebp(buffer) {
  try {
    const sharp = (await import('sharp')).default;
    return await sharp(buffer, { animated: true })
      .rotate()
      .resize(512, 512, {
        fit: 'contain',
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      })
      .webp({ quality: 82 })
      .toBuffer();
  } catch {
    const tmpId = randomBytes(6).toString('hex');
    const inPath = path.join(os.tmpdir(), `as_img_${tmpId}.jpg`);
    const outPath = path.join(os.tmpdir(), `as_img_out_${tmpId}.webp`);
    try {
      await fs.writeFile(inPath, buffer);
      await runFfmpeg([
        '-y',
        '-i',
        inPath,
        '-vf',
        'scale=512:512:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000,setsar=1',
        '-c:v',
        'libwebp',
        '-lossless',
        '0',
        '-q:v',
        '80',
        '-an',
        outPath,
      ]);
      return await fs.readFile(outPath);
    } finally {
      await fs.unlink(inPath).catch(() => {});
      await fs.unlink(outPath).catch(() => {});
    }
  }
}

async function buildStickerWithExif(buffer, kind, packname, author) {
  let rawWebp = buffer;
  if (kind === 'video') {
    rawWebp = await videoBufferToAnimatedWebp(buffer);
  } else if (kind === 'image') {
    rawWebp = await imageBufferToWebp(buffer);
  }
  return await addStickerExif(rawWebp, packname, author);
}

function parseFfmpegDuration(stderrText) {
  const matches = [...String(stderrText || '').matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)];
  if (!matches.length) return 0;
  const last = matches[matches.length - 1];
  const sec = Number(last[1]) * 3600 + Number(last[2]) * 60 + Number(last[3]);
  return Number.isFinite(sec) ? sec : 0;
}

function generateWaveform(seedBuf, length = 64) {
  const wf = Buffer.alloc(length);
  for (let i = 0; i < length; i++) {
    const b = seedBuf && seedBuf.length ? seedBuf[(i * 19 + 7) % seedBuf.length] : i * 11;
    wf[i] = 18 + (b % 76);
  }
  return wf;
}

async function convertToOggOpus(buffer, ext = 'mp3') {
  const tmpId = randomBytes(6).toString('hex');
  const inPath = path.join(os.tmpdir(), `ptt_in_${tmpId}.${ext}`);
  const outPath = path.join(os.tmpdir(), `ptt_out_${tmpId}.ogg`);
  try {
    await fs.writeFile(inPath, buffer);
    const { stderr } = await runFfmpeg([
      '-y',
      '-i',
      inPath,
      '-vn',
      '-map',
      '0:a:0',
      '-t',
      String(MAX_DURATION),
      '-af',
      'aresample=48000:async=1:first_pts=0',
      '-c:a',
      'libopus',
      '-b:a',
      '48k',
      '-vbr',
      'on',
      '-compression_level',
      '10',
      '-ac',
      '1',
      '-ar',
      '48000',
      '-application',
      'audio',
      '-avoid_negative_ts',
      'make_zero',
      '-f',
      'ogg',
      outPath,
    ]);
    const oggBuffer = await fs.readFile(outPath);
    if (!oggBuffer || oggBuffer.length < 200) {
      throw new Error('Jalur audio kosong atau terlalu pendek.');
    }
    const realSeconds = parseFfmpegDuration(stderr);
    return { oggBuffer, realSeconds };
  } finally {
    await fs.unlink(inPath).catch(() => {});
    await fs.unlink(outPath).catch(() => {});
  }
}

async function buildAudioMessageFromBuffer(client, buffer, ext, fallbackSeconds = 0) {
  const { oggBuffer, realSeconds } = await convertToOggOpus(buffer, ext);

  const { audioMessage } = await prepareWAMessageMedia(
    { audio: oggBuffer, mimetype: 'audio/ogg; codecs=opus', ptt: true },
    { upload: client.waUploadToServer }
  );

  const chosenSec =
    realSeconds > 0 ? realSeconds : fallbackSeconds > 0 ? fallbackSeconds : 5;
  const finalSeconds = Math.max(1, Math.min(MAX_DURATION, Math.round(chosenSec)));

  audioMessage.seconds = finalSeconds;
  audioMessage.ptt = true;
  audioMessage.mimetype = 'audio/ogg; codecs=opus';
  if (!audioMessage.waveform || !audioMessage.waveform.length) {
    audioMessage.waveform = generateWaveform(oggBuffer);
  }

  return audioMessage;
}

async function sendCombinedAudioSticker(client, chat, stickerBuffer, isAnimated, audioMsg) {
  await ensurePatched();

  const prepared = await prepareWAMessageMedia(
    { sticker: stickerBuffer, isAnimated },
    { upload: client.waUploadToServer }
  );

  prepared.stickerMessage.isAnimated = Boolean(isAnimated);
  prepared.stickerMessage.audioMessage = audioMsg;

  const payload = {
    __proto__: prepared,
    audioStickerMessage: { message: prepared },
    messageContextInfo: { messageSecret: randomBytes(32) },
  };

  await client.relayMessage(chat, payload, {});
}

function startStickerSession({
  m,
  client,
  send,
  stickerBuffer,
  isAnimated,
  packname,
  author,
  usedPrefix,
  command,
}) {
  const key = getSessionKey(m);
  clearUserSession(key);

  const onExpire = () => {
    const current = sessions.get(key);
    if (!current) return;
    // Jangan hapus sesi saat audio sedang digabungkan. Unduhan/konversi bisa
    // lebih lama dari hitungan mundur, dan menghapus sesi di tengah proses
    // membuat hasil akhirnya hilang.
    if (current.processing) {
      current.timer = setTimeout(onExpire, 5000);
      return;
    }
    sessions.delete(key);
    if (client?.sendMessage) {
      client
        .sendMessage(
          m.chat,
          {
            text: `⏰ *SESI AUDIO STICKER BERAKHIR*\n> _Waktu tunggu ${SESSION_SECONDS} detik telah habis. Silakan kirim ulang foto jika ingin membuat Audio Sticker._`,
          },
          { quoted: m }
        )
        .catch(() => {});
    }
  };
  const timer = setTimeout(onExpire, SESSION_SECONDS * 1000);

  sessions.set(key, {
    stickerBuffer,
    isAnimated,
    packname,
    author,
    expiresAt: Date.now() + SESSION_SECONDS * 1000,
    processing: false,
    timer,
  });

  return send(
    `✦ *SESI AUDIO STICKER AKTIF* ✦\n` +
      `> _Media stiker berhasil disimpan ke dalam sesi sementara._\n\n` +
      `╭─「 *DETAIL SESI* 」\n` +
      `│ ◦ *Pack* : *${packname}*\n` +
      `│ ◦ *Author* : *${author}*\n` +
      `│ ◦ *Tipe* : \`${isAnimated ? 'Animated GIF' : 'Static Image'}\`\n` +
      `│ ◦ *Durasi Audio Maks* : \`${MAX_DURATION} Detik\`\n` +
      `│ ◦ *Estimasi Waktu* : \`${SESSION_SECONDS} Detik\`\n` +
      `╰───────────────\n\n` +
      `╭─「 *LANGKAH SELANJUTNYA* 」\n` +
      `│ 1. Kirim *Audio MP3 / Voice Note / Video* langsung ke chat ini\n` +
      `│ 2. Atau *Reply Audio / Voice Note / Video* dengan \`${usedPrefix}${command}\`\n` +
      `│ 3. Ketik \`${usedPrefix}${command} batal\` untuk membatalkan\n` +
      `╰───────────────`
  );
}

async function consumeSessionWithAudio(m, client, send, react, session, audioNode, audioInfo) {
  const key = getSessionKey(m);
  session.processing = true;
  await react('⏳');

  try {
    const audioBuf = await downloadBuffer(audioNode, audioInfo, client);
    if (!audioBuf || !audioBuf.length) throw new Error('Gagal mengunduh file audio/video.');

    const ext =
      audioInfo.kind === 'video'
        ? 'mp4'
        : /ogg|opus/i.test(audioInfo.mime)
          ? 'ogg'
          : /mp4|m4a|aac/i.test(audioInfo.mime)
            ? 'm4a'
            : 'mp3';

    const audioMsg = await buildAudioMessageFromBuffer(
      client,
      audioBuf,
      ext,
      audioInfo.seconds
    );

    await sendCombinedAudioSticker(
      client,
      m.chat,
      session.stickerBuffer,
      session.isAnimated,
      audioMsg
    );

    clearUserSession(key);
    await react('✅');
  } catch (err) {
    session.processing = false;
    console.error('[AUDIOSTICKER SESSION ERROR]', err);
    await react('❌');
    await send(`❌ Gagal menggabungkan suara ke stiker: ${err?.message || String(err)}`);
  }
}

/**
 * Hook pasif untuk router. Pesan audio/video tanpa command tetap dilanjutkan
 * ke sesi yang aktif, karena wrapClassic menolak pesan tanpa command.
 */
async function passiveAudioSticker({ sock, m, reply } = {}) {
  if (!sock || !m) return false;

  const key = getSessionKey(m);
  const session = sessions.get(key);
  if (!session || session.processing) return false;

  const ownInfo = detectMediaInfo(m);
  const quotedInfo = detectMediaInfo(m.quoted);
  const ownAudio = ownInfo.kind === 'audio' || ownInfo.kind === 'video';
  const quotedAudio = quotedInfo.kind === 'audio' || quotedInfo.kind === 'video';
  if (!ownAudio && !quotedAudio) return false;

  const send = reply || ((text) => sock.sendMessage(m.chat, { text }, { quoted: m }));
  const react = (emoji) =>
    sock.sendMessage(m.chat, { react: { text: emoji, key: m.key } }).catch(() => {});

  await consumeSessionWithAudio(
    m,
    sock,
    send,
    react,
    session,
    ownAudio ? m : m.quoted,
    ownAudio ? ownInfo : quotedInfo
  );
  return true;
}

globalThis.__audioStickerPassive = passiveAudioSticker;

const handler = async (m, extra = {}) => {
  const {
    sock,
    conn,
    text,
    reply,
    usedPrefix = '.',
    command = 'audiosticker',
  } = extra;
  const client = sock || conn || m.conn || global.conn || global.sock;
  const send = reply || ((t) => client.sendMessage(m.chat, { text: t }, { quoted: m }));
  const react = async (emoji) => {
    if (client?.sendMessage) {
      await client
        .sendMessage(m.chat, { react: { text: emoji, key: m.key } })
        .catch(() => {});
    }
  };

  const key = getSessionKey(m);
  const activeSession = sessions.get(key);
  const rawText = String(text || '').trim();

  if (/^(batal|cancel|stop)$/i.test(rawText)) {
    if (!activeSession) return send('⚠️ Tidak ada sesi Audio Sticker yang sedang aktif.');
    clearUserSession(key);
    await react('✅');
    return send('✅ Sesi Audio Sticker berhasil dibatalkan.');
  }

  const ownInfo = detectMediaInfo(m);
  const quoted = m.quoted;
  const quotedInfo = detectMediaInfo(quoted);

  const hasOwnVisual =
    ownInfo.kind === 'video' || ownInfo.kind === 'image' || ownInfo.kind === 'webp';
  const hasQuotedVisual =
    quotedInfo.kind === 'video' ||
    quotedInfo.kind === 'image' ||
    quotedInfo.kind === 'webp';
  const hasOwnAudio = ownInfo.kind === 'audio';
  const hasQuotedAudio = quotedInfo.kind === 'audio';
  // Video juga bisa menjadi sumber audio saat sesi aktif. Tanpa ini, video
  // yang dikirim untuk menggabungkan suara malah membuat sesi baru.
  const ownSessionAudio = hasOwnAudio || ownInfo.kind === 'video';
  const quotedSessionAudio = hasQuotedAudio || quotedInfo.kind === 'video';

  if (activeSession && !activeSession.processing && (ownSessionAudio || quotedSessionAudio)) {
    const targetAudioNode = ownSessionAudio ? m : quoted;
    const targetAudioInfo = ownSessionAudio ? ownInfo : quotedInfo;
    return await consumeSessionWithAudio(
      m,
      client,
      send,
      react,
      activeSession,
      targetAudioNode,
      targetAudioInfo
    );
  }

  if (!hasOwnVisual && !hasQuotedVisual && !hasOwnAudio && !hasQuotedAudio) {
    if (activeSession) {
      const remSec = Math.max(1, Math.ceil((activeSession.expiresAt - Date.now()) / 1000));
      return send(
        `✦ *SESI AUDIO STICKER MASIH AKTIF* ✦\n` +
          `> Sisa waktu: \`${remSec} detik\`\n` +
          `> Kirim/reply *audio / voice note / video* dengan \`${usedPrefix}${command}\` untuk menggabungkan.\n` +
          `> Ketik \`${usedPrefix}${command} batal\` untuk membatalkan.`
      );
    }
    return send(
      `✦ *AUDIO STICKER* ✦\n` +
        `> Kirim atau reply *foto / video / stiker* dengan \`${usedPrefix}${command}\` untuk memulai.\n` +
        `> Lalu kirim/reply *audio / voice note / video* (maks ${MAX_DURATION} detik).\n` +
        `> Format: \`${usedPrefix}${command} Pack|Author\`\n` +
        `> Batalkan: \`${usedPrefix}${command} batal\``
    );
  }

  if ((hasOwnAudio || hasQuotedAudio) && !activeSession) {
    return send(
      `⚠️ Belum ada sesi stiker. Kirim/reply *foto, video, atau stiker* dengan \`${usedPrefix}${command}\` dulu, lalu kirim audionya.`
    );
  }

  const visualNode = hasOwnVisual ? m : quoted;
  const visualInfo = hasOwnVisual ? ownInfo : quotedInfo;
  const [packInput, authorInput] = rawText.split('|').map((s) => s.trim());
  const packname =
    packInput || global.stickpack || global.packname || global.namebot || 'Tsukasa';
  const author =
    authorInput ||
    global.stickauth ||
    global.stickauthor ||
    global.ownername ||
    global.namebot ||
    'Tsukasa';

  await react('⏳');
  try {
    const visualBuf = await downloadBuffer(visualNode, visualInfo, client);
    if (!visualBuf || !visualBuf.length) throw new Error('Gagal mengunduh media visual.');

    const isAnimated = visualInfo.kind === 'video' || Boolean(visualInfo.isAnimated);
    const stickerBuffer = await buildStickerWithExif(
      visualBuf,
      visualInfo.kind,
      packname,
      author
    );

    // Video dengan suara: langsung kirim stiker bersuara memakai audio video.
    if (visualInfo.kind === 'video') {
      try {
        const audioMsg = await buildAudioMessageFromBuffer(
          client,
          visualBuf,
          'mp4',
          visualInfo.seconds
        );
        await sendCombinedAudioSticker(client, m.chat, stickerBuffer, true, audioMsg);
        await react('✅');
        return;
      } catch (err) {
        console.error('[AUDIOSTICKER VIDEO AUDIO]', err?.message || err);
      }
    }

    // Foto / stiker / video tanpa suara: simpan stiker, tunggu audio berikutnya.
    return await startStickerSession({
      m,
      client,
      send,
      stickerBuffer,
      isAnimated,
      packname,
      author,
      usedPrefix,
      command,
    });
  } catch (err) {
    console.error('[AUDIOSTICKER ERROR]', err);
    await react('❌');
    return send(`❌ Gagal membuat stiker: ${err?.message || String(err)}`);
  }
};

handler.help = [
  'audiosticker (foto/video/stiker)',
  'audiosticker Pack|Author',
  'audiosticker batal',
];
handler.tags = ['sticker'];
handler.command = ['audiosticker', 'stickeraudio', 'saudio'];
handler.category = 'sticker';
handler.description =
  'Stiker bersuara maks 25 detik (video otomatis animasi + sesi foto 60 detik)';
handler.limit = true;
handler.register = true;

export default wrapClassic(handler);
