// Ziddi-MD — .video command fix ("All APIs failed" wala error)
//
// Purana masla: .video ek hi band API par ruk jata tha aur
// "All APIs failed" bhej deta tha. Ye module us ki jagah hai:
//
//   .video sad                  -> search karke pehli video bhejta hai
//   .video <youtube link>       -> wohi video bhejta hai
//
// Fallback chain (ek band ho to agla khud try hota hai):
//   1. Piped API instances   (search + streams, koi key nahi)
//   2. Invidious API         (instances list khud taza leta hai)
//   3. yt-dlp                (agar host par install ho: pip install yt-dlp)
//   4. Sab band hon to bhi error nahi — YouTube link bhej deta hai,
//      taake user ko kuch na kuch zaroor mile.
//
// Khaas baat: stream URL milna kaafi nahi samjhta. Video asal mein
// download karke check karta hai (size limit ke andar), tab bhejta hai.
// Isi liye IP-bound / band link par phans kar error nahi deta,
// agle provider par chala jata hai.
//
// Env (sab optional):
//   PIPED_API_URLS=https://pipedapi.kavin.rocks,https://...
//   INVIDIOUS_API_URLS=https://yt.chocolatemoo53.com,https://...
//   VIDEO_MAX_MB=45            (WhatsApp limit ki wajah se)
//   VIDEO_TIMEOUT_MS=20000     (har API ke liye)
//
// Lagana (message handler mein, purane .video handler se PEHLE):
//   const { handleVideoCommand } = require("./video-command");
//   if (await handleVideoCommand(sock, msg)) return;
// Purana .video wala code hata do ya us se pehle ye lagao,
// warna purana handler pehle chal kar wahi error dega.
//
// Note: sirf apni ya ijazat wali videos ke liye use karo.

const { execFile } = require("child_process");

const DEFAULT_PIPED = [
  "https://pipedapi.kavin.rocks",
  "https://pipedapi.adminforge.de",
  "https://api.piped.yt",
  "https://pipedapi-libre.kavin.rocks",
];
const DEFAULT_INVIDIOUS = ["https://yt.chocolatemoo53.com"];
const INVIDIOUS_LIST_URL = "https://api.invidious.io/instances.json?sort_by=health";

function envList(name, fallback) {
  const raw = (process.env[name] || "").trim();
  if (!raw) return fallback.slice();
  return raw.split(",").map((s) => s.trim().replace(/\/$/, "")).filter(Boolean);
}

function maxBytes() {
  const mb = parseFloat(process.env.VIDEO_MAX_MB || "45");
  return Math.max(5, isFinite(mb) ? mb : 45) * 1024 * 1024;
}

function timeoutMs() {
  const ms = parseInt(process.env.VIDEO_TIMEOUT_MS || "20000", 10);
  return isFinite(ms) && ms > 1000 ? ms : 20000;
}

function messageText(msg) {
  const m = (msg && msg.message) || {};
  return (
    m.conversation ||
    (m.extendedTextMessage && m.extendedTextMessage.text) ||
    (m.imageMessage && m.imageMessage.caption) ||
    (m.videoMessage && m.videoMessage.caption) ||
    ""
  ).trim();
}

function parseVideoCommand(text) {
  const match = String(text || "").trim().match(/^\.video(?:\s+([\s\S]+))?$/i);
  if (!match) return null;
  return (match[1] || "").trim();
}

function extractYouTubeId(text) {
  const s = String(text || "");
  const patterns = [
    /(?:youtube\.com\/(?:watch\?[^#\s]*v=|shorts\/|live\/|embed\/)|youtu\.be\/|\/watch\?[^#\s]*v=)([A-Za-z0-9_-]{11})/,
    /^([A-Za-z0-9_-]{11})$/,
  ];
  for (const p of patterns) {
    const m = s.match(p);
    if (m) return m[1];
  }
  return null;
}

function watchUrl(id) {
  return "https://www.youtube.com/watch?v=" + id;
}

function getFetch(deps) {
  if (deps && deps.fetchImpl) return deps.fetchImpl;
  if (typeof fetch === "function") return fetch;
  try {
    return require("node-fetch");
  } catch (e) {
    throw new Error("fetch nahi mila — Node 18+ chahiye ya node-fetch install karo");
  }
}

async function fetchWithTimeout(fetchImpl, url, options) {
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs()) : null;
  try {
    return await fetchImpl(url, Object.assign({}, options || {}, controller ? { signal: controller.signal } : {}));
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function fetchJson(fetchImpl, url) {
  const res = await fetchWithTimeout(fetchImpl, url, {
    headers: { "User-Agent": "Mozilla/5.0 (Ziddi-MD bot)", Accept: "application/json" },
  });
  if (!res || !res.ok) throw new Error("HTTP " + (res && res.status) + " " + url);
  return res.json();
}

// Stream asal mein download karke check karo. Band/IP-bound link
// yahin pakra jata hai aur caller agle provider par chala jata hai.
async function downloadBuffer(fetchImpl, url, limit) {
  const res = await fetchWithTimeout(fetchImpl, url, {
    headers: { "User-Agent": "Mozilla/5.0 (Ziddi-MD bot)" },
  });
  if (!res || !res.ok) throw new Error("stream HTTP " + (res && res.status));
  const declared = parseInt(res.headers && res.headers.get && res.headers.get("content-length"), 10);
  if (isFinite(declared) && declared > limit) {
    throw new Error("video bohat bari hai (" + Math.round(declared / 1048576) + " MB)");
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 10240) throw new Error("stream khaali hai");
  if (buf.length > limit) throw new Error("video bohat bari hai (" + Math.round(buf.length / 1048576) + " MB)");
  return buf;
}

function qualityNumber(q) {
  const m = String(q || "").match(/(\d{3,4})p/);
  return m ? parseInt(m[1], 10) : 0;
}

// 480p ya us se neeche sab se achi, warna sab se chhoti quality.
function pickStream(streams) {
  const usable = (streams || []).filter((s) => s && s.url);
  if (!usable.length) return null;
  const sorted = usable.slice().sort((a, b) => qualityNumber(a.quality) - qualityNumber(b.quality));
  const under = sorted.filter((s) => qualityNumber(s.quality) <= 480);
  return under.length ? under[under.length - 1] : sorted[0];
}

function pickPipedStream(data) {
  const streams = ((data && data.videoStreams) || [])
    .filter((s) => s && s.url && !s.videoOnly)
    .map((s) => ({ url: s.url, quality: s.quality || "" }));
  return pickStream(streams);
}

function pickInvidiousStream(data) {
  const streams = ((data && data.formatStreams) || [])
    .filter((s) => s && s.url)
    .map((s) => ({ url: s.url, quality: s.qualityLabel || s.quality || "" }));
  return pickStream(streams);
}

async function viaPiped(fetchImpl, bases, query, videoId) {
  let lastError = null;
  for (const base of bases) {
    try {
      let id = videoId;
      let title = "";
      if (!id) {
        const search = await fetchJson(
          fetchImpl,
          base + "/search?q=" + encodeURIComponent(query) + "&filter=videos"
        );
        const items = (search && search.items) || [];
        const first = items.find((i) => i && i.url && extractYouTubeId(i.url));
        if (!first) throw new Error("search mein video nahi mili");
        id = extractYouTubeId(first.url);
        title = first.title || "";
      }
      const data = await fetchJson(fetchImpl, base + "/streams/" + id);
      const stream = pickPipedStream(data);
      if (!stream) throw new Error("stream nahi mila");
      return {
        id,
        title: (data && data.title) || title || query,
        streamUrl: stream.url,
        source: "Piped",
      };
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError || new Error("Piped band hai");
}

async function invidiousBases(fetchImpl, configured) {
  const bases = configured.slice();
  try {
    const list = await fetchJson(fetchImpl, INVIDIOUS_LIST_URL);
    for (const entry of list || []) {
      const info = Array.isArray(entry) ? entry[1] : null;
      if (info && info.type === "https" && info.api && info.uri) {
        const uri = String(info.uri).replace(/\/$/, "");
        if (!bases.includes(uri)) bases.push(uri);
      }
    }
  } catch (e) {
    // List na mile to configured instance hi try hoga.
  }
  return bases.slice(0, 6);
}

async function viaInvidious(fetchImpl, configured, query, videoId) {
  const bases = await invidiousBases(fetchImpl, configured);
  let lastError = null;
  for (const base of bases) {
    try {
      let id = videoId;
      let title = "";
      if (!id) {
        const search = await fetchJson(
          fetchImpl,
          base + "/api/v1/search?q=" + encodeURIComponent(query) + "&type=video"
        );
        const first = (search || []).find((i) => i && i.videoId);
        if (!first) throw new Error("search mein video nahi mili");
        id = first.videoId;
        title = first.title || "";
      }
      // local=true: stream instance ke proxy se aata hai,
      // warna googlevideo link IP-bound ho kar band ho jata hai.
      const data = await fetchJson(fetchImpl, base + "/api/v1/videos/" + id + "?local=true");
      const stream = pickInvidiousStream(data);
      if (!stream) throw new Error("stream nahi mila");
      return {
        id,
        title: (data && data.title) || title || query,
        streamUrl: stream.url,
        source: "Invidious",
      };
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError || new Error("Invidious band hai");
}

function viaYtDlp(query, videoId) {
  return new Promise((resolve, reject) => {
    const target = videoId ? watchUrl(videoId) : "ytsearch1:" + query;
    const args = [
      "--no-playlist",
      "--no-warnings",
      "-f",
      "best[ext=mp4][height<=480]/best[height<=480]/best[ext=mp4]/best",
      "--print",
      "%(title)s",
      "--print",
      "%(id)s",
      "--print",
      "%(url)s",
      target,
    ];
    execFile("yt-dlp", args, { timeout: 60000, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      if (err) return reject(err);
      const lines = String(stdout || "").trim().split("\n").map((s) => s.trim()).filter(Boolean);
      if (lines.length < 3) return reject(new Error("yt-dlp se link nahi mila"));
      resolve({ title: lines[0], id: lines[1], streamUrl: lines[2], source: "yt-dlp" });
    });
  });
}

// Query se video buffer tak. Har provider ka stream download karke
// verify hota hai; jo chal jaye wahi jawab hai.
async function resolveVideo(query, deps) {
  deps = deps || {};
  const fetchImpl = getFetch(deps);
  const videoId = extractYouTubeId(query);
  const limit = deps.maxBytes || maxBytes();
  const errors = [];

  const providers = [
    () => viaPiped(fetchImpl, deps.pipedBases || envList("PIPED_API_URLS", DEFAULT_PIPED), query, videoId),
    () => viaInvidious(fetchImpl, deps.invidiousBases || envList("INVIDIOUS_API_URLS", DEFAULT_INVIDIOUS), query, videoId),
  ];
  if (deps.useYtDlp !== false) providers.push(() => viaYtDlp(query, videoId));

  for (const provider of providers) {
    try {
      const found = await provider();
      const buffer = await downloadBuffer(fetchImpl, found.streamUrl, limit);
      return {
        ok: true,
        buffer,
        title: found.title,
        id: found.id,
        source: found.source,
        watchUrl: found.id ? watchUrl(found.id) : "",
      };
    } catch (e) {
      errors.push(String((e && e.message) || e));
    }
  }

  // Sab band: error ki jagah link do, user khaali haath na jaye.
  return {
    ok: false,
    errors,
    watchUrl: videoId
      ? watchUrl(videoId)
      : "https://www.youtube.com/results?search_query=" + encodeURIComponent(query),
  };
}

const busyChats = new Set();
const lastRun = new Map();

async function handleVideoCommand(sock, msg, deps) {
  const jid = msg && msg.key && msg.key.remoteJid;
  if (!jid || jid === "status@broadcast") return false;

  const query = parseVideoCommand(messageText(msg));
  if (query === null) return false;

  if (!query) {
    await sock.sendMessage(
      jid,
      { text: "🎬 Video ke liye likho:\n*.video sad*\nya\n*.video <youtube link>*" },
      { quoted: msg }
    );
    return true;
  }

  const now = Date.now();
  if (busyChats.has(jid) || now - (lastRun.get(jid) || 0) < 10000) {
    await sock.sendMessage(jid, { text: "⏳ Ek video chal rahi hai, thora ruk kar dobara likho." }, { quoted: msg });
    return true;
  }
  busyChats.add(jid);
  lastRun.set(jid, now);

  try {
    await sock.sendMessage(jid, { text: "🎬 Video dhoond raha hun: *" + query + "* ..." }, { quoted: msg });
    const result = await resolveVideo(query, deps);
    if (result.ok) {
      await sock.sendMessage(
        jid,
        {
          video: result.buffer,
          mimetype: "video/mp4",
          caption: "🎬 *" + result.title + "*\n🔥 ZIDDI X ZALMI 🔥",
        },
        { quoted: msg }
      );
    } else {
      console.error("[.video] sab provider band:", result.errors.join(" | "));
      await sock.sendMessage(
        jid,
        {
          text:
            "😔 Video abhi download nahi ho rahi, lekin ye link khol kar dekh lo:\n" +
            result.watchUrl +
            "\nThori dair baad *.video " + query + "* dobara try karna.",
        },
        { quoted: msg }
      );
    }
  } catch (e) {
    console.error("[.video] error:", e);
    await sock.sendMessage(
      jid,
      { text: "😔 Video mein masla aa gaya, thori dair baad dobara try karo." },
      { quoted: msg }
    );
  } finally {
    busyChats.delete(jid);
  }
  return true;
}

module.exports = {
  handleVideoCommand,
  resolveVideo,
  parseVideoCommand,
  extractYouTubeId,
  pickPipedStream,
  pickInvidiousStream,
  messageText,
};
