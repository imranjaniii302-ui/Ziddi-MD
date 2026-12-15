// Amina AI — WhatsApp .app command (Ziddi-MD ke liye)
//
// Commands (koi bhi banda use kar sakta hai):
//   .app            Amina AI Android app download ka link/steps
//   .app android    wahi Android wala jawab
//   .app iphone     iPhone wala link/steps (Safari se Home Screen par lagana)
//   .app ios        wahi iPhone wala jawab
//
// Website default: https://amina-ai-b52d4.web.app
// Chaaho to env se badal sakte ho: AMINA_WEBSITE_URL=https://...
//
// Lagana (message handler mein, .ai wale handler se pehle ya sath):
//   const { handleAppCommand } = require("./app-command");
//   if (await handleAppCommand(sock, msg)) return;

const DEFAULT_WEBSITE_URL = "https://amina-ai-b52d4.web.app";

function websiteUrl() {
  return (process.env.AMINA_WEBSITE_URL || DEFAULT_WEBSITE_URL).replace(/\/$/, "");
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

function androidMessage(url = websiteUrl()) {
  return [
    "📱 *Amina AI — Android App Download*",
    "",
    "1) Ye website kholo:",
    url,
    "2) Upar *Login / Register* se account banao ya login karo.",
    "3) *Android App Download* wala button dabao, app download ho jayegi.",
    "4) Download file khol kar *Install* karo. Phone pooche to is app ke liye *Allow* kar do.",
    "5) App khol kar mic ki permission *Allow* karo, phir bolo: *Hello Amina* 🎙️",
    "",
    "iPhone hai to likho: *.app iphone*",
  ].join("\n");
}

function iphoneMessage(url = websiteUrl()) {
  return [
    "🍎 *Amina AI — iPhone par lagao*",
    "",
    "iPhone par app website se Home Screen par lagti hai:",
    "1) *Safari* mein ye website kholo:",
    url,
    "2) Upar *Login / Register* se account banao ya login karo.",
    "3) Neeche *Share* wala button dabao.",
    "4) *Add to Home Screen* dabao, phir *Add* karo.",
    "5) Home Screen par *Amina AI* ka icon aa jayega, wahan se kholo aur bolo: *Hello Amina* 🎙️",
    "",
    "Note: iPhone doosri apps ko touch/control nahi kar sakta, ye Apple ki pabandi hai.",
    "Android hai to likho: *.app*",
  ].join("\n");
}

function helpMessage(url = websiteUrl()) {
  return [
    "📱 *Amina AI App*",
    "",
    "*.app* — Android app download",
    "*.app iphone* — iPhone par lagane ke steps",
    "",
    "Website: " + url,
  ].join("\n");
}

// Har naye message par bulao. true = .app handle ho gaya,
// aage doosre commands chalane ki zaroorat nahi.
async function handleAppCommand(sock, msg) {
  const jid = msg && msg.key && msg.key.remoteJid;
  if (!jid || jid === "status@broadcast") return false;

  const text = messageText(msg);
  const match = text.match(/^\.app(?:\s+(\S+))?\s*$/i);
  if (!match) return false;

  const arg = (match[1] || "").toLowerCase();
  let replyText;
  if (!arg || arg === "android") {
    replyText = androidMessage();
  } else if (arg === "iphone" || arg === "ios" || arg === "apple") {
    replyText = iphoneMessage();
  } else {
    replyText = helpMessage();
  }

  await sock.sendMessage(jid, { text: replyText }, { quoted: msg });
  return true;
}

module.exports = {
  handleAppCommand,
  androidMessage,
  iphoneMessage,
  helpMessage,
  messageText,
  DEFAULT_WEBSITE_URL,
};
