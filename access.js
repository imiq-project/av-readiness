/* AV-RRI access module: who may see the full map, the personal results
   link and the result mail after a submission.

   - Every submission (per submissionId) gets a personal results link
     (?report=<token>, shows the one-page summary and the full readiness
     profile in the assessment tool) and an access code for the full map.
     Both go to the contact e-mail of the submission in one result mail.
   - The full map (map.html with all profiles, regions.json) is served only
     with a valid access code (cookie after entering it once) or to a
     logged-in console user. Without it, map.html shows the public preview
     (map_public.html: where regions have taken part, no scores).
   - The study team can create further codes in the console (partners,
     colleagues) and revoke codes.

   Tables (created on first start):
     map_access  code, submissionId, e-mail, label, created, uses, revoked
     results     per submissionId: results token, code, e-mail, mail state

   The result mail uses the mail account of the console (outreach module).
   Limits: at most 30 result mails per hour and 3 per address and day. */
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

module.exports = function (ctx) {
  const { db, analyse, assessmentOf, clientIp, BASE } = ctx;
  let outreach = null;   /* set by attachOutreach() once the console is up */

  db.exec(`
    CREATE TABLE IF NOT EXISTS map_access (
      code TEXT PRIMARY KEY, sid TEXT, email TEXT, label TEXT, created TEXT, created_by TEXT,
      last_used TEXT, uses INTEGER NOT NULL DEFAULT 0, revoked INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS results (
      sid TEXT PRIMARY KEY, token TEXT UNIQUE, code TEXT, email TEXT, lang TEXT, region TEXT,
      mail_state TEXT, mail_at TEXT, mail_error TEXT, tries INTEGER NOT NULL DEFAULT 0,
      test INTEGER NOT NULL DEFAULT 0, created TEXT);
  `);
  const now = () => new Date().toISOString();
  const validMail = m => /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]{2,}$/.test(String(m || ""));
  const PRIV = path.join(__dirname, "private");
  const PUB = path.join(__dirname, "public");

  /* ---------- access codes ---------- */
  const ALPHA = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";   /* no 0/O, 1/I */
  function makeCode() {
    const b = crypto.randomBytes(8);
    let s = ""; for (const x of b) s += ALPHA[x % 32];
    return s.slice(0, 4) + "-" + s.slice(4);
  }
  const normCode = c => { const s = String(c || "").toUpperCase().replace(/[^A-Z0-9]/g, "").replace(/O/g, "0").replace(/I/g, "1"); return s.length === 8 ? s.slice(0, 4) + "-" + s.slice(4) : ""; };
  function newCode(sid, email, label, by) {
    for (let i = 0; i < 5; i++) {
      const code = makeCode();
      try { db.prepare("INSERT INTO map_access (code, sid, email, label, created, created_by) VALUES (?,?,?,?,?,?)").run(code, sid || null, email || null, String(label || "").slice(0, 200), now(), by || null); return code; }
      catch (e) { /* collision, try again */ }
    }
    throw new Error("could not create code");
  }
  const seen = new Map();   /* code -> last time "uses" was counted (one count per hour) */
  function validCode(c) {
    const code = normCode(c);
    if (!code) return null;
    const r = db.prepare("SELECT * FROM map_access WHERE code = ? AND revoked = 0").get(code);
    if (!r) return null;
    const t = Date.now();
    if (!seen.has(code) || t - seen.get(code) > 3600e3) {
      seen.set(code, t);
      db.prepare("UPDATE map_access SET uses = uses + 1, last_used = ? WHERE code = ?").run(now(), code);
    }
    return r;
  }
  const COOKIE = "smartauto_map";
  const cookieOf = req => { const m = new RegExp("(?:^|;\\s*)" + COOKIE + "=([A-Z0-9-]{9})").exec(req.headers.cookie || ""); return m ? m[1] : ""; };
  const isHttps = req => String(req.headers["x-forwarded-proto"] || "").includes("https") || !!(req.socket && req.socket.encrypted);
  /* without BASE_PATH the proxy strips /av-readiness: leaving out Path makes the
     browser use the folder of the page (/av-readiness), not the whole host */
  const local = req => /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(String(req.headers.host || ""));
  const setCookie = (req, v, maxAge) => COOKIE + "=" + v + (BASE ? "; Path=" + BASE + "/" : "") + "; HttpOnly; SameSite=Lax; Max-Age=" + maxAge + (isHttps(req) || !local(req) ? "; Secure" : "");

  /* brute force: at most 10 wrong codes per IP in 15 minutes */
  const tries = new Map();
  function tooMany(ip) { const t = Date.now(); const l = (tries.get(ip) || []).filter(x => t - x < 15 * 60e3); tries.set(ip, l); return l.length >= 10; }
  const wrong = ip => tries.set(ip, (tries.get(ip) || []).concat(Date.now()));
  /* results link: at most 60 lookups per IP in 10 minutes */
  const looks = new Map();
  function lookLimited(ip) { const t = Date.now(); const l = (looks.get(ip) || []).filter(x => t - x < 10 * 60e3); l.push(t); looks.set(ip, l); return l.length > 60; }

  /* ---------- results per submission ---------- */
  const GERMAN = /^(DE|AT|CH|LI)/;
  function langOf(b) {
    const reg = b.region || {};
    const nuts = ((reg.area && reg.area.nuts) || []).map(n => String(n.code || n).toUpperCase());
    if (nuts.length) return GERMAN.test(nuts[0]) ? "de" : "en";
    return /german|deutsch|austria|österreich|liechtenstein/i.test(String(reg.country || "")) ? "de" : "en";
  }
  function onSubmission(row, b, test) {
    const ses = b.session || {};
    const sid = String(ses.submissionId || "row" + row);
    const email = validMail(b.respondent && b.respondent.email) ? String(b.respondent.email).trim() : "";
    const region = String((b.region && b.region.name) || "").slice(0, 120);
    const r = db.prepare("SELECT * FROM results WHERE sid = ?").get(sid);
    if (!r) {
      const token = crypto.randomBytes(16).toString("base64url");
      const code = newCode(sid, email, "Abgabe " + region + (test ? " (Test)" : ""), "Abgabe");
      db.prepare("INSERT INTO results (sid, token, code, email, lang, region, mail_state, test, created) VALUES (?,?,?,?,?,?,?,?,?)")
        .run(sid, token, code, email, langOf(b), region, email ? "offen" : "keine E-Mail", test ? 1 : 0, now());
    } else {
      /* a later revision: keep link and code; new address only if nothing was sent yet */
      if (r.mail_state !== "gesendet" && email && email !== r.email)
        db.prepare("UPDATE results SET email = ?, mail_state = 'offen', tries = 0 WHERE sid = ?").run(email, sid);
      db.prepare("UPDATE results SET region = ?, lang = ? WHERE sid = ?").run(region, langOf(b), sid);
    }
    setTimeout(() => processQueue().catch(() => {}), 1500).unref();
    const x = db.prepare("SELECT mail_state FROM results WHERE sid = ?").get(sid);
    return { mail: x.mail_state === "gesendet" ? "sent" : email ? "queued" : "none" };
  }

  /* latest stored revision of a submission (tests included: the respondent sees what was sent) */
  function latestOf(sid) {
    let best = null;
    const m = /^row(\d+)$/.exec(sid);
    const rows = m ? db.prepare("SELECT id, payload, test FROM submissions WHERE id = ?").all(+m[1])
                   : db.prepare("SELECT id, payload, test FROM submissions WHERE instr(payload, ?) > 0 ORDER BY id").all(sid);
    for (const row of rows) {
      let b = null; try { b = JSON.parse(row.payload); } catch (e) { continue; }
      const s = String((b.session && b.session.submissionId) || "row" + row.id);
      if (s !== sid) continue;
      if (!best || (+(b.session && b.session.revision) || 0) >= (+(best.b.session && best.b.session.revision) || 0)) best = { row: row.id, b, test: !!row.test };
    }
    return best;
  }

  /* ---------- result mail ---------- */
  const DIM_NAMES = { PG: ["Politik und Steuerung", "Policy and governance"], TSQ: ["Verkehrssystem", "Transport system quality"],
    IP: ["Infrastruktur", "Infrastructural prerequisites"], SR: ["Gesellschaft", "Societal readiness"] };
  const LEVELS = { de: ["nicht vorhanden", "erste Schritte", "umgesetzt", "weit fortgeschritten"], en: ["none", "emerging", "established", "advanced"] };
  const lvl = v => v < 0.5 ? 0 : v < 1.5 ? 1 : v < 2.5 ? 2 : 3;
  function profileText(b, lang) {
    const a = assessmentOf(b);
    if (!a) return lang === "de" ? "(Profil unvollständig)" : "(profile incomplete)";
    const de = lang === "de";
    const lines = Object.keys(DIM_NAMES).map(d => {
      const v = a.dims[d][0];
      return "- " + DIM_NAMES[d][de ? 0 : 1] + ": " + v.toFixed(2).replace(".", de ? "," : ".") + (de ? " von 3 (" : " of 3 (") + LEVELS[de ? "de" : "en"][lvl(v)] + ")";
    });
    if (a.ko.length) lines.push(de ? "- K.O.-Kriterien mit Stufe 0: " + a.ko.join(", ") : "- K.O. criteria rated 0: " + a.ko.join(", "));
    return lines.join("\n");
  }
  const DEFAULT_TPL = {
    de: { subject: "Ihr Ergebnis im AV-RRI: {Region}",
      body: "Guten Tag,\n\nvielen Dank, dass Sie die AV-RRI-Selbstbewertung für {Region} abgeschlossen haben. Hier ist Ihr Ergebnis.\n\nIhr Readiness-Profil (0 bis 3):\n{Profil}\n\nZusammenfassung auf einer Seite und vollständiges Readiness-Profil (zum Speichern als PDF):\n{Ergebnis}\n\nIhr persönlicher Zugang zur vollständigen Karte mit den Profilen aller teilnehmenden Regionen:\n{Karte}\nZugangscode: {Code}\n\nIhr Profil erscheint auf der Karte, sobald wir die Angaben kurz geprüft haben. Falls wir dazu eine Frage haben, melden wir uns bei Ihnen.\n\nBitte geben Sie Link und Code nur innerhalb Ihrer Organisation weiter.\n\n{Signatur}\n\nHinweise zum Datenschutz: {Datenschutz}" },
    en: { subject: "Your AV-RRI results: {Region}",
      body: "Dear colleague,\n\nthank you for completing the AV-RRI self-assessment for {Region}. Here are your results.\n\nYour readiness profile (0 to 3):\n{Profil}\n\nOne-page summary and full readiness profile (to save as PDF):\n{Ergebnis}\n\nYour personal access to the full map with the profiles of all participating regions:\n{Karte}\nAccess code: {Code}\n\nYour profile appears on the map once we have briefly reviewed the answers. If we have a question about them, we will get in touch.\n\nPlease share the link and code only within your organisation.\n\n{Signatur}\n\nData protection information: {Datenschutz}" }
  };
  function template(lang) {
    const t = db.prepare("SELECT subject, body FROM templates WHERE kind = 'result' AND lang = ? ORDER BY id LIMIT 1").get(lang);
    return t && t.body ? t : DEFAULT_TPL[lang];
  }
  function buildMail(r, b) {
    const s = outreach.settings(), lang = r.lang === "de" ? "de" : "en";
    const base = s.baseUrl;
    const v = { Region: r.region || (lang === "de" ? "Ihre Region" : "your region"), Profil: profileText(b, lang),
      Ergebnis: base + "?report=" + r.token, Karte: base + "map.html?code=" + r.code, Code: r.code,
      Datenschutz: base + "privacy.html" + (lang === "de" ? "#de" : ""), Signatur: lang === "de" ? s.signatureDe : s.signatureEn,
      Anrede: lang === "de" ? "Guten Tag," : "Dear colleague," };
    const t = template(lang);
    const fill = x => String(x || "").replace(/\[\[Gruppe:[^\]]*\]\][\s\S]*?\[\[\/\]\]/g, "").replace(/\{([A-Za-zÄÖÜäöüß]+)\}/g, (m, k) => k in v ? v[k] : m);
    return { subject: (r.test ? "[TEST] " : "") + fill(t.subject).replace(/\s+/g, " ").trim(), text: fill(t.body).replace(/\n{3,}/g, "\n\n").trim() };
  }
  let busy = false;
  async function processQueue(force) {
    if (busy || !outreach) return;
    let ready = false; try { ready = outreach.settings().mailReady; } catch (e) { /* no account */ }
    if (!ready) return;
    busy = true;
    try {
      const hourAgo = new Date(Date.now() - 3600e3).toISOString(), today = now().slice(0, 10);
      const pending = db.prepare("SELECT * FROM results WHERE mail_state = 'offen' OR (mail_state = 'fehler' AND tries < 3) ORDER BY created").all();
      for (const r of pending) {
        if (r.mail_state === "fehler" && !force && Date.now() - Date.parse(r.mail_at || 0) < 10 * 60e3) continue;
        if (db.prepare("SELECT COUNT(*) AS n FROM results WHERE mail_state = 'gesendet' AND mail_at > ?").get(hourAgo).n >= 30) break;
        if (db.prepare("SELECT COUNT(*) AS n FROM results WHERE email = ? AND mail_state = 'gesendet' AND substr(mail_at,1,10) = ?").get(r.email, today).n >= 3) {
          db.prepare("UPDATE results SET mail_state = 'fehler', mail_error = ?, mail_at = ?, tries = 3 WHERE sid = ?").run("mehr als 3 Ergebnismails an diese Adresse heute", now(), r.sid); continue;
        }
        const last = latestOf(r.sid);
        if (!last) continue;
        try {
          const m = buildMail(r, last.b);
          await outreach.sendMail({ to: r.email, subject: m.subject, text: m.text, kind: "result", note: "Ergebnismail mit Link und Zugangscode " + r.code });
          db.prepare("UPDATE results SET mail_state = 'gesendet', mail_at = ?, mail_error = NULL WHERE sid = ?").run(now(), r.sid);
          console.log(now() + " result mail sent for " + r.sid);
        } catch (e) {
          db.prepare("UPDATE results SET mail_state = 'fehler', mail_error = ?, mail_at = ?, tries = tries + 1 WHERE sid = ?").run(String(e.message).slice(0, 300), now(), r.sid);
          console.log(now() + " result mail failed for " + r.sid + ": " + e.message);
        }
      }
    } finally { busy = false; }
  }
  setInterval(() => processQueue().catch(() => {}), 60e3).unref();

  /* ---------- pages and data for the public side ---------- */
  function serveFile(res, file, type, extra) {
    let body; try { body = fs.readFileSync(file); } catch (e) { res.writeHead(404); return res.end(); }
    res.writeHead(200, Object.assign({ "Content-Type": type, "Cache-Control": "private, no-cache", "X-Content-Type-Options": "nosniff" }, extra || {}));
    res.end(body);
  }
  const redirect = (res, to, cookie, code) => { res.writeHead(code || 302, Object.assign({ Location: to, "Cache-Control": "no-store" }, cookie ? { "Set-Cookie": cookie } : {})); res.end(); };

  /* points for the public preview: name, country and position only */
  function points() {
    return JSON.stringify({ generated: now(), regions: analyse().regions.map(g => ({ name: g.name, country: g.country, nuts: g.nuts, lat: g.lat, lon: g.lon, key: g.key })) });
  }

  function hasAccess(req, isAdmin) {
    if (isAdmin && isAdmin(req)) return true;
    const c = cookieOf(req);
    return !!(c && validCode(c));
  }

  /* returns true when the request was answered here */
  function handle(req, res, url, h) {
    const p = BASE && url.pathname.startsWith(BASE + "/") ? url.pathname.slice(BASE.length) : url.pathname;
    const ip = clientIp(req);
    const GET = req.method === "GET" || req.method === "HEAD";

    if (GET && (p === "/map.html" || p === "/map")) {
      const code = url.searchParams.get("code");
      if (code != null) {
        if (tooMany(ip)) return redirect(res, "map.html?err=2"), true;
        const r = validCode(code);
        if (!r) { wrong(ip); return redirect(res, "map.html?err=1"), true; }
        return redirect(res, "map.html", setCookie(req, r.code, 365 * 86400)), true;
      }
      if (hasAccess(req, h.isAdmin)) return serveFile(res, path.join(PRIV, "map.html"), "text/html; charset=utf-8"), true;
      return serveFile(res, path.join(PUB, "map_public.html"), "text/html; charset=utf-8"), true;
    }
    if (req.method === "POST" && p === "/map-access") {
      let body = "";
      req.on("data", c => { body += c; if (body.length > 2000) req.destroy(); });
      req.on("end", () => {
        if (tooMany(ip)) return redirect(res, "map.html?err=2", null, 303);
        const code = new URLSearchParams(body).get("code");
        const r = validCode(code);
        if (!r) { wrong(ip); return redirect(res, "map.html?err=1", null, 303); }
        redirect(res, "map.html", setCookie(req, r.code, 365 * 86400), 303);
      });
      return true;
    }
    if (GET && p === "/map-logout") return redirect(res, "map.html", setCookie(req, "", 0)), true;
    if (GET && p === "/regions.json") {
      if (!hasAccess(req, h.isAdmin)) { res.writeHead(401, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end('{"error":"access code required"}'); return true; }
      let body; try { body = h.mapData(); } catch (e) { console.error("regions.json:", e); res.writeHead(500); res.end(); return true; }
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "private, max-age=60" });
      res.end(req.method === "HEAD" ? undefined : body);
      return true;
    }
    if (GET && p === "/points.json") {
      let body; try { body = points(); } catch (e) { console.error("points.json:", e); res.writeHead(500); res.end(); return true; }
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "max-age=60" });
      res.end(req.method === "HEAD" ? undefined : body);
      return true;
    }
    if (GET && p === "/report.json") {
      const t = String(url.searchParams.get("t") || "");
      const send = (code, obj) => { res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" }); res.end(JSON.stringify(obj)); };
      if (lookLimited(ip)) return send(429, { error: "too many requests" }), true;
      const r = /^[A-Za-z0-9_-]{20,30}$/.test(t) ? db.prepare("SELECT * FROM results WHERE token = ?").get(t) : null;
      const last = r && latestOf(r.sid);
      if (!last) return send(404, { error: "not found" }), true;
      const b = last.b, rv = db.prepare("SELECT state, approved_row FROM reviews WHERE sid = ?").get(r.sid) || {};
      send(200, { region: b.region || {}, respondent: { roles: (b.respondent && b.respondent.roles) || "" },
        session: { started: b.session && b.session.started, completed: b.session && b.session.completed },
        consent: b.consent || null, responses: b.responses || {}, onMap: rv.state === "freigegeben" && !!rv.approved_row, test: last.test });
      return true;
    }
    return false;
  }

  /* ---------- console ---------- */
  function resultsOf() { return new Map(db.prepare("SELECT r.*, a.uses, a.last_used, a.revoked FROM results r LEFT JOIN map_access a ON a.code = r.code").all().map(r => [r.sid, r])); }
  function codes() { return db.prepare("SELECT * FROM map_access ORDER BY created DESC").all(); }
  function revokeOf(sid, on) { db.prepare("UPDATE map_access SET revoked = ? WHERE sid = ?").run(on ? 1 : 0, sid); }
  function setRevoked(code, on) { db.prepare("UPDATE map_access SET revoked = ? WHERE code = ?").run(on ? 1 : 0, normCode(code)); }
  async function resend(sid) {
    const r = db.prepare("SELECT * FROM results WHERE sid = ?").get(sid);
    if (!r) throw new Error("Für diese Abgabe gibt es noch keinen Ergebnislink");
    if (!validMail(r.email)) throw new Error("Keine gültige E-Mail-Adresse in der Abgabe");
    if (!outreach || !outreach.settings().mailReady) throw new Error("Kein Mailkonto eingerichtet (Einstellungen > Mailkonto)");
    db.prepare("UPDATE results SET mail_state = 'offen', tries = 0, mail_error = NULL WHERE sid = ?").run(sid);
    await processQueue(true);
    return db.prepare("SELECT mail_state, mail_error FROM results WHERE sid = ?").get(sid);
  }
  /* for submissions stored before this module existed: create link and code, no mail */
  function backfill(rows) {
    let n = 0;
    for (const r of rows) {
      if (!r.b || db.prepare("SELECT 1 FROM results WHERE sid = ?").get(r.sid)) continue;
      const email = validMail(r.b.respondent && r.b.respondent.email) ? String(r.b.respondent.email).trim() : "";
      const code = newCode(r.sid, email, "Abgabe " + String((r.b.region && r.b.region.name) || "") + " (vor der Umstellung)", "Übernahme");
      db.prepare("INSERT INTO results (sid, token, code, email, lang, region, mail_state, test, created) VALUES (?,?,?,?,?,?,?,?,?)")
        .run(r.sid, crypto.randomBytes(16).toString("base64url"), code, email, langOf(r.b), String((r.b.region && r.b.region.name) || ""), email ? "nicht gesendet (vor der Umstellung)" : "keine E-Mail", r.test ? 1 : 0, now());
      n++;
    }
    return n;
  }

  return { handle, onSubmission, attachOutreach: o => { outreach = o; processQueue().catch(() => {}); },
           resultsOf, codes, newCode, revokeOf, setRevoked, resend, backfill, normCode, buildMail, latestOf, processQueue };
};
