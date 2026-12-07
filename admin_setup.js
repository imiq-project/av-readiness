/* Creates the credentials for the admin console. Run once on the server:
     node admin_setup.js [username] [--totp]
   It prints a new random password and the lines for the systemd unit.
   With --totp it also creates a secret for an authenticator app (optional
   second factor). Pass the password to the admin (Adrian) by a safe channel
   (in person or by phone, not by plain e-mail), then add the lines,
   `systemctl daemon-reload` and `systemctl restart smartauto`.
   Running it again replaces the password.

   Or on the admin's own computer (then IT never sees the password):
     node admin_setup.js adrian --self
   asks for a password (or makes a random one) and writes only the two
   lines for the systemd unit to "Fuer_IT_Admin-Zugang.txt". */
const crypto = require("node:crypto");
const args = process.argv.slice(2);
const withTotp = args.includes("--totp");
const user = (args.find(a => !a.startsWith("--")) || "smartauto").trim();
if (!/^[A-Za-z0-9._-]{3,40}$/.test(user)) { console.error("Username: 3 to 40 letters, digits, dot, dash or underscore."); process.exit(1); }

const pwChars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
const randomPw = () => Array.from(crypto.randomBytes(20), b => pwChars[b % pwChars.length]).join("");
const hashOf = pw => { const salt = crypto.randomBytes(16); const h = crypto.scryptSync(pw, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 128 * 1024 * 1024 }); return "scrypt:" + salt.toString("base64") + ":" + h.toString("base64"); };

if (args.includes("--self")) { selfMode(); return; }
const password = randomPw();
const passHash = hashOf(password);

let secret = "";
if (withTotp) {
  const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const b of crypto.randomBytes(20)) bits += b.toString(2).padStart(8, "0");
  for (let i = 0; i < bits.length; i += 5) secret += A[parseInt(bits.slice(i, i + 5).padEnd(5, "0"), 2)];
}

console.log("\n1) Lines for /etc/systemd/system/smartauto.service, section [Service]:\n");
console.log("Environment=ADMIN_USER=" + user);
console.log("Environment=ADMIN_PASS_HASH=" + passHash);
if (withTotp) console.log("Environment=ADMIN_TOTP=" + secret);
console.log("\n2) For the admin, by a safe channel (in person or by phone):\n");
console.log("   Username:          " + user);
console.log("   Password:          " + password);
if (withTotp) {
  console.log("   Authenticator key: " + secret.replace(/(.{4})/g, "$1 ").trim());
  console.log("   (in the authenticator app: add account, 'enter a setup key', time based, 6 digits)");
  console.log("   Or as link: otpauth://totp/AV-RRI%20Admin?secret=" + secret + "&issuer=OVGU%20AV-RRI");
}
console.log("\n3) systemctl daemon-reload && systemctl restart smartauto\n");

/* ---------- --self: run by the admin on their own computer ---------- */
var queue = null;
function lineQueue() {   /* input piped in (no console): read all lines once */
  if (!queue) queue = new Promise(res => { let d = ""; process.stdin.setEncoding("utf8"); process.stdin.on("data", c => d += c); process.stdin.on("end", () => res(d.split(/\r?\n/))); });
  return queue;
}
function ask(question, hidden) {
  return new Promise(res => {
    const stdin = process.stdin;
    process.stdout.write(question);
    if (!stdin.isTTY) { lineQueue().then(q => res(q.length ? q.shift() : "")); return; }
    let v = "";
    stdin.setRawMode(true); stdin.resume(); stdin.setEncoding("utf8");
    const on = ch => {
      for (const c of ch) {
        if (c === "\r" || c === "\n") { stdin.setRawMode(false); stdin.pause(); stdin.off("data", on); process.stdout.write("\n"); return res(v); }
        if (c === "\u0003") { process.stdout.write("\n"); process.exit(1); }
        if (c === "\u0008" || c === "\u007f") { if (v) { v = v.slice(0, -1); process.stdout.write("\b \b"); } continue; }
        v += c; process.stdout.write("*");
      }
    };
    stdin.on("data", on);
  });
}
async function selfMode() {
  const fs = require("node:fs"), path = require("node:path");
  console.log("\nAdmin-Zugang für die AV-RRI-Konsole (Nutzername: " + user + ")\n");
  let pw = "";
  for (;;) {
    pw = await ask("Eigenes Passwort (mindestens 12 Zeichen), oder nur Enter für ein zufälliges: ", true);
    if (!pw) { pw = randomPw(); console.log("\nZufälliges Passwort: " + pw + "\nBitte jetzt im Passwortmanager speichern; es wird nirgends abgelegt.\n"); break; }
    if (pw.length < 12) { console.log("Zu kurz, bitte mindestens 12 Zeichen.\n"); continue; }
    const again = await ask("Passwort wiederholen: ", true);
    if (again !== pw) { console.log("Die Eingaben stimmen nicht überein.\n"); continue; }
    break;
  }
  const file = path.join(process.cwd(), "Fuer_IT_Admin-Zugang.txt");
  const text = ["Admin-Zugang AV-RRI-Konsole (" + new Date().toISOString().slice(0, 10) + ")", "",
    "Bitte in /etc/systemd/system/smartauto.service im Abschnitt [Service] eintragen",
    "(vorhandene ADMIN_USER- und ADMIN_PASS_HASH-Zeilen ersetzen):", "",
    "Environment=ADMIN_USER=" + user, "Environment=ADMIN_PASS_HASH=" + hashOf(pw), "",
    "Danach: systemctl daemon-reload && systemctl restart smartauto", "",
    "Die zweite Zeile enthält nur einen Prüfwert (scrypt), nicht das Passwort.", ""].join("\r\n");
  fs.writeFileSync(file, text);
  console.log("Erstellt: " + file + "\nDiese Datei kannst du der IT per Mail schicken. Das Passwort kennst nur du.\n");
}
