// Ziddi-MD — .video aur .song command fix
//
// Purana masla (2026-12-16 screenshots):
//   .video sad stetus -> "VIDEO ERROR / All APIs failed!"
//   .song tom hi ho   -> sirf thumbnail/info, phir "Audio download failed: 404"
//
// Wajah check karke mili:
//   - Piped API instances band hain (521/410/timeout).
//   - Invidious chal raha hai lekin ab muxed formatStreams khaali aata hai,
//     sirf alag adaptiveFormats (video-only + audio-only) milte hain.
//     Purana handler muxed stream dhoondta tha, is liye har baar fail.
//   - .song purani band download API use karta tha (404).
//
// Naya tareeqa:
//   .video <query|link> -> Invidious se h264 video (<=480p) + AAC audio
//                          alag download karke ffmpeg se jod kar asal
//                          MP4 video bhejta hai (sirf thumbnail nahi).
//   .song  <query|link> -> Invidious se AAC audio download karke asal
//                          audio file bhejta hai.
//   Dono mein pehle search, phir download verify (size check), tab send.
//   Ek Invidious instance band ho to list se agla khud try hota hai.
//   yt-dlp host par ho to woh bhi fallback hai.
//   Sab band hon to saaf message + YouTube link (khaali error nahi).
//
// Purana obfuscated handler bhi in commands par apna error/info bhejta hai,
// is liye pehli call par sock.sendMessage par chhota sa filter lag jata hai:
// .video/.song ke 3 minute ke andar purane handler ke "All APIs failed" /
// "Audio download failed" / "Status: Processing" wale message rok diye
// jate hain taake user ko sirf asal video/audio mile. Baqi messages
// bilkul nahi chhere jate.
//
// Env (sab optional):
//   INVIDIOUS_API_URLS=https://yt.chocolatemoo53.com,https://...
//   PIPED_API_URLS=https://api.piped.private.coffee,https://...
//   COBALT_API_URL=https://apni-cobalt-instance  (COBALT_API_KEY optional)
//   MEDIA_MAX_MB=45
//   MEDIA_TIMEOUT_MS=25000
//
// 2026-12-29 naya download chain (user: download API kaam nahi kar rahi):
//   1) YTDL API v2 (nayi API, ytdl-neww.vercel.app, bina key) —
//      .song/.video dono test pass 2026-12-29 (asal file download)
//   2) Invidious (search + streams, local proxy)
//   3) Piped API (nayi API: search + streams) — api.piped.private.coffee
//      test pass 2026-12-29; purani Piped/Cobalt public instances band ya
//      JWT mangti hain, is liye Cobalt sirf env wali apni instance se.
//   4) Cobalt (sirf COBALT_API_URL env ho to)
//   5) yt-dlp (host par ho, warna binary khud /tmp mein download)
//   ffmpeg host par na ho to static ffmpeg bhi khud /tmp mein aa jata hai
//   taake .video ka video+audio jud sake (pehle yahi fail hota tha).
//
// Wiring (config.js hook pehle se ye call karta hai, badalna nahi):
//   const { handleVideoCommand } = require("./video-command");
//   if (await handleVideoCommand(sock, msg)) return;
// Ye handler .video aur .song dono sambhalta hai.

const { execFile } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const DEFAULT_INVIDIOUS = ["https://yt.chocolatemoo53.com"];
const DEFAULT_PIPED = ["https://api.piped.private.coffee"];
const INVIDIOUS_LIST_URL = "https://api.invidious.io/instances.json?sort_by=health";

function envList(name, fallback) {
  const raw = (process.env[name] || "").trim();
  if (!raw) return fallback.slice();
  return raw.split(",").map((s) => s.trim().replace(/\/$/, "")).filter(Boolean);
}

function maxBytes() {
  const mb = parseFloat(process.env.MEDIA_MAX_MB || process.env.VIDEO_MAX_MB || "45");
  return Math.max(5, isFinite(mb) ? mb : 45) * 1024 * 1024;
}

function timeoutMs() {
  const ms = parseInt(process.env.MEDIA_TIMEOUT_MS || process.env.VIDEO_TIMEOUT_MS || "25000", 10);
  return isFinite(ms) && ms > 1000 ? ms : 25000;
}

function messageText(msg) {
  const m = (msg && msg.message) || {};
  const inner =
    (m.viewOnceMessage && m.viewOnceMessage.message) ||
    (m.viewOnceMessageV2 && m.viewOnceMessageV2.message) ||
    (m.ephemeralMessage && m.ephemeralMessage.message) ||
    m;
  return (
    inner.conversation ||
    (inner.extendedTextMessage && inner.extendedTextMessage.text) ||
    (inner.imageMessage && inner.imageMessage.caption) ||
    (inner.videoMessage && inner.videoMessage.caption) ||
    ""
  ).trim();
}

// ".video sad status" -> { cmd:"video", query:"sad status" }
// ".song tum hi ho"   -> { cmd:"song",  query:"tum hi ho" }
function parseMediaCommand(text) {
  const match = String(text || "").trim().match(/^[.!#\/](video|song|play)(?:\s+([\s\S]+))?$/i);
  if (!match) return null;
  const cmd = match[1].toLowerCase() === "video" ? "video" : "song";
  return { cmd, query: (match[2] || "").trim() };
}

function extractYouTubeId(text) {
  const s = String(text || "");
  const patterns = [
    /(?:youtube\.com\/(?:watch\?[^#\s]*v=|shorts\/|live\/|embed\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/,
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
  return require("node-fetch");
}

async function fetchWithTimeout(fetchImpl, url, options, ms) {
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), ms || timeoutMs()) : null;
  try {
    return await fetchImpl(
      url,
      Object.assign({}, options || {}, controller ? { signal: controller.signal } : {})
    );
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

async function downloadBuffer(fetchImpl, url, limit) {
  const res = await fetchWithTimeout(
    fetchImpl,
    url,
    { headers: { "User-Agent": "Mozilla/5.0 (Ziddi-MD bot)" } },
    Math.max(timeoutMs(), 60000)
  );
  if (!res || !res.ok) throw new Error("stream HTTP " + (res && res.status));
  const declared = parseInt(
    res.headers && res.headers.get && res.headers.get("content-length"),
    10
  );
  if (isFinite(declared) && declared > limit) {
    throw new Error("file bohat bari hai (" + Math.round(declared / 1048576) + " MB)");
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 10240) throw new Error("stream khaali hai");
  if (buf.length > limit) {
    throw new Error("file bohat bari hai (" + Math.round(buf.length / 1048576) + " MB)");
  }
  return buf;
}

function qualityNumber(q) {
  const m = String(q || "").match(/(\d{3,4})p/);
  return m ? parseInt(m[1], 10) : 0;
}

// adaptiveFormats se h264 MP4 video (<=480p sab se achi) chuno —
// WhatsApp par h264 hi saaf chalta hai, vp9/av01 nahi.
function pickVideoFormat(formats) {
  const usable = (formats || []).filter(
    (f) =>
      f &&
      f.url &&
      String(f.type || "").startsWith("video/") &&
      (f.encoding === "h264" || /avc1/.test(String(f.type)))
  );
  if (!usable.length) return null;
  const sorted = usable.slice().sort((a, b) => qualityNumber(a.qualityLabel) - qualityNumber(b.qualityLabel));
  const under = sorted.filter((f) => qualityNumber(f.qualityLabel) <= 480);
  return under.length ? under[under.length - 1] : sorted[0];
}

// AAC (m4a) audio ~128kbps ke qareeb wali chuno.
function pickAudioFormat(formats) {
  const usable = (formats || []).filter(
    (f) => f && f.url && String(f.type || "").startsWith("audio/")
  );
  if (!usable.length) return null;
  const aac = usable.filter((f) => f.encoding === "aac" || /mp4a/.test(String(f.type)));
  const pool = aac.length ? aac : usable;
  return pool
    .slice()
    .sort((a, b) => Math.abs((a.bitrate || 0) - 128000) - Math.abs((b.bitrate || 0) - 128000))[0];
}

// Purani muxed formatStreams kabhi mil jaye to woh bhi chalegi.
function pickMuxedFormat(streams) {
  const usable = (streams || []).filter((s) => s && s.url);
  if (!usable.length) return null;
  const sorted = usable
    .slice()
    .sort((a, b) => qualityNumber(a.qualityLabel || a.quality) - qualityNumber(b.qualityLabel || b.quality));
  const under = sorted.filter((s) => qualityNumber(s.qualityLabel || s.quality) <= 480);
  return under.length ? under[under.length - 1] : sorted[0];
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

async function invidiousFind(fetchImpl, bases, query, videoId) {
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
        if (!first) throw new Error("search mein kuch nahi mila");
        id = first.videoId;
        title = first.title || "";
      }
      // local=true: stream instance ke proxy se aata hai,
      // warna googlevideo link IP-bound ho kar band ho jata hai.
      const data = await fetchJson(fetchImpl, base + "/api/v1/videos/" + id + "?local=true");
      return { id, title: (data && data.title) || title || query, data, source: "Invidious" };
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError || new Error("Invidious band hai");
}

function ffmpegPath() {
  try {
    return require("@ffmpeg-installer/ffmpeg").path || "ffmpeg";
  } catch (e) {
    return "ffmpeg";
  }
}

// Host (Railway waghera) par ffmpeg aksar nahi hota, phir .video ka mux
// fail ho jata tha. System ffmpeg na mile to static build ek dafa /tmp
// mein download karke wahi istemal hota hai. FFMPEG_AUTO=0 se band.
let ffmpegReady = null;
function ensureFfmpeg(fetchImpl) {
  if (ffmpegReady) return ffmpegReady;
  ffmpegReady = (async () => {
    const sys = ffmpegPath();
    const ok = await new Promise((res) =>
      execFile(sys, ["-version"], { timeout: 10000 }, (e) => res(!e))
    );
    if (ok) return sys;
    if (process.env.FFMPEG_AUTO === "0") throw new Error("ffmpeg host par nahi hai");
    const dest = path.join(os.tmpdir(), "ziddi-ffmpeg");
    if (fs.existsSync(dest)) return dest;
    const url =
      process.env.FFMPEG_URL ||
      "https://github.com/eugeneware/ffmpeg-static/releases/download/b6.0/ffmpeg-linux-x64";
    const buf = await downloadBuffer(fetchImpl, url, 120 * 1024 * 1024);
    fs.writeFileSync(dest, buf, { mode: 0o755 });
    return dest;
  })();
  ffmpegReady.catch(() => { ffmpegReady = null; });
  return ffmpegReady;
}

async function muxVideoAudio(videoBuf, audioBuf, fetchImpl) {
  const ff = await ensureFfmpeg(fetchImpl || getFetch({}));
  return new Promise((resolve, reject) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ziddi-media-"));
    const vPath = path.join(dir, "v.mp4");
    const aPath = path.join(dir, "a.m4a");
    const outPath = path.join(dir, "out.mp4");
    const cleanup = () => {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
    };
    try {
      fs.writeFileSync(vPath, videoBuf);
      fs.writeFileSync(aPath, audioBuf);
    } catch (e) {
      cleanup();
      return reject(e);
    }
    execFile(
      ff,
      ["-y", "-i", vPath, "-i", aPath, "-c", "copy", "-movflags", "+faststart", outPath],
      { timeout: 120000 },
      (err) => {
        if (err) {
          cleanup();
          return reject(new Error("ffmpeg mux fail: " + err.message));
        }
        try {
          const buf = fs.readFileSync(outPath);
          cleanup();
          if (buf.length < 10240) return reject(new Error("mux ki hui video khaali hai"));
          resolve(buf);
        } catch (e) {
          cleanup();
          reject(e);
        }
      }
    );
  });
}

// ---- Nayi download API: YTDL API v2 (bina key) ----
// Search ke liye pehle Invidious/Piped se video id, phir is API se
// asal MP3/MP4 file. YTDL_API_URL env se badal sakte ho, YTDL_API=0 band.
async function searchVideoId(fetchImpl, query, deps) {
  try {
    const bases = await invidiousBases(
      fetchImpl,
      (deps && deps.invidiousBases) || envList("INVIDIOUS_API_URLS", DEFAULT_INVIDIOUS)
    );
    for (const base of bases) {
      try {
        const search = await fetchJson(
          fetchImpl,
          base + "/api/v1/search?q=" + encodeURIComponent(query) + "&type=video"
        );
        const first = (search || []).find((i) => i && i.videoId);
        if (first) return { id: first.videoId, title: first.title || "" };
      } catch (e) {}
    }
  } catch (e) {}
  for (const base of (deps && deps.pipedBases) || envList("PIPED_API_URLS", DEFAULT_PIPED)) {
    try {
      const search = await fetchJson(
        fetchImpl,
        base + "/search?q=" + encodeURIComponent(query) + "&filter=videos"
      );
      const first = ((search && search.items) || []).find(
        (i) => i && i.url && /v=([\w-]{11})/.test(i.url)
      );
      if (first) return { id: first.url.match(/v=([\w-]{11})/)[1], title: first.title || "" };
    } catch (e) {}
  }
  throw new Error("search mein video nahi mila");
}

async function ytdlApiResolve(cmd, query, videoId, fetchImpl, limit, deps) {
  if (process.env.YTDL_API === "0") throw new Error("YTDL API band hai");
  const base = (process.env.YTDL_API_URL || "https://ytdl-neww.vercel.app").replace(/\/$/, "");
  let id = videoId;
  let title = "";
  if (!id) {
    const found = await searchVideoId(fetchImpl, query, deps);
    id = found.id;
    title = found.title;
  }
  const route = cmd === "song" ? "/api/v2/ytmp3" : "/api/v2/ytmp4";
  const data = await fetchJson(
    fetchImpl,
    base + route + "?url=" + encodeURIComponent(watchUrl(id))
  );
  const dl = data && (data.downloadUrl || data.download_url || data.url);
  if (!data || data.success === false || !dl) {
    throw new Error("YTDL API: " + ((data && data.error) || "download link nahi mila"));
  }
  const dlUrl = dl.startsWith("http") ? dl : base + dl;
  const buffer = await downloadBuffer(fetchImpl, dlUrl, limit);
  return { buffer, title: data.title || title || query, id, source: "YTDL API", ext: cmd === "song" ? "mp3" : "mp4" };
}

// ---- Piped API (search + streams) ----
async function pipedResolve(cmd, query, videoId, fetchImpl, limit, bases) {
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
        const first = ((search && search.items) || []).find(
          (i) => i && i.url && /v=([\w-]{11})/.test(i.url)
        );
        if (!first) throw new Error("Piped search mein kuch nahi mila");
        id = first.url.match(/v=([\w-]{11})/)[1];
        title = first.title || "";
      }
      const data = await fetchJson(fetchImpl, base + "/streams/" + id);
      title = (data && data.title) || title || query;
      const audios = (data && data.audioStreams) || [];
      const videos = (data && data.videoStreams) || [];
      if (cmd === "song") {
        const audio = audios
          .filter((a) => a && a.url)
          .sort((a, b) => Math.abs((a.bitrate || 0) - 128000) - Math.abs((b.bitrate || 0) - 128000))[0];
        if (!audio) throw new Error("Piped audio stream nahi mila");
        const buffer = await downloadBuffer(fetchImpl, audio.url, limit);
        return { buffer, title, id, source: "Piped" };
      }
      const muxed = videos
        .filter((v) => v && v.url && !v.videoOnly)
        .sort((a, b) => qualityNumber(a.quality) - qualityNumber(b.quality));
      const under = muxed.filter((v) => qualityNumber(v.quality) <= 480);
      const pick = under.length ? under[under.length - 1] : muxed[0];
      if (pick) {
        const buffer = await downloadBuffer(fetchImpl, pick.url, limit);
        return { buffer, title, id, source: "Piped" };
      }
      const vonly = videos
        .filter((v) => v && v.url && v.videoOnly && /mp4/.test(String(v.mimeType || "")))
        .sort((a, b) => qualityNumber(a.quality) - qualityNumber(b.quality));
      const vunder = vonly.filter((v) => qualityNumber(v.quality) <= 480);
      const vpick = vunder.length ? vunder[vunder.length - 1] : vonly[0];
      const audio = audios.filter((a) => a && a.url)[0];
      if (!vpick || !audio) throw new Error("Piped video/audio stream nahi mila");
      const videoBuf = await downloadBuffer(fetchImpl, vpick.url, limit);
      const audioBuf = await downloadBuffer(fetchImpl, audio.url, limit);
      const buffer = await muxVideoAudio(videoBuf, audioBuf, fetchImpl);
      if (buffer.length > limit) throw new Error("video bohat bari hai");
      return { buffer, title, id, source: "Piped" };
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError || new Error("Piped band hai");
}

// ---- Cobalt (sirf apni instance, env se; public instances JWT mangti hain) ----
async function cobaltResolve(cmd, query, videoId, fetchImpl, limit) {
  const base = (process.env.COBALT_API_URL || "").replace(/\/$/, "");
  if (!base) throw new Error("Cobalt env nahi hai");
  if (!videoId) throw new Error("Cobalt ke liye YouTube link chahiye");
  const headers = { "Content-Type": "application/json", Accept: "application/json" };
  if (process.env.COBALT_API_KEY) headers.Authorization = "Api-Key " + process.env.COBALT_API_KEY;
  const res = await fetchWithTimeout(fetchImpl, base + "/", {
    method: "POST",
    headers,
    body: JSON.stringify({
      url: watchUrl(videoId),
      downloadMode: cmd === "song" ? "audio" : "auto",
      audioFormat: "mp3",
      videoQuality: "480",
    }),
  }, 60000);
  const data = await res.json().catch(() => null);
  const url = data && (data.url || (data.picker && data.picker[0] && data.picker[0].url));
  if (!res.ok || !url) throw new Error("Cobalt " + res.status + " " + ((data && data.error && data.error.code) || ""));
  const buffer = await downloadBuffer(fetchImpl, url, limit);
  return { buffer, title: query, id: videoId, source: "Cobalt" };
}

// yt-dlp host par na ho to standalone binary ek dafa /tmp mein le aao.
let ytdlpReady = null;
function ensureYtDlp(fetchImpl) {
  if (ytdlpReady) return ytdlpReady;
  ytdlpReady = (async () => {
    const ok = await new Promise((res) =>
      execFile("yt-dlp", ["--version"], { timeout: 10000 }, (e) => res(!e))
    );
    if (ok) return "yt-dlp";
    if (process.env.YTDLP_AUTO === "0") throw new Error("yt-dlp host par nahi hai");
    const dest = path.join(os.tmpdir(), "ziddi-yt-dlp");
    if (!fs.existsSync(dest)) {
      const buf = await downloadBuffer(
        fetchImpl,
        process.env.YTDLP_URL ||
          "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux",
        80 * 1024 * 1024
      );
      fs.writeFileSync(dest, buf, { mode: 0o755 });
    }
    return dest;
  })();
  ytdlpReady.catch(() => { ytdlpReady = null; });
  return ytdlpReady;
}

function viaYtDlp(cmd, query, videoId, limit, fetchImpl) {
  return new Promise((resolve, reject) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ziddi-ytdlp-"));
    const cleanup = () => {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
    };
    const target = videoId ? watchUrl(videoId) : "ytsearch1:" + query;
    const format =
      cmd === "song"
        ? "bestaudio[ext=m4a]/bestaudio"
        : "bestvideo[ext=mp4][height<=480]+bestaudio[ext=m4a]/best[ext=mp4][height<=480]/best[height<=480]/best";
    const args = [
      "--no-playlist",
      "--no-warnings",
      "--max-filesize",
      Math.floor(limit / 1048576) + "M",
      "-f",
      format,
      "--merge-output-format",
      "mp4",
      "-o",
      path.join(dir, "media.%(ext)s"),
      "--print",
      "%(title)s",
      "--print",
      "%(id)s",
      target,
    ];
    ensureYtDlp(fetchImpl || getFetch({})).then((bin) =>
    execFile(bin, args, { timeout: 180000, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      if (err) {
        cleanup();
        return reject(err);
      }
      try {
        const lines = String(stdout || "").trim().split("\n").map((s) => s.trim()).filter(Boolean);
        const files = fs.readdirSync(dir).filter((f) => f.startsWith("media."));
        if (!files.length) throw new Error("yt-dlp file nahi bani");
        const buffer = fs.readFileSync(path.join(dir, files[0]));
        cleanup();
        if (buffer.length < 10240) throw new Error("yt-dlp file khaali hai");
        resolve({ buffer, title: lines[0] || query, id: lines[1] || videoId || "", source: "yt-dlp" });
      } catch (e) {
        cleanup();
        reject(e);
      }
    })).catch(reject);
  });
}

// cmd "video" | "song", query ya YouTube link -> asal media buffer.
async function resolveMedia(cmd, query, deps) {
  deps = deps || {};
  const fetchImpl = getFetch(deps);
  const videoId = extractYouTubeId(query);
  const limit = deps.maxBytes || maxBytes();
  const errors = [];

  try {
    const found = await ytdlApiResolve(cmd, query, videoId, fetchImpl, limit, deps);
    return { ok: true, buffer: found.buffer, title: found.title, id: found.id, source: found.source, ext: found.ext, watchUrl: watchUrl(found.id) };
  } catch (e) {
    errors.push("YTDL API: " + String((e && e.message) || e).slice(0, 160));
  }

  try {
    const bases = await invidiousBases(
      fetchImpl,
      deps.invidiousBases || envList("INVIDIOUS_API_URLS", DEFAULT_INVIDIOUS)
    );
    const found = await invidiousFind(fetchImpl, bases, query, videoId);
    const formats = (found.data && found.data.adaptiveFormats) || [];

    if (cmd === "song") {
      const audio = pickAudioFormat(formats);
      if (!audio) throw new Error("audio stream nahi mila");
      const buffer = await downloadBuffer(fetchImpl, audio.url, limit);
      return { ok: true, buffer, title: found.title, id: found.id, source: found.source, watchUrl: watchUrl(found.id) };
    }

    const muxed = pickMuxedFormat(found.data && found.data.formatStreams);
    if (muxed) {
      const buffer = await downloadBuffer(fetchImpl, muxed.url, limit);
      return { ok: true, buffer, title: found.title, id: found.id, source: found.source, watchUrl: watchUrl(found.id) };
    }
    const video = pickVideoFormat(formats);
    const audio = pickAudioFormat(formats);
    if (!video || !audio) throw new Error("video/audio stream nahi mila");
    const videoBuf = await downloadBuffer(fetchImpl, video.url, limit);
    const audioBuf = await downloadBuffer(fetchImpl, audio.url, limit);
    const buffer = await muxVideoAudio(videoBuf, audioBuf, fetchImpl);
    if (buffer.length > limit) throw new Error("video bohat bari hai (" + Math.round(buffer.length / 1048576) + " MB)");
    return { ok: true, buffer, title: found.title, id: found.id, source: found.source, watchUrl: watchUrl(found.id) };
  } catch (e) {
    errors.push(String((e && e.message) || e));
  }

  try {
    const found = await pipedResolve(
      cmd, query, videoId, fetchImpl, limit,
      deps.pipedBases || envList("PIPED_API_URLS", DEFAULT_PIPED)
    );
    return { ok: true, buffer: found.buffer, title: found.title, id: found.id, source: found.source, watchUrl: watchUrl(found.id) };
  } catch (e) {
    errors.push("Piped: " + String((e && e.message) || e).slice(0, 160));
  }

  try {
    const found = await cobaltResolve(cmd, query, videoId, fetchImpl, limit);
    return { ok: true, buffer: found.buffer, title: found.title, id: found.id, source: found.source, watchUrl: watchUrl(found.id) };
  } catch (e) {
    errors.push("Cobalt: " + String((e && e.message) || e).slice(0, 160));
  }

  if (deps.useYtDlp !== false) {
    try {
      const found = await viaYtDlp(cmd, query, videoId, limit, fetchImpl);
      return {
        ok: true,
        buffer: found.buffer,
        title: found.title,
        id: found.id,
        source: found.source,
        watchUrl: found.id ? watchUrl(found.id) : "",
      };
    } catch (e) {
      errors.push("yt-dlp: " + String((e && e.message) || e).slice(0, 200));
    }
  }

  return {
    ok: false,
    errors,
    watchUrl: videoId
      ? watchUrl(videoId)
      : "https://www.youtube.com/results?search_query=" + encodeURIComponent(query),
  };
}

// ---- Purane handler ke error/info rokna (sirf .video/.song ke baad) ----
const recentMediaChats = new Map(); // jid -> timestamp
const OLD_ERROR_RE = /All APIs failed|Audio download failed|VIDEO ERROR|Status:\s*Processing|Command Error|react is not a function/i;

function installSuppressor(sock) {
  if (!sock || typeof sock.sendMessage !== "function" || sock.__ziddiMediaFilter) return;
  const original = sock.sendMessage.bind(sock);
  sock.sendMessage = function (jid, content, options) {
    try {
      const text =
        content && (content.text || content.caption) ? String(content.text || content.caption) : "";
      const last = recentMediaChats.get(jid) || 0;
      if (text && Date.now() - last < 180000 && OLD_ERROR_RE.test(text) && !content.video && !content.audio) {
        console.log("[.video/.song] purane handler ka error roka gaya:", text.slice(0, 80));
        return Promise.resolve({ key: { id: "ziddi-suppressed" } });
      }
    } catch (e) {}
    return original(jid, content, options);
  };
  sock.__ziddiMediaFilter = true;
}


// ---- .ai / .agent (digifix AI server) ----
// Purana handler .ai par "Command Error: react is not a function" deta tha.
// Ye handler server ko seedha call karke asal jawab bhejta hai; purane
// handler ka error upar wale filter se ruk jata hai. API key env mein ho
// to bhejta hai, na ho to bhi guest jawab mil jata hai (test kiya gaya).
async function handleAiCommand(sock, msg, deps) {
  const jid = msg && msg.key && msg.key.remoteJid;
  const match = messageText(msg).match(/^[.!#\/](ai|agent)\b\s*([\s\S]*)$/i);
  if (!match) return false;
  recentMediaChats.set(jid, Date.now());
  const arg = (match[2] || "").trim();
  if (!arg) {
    await sock.sendMessage(jid, { text: "🤖 Istemal: *.ai hello*" }, { quoted: msg });
    return true;
  }
  const fetchImpl = getFetch(deps || {});
  const base = (process.env.DIGIFIX_API_URL || "https://heroic-creativity-production-bb8689b6.up.railway.app").replace(/\/$/, "");
  const key = process.env.DIGIFIX_API_KEY || process.env.DIGIFIX_AI_KEY || "";
  try {
    const res = await fetchWithTimeout(fetchImpl, base + "/api/v1/chat", {
      method: "POST",
      headers: Object.assign(
        { "Content-Type": "application/json" },
        key ? { "X-API-Key": key } : {}
      ),
      body: JSON.stringify({ message: arg, session_id: jid }),
    }, 60000);
    const data = await res.json().catch(() => null);
    const reply = data && data.ok && data.data && data.data.reply;
    if (!reply) throw new Error((data && data.error && data.error.message) || ("Digifix API " + res.status));
    await sock.sendMessage(jid, { text: "🤖 *digifix AI*\n\n" + reply }, { quoted: msg });
  } catch (e) {
    console.error("[.ai] error:", e);
    await sock.sendMessage(jid, { text: "😔 AI abhi jawab nahi de raha, thori dair baad *.ai " + arg + "* dobara try karo." }, { quoted: msg });
  }
  return true;
}

const busyChats = new Set();
const lastRun = new Map();

async function handleVideoCommand(sock, msg, deps) {
  installSuppressor(sock);
  const jid = msg && msg.key && msg.key.remoteJid;
  if (!jid || jid === "status@broadcast") return false;
  if (msg.key.fromMe) return false;

  if (await handleAiCommand(sock, msg, deps)) return true;
  const parsed = parseMediaCommand(messageText(msg));
  if (!parsed) return false;
  const { cmd, query } = parsed;
  recentMediaChats.set(jid, Date.now());

  if (!query) {
    await sock.sendMessage(
      jid,
      {
        text:
          cmd === "video"
            ? "🎬 Video ke liye likho:\n*.video sad status*\nya\n*.video <youtube link>*"
            : "🎵 Song ke liye likho:\n*.song tum hi ho*\nya\n*.song <youtube link>*",
      },
      { quoted: msg }
    );
    return true;
  }

  const now = Date.now();
  if (busyChats.has(jid) || now - (lastRun.get(jid) || 0) < 10000) {
    await sock.sendMessage(jid, { text: "⏳ Ek download chal raha hai, thora ruk kar dobara likho." }, { quoted: msg });
    return true;
  }
  busyChats.add(jid);
  lastRun.set(jid, now);

  try {
    await sock.sendMessage(
      jid,
      { text: (cmd === "video" ? "🎬 Video" : "🎵 Song") + " dhoond raha hun: *" + query + "* ..." },
      { quoted: msg }
    );
    const result = await resolveMedia(cmd, query, deps);
    if (result.ok) {
      if (cmd === "video") {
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
        await sock.sendMessage(
          jid,
          {
            audio: result.buffer,
            mimetype: result.ext === "mp3" ? "audio/mpeg" : "audio/mp4",
            ptt: false,
            fileName: (result.title || query).slice(0, 80) + "." + (result.ext || "m4a"),
          },
          { quoted: msg }
        );
        await sock.sendMessage(
          jid,
          { text: "🎵 *" + result.title + "*\n🔥 ZIDDI X ZALMI 🔥" },
          { quoted: msg }
        );
      }
    } else {
      console.error("[." + cmd + "] sab provider band:", result.errors.join(" | "));
      await sock.sendMessage(
        jid,
        {
          text:
            "😔 " +
            (cmd === "video" ? "Video" : "Song") +
            " abhi download nahi ho raha, lekin ye link khol kar dekh lo:\n" +
            result.watchUrl +
            "\nThori dair baad *." + cmd + " " + query + "* dobara try karna.",
        },
        { quoted: msg }
      );
    }
  } catch (e) {
    console.error("[." + cmd + "] error:", e);
    await sock.sendMessage(
      jid,
      { text: "😔 Download mein masla aa gaya, thori dair baad dobara try karo." },
      { quoted: msg }
    );
  } finally {
    busyChats.delete(jid);
  }
  return true;
}

module.exports = {
  handleVideoCommand,
  handleMediaCommand: handleVideoCommand,
  handleAiCommand,
  resolveMedia,
  resolveVideo: (query, deps) => resolveMedia("video", query, deps),
  parseMediaCommand,
  parseVideoCommand: (text) => {
    const p = parseMediaCommand(text);
    return p && p.cmd === "video" ? p.query : null;
  },
  extractYouTubeId,
  pickVideoFormat,
  pickAudioFormat,
  pipedResolve,
  ytdlApiResolve,
  cobaltResolve,
  messageText,
};
