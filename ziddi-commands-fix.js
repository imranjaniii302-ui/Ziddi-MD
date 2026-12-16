// ZIDDI X ZALMI — extra command fix handler (apna code)
// config.js hook mein video-command ke baad lagao:
//   const { handleExtraCommand } = require("./ziddi-commands-fix");
//   if (await handleExtraCommand(sock, msg)) { seen.add(id); continue; }
// Ye handler un commands ko sambhalta hai jo band APIs ki wajah se error deti thin:
// .deepseek .openai .aimusic .aimusiclyrics .musicstyles (digifix AI server)
// .lyrics .lyricsdoc .lyricsshort (lrclib + lyrics.ovh)
// .tiktok (tikwm)  .spotify (iTunes search info + preview)
// .tomp3 .toptt (quoted video/audio se audio)
// Baqi commands (group/settings/owner/fun/menu) bot ke apne code mein hain, unhein nahi chhera.

const BASE = (process.env.DIGIFIX_API_URL || "https://heroic-creativity-production-bb8689b6.up.railway.app").replace(/\/$/, "");

function messageText(msg) {
  const m = (msg && msg.message) || {};
  const inner = m.ephemeralMessage?.message || m.viewOnceMessage?.message || m.viewOnceMessageV2?.message || m;
  return (
    inner.conversation ||
    inner.extendedTextMessage?.text ||
    inner.imageMessage?.caption ||
    inner.videoMessage?.caption ||
    ""
  ).trim();
}

async function fetchJson(url, options, ms = 30000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(url, { ...(options || {}), signal: ctrl.signal, headers: { "user-agent": "Mozilla/5.0", ...((options || {}).headers || {}) } });
    if (!r.ok) throw new Error("HTTP " + r.status);
    return await r.json();
  } finally { clearTimeout(t); }
}

async function askAi(prompt) {
  const j = await fetchJson(BASE + "/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: prompt }),
  }, 60000);
  const text = j.reply || j.response || j.text || j.answer || "";
  if (!text) throw new Error("AI jawab khaali aaya");
  return String(text).slice(0, 3500);
}

async function getLyrics(query) {
  // 1) lrclib
  try {
    const arr = await fetchJson("https://lrclib.net/api/search?q=" + encodeURIComponent(query));
    const hit = Array.isArray(arr) && arr.find((x) => x.plainLyrics);
    if (hit) return { title: hit.trackName + " — " + hit.artistName, lyrics: hit.plainLyrics };
  } catch (e) {}
  // 2) lyrics.ovh (artist/title alag karne ki koshish)
  const parts = query.split(/\s+-\s+/);
  if (parts.length >= 2) {
    const j = await fetchJson("https://api.lyrics.ovh/v1/" + encodeURIComponent(parts[0]) + "/" + encodeURIComponent(parts.slice(1).join(" - ")));
    if (j.lyrics) return { title: query, lyrics: j.lyrics };
  }
  throw new Error("lyrics nahi mile, naam is tarah likho: .lyrics Arijit Singh - Tum Hi Ho");
}

async function handleExtraCommand(sock, msg) {
  const text = messageText(msg);
  const m = text.match(/^[.!#\/](deepseek|openai|aimusiclyrics|aimusic|musicstyles|lyricsdoc|lyricsshort|lyrics|tiktok|spotify|tomp3|toptt)\b\s*([\s\S]*)$/i);
  if (!m) return false;
  const cmd = m[1].toLowerCase();
  const arg = (m[2] || "").trim();
  const jid = msg.key.remoteJid;
  const reply = (t) => sock.sendMessage(jid, { text: t }, { quoted: msg });
  try {
    if (["deepseek", "openai"].includes(cmd)) {
      if (!arg) { await reply("🤖 Istemal: ." + cmd + " apna sawal likho"); return true; }
      await reply("🤖 " + (await askAi(arg)));
      return true;
    }
    if (cmd === "aimusic" || cmd === "aimusiclyrics") {
      if (!arg) { await reply("🎵 Istemal: .aimusic gana kis topic par ho, likho"); return true; }
      await reply("🎵 *AI Song Lyrics*\n\n" + (await askAi("Ek chhota sa gana likho, topic: " + arg + ". Sirf lyrics do, Roman Urdu/Hindi mix, 12 lines.")));
      return true;
    }
    if (cmd === "musicstyles") {
      await reply("🎵 *Music Styles*\nSad, Romantic, Punjabi, Sufi, Hip-Hop, Lo-fi, Qawwali, Filmi\n\nGana banane ke liye: .aimusic <topic>");
      return true;
    }
    if (cmd.startsWith("lyrics")) {
      if (!arg) { await reply("🎤 Istemal: .lyrics gana ka naam"); return true; }
      const { title, lyrics } = await getLyrics(arg);
      const body = cmd === "lyricsshort" ? lyrics.split("\n").slice(0, 12).join("\n") : lyrics.slice(0, 3500);
      if (cmd === "lyricsdoc") {
        await sock.sendMessage(jid, { document: Buffer.from(title + "\n\n" + lyrics, "utf8"), mimetype: "text/plain", fileName: "lyrics.txt", caption: "🎤 " + title }, { quoted: msg });
      } else {
        await reply("🎤 *" + title + "*\n\n" + body);
      }
      return true;
    }
    if (cmd === "tiktok") {
      const url = (arg.match(/https?:\/\/\S+/) || [])[0];
      if (!url) { await reply("🎬 Istemal: .tiktok <TikTok video link>"); return true; }
      const j = await fetchJson("https://www.tikwm.com/api/?url=" + encodeURIComponent(url));
      const play = j && j.data && (j.data.play || j.data.wmplay);
      if (!play) throw new Error("video link nahi mila");
      await sock.sendMessage(jid, { video: { url: play }, caption: "🎬 *ZIDDI X ZALMI*\n" + ((j.data && j.data.title) || ""), mimetype: "video/mp4" }, { quoted: msg });
      return true;
    }
    if (cmd === "spotify") {
      if (!arg) { await reply("🎧 Istemal: .spotify gana ka naam"); return true; }
      const j = await fetchJson("https://itunes.apple.com/search?term=" + encodeURIComponent(arg) + "&entity=song&limit=1");
      const s = j.results && j.results[0];
      if (!s) throw new Error("gana nahi mila");
      await reply("🎧 *" + s.trackName + "*\n👤 " + s.artistName + "\n💿 " + s.collectionName + "\n\nPoora gana chahiye to likho: .song " + s.trackName);
      if (s.previewUrl) await sock.sendMessage(jid, { audio: { url: s.previewUrl }, mimetype: "audio/mp4", ptt: false }, { quoted: msg });
      return true;
    }
    if (cmd === "tomp3" || cmd === "toptt") {
      const ctx = msg.message?.extendedTextMessage?.contextInfo || {};
      const q = ctx.quotedMessage || {};
      const media = q.videoMessage || q.audioMessage;
      if (!media) { await reply("🎵 Kisi video/audio ko reply karke ." + cmd + " likho"); return true; }
      if (typeof sock.downloadMediaMessage !== "function") throw new Error("media download is host par available nahi");
      const buf = await sock.downloadMediaMessage({ message: q, key: msg.key });
      await sock.sendMessage(jid, { audio: buf, mimetype: "audio/mp4", ptt: cmd === "toptt" }, { quoted: msg });
      return true;
    }
  } catch (e) {
    await reply("❌ ." + cmd + " error: " + (e && e.message ? e.message : e));
    return true;
  }
  return false;
}

module.exports = { handleExtraCommand, getLyrics, askAi };
