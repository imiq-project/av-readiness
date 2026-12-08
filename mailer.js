/* AV-RRI admin console: sending mail over SMTP and reading replies over
   IMAP with an ordinary mail account (user name and password), the same way a
   mail program does. No extra packages, no setup by IT: the account details
   are entered in the console (Einstellungen > Mailkonto).

   The password is stored encrypted (AES-256-GCM). The key comes from the
   environment variable MAIL_KEY (32 bytes, base64) or, if that is not set,
   from the file mail.key in DATA_DIR (the data volume, else next to this script), created on first use with
   permissions 600. Whoever can read both the database and the key can read
   the password: use an account made for the survey where possible. */
const net = require("node:net");
const tls = require("node:tls");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const os = require("node:os");

/* ---------- password at rest ---------- */
function key() {
  if (process.env.MAIL_KEY) {
    const k = Buffer.from(process.env.MAIL_KEY, "base64");
    if (k.length === 32) return k;
  }
  const f = path.join(process.env.DATA_DIR || __dirname, "mail.key");
  try { const k = Buffer.from(fs.readFileSync(f, "utf8").trim(), "base64"); if (k.length === 32) return k; } catch (e) { /* create below */ }
  const k = crypto.randomBytes(32);
  fs.writeFileSync(f, k.toString("base64") + "\n", { mode: 0o600 });
  return k;
}
function encrypt(text) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", key(), iv);
  const enc = Buffer.concat([c.update(String(text), "utf8"), c.final()]);
  return "v1:" + iv.toString("base64") + ":" + c.getAuthTag().toString("base64") + ":" + enc.toString("base64");
}
function decrypt(blob) {
  const m = String(blob || "").match(/^v1:([^:]+):([^:]+):(.*)$/);
  if (!m) return "";
  const d = crypto.createDecipheriv("aes-256-gcm", key(), Buffer.from(m[1], "base64"));
  d.setAuthTag(Buffer.from(m[2], "base64"));
  return Buffer.concat([d.update(Buffer.from(m[3], "base64")), d.final()]).toString("utf8");
}

/* ---------- a line/literal reader on top of a socket ---------- */
function conn(sock) {
  let buf = Buffer.alloc(0), waiters = [], err = null, closed = false;
  const onData = d => { buf = Buffer.concat([buf, d]); pump(); };
  const onErr = e => { err = e; pump(); };
  const onEnd = () => { closed = true; pump(); };
  function attach(s) { s.on("data", onData); s.on("error", onErr); s.on("end", onEnd); s.on("close", onEnd); }
  function detach(s) { s.off("data", onData); s.off("error", onErr); s.off("end", onEnd); s.off("close", onEnd); }
  attach(sock);
  function pump() {
    while (waiters.length) {
      const w = waiters[0];
      let out = null;
      if (w.kind === "line") { const i = buf.indexOf("\r\n"); if (i >= 0) { out = buf.subarray(0, i).toString("utf8"); buf = buf.subarray(i + 2); } }
      else if (buf.length >= w.n) { out = buf.subarray(0, w.n); buf = buf.subarray(w.n); }
      if (out !== null) { waiters.shift(); clearTimeout(w.t); w.res(out); continue; }
      if (err || closed) { waiters.shift(); clearTimeout(w.t); w.rej(err || new Error("Verbindung vom Mailserver geschlossen")); continue; }
      break;
    }
  }
  const wait = (kind, n) => new Promise((res, rej) => {
    const t = setTimeout(() => { const i = waiters.findIndex(x => x.res === res); if (i >= 0) waiters.splice(i, 1); rej(new Error("Zeitüberschreitung beim Mailserver")); }, 30000);
    waiters.push({ kind, n, res, rej, t }); pump();
  });
  return {
    get sock() { return sock; },
    line: () => wait("line"),
    bytes: n => wait("bytes", n),
    write: s => sock.write(s),
    async upgrade(host) {   /* STARTTLS: hand the plain socket to TLS */
      detach(sock);
      const t = tls.connect({ socket: sock, servername: host });
      await new Promise((res, rej) => { t.once("secureConnect", res); t.once("error", rej); });
      sock = t; buf = Buffer.alloc(0); attach(t);
    },
    end() { try { sock.end(); } catch (e) { /* ignore */ } setTimeout(() => { try { sock.destroy(); } catch (e) { /* ignore */ } }, 1000); }
  };
}
function open(host, port, implicitTls) {
  return new Promise((res, rej) => {
    const s = implicitTls ? tls.connect({ host, port, servername: host }) : net.connect({ host, port });
    const to = setTimeout(() => { s.destroy(); rej(new Error("Mailserver " + host + ":" + port + " nicht erreichbar (Zeitüberschreitung)")); }, 20000);
    s.once(implicitTls ? "secureConnect" : "connect", () => { clearTimeout(to); res(conn(s)); });
    s.once("error", e => { clearTimeout(to); rej(new Error("Mailserver " + host + ":" + port + ": " + e.message)); });
  });
}

/* ---------- SMTP ---------- */
async function smtpReply(c) {
  const lines = [];
  for (;;) { const l = await c.line(); lines.push(l); if (/^\d{3} /.test(l) || /^\d{3}$/.test(l)) break; if (!/^\d{3}-/.test(l)) break; }
  return { code: +lines[lines.length - 1].slice(0, 3), text: lines.join("\n") };
}
async function smtpCmd(c, cmd, ok) {
  if (cmd != null) c.write(cmd + "\r\n");
  const r = await smtpReply(c);
  if (!ok.includes(r.code)) {
    const shown = /^AUTH|^[A-Za-z0-9+/=]{12,}$/.test(String(cmd)) ? "Anmeldung" : String(cmd).split(" ")[0];
    const e = new Error("Mailserver lehnt ab (" + shown + "): " + r.text.replace(/\s+/g, " ").slice(0, 200)); e.code = r.code; throw e;
  }
  return r;
}
const b64 = s => Buffer.from(s, "utf8").toString("base64");
function encWord(s) {   /* header text, encoded words of at most 75 characters */
  if (/^[\x20-\x7e]*$/.test(s)) return s;
  const ch = Array.from(s), out = [];
  for (let i = 0; i < ch.length; i += 10) out.push("=?UTF-8?B?" + b64(ch.slice(i, i + 10).join("")) + "?=");
  return out.join("\r\n ");
}
const addr = (name, mail) => name ? (/^[\x20-\x7e]*$/.test(name) ? '"' + name.replace(/["\\]/g, "") + '"' : encWord(name)) + " <" + mail + ">" : mail;
function buildMessage(m) {
  const domain = String(m.from).split("@")[1] || "localhost";
  const msgid = "<sa-" + crypto.randomBytes(9).toString("base64url") + "@" + domain + ">";
  const h = ["From: " + addr(m.fromName, m.from), "To: " + m.to, "Subject: " + encWord(m.subject), "Date: " + new Date().toUTCString().replace("GMT", "+0000"),
    "Message-ID: " + msgid, "MIME-Version: 1.0", "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64"];
  if (m.inReplyTo) h.push("In-Reply-To: " + m.inReplyTo, "References: " + m.inReplyTo);
  const body = b64(String(m.text).replace(/\r?\n/g, "\r\n")).replace(/.{76}/g, "$&\r\n");
  return { msgid, raw: h.join("\r\n") + "\r\n\r\n" + body + "\r\n" };
}
/* acc: {host, port, security: "starttls"|"tls", user, pass} ; m: {from, fromName, to, subject, text, inReplyTo} */
async function smtpSend(acc, m) {
  if (!/^[^\s@<>"]+@[^\s@<>"]+$/.test(m.to)) throw new Error("Empfängeradresse ungültig");
  const c = await open(acc.host, acc.port, acc.security === "tls");
  try {
    await smtpCmd(c, null, [220]);
    const me = os.hostname().replace(/[^A-Za-z0-9.-]/g, "") || "smartauto";
    let ehlo = await smtpCmd(c, "EHLO " + me, [250]);
    if (acc.security !== "tls") {
      if (!/STARTTLS/i.test(ehlo.text)) throw new Error("Mailserver bietet keine Verschlüsselung (STARTTLS) an");
      await smtpCmd(c, "STARTTLS", [220]);
      await c.upgrade(acc.host);
      ehlo = await smtpCmd(c, "EHLO " + me, [250]);
    }
    if (/AUTH[ =][^\n]*PLAIN/i.test(ehlo.text)) await smtpCmd(c, "AUTH PLAIN " + b64("\0" + acc.user + "\0" + acc.pass), [235]);
    else { await smtpCmd(c, "AUTH LOGIN", [334]); await smtpCmd(c, b64(acc.user), [334]); await smtpCmd(c, b64(acc.pass), [235]); }
    const msg = buildMessage(m);
    await smtpCmd(c, "MAIL FROM:<" + m.from + ">", [250]);
    await smtpCmd(c, "RCPT TO:<" + m.to + ">", [250, 251]);
    await smtpCmd(c, "DATA", [354]);
    c.write(msg.raw.replace(/\r\n\./g, "\r\n..") + ".\r\n");
    await smtpCmd(c, null, [250]);
    try { c.write("QUIT\r\n"); } catch (e) { /* ignore */ }
    return { msgid: msg.msgid };
  } finally { c.end(); }
}

/* ---------- IMAP (read only: EXAMINE, BODY.PEEK) ---------- */
function imapSession(c) {
  let n = 0;
  async function readResponse() {   /* one response line with its literals spliced in as Buffers */
    const parts = [];
    let line = await c.line();
    for (;;) {
      const m = line.match(/\{(\d+)\}$/);
      if (!m) { parts.push(line); break; }
      parts.push(line.slice(0, -m[0].length));
      parts.push(await c.bytes(+m[1]));
      line = await c.line();
    }
    return parts;
  }
  async function cmd(text) {
    const tag = "a" + (++n);
    c.write(tag + " " + text + "\r\n");
    const untagged = [];
    for (;;) {
      const r = await readResponse();
      const first = typeof r[0] === "string" ? r[0] : "";
      if (first.startsWith(tag + " ")) {
        if (!/^\S+ OK/i.test(first)) { const shown = /^LOGIN/i.test(text) ? "Anmeldung" : text.split(" ")[0]; throw new Error("IMAP-Server lehnt ab (" + shown + "): " + first.slice(tag.length + 1, 200)); }
        return untagged;
      }
      untagged.push(r);
    }
  }
  return { cmd, readResponse };
}
const q = s => '"' + String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
async function imapOpen(acc) {
  const c = await open(acc.host, acc.port, acc.security === "tls");
  const s = imapSession(c);
  const greet = await s.readResponse();
  if (!/^\* (OK|PREAUTH)/i.test(String(greet[0]))) { c.end(); throw new Error("IMAP-Server antwortet unerwartet"); }
  if (acc.security !== "tls") { await s.cmd("STARTTLS"); await c.upgrade(acc.host); }
  await s.cmd("LOGIN " + q(acc.user) + " " + q(acc.pass));
  return { c, s };
}
/* new messages since lastUid; returns {uidvalidity, lastUid, messages:[raw Buffer]} */
async function imapFetchNew(acc, state, maxBytes) {
  const { c, s } = await imapOpen(acc);
  try {
    const sel = await s.cmd("EXAMINE INBOX");
    let uidvalidity = "";
    for (const r of sel) { const m = String(r[0]).match(/UIDVALIDITY (\d+)/i); if (m) uidvalidity = m[1]; }
    let last = state && state.uidvalidity === uidvalidity ? +state.lastUid || 0 : 0;
    let uids = [];
    if (last) {
      const r = await s.cmd("UID SEARCH UID " + (last + 1) + ":*");
      for (const x of r) { const m = String(x[0]).match(/^\* SEARCH(.*)$/i); if (m) uids.push(...m[1].trim().split(/\s+/).filter(Boolean).map(Number)); }
      uids = uids.filter(u => u > last);
    } else {   /* first run: only the last 30 days */
      const d = new Date(Date.now() - 30 * 864e5);
      const mon = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getUTCMonth()];
      const r = await s.cmd("UID SEARCH SINCE " + d.getUTCDate() + "-" + mon + "-" + d.getUTCFullYear());
      for (const x of r) { const m = String(x[0]).match(/^\* SEARCH(.*)$/i); if (m) uids.push(...m[1].trim().split(/\s+/).filter(Boolean).map(Number)); }
    }
    uids.sort((a, b) => a - b);
    const messages = [];
    for (const uid of uids.slice(0, 300)) {
      const r = await s.cmd("UID FETCH " + uid + " (UID BODY.PEEK[]<0." + (maxBytes || 200000) + ">)");
      for (const parts of r) { const lit = parts.find(p => Buffer.isBuffer(p)); if (lit) messages.push({ uid, raw: lit }); }
      last = Math.max(last, uid);
    }
    try { await s.cmd("LOGOUT"); } catch (e) { /* ignore */ }
    return { uidvalidity, lastUid: last, messages };
  } finally { c.end(); }
}

/* ---------- minimal MIME reading for replies ---------- */
function splitHead(buf) {
  const s = buf.toString("latin1");
  let i = s.indexOf("\r\n\r\n"), sep = 4;
  if (i < 0) { i = s.indexOf("\n\n"); sep = 2; }
  if (i < 0) return { head: s, body: Buffer.alloc(0) };
  return { head: s.slice(0, i), body: buf.subarray(i + sep) };
}
function headers(head) {
  const h = {};
  for (const l of head.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/)) {
    const m = l.match(/^([A-Za-z0-9-]+):\s*(.*)$/); if (m) { const k = m[1].toLowerCase(); h[k] = h[k] ? h[k] + ", " + m[2] : m[2]; }
  }
  return h;
}
function decodeCharset(buf, cs) {
  cs = String(cs || "utf-8").toLowerCase().replace(/^"|"$/g, "");
  try { return new TextDecoder(cs === "latin1" ? "iso-8859-1" : cs).decode(buf); } catch (e) { return buf.toString("utf8"); }
}
function decodeWords(s) {
  return String(s || "").replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=\s*(?==\?)?/g, (m, cs, enc, t) => {
    const b = /b/i.test(enc) ? Buffer.from(t, "base64") : Buffer.from(t.replace(/_/g, " ").replace(/=([0-9A-Fa-f]{2})/g, (x, hh) => String.fromCharCode(parseInt(hh, 16))), "latin1");
    return decodeCharset(b, cs);
  });
}
function decodeBody(buf, cte) {
  cte = String(cte || "").toLowerCase();
  if (cte.includes("base64")) return Buffer.from(buf.toString("latin1").replace(/[^A-Za-z0-9+/=]/g, ""), "base64");
  if (cte.includes("quoted-printable")) return Buffer.from(buf.toString("latin1").replace(/=\r?\n/g, "").replace(/=([0-9A-Fa-f]{2})/g, (x, hh) => String.fromCharCode(parseInt(hh, 16))), "latin1");
  return buf;
}
const param = (v, name) => { const m = String(v || "").match(new RegExp(name + '\\s*=\\s*"?([^";]+)"?', "i")); return m ? m[1] : ""; };
function textOf(buf, depth) {   /* first text/plain part, else text/html without tags */
  const { head, body } = splitHead(buf), h = headers(head);
  const ct = String(h["content-type"] || "text/plain").toLowerCase();
  if (ct.startsWith("multipart/") && (depth || 0) < 5) {
    const b = param(h["content-type"], "boundary"); if (!b) return "";
    const parts = body.toString("latin1").split("--" + b).slice(1).map(p => p.replace(/^\r?\n/, "")).filter(p => !p.startsWith("--"));
    let html = "";
    for (const p of parts) {
      const pb = Buffer.from(p, "latin1"), ph = headers(splitHead(pb).head), pct = String(ph["content-type"] || "text/plain").toLowerCase();
      if (pct.startsWith("text/plain") || pct.startsWith("multipart/")) { const t = textOf(pb, (depth || 0) + 1); if (t) return t; }
      else if (pct.startsWith("text/html") && !html) html = textOf(pb, (depth || 0) + 1);
    }
    return html;
  }
  const raw = decodeCharset(decodeBody(body, h["content-transfer-encoding"]), param(h["content-type"], "charset") || "utf-8");
  if (ct.startsWith("text/html")) return raw.replace(/<style[\s\S]*?<\/style>/gi, "").replace(/<br\s*\/?>/gi, "\n").replace(/<\/p>/gi, "\n\n").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\n{3,}/g, "\n\n").trim();
  if (ct.startsWith("text/")) return raw;
  return "";
}
function parseMail(raw) {
  const { head } = splitHead(raw), h = headers(head);
  const from = (decodeWords(h.from).match(/<([^>]+)>/) || [null, decodeWords(h.from).trim()])[1].toLowerCase();
  const subject = decodeWords(h.subject || "").trim();
  const ids = s => (String(s || "").match(/<[^>]+>/g) || []);
  const text = textOf(raw).replace(/\r\n/g, "\n").trim();
  const auto = /auto-replied|auto-generated/i.test(h["auto-submitted"] || "") || !!h["x-autoreply"] || !!h["x-autorespond"] ||
    /^(automatische antwort|abwesend|out of office|automatic reply|autoreply|abwesenheitsnotiz)/i.test(subject);
  const bounce = /mailer-daemon|postmaster/i.test(from) || /multipart\/report/i.test(h["content-type"] || "") || /^(undeliverable|unzustellbar|delivery status notification|mail delivery failed|returned mail)/i.test(subject);
  return { from, subject, date: h.date ? new Date(h.date) : new Date(), messageId: ids(h["message-id"])[0] || "", refs: ids(h["in-reply-to"]).concat(ids(h.references)), text, auto, bounce };
}

module.exports = { encrypt, decrypt, smtpSend, imapFetchNew, parseMail, buildMessage };
