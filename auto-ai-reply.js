// Amina AI — WhatsApp Auto AI Reply (Ziddi-MD ke liye)
//
// Command (sirf bot owner, apne number se):
//   .autoai on      jis chat mein likho, wahan auto reply ON
//   .autoai off     usi chat mein auto reply OFF
//   .autoai status  usi chat ki haalat
//
// ON ho to us chat ke har naye text message par Amina AI khud jawab deti hai
// (bina .ai likhe), bilkul Meta AI agent ki tarah. OFF ho to kuch nahi hota.
//
// Hifazat / spam rok:
//   - Command sirf owner chala sakta hai (fromMe ya OWNER_NUMBERS env).
//   - Sirf private chat (group/status par auto reply nahi).
//   - Apne bheje message, command (.) wale message aur purane (backlog)
//     message par jawab nahi — reconnect par purani chat flood nahi hogi.
//   - Har chat mein cooldown + per-minute limit, ek waqt mein ek jawab.
//   - Sender ka number server ko nahi jata, sirf hash session jata hai.
//
// Env:
//   DIGIFIX_API_URL   default: https://heroic-creativity-production-bb8689b6.up.railway.app
//   DIGIFIX_API_KEY   server ki API key (code mein kabhi na likho, sirf env)
//   OWNER_NUMBERS     masalan 923279128541,923450886129 (baghair + ke)
//   AUTOAI_STATE_FILE on/off list save karne ki file (default: autoai-state.json)

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const DEFAULT_API_URL = "https://heroic-creativity-production-bb8689b6.up.railway.app";

function digits(s) {
  return String(s || "").replace(/\D/g, "");
}

function sessionId(jid) {
  return "wa-" + crypto.createHash("sha256").update(String(jid)).digest("hex").slice(0, 24);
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

function createAutoAiHandler(options = {}) {
  const apiUrl = (options.apiUrl || process.env.DIGIFIX_API_URL || DEFAULT_API_URL).replace(/\/$/, "");
  const apiKey = options.apiKey !== undefined ? options.apiKey : process.env.DIGIFIX_API_KEY || "";
  const ownerNumbers = new Set(
    (options.ownerNumbers || process.env.OWNER_NUMBERS || "")
      .split(",")
      .map(digits)
      .filter(Boolean)
  );
  const cooldownMs = options.cooldownMs !== undefined ? options.cooldownMs : 5000;
  const maxPerMinute = options.maxPerMinute || 6;
  const maxAgeSec = options.maxAgeSec !== undefined ? options.maxAgeSec : 120;
  const stateFile =
    options.stateFile !== undefined
      ? options.stateFile
      : process.env.AUTOAI_STATE_FILE || path.join(__dirname, "autoai-state.json");

  // onChats: Set of chat JIDs jahan auto reply ON hai
  const onChats = new Set();
  if (stateFile) {
    try {
      const saved = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      (saved.onChats || []).forEach((j) => onChats.add(j));
    } catch (_) {
      /* pehli baar file nahi hoti, koi baat nahi */
    }
  }

  function saveState() {
    if (!stateFile) return;
    try {
      fs.writeFileSync(stateFile, JSON.stringify({ onChats: [...onChats] }, null, 2));
    } catch (_) {
      /* host par file na likhi jaye to memory wali list chalti rahegi */
    }
  }

  const lastReplyAt = new Map(); // jid -> timestamp
  const replyTimes = new Map(); // jid -> [timestamps]
  const busy = new Set(); // jid, jawab ban raha hai
  const seenIds = new Set(); // duplicate message rok

  async function apiChat(message, jid) {
    if (options.apiChat) return options.apiChat(message, jid);
    const res = await fetch(apiUrl + "/api/v1/chat", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(apiKey ? { "X-API-Key": apiKey } : {}),
      },
      body: JSON.stringify({ message, session_id: sessionId(jid) }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) {
      throw new Error((data.error && data.error.message) || "HTTP " + res.status);
    }
    return (data.data && data.data.reply) || data.reply || "";
  }

  function isOwner(msg) {
    if (msg.key && msg.key.fromMe) return true;
    const sender = digits(
      (msg.key && (msg.key.participant || msg.key.remoteJid)) || ""
    ).replace(/@.*$/, "");
    return sender && ownerNumbers.has(sender);
  }

  // Har naye message par bulao. true = message handle ho gaya,
  // aage doosre commands chalane ki zaroorat nahi.
  async function handleAutoAi(sock, msg) {
    const jid = msg && msg.key && msg.key.remoteJid;
    if (!jid) return false;
    const text = messageText(msg);
    const reply = (t) => sock.sendMessage(jid, { text: t }, { quoted: msg });

    // --- .autoai command ---
    const cmdMatch = text.match(/^\.autoai(?:\s+(on|off|status))?\s*$/i);
    if (cmdMatch) {
      if (!isOwner(msg)) return false; // aam banda on/off nahi kar sakta
      const action = (cmdMatch[1] || "status").toLowerCase();
      if (action === "on") {
        onChats.add(jid);
        saveState();
        await reply("🤖 Auto AI reply ON ho gaya hai. Ab is chat mein Amina AI har message ka jawab degi. Band karne ke liye: .autoai off");
      } else if (action === "off") {
        onChats.delete(jid);
        saveState();
        await reply("🤖 Auto AI reply OFF ho gaya hai.");
      } else {
        await reply(
          onChats.has(jid)
            ? "🤖 Is chat mein Auto AI reply ON hai. Band karne ke liye: .autoai off"
            : "🤖 Is chat mein Auto AI reply OFF hai. Chalane ke liye: .autoai on"
        );
      }
      return true;
    }

    // --- Auto reply ---
    if (!onChats.has(jid)) return false;
    if (msg.key.fromMe) return false; // apne message par jawab nahi (loop rok)
    if (jid.endsWith("@g.us") || jid === "status@broadcast") return false; // sirf private chat
    if (!text || text.startsWith(".")) return false; // khali/command message chhodo

    const msgId = msg.key.id;
    if (msgId) {
      if (seenIds.has(msgId)) return false;
      seenIds.add(msgId);
      if (seenIds.size > 500) seenIds.clear();
    }

    // Purana backlog message (reconnect ke baad) — jawab mat do
    const ts = Number(msg.messageTimestamp || 0);
    if (ts && maxAgeSec && Date.now() / 1000 - ts > maxAgeSec) return false;

    // Spam rok: cooldown + per-minute limit + ek waqt mein ek jawab
    const now = Date.now();
    if (busy.has(jid)) return true;
    if (now - (lastReplyAt.get(jid) || 0) < cooldownMs) return true;
    const times = (replyTimes.get(jid) || []).filter((t) => now - t < 60000);
    if (times.length >= maxPerMinute) return true;

    busy.add(jid);
    try {
      if (sock.sendPresenceUpdate) {
        await sock.sendPresenceUpdate("composing", jid).catch(() => {});
      }
      const answer = await apiChat(text.slice(0, 1000), jid);
      if (answer) {
        await reply(answer);
        lastReplyAt.set(jid, Date.now());
        times.push(Date.now());
        replyTimes.set(jid, times);
      }
    } catch (_) {
      // Server band ho to chup raho, har message par error spam na bhejo.
    } finally {
      busy.delete(jid);
      if (sock.sendPresenceUpdate) {
        await sock.sendPresenceUpdate("paused", jid).catch(() => {});
      }
    }
    return true;
  }

  return { handleAutoAi, onChats };
}

const defaultHandler = createAutoAiHandler();

module.exports = {
  handleAutoAi: defaultHandler.handleAutoAi,
  createAutoAiHandler,
  messageText,
  sessionId,
};
