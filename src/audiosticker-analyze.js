'use strict';

/**
 * Unduh audio dari stiker bersuara, potong 5 detik pertama, lalu minta Gemini
 * menilai apakah audio itu termasuk trap/NSFW (desahan, erotis, pornografi
 * audio, atau suara provokatif sejenis).
 */

const { execFile } = require('child_process');
const { promisify } = require('util');
const { randomBytes } = require('crypto');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const log = require('./logger');
const wa = require('./wa');
const llm = require('./llm');
const { extractAudioSticker } = require('./audiosticker-detect');

const execFileAsync = promisify(execFile);
const CLIP_SECONDS = Math.max(1, Math.min(10, Number(process.env.ANTITRAP_CLIP_SECONDS) || 5));
const MAX_AUDIO_BYTES = Math.max(
  64 * 1024,
  Number(process.env.ANTITRAP_MAX_AUDIO_BYTES) || 6 * 1024 * 1024
);

function ffmpegBin() {
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
  for (const pkg of ['@ffmpeg-installer/ffmpeg', 'ffmpeg-static']) {
    try {
      const mod = require(pkg);
      const bin = mod && mod.path ? mod.path : mod;
      if (typeof bin === 'string' && bin) return bin;
    } catch {
      /* paket tidak tersedia */
    }
  }
  return 'ffmpeg';
}

function runFfmpeg(args) {
  return execFileAsync(ffmpegBin(), args, { maxBuffer: 16 * 1024 * 1024 });
}

function extensionFromMime(mime) {
  const m = String(mime || '').toLowerCase();
  if (/mp4|m4a|aac/.test(m)) return 'm4a';
  if (/mpeg|mp3/.test(m)) return 'mp3';
  if (/wav/.test(m)) return 'wav';
  if (/webm/.test(m)) return 'webm';
  return 'ogg';
}

async function downloadAudioSticker(m) {
  const audioMessage = extractAudioSticker(m);
  if (!audioMessage) return null;

  const baileys = wa.getBaileys();
  if (!baileys || typeof baileys.downloadContentFromMessage !== 'function') return null;

  try {
    const stream = await baileys.downloadContentFromMessage(audioMessage, 'audio');
    const chunks = [];
    let total = 0;
    for await (const chunk of stream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_AUDIO_BYTES) break;
      chunks.push(buf);
    }
    const buffer = Buffer.concat(chunks);
    if (!buffer.length) return null;
    return {
      buffer,
      mimetype: String(audioMessage.mimetype || 'audio/ogg; codecs=opus'),
    };
  } catch (err) {
    log.warn('[AUDIOTRAP] gagal mengunduh audio stiker:', err.message);
    return null;
  }
}

async function clipToSeconds(media, seconds = CLIP_SECONDS) {
  const id = randomBytes(6).toString('hex');
  const inExt = extensionFromMime(media.mimetype);
  const inPath = path.join(os.tmpdir(), `antitrap_in_${id}.${inExt}`);
  const outPath = path.join(os.tmpdir(), `antitrap_out_${id}.ogg`);

  try {
    await fs.writeFile(inPath, media.buffer);
    await runFfmpeg([
      '-y',
      '-i',
      inPath,
      '-t',
      String(seconds),
      '-vn',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-c:a',
      'libopus',
      '-b:a',
      '24k',
      '-application',
      'voip',
      '-f',
      'ogg',
      outPath,
    ]);
    const clipped = await fs.readFile(outPath);
    if (clipped && clipped.length) {
      return { buffer: clipped, mimetype: 'audio/ogg; codecs=opus' };
    }
  } catch (err) {
    log.warn('[AUDIOTRAP] gagal memotong audio, pakai audio asli:', err.message);
  } finally {
    await fs.unlink(inPath).catch(() => {});
    await fs.unlink(outPath).catch(() => {});
  }

  return media;
}

/**
 * @returns {Promise<{ok:boolean, unsafe:boolean, category?:string, reason?:string, error?:string}>}
 */
async function analyzeAudioSticker(m) {
  const media = await downloadAudioSticker(m);
  if (!media) return { ok: false, unsafe: false, error: 'audio tidak ditemukan' };

  const clipped = await clipToSeconds(media);
  if (!clipped || !clipped.buffer || !clipped.buffer.length) {
    return { ok: false, unsafe: false, error: 'audio kosong' };
  }

  const verdict = await llm.classifyAudioSticker(clipped.buffer, clipped.mimetype);
  if (!verdict || !verdict.ok) {
    return {
      ok: false,
      unsafe: false,
      error: (verdict && verdict.error) || 'AI tidak merespons',
    };
  }
  return verdict;
}

module.exports = { analyzeAudioSticker };
