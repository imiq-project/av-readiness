/* AV-RRI submission server (Automated Vehicle Regional Readiness Index), reference implementation, ZERO dependencies.
   Requires Node.js >= 22.5 (built-in node:sqlite). Start: node server.js
   Serves ./public (the assessment HTML, the public map preview), stores
   submissions in SQLite and publishes the map data of consented submissions
   once the study team has approved them in the console. The full map
   (./private/map.html, GET /regions.json) needs an access code, see
   access.js. Manual corrections: map_overrides.json.
   Config via env: PORT (default 3000), SUBMIT_KEY (recommended!). */
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const PORT = process.env.PORT || 3000;
const KEY = process.env.SUBMIT_KEY || "";   /* set a long random string! */
/* Only needed if the reverse proxy does NOT strip the path prefix,
   e.g. BASE_PATH=/av-readiness when /av-readiness/* is passed through as-is. */
const BASE = (process.env.BASE_PATH || "").replace(/\/$/, "");
const PUB = path.join(__dirname, "public");

/* Everything the server writes (database, map_overrides.json, mail.key) lives
   in DATA_DIR: /data in the Docker image (the persistent volume), otherwise
   next to this file. Files in /app are lost whenever the image is rebuilt. */
const DATA = process.env.DATA_DIR || (fs.existsSync("/data") ? "/data" : __dirname);
process.env.DATA_DIR = DATA;   /* mailer.js reads it for mail.key */
const db = new DatabaseSync(path.join(DATA, "submissions.db"));
db.exec(`CREATE TABLE IF NOT EXISTS submissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  received_at TEXT NOT NULL,
  region TEXT,
  payload TEXT NOT NULL)`);
/* submissions sent with ?test=1 are kept but never published */
if (!db.prepare("PRAGMA table_info(submissions)").all().some(c => c.name === "test"))
  db.exec("ALTER TABLE submissions ADD COLUMN test INTEGER NOT NULL DEFAULT 0");
const ins = db.prepare("INSERT INTO submissions (received_at, region, payload, test) VALUES (?,?,?,?)");
/* manual approval before a submission goes on the map (per submissionId):
   state '' = waiting, 'freigegeben', 'zurückgestellt', 'abgelehnt';
   approved_row = the stored revision that is shown on the map */
const hadReviews = !!db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'reviews'").get();
db.exec("CREATE TABLE IF NOT EXISTS reviews (sid TEXT PRIMARY KEY, state TEXT NOT NULL DEFAULT '', approved_row INTEGER, decided_by TEXT, decided_at TEXT, note TEXT)");

/* client IP: honour X-Forwarded-For when running behind a reverse proxy */
function clientIp(req) {
  return ((req.headers["x-forwarded-for"] || "").split(",")[0].trim()) || req.socket.remoteAddress;
}

/* naive in-memory rate limit: max 30 POSTs per 10 min per IP */
const hits = new Map();
function limited(ip) {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter(t => now - t < 10 * 60 * 1000);
  recent.push(now); hits.set(ip, recent);
  return recent.length > 30;
}

/* ---------- map data (GET /regions.json) ----------
   Published are submissions that the study team has approved in the
   console (table reviews) and that
     - carry consent.map === true (given on the tool's first page),
     - have all items answered (score 0 to 3, confidence 1 to 3),
     - were not sent in test mode (?test=1) and have a plausible name,
     - are not hidden in map_overrides.json.
   Per submissionId the approved revision is shown; a newer revision waits
   for approval while the approved one stays on the map. Only these fields are
   published: region name, country, area type, NUTS codes, month of
   completion, the four dimension scores with the half-width of the
   confidence band, mean confidence and the K.O. items rated 0. Scores are
   computed with the weights stored in each submission (configSnapshot),
   exactly as on the tool's results page.

   map_overrides.json (next to this file, optional, read on each rebuild):
   {
     "hide": ["<id>", ...],                    never show these submissions
     "edit": { "<id>": { "name": "...", "country": "...", "nuts": ["DEE08"],
                         "lat": 51.1, "lon": 11.9, "local": ["<key>"],
                         "approx": true, "group": "<name of region>" } }
   }
   <id> is the "id" shown for each assessment in regions.json. "group"
   puts assessments of the same region together (assessment history),
   also with a region already on the map, by its name. */
const OVR_FILE = path.join(DATA, "map_overrides.json");
const DIMS = ["PG", "TSQ", "IP", "SR"];
const COUNTRY = { AL:"Albania", AT:"Austria", BA:"Bosnia and Herzegovina", BE:"Belgium", BG:"Bulgaria",
  CH:"Switzerland", CY:"Cyprus", CZ:"Czechia", DE:"Germany", DK:"Denmark", EE:"Estonia", EL:"Greece",
  ES:"Spain", FI:"Finland", FR:"France", HR:"Croatia", HU:"Hungary", IE:"Ireland", IS:"Iceland",
  IT:"Italy", LI:"Liechtenstein", LT:"Lithuania", LU:"Luxembourg", LV:"Latvia", ME:"Montenegro",
  MK:"North Macedonia", MT:"Malta", NL:"Netherlands", NO:"Norway", PL:"Poland", PT:"Portugal",
  RO:"Romania", RS:"Serbia", SE:"Sweden", SI:"Slovenia", SK:"Slovakia", TR:"Türkiye", UK:"United Kingdom",
  XK:"Kosovo", UA:"Ukraine", MD:"Moldova", GE:"Georgia" };
const BAD_NAME = /\b(test|testing|demo|dummy|example|asdf|xxx|qwert)\b/i;
const r2 = x => Math.round(x * 100) / 100;
const norm = s => String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
let cache = null;

function assessmentOf(b) {
  const cs = b.configSnapshot || {}, W = cs.itemWeights || {}, ko = cs.koActive || [];
  const cor = cs.corridor || { a: 0.75, b: 0.25 };
  const ids = Object.keys(W);
  /* the payload is public input: accept only well-formed item ids and weights */
  if (ids.length < 20 || ids.length > 60) return null;
  if (!ids.every(id => /^(PG|TSQ|IP|SR)-\d{1,2}$/.test(id) && Number.isFinite(W[id]) && W[id] > 0)) return null;
  if (!Number.isFinite(cor.a) || !Number.isFinite(cor.b)) return null;
  let cAll = 0;
  for (const id of ids) {
    const r = b.responses[id];
    if (!r || ![0, 1, 2, 3].includes(r.score) || ![1, 2, 3].includes(r.confidence)) return null;
    cAll += r.confidence;
  }
  const dims = {}, kos = [];
  for (const d of DIMS) {
    const its = ids.filter(id => id.split("-")[0] === d);
    let ws = 0, s = 0, c = 0;
    for (const id of its) { const r = b.responses[id]; ws += W[id]; s += W[id] * r.score; c += W[id] * r.confidence; }
    if (!ws) return null;
    let score = s / ws;
    const hit = ko.filter(id => its.includes(id) && b.responses[id].score === 0);
    if (hit.length) { score = Math.min(score, 1); kos.push(...hit); }
    dims[d] = [r2(Math.min(3, Math.max(0, score))), r2(Math.min(1.5, Math.max(0, cor.a - cor.b * (c / ws))))];
  }
  return { dims, conf: r2(cAll / ids.length), ko: kos };
}

function readOverrides() {
  try { return JSON.parse(fs.readFileSync(OVR_FILE, "utf8")); }
  catch (e) { if (e.code !== "ENOENT") console.error("map_overrides.json:", e.message); return {}; }
}
/* writes atomically (temp file + rename), used by the admin console */
function writeOverrides(o) {
  const tmp = OVR_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(o, null, 2));
  fs.renameSync(tmp, OVR_FILE);
  cache = null;
}
const doneOf = b => String((b.session && b.session.completed) || b.exportedAt || "");

/* One pass over all stored submissions: for each row whether and why it is
   (not) on the map, and the map data itself. Used by regions.json and by
   the admin console. */
function analyse(opt) {
  const legacy = !!(opt && opt.legacy);   /* old rule (no approval), only for the one-time switch */
  const ovr = readOverrides();
  const hide = new Set(ovr.hide || []), edit = ovr.edit || {};
  const rows = [];
  const latest = new Map();   /* submissionId -> row, latest revision, tests excluded */
  for (const row of db.prepare("SELECT id, received_at, payload, test FROM submissions ORDER BY id").all()) {
    let b = null; try { b = JSON.parse(row.payload); } catch (e) { /* kept as unreadable */ }
    const ses = (b && b.session) || {};
    const r = { row: row.id, received: row.received_at, test: !!row.test, b,
                sid: String(ses.submissionId || "row" + row.id), rev: +ses.revision || 0 };
    rows.push(r);
    if (!b || r.test) continue;
    const prev = latest.get(r.sid);
    if (!prev || r.rev >= prev.rev) latest.set(r.sid, r);
  }
  const rev = legacy ? new Map() : new Map(db.prepare("SELECT sid, state, approved_row FROM reviews").all().map(x => [x.sid, x]));
  /* null when the submission could go on the map, otherwise the reason */
  function check(r) {
    const b = r.b;
    if (!b.consent || b.consent.map !== true) return "ohne Einwilligung zur Karte";
    const reg = b.region || {}, e = edit[r.sid] || {};
    const name = String(e.name || reg.name || "").trim().slice(0, 120);
    if (name.length < 2 || (!e.name && BAD_NAME.test(name))) return "Name aussortiert";
    const a = assessmentOf(b);
    if (!a) return "unvollständig";
    const when = doneOf(b).slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(when)) return "ohne Datum";
    const nuts = e.nuts || ((reg.area && reg.area.nuts) || []).map(n => String(n.code || n).toUpperCase()).filter(c => /^[A-Z]{2}[A-Z0-9]{0,3}$/.test(c));
    const cc = nuts.length ? nuts[0].slice(0, 2) : "";
    const country = String(e.country || COUNTRY[cc] || reg.country || "").trim().slice(0, 80);
    r.located = nuts.length > 0 || (e.lat != null && e.lon != null);
    r.assessment = a;
    r.pub = { reg, e, name, when, nuts, country, a };
    return null;
  }
  const pub = [];
  for (const r of rows) {
    const b = r.b;
    if (!b) { r.status = "unlesbar"; continue; }
    if (r.test) { r.status = "Test"; continue; }
    const isLatest = latest.get(r.sid) === r, rv = rev.get(r.sid);
    const approvedHere = !!(rv && rv.state === "freigegeben" && rv.approved_row === r.row);
    if (!isLatest && !approvedHere) { r.status = "ältere Fassung"; continue; }
    if (hide.has(r.sid)) { r.status = "ausgeblendet"; continue; }
    const fail = check(r);
    if (fail) { r.status = fail; continue; }
    if (legacy || approvedHere) { r.status = isLatest ? "auf der Karte" : "auf der Karte (ältere Fassung)"; pub.push(r); continue; }
    const olderOn = !!(rv && rv.state === "freigegeben" && rv.approved_row);
    r.status = rv && rv.state === "abgelehnt" ? "abgelehnt" : rv && rv.state === "zurückgestellt" ? "zurückgestellt" :
               olderOn ? "neue Fassung wartet auf Freigabe" : "wartet auf Freigabe";
  }
  const groups = new Map();
  for (const r of pub) {
    const b = r.b, { reg, e, name, when, nuts, country, a } = r.pub;
    const key = e.group ? norm(e.group) : norm(name) + "|" + norm(country);
    const g = groups.get(key) || { key, name, country, scope: String(reg.scope || "").slice(0, 80), nuts, assessments: [] };
    for (const f of ["lat", "lon", "local", "approx"]) if (e[f] !== undefined) g[f] = e[f];
    g.assessments.push({ id: r.sid, date: when, dims: a.dims, conf: a.conf, ko: a.ko, _done: doneOf(b) });
    /* the latest submission names the region */
    if (!g._last || doneOf(b) >= g._last) { g._last = doneOf(b); g.name = name; g.country = country; g.nuts = nuts; }
    groups.set(key, g);
  }
  const regions = [...groups.values()].map(g => {
    g.assessments.sort((x, y) => x._done.localeCompare(y._done));
    g.assessments.forEach(a => delete a._done); delete g._last;
    return g;
  });
  return { rows, regions, overrides: ovr };
}

function mapData() {
  let mtime = 0;
  try { mtime = fs.statSync(OVR_FILE).mtimeMs; } catch (e) { /* no overrides file */ }
  if (cache && cache.m === mtime && Date.now() - cache.t < 60 * 1000) return cache.body;
  const body = JSON.stringify({ generated: new Date().toISOString(), regions: analyse().regions });
  cache = { t: Date.now(), m: mtime, body };
  return body;
}

/* switching to manual approval: everything that was on the map stays there */
if (!hadReviews) {
  const put = db.prepare("INSERT OR IGNORE INTO reviews (sid, state, approved_row, decided_by, decided_at, note) VALUES (?, 'freigegeben', ?, 'Übernahme', ?, 'war vor der Umstellung auf Freigabe schon auf der Karte')");
  let n = 0;
  for (const r of analyse({ legacy: true }).rows) if (r.status === "auf der Karte") { put.run(r.sid, r.row, new Date().toISOString()); n++; }
  console.log("reviews: switched to manual approval, " + n + " submissions already on the map kept");
}

/* profiles of the regions published with the map page (first round), used
   by the console to compare new submissions */
const PRIV = path.join(__dirname, "private");
let BASELINE = [];
try {
  const m = /const REGIONS = (\[[\s\S]*?\n\]);/.exec(fs.readFileSync(path.join(PRIV, "map.html"), "utf8"));
  if (m) BASELINE = Function("return " + m[1])();
} catch (e) { console.log("private/map.html missing: the full map is not available"); }

/* access codes, results link and result mail */
const access = require("./access.js")({ db, analyse, assessmentOf, clientIp, BASE });
{ const n = access.backfill(analyse().rows.filter(r => !r.test)); if (n) console.log("access: results link and code created for " + n + " earlier submissions"); }

/* admin console (optional, active only when ADMIN_PASS_HASH is set) */
const admin = require("./admin.js")({
  db, analyse, assessmentOf, readOverrides, writeOverrides, clientIp, BASE, access, BASELINE,
  invalidate: () => { cache = null; }
});
access.attachOutreach(admin.outreach);

http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");

  /* /av-readiness without the trailing slash: relative links on the page
     (map.html, map_teaser.html, privacy.html) would point to the site root */
  if (BASE && url.pathname === BASE && (req.method === "GET" || req.method === "HEAD")) {
    res.writeHead(301, { Location: BASE + "/" + url.search });
    return res.end();
  }

  /* --- admin console --- */
  if (admin.handles(url.pathname)) return admin.handle(req, res, url);

  /* --- full map with access code, public preview, results link --- */
  if (access.handle(req, res, url, { isAdmin: req => admin.loggedIn(req), mapData })) return;

  /* --- submission endpoint --- */
  if (req.method === "POST" && (url.pathname === "/submit" || url.pathname === BASE + "/submit")) {
    if (KEY && url.searchParams.get("key") !== KEY) { res.writeHead(403); return res.end(); }
    if (limited(clientIp(req))) { res.writeHead(429); return res.end(); }
    let body = "", size = 0;
    req.on("data", c => { size += c.length; if (size > 1e6) { res.writeHead(413); res.end(); req.destroy(); } else body += c; });
    req.on("end", () => {
      if (res.writableEnded) return;
      try {
        const b = JSON.parse(body);
        if (!b || typeof b !== "object" || !b.responses) { res.writeHead(400); return res.end(); }
        const test = url.searchParams.get("test") === "1";
        const r = ins.run(new Date().toISOString(), (b.region && b.region.name) || "?", JSON.stringify(b), test ? 1 : 0);
        cache = null;   /* map data is rebuilt on the next request */
        let out = { ok: true };
        try { out = Object.assign(out, access.onSubmission(Number(r.lastInsertRowid), b, test)); } catch (e) { console.error("access:", e.message); }
        /* 2xx -> tool shows "Submitted successfully" and whether a result mail follows */
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" }); res.end(JSON.stringify(out));
      } catch (e) { res.writeHead(400); res.end(); }
    });
    return;
  }

  /* --- static hosting of the assessment --- */
  if (req.method === "GET" || req.method === "HEAD") {
    let p = url.pathname;
    if (BASE && p.startsWith(BASE)) p = p.slice(BASE.length) || "/";
    if (p === "/" || p === "/SMARTAUTO_Assessment.html") p = "/AV-RRI_Assessment.html";   /* old file name kept working for bookmarks */
    p = path.normalize(p).replace(/^([.][.][/\\])+/, "");
    const file = path.join(PUB, p);
    if (file.startsWith(PUB) && fs.existsSync(file) && fs.statSync(file).isFile()) {
      const type = file.endsWith(".html") ? "text/html; charset=utf-8" : file.endsWith(".png") ? "image/png" : file.endsWith(".svg") ? "image/svg+xml" : "application/octet-stream";
      res.writeHead(200, { "Content-Type": type });
      return req.method === "HEAD" ? res.end() : fs.createReadStream(file).pipe(res);
    }
  }

  /* deliberately NO open GET endpoint for individual submissions: only the
     map fields above leave the server, and report.json gives a region its
     own submission against the secret token from the result mail. Full export for analysis:
     node export_json.js (server-side only). */
  res.writeHead(404); res.end();
}).listen(PORT, () => console.log("AV-RRI submission server listening on :" + PORT));
