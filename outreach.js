/* AV-RRI admin console (developed in SMARTAUTO), outreach module: contact list, invitation
   templates, drafts, contact history and the link between invitations and
   submissions. Mounted by admin.js under /admin/api/outreach/…, so every
   request here is already logged in.

   Tables (created on first start, nothing else in the database changes):
     contacts   one row per contact (region, mailbox, salutation, groups,
                personal token for the assessment link ?inv=…)
     events     history per contact: invitation, reminder, reply, call,
                contact form, note, bounce, status change
     templates  editable mail templates (invitation, reminder, …) per language
     outreach_settings  sender, signature, deadline, reminder interval, …

   Sending: with a mail account entered in the console (Einstellungen >
   Mailkonto) the server sends each mail itself over SMTP and logs it; replies
   are collected over IMAP every 10 minutes (only mails from known contacts,
   answers to our own messages and bounces are kept). Without an account the
   console opens each mail in Outlook on the web and logs it on request.

   Submissions are linked to contacts by (1) the personal token the tool
   sends back in session.invite, (2) the respondent's e-mail address,
   (3) a manual link set in the console. */
const crypto = require("node:crypto");
const mailer = require("./mailer.js");

module.exports = function (ctx) {
  const { db, analyse } = ctx;

  db.exec(`
    CREATE TABLE IF NOT EXISTS contacts (
      id INTEGER PRIMARY KEY AUTOINCREMENT, token TEXT UNIQUE,
      region TEXT, country TEXT, email TEXT, mailbox TEXT, status TEXT, av TEXT,
      institution TEXT, role TEXT, lang TEXT, wave TEXT, level TEXT, area TEXT,
      hint TEXT, page TEXT, source TEXT,
      gender TEXT, title TEXT, first_name TEXT, last_name TEXT, salutation TEXT,
      groups TEXT, optout INTEGER DEFAULT 0, links TEXT, created TEXT, updated TEXT);
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, contact_id INTEGER, at TEXT, kind TEXT,
      template_id INTEGER, template_name TEXT, template_version INTEGER,
      subject TEXT, body TEXT, note TEXT, created TEXT);
    CREATE INDEX IF NOT EXISTS events_contact ON events (contact_id);
    CREATE TABLE IF NOT EXISTS templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, kind TEXT, lang TEXT,
      subject TEXT, body TEXT, version INTEGER, updated TEXT);
    CREATE TABLE IF NOT EXISTS outreach_settings (key TEXT PRIMARY KEY, value TEXT);
  `);
  if (!db.prepare("PRAGMA table_info(events)").all().some(c => c.name === "msgid")) db.exec("ALTER TABLE events ADD COLUMN msgid TEXT");

  const STATUS = ["Offen", "Angeschrieben", "Erinnert", "Zugesagt", "Ausgefüllt", "Abgesagt", "Unzustellbar"];
  const OUTK = ["invite", "reminder", "partner", "multiplier", "other"];
  const TEXT_FIELDS = ["region", "country", "email", "mailbox", "status", "av", "institution", "role", "lang", "wave", "level",
    "area", "hint", "page", "source", "gender", "title", "first_name", "last_name", "salutation", "groups"];
  const now = () => new Date().toISOString();
  const clip = (v, n) => v == null ? "" : String(v).trim().slice(0, n || 2000);
  const token = () => crypto.randomBytes(6).toString("base64url");
  const validMail = m => /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]{2,}$/.test(String(m || ""));

  /* ---------- settings ---------- */
  const DEFAULTS = {
    fromName: "Adrian Fleschner, AV-RRI",
    fromAddress: "av-readiness@ovgu.de",
    baseUrl: "https://imiq-public.et.uni-magdeburg.de/av-readiness/",
    deadlineDe: "31. Januar 2027",
    deadlineEn: "31 January 2027",
    reminderDays: 14,
    maxReminders: 1,
    dailyLimit: 50,
    staticCountries: ["Portugal", "Germany", "Italy", "Ireland", "Hungary", "Bosnia and Herzegovina"],
    signatureDe: "Mit freundlichen Grüßen\nAdrian Fleschner\nOtto-von-Guericke-Universität Magdeburg, [Institut]\nAutomated Vehicle Regional Readiness Index (AV-RRI)\nav-readiness@ovgu.de, [Telefon]",
    signatureEn: "Kind regards\nAdrian Fleschner\nOtto von Guericke University Magdeburg, [Institut]\nAutomated Vehicle Regional Readiness Index (AV-RRI)\nav-readiness@ovgu.de, [Telefon]",
    /* mail account (password is stored separately and encrypted) */
    mailHost: "mail.ovgu.de", mailPort: 587, mailSecurity: "starttls", mailUser: "",
    imapHost: "exchange.ovgu.de", imapPort: 993, imapSecurity: "tls", pauseSec: 8
  };
  function settings() {
    const s = Object.assign({}, DEFAULTS);
    for (const r of db.prepare("SELECT key, value FROM outreach_settings").all()) {
      try { if (r.key in DEFAULTS) s[r.key] = JSON.parse(r.value); } catch (e) { /* keep default */ }
    }
    const pw = db.prepare("SELECT value FROM outreach_settings WHERE key = 'mailPass'").get();
    s.mailPassSet = !!(pw && pw.value);
    s.mailReady = !!(s.mailPassSet && s.mailUser && s.mailHost && (s.fromAddress || /@/.test(s.mailUser)));
    const st = db.prepare("SELECT value FROM outreach_settings WHERE key = 'imapState'").get();
    try { s.imapState = st ? JSON.parse(st.value) : null; } catch (e) { s.imapState = null; }
    s.sendJob = job ? { running: job.running, done: job.done, total: job.total, errors: job.errors, kind: job.kind, started: job.started } : null;
    return s;
  }
  const putSetting = db.prepare("INSERT INTO outreach_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
  function saveSettings(body) {
    for (const k of Object.keys(DEFAULTS)) {
      if (!(k in body)) continue;
      let v = body[k];
      if (typeof DEFAULTS[k] === "number") { v = Math.round(+v); if (!(v >= 0 && v <= 65535)) throw new Error("Zahl ungültig: " + k); }
      else if (Array.isArray(DEFAULTS[k])) v = (Array.isArray(v) ? v : String(v).split(",")).map(x => clip(x, 80)).filter(Boolean).slice(0, 60);
      else v = clip(v, 3000);
      if (k === "fromAddress" && v && !validMail(v)) throw new Error("Absenderadresse ungültig");
      if (k === "baseUrl" && !/^https:\/\/[^\s"<>]+\/$/.test(v) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/$/.test(v)) throw new Error("Link muss mit https:// beginnen und mit / enden (für den lokalen Test auch http://localhost:3999/)");
      if ((k === "mailHost" || k === "imapHost") && v && !/^[A-Za-z0-9.-]+$/.test(v)) throw new Error("Servername ungültig");
      if ((k === "mailSecurity" || k === "imapSecurity") && !["starttls", "tls"].includes(v)) throw new Error("Verschlüsselung ungültig");
      putSetting.run(k, JSON.stringify(v));
    }
  }

  /* ---------- templates (seeded once from the invitation doc) ---------- */
  const SEED = [
    { name: "Einladung Deutsch", kind: "invite", lang: "de",
      subject: "Wie bereit ist {Region} für automatisierte Shuttles im ÖPNV? Kostenlose Selbstbewertung, 60 bis 90 Minuten",
      body: "{Anrede}\n\nautomatisierte Shuttles kommen aus den Pilotprojekten in den regulären ÖPNV, und gerade ländliche Regionen stehen dabei vor eigenen Fragen: Finanzierung, Leitstelle, geeignete Strecken, Akzeptanz. Im Interreg-Europe-Projekt SMARTAUTO hat die Otto-von-Guericke-Universität Magdeburg den Automated Vehicle Regional Readiness Index (AV-RRI) entwickelt, eine Selbstbewertung, die zeigt, wo eine Region steht und wo sie ansetzen kann.\n\n[[Gruppe: Modellregion]]Die Ergebnisse können zugleich als Ausgangspunkt für die Modellregion autonomes Fahren in Sachsen-Anhalt dienen.\n\n[[/]]Wir laden {Region} herzlich ein mitzumachen. Die Bewertung ist kostenlos, läuft online und dauert 60 bis 90 Minuten, am besten gemeinsam mit Kolleginnen und Kollegen oder in einem kurzen Workshop. Der Stand wird gespeichert, Sie können also jederzeit unterbrechen. Das Werkzeug ist auf Englisch.\n\nSie erhalten direkt im Anschluss:\n- ein Readiness-Profil in vier Dimensionen: Politik und Steuerung, Verkehrssystem, Infrastruktur, Gesellschaft\n- eine Zusammenfassung auf einer Seite mit den größten Lücken und dem nächsten Schritt für jede\n- einen Platz auf der Europakarte der teilnehmenden Regionen, neben anderen, die an denselben Fragen arbeiten\n\nZur Selbstbewertung: {Link}\nKarte der teilnehmenden Regionen: {Karte}\n\nWir freuen uns über Ihre Bewertung bis zum {Frist}. Wenn in Ihrem Haus oder Ihrer Region jemand anderes für die ÖPNV-Planung zuständig ist, leiten Sie diese Nachricht bitte weiter. Bitte füllen Sie je Gebiet eine Bewertung aus: Nimmt in Ihrem Gebiet noch eine andere Stelle teil, gern gemeinsam.\n\nDie Ergebnisse werden mit dem Namen der Region veröffentlicht und auf der Karte gezeigt. Dem stimmen Sie auf der ersten Seite zu, bevor Sie beginnen.\n\nBei Fragen helfe ich gern per Mail oder Telefon.\n\n{Signatur}\n\nWenn Sie keine weiteren E-Mails von uns erhalten möchten, genügt eine kurze Antwort. Hinweise zum Datenschutz: {Datenschutz}" },
    { name: "Invitation English", kind: "invite", lang: "en",
      subject: "How ready is {Region} for automated public transport? Free self-assessment, 60 to 90 minutes",
      body: "{Anrede}\n\nautomated shuttles are moving from pilot sites into regular public transport, and rural regions face their own questions: funding, operations control, suitable routes, public acceptance. Within the Interreg Europe project SMARTAUTO, Otto von Guericke University Magdeburg (Germany) has developed the Automated Vehicle Regional Readiness Index (AV-RRI), a self-assessment that shows where a region stands and where to start.\n\nWe would like to invite {Region} to take part. The assessment is free, online and takes 60 to 90 minutes, ideally together with colleagues or in a short workshop. Your progress is saved, so you can pause at any time.\n\nWhat you get right away:\n- a readiness profile across four dimensions: policy and governance, the transport system, infrastructure and society\n- a one-page summary with your biggest gaps and the next step for each\n- a place on the European map of participating regions, next to others working on the same questions\n\nStart the assessment: {Link}\nMap of participating regions: {Karte}\n\nWe would be glad to receive your assessment by {Frist}. If someone else in your organisation or region is responsible for planning public transport, I would be grateful if you could forward this message. Please submit one assessment per area: if another body in your area takes part as well, fill it in together.\n\nThe results are published with the name of the region and shown on the map. You agree to this on the first page before you start.\n\nIf you have any questions, I am happy to help by e-mail or phone.\n\n{Signatur}\n\nIf you do not wish to receive further e-mails from us, a short reply is enough. Data protection information: {Datenschutz}" },
    { name: "Erinnerung Deutsch", kind: "reminder", lang: "de",
      subject: "AW: Wie bereit ist {Region} für automatisierte Shuttles im ÖPNV?",
      body: "{Anrede}\n\nkurz zur Erinnerung an unsere Einladung vom {Eingeladen}. Die Selbstbewertung dauert 60 bis 90 Minuten und liefert {Region} sofort das Readiness-Profil und eine Zusammenfassung der größten Lücken: {Link}\n\nBisher haben {AnzahlRegionen} Regionen aus {AnzahlLaender} Ländern teilgenommen. Wir würden {Region} gern bis zum {Frist} dazunehmen. Falls Sie nicht die richtige Stelle sind, hilft uns ein kurzer Hinweis, an wen wir uns wenden können.\n\n{Signatur}\n\nWenn Sie keine weiteren E-Mails von uns erhalten möchten, genügt eine kurze Antwort. Hinweise zum Datenschutz: {Datenschutz}" },
    { name: "Reminder English", kind: "reminder", lang: "en",
      subject: "Re: How ready is {Region} for automated public transport?",
      body: "{Anrede}\n\na short reminder of our invitation of {Eingeladen}. The self-assessment takes 60 to 90 minutes and gives {Region} its readiness profile and a one-page summary of the biggest gaps right away: {Link}\n\n{AnzahlRegionen} regions from {AnzahlLaender} countries have taken part so far. We would be glad to add {Region} by {Frist}. If this is not the right address, a short note on whom to contact would help us a lot.\n\n{Signatur}\n\nIf you do not wish to receive further e-mails from us, a short reply is enough. Data protection information: {Datenschutz}" },
    { name: "Partner: bitte weiterleiten", kind: "partner", lang: "en",
      subject: "AV-RRI: could you forward the invitation in your network?",
      body: "{Anrede}\n\nthank you again for taking part in the first round of the readiness assessment, now called the Automated Vehicle Regional Readiness Index (AV-RRI). The tool is now open to regions across Europe, and we would like to reach as many rural regions as possible by the end of January 2027 for a European comparison that we plan to publish in 2027.\n\nCould you forward the invitation below to regions and public transport authorities in {Land} that you work with? A personal line from you makes a big difference. If you prefer, send me names and addresses, and I will write to them myself and mention you.\n\n{Region} is also welcome to repeat its own assessment. The map then shows how the profile develops over time.\n\n{Signatur}\n\nIf you do not wish to receive further e-mails from us, a short reply is enough. Data protection information: {Datenschutz}\n\n----------\n\nInvitation: How ready is your region for automated public transport?\n\nDear colleagues,\n\nwithin the Interreg Europe project SMARTAUTO, Otto von Guericke University Magdeburg (Germany) invites regions across Europe to the Automated Vehicle Regional Readiness Index (AV-RRI), a free online self-assessment of their readiness for automated shuttles in rural public transport. It takes 60 to 90 minutes, ideally together with colleagues, and gives you right away a readiness profile in four dimensions, a one-page summary of your biggest gaps and a place on the European map of participating regions.\n\nStart the assessment: {Link}\nMap of participating regions: {Karte}\n\nPlease take part by {Frist}. Questions: av-readiness@ovgu.de" },
    { name: "Multiplikator English", kind: "multiplier", lang: "en",
      subject: "Request: sharing the AV-RRI, a free readiness self-assessment for automated public transport, with your members",
      body: "{Anrede}\n\nwithin the Interreg Europe project SMARTAUTO, Otto von Guericke University Magdeburg (Germany) has developed the Automated Vehicle Regional Readiness Index (AV-RRI), a self-assessment for regions that plan automated shuttles in rural public transport. It takes 60 to 90 minutes and gives each region a readiness profile in four dimensions, a one-page summary of its biggest gaps and a place on a European map of participating regions.\n\nAs {Institution} brings together [regions / public transport authorities / pilot sites], we would be very grateful if you could share the invitation with your members, for example in your newsletter. A short text is below; I am happy to adapt it or send more information.\n\n{Signatur}\n\nIf you do not wish to receive further e-mails from us, a short reply is enough. Data protection information: {Datenschutz}\n\nShort text for members: How ready is your region for automated public transport? The Automated Vehicle Regional Readiness Index (AV-RRI), a free online self-assessment from the Interreg Europe project SMARTAUTO, shows where your region stands in policy, the transport system, infrastructure and society, and where to start. 60 to 90 minutes, results right away, your region on the European map. {Link} (until {Frist})" },
    { name: "Multiplikator Deutsch", kind: "multiplier", lang: "de",
      subject: "Bitte um Weitergabe: AV-RRI, kostenlose Selbstbewertung zur Bereitschaft für automatisierte Shuttles im ÖPNV",
      body: "{Anrede}\n\nim Interreg-Europe-Projekt SMARTAUTO hat die Otto-von-Guericke-Universität Magdeburg den Automated Vehicle Regional Readiness Index (AV-RRI) entwickelt, eine Selbstbewertung für Regionen, die automatisierte Shuttles im ländlichen ÖPNV planen. Sie dauert 60 bis 90 Minuten und liefert jeder Region ein Readiness-Profil in vier Dimensionen, eine Zusammenfassung der größten Lücken auf einer Seite und einen Platz auf einer Europakarte der teilnehmenden Regionen.\n\nDa {Institution} [die Landkreise / die Verkehrsunternehmen / die Testumgebungen] vertritt, wären wir sehr dankbar, wenn Sie die Einladung an Ihre Mitglieder weitergeben, etwa im Rundschreiben oder Newsletter. Einen Kurztext finden Sie unten; ich passe ihn gern an.\n\n{Signatur}\n\nWenn Sie keine weiteren E-Mails von uns erhalten möchten, genügt eine kurze Antwort. Hinweise zum Datenschutz: {Datenschutz}\n\nKurztext für Mitglieder: Wie bereit ist Ihre Region für automatisierte Shuttles im ÖPNV? Der Automated Vehicle Regional Readiness Index (AV-RRI), eine kostenlose Online-Selbstbewertung aus dem Interreg-Europe-Projekt SMARTAUTO, zeigt, wo Ihre Region bei Politik, Verkehrssystem, Infrastruktur und Gesellschaft steht und wo sie ansetzen kann. 60 bis 90 Minuten, Ergebnis sofort, Ihre Region auf der Europakarte. {Link} (bis {Frist})" }
  ];
  const RESULT_SEED = [
    { name: "Ergebnismail Deutsch", kind: "result", lang: "de",
      subject: "Ihr Ergebnis im AV-RRI: {Region}",
      body: "Guten Tag,\n\nvielen Dank, dass Sie die AV-RRI-Selbstbewertung für {Region} abgeschlossen haben. Hier ist Ihr Ergebnis.\n\nIhr Readiness-Profil (0 bis 3):\n{Profil}\n\nZusammenfassung auf einer Seite und vollständiges Readiness-Profil (zum Speichern als PDF):\n{Ergebnis}\n\nIhr persönlicher Zugang zur vollständigen Karte mit den Profilen aller teilnehmenden Regionen:\n{Karte}\nZugangscode: {Code}\n\nIhr Profil erscheint auf der Karte, sobald wir die Angaben kurz geprüft haben. Falls wir dazu eine Frage haben, melden wir uns bei Ihnen.\n\nBitte geben Sie Link und Code nur innerhalb Ihrer Organisation weiter.\n\n{Signatur}\n\nHinweise zum Datenschutz: {Datenschutz}" },
    { name: "Result mail English", kind: "result", lang: "en",
      subject: "Your AV-RRI results: {Region}",
      body: "Dear colleague,\n\nthank you for completing the AV-RRI self-assessment for {Region}. Here are your results.\n\nYour readiness profile (0 to 3):\n{Profil}\n\nOne-page summary and full readiness profile (to save as PDF):\n{Ergebnis}\n\nYour personal access to the full map with the profiles of all participating regions:\n{Karte}\nAccess code: {Code}\n\nYour profile appears on the map once we have briefly reviewed the answers. If we have a question about them, we will get in touch.\n\nPlease share the link and code only within your organisation.\n\n{Signatur}\n\nData protection information: {Datenschutz}" }
  ];
  if (!db.prepare("SELECT COUNT(*) AS n FROM templates").get().n) {
    const ins = db.prepare("INSERT INTO templates (name, kind, lang, subject, body, version, updated) VALUES (?,?,?,?,?,1,?)");
    for (const t of SEED) ins.run(t.name, t.kind, t.lang, t.subject, t.body, now());
  }
  /* result mail after a submission (sent by access.js), added once */
  if (!db.prepare("SELECT COUNT(*) AS n FROM templates WHERE kind = 'result'").get().n) {
    const ins = db.prepare("INSERT INTO templates (name, kind, lang, subject, body, version, updated) VALUES (?,?,?,?,?,1,?)");
    for (const t of RESULT_SEED) ins.run(t.name, t.kind, t.lang, t.subject, t.body, now());
  }
  /* one-time rename "SMARTAUTO readiness assessment" -> AV-RRI (Dec 2026):
     templates and settings stored before the rename still carry the old name,
     the old link /smartauto/ and the old contact address. Only these passages
     are replaced; everything else in edited templates stays as it is. The
     sender address moves to av-readiness@ovgu.de; the login (mailUser) stays. */
  if (!db.prepare("SELECT 1 FROM outreach_settings WHERE key = 'renamedAvRri'").get()) {
    const REN = [["Im Interreg-Europe-Projekt SMARTAUTO hat die Otto-von-Guericke-Universität Magdeburg eine Selbstbewertung entwickelt, die zeigt,", "Im Interreg-Europe-Projekt SMARTAUTO hat die Otto-von-Guericke-Universität Magdeburg den Automated Vehicle Regional Readiness Index (AV-RRI) entwickelt, eine Selbstbewertung, die zeigt,"], ["Otto von Guericke University Magdeburg (Germany) has developed a self-assessment that shows", "Otto von Guericke University Magdeburg (Germany) has developed the Automated Vehicle Regional Readiness Index (AV-RRI), a self-assessment that shows"], ["SMARTAUTO readiness assessment: could you forward the invitation in your network?", "AV-RRI: could you forward the invitation in your network?"], ["thank you again for taking part in the first round of the readiness assessment. The tool is now open", "thank you again for taking part in the first round of the readiness assessment, now called the Automated Vehicle Regional Readiness Index (AV-RRI). The tool is now open"], ["invites regions across Europe to a free online self-assessment of their readiness", "invites regions across Europe to the Automated Vehicle Regional Readiness Index (AV-RRI), a free online self-assessment of their readiness"], ["Otto von Guericke University Magdeburg (Germany) has developed a self-assessment for regions", "Otto von Guericke University Magdeburg (Germany) has developed the Automated Vehicle Regional Readiness Index (AV-RRI), a self-assessment for regions"], ["A free online self-assessment from the Interreg Europe project SMARTAUTO shows", "The Automated Vehicle Regional Readiness Index (AV-RRI), a free online self-assessment from the Interreg Europe project SMARTAUTO, shows"], ["Request: sharing a free readiness self-assessment for automated public transport with your members", "Request: sharing the AV-RRI, a free readiness self-assessment for automated public transport, with your members"], ["hat die Otto-von-Guericke-Universität Magdeburg eine Selbstbewertung für Regionen entwickelt, die", "hat die Otto-von-Guericke-Universität Magdeburg den Automated Vehicle Regional Readiness Index (AV-RRI) entwickelt, eine Selbstbewertung für Regionen, die"], ["Eine kostenlose Online-Selbstbewertung aus dem Interreg-Europe-Projekt SMARTAUTO zeigt", "Der Automated Vehicle Regional Readiness Index (AV-RRI), eine kostenlose Online-Selbstbewertung aus dem Interreg-Europe-Projekt SMARTAUTO, zeigt"], ["Bitte um Weitergabe: kostenlose Selbstbewertung zur Bereitschaft", "Bitte um Weitergabe: AV-RRI, kostenlose Selbstbewertung zur Bereitschaft"], ["Ihr Ergebnis der SMARTAUTO-Readiness-Bewertung: {Region}", "Ihr Ergebnis im AV-RRI: {Region}"], ["Your SMARTAUTO readiness results: {Region}", "Your AV-RRI results: {Region}"], ["dass Sie die Readiness-Bewertung für {Region} abgeschlossen haben", "dass Sie die AV-RRI-Selbstbewertung für {Region} abgeschlossen haben"], ["thank you for completing the readiness assessment for {Region}", "thank you for completing the AV-RRI self-assessment for {Region}"], ["SMARTAUTO-Readiness-Bewertung", "AV-RRI-Selbstbewertung"], ["SMARTAUTO readiness assessment", "AV-RRI self-assessment"], ["imiq-public.et.uni-magdeburg.de/smartauto/", "imiq-public.et.uni-magdeburg.de/av-readiness/"], ["adrian.fleschner@ovgu.de", "av-readiness@ovgu.de"]];
    const SET_REN = { fromAddress: [["adrian.fleschner@ovgu.de", "av-readiness@ovgu.de"]], fromName: [["SMARTAUTO", "AV-RRI"]], baseUrl: [["/smartauto/", "/av-readiness/"]], signatureDe: [["\nSMARTAUTO, Interreg Europe\n", "\nAutomated Vehicle Regional Readiness Index (AV-RRI)\n"], ["adrian.fleschner@ovgu.de", "av-readiness@ovgu.de"]], signatureEn: [["\nSMARTAUTO, Interreg Europe\n", "\nAutomated Vehicle Regional Readiness Index (AV-RRI)\n"], ["adrian.fleschner@ovgu.de", "av-readiness@ovgu.de"]] };
    const fix = (s, list) => { let t = String(s == null ? "" : s); for (const [a, b] of list) t = t.split(a).join(b); return t; };
    let nt = 0, ns = 0;
    for (const t of db.prepare("SELECT * FROM templates").all()) {
      const subject = fix(t.subject, REN), body = fix(t.body, REN);
      if (subject !== (t.subject || "") || body !== (t.body || "")) {
        db.prepare("UPDATE templates SET subject = ?, body = ?, version = ?, updated = ? WHERE id = ?").run(subject, body, (t.version || 1) + 1, now(), t.id);
        nt++;
      }
    }
    for (const k of Object.keys(SET_REN)) {
      const row = db.prepare("SELECT value FROM outreach_settings WHERE key = ?").get(k);
      if (!row) continue;
      let v; try { v = JSON.parse(row.value); } catch (e) { continue; }
      if (typeof v !== "string") continue;
      const nv = fix(v, SET_REN[k]);
      if (nv !== v) { putSetting.run(k, JSON.stringify(nv)); ns++; }
    }
    putSetting.run("renamedAvRri", JSON.stringify(now()));
    console.log("outreach: renamed to AV-RRI in " + nt + " templates and " + ns + " settings");
  }
  function saveTemplate(b) {
    const name = clip(b.name, 120), kind = String(b.kind || ""), lang = String(b.lang || "");
    if (!name) throw new Error("Name fehlt");
    if (!["invite", "reminder", "partner", "multiplier", "other", "result"].includes(kind)) throw new Error("Art ungültig");
    if (!["de", "en"].includes(lang)) throw new Error("Sprache ungültig");
    const subject = clip(b.subject, 400), body = clip(b.body, 20000);
    if (b.id) {
      const old = db.prepare("SELECT * FROM templates WHERE id = ?").get(+b.id);
      if (!old) throw new Error("Vorlage nicht gefunden");
      const changed = old.subject !== subject || old.body !== body;
      db.prepare("UPDATE templates SET name = ?, kind = ?, lang = ?, subject = ?, body = ?, version = ?, updated = ? WHERE id = ?")
        .run(name, kind, lang, subject, body, old.version + (changed ? 1 : 0), now(), +b.id);
      return +b.id;
    }
    return Number(db.prepare("INSERT INTO templates (name, kind, lang, subject, body, version, updated) VALUES (?,?,?,?,?,1,?)")
      .run(name, kind, lang, subject, body, now()).lastInsertRowid);
  }

  /* ---------- contacts ---------- */
  function cleanContact(b) {
    const c = {};
    for (const f of TEXT_FIELDS) if (f in b) c[f] = clip(b[f], f === "hint" ? 4000 : 600);
    if ("email" in c) {
      c.email = c.email.replace(/^mailto:/i, "");
      if (c.email && !validMail(c.email)) throw new Error("E-Mail-Adresse ungültig: " + c.email);
    }
    if ("status" in c && c.status && !STATUS.includes(c.status)) throw new Error("Status ungültig");
    if ("groups" in c) c.groups = [...new Set(c.groups.split(/[,;]/).map(g => g.trim()).filter(Boolean))].join(", ");
    if ("lang" in c) c.lang = c.lang.toUpperCase().slice(0, 5);
    if ("gender" in c && !["", "Frau", "Herr", "neutral"].includes(c.gender)) c.gender = "";
    if ("optout" in b) c.optout = b.optout ? 1 : 0;
    return c;
  }
  function insertContact(c) {
    const cols = Object.keys(c);
    const r = db.prepare("INSERT INTO contacts (" + cols.concat(["token", "created", "updated"]).join(", ") + ") VALUES (" +
      cols.concat(["t", "c", "u"]).map(() => "?").join(", ") + ")").run(...cols.map(k => c[k]), token(), now(), now());
    return Number(r.lastInsertRowid);
  }
  function updateContact(id, c) {
    const cols = Object.keys(c);
    if (!cols.length) return;
    db.prepare("UPDATE contacts SET " + cols.map(k => k + " = ?").join(", ") + ", updated = ? WHERE id = ?").run(...cols.map(k => c[k]), now(), id);
  }
  const addEvent = (cid, kind, o) => db.prepare("INSERT INTO events (contact_id, at, kind, template_id, template_name, template_version, subject, body, note, created) VALUES (?,?,?,?,?,?,?,?,?,?)")
    .run(cid, o.at || now(), kind, o.templateId || null, o.templateName || null, o.templateVersion || null, o.subject || null, o.body || null, o.note || null, now());

  /* import: rows from a CSV the console parsed (German or English headers) */
  const HEAD = {
    region: ["region"], country: ["land", "country"], email: ["e-mail", "email", "mail"], mailbox: ["postfach", "mailbox"],
    status: ["status"], av: ["av-bezug", "av"], institution: ["institution"], role: ["stelle", "stelle/funktion", "role", "funktion"],
    lang: ["sprache", "language", "lang"], wave: ["welle", "wave"], level: ["ebene", "level"], area: ["gebiet", "cluster", "area"],
    hint: ["hinweis", "note", "notes"], page: ["kontaktseite", "contact page", "page"], source: ["quelle", "source"],
    gender: ["anrede", "gender"], title: ["titel", "title"], first_name: ["vorname", "first name"], last_name: ["nachname", "last name"],
    salutation: ["anredezeile", "salutation"], groups: ["gruppen", "gruppe", "groups"],
    person: ["ansprechperson", "person", "name"]
  };
  function mapRow(r) {
    const c = {};
    const keys = Object.keys(r);
    for (const [f, names] of Object.entries(HEAD)) {
      const k = keys.find(k => names.includes(String(k).trim().toLowerCase()));
      if (k != null && r[k] != null && String(r[k]).trim() !== "") c[f] = String(r[k]).trim();
    }
    if (c.person && !c.last_name) {   /* "Dr. Anna Müller" -> title, first, last */
      const m = c.person.replace(/\s+/g, " ").match(/^((?:Prof\.\s*)?(?:Dr\.(?:\s*[\w-]+\.)?)?)\s*(.*?)\s*(\S+)$/);
      if (m) { if (m[1].trim()) c.title = m[1].trim(); if (m[2]) c.first_name = m[2]; c.last_name = m[3]; }
    }
    delete c.person;
    if (c.gender && !["Frau", "Herr", "neutral"].includes(c.gender)) delete c.gender;
    if (c.status && !STATUS.includes(c.status)) delete c.status;
    if (c.wave) c.wave = String(c.wave).replace(/\.0+$/, "");
    if (c.email) c.email = c.email.replace(/^mailto:/i, "").trim();
    return c;
  }
  const key2 = c => (String(c.region || "").toLowerCase().replace(/\s+/g, " ").trim() + "|" + String(c.institution || "").toLowerCase().replace(/\s+/g, " ").trim());
  function importRows(rows, apply, fill) {
    const existing = db.prepare("SELECT * FROM contacts").all();
    const byMail = new Map(existing.filter(c => c.email).map(c => [c.email.toLowerCase(), c]));
    const byKey = new Map(existing.map(c => [key2(c), c]));
    const out = { neu: [], doppelt: [], ergaenzt: [], fehler: [] };
    const seen = new Set();
    rows.slice(0, 2000).forEach((r, i) => {
      let c;
      try { c = mapRow(r); if (!c.region && !c.institution) throw new Error("ohne Region und Institution"); c = Object.assign(cleanContact(c), {}); }
      catch (e) { out.fehler.push({ zeile: i + 2, grund: e.message }); return; }
      const k = c.email ? c.email.toLowerCase() : "k:" + key2(c);
      if (seen.has(k)) { out.fehler.push({ zeile: i + 2, grund: "doppelt in der Datei" }); return; }
      seen.add(k);
      /* the same contact: same e-mail; or same region and institution; or a row that brings the
         missing e-mail for the only contact of that region that has none yet */
      let dup = c.email ? byMail.get(c.email.toLowerCase()) : null;
      if (!dup) { const k = byKey.get(key2(c)); if (k && (!c.email || !k.email)) dup = k; }
      if (!dup && c.email) { const nr = String(c.region || "").toLowerCase().replace(/\s+/g, " ").trim(); const same = existing.filter(x => !x.email && String(x.region || "").toLowerCase().replace(/\s+/g, " ").trim() === nr); if (same.length === 1) dup = same[0]; }
      if (dup) {
        const add = {};
        for (const f of TEXT_FIELDS) if (c[f] && !dup[f]) add[f] = c[f];
        if (add.email && dup.mailbox === "keine E-Mail" && c.mailbox && c.mailbox !== "keine E-Mail") add.mailbox = c.mailbox;
        if (Object.keys(add).length) { out.ergaenzt.push({ id: dup.id, region: dup.region, felder: Object.keys(add) }); if (apply && fill) updateContact(dup.id, add); }
        else out.doppelt.push({ id: dup.id, region: dup.region, email: dup.email });
        return;
      }
      if (!c.status) c.status = "Offen";
      out.neu.push({ region: c.region, country: c.country, email: c.email || "" });
      if (apply) { const id = insertContact(c); addEvent(id, "note", { note: "importiert" + (c.source ? " (Quelle: " + c.source + ")" : "") }); }
    });
    return out;
  }

  /* ---------- submissions and how they link to contacts ---------- */
  function submissions() {
    const a = analyse();
    const latest = new Map();
    for (const r of a.rows) {
      if (!r.b || r.test) continue;
      const p = latest.get(r.sid);
      if (!p || r.rev >= p.rev) latest.set(r.sid, r);
    }
    return [...latest.values()].map(r => {
      const b = r.b, ses = b.session || {}, reg = b.region || {};
      const inv = String(ses.invite || "");
      return { sid: r.sid, row: r.row, received: r.received, completed: ses.completed || null, region: String(reg.name || ""),
               country: String(reg.country || ""), email: String((b.respondent && b.respondent.email) || "").toLowerCase(),
               invite: /^[A-Za-z0-9_-]{4,40}$/.test(inv) ? inv : "", status: r.status };
    });
  }

  function state() {
    const contacts = db.prepare("SELECT * FROM contacts ORDER BY id").all();
    const events = db.prepare("SELECT id, contact_id, at, kind, template_id, template_name, template_version, subject, body, note FROM events ORDER BY at, id").all();
    const subs = submissions();
    const byToken = new Map(contacts.map(c => [c.token, c]));
    const byMail = new Map(contacts.filter(c => c.email).map(c => [c.email.toLowerCase(), c]));
    const links = new Map();   /* contact id -> [{sid, via}] */
    const used = new Set();
    const push = (c, s, via) => { const l = links.get(c.id) || []; if (!l.some(x => x.sid === s.sid)) l.push({ sid: s.sid, row: s.row, via }); links.set(c.id, l); used.add(s.sid); };
    for (const c of contacts) for (const sid of String(c.links || "").split(",").filter(Boolean)) {
      const s = subs.find(x => x.sid === sid); if (s) push(c, s, "manuell");
    }
    for (const s of subs) {
      if (s.invite && byToken.has(s.invite)) push(byToken.get(s.invite), s, "Link");
      else if (s.email && byMail.has(s.email)) push(byMail.get(s.email), s, "E-Mail");
    }
    const ev = new Map();
    for (const e of events) { const l = ev.get(e.contact_id) || []; l.push(e); ev.set(e.contact_id, l); }
    const regionsOnMap = analyse().regions;
    return {
      contacts: contacts.map(c => Object.assign(c, { optout: !!c.optout, submissions: links.get(c.id) || [], events: ev.get(c.id) || [] })),
      templates: db.prepare("SELECT * FROM templates ORDER BY kind, lang, name").all(),
      settings: settings(),
      submissions: subs.map(s => Object.assign(s, { linked: used.has(s.sid), viaContact: (s.invite && byToken.has(s.invite)) ? byToken.get(s.invite).id : null })),
      mapRegions: regionsOnMap.map(r => ({ name: r.name, country: r.country })),
      status: STATUS
    };
  }

  function csvCell(v) { if (v == null) return ""; const s = String(v); return /[;"\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }
  function exportCsv() {
    const st = state();
    const head = ["Region", "Land", "E-Mail", "Postfach", "Status", "AV-Bezug", "Institution", "Stelle", "Sprache", "Welle", "Ebene", "Gebiet",
      "Hinweis", "Kontaktseite", "Quelle", "Anrede", "Titel", "Vorname", "Nachname", "Anredezeile", "Gruppen", "keine Mails mehr",
      "Persönlicher Link", "Erste Einladung", "Letzte Mail", "Erinnerungen", "Antworten", "Abgaben"];
    const lines = [head.join(";")];
    for (const c of st.contacts) {
      const out = c.events.filter(e => e.kind === "invite" || e.kind === "partner" || e.kind === "multiplier" || e.kind === "other");
      const rem = c.events.filter(e => e.kind === "reminder");
      const last = c.events.filter(e => ["invite", "reminder", "partner", "multiplier", "other"].includes(e.kind)).pop();
      lines.push([c.region, c.country, c.email, c.mailbox, c.submissions.length ? "Ausgefüllt" : c.status, c.av, c.institution, c.role, c.lang, c.wave,
        c.level, c.area, c.hint, c.page, c.source, c.gender, c.title, c.first_name, c.last_name, c.salutation, c.groups, c.optout ? "ja" : "",
        st.settings.baseUrl + "?inv=" + c.token, out[0] ? out[0].at.slice(0, 10) : "", last ? last.at.slice(0, 10) : "", rem.length,
        c.events.filter(e => e.kind === "reply").length, c.submissions.length].map(csvCell).join(";"));
    }
    return "﻿" + lines.join("\r\n");
  }

  /* ---------- sending and collecting replies with the mail account ---------- */
  let job = null;
  function account(kind) {
    const s = settings();
    const row = db.prepare("SELECT value FROM outreach_settings WHERE key = 'mailPass'").get();
    const pass = row ? mailer.decrypt(JSON.parse(row.value)) : "";
    if (!s.mailUser || !pass) throw new Error("Mailkonto fehlt: unter Einstellungen Kennung und Passwort eintragen");
    if (kind === "imap") { if (!s.imapHost) throw new Error("Kein Posteingangsserver (IMAP) eingetragen"); return { host: s.imapHost, port: s.imapPort, security: s.imapSecurity, user: s.mailUser, pass }; }
    return { host: s.mailHost, port: s.mailPort, security: s.mailSecurity, user: s.mailUser, pass };
  }
  const sender = s => { const from = s.fromAddress || (/@/.test(s.mailUser) ? s.mailUser : ""); if (!from) throw new Error("Absenderadresse fehlt: unter Einstellungen oben im Feld „Absenderadresse“ deine Mailadresse eintragen und speichern"); return from; };
  function saveAccount(b) {
    saveSettings(b);
    if (b.clearPass) putSetting.run("mailPass", "");
    else if (b.mailPass) putSetting.run("mailPass", JSON.stringify(mailer.encrypt(String(b.mailPass))));
  }
  async function testMail(to) {
    const s = settings(), from = sender(s);
    to = to || from;
    await mailer.smtpSend(account("smtp"), { from, fromName: s.fromName, to, subject: "AV-RRI-Konsole: Testmail",
      text: "Diese Testmail hat die AV-RRI-Admin-Konsole über " + s.mailHost + " verschickt.\nAbsender: " + from + "\nZeit: " + new Date().toLocaleString("de-DE", { timeZone: "Europe/Berlin" }) + "\n\nWenn du darauf antwortest, sollte die Antwort beim nächsten Abruf in der Konsole erscheinen (nur wenn ein Posteingangsserver eingetragen ist und deine Adresse als Kontakt in der Liste steht)." });
    return to;
  }
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  function startSend(kind, mails) {
    if (job && job.running) throw new Error("Es läuft schon ein Versand (" + job.done + " von " + job.total + ")");
    if (!OUTK.includes(kind)) throw new Error("Art ungültig");
    const s = settings(), from = sender(s), acc = account("smtp");
    const today = new Date().toISOString().slice(0, 10);
    const sentToday = db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind IN ('invite','reminder','partner','multiplier','other') AND substr(at,1,10) = ?").get(today).n;
    if (sentToday + mails.length > s.dailyLimit) throw new Error("Tageslimit: heute schon " + sentToday + " Mails, mit diesen " + mails.length + " über " + s.dailyLimit + ". Weniger auswählen oder das Limit in den Einstellungen ändern.");
    job = { running: true, done: 0, total: mails.length, errors: [], kind, started: now() };
    (async () => {
      for (const m of mails) {
        const c = db.prepare("SELECT * FROM contacts WHERE id = ?").get(+m.id);
        try {
          if (!c || !c.email) throw new Error("keine E-Mail");
          if (c.optout) throw new Error("möchte keine Mails");
          const t = m.templateId ? db.prepare("SELECT id, name, version FROM templates WHERE id = ?").get(+m.templateId) : null;
          let inReplyTo = "";
          if (kind === "reminder") { const first = db.prepare("SELECT msgid FROM events WHERE contact_id = ? AND kind IN ('invite','partner','multiplier','other') AND msgid IS NOT NULL ORDER BY at LIMIT 1").get(c.id); if (first) inReplyTo = first.msgid; }
          const r = await mailer.smtpSend(acc, { from, fromName: s.fromName, to: c.email, subject: clip(m.subject, 400), text: clip(m.body, 20000), inReplyTo });
          db.prepare("INSERT INTO events (contact_id, at, kind, template_id, template_name, template_version, subject, body, note, created, msgid) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
            .run(c.id, now(), kind, t ? t.id : null, t ? t.name : null, t ? t.version : null, clip(m.subject, 400), clip(m.body, 20000), "über " + s.mailHost + " gesendet", now(), r.msgid);
          const cur = db.prepare("SELECT status FROM contacts WHERE id = ?").get(c.id).status;
          const next = kind === "reminder" ? "Erinnert" : (["Offen", "", null].includes(cur) ? "Angeschrieben" : cur);
          if (next !== cur && !["Ausgefüllt", "Abgesagt", "Zugesagt"].includes(cur)) updateContact(c.id, { status: next });
        } catch (e) {
          job.errors.push({ id: +m.id, region: c ? c.region : "", error: e.message });
          if (e.code === 535 || /Anmeldung/.test(e.message)) { job.errors.push({ id: 0, region: "", error: "Versand abgebrochen: Anmeldung am Mailserver fehlgeschlagen" }); break; }
        }
        job.done++;
        if (job.done < job.total) await sleep(Math.max(1, s.pauseSec) * 1000);
      }
      job.running = false;
      ctx.log && ctx.log(null, "send job: " + job.done + " of " + job.total + ", errors " + job.errors.length);
    })();
    return job.total;
  }
  function cutQuote(t) {
    const L = String(t).split("\n"), out = [];
    for (const l of L) {
      if (/^-{2,}\s*(Ursprüngliche Nachricht|Original Message)/i.test(l) || /^(Von|From):\s.+/.test(l) && out.length > 1 || /^(Am|On) .{6,120}(schrieb|wrote).{0,40}:\s*$/.test(l)) break;
      if (/^>/.test(l)) continue;
      out.push(l);
    }
    return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  }
  let fetching = false;
  async function fetchReplies() {
    if (fetching) return { busy: true };
    fetching = true;
    const st0 = settings().imapState || {};
    try {
      const acc = account("imap");
      const r = await mailer.imapFetchNew(acc, st0, 200000);
      const contacts = db.prepare("SELECT id, email, status FROM contacts WHERE email IS NOT NULL AND email != ''").all();
      const byMail = new Map(contacts.map(c => [c.email.toLowerCase(), c]));
      const byMsg = new Map(db.prepare("SELECT contact_id, msgid FROM events WHERE msgid IS NOT NULL").all().map(e => [e.msgid, e.contact_id]));
      let replies = 0, bounces = 0, autos = 0;
      for (const m of r.messages) {
        const p = mailer.parseMail(m.raw);
        if (p.messageId && db.prepare("SELECT 1 FROM events WHERE msgid = ?").get(p.messageId)) continue;
        let cid = null;
        for (const ref of p.refs) if (byMsg.has(ref)) { cid = byMsg.get(ref); break; }
        if (p.bounce) {
          if (!cid) { const hit = contacts.find(c => p.text.toLowerCase().includes(c.email.toLowerCase()) && db.prepare("SELECT 1 FROM events WHERE contact_id = ? AND kind IN ('invite','reminder','partner','multiplier','other')").get(c.id)); if (hit) cid = hit.id; }
          if (!cid) continue;
          addEvent(cid, "bounce", { at: p.date.toISOString(), subject: clip(p.subject, 400), note: clip(cutQuote(p.text), 1500) });
          db.prepare("UPDATE events SET msgid = ? WHERE id = (SELECT MAX(id) FROM events)").run(p.messageId || null);
          updateContact(cid, { status: "Unzustellbar" }); bounces++; continue;
        }
        if (!cid && byMail.has(p.from)) cid = byMail.get(p.from).id;
        if (!cid) continue;   /* not from a contact: not stored */
        addEvent(cid, p.auto ? "auto" : "reply", { at: p.date.toISOString(), subject: clip(p.subject, 400), body: clip(cutQuote(p.text), 6000), note: p.auto ? "Abwesenheitsnotiz" : "aus dem Postfach (" + p.from + ")" });
        db.prepare("UPDATE events SET msgid = ? WHERE id = (SELECT MAX(id) FROM events)").run(p.messageId || null);
        if (p.auto) autos++; else replies++;
      }
      const st = { uidvalidity: r.uidvalidity, lastUid: r.lastUid, lastRun: now(), lastError: "", last: { checked: r.messages.length, replies, bounces, autos } };
      putSetting.run("imapState", JSON.stringify(st));
      return st;
    } catch (e) {
      putSetting.run("imapState", JSON.stringify(Object.assign({}, st0, { lastRun: now(), lastError: e.message })));
      throw e;
    } finally { fetching = false; }
  }
  setInterval(() => {
    const s = settings();
    if (s.imapHost && s.mailPassSet && s.mailUser) fetchReplies().catch(() => { /* stored in imapState */ });
  }, 10 * 60 * 1000).unref();

  /* single mail from the server (result mail, follow-up question); logged
     with the contact of that address if there is one */
  async function sendMail(m) {
    const s = settings(), from = sender(s);
    if (!validMail(m.to)) throw new Error("keine gültige Empfängeradresse");
    const r = await mailer.smtpSend(account("smtp"), { from, fromName: s.fromName, to: m.to, subject: clip(m.subject, 400), text: clip(m.text, 20000) });
    const c = db.prepare("SELECT id FROM contacts WHERE lower(email) = lower(?)").get(m.to);
    if (c) {
      db.prepare("INSERT INTO events (contact_id, at, kind, subject, body, note, created, msgid) VALUES (?,?,?,?,?,?,?,?)")
        .run(c.id, now(), m.kind || "note", clip(m.subject, 400), clip(m.text, 20000), m.note || null, now(), (r && r.msgid) || null);
    }
    return r;
  }

  /* ---------- routing (called by admin.js after the login check) ---------- */
  return {
    settings, sendMail,
    async handle(req, res, p, url, h) {
      const { json, send, readBody, sameOrigin, log } = h;
      if (req.method === "GET" && p === "/admin/api/outreach/state") return json(res, 200, state());
      if (req.method === "GET" && p === "/admin/api/outreach/sendstatus") return json(res, 200, { job, imapState: settings().imapState });
      if (req.method === "GET" && p === "/admin/api/outreach/export") {
        log(req, "export contacts");
        return send(res, 200, exportCsv(), { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="av-rri_kontakte_' + now().slice(0, 10) + '.csv"' });
      }
      if (req.method !== "POST" || !p.startsWith("/admin/api/outreach/")) return false;
      if (!sameOrigin(req)) return json(res, 403, { error: "forbidden" });
      let b; try { b = await readBody(req, 2e6); } catch (e) { return json(res, 400, { error: "Anfrage zu groß oder ungültig" }); }
      const act = p.slice("/admin/api/outreach/".length);
      /* mail actions talk to the mail server: outside the database transaction */
      if (["mailtest", "send", "fetch"].includes(act)) {
        try {
          if (act === "mailtest") { const to = await testMail(b.to && /@/.test(b.to) ? String(b.to).trim() : ""); log(req, "mail test"); return json(res, 200, { ok: true, to }); }
          if (act === "send") { const n = startSend(String(b.kind || ""), (b.mails || []).slice(0, 500)); log(req, "send job " + n); return json(res, 200, { ok: true, n }); }
          if (act === "fetch") { const r = await fetchReplies(); return json(res, 200, Object.assign({ ok: true }, r)); }
        } catch (e) { return json(res, 400, { error: e.message }); }
      }
      try {
        let out = { ok: true };
        db.exec("BEGIN");
        try {
          if (act === "contact") {
            const c = cleanContact(b.contact || {});
            if (b.id) {
              const old = db.prepare("SELECT status FROM contacts WHERE id = ?").get(+b.id);
              if (!old) throw new Error("Kontakt nicht gefunden");
              updateContact(+b.id, c);
              if (c.status && c.status !== old.status) addEvent(+b.id, "note", { note: "Status: " + (old.status || "") + " → " + c.status });
              out.id = +b.id;
            } else {
              if (!c.region && !c.institution) throw new Error("Region oder Institution angeben");
              if (c.email && db.prepare("SELECT id FROM contacts WHERE lower(email) = lower(?)").get(c.email)) throw new Error("Diese E-Mail-Adresse steht schon in der Liste");
              if (!c.status) c.status = "Offen";
              out.id = insertContact(c); addEvent(out.id, "note", { note: "angelegt" });
            }
          } else if (act === "contact/delete") {
            db.prepare("DELETE FROM events WHERE contact_id = ?").run(+b.id);
            db.prepare("DELETE FROM contacts WHERE id = ?").run(+b.id);
          } else if (act === "bulk") {
            const ids = (b.ids || []).map(Number).filter(Boolean).slice(0, 5000);
            const s = b.set || {};
            for (const id of ids) {
              const c = db.prepare("SELECT * FROM contacts WHERE id = ?").get(id); if (!c) continue;
              const ch = {};
              if (s.status) { if (!STATUS.includes(s.status)) throw new Error("Status ungültig"); if (s.status !== c.status) { ch.status = s.status; addEvent(id, "note", { note: "Status: " + (c.status || "") + " → " + s.status }); } }
              if (s.wave != null && s.wave !== "") ch.wave = clip(s.wave, 20);
              if (s.lang) ch.lang = clip(s.lang, 5).toUpperCase();
              const g = new Set(String(c.groups || "").split(",").map(x => x.trim()).filter(Boolean));
              if (s.addGroup) g.add(clip(s.addGroup, 60));
              if (s.removeGroup) g.delete(clip(s.removeGroup, 60));
              if (s.addGroup || s.removeGroup) ch.groups = [...g].join(", ");
              if (s.optout != null) ch.optout = s.optout ? 1 : 0;
              updateContact(id, ch);
            }
            out.n = ids.length;
          } else if (act === "import") {
            out = importRows(Array.isArray(b.rows) ? b.rows : [], !!b.apply, b.fill !== false);
            if (b.apply) log(req, "import contacts: " + out.neu.length + " new");
          } else if (act === "log") {
            /* drafts were sent from the mail program: record each one */
            const kind = String(b.kind || "");
            if (!["invite", "reminder", "partner", "multiplier", "other"].includes(kind)) throw new Error("Art ungültig");
            const at = /^\d{4}-\d{2}-\d{2}/.test(String(b.at || "")) ? new Date(b.at).toISOString() : now();
            let n = 0;
            for (const m of (b.mails || []).slice(0, 2000)) {
              const c = db.prepare("SELECT * FROM contacts WHERE id = ?").get(+m.id); if (!c) continue;
              const t = m.templateId ? db.prepare("SELECT id, name, version FROM templates WHERE id = ?").get(+m.templateId) : null;
              addEvent(c.id, kind, { at, templateId: t && t.id, templateName: t && t.name, templateVersion: t && t.version, subject: clip(m.subject, 400), body: clip(m.body, 20000) });
              const next = kind === "reminder" ? "Erinnert" : (["Offen", "", null].includes(c.status) ? "Angeschrieben" : c.status);
              if (next !== c.status && !["Ausgefüllt", "Abgesagt", "Zugesagt"].includes(c.status)) updateContact(c.id, { status: next });
              n++;
            }
            out.n = n; log(req, "logged " + n + " " + kind);
          } else if (act === "event") {
            const kind = String(b.kind || "");
            if (!["reply", "call", "form", "note", "bounce"].includes(kind)) throw new Error("Art ungültig");
            const c = db.prepare("SELECT * FROM contacts WHERE id = ?").get(+b.contactId); if (!c) throw new Error("Kontakt nicht gefunden");
            const at = /^\d{4}-\d{2}-\d{2}/.test(String(b.at || "")) ? new Date(b.at).toISOString() : now();
            addEvent(c.id, kind, { at, note: clip(b.note, 4000), subject: clip(b.subject, 400) });
            if (b.status && STATUS.includes(b.status) && b.status !== c.status) updateContact(c.id, { status: b.status });
            if (kind === "bounce" && c.status !== "Unzustellbar") updateContact(c.id, { status: "Unzustellbar" });
            if (b.optout) updateContact(c.id, { optout: 1 });
          } else if (act === "event/delete") {
            db.prepare("DELETE FROM events WHERE id = ?").run(+b.id);
          } else if (act === "link") {
            const c = db.prepare("SELECT * FROM contacts WHERE id = ?").get(+b.contactId); if (!c) throw new Error("Kontakt nicht gefunden");
            const sid = String(b.sid || ""); if (!/^[A-Za-z0-9_-]{1,80}$/.test(sid)) throw new Error("ungültige Abgabe");
            const l = new Set(String(c.links || "").split(",").filter(Boolean));
            if (b.unlink) l.delete(sid); else l.add(sid);
            updateContact(c.id, { links: [...l].join(",") });
          } else if (act === "template") {
            out.id = saveTemplate(b);
          } else if (act === "template/delete") {
            db.prepare("DELETE FROM templates WHERE id = ?").run(+b.id);
          } else if (act === "settings") {
            saveSettings(b);
          } else if (act === "mailaccount") {
            saveAccount(b);
          } else throw new Error("unbekannte Aktion");
          db.exec("COMMIT");
        } catch (e) { db.exec("ROLLBACK"); throw e; }
        if (act !== "import" || b.apply) log(req, "outreach " + act);
        return json(res, 200, out);
      } catch (e) { return json(res, 400, { error: e.message }); }
    }
  };
};
