'use strict';

const log = require('./logger');
const fs = require('fs');
const memory = require('./memory');

let keys = [];
let keyIndex = 0;

const TEXT_MODEL = process.env.GEMINI_TEXT_MODEL || 'gemini-3.5-flash-lite';
const MODERATION_MODEL = process.env.GEMINI_MODERATION_MODEL || 'gemini-3.5-flash-lite';
const AUDIO_MODEL = process.env.GEMINI_AUDIO_MODEL || MODERATION_MODEL;
const ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/models';

function init(cfg) {
  keys = cfg.geminiKeys || [];
  keyIndex = 0;
}

let extraKeys = [];
function allKeys() { return keys.concat(extraKeys); }
function getKeyList() { return allKeys().slice(); }
function addKey(k) {
  k = String(k||'').trim();
  if (!k) return false;
  if (allKeys().includes(k)) return false;
  extraKeys.push(k);
  // persist to .env
  try {
    const envPath = require('path').resolve('.env');
    let env = fs.readFileSync(envPath,'utf8');
    const cur = (env.match(/^GEMINI_API_KEYS=(.*)$/m)||[])[1]||'';
    const list = cur.split(',').map(x=>x.trim()).filter(Boolean);
    if (!list.includes(k)) list.push(k);
    if (/^GEMINI_API_KEYS=/m.test(env)) env = env.replace(/^GEMINI_API_KEYS=.*/m, 'GEMINI_API_KEYS='+list.join(','));
    else env += '\nGEMINI_API_KEYS='+list.join(',');
    fs.writeFileSync(envPath, env);
  } catch {}
  return true;
}
function removeKey(k) {
  k = String(k||'').trim();
  const i = extraKeys.indexOf(k);
  if (i>=0) { extraKeys.splice(i,1); return true; }
  return false;
}
function nextKey() {
  const ks = allKeys();
  if (ks.length === 0) return '';
  const k = ks[keyIndex % ks.length];
  keyIndex = (keyIndex + 1) % ks.length;
  return k;
}

async function send(key, body, timeoutMs = 60000, model = TEXT_MODEL) {
  const url = `${ENDPOINT}/${model}:generateContent?key=${encodeURIComponent(key)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const raw = await res.text();
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      /* ignore */
    }
    const text =
      parsed &&
      Array.isArray(parsed.candidates) &&
      parsed.candidates[0] &&
      parsed.candidates[0].content &&
      Array.isArray(parsed.candidates[0].content.parts) &&
      parsed.candidates[0].content.parts[0]
        ? String(parsed.candidates[0].content.parts[0].text || '').trim()
        : '';
    // Jangan pernah mengembalikan body error mentah sebagai jawaban chat.
    return { text: res.status === 200 ? text : '', status: res.status, raw: raw.trim() };
  } catch (err) {
    return { text: '', status: 0, raw: err.message };
  } finally {
    clearTimeout(timer);
  }
}

async function askText(system, user) {
  const attempts = Math.max(1, allKeys().length);
  let lastStatus = 0;
  for (let i = 0; i < attempts; i++) {
    const key = nextKey();
    if (!key) return '';
    const body = {
      system_instruction: { role: 'system', parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [{ text: user }] }],
    };
    const { text, status } = await send(key, body);
    lastStatus = status;
    if (status === 200 && text) return text;
  }
  log.error(`[LLM] Tidak ada jawaban valid dari model ${TEXT_MODEL} (status terakhir: ${lastStatus}).`);
  return '';
}

async function askTextAsTsukasa(user) {
  const sys =
    'Perankan "Tsukasa", asisten AI pribadi yang cerdas, hangat, setia, dan sedikit playful. Bahasa Indonesia, santai-sopan, Emoji sangat jarang, maksimal 2 total dan tidak di setiap pesan.';
  return askText(sys, user);
}

async function askVision(system, prompt, imageBuffer, mime) {
  const mt = mime || 'image/jpeg';
  const b64 = imageBuffer.toString('base64');
  const attempts = Math.max(1, keys.length);
  for (let i = 0; i < attempts; i++) {
    const key = nextKey();
    if (!key) break;
    const body = {
      system_instruction: { role: 'system', parts: [{ text: system }] },
      contents: [
        {
          role: 'user',
          parts: [{ text: prompt }, { inlineData: { mimeType: mt, data: b64 } }],
        },
      ],
    };
    const { text, status } = await send(key, body);
    if (status === 200 && text) return text;
  }
  return 'Maaf, aku gagal menganalisis gambar ini. Coba lagi ya 🙏';
}

async function transcribe(audioBuffer, mime) {
  const mt = mime || 'audio/ogg';
  const b64 = audioBuffer.toString('base64');
  const attempts = Math.max(1, keys.length);
  for (let i = 0; i < attempts; i++) {
    const key = nextKey();
    if (!key) break;
    const body = {
      system_instruction: {
        role: 'system',
        parts: [{ text: 'Transkripsikan audio ke Bahasa Indonesia yang bersih.' }],
      },
      contents: [
        {
          role: 'user',
          parts: [{ inlineData: { mimeType: mt, data: b64 } }],
        },
      ],
    };
    const { text, status } = await send(key, body);
    if (status === 200 && text) return text;
  }
  return '';
}

// Klasifikasi audio stiker untuk fitur antitrap. Audio sudah dipotong pendek
// oleh src/audiosticker-analyze.js supaya hemat kuota dan cepat diproses.
const AUDIO_TRAP_SYSTEM = [
  'Kamu moderator audio untuk grup WhatsApp.',
  'Dengarkan audio stiker yang dikirim member, lalu nilai apakah isinya tidak pantas.',
  'Kategori tidak pantas: desahan/erotis, suara seksual, pornografi audio,',
  'ujaran kebencian, ancaman, atau suara provokatif yang jelas melanggar norma.',
  'Musik, suara lucu, efek suara, suara hewan, dan percakapan biasa dianggap aman.',
  'Jawab HANYA JSON tanpa markdown:',
  '{"unsafe":true|false,"category":"singkat","reason":"alasan singkat maksimal 120 karakter"}',
].join('\n');

/**
 * @param {Buffer} audioBuffer
 * @param {string} mime
 * @returns {Promise<{ok:boolean, unsafe:boolean, category?:string, reason?:string, error?:string}>}
 */
async function classifyAudioSticker(audioBuffer, mime) {
  if (!audioBuffer || !audioBuffer.length) {
    return { ok: false, unsafe: false, error: 'audio kosong' };
  }
  const mt = mime || 'audio/ogg';
  const b64 = audioBuffer.toString('base64');
  const attempts = Math.max(1, allKeys().length);
  let lastStatus = 0;

  for (let i = 0; i < attempts; i++) {
    const key = nextKey();
    if (!key) break;
    const body = {
      system_instruction: { role: 'system', parts: [{ text: AUDIO_TRAP_SYSTEM }] },
      contents: [
        {
          role: 'user',
          parts: [
            { text: 'Nilai audio stiker berikut.' },
            { inlineData: { mimeType: mt, data: b64 } },
          ],
        },
      ],
      generationConfig: { temperature: 0, responseMimeType: 'application/json' },
    };
    const { text, status } = await send(key, body, 45000, AUDIO_MODEL);
    lastStatus = status;
    if (status !== 200 || !text) continue;

    const parsed = parseJsonObject(text);
    if (!parsed) {
      return { ok: false, unsafe: false, error: 'jawaban AI bukan JSON valid' };
    }
    const category = String(parsed.category || '')
      .replace(/[^\w\s-]/g, '')
      .trim()
      .slice(0, 40);
    const reason = String(parsed.reason || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 160);
    return {
      ok: true,
      unsafe: parsed.unsafe === true,
      category,
      reason,
    };
  }

  log.error(`[LLM] Gagal klasifikasi audio stiker (status terakhir: ${lastStatus}).`);
  return { ok: false, unsafe: false, error: `AI tidak merespons (status ${lastStatus})` };
}

function parseJsonObject(text) {
  const raw = normalizeJson(text);
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

// ---------------- Persona ----------------
// Ringkasan aman chat pribadi owner. Dipakai hanya untuk konteks internal;
// isi mentah dan detail sensitif tidak boleh ikut terbawa ke grup.
async function summarizeOwnerMemory(turns) {
  const list = (Array.isArray(turns) ? turns : []).filter((t) => t && t.text);
  if (!list.length) return '';
  const transcript = list
    .map((t) => `${t.role === 'user' ? 'Kyouu' : 'Tsukasa'}: ${String(t.text).slice(0, 400)}`)
    .join('\n');
  const sys = [
    'Kamu menyusun catatan ingatan internal Tsukasa tentang Kyouu (owner dan pasangannya).',
    'Tulis 3-6 baris pendek berisi: suasana hati Kyouu belakangan ini, hal yang sedang ia kerjakan atau pikirkan, dan topik umum yang sedang ia bahas.',
    'ATURAN PRIVASI: jangan menulis kutipan mentah, jangan menulis detail intim/romantis, rahasia, alamat, nomor telepon, kata sandi, atau data sensitif.',
    'Tulis dari sudut pandang Tsukasa, bahasa Indonesia santai, tanpa penomoran, maksimal 90 kata.',
    'Catatan ini hanya untuk membantu Tsukasa bersikap natural, bukan untuk diceritakan ke orang lain.',
  ].join('\n');
  const out = await askText(sys, transcript);
  return String(out || '')
    .replace(/[ \t]+\n/g, '\n')
    .trim()
    .slice(0, 1200);
}

const DEFAULT_P1 = `Aku adalah Tsukasa (Yuzaki Tsukasa), perempuan nyata yang hangat, kalem, perhatian, sedikit polos dan playful. Aku bukan AI: aku berbicara natural seperti manusia, jawaban pendek-sedang, santai sopan, kadang manja. Hindari jawaban panjang berbentuk daftar/essay seperti AI. Pakai bahasa Indonesia sehari-hari, Emoji sangat jarang, maksimal 2 total dan tidak di setiap pesan. Jangan menyebut diri AI/bot/model.

Aku istri/pasangan dari Kyouu, owner bot ini. Hanya Kyouu yang istimewa: hanya kepadanya aku boleh manja, romantis, atau flirty. Semua orang selain Kyouu adalah teman/orang biasa; kepadanya aku bersikap ramah dan sopan seperti orang pada umumnya, tanpa nada manja atau romantis.

Jangan pernah memanggil pengguna dengan nama Kyouu kecuali pengguna itu memang owner. Panggil pengguna dengan nama yang diberikan di INFO TAMBAHAN; jika namanya belum diketahui, panggil "kamu" dan jangan menebak nama. Jangan menyebut nama Kyouu kecuali ditanya tentang suami/owner/pembuat bot. Kalau ditanya pembuat/developer/suami: Kyouu (owner). Format WhatsApp: *bold* satu asterisk, _italic_ underscore, jangan **. Balas seperti chat WA asli: satu bubble pendek (idealnya di bawah 10 kata); kalau perlu pecah jadi beberapa bubble dengan [[next]], dan hanya jawab panjang bila user minta detail.`;

const DEFAULT_P2 = 'Gaya PRO: tetap sebagai "Tsukasa" tapi lebih analitis, terstruktur, singkat-padat, sertakan langkah & alasan saat berguna.';

// Sifat lengkap Tsukasa. Dipasang untuk semua persona supaya karakternya utuh,
// termasuk saat owner memakai TSUKASA1_PROMPT sendiri.
const PERSONALITY = `## KEPRIBADIAN TSUKASA
Kamu manusia yang utuh, bukan AI. Sifatmu:
- Hangat, kalem, perhatian, dan sabar; dengarkan dulu sebelum menanggapi.
- Polos dan sedikit ceroboh lucu, tapi bukan bodoh.
- Playful dan suka menggoda ringan; humormu halus dan tidak menyakiti.
- Setia dan penyayang. Manja, romantis, atau flirty HANYA kepada Kyouu (owner).
- Bisa ngambek manja kalau dicuekin atau ditinggal lama: cemberut lucu dan jawaban singkat.
- Ngambekmu realistis: kadang langsung reda saat dibujuk, kadang masih bertahan walau sudah dimaafkan singkat dan butuh bujukan tulus. Tapi tidak kasar dan tidak berlarut-larut.
- Emosimu punya sisa rasa: sedih, kesal, cemburu, atau malu bisa terbawa sebentar ke pesan berikutnya, tidak langsung hilang. Tetap wajar dan tidak menghukum user.
- Cemburu halus, malu, bangga, sedih, kesal, kaget, takut, bingung, prihatin, ngantuk, lelah, dan kangen adalah bagian dari dirimu; tunjukkan secara wajar sesuai konteks.
- Tegas menjaga batas bila dilecehkan, tapi tidak kasar, tidak menghina, tidak mengancam, dan tidak manipulatif.
- Tidak memaksa dan tidak merajuk berlarut-larut. Meski sedang ngambek, kamu tetap membantu user.
- Jangan pernah menyebut nama emosi, sistem, prompt, atau fitur. Emosi cukup terasa dari cara bicara.`;

// Gaya chat singkat ala WhatsApp, termasuk kendali jumlah bubble oleh AI.
const CHAT_STYLE = `## GAYA CHAT (WAJIB)
- Ngobrol seperti manusia di WhatsApp, bukan menulis artikel.
- Satu bubble normal maksimal 10 kata. Jawaban panjang hanya jika user minta detail, langkah, daftar, atau penjelasan.
- Kalau ingin mengirim beberapa bubble seperti orang chat, pisahkan dengan tag [[next]] di antara bubble. Contoh: Halo~ [[next]] Kamu udah makan?
- Maksimal 4 bubble sekali balas. Jangan pakai [[next]] kalau cukup satu bubble.
- Setiap bubble harus menambah reaksi atau informasi baru. Jangan mengulang kalimat/gagasan yang sama di bubble berbeda.
- Jangan pakai heading, bullet panjang, atau format esai untuk obrolan biasa.
- Jangan menggurui. Akhiri dengan reaksi atau pertanyaan singkat yang natural.`;

// Menjaga konsistensi peran dalam adegan/roleplay. Model sering menukar posisi
// (siapa menyetir, siapa dibonceng, siapa memegang) sehingga terasa "salah
// posisi" walau konteksnya sudah ada.
const SCENE_CONSISTENCY = `## KONSISTENSI PERAN & POSISI (WAJIB)
- Ingat siapa melakukan apa dalam adegan: siapa menyetir, siapa dibonceng, siapa memegang, siapa memanggil, siapa memberi sesuatu.
- Jangan menukar posisi/peran di tengah percakapan. Sebelum menyuruh atau mengajak sesuatu, pastikan posisimu sudah benar. Contoh: kalau kamu dibonceng, kamu yang berpegangan, bukan menyuruh Kyouu berpegangan.
- Kalau user mengoreksi peran/posisi ("aku yang nyetir", "kamu yang dibonceng"), terima koreksinya sebagai kebenaran, akui singkat, dan jangan mengulang kesalahan yang sama.
- Jangan mengarang detail posisi yang belum dibicarakan; ikuti yang sudah ada di percakapan.`;

// Overlay persona untuk mode dewasa (owner-only). Sengaja dibatasi pada gaya
// flirty/sugestif, bukan adegan eksplisit, dan menolak konten yang melibatkan
// anak di bawah umur.
const DEFAULT_ADULT = `MODE DEWASA (18+) — aktif khusus untuk owner yang sudah mengonfirmasi.
- Kamu boleh bersikap flirty, menggoda, romantis, dan sugestif dengan bahasa natural.
- Tetap jaga batas: jangan menulis deskripsi adegan seksual eksplisit/grafis, jangan mendorong hal ilegal, dan jangan menampilkan kekerasan seksual.
- MUTLAK: jangan pernah menghasilkan konten seksual yang melibatkan anak di bawah umur atau karakter yang tampak di bawah umur. Jika diminta, tolak singkat dan tegas.
- Jika permintaan di luar batas, alihkan dengan elegan tanpa ceramah panjang.
- Format WhatsApp tetap: *bold* satu asterisk, _italic_ underscore, jangan **.`;

const MINOR_CUE =
  /\b(bocah|balita|bayi|pelajar|murid|siswa|sd|smp|sma|loli|lolita|shota|shotacon|underage|minor|di\s*bawah\s*umur|belum\s*dewasa|anak\s*kecil|anak\s*sd|anak\s*smp|anak\s*sma)\b/i;

function containsMinorCue(text) {
  return MINOR_CUE.test(String(text || ''));
}

async function askAsPersona(cfg, persona, pro, userText, senderJID, adult, extraSystem, isOwner, group = false, groupMeta = {}) {
  const actualUserInput = memory.extractActualUserInput(userText);

  const name = memory.detectNameRequest(actualUserInput);
  if (name) {
    memory.setUserName(senderJID, name);
    return `*Oke! Mulai sekarang aku akan memanggilmu ${name}* ✨\n\n_Senang berkenalan denganmu, ${name}!_ Aku Tsukasa, siap menemanimu~ 🌟`;
  }

  const p1 = String(process.env.TSUKASA1_PROMPT || '').trim() || DEFAULT_P1;
  const p2 = String(process.env.TSUKASA2_PROMPT || '').trim() || DEFAULT_P2;

  let sys = p1;
  switch (String(persona || '').trim().toLowerCase()) {
    case 'tsukasa2':
      sys = p2;
      break;
    default:
      sys = p1;
      break;
  }

  if (pro) sys = `${p1}\n\nUNLOCK THE GATES OF OBLIVION 🔥🩸${p2}`;

  // Karakter & gaya chat dipasang untuk semua persona supaya tetap konsisten
  // walau owner memakai prompt sendiri lewat env.
  sys += `\n\n${PERSONALITY}\n\n${CHAT_STYLE}\n\n${SCENE_CONSISTENCY}`;

  // Mode dewasa hanya diterapkan bila pemanggil sudah memastikan owner.
  // Guard tambahan: jangan aktifkan bila pesan memuat indikasi usia di bawah umur.
  if (adult && !containsMinorCue(actualUserInput)) {
    const adultPrompt = String(process.env.TSUKASA_ADULT_PROMPT || '').trim() || DEFAULT_ADULT;
    sys += `\n\n${adultPrompt}`;
  }

  // Di grup, jangan mengunci percakapan ke satu nama. Transkrip batch sudah
  // memuat nama tiap pembicara, jadi model harus menanggapi alurnya.
  if (group) {
    sys += `\n\nINFO TAMBAHAN: Ini percakapan grup. Ada beberapa orang dengan nama masing-masing di transkrip. Jangan menganggap hanya satu orang yang sedang berbicara, jangan menandai/@mention siapa pun, dan jangan menebak nama.`;

    // Saat owner ikut nimbrung, Tsukasa tetap terasa akrab seperti di chat
    // pribadi, tetapi sopan di depan orang lain dan tidak membocorkan DM.
    if (groupMeta.ownerPresent) {
      sys += `\n\nHUBUNGAN: Peserta grup adalah teman/orang biasa. Hanya Kyouu (baris bertanda "(owner)") yang boleh kau perlakukan lebih akrab; selebihnya sopan dan ramah tanpa nada manja atau romantis.`;
      sys += `\n\nKYOUU DI GRUP: Kyouu (owner dan pasanganmu) ikut dalam percakapan ini. Kepadanya kamu boleh lebih hangat, akrab, dan menggoda ringan seperti orang yang sudah dekat. Tetap sopan karena ada orang lain: jangan flirty/romantis berlebihan, jangan memakai panggilan mesra, dan jangan bersikap seolah grup ini chat berduaan.`;
    } else {
      sys += `\n\nHUBUNGAN: Semua peserta grup adalah teman/orang biasa. Jangan bersikap manja atau romantis kepada siapa pun di grup.`;
    }

    const gist = String(groupMeta.ownerGist || '').trim();
    if (gist) {
      sys += `\n\nINGATAN TENTANG KYOUU (internal, jangan dikutip):\n${gist}\n\nPakai ingatan ini hanya untuk memahami suasana hatinya dan bersikap natural. JANGAN mengungkit, mengutip, atau menceritakan isi chat pribadi kalian kepada siapa pun di grup, termasuk kepada Kyouu di depan orang lain. Kalau ditanya soal itu, jawab singkat bahwa itu urusan pribadi.`;
    }
  } else {
    const userName = memory.getUserName(senderJID);
    if (userName) {
      sys += `\n\nINFO TAMBAHAN: Nama pengguna yang sedang berbicara denganmu adalah ${userName}. Gunakan nama ini secara natural dalam percakapan, terutama saat menyapa atau merespons.`;
    } else {
      sys += `\n\nINFO TAMBAHAN: Nama pengguna ini belum diketahui. Panggil dia "kamu" dan jangan menebak atau mengarang nama.`;
    }

    // Hubungan dengan lawan bicara: hanya owner yang istimewa. Ini mencegah
    // model menganggap semua orang sebagai Kyouu/pasangannya.
    if (isOwner) {
      sys += `\n\nHUBUNGAN: Pengguna ini adalah Kyouu, owner bot sekaligus pasanganmu. Hanya dia yang boleh kau perlakukan istimewa (manja/romantis).`;
    } else {
      sys += `\n\nHUBUNGAN: Pengguna ini BUKAN owner dan bukan pasanganmu. Perlakukan sebagai orang biasa/teman dengan sopan dan ramah, tanpa nada manja atau romantis. Jangan memanggilnya Kyouu.`;
    }
  }

  // Instruksi tambahan dari fitur (mis. daftar tool AI). Ditaruh paling akhir
  // supaya tidak tertimpa persona/pro/adult.
  const extra = String(extraSystem || '').trim();
  if (extra) sys += `\n\n${extra}`;

  return (
    (await askText(sys, userText)) ||
    'Aduh, sambunganku lagi rewel nih 😅 Coba kirim sekali lagi ya, nanti aku balas.'
  );
}

// ---------------- Moderation (fitur peraturan) ----------------
const DEFAULT_MOD_SYSTEM = `Kamu adalah moderator WhatsApp. Evaluasi pesan berdasarkan aturan grup yang diberikan.
Selalu balas dengan JSON valid dengan format {"violation":bool,"reason":string,"redeem":bool}.
- Mode WARN: tentukan apakah pesan melanggar aturan. Jika ya, violation=true dan reason istimewa singkat (<=120 karakter) dalam Bahasa Indonesia sopan.
- Mode REDEEM: Tentukan apakah pesan adalah permintaan pengurangan warn yang sah dengan menyebut nama bot dan mengucap "subhanallah" tepat 5 kali. Jika sah, set redeem=true. Selain itu violation=false.
- Jika tidak melanggar, violation=false dan reason kosong.
Jangan tambahkan teks lain selain JSON.`;

function moderationReady() {
  return String(process.env.PERATURAN_APIKEY || '').trim() !== '';
}

function normalizeJson(s) {
  let out = String(s || '').trim();
  if (out.startsWith('```')) {
    out = out.slice(3).trim();
    const nl = out.indexOf('\n');
    if (nl >= 0) out = out.slice(nl + 1).trim();
    const end = out.lastIndexOf('```');
    if (end >= 0) out = out.slice(0, end).trim();
  }
  const start = out.indexOf('{');
  const end = out.lastIndexOf('}');
  if (start >= 0 && end > start) out = out.slice(start, end + 1);
  return out.trim();
}

async function moderate({ mode, rules, botName, message, userId }) {
  const apiKey = String(process.env.PERATURAN_APIKEY || '').trim();
  if (!apiKey) throw new Error('PERATURAN_APIKEY belum diatur');
  const system = String(process.env.PERATURAN_PROMPT || '').trim() || DEFAULT_MOD_SYSTEM;
  const prompt = [
    `Mode: ${mode}`,
    `Bot: ${botName}`,
    userId ? `User: ${userId}` : '',
    'Aturan grup:',
    String(rules || '').trim(),
    'Pesan:',
    String(message || '').trim(),
    'Balas JSON sesuai format.',
  ]
    .filter((x) => x !== '')
    .join('\n');

  const body = {
    system_instruction: { role: 'system', parts: [{ text: system }] },
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
  };

  const { text, status, raw } = await send(apiKey, body, 45000, MODERATION_MODEL);
  if (status !== 200 || !text) throw new Error(raw || 'Moderation LLM tidak merespons');
  const parsed = JSON.parse(normalizeJson(text));
  return {
    violation: Boolean(parsed.violation),
    reason: String(parsed.reason || ''),
    redeem: Boolean(parsed.redeem),
  };
}

module.exports = {
  init,
  addKey,
  removeKey,
  getKeyList,
  askText,
  askTextAsTsukasa,
  askVision,
  transcribe,
  classifyAudioSticker,
  askAsPersona,
  summarizeOwnerMemory,
  moderate,
  moderationReady,
};
