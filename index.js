'use strict';

const path = require('path');

// Sinkronkan .env dengan .env.example SEBELUM dotenv memuatnya, supaya
// variabel baru dari update langsung tersedia pada start/restart ini juga.
const { syncEnvFile } = require('./src/envsync');
const envSync = syncEnvFile();

const log = require('./src/logger');
const qrcode = require('qrcode-terminal');

if (envSync.created) {
  log.info('[ENV] .env belum ada, dibuat dari .env.example.');
} else if (envSync.added && envSync.added.length) {
  log.info(`[ENV] ${envSync.added.length} variabel baru ditambahkan dari .env.example: ${envSync.added.join(', ')}`);
} else if (envSync.disabled) {
  log.info('[ENV] Sinkronisasi .env dimatikan (ENV_SYNC_ENABLED=off).');
} else if (!envSync.ok && envSync.reason === 'no-example') {
  log.warn('[ENV] .env.example tidak ditemukan; sinkronisasi .env dilewati.');
} else if (!envSync.ok) {
  log.warn(`[ENV] Gagal menyinkronkan .env: ${envSync.reason}`);
}

const { load } = require('./src/config');
const settings = require('./src/settings');
const { Store } = require('./src/state');
const memory = require('./src/memory');
const llm = require('./src/llm');
const wa = require('./src/wa');
const { messageCache } = require('./src/messagecache');
const { TaskQueue } = require('./src/taskqueue');
const { Router } = require('./src/router');
const { HttpApi } = require('./src/httpapi');
const agribot = require('./src/agribot');
const tunnel = require('./src/tunnel');
const { Reminders } = require('./src/reminders');
const { AnimeChannelPoster } = require('./src/features/animechannel');
const { GroupTools } = require('./src/features/grouptools');
const { GroupGuard } = require('./src/features/groupguard');
const { VerifStore } = require('./src/verifstore');
const { TikTokAccounts } = require('./src/tiktokaccounts');
const { TikTokMonitor } = require('./src/tiktokmonitor');
const { Updater } = require('./src/updater');
const metrics = require('./src/metrics');
const { downloadQueue } = require('./src/downloadqueue');
const { SessionBackup } = require('./src/backup');
const { AuditLog } = require('./src/audit');
const { Promo } = require('./src/promo');
const { hardenAuthState } = require('./src/waauth');
const { resetLoggedOutSession } = require('./src/sessionreset');

// Logger Baileys sudah diarahkan ke logger aplikasi (lihat src/wa.js).
const logger = wa.logger;

function ownerTarget(cfg) {
  const raw = String(
    process.env.OWNER_JID ||
      process.env.OWNER_NUMBER ||
      process.env.PAIRING_NUMBER ||
      cfg.ownerJid ||
      ''
  ).trim();
  if (!raw) return '';
  if (raw.includes('@')) return raw;
  const digits = raw.replace(/\D+/g, '');
  return digits ? `${digits}@s.whatsapp.net` : '';
}

/**
 * Error Baileys yang tidak fatal: query awal/presence timeout saat koneksi
 * baru dibuka. Tetap dicatat sebagai metrik, tetapi tidak perlu spam owner.
 */
function isTransientWaError(tag, message) {
  if (!/^WA(?::|$)/i.test(String(tag || ''))) return false;
  const text = String(message || '')
    .toLowerCase()
    .replace(/\s+/g, ' ');

  // Race normal di grup: pesan tiba sebelum SenderKey dibagikan, sehingga
  // libsignal gagal mendekripsi lalu transaksi di-rollback. WhatsApp akan
  // mengirim ulang pesan/sesi secara otomatis; bukan kegagalan bot dan tidak
  // perlu memicu notifikasi error ke owner.
  if (/no session found to decrypt message/.test(text)) return true;
  if (
    /transaction failed, rolling back/.test(text) &&
    /(decrypt|decryption|session|senderkey|sender key|forbidden)/.test(text)
  ) {
    return true;
  }
  // Media yang tidak membawa mediaKey (mis. pesan lama/sekali lihat yang sudah
  // kedaluwarsa) tidak bisa diunduh. Ini bukan kegagalan bot, jadi cukup
  // dicatat di log tanpa notifikasi ke owner.
  if (/cannot derive from empty media key/.test(text)) return true;

  if (!/(timed out|timeout)/.test(text)) return false;
  return /unexpected error in '(init queries|presence update requests)'/.test(text);
}

// ---------------- Pemulihan sesi WhatsApp ----------------

// Saat WhatsApp mencabut sesi (401), kredensial lama tidak bisa dipakai lagi.
// Baileys akan terus mencoba "login" dengan device yang tidak terdaftar dan
// gagal berulang, sehingga QR/pairing code tidak pernah muncul. Folder sesi
// dipindahkan (bukan dihapus) agar bot masuk alur pairing baru tanpa perlu
// restart manual dari panel.
const SESSION_RESET_ON_LOGOUT =
  String(process.env.SESSION_RESET_ON_LOGOUT || 'true')
    .trim()
    .toLowerCase() !== 'false';

async function main() {
  const cfg = load();
  llm.init(cfg);
  memory.loadAll();

  const updater = new Updater(cfg, {
    appDir: __dirname,
    notify: async (text) => {
      if (cfg.passiveMode) {
        log.info(`[UPDATE] ${String(text || '').split('\n')[0]}`);
        return;
      }
      const to = ownerTarget(cfg);
      if (!to) return;
      try {
        await wa.sendText(to, text);
      } catch (err) {
        log.warn('[UPDATE] gagal kirim notifikasi:', err.message);
      }
    },
  });

  // Baileys v7 adalah paket ESM. Muat lewat dynamic import agar tetap
  // kompatibel dengan aplikasi CommonJS ini (dan Node 20/22 di Pterodactyl).
  let baileys;
  try {
    baileys = await import('@whiskeysockets/baileys');
  } catch (err) {
    log.error('[FATAL] Gagal memuat @whiskeysockets/baileys:', err.message);
    process.exit(1);
  }
  wa.setBaileys(baileys);
  // Baileys rc14 membuang field 134 (audioStickerMessage) saat decode, jadi
  // pesan stiker bersuara masuk terlihat kosong. Pasang marker lebih awal
  // sebelum socket dibuat supaya filter .antitrap bisa mendeteksinya.
  try {
    require('./src/audiosticker-detect').patchAudioStickerDecode(baileys);
  } catch (err) {
    log.warn('[WA] gagal memasang deteksi audio sticker:', err.message);
  }
  const makeWASocket = baileys.default || baileys.makeWASocket;
  const {
    useMultiFileAuthState,
    fetchLatestBaileysVersion,
    fetchLatestWaWebVersion,
    DisconnectReason,
  } = baileys;

  const store = new Store(cfg.stateDb);
  let waReady = false;
  const isReady = () => waReady;
  const backup = new SessionBackup(cfg);
  const audit = new AuditLog(cfg);
  const promo = new Promo(cfg);
  downloadQueue.setConcurrency(cfg.downloadQueueConcurrency);
  // Mode pasif: tetap menerima pesan, tetapi tidak mengirim apa pun kecuali
  // membalas perintah/panggilan. Semua pengirim otomatis dimatikan.
  const passive = Boolean(cfg.passiveMode);

  // Error hook: catat metrik dan kirim notifikasi ke owner dengan cooldown.
  let lastAlertAt = 0;
  let alertInFlight = false;
  let alertWindowStart = Date.now();
  let alertWindowCount = 0;
  const alertTagAt = new Map();
  // Error kuota/rate-limit bukan masalah yang perlu dilaporkan ke WhatsApp.
  // Melaporkannya berulang justru berisiko membuat nomor bot kena batasan spam.
  const ALERT_QUIET_RE =
    /(kuota|quota|rate.?limit|too many requests|\b429\b|cooldown sementara|waf block|just a moment|slardarClientWAF|cloudflare|performing security verification)/i;
  log.setErrorHook(({ tag, message }) => {
    metrics.recordError(message, { tag });
    if (isTransientWaError(tag, message)) return;
    if (ALERT_QUIET_RE.test(String(message || ''))) return;
    if (passive) return;
    if (!cfg.healthAlertEnabled || alertInFlight || !waReady) return;
    const cooldownMs = Math.max(10, Number(cfg.healthAlertCooldownSec) || 120) * 1000;
    const now = Date.now();
    if (now - lastAlertAt < cooldownMs) return;
    const tagKey = String(tag || 'APP').toUpperCase();
    const tagCooldownMs =
      Math.max(60, Number(cfg.healthAlertTagCooldownSec) || 900) * 1000;
    if (now - (alertTagAt.get(tagKey) || 0) < tagCooldownMs) return;
    const maxPerHour = Math.max(1, Number(cfg.healthAlertMaxPerHour) || 6);
    if (now - alertWindowStart >= 60 * 60 * 1000) {
      alertWindowStart = now;
      alertWindowCount = 0;
    }
    if (alertWindowCount >= maxPerHour) return;
    const to = ownerTarget(cfg);
    if (!to) return;
    lastAlertAt = now;
    alertWindowCount += 1;
    alertTagAt.set(tagKey, now);
    alertInFlight = true;
    const { formatDateTime } = require('./src/util');
    const text = [
      '⚠️ *Error Tsukasa*',
      `• Waktu: ${formatDateTime(now, cfg.timezone)}`,
      `• Tag: ${tag || 'APP'}`,
      `• Pesan: ${String(message || '-').slice(0, 300)}`,
      `• Total error: ${metrics.snapshot().counters.errors}`,
    ].join('\n');
    wa
      .sendText(to, text)
      .catch(() => {})
      .finally(() => {
        alertInFlight = false;
      });
  });
  const animeChannel = new AnimeChannelPoster(cfg, store, isReady);
  const reminders = new Reminders(cfg);
  const groupTools = new GroupTools(cfg, store);
  const groupGuard = new GroupGuard(cfg, store);
  const verifStore = new VerifStore(cfg);
  const tiktokAccounts = new TikTokAccounts(cfg);
  const tiktokMonitor = new TikTokMonitor(cfg, verifStore, isReady, tiktokAccounts);

  // Terapkan perubahan !config ke layanan yang sedang berjalan.
  settings.setHook((key) => {
    if (key === 'ANIME_CHANNEL_ENABLED') {
      if (cfg.animeChannel.enabled && waReady && !passive) animeChannel.start();
      else animeChannel.stop();
    }
    if (key === 'ANIME_CHANNEL_JID' || key === 'ANIME_CHANNEL_INVITE') {
      animeChannel.channelJid = '';
      animeChannel.channelName = '';
    }
    if (key === 'ANIME_CHANNEL_INTERVAL_MIN') {
      animeChannel.reschedule();
    }
    if (key === 'TIKTOK_MONITOR_ENABLED') {
      if (cfg.tiktokMonitorEnabled && waReady) tiktokMonitor.start();
      else tiktokMonitor.stop();
    }
    if (key === 'TIKTOK_CHECK_MIN' || key === 'TIKTOK_POLL_MS') {
      if (cfg.tiktokMonitorEnabled && waReady) tiktokMonitor.reconfigure();
      else tiktokMonitor.stop();
    }
    if (key === 'AUTO_UPDATE_ENABLED' || key === 'AUTO_UPDATE_CHECK_MIN') {
      if (waReady) updater.reschedule();
      else updater.stop();
    }
    if (key.startsWith('SESSION_BACKUP_')) {
      backup.stop();
      backup.configure(cfg);
      if (cfg.sessionBackupEnabled) backup.start();
    }
    if (key === 'DOWNLOAD_QUEUE_CONCURRENCY') {
      downloadQueue.setConcurrency(cfg.downloadQueueConcurrency);
    }
    if (
      key === 'AUDIT_LOG_ENABLED' ||
      key === 'AUDIT_LOG_PATH' ||
      key === 'AUDIT_LOG_MAX_BYTES'
    ) {
      audit.configure(cfg);
    }
  });

  const api = new HttpApi(cfg, isReady);
  api.start();
  // Server Akar Siaga berbagi proses/port dengan bot. Inisialisasi di sini
  // supaya watchdog, ringkasan harian, dan simulator langsung berjalan.
  agribot.init();
  // Cloudflare Tunnel opsional: memberi URL HTTPS publik tanpa root/reverse
  // proxy di host. Hanya aktif bila CLOUDFLARE_TUNNEL_TOKEN diisi.
  tunnel.start();
  backup.start();

  log.info(`[BOOT] ${cfg.botName} | mode ${cfg.mode} | trigger "${cfg.trigger}"`);
  log.info(
    `[BOOT] session ${cfg.sessionDir} | state ${cfg.stateDb} | http ${
      cfg.host || '0.0.0.0'
    }:${cfg.port}`
  );

  let reconnectAttempts = 0;
  let reconnectTimer = null;
  let currentSock = null;
  let shuttingDown = false;
  // Dipakai lintas reconnect: 401 sesudah pair-success tidak boleh langsung
  // dianggap logout sungguhan (server meminta restart koneksi setelah pairing).
  let lastPairSuccessAt = 0;
  // 405 = server menolak koneksi, umumnya karena versi WA Web yang dipakai
  // sudah basi. Hitung berturut-turut supaya reconnect tidak menghantam server.
  let code405Streak = 0;

  // ------------------------------------------------------------------
  // Resolusi versi WhatsApp Web
  // ------------------------------------------------------------------
  // fetchLatestBaileysVersion() membaca versi dari repo Baileys dan bisa
  // tertinggal dari WhatsApp. Sejak 2026 server menolak versi basi dengan
  // status 405 ("Connection Failure") tepat setelah handshake, sebelum QR
  // atau pairing code sempat dipakai. fetchLatestWaWebVersion() membaca
  // sw.js WhatsApp sehingga sesuai dengan yang diminta server.
  let cachedWaVersions = [];
  let cachedWaVersionAt = 0;
  let lastWaVersionAttemptAt = 0;
  let waVersionIndex = 0;
  let forcedWaVersionLogged = false;
  const waVersionTtlMs = Math.max(60, Number(cfg.waVersionTtlSec) || 6 * 60 * 60) * 1000;
  // Versi yang dilaporkan berhasil pairing saat 405 melanda (issue Baileys
  // #2370). Dipakai sebagai kandidat cadangan bila versi terbaru ditolak.
  const builtInWaVersions = [[2, 3000, 1033893291]];
  const extraWaVersions = String(process.env.WA_WEB_VERSION_FALLBACKS || '')
    .split(/[;,\s]+/)
    .map((value) => parseWaVersion(value))
    .filter(Boolean);

  function parseWaVersion(value) {
    if (Array.isArray(value) && value.length === 3) {
      const nums = value.map((n) => Number(n));
      return nums.every((n) => Number.isFinite(n) && n > 0) ? nums : null;
    }
    const parts = String(value || '')
      .split(/[.,\s]+/)
      .map((n) => Number(n))
      .filter((n) => Number.isFinite(n));
    return parts.length === 3 && parts.every((n) => n > 0) ? parts : null;
  }

  // Kumpulkan beberapa kandidat versi sekaligus. Kalau satu versi ditolak
  // server (405), reconnect berikutnya memakai kandidat selanjutnya.
  async function collectWaVersions() {
    const list = [];
    const seen = new Set();
    const push = (version) => {
      if (!version) return;
      const key = version.join('.');
      if (seen.has(key)) return;
      seen.add(key);
      list.push(version);
    };
    let bundledFallback = null;

    if (typeof fetchLatestWaWebVersion === 'function') {
      try {
        const res = await fetchLatestWaWebVersion();
        const version = parseWaVersion(res && res.version);
        if (version && (!res || res.isLatest !== false)) {
          push(version);
          log.info(`[WA] Versi WA Web terbaru: ${version.join('.')}`);
        } else if (version) {
          // Gagal membaca sw.js: fungsi mengembalikan versi bawaan paket yang
          // justru bisa jadi penyebab 405. Taruh paling akhir.
          bundledFallback = version;
          log.warn('[WA] sw.js WhatsApp tidak terbaca; memakai kandidat cadangan.');
        }
      } catch (err) {
        log.warn('[WA] gagal mengambil versi WA Web:', err.message);
      }
    }

    for (const version of extraWaVersions) push(version);
    for (const version of builtInWaVersions) push(version);

    if (typeof fetchLatestBaileysVersion === 'function') {
      try {
        const res = await fetchLatestBaileysVersion();
        const version = parseWaVersion(res && res.version);
        // isLatest:false berarti versi bawaan paket; jangan diutamakan.
        if (version && (!res || res.isLatest !== false)) push(version);
      } catch (err) {
        log.warn('[WA] gagal mengambil versi Baileys:', err.message);
      }
    }

    push(bundledFallback);
    return list;
  }

  async function resolveWaVersion(force = false) {
    const forced = parseWaVersion(cfg.waWebVersion);
    if (forced) {
      if (!forcedWaVersionLogged) {
        forcedWaVersionLogged = true;
        log.info(`[WA] Versi WA Web dari WA_WEB_VERSION: ${forced.join('.')}`);
      }
      return forced;
    }

    const now = Date.now();
    const expired = !cachedWaVersions.length || now - cachedWaVersionAt >= waVersionTtlMs;
    // Saat 405 berulang, jangan fetch tiap reconnect: cukup sekali per menit.
    const shouldRefresh = expired || (force && now - lastWaVersionAttemptAt >= 60 * 1000);
    if (shouldRefresh) {
      lastWaVersionAttemptAt = now;
      cachedWaVersions = await collectWaVersions();
      cachedWaVersionAt = now;
      if (waVersionIndex >= cachedWaVersions.length) waVersionIndex = 0;
    }

    if (!cachedWaVersions.length) {
      log.warn('[WA] Semua sumber versi gagal; memakai versi bawaan Baileys.');
      return null;
    }

    // Versi yang sedang dipakai ditolak 405 -> pindah ke kandidat berikutnya.
    if (force && cachedWaVersions.length > 1) {
      waVersionIndex = (waVersionIndex + 1) % cachedWaVersions.length;
      log.warn(
        `[WA] 405 berulang; mencoba versi cadangan ${cachedWaVersions[waVersionIndex].join('.')}`
      );
    }

    if (waVersionIndex >= cachedWaVersions.length) waVersionIndex = 0;
    return cachedWaVersions[waVersionIndex];
  }

  const messageQueue = new TaskQueue({
    concurrency: Math.max(1, Number(process.env.MSG_CONCURRENCY) || 4),
    onError: (err) => {
      log.error('[ROUTER] error:', err);
      if (process.env.ROUTER_DEBUG === 'true') log.error('[ROUTER] stack:', err.stack);
    },
  });

  async function startSocket(forceVersionRefresh = false) {
    // Bersihkan socket lama agar listener-nya tidak ikut memicu reconnect
    // ganda saat koneksi baru sudah aktif.
    if (currentSock) {
      try {
        currentSock.ev.removeAllListeners();
        currentSock.end(undefined);
      } catch {
        /* ignore */
      }
      currentSock = null;
    }

    const { state, saveCreds } = await useMultiFileAuthState(cfg.sessionDir);
    hardenAuthState(baileys, state, cfg.sessionDir);

    // Baileys mengisi `creds.me` di requestPairingCode() SEBELUM WhatsApp
    // mengonfirmasi kode. Kalau kredensial setengah jadi ini ikut tersimpan,
    // reconnect berikutnya mencoba login sebagai perangkat yang belum terdaftar
    // -> 401 -> reset sesi -> minta kode lagi (loop). Karena itu creds hanya
    // ditulis ke disk setelah pairing benar-benar berhasil (isNewLogin/open).
    // Baileys (v6 maupun v7) selalu menulis `account` saat pair-success.
    // Jadi `me` tanpa `account` pasti kredensial setengah jadi dari
    // requestPairingCode(), bukan sesi valid.
    const stalePairing = Boolean(state.creds.me && !state.creds.account);
    if (stalePairing) {
      delete state.creds.me;
      delete state.creds.pairingCode;
      await saveCreds();
      log.warn('[WA] Kredensial pairing yang belum selesai dibersihkan; akan minta kode/QR baru.');
    }
    let pairingPending = !state.creds.me?.id;
    let credsSaveQueue = Promise.resolve();
    const saveCredsSafely = () => {
      if (pairingPending) return Promise.resolve();
      credsSaveQueue = credsSaveQueue
        .then(() => saveCreds())
        .catch((err) => log.warn('[WA] gagal menyimpan creds:', err.message));
      return credsSaveQueue;
    };

    let pairingRequested = false;
    let pairingRequestedAt = 0;

    const version = await resolveWaVersion(forceVersionRefresh);

    const sock = makeWASocket({
      ...(version ? { version } : {}),
      auth: state,
      logger,
      printQRInTerminal: false,
      // Format Baileys: [platform, browser, versi]. Platform harus dikenal
      // WhatsApp; nilai kustom seperti "Tsukasa" bisa ditolak saat pairing.
      browser: ['Ubuntu', 'Chrome', '22.04.4'],
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
      // Jangan tandai online saat connect. Presence hanya muncul sebentar saat
      // bot mengetik/mengirim pesan, lalu kembali offline (PRESENCE_MODE=auto).
      markOnlineOnConnect: String(cfg.presenceMode || 'auto').toLowerCase() === 'online',
      getMessage: async (key) => messageCache.get(key),
      // Baileys v7: pulihkan sesi yang rusak dan simpan pesan terbaru
      // otomatis supaya retry dari penerima bisa dilayani.
      enableAutoSessionRecreation: true,
      enableRecentMessageCache: true,
    });

    wa.setSock(sock);
    currentSock = sock;

    // Baileys v7 mempublikasikan pasangan LID <-> nomor telepon. Simpan
    // supaya balasan chat pribadi selalu diarahkan ke alamat yang benar.
    sock.ev.on('lid-mapping.update', (mapping) => {
      if (mapping) wa.rememberLidPn(mapping.lid, mapping.pn);
    });
    sock.ev.on('contacts.upsert', (contacts) => {
      for (const c of contacts || []) {
        if (!c || !c.lid) continue;
        const pn = c.jid || (/@s\.whatsapp\.net$/i.test(String(c.id || '')) ? c.id : '');
        if (pn) wa.rememberLidPn(c.lid, pn);
      }
    });
    sock.ev.on('messaging-history.set', (payload) => {
      for (const pair of (payload && payload.lidPnMappings) || []) {
        if (pair && pair.lid && pair.pn) wa.rememberLidPn(pair.lid, pair.pn);
      }
    });

    const router = new Router(
      cfg,
      sock,
      isReady,
      store,
      animeChannel,
      groupTools,
      verifStore,
      tiktokMonitor,
      tiktokAccounts,
      groupGuard,
      updater,
      backup,
      audit,
      promo
    );

    // Akun yang sudah diverifikasi sebelum fitur ini ada tetap ikut dipantau.
    router.verif
      .syncMonitoredAccounts()
      .then((res) => {
        if (res && res.added) {
          log.info(`[TIKTOK] ${res.added} akun verif ditambahkan ke daftar pantauan`);
        }
      })
      .catch((err) => log.error('[TIKTOK] gagal sinkron akun verif:', err.message));

    sock.ev.on('creds.update', saveCredsSafely);

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr, isNewLogin } = update || {};

      // pair-success sudah diterima WhatsApp: kredensial boleh disimpan.
      if (isNewLogin) {
        pairingPending = false;
        lastPairSuccessAt = Date.now();
        // Jangan await di sini: emit listener tidak ditunggu EventEmitter,
        // supaya handler 'open'/'close' tidak bisa interleaving.
        saveCredsSafely();
      }

      if (qr) {
        if (cfg.pairingNumber) {
          // Kode lama tidak bisa dipakai setelah diganti, jadi jangan terlalu
          // sering minta kode baru. Jeda bisa diatur lewat PAIRING_REFRESH_SEC.
          const now = Date.now();
          const refreshMs = Math.max(30, Number(cfg.pairingRefreshSec) || 300) * 1000;
          const shouldRefresh = pairingRequestedAt > 0 && now - pairingRequestedAt >= refreshMs;
          if (!pairingRequested || shouldRefresh) {
            pairingRequested = true;
            pairingRequestedAt = now;
            sock
              .requestPairingCode(cfg.pairingNumber)
              .then((code) => {
                const { formatDateTime } = require('./src/util');
                log.info(
                  '[WA] 🔑 KODE PAIRING TERBARU (' +
                    formatDateTime(Date.now(), cfg.timezone) +
                    ') untuk ' +
                    cfg.pairingNumber +
                    ': ' +
                    code
                );
                log.info(
                  '[WA] Masukkan SEGERA di WhatsApp > Perangkat Tertaut > Tautkan dengan nomor telepon. ' +
                    'Abaikan kode lama; kode diganti tiap ' +
                    Math.round(refreshMs / 1000) +
                    ' detik.'
                );
                // Tulis langsung ke stdout supaya kode tetap terlihat walau
                // LOG_LEVEL di-set di atas "info" di panel hosting.
                process.stdout.write(
                  `\n[PAIRING] KODE: ${code} | ${cfg.pairingNumber} | masukkan segera di WhatsApp\n\n`
                );
              })
              .catch((err) => {
                // Biarkan QR berikutnya mencoba minta kode baru.
                pairingRequested = false;
                log.error('[WA] Gagal minta pairing code:', err.message);
                log.info('[WA] Fallback ke QR:');
                qrcode.generate(qr, { small: true });
              });
          }
        } else {
          log.info('[WA] Scan QR berikut dengan WhatsApp (Perangkat Tertaut):');
          qrcode.generate(qr, { small: true });
        }
      }

      if (connection === 'open') {
        if (pairingPending) {
          pairingPending = false;
          saveCredsSafely();
        }
        waReady = true;
        reconnectAttempts = 0;
        code405Streak = 0;
        metrics.setGauge('waReady', 1);
        metrics.setGauge('reconnectAttempts', 0);
        metrics.setGauge('reconnectDelayMs', 0);
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        log.info(`[WA] Terhubung | ${cfg.botName} siap menerima pesan`);
        // Pastikan status tidak "online" terus-menerus. Bot tetap menerima
        // pesan; presence hanya aktif saat membalas.
        if (String(cfg.presenceMode || 'auto').toLowerCase() !== 'online') {
          setTimeout(() => {
            if (typeof wa.goOfflineNow === 'function') wa.goOfflineNow();
          }, 2000);
        }
        // Backup pertama setelah sesi benar-benar ada (mis. setelah pairing).
        if (cfg.sessionBackupEnabled && !backup.last) {
          backup.runNow().catch(() => {});
        }
        if (!passive) {
          animeChannel.start();
          reminders.start();
          groupTools.start();
        }
        // Moderasi grup tetap aktif karena hanya bereaksi pada pelanggaran.
        groupGuard.start();
        // Monitor TikTok tetap jalan agar /siapaup & history tetap terisi;
        // mode pasif hanya mematikan pengiriman notifikasinya.
        tiktokMonitor.start();
        updater.start();
        if (!passive) promo.start();
      }

      if (connection === 'connecting') {
        waReady = false;
        metrics.setGauge('waReady', 0);
        animeChannel.stop();
        groupTools.stop();
        groupGuard.stop();
        tiktokMonitor.stop();
        updater.stop();
        promo.stop();
        log.info('[WA] Menghubungkan...');
      }

      if (connection === 'close') {
        waReady = false;
        metrics.setGauge('waReady', 0);
        animeChannel.stop();
        reminders.stop();
        groupTools.stop();
        groupGuard.stop();
        tiktokMonitor.stop();
        updater.stop();
        promo.stop();
        if (shuttingDown) return;

        const statusCode =
          lastDisconnect &&
          lastDisconnect.error &&
          lastDisconnect.error.output &&
          lastDisconnect.error.output.statusCode;

        // Pastikan write kredensial terakhir selesai sebelum folder sesi
        // dipindahkan, supaya sesi yang baru saja berhasil tidak ikut hilang.
        await credsSaveQueue.catch(() => {});

        const justPaired = lastPairSuccessAt > 0 && Date.now() - lastPairSuccessAt < 60 * 1000;
        const restartPairing = (forceVersionRefresh = false) => {
          reconnectAttempts = 0;
          metrics.setGauge('reconnectAttempts', 0);
          if (reconnectTimer) return;
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            startSocket(forceVersionRefresh).catch((err) => {
              log.error('[WA] gagal memulai pairing baru:', err.message);
              setTimeout(() => startSocket(forceVersionRefresh).catch(() => {}), 5000);
            });
          }, 1500);
        };

        const serverData =
          lastDisconnect && lastDisconnect.error && lastDisconnect.error.data;
        const serverDetail =
          serverData && typeof serverData === 'object'
            ? [
                serverData.reason ? `reason=${serverData.reason}` : '',
                serverData.location ? `location=${serverData.location}` : '',
              ]
                .filter(Boolean)
                .join(', ')
            : '';

        if (statusCode === 405) {
          code405Streak += 1;
          log.error(
            `[WA] Server menolak koneksi: 405 Connection Failure${serverDetail ? ` (${serverDetail})` : ''}. ` +
              'Bot akan mencoba versi WA Web lain pada reconnect berikutnya.'
          );
          log.error(
            '[WA] Jika 405 terus muncul: isi WA_WEB_VERSION manual dengan versi yang sedang diterima ' +
              '(contoh WA_WEB_VERSION=2.3000.1033893291), atau daftar cadangan lewat ' +
              'WA_WEB_VERSION_FALLBACKS. Pastikan juga PAIRING_NUMBER memakai kode negara tanpa +.'
          );
        } else if (statusCode) {
          code405Streak = 0;
        }

        if (statusCode === DisconnectReason.loggedOut) {
          // 401 saat kode belum dikonfirmasi (atau baru saja dikonfirmasi)
          // bukan logout sungguhan. Baileys memakai creds.me sementara untuk
          // login. Cukup reconnect dengan sesi bersih, jangan pindahkan folder
          // karena itu yang menyebabkan loop permintaan kode terus.
          if (pairingPending || justPaired) {
            log.warn(
              '[WA] 401 saat pairing belum selesai/baru selesai. Sesi tidak direset; minta kode/QR baru.'
            );
            restartPairing();
            return;
          }
          log.error('[WA] Sesi logout: perangkat tidak lagi tertaut.');
          if (!SESSION_RESET_ON_LOGOUT) {
            log.error(
              '[WA] SESSION_RESET_ON_LOGOUT=off. Hapus folder sesi lalu restart untuk pairing ulang.'
            );
            process.exit(1);
          }
          const reset = resetLoggedOutSession(cfg.sessionDir);
          if (!reset.ok) {
            log.error(
              `[WA] Tidak bisa menyiapkan sesi baru (${reset.reason}). Restart manual diperlukan.`
            );
            process.exit(1);
          }
          if (reset.moved) {
            log.warn(
              `[WA] Sesi lama dipindahkan ke ${path.basename(reset.moved)}. Lanjut pairing baru (QR/kode).`
            );
          } else {
            log.warn('[WA] Folder sesi belum ada. Lanjut pairing baru (QR/kode).');
          }
          restartPairing();
          return;
        }

        reconnectAttempts += 1;
        metrics.inc('reconnects');
        // Backoff eksponensial dengan jitter ±10% agar banyak bot tidak
        // reconnect serentak. Batas atas diatur RECONNECT_MAX_DELAY_SEC.
        const maxDelayMs = Math.max(5000, Number(cfg.reconnectMaxDelaySec) || 60) * 1000;
        const expDelay = Math.min(
          maxDelayMs,
          2000 * Math.pow(2, Math.max(0, reconnectAttempts - 1))
        );
        const jitter = Math.floor(expDelay * (Math.random() * 0.2 - 0.1));
        // Saat masih menunggu pairing, jangan pakai backoff panjang: user sedang
        // menunggu kode/QR, jadi sambung kembali cepat dengan sesi yang bersih.
        const delay =
          statusCode === 405
            ? Math.min(30000, 5000 * Math.max(1, code405Streak))
            : pairingPending || justPaired
              ? 1500
              : Math.max(1000, Math.min(maxDelayMs, expDelay + jitter));
        metrics.setGauge('reconnectAttempts', reconnectAttempts);
        metrics.setGauge('reconnectDelayMs', delay);
        if (statusCode === 405) {
          log.info(`[WA] Reconnect untuk mencoba versi WA Web cadangan dalam ${delay}ms...`);
        } else if (pairingPending || justPaired) {
          log.info(`[WA] Terputus saat pairing (code=${statusCode || '?'}). Reconnect dalam ${delay}ms...`);
        } else {
          log.warn(`[WA] Terputus (code=${statusCode || '?'}). Reconnect dalam ${delay}ms...`);
        }
        if (reconnectTimer) return;
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          startSocket(statusCode === 405).catch((err) => {
            log.error('[WA] reconnect gagal:', err.message);
            setTimeout(() => startSocket(statusCode === 405).catch(() => {}), 5000);
          });
        }, delay);
      }
    });

    sock.ev.on('messages.upsert', async (payload) => {
      const { messages, type } = payload || {};
      // Hanya proses pesan baru. Type "append" berasal dari sinkronisasi
      // riwayat/offline dan bisa membuat bot membalas pesan lama.
      if (type && type !== 'notify') return;
      if (!Array.isArray(messages)) return;

      for (const msg of messages) {
        if (!msg || !msg.key || !msg.message) continue;
        metrics.inc('messages');
        metrics.setGauge('lastMessageAt', Date.now());
        // Simpan pasangan LID -> nomor telepon supaya balasan tidak dikirim
        // ke JID @lid (tidak terkirim di Baileys 6.7.x).
        wa.rememberJids(msg.key);
        // Simpan pesan masuk agar bisa dipakai saat ada retry/quote.
        messageCache.put(msg.key, msg.message);
        // AUTO_READ: tandai pesan masuk sudah dibaca (centang biru).
        // Status/story dan channel dilewati; jangan await supaya pemrosesan
        // command tidak tertahan oleh read receipt.
        const readJid = String(msg.key.remoteJid || '');
        if (
          cfg.autoRead &&
          !msg.key.fromMe &&
          readJid &&
          readJid !== 'status@broadcast' &&
          !readJid.endsWith('@newsletter')
        ) {
          wa.markRead([msg.key]).catch(() => {});
        }
        const chatKey = msg.key.remoteJid || msg.key.id || 'unknown';
        messageQueue.push(chatKey, () => router.handleMessage(msg));
      }
    });

    // Pengiriman yang ditolak WhatsApp muncul asinkron di sini, setelah
    // sendMessage() selesai. Catat supaya kegagalan tidak senyap.
    sock.ev.on('messages.update', (updates) => {
      for (const u of updates || []) {
        const info = (u && u.update) || {};
        const stubs = info.messageStubParameters;
        const errorStatus =
          baileys.proto &&
          baileys.proto.WebMessageInfo &&
          baileys.proto.WebMessageInfo.Status &&
          info.status === baileys.proto.WebMessageInfo.Status.ERROR;
        if (!errorStatus && !(Array.isArray(stubs) && stubs.length)) continue;
        const key = (u && u.key) || {};
        log.warn(
          `[WA] Pengiriman gagal id=${key.id || '-'} ke=${key.remoteJid || '-'} ` +
            `status=${info.status} alasan=${JSON.stringify(stubs || [])}`
        );
      }
    });

    sock.ev.on('group-participants.update', async (ev) => {
      try {
        await router.handleGroupParticipantsUpdate(ev);
      } catch (err) {
        log.error('[GROUP] error:', err.message);
      }
    });
  }

  process.on('SIGINT', () => {
    shuttingDown = true;
    log.info('[BOOT] SIGINT | menutup...');
    tunnel.stop();
    backup.stop();
    animeChannel.stop();
    groupTools.stop();
    groupGuard.stop();
    tiktokMonitor.stop();
    updater.stop();
    try {
      wa.getSock()?.end?.(undefined);
    } catch {
      /* ignore */
    }
    if (typeof global.__flushDb === 'function') {
      try {
        global.__flushDb();
      } catch {
        /* best-effort saat shutdown */
      }
    }
    process.exit(0);
  });

  process.on('SIGTERM', () => {
    shuttingDown = true;
    log.info('[BOOT] SIGTERM | menutup...');
    tunnel.stop();
    backup.stop();
    animeChannel.stop();
    groupTools.stop();
    groupGuard.stop();
    tiktokMonitor.stop();
    updater.stop();
    try {
      wa.getSock()?.end?.(undefined);
    } catch {
      /* ignore */
    }
    if (typeof global.__flushDb === 'function') {
      try {
        global.__flushDb();
      } catch {
        /* best-effort saat shutdown */
      }
    }
    process.exit(0);
  });

  await startSocket();
}

process.on('unhandledRejection', (err) => {
  log.error('[UNHANDLED]', err || 'promise ditolak tanpa alasan');
});

process.on('uncaughtException', (err) => {
  log.error('[UNCAUGHT]', err);
});

main().catch((err) => {
  log.error('[FATAL]', err);
  process.exit(1);
});
