'use strict';

// Integrasi server Akar Siaga (agribot) ke proses & port yang sama dengan bot.
//
// Sebelumnya agribot menjalankan http.createServer() sendiri di folder
// agribot/. Di panel dengan satu allocation, dua proses yang mendengarkan port
// berbeda tidak bisa diakses dari luar. Modul ini hanya memuat logika agribot
// (routes, watchdog, simulator, ringkasan harian) lalu menyerahkan request
// /api/* dari HttpApi bot ke handler agribot. Tidak ada listen() kedua.
//
// Aktif secara bawaan. Setel AGRIBOT_ENABLED=0 bila hanya ingin menjalankan
// bot WhatsApp tanpa endpoint Akar Siaga.

const log = require('./logger');

let state = null;

function envFlag(name, fallback = true) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return !['0', 'false', 'no', 'off'].includes(String(raw).trim().toLowerCase());
}

function init() {
  if (state) return state;

  if (!envFlag('AGRIBOT_ENABLED', true)) {
    state = { enabled: false, reason: 'AGRIBOT_ENABLED=0' };
    log.info('[AGRIBOT] dinonaktifkan lewat AGRIBOT_ENABLED=0');
    return state;
  }

  try {
    const cfg = require('../agribot/src/config');
    const handle = require('../agribot/src/routes');
    const { save } = require('../agribot/src/store');
    const { startWatchdog } = require('../agribot/src/device');
    const fcm = require('../agribot/src/fcm');
    const sim = require('../agribot/src/simulator');
    const summary = require('../agribot/src/summary');

    // Jangan pernah menerima API_KEY kosong: routes membandingkan header
    // x-api-key dengan nilai ini, sehingga kunci kosong = siapa pun bisa masuk.
    if (String(cfg.API_KEY || '').length < 8) {
      state = {
        enabled: false,
        reason: 'API_KEY Akar Siaga belum diisi (minimal 8 karakter)',
      };
      log.warn('[AGRIBOT] dinonaktifkan: set API_KEY (minimal 8 karakter) di panel.');
      return state;
    }

    startWatchdog().unref?.();
    if (sim.enabled()) sim.start();
    summary.start().unref?.();
    setInterval(save, 30000).unref?.();
    // Simpan sekali saat proses berhenti, tanpa mendaftarkan handler baru
    // yang memanggil process.exit (itu tugas index.js).
    process.on('exit', () => {
      try {
        save();
      } catch {
        /* best-effort */
      }
    });

    state = { enabled: true, cfg, handle, save };

    log.info(
      `[AGRIBOT] endpoint /api/* aktif di port bot (push Firebase: ${
        fcm.enabled() ? 'aktif' : 'mati'
      }, Telegram: ${cfg.TG_BOT_TOKEN ? 'aktif' : 'mati'}, simulator: ${
        sim.enabled() ? 'aktif' : 'mati'
      }, AI: ${cfg.GEMINI_API_KEY ? cfg.GEMINI_MODEL : 'mati'})`
    );
    if (cfg.PUBLIC_URL) {
      const code = 'AKS1.' + Buffer.from(JSON.stringify({ u: cfg.PUBLIC_URL, k: cfg.API_KEY })).toString('base64url');
      log.info(`[AGRIBOT] kode sambung: ${code}`);
    } else {
      log.warn('[AGRIBOT] PUBLIC_URL kosong; kode sambung tidak dibuat otomatis.');
    }
    return state;
  } catch (err) {
    state = { enabled: false, reason: err.message || 'gagal memuat agribot' };
    log.error('[AGRIBOT] gagal dimuat:', err.message);
    return state;
  }
}

function enabled() {
  return init().enabled;
}

function reason() {
  return init().reason || '';
}

// Dipanggil HttpApi untuk path /api/*. Mengembalikan true bila request sudah
// ditangani (respons ditulis oleh handler agribot).
async function handleRequest(req, res) {
  const current = init();
  if (!current.enabled) return false;
  await current.handle(req, res);
  return true;
}

module.exports = { init, enabled, reason, handleRequest };
