/* AV-RRI admin console, analysis part (served as /admin/analysis.js).
   Tab "Auswertung": overview, matrix of all item values, item statistics,
   region profile with evidence texts, comparison of regions and second
   assessments, cross analyses (groups, correlations, instrument check,
   Ward clustering with MDS map), terms in the evidence texts and CSV exports.
   Everything is computed in the browser from GET /admin/api/analysis; the
   dimension values come from the server (same computation as the tool's
   results page). No inline styles or handlers (strict CSP): charts are SVG
   with presentation attributes, widths are set via element.style. */
(function(){
"use strict";
const SA = window.SA;
const view = document.getElementById("viewAn");
if(!SA || !view) return;
const esc = SA.esc;

/* ---------- constants ---------- */
const FALLBACK_DIMS = [["PG","Policy & Governance"],["TSQ","Transport System Quality"],["IP","Infrastructural Prerequisites"],["SR","Societal Readiness"]];
const QUAD = { secureStrength:["Gesicherte Stärke","GS"], uncertainStrength:["Unsichere Stärke","US"], secureWeakness:["Gesicherte Schwäche","GW"], blindSpot:["Blinder Fleck","BF"] };
const QORDER = ["secureStrength","uncertainStrength","secureWeakness","blindSpot"];
const PAL = ["#1f5c8a","#d9822b","#1d8a6f","#b5435a","#7a4a9e","#5d6d7e","#a5701a","#2a9d8f"];
const DIMCOL = { PG:"#1f5c8a", TSQ:"#1d8a6f", IP:"#a5701a", SR:"#7a4a9e" };
const READY = 2;
const SUBS = [["ov","Überblick"],["hm","Matrix"],["it","Items"],["rg","Region"],["cp","Vergleich"],["x","Zusammenhänge"],["tm","Begriffe"],["kd","Kodierung"],["rl","Rücklauf"],["ex","Export"]];
const STOP = new Set(("aber alle allem allen aller alles als also am an ander andere anderen auch auf aus bei beim bereits bis bisher bzw da dabei dadurch dafür daher damit dann darauf darin das dass dem den denen der des deshalb die dies diese diesem diesen dieser dieses doch dort durch ein eine einem einen einer eines einige er es etwa für gegen gibt hat haben hier ihr ihre im in ins ist ja jedoch kann kein keine keinen können man mehr mit muss nach nicht noch nur ob oder ohne schon sehr sich sie sind so sowie über um und uns unter vom von vor war wären was weil wenn werden wie wir wird wurde wurden zu zum zur zwar zwischen " +
  "a about above after all also an and any are as at be been being but by can could did do does done each for from had has have how if in into is it its may more most no not of on only or other our out over per same should so some such than that the their them then there these they this those through to under until up upon very was we were what when where which while who will with within would yet your you via etc eg ie e.g i.e currently already still just one two three yes no evidence unser unsere unserer haus dazu liegt steht gibt sowie bisher").split(" "));

/* ---------- state ---------- */
const ST = { sub:"ov", basis:"latest", status:"ok", tests:false, country:"", scope:"", q:"", base:false,
  evOnly:false, code:"", kDim:"", kItem:"", kAll:false, rlBy:"wave", hmMode:"score", hmSortR:"name", hmSortC:"order", hmDim:"", itemSort:"order", itemDir:1, itemSel:"", region:"", cmpTo:"mean",
  anchors:false, cmp:[], grp:"country", clBasis:"dims", clK:3, scX:"PG", scY:"TSQ", tDim:"", tItem:"", tLvl:"", term:"", bigram:false };
try { Object.assign(ST, JSON.parse(localStorage.getItem("avrriAnalysis") || "{}")); } catch(e) {}
const save = () => { try { localStorage.setItem("avrriAnalysis", JSON.stringify(ST)); } catch(e) {} };

let RAW = null, INS = null, ITEMS = [], IT = {}, DIMS = [], KO = new Set(), ALL = [], BASE = [], U = [], UB = [], loading = null;

/* ---------- small helpers ---------- */
const num = (v, d) => v == null || !Number.isFinite(v) ? "k. A." : v.toFixed(d == null ? 2 : d).replace(".", ",");
const pct = v => v == null || !Number.isFinite(v) ? "k. A." : Math.round(v * 100) + " %";
const sum = a => a.reduce((s, x) => s + x, 0);
const mean = a => a.length ? sum(a) / a.length : null;
const median = a => { if(!a.length) return null; const x = a.slice().sort((p, q) => p - q), m = x.length >> 1; return x.length % 2 ? x[m] : (x[m - 1] + x[m]) / 2; };
const sd = a => { if(a.length < 2) return null; const m = mean(a); return Math.sqrt(sum(a.map(x => (x - m) * (x - m))) / (a.length - 1)); };
const quant = (a, q) => { if(!a.length) return null; const x = a.slice().sort((p, r) => p - r), pos = (x.length - 1) * q, lo = Math.floor(pos), hi = Math.ceil(pos); return x[lo] + (x[hi] - x[lo]) * (pos - lo); };
const lvl = v => v < 0.5 ? 0 : v < 1.5 ? 1 : v < 2.5 ? 2 : 3;
const nk = s => String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
const today = () => new Date().toISOString().slice(0, 10);
const dimName = id => (DIMS.find(d => d.id === id) || { name:id }).name;
const scaleLabel = v => { const s = INS && INS.scale && INS.scale.find(x => x.value === v); return s ? s.label : String(v); };
function quadrant(s, c){
  if(s == null || c == null) return null;
  const q = (INS && INS.quadrants) || {}, sh = s >= (q.scoreHigh || 2), ch = c >= (q.confHigh || 2);
  return sh && ch ? "secureStrength" : sh ? "uncertainStrength" : ch ? "secureWeakness" : "blindSpot";
}
function ranks(a){
  const idx = a.map((v, i) => [v, i]).sort((p, q) => p[0] - q[0]), r = new Array(a.length);
  for(let i = 0; i < idx.length;){ let j = i; while(j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++; const avg = (i + j) / 2 + 1; for(let k = i; k <= j; k++) r[idx[k][1]] = avg; i = j + 1; }
  return r;
}
function pearson(x, y){
  const n = x.length; if(n < 3) return null;
  const mx = mean(x), my = mean(y); let sxy = 0, sxx = 0, syy = 0;
  for(let i = 0; i < n; i++){ const a = x[i] - mx, b = y[i] - my; sxy += a * b; sxx += a * a; syy += b * b; }
  return sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : null;
}
const spearman = (x, y) => pearson(ranks(x), ranks(y));
function pairs(units, fx, fy){ const x = [], y = []; for(const u of units){ const a = fx(u), b = fy(u); if(a != null && b != null && Number.isFinite(a) && Number.isFinite(b)){ x.push(a); y.push(b); } } return [x, y]; }
function kappaW(a, b){
  const k = 4, n = a.length; if(n < 2) return null;
  const O = Array.from({ length:k }, () => new Array(k).fill(0)), ra = new Array(k).fill(0), rb = new Array(k).fill(0);
  for(let i = 0; i < n; i++){ O[a[i]][b[i]]++; ra[a[i]]++; rb[b[i]]++; }
  let po = 0, pe = 0;
  for(let i = 0; i < k; i++) for(let j = 0; j < k; j++){ const w = 1 - (i - j) * (i - j) / ((k - 1) * (k - 1)); po += w * O[i][j] / n; pe += w * ra[i] * rb[j] / (n * n); }
  return pe < 1 ? (po - pe) / (1 - pe) : null;
}
function corrColor(r){
  if(r == null) return "#f1f3f6";
  const t = Math.min(1, Math.abs(r)), lerp = (a, b) => Math.round(a + (b - a) * t);
  return r >= 0 ? "rgb(" + lerp(247, 31) + "," + lerp(248, 92) + "," + lerp(250, 138) + ")" : "rgb(" + lerp(247, 180) + "," + lerp(248, 67) + "," + lerp(250, 50) + ")";
}
function download(name, head, rows){
  const cell = v => { if(v == null) return ""; if(typeof v === "number") return Number.isFinite(v) ? String(Math.round(v * 1000) / 1000).replace(".", ",") : ""; const s = String(v); return /[;"\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const txt = "﻿" + [head].concat(rows).map(r => r.map(cell).join(";")).join("\r\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([txt], { type:"text/csv;charset=utf-8" }));
  a.download = "av-rri_auswertung_" + name + "_" + today() + ".csv";
  document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}
const NSX = ' xmlns="http://www.w3.org/2000/svg"';
const svg = (w, h, body, cls) => '<svg class="anc' + (cls ? " " + cls : "") + '" viewBox="0 0 ' + w + " " + h + '"' + (cls === "mini" ? ' width="' + w + '" height="' + h + '"' : "") + NSX + ' role="img">' + body + "</svg>";
const T = (x, y, s, a) => '<text x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '"' + (a || "") + ">" + esc(s) + "</text>";
const hc = (s, c, e) => "hc h" + (s == null ? "x" : s) + (c ? " c" + c : "") + (e ? " e" : "");

/* ---------- data ---------- */
function weightsOf(r){
  const W = r.w || (INS && INS.weights && INS.weights.items) || {}, out = {};
  for(const d of DIMS){
    const its = ITEMS.filter(it => it.dim === d.id), s = sum(its.map(it => +W[it.id] || 0));
    for(const it of its) out[it.id] = s > 0 ? (+W[it.id] || 0) / s : 1 / its.length;
  }
  return out;
}
function toUnit(r){
  const u = Object.assign({}, r, { key:"r" + r.row, base:false, name:r.region || "(ohne Namen)", sc:{}, cf:{}, ev:{} });
  let n = 0;
  for(const it of ITEMS){ const x = r.resp[it.id]; u.sc[it.id] = x ? x[0] : null; u.cf[it.id] = x ? x[1] : null; u.ev[it.id] = x ? x[2] : ""; if(u.sc[it.id] != null) n++; }
  u.nAns = n;
  u.d = r.dims ? Object.fromEntries(DIMS.map(d => [d.id, r.dims[d.id] ? r.dims[d.id][0] : null])) : null;
  u.band = r.dims ? Object.fromEntries(DIMS.map(d => [d.id, r.dims[d.id] ? r.dims[d.id][1] : 0])) : null;
  u.wn = weightsOf(r);
  u.dwt = r.dw || (INS && INS.weights && INS.weights.dimensions) || {};
  u.date = (r.completed || r.received || "").slice(0, 10);
  return u;
}
function prep(){
  INS = RAW.instrument || null;
  DIMS = INS && INS.dimensions && INS.dimensions.length ? INS.dimensions.map(d => ({ id:d.id, name:d.name, definition:d.definition || "" })) : FALLBACK_DIMS.map(([id, name]) => ({ id, name }));
  const order = Object.fromEntries(DIMS.map((d, i) => [d.id, i]));
  ITEMS = (INS && INS.items && INS.items.length ? INS.items : Object.keys(RAW.items).map(id => ({ id, dim:id.split("-")[0], title:RAW.items[id], question:"", anchors:[] })))
    .slice().sort((a, b) => (order[a.dim] - order[b.dim]) || (+a.id.split("-")[1] - +b.id.split("-")[1]));
  IT = Object.fromEntries(ITEMS.map(it => [it.id, it]));
  KO = new Set((INS && INS.ko && INS.ko.active) || ["PG-6","TSQ-2","IP-1"]);
  ALL = RAW.rows.map(toUnit);
  BASE = (RAW.baseline || []).map((r, i) => {
    const a = r.assessments[r.assessments.length - 1] || {};
    return { key:"b" + i, base:true, name:r.name, region:r.name, country:r.country || "", scope:"", nuts:r.nuts || [], date:a.date || "", sid:"base:" + r.name, rev:0,
      d:a.dims ? Object.fromEntries(DIMS.map(d => [d.id, a.dims[d.id] ? a.dims[d.id][0] : null])) : null,
      band:a.dims ? Object.fromEntries(DIMS.map(d => [d.id, a.dims[d.id] ? a.dims[d.id][1] : 0])) : null,
      conf:a.conf, ko:a.ko || [], sc:{}, cf:{}, ev:{}, nAns:0, status:"Erstanwendung", review:"", label:r.name + " (E)" };
  });
}
function select(){
  let rows = ALL.filter(u => ST.tests || !u.test);
  if(ST.status === "ok") rows = rows.filter(u => u.review !== "abgelehnt" && u.status !== "ausgeblendet");
  if(ST.status === "map") rows = rows.filter(u => /^auf der Karte/.test(u.status));
  if(ST.status === "wait") rows = rows.filter(u => /wartet auf Freigabe|zurückgestellt/.test(u.status));
  if(ST.basis === "latest" && ST.status !== "map"){
    const best = new Map();
    for(const u of rows){ const b = best.get(u.sid); if(!b || u.rev > b.rev || (u.rev === b.rev && u.row > b.row)) best.set(u.sid, u); }
    rows = [...best.values()];
  }
  const q = nk(ST.q);
  const keep = u => (!ST.country || u.country === ST.country) && (!ST.scope || u.scope === ST.scope) &&
    (!q || nk(u.name + " " + u.country + " " + (u.nuts || []).join(" ") + " " + (u.roles || "")).includes(q));
  rows = rows.filter(keep).sort((a, b) => a.name.localeCompare(b.name, "de") || a.rev - b.rev);
  const cnt = {};
  rows.forEach(u => { cnt[nk(u.name)] = (cnt[nk(u.name)] || 0) + 1; });
  rows.forEach(u => { u.label = u.name + (cnt[nk(u.name)] > 1 ? " [" + (ST.basis === "all" ? "F" + u.rev + ", " : "") + "#" + u.row + "]" : "") + (u.test ? " (Test)" : ""); });
  U = rows;
  UB = ST.base ? U.concat(BASE.filter(keep)) : U.slice();
}
const unitByKey = k => ALL.find(u => u.key === k) || BASE.find(u => u.key === k) || null;
const withItems = () => U.filter(u => u.nAns > 0);
const withDims = () => UB.filter(u => u.d);

/* ---------- statistics ---------- */
function itemRest(it, units){
  const others = ITEMS.filter(x => x.dim === it.dim && x.id !== it.id);
  const [x, y] = pairs(units, u => u.sc[it.id], u => { const v = others.map(o => u.sc[o.id]).filter(s => s != null); return v.length === others.length ? mean(v) : null; });
  return { r:pearson(x, y), n:x.length };
}
function itemStats(units){
  return ITEMS.map((it, idx) => {
    const v = [], c = [], cnt = [0, 0, 0, 0]; let e = 0;
    for(const u of units){ const s = u.sc[it.id]; if(s == null) continue; v.push(s); cnt[s]++; if(u.cf[it.id] != null) c.push(u.cf[it.id]); if((u.ev[it.id] || "").length >= 3) e++; }
    const W = (INS && INS.weights && INS.weights.items) || {}, ds = sum(ITEMS.filter(x => x.dim === it.dim).map(x => +W[x.id] || 0));
    const ir = itemRest(it, units);
    return { it, idx, id:it.id, dim:it.dim, title:it.title, ko:KO.has(it.id), w:ds > 0 ? (+W[it.id] || 0) / ds : null, n:v.length, mean:mean(v), median:median(v), sd:sd(v),
      min:v.length ? Math.min(...v) : null, max:v.length ? Math.max(...v) : null, cnt, below:v.length ? v.filter(x => x < READY).length / v.length : null,
      cmean:mean(c), evq:v.length ? e / v.length : null, irc:ir.r, ircn:ir.n };
  });
}
function gapItems(u){
  const out = [];
  for(const it of ITEMS){
    const s = u.sc[it.id]; if(s == null || s >= READY) continue;
    out.push({ it, s, c:u.cf[it.id], ko:KO.has(it.id) && s === 0, prio:(+u.dwt[it.dim] || 0) * (u.wn[it.id] || 0) * (READY - s), iw:u.wn[it.id] || 0 });
  }
  return out.sort((a, b) => (b.ko - a.ko) || (b.prio - a.prio) || (b.iw - a.iw));
}
function zData(units, vars){
  const cols = vars.map(f => { const v = units.map(f); const m = mean(v), s = sd(v); return v.map(x => s ? (x - m) / s : 0); });
  return units.map((u, i) => cols.map(c => c[i]));
}
function ward(X){
  const n = X.length; if(n < 2) return null;
  const d2 = (a, b) => sum(a.map((v, i) => (v - b[i]) * (v - b[i])));
  let act = X.map((x, i) => ({ id:i, size:1 }));
  const D = new Map(), key = (a, b) => a < b ? a + "|" + b : b + "|" + a;
  for(let i = 0; i < n; i++) for(let j = i + 1; j < n; j++) D.set(key(i, j), d2(X[i], X[j]));
  const merges = []; let next = n;
  while(act.length > 1){
    let bi = 0, bj = 1, bd = Infinity;
    for(let i = 0; i < act.length; i++) for(let j = i + 1; j < act.length; j++){ const d = D.get(key(act[i].id, act[j].id)); if(d < bd){ bd = d; bi = i; bj = j; } }
    const A = act[bi], B = act[bj], C = { id:next++, size:A.size + B.size };
    for(const K of act){ if(K === A || K === B) continue;
      const dk = ((A.size + K.size) * D.get(key(K.id, A.id)) + (B.size + K.size) * D.get(key(K.id, B.id)) - K.size * bd) / (A.size + B.size + K.size);
      D.set(key(K.id, C.id), dk); }
    merges.push({ a:A.id, b:B.id, id:C.id, h:Math.sqrt(Math.max(0, bd)), size:C.size });
    act = act.filter(K => K !== A && K !== B); act.push(C);
  }
  return { n, merges };
}
function cutTree(t, k){
  const parent = new Map(), find = x => { while(parent.has(x)) x = parent.get(x); return x; };
  t.merges.slice(0, Math.max(0, t.n - k)).forEach(m => { parent.set(m.a, m.id); parent.set(m.b, m.id); });
  const roots = new Map(), out = [];
  for(let i = 0; i < t.n; i++){ const r = find(i); if(!roots.has(r)) roots.set(r, roots.size); out.push(roots.get(r)); }
  return out;
}
function leafOrder(t){
  const ch = new Map(t.merges.map(m => [m.id, [m.a, m.b]])), out = [];
  const walk = id => { if(id < t.n){ out.push(id); return; } const [a, b] = ch.get(id); walk(a); walk(b); };
  walk(t.merges[t.merges.length - 1].id); return out;
}
function mds(X){
  const n = X.length; if(n < 3) return null;
  const D = X.map(a => X.map(b => sum(a.map((v, i) => (v - b[i]) * (v - b[i])))));
  const rm = D.map(r => mean(r)), gm = mean(rm);
  let B = D.map((r, i) => r.map((v, j) => -0.5 * (v - rm[i] - rm[j] + gm)));
  const eig = () => {
    let v = Array.from({ length:n }, (_, i) => 1 + (i % 3) * 0.1), lam = 0;
    for(let it = 0; it < 300; it++){ const w = B.map(r => sum(r.map((x, j) => x * v[j]))); const nn = Math.sqrt(sum(w.map(x => x * x))) || 1; lam = nn; v = w.map(x => x / nn); }
    const Bv = B.map(r => sum(r.map((x, j) => x * v[j]))); lam = sum(Bv.map((x, i) => x * v[i]));
    return [lam, v];
  };
  const [l1, v1] = eig(); B = B.map((r, i) => r.map((x, j) => x - l1 * v1[i] * v1[j]));
  const [l2, v2] = eig();
  return X.map((_, i) => [v1[i] * Math.sqrt(Math.max(0, l1)), v2[i] * Math.sqrt(Math.max(0, l2))]);
}

/* ---------- shell ---------- */
function shell(){
  const countries = [...new Set(ALL.map(u => u.country).concat(BASE.map(u => u.country)).filter(Boolean))].sort((a, b) => a.localeCompare(b, "de"));
  const scopes = [...new Set(ALL.map(u => u.scope).filter(Boolean))].sort((a, b) => a.localeCompare(b, "de"));
  const opt = (v, t, sel) => '<option value="' + esc(v) + '"' + (sel === v ? " selected" : "") + ">" + esc(t) + "</option>";
  view.innerHTML =
    '<div class="card noprint" id="anBar"><div class="tools">' +
      '<select data-st="basis" title="Welche Fassungen">' + opt("latest", "Neueste Fassung je Abgabe", ST.basis) + opt("all", "Alle Fassungen", ST.basis) + "</select>" +
      '<select data-st="status" title="Freigabe">' + opt("ok", "Alle außer abgelehnte und ausgeblendete", ST.status) + opt("map", "Nur freigegebene Fassungen (Karte)", ST.status) + opt("wait", "Nur wartende und zurückgestellte", ST.status) + opt("all", "Alle inkl. abgelehnte", ST.status) + "</select>" +
      '<select data-st="country"><option value="">Alle Länder</option>' + countries.map(c => opt(c, c, ST.country)).join("") + "</select>" +
      '<select data-st="scope"><option value="">Alle Gebietsarten</option>' + scopes.map(c => opt(c, c, ST.scope)).join("") + "</select>" +
      '<input class="grow" type="search" data-st="q" placeholder="Region, Land, NUTS oder Rolle filtern" value="' + esc(ST.q) + '">' +
    '</div><div class="tools mt10">' +
      '<label class="small"><input type="checkbox" data-st="tests"' + (ST.tests ? " checked" : "") + "> Testabgaben einbeziehen</label>" +
      '<label class="small"><input type="checkbox" data-st="base"' + (ST.base ? " checked" : "") + "> Erstanwendung (" + BASE.length + " Regionen, nur Dimensionswerte) einbeziehen</label>" +
      '<span class="grow small right" id="anInfo"></span><button data-act="reload">Daten neu laden</button>' +
    "</div></div>" +
    '<nav class="subtabs noprint" id="anNav">' + SUBS.map(([k, t]) => '<button data-sub="' + k + '"' + (ST.sub === k ? ' class="on"' : "") + ">" + t + "</button>").join("") + "</nav>" +
    '<div id="anBody"></div>';
}
function info(){
  const el = document.getElementById("anInfo"); if(!el) return;
  const comp = U.filter(u => u.d).length, regs = new Set(U.map(u => nk(u.name))).size;
  el.textContent = U.length + " Abgaben (" + regs + (regs === 1 ? " Region, " : " Regionen, ") + comp + " vollständig)" + (ST.base ? " plus " + UB.filter(u => u.base).length + " aus der Erstanwendung" : "") +
    (INS ? "" : "; Instrument nicht lesbar, Ankertexte fehlen");
}
function render(){
  if(!RAW) return;
  select(); info(); save();
  document.querySelectorAll("#anNav button").forEach(b => b.classList.toggle("on", b.dataset.sub === ST.sub));
  const body = document.getElementById("anBody");
  if(!U.length && !UB.length){ body.innerHTML = '<div class="card"><p class="m0">Keine Abgaben in dieser Auswahl.</p></div>'; return; }
  body.innerHTML = (R[ST.sub] || R.ov)();
  body.querySelectorAll("[data-w]").forEach(el => { el.style.width = el.dataset.w + "%"; });
}

/* ---------- charts ---------- */
function stripChart(units){
  const W = 820, L = 190, R0 = 30, rowH = 58, H = 34 + DIMS.length * rowH, x = v => L + (W - L - R0) * v / 3;
  let g = "";
  for(let v = 0; v <= 3; v++) g += '<line x1="' + x(v) + '" y1="18" x2="' + x(v) + '" y2="' + (H - 8) + '" class="grid"/>' + T(x(v), 13, String(v), ' class="ax" text-anchor="middle"');
  g += '<line x1="' + x(READY) + '" y1="18" x2="' + x(READY) + '" y2="' + (H - 8) + '" class="thr"/>';
  DIMS.forEach((d, i) => {
    const y0 = 26 + i * rowH, yc = y0 + rowH / 2;
    g += T(10, yc + 4, d.id + " " + d.name, ' class="lab"');
    const vals = units.filter(u => u.d && u.d[d.id] != null);
    vals.forEach((u, j) => {
      const jit = ((j * 37) % 11 - 5) * 3, cx = x(u.d[d.id]), cy = yc + jit;
      g += '<circle cx="' + cx.toFixed(1) + '" cy="' + cy.toFixed(1) + '" r="5.5" class="' + (u.base ? "pt-base s-" + d.id : "pt f-" + d.id) + '" data-key="' + u.key + '"><title>' + esc(u.label + ": " + num(u.d[d.id]) + " ± " + num(u.band[d.id])) + "</title></circle>";
    });
    const v = vals.map(u => u.d[d.id]);
    if(v.length){
      const md = median(v), mn = mean(v);
      g += '<line x1="' + x(md) + '" y1="' + (yc - 20) + '" x2="' + x(md) + '" y2="' + (yc + 20) + '" class="med"/>';
      g += '<path d="M' + x(mn).toFixed(1) + " " + (yc - 25) + " l5 5 l-5 5 l-5 -5z" + '" class="meanmk"><title>Mittel ' + num(mn) + "</title></path>";
      g += T(W - 2, yc + 4, num(mn), ' class="ax" text-anchor="end"');
    }
  });
  return svg(W, H, g);
}
function radar(series, size){
  const S = size || 300, c = S / 2, r = S / 2 - 46, n = DIMS.length, ang = i => -Math.PI / 2 + i * 2 * Math.PI / n;
  const pt = (i, v) => [c + r * v / 3 * Math.cos(ang(i)), c + r * v / 3 * Math.sin(ang(i))];
  let g = "";
  for(let k = 1; k <= 3; k++) g += '<polygon points="' + DIMS.map((_, i) => pt(i, k).map(z => z.toFixed(1)).join(",")).join(" ") + '" class="' + (k === READY ? "rthr" : "rgrid") + '"/>';
  g += T(c + 5, c - r * READY / 3 - 4, "Stufe 2", ' class="ax"');
  DIMS.forEach((d, i) => { const [px, py] = pt(i, 3.35); g += '<line x1="' + c + '" y1="' + c + '" x2="' + pt(i, 3)[0].toFixed(1) + '" y2="' + pt(i, 3)[1].toFixed(1) + '" class="rgrid"/>' + T(px, py + 4, d.id, ' class="lab" text-anchor="middle"'); });
  series.forEach(s => {
    if(!s.d) return;
    g += '<polygon points="' + DIMS.map((d, i) => pt(i, s.d[d.id] || 0).map(z => z.toFixed(1)).join(",")).join(" ") + '" fill="' + s.col + '" fill-opacity="' + (s.dash ? 0 : 0.14) + '" stroke="' + s.col + '" stroke-width="2"' + (s.dash ? ' stroke-dasharray="5 4"' : "") + "><title>" + esc(s.label) + "</title></polygon>";
  });
  return svg(S, S, g, "radar");
}
function dimBars(u, cmp){
  const W = 470, L = 168, R0 = 64, rowH = 40, H = 24 + DIMS.length * rowH, x = v => L + (W - L - R0) * v / 3;
  let g = "";
  for(let v = 0; v <= 3; v++) g += '<line x1="' + x(v) + '" y1="16" x2="' + x(v) + '" y2="' + (H - 4) + '" class="grid"/>' + T(x(v), 12, String(v), ' class="ax" text-anchor="middle"');
  g += '<line x1="' + x(READY) + '" y1="16" x2="' + x(READY) + '" y2="' + (H - 4) + '" class="thr"/>';
  DIMS.forEach((d, i) => {
    const y = 22 + i * rowH, v = u.d ? u.d[d.id] : null; if(v == null) return;
    const b = u.band[d.id] || 0, capped = (u.ko || []).some(k => k.split("-")[0] === d.id);
    g += T(4, y + 17, d.id + " " + d.name.split(" ")[0], ' class="lab"');
    g += '<rect x="' + x(0) + '" y="' + (y + 6) + '" width="' + (x(v) - x(0)).toFixed(1) + '" height="16" rx="4" class="f-' + d.id + '"/>';
    g += '<line x1="' + x(Math.max(0, v - b)).toFixed(1) + '" y1="' + (y + 14) + '" x2="' + x(Math.min(3, v + b)).toFixed(1) + '" y2="' + (y + 14) + '" class="whisk"/>';
    if(cmp && cmp[d.id] != null) g += '<line x1="' + x(cmp[d.id]).toFixed(1) + '" y1="' + (y + 1) + '" x2="' + x(cmp[d.id]).toFixed(1) + '" y2="' + (y + 27) + '" class="cmpmk"><title>Vergleich ' + num(cmp[d.id]) + "</title></line>";
    g += T(W - R0 + 8, y + 18, num(v) + (capped ? " K.O." : ""), ' class="val"');
  });
  return svg(W, H, g);
}
function groupBars(units){
  const W = 820, H = 260, L = 40, B0 = 40, top = 16, gw = (W - L - 10) / DIMS.length, bw = Math.min(34, (gw - 24) / Math.max(1, units.length));
  const y = v => top + (H - top - B0) * (1 - v / 3);
  let g = "";
  for(let v = 0; v <= 3; v++) g += '<line x1="' + L + '" y1="' + y(v) + '" x2="' + (W - 4) + '" y2="' + y(v) + '" class="grid"/>' + T(L - 8, y(v) + 4, String(v), ' class="ax" text-anchor="end"');
  g += '<line x1="' + L + '" y1="' + y(READY) + '" x2="' + (W - 4) + '" y2="' + y(READY) + '" class="thr"/>';
  DIMS.forEach((d, i) => {
    const gx = L + i * gw + (gw - bw * units.length) / 2;
    units.forEach((u, j) => {
      if(!u.d) return; const v = u.d[d.id], b = u.band[d.id] || 0, bx = gx + j * bw;
      g += '<rect x="' + bx.toFixed(1) + '" y="' + y(v).toFixed(1) + '" width="' + (bw - 4).toFixed(1) + '" height="' + (y(0) - y(v)).toFixed(1) + '" fill="' + PAL[j % PAL.length] + '"><title>' + esc(u.label + ", " + d.id + ": " + num(v) + " ± " + num(b)) + "</title></rect>";
      const cx = bx + (bw - 4) / 2;
      g += '<line x1="' + cx.toFixed(1) + '" y1="' + y(Math.min(3, v + b)).toFixed(1) + '" x2="' + cx.toFixed(1) + '" y2="' + y(Math.max(0, v - b)).toFixed(1) + '" class="whisk"/>';
    });
    g += T(L + i * gw + gw / 2, H - 16, d.id + " " + d.name, ' class="lab" text-anchor="middle"');
  });
  return svg(W, H, g);
}
function scatter(pts, o){
  const W = 560, H = 400, L = 54, B0 = 44, top = 14, R0 = o.labels ? 92 : 16;
  const xs = pts.map(p => p.x), ys = pts.map(p => p.y);
  const x0 = o.xmin != null ? o.xmin : Math.min(...xs), x1 = o.xmax != null ? o.xmax : Math.max(...xs), y0 = o.ymin != null ? o.ymin : Math.min(...ys), y1 = o.ymax != null ? o.ymax : Math.max(...ys);
  const px = v => L + (W - L - R0) * (x1 > x0 ? (v - x0) / (x1 - x0) : 0.5), py = v => top + (H - top - B0) * (1 - (y1 > y0 ? (v - y0) / (y1 - y0) : 0.5));
  let g = '<rect x="' + L + '" y="' + top + '" width="' + (W - L - R0) + '" height="' + (H - top - B0) + '" class="frame"/>';
  for(let k = 0; k <= 4; k++){ const vx = x0 + (x1 - x0) * k / 4, vy = y0 + (y1 - y0) * k / 4;
    g += T(px(vx), H - B0 + 16, num(vx, 1), ' class="ax" text-anchor="middle"') + T(L - 6, py(vy) + 4, num(vy, 1), ' class="ax" text-anchor="end"'); }
  if(o.vx != null) g += '<line x1="' + px(o.vx) + '" y1="' + top + '" x2="' + px(o.vx) + '" y2="' + (H - B0) + '" class="thr"/>';
  if(o.hy != null) g += '<line x1="' + L + '" y1="' + py(o.hy) + '" x2="' + (W - R0) + '" y2="' + py(o.hy) + '" class="thr"/>';
  pts.forEach(p => {
    g += '<circle cx="' + px(p.x).toFixed(1) + '" cy="' + py(p.y).toFixed(1) + '" r="5.5" fill="' + (p.col || "#1f5c8a") + '" fill-opacity="' + (p.hollow ? 0 : 0.8) + '" stroke="' + (p.col || "#1f5c8a") + '" stroke-width="1.5"' + (p.key ? ' data-key="' + p.key + '"' : "") + (p.item ? ' data-item="' + p.item + '"' : "") + "><title>" + esc(p.label + ": " + num(p.x) + " / " + num(p.y)) + "</title></circle>";
    if(o.labels) g += T(px(p.x) + 7, py(p.y) - 6, p.short || p.label, ' class="plab"');
  });
  g += T(L + (W - L - R0) / 2, H - 6, o.xl, ' class="lab" text-anchor="middle"') + '<text transform="translate(13 ' + ((H - B0) / 2 + top) + ') rotate(-90)" class="lab" text-anchor="middle">' + esc(o.yl) + "</text>";
  return svg(W, H, g);
}
function stack(cnt, w){
  const n = sum(cnt); if(!n) return "";
  const W = w || 140; let x = 0, g = "";
  cnt.forEach((c, s) => { if(!c) return; const ww = W * c / n; g += '<rect x="' + x.toFixed(1) + '" y="0" width="' + ww.toFixed(1) + '" height="14" class="h' + s + '"><title>Stufe ' + s + ": " + c + " (" + pct(c / n) + ")</title></rect>"; if(ww > 16) g += T(x + ww / 2, 11, String(c), ' class="stk" text-anchor="middle"'); x += ww; });
  return svg(W, 14, g, "mini");
}

/* ---------- views ---------- */
const R = {};
const legendScore = () => '<div class="legend an-leg"><span><i class="h0"></i>0 ' + esc(scaleLabel(0)) + '</span><span><i class="h1"></i>1 ' + esc(scaleLabel(1)) + '</span><span><i class="h2"></i>2 ' + esc(scaleLabel(2)) + '</span><span><i class="h3"></i>3 ' + esc(scaleLabel(3)) + '</span><span><i class="h2 c1"></i>schraffiert: Confidence 1 (dicht) oder 2 (licht)</span><span><i class="h2 e"></i>Punkt: Belegtext vorhanden</span></div>';

R.ov = function(){
  const iu = withItems(), du = withDims(), st = itemStats(iu);
  const allAns = []; iu.forEach(u => ITEMS.forEach(it => { if(u.sc[it.id] != null) allAns.push([it, u.sc[it.id], u.cf[it.id], u.ev[it.id]]); }));
  const dimVals = du.flatMap(u => DIMS.map(d => u.d[d.id]).filter(v => v != null));
  const capped = du.filter(u => (u.ko || []).length).length;
  const kpi = (v, t, hot) => '<div class="kpi' + (hot ? " hot" : "") + '"><b>' + v + "</b><span>" + t + "</span></div>";
  let h = '<div class="kpis">' +
    kpi(U.length, "Abgaben in der Auswahl") + kpi(new Set(U.map(u => nk(u.name))).size, "Regionen") + kpi(new Set(UB.map(u => u.country).filter(Boolean)).size, "Länder") +
    kpi(U.filter(u => u.d).length, "vollständig ausgefüllt") + kpi(num(mean(iu.map(u => u.conf).filter(v => v != null))), "mittlere Confidence (1 bis 3)") +
    kpi(dimVals.length ? pct(dimVals.filter(v => v >= READY).length / dimVals.length) : "k. A.", "Dimensionswerte auf Stufe 2 oder höher") +
    kpi(capped + " von " + du.length, "Profile mit K.O.-Kappung", capped > 0) +
    kpi(allAns.length ? pct(allAns.filter(a => (a[3] || "").length >= 3).length / allAns.length) : "k. A.", "Antworten mit Belegtext") + "</div>";
  h += '<div class="card"><div class="tools"><h3 class="grow mt0">Dimensionswerte aller Regionen</h3><span class="small">Klick auf einen Punkt öffnet das Regionsprofil</span></div>' + stripChart(du) +
    '<div class="legend an-leg"><span><i class="dot"></i>Region</span>' + (ST.base ? '<span><i class="dot hollow"></i>Erstanwendung</span>' : "") + '<span><i class="medl"></i>Median</span><span><i class="dia"></i>Mittel</span><span><i class="thrl"></i>Readiness-Schwelle (Stufe 2)</span></div></div>';
  /* distribution of levels per dimension */
  const rows = DIMS.map(d => { const cnt = [0, 0, 0, 0]; allAns.forEach(a => { if(a[0].dim === d.id) cnt[a[1]]++; }); return [d, cnt]; });
  h += '<div class="cols2"><div class="card"><h3 class="mt0">Verteilung der Stufen je Dimension (alle Item-Antworten)</h3><table class="an-t"><tbody>' +
    rows.map(([d, cnt]) => '<tr><td class="t-' + d.id + '"><b>' + d.id + "</b> " + esc(d.name) + "</td><td>" + stack(cnt, 300) + '</td><td class="num">' + sum(cnt) + "</td></tr>").join("") + "</tbody></table>" + legendScore() + "</div>";
  /* quadrants */
  h += '<div class="card"><h3 class="mt0">Score und Confidence (Item-Antworten je Quadrant)</h3><table class="an-t"><thead><tr><th>Dimension</th>' + QORDER.map(q => '<th class="right">' + QUAD[q][0] + "</th>").join("") + "</tr></thead><tbody>" +
    DIMS.map(d => { const c = {}; let n = 0; allAns.forEach(a => { if(a[0].dim !== d.id) return; const q = quadrant(a[1], a[2]); if(q){ c[q] = (c[q] || 0) + 1; n++; } });
      return '<tr><td class="t-' + d.id + '"><b>' + d.id + "</b></td>" + QORDER.map(q => '<td class="num right">' + (c[q] || 0) + ' <span class="small">' + (n ? pct((c[q] || 0) / n) : "") + "</span></td>").join("") + "</tr>"; }).join("") +
    '</tbody></table><p class="small mb0">Hoher Score ab Stufe 2, hohe Confidence ab 2 (wie im Tool). Blinde Flecken zeigen, wo Regionen weder gut aufgestellt sind noch es genau wissen.</p></div></div>';
  /* weakest / strongest items and K.O. */
  const ok = st.filter(s => s.n);
  const weak = ok.slice().sort((a, b) => a.mean - b.mean).slice(0, 6), strong = ok.slice().sort((a, b) => b.mean - a.mean).slice(0, 6);
  const li = s => '<tr class="row" data-item="' + s.id + '"><td><b>' + s.id + "</b> " + esc(s.title) + (s.ko ? ' <span class="kotag">K.O.</span>' : "") + '</td><td class="num right">' + num(s.mean) + "</td><td>" + stack(s.cnt, 120) + "</td></tr>";
  h += '<div class="cols2"><div class="card"><h3 class="mt0">Größte Lücken: niedrigste Item-Mittelwerte</h3><table class="an-t"><tbody>' + weak.map(li).join("") + '</tbody></table></div><div class="card"><h3 class="mt0">Stärken: höchste Item-Mittelwerte</h3><table class="an-t"><tbody>' + strong.map(li).join("") + "</tbody></table></div></div>";
  const koRows = [...KO].filter(id => IT[id]).map(id => { const v = iu.map(u => u.sc[id]).filter(s => s != null); const z = iu.filter(u => u.sc[id] === 0); return [id, v.length, z]; });
  h += '<div class="cols2"><div class="card"><h3 class="mt0">K.O.-Kriterien</h3><table class="an-t"><thead><tr><th>Item</th><th class="right">auf Stufe 0</th><th>Regionen</th></tr></thead><tbody>' +
    koRows.map(([id, n, z]) => '<tr class="row" data-item="' + id + '"><td><b>' + id + "</b> " + esc(IT[id].title) + '</td><td class="num right">' + z.length + " von " + n + " (" + (n ? pct(z.length / n) : "k. A.") + ')</td><td class="small">' + esc(z.map(u => u.label).join(", ")) + "</td></tr>").join("") + "</tbody></table></div>";
  /* where to start across regions */
  const cnt = {}; const comp = iu.filter(u => u.nAns === ITEMS.length);
  comp.forEach(u => gapItems(u).slice(0, 5).forEach(g => { cnt[g.it.id] = (cnt[g.it.id] || 0) + 1; }));
  const top = Object.entries(cnt).sort((a, b) => b[1] - a[1]).slice(0, 8);
  h += '<div class="card"><h3 class="mt0">Wo ansetzen: Items, die am häufigsten unter den fünf größten Lücken einer Region sind</h3><table class="an-t"><thead><tr><th>Item</th><th class="right">Regionen</th><th></th></tr></thead><tbody>' +
    top.map(([id, c]) => '<tr class="row" data-item="' + id + '"><td><b>' + id + "</b> " + esc(IT[id].title) + '</td><td class="num right">' + c + " von " + comp.length + '</td><td><span class="cov"><i data-w="' + (comp.length ? c / comp.length * 100 : 0).toFixed(0) + '"></i></span></td></tr>').join("") +
    '</tbody></table><p class="small mb0">Gewichtete Lücke zur Stufe 2 wie auf der Ergebnisseite des Tools: Dimensionsgewicht × Itemgewicht × (2 − Stufe), K.O.-Items auf 0 zuerst.</p></div></div>';
  return h;
};

R.hm = function(){
  const iu = withItems(); if(!iu.length) return '<div class="card">Keine Item-Antworten in der Auswahl.</div>';
  let items = ITEMS.filter(it => !ST.hmDim || it.dim === ST.hmDim);
  const st = Object.fromEntries(itemStats(iu).map(s => [s.id, s]));
  if(ST.hmSortC === "mean") items = items.slice().sort((a, b) => (a.dim === b.dim ? 0 : DIMS.findIndex(d => d.id === a.dim) - DIMS.findIndex(d => d.id === b.dim)) || ((st[a.id].mean ?? 9) - (st[b.id].mean ?? 9)));
  const rows = iu.slice();
  const avg = u => { const v = items.map(it => u.sc[it.id]).filter(s => s != null); return v.length ? mean(v) : -1; };
  if(ST.hmSortR === "country") rows.sort((a, b) => a.country.localeCompare(b.country, "de") || a.label.localeCompare(b.label, "de"));
  else if(ST.hmSortR === "mean") rows.sort((a, b) => avg(b) - avg(a));
  else if(DIMS.some(d => d.id === ST.hmSortR)) rows.sort((a, b) => ((b.d && b.d[ST.hmSortR]) ?? -1) - ((a.d && a.d[ST.hmSortR]) ?? -1));
  else rows.sort((a, b) => a.label.localeCompare(b.label, "de"));
  const opt = (v, t, cur) => '<option value="' + v + '"' + (cur === v ? " selected" : "") + ">" + t + "</option>";
  const val = (u, it) => { const s = u.sc[it.id], c = u.cf[it.id];
    if(ST.hmMode === "conf") return [c == null ? "" : String(c), "hc q" + (c || "x")];
    if(ST.hmMode === "quad"){ const q = quadrant(s, c); return [q ? QUAD[q][1] : "", "hc qd-" + (q || "x")]; }
    return [s == null ? "" : String(s), hc(s, c, (u.ev[it.id] || "").length >= 3)]; };
  const dimsShown = DIMS.filter(d => items.some(it => it.dim === d.id));
  let h = '<div class="card noprint"><div class="tools">' +
    '<select data-st="hmMode">' + opt("score", "Anzeige: Stufe", ST.hmMode) + opt("conf", "Anzeige: Confidence", ST.hmMode) + opt("quad", "Anzeige: Quadrant", ST.hmMode) + "</select>" +
    '<select data-st="hmDim"><option value="">Alle Dimensionen</option>' + DIMS.map(d => opt(d.id, d.id + " " + d.name, ST.hmDim)).join("") + "</select>" +
    '<select data-st="hmSortR">' + opt("name", "Zeilen nach Name", ST.hmSortR) + opt("country", "Zeilen nach Land", ST.hmSortR) + opt("mean", "Zeilen nach Mittel der Items", ST.hmSortR) + DIMS.map(d => opt(d.id, "Zeilen nach " + d.id, ST.hmSortR)).join("") + "</select>" +
    '<select data-st="hmSortC">' + opt("order", "Spalten in Item-Reihenfolge", ST.hmSortC) + opt("mean", "Spalten nach Mittelwert", ST.hmSortC) + "</select>" +
    '<span class="grow"></span><button data-act="csv-matrix">Matrix (CSV)</button></div>' +
    (ST.hmMode === "score" ? legendScore() : ST.hmMode === "conf" ? '<div class="legend an-leg"><span><i class="q1"></i>1 Low</span><span><i class="q2"></i>2 Medium</span><span><i class="q3"></i>3 High</span></div>' :
      '<div class="legend an-leg">' + QORDER.map(q => '<span><i class="qd-' + q + '"></i>' + QUAD[q][1] + " " + QUAD[q][0] + "</span>").join("") + "</div>") +
    '<p class="small mb0">Klick auf eine Zelle zeigt Belegtext und Ankertexte, Klick auf eine Region das Profil, Klick auf einen Item-Kopf die Item-Auswertung.</p></div>';
  h += '<div class="card hmwrap"><table class="hm"><thead><tr><th class="rh"></th>' + dimsShown.map(d => '<th class="dg t-' + d.id + '" colspan="' + items.filter(it => it.dim === d.id).length + '">' + d.id + "</th>").join("") + '<th class="dg" colspan="' + DIMS.length + '">Dimensionswerte</th></tr>' +
    '<tr><th class="rh">Region</th>' + items.map(it => '<th class="ih" data-item="' + it.id + '" title="' + esc(it.title) + '">' + it.id.split("-")[1] + (KO.has(it.id) ? "!" : "") + "</th>").join("") + DIMS.map(d => '<th class="ih t-' + d.id + '">' + d.id + "</th>").join("") + "</tr></thead><tbody>";
  rows.forEach(u => {
    h += '<tr><td class="rh" data-key="' + u.key + '"><b>' + esc(u.label) + '</b><span class="small"> ' + esc(u.country) + "</span></td>" +
      items.map(it => { const [t, c] = val(u, it); return '<td class="' + c + '" data-key="' + u.key + '" data-cell="' + it.id + '">' + t + "</td>"; }).join("") +
      DIMS.map(d => '<td class="dv ' + (u.d ? "h" + lvl(u.d[d.id]) : "hx") + '">' + (u.d ? num(u.d[d.id]) : "") + "</td>").join("") + "</tr>";
  });
  const foot = (lab, f, d) => '<tr class="ft"><td class="rh">' + lab + "</td>" + items.map(it => '<td class="num">' + num(f(st[it.id]), d) + "</td>").join("") +
    DIMS.map(dd => { const v = rows.filter(u => u.d).map(u => u.d[dd.id]).filter(x => x != null); return '<td class="num">' + num(lab === "Mittel" ? mean(v) : lab === "SD" ? sd(v) : lab === "Median" ? median(v) : v.length, lab === "n" ? 0 : d) + "</td>"; }).join("") + "</tr>";
  h += "</tbody><tfoot>" + foot("Mittel", s => s.mean, 1) + foot("Median", s => s.median, 1) + foot("SD", s => s.sd, 1) + foot("n", s => s.n, 0) + "</tfoot></table></div>";
  return h;
};

R.it = function(){
  const iu = withItems(), st = itemStats(iu);
  const cols = [["order","Item"],["dim","Dim."],["w","Gewicht"],["n","n"],["mean","Mittel"],["median","Median"],["sd","SD"],["dist","Verteilung 0 bis 3"],["below","unter Stufe 2"],["cmean","Conf."],["evq","Belegtext"],["irc","r Rest"]];
  const key = ST.itemSort, dir = ST.itemDir;
  const val = s => key === "order" ? s.idx : key === "dim" ? s.idx : key === "dist" ? s.mean : s[key];
  const rows = st.slice().sort((a, b) => ((val(a) ?? -9) - (val(b) ?? -9)) * dir);
  const low = (INS && INS.metaValidation && INS.metaValidation.lowConfidenceItemThreshold) || 1.5;
  let h = "";
  if(ST.itemSel && IT[ST.itemSel]) h += itemDetail(IT[ST.itemSel], iu, st.find(s => s.id === ST.itemSel));
  h += '<div class="card"><div class="tools"><h3 class="grow mt0">Item-Statistik (' + iu.length + ' Abgaben mit Item-Antworten)</h3><button data-act="csv-items">Item-Statistik (CSV)</button></div><div class="scrollx"><table class="an-t sortable"><thead><tr>' +
    cols.map(([k, t]) => '<th data-sort="' + k + '" class="' + (k === key ? "sorted" + (dir > 0 ? " asc" : " desc") : "") + (["order","dim","dist"].includes(k) ? "" : " right") + '">' + t + "</th>").join("") + "</tr></thead><tbody>" +
    rows.map(s => '<tr class="row' + (s.id === ST.itemSel ? " sel" : "") + '" data-item="' + s.id + '"><td><b>' + s.id + "</b> " + esc(s.title) + (s.ko ? ' <span class="kotag">K.O.</span>' : "") + '</td><td class="t-' + s.dim + '">' + s.dim + '</td><td class="num right">' + (s.w == null ? "" : pct(s.w)) +
      '</td><td class="num right">' + s.n + '</td><td class="num right">' + num(s.mean) + '</td><td class="num right">' + num(s.median, 1) + '</td><td class="num right">' + num(s.sd) + "</td><td>" + stack(s.cnt, 130) +
      '</td><td class="num right">' + pct(s.below) + '</td><td class="num right' + (s.cmean != null && s.cmean < low ? " warnv" : "") + '">' + num(s.cmean) + '</td><td class="num right">' + pct(s.evq) + '</td><td class="num right">' + (s.irc == null ? "k. A." : num(s.irc)) + "</td></tr>").join("") +
    '</tbody></table></div><p class="small mb0">Gewicht: Anteil am Dimensionswert. Conf.: mittlere Confidence, rot unter ' + num(low, 1) + " (Anker prüfen). r Rest: Korrelation mit dem Mittel der übrigen Items der Dimension, nur beschreibend; der Index ist formativ, daraus folgt keine Reliabilitätsaussage.</p></div>";
  return h;
};
function itemDetail(it, iu, s){
  const byLvl = [0, 1, 2, 3].map(l => iu.filter(u => u.sc[it.id] === l));
  const confBy = [0, 1, 2, 3].map(l => mean(byLvl[l].map(u => u.cf[it.id]).filter(c => c != null)));
  let h = '<div class="card rvbox"><div class="dh"><div><h3 class="mt0">' + it.id + " " + esc(it.title) + (KO.has(it.id) ? ' <span class="kotag">K.O.</span>' : "") + '</h3><p class="small m0">' + esc(dimName(it.dim)) + (it.question ? ". " + esc(it.question) : "") + '</p></div><button data-act="item-close">Schließen</button></div>' +
    '<div class="kpis mt10"><div class="kpi"><b>' + num(s.mean) + '</b><span>Mittel (Median ' + num(s.median, 1) + ")</span></div><div class=\"kpi\"><b>" + pct(s.below) + '</b><span>unter Stufe 2</span></div><div class="kpi"><b>' + num(s.cmean) + '</b><span>mittlere Confidence</span></div><div class="kpi"><b>' + pct(s.evq) + "</b><span>mit Belegtext</span></div></div>";
  h += '<table class="an-t"><thead><tr><th>Stufe</th><th>Ankertext</th><th class="right">Regionen</th><th class="right">Conf.</th></tr></thead><tbody>' +
    [0, 1, 2, 3].map(l => '<tr><td><span class="sc ' + "h" + l + '">' + l + "</span> " + esc(scaleLabel(l)) + '</td><td class="small">' + esc((it.anchors || [])[l] || "") + '</td><td class="num right">' + byLvl[l].length + '</td><td class="num right">' + num(confBy[l]) + "</td></tr>").join("") + "</tbody></table>";
  h += '<div class="tools mt10"><h3 class="grow">Belegtexte nach Stufe</h3><label class="small"><input type="checkbox" data-st="evOnly"' + (ST.evOnly ? " checked" : "") + '> nur mit Belegtext</label><button data-act="csv-item-ev" data-item="' + it.id + '">Belegtexte dieses Items (CSV)</button></div>';
  [3, 2, 1, 0].forEach(l => {
    const us = ST.evOnly ? byLvl[l].filter(u => (u.ev[it.id] || "").length >= 3) : byLvl[l];
    if(!us.length) return;
    h += '<p class="small mb0"><b>Stufe ' + l + " " + esc(scaleLabel(l)) + "</b></p>" + us.map(u => '<div class="evrow"><span class="evreg" data-key="' + u.key + '">' + esc(u.label) + '</span> <span class="small">Conf. ' + (u.cf[it.id] || "k. A.") + "</span> " + codeChips(u, it.id, false) + ' <button class="linkbtn small" data-key="' + u.key + '" data-cell="' + it.id + '">kodieren</button>' +
      ((u.ev[it.id] || "").length ? '<div class="ev">' + esc(u.ev[it.id]) + "</div>" : '<div class="ev none">kein Belegtext</div>') + "</div>").join("");
  });
  return h + "</div>";
}

R.rg = function(){
  const pool = UB;
  let u = pool.find(x => x.key === ST.region) || pool[0];
  if(!u) return '<div class="card">Keine Region in der Auswahl.</div>';
  ST.region = u.key;
  const others = withDims().filter(x => x.key !== u.key);
  let cmp = null, cmpLab = "", cmpUnit = null;
  if(ST.cmpTo === "mean" || ST.cmpTo === "median"){ const f = ST.cmpTo === "mean" ? mean : median; cmp = Object.fromEntries(DIMS.map(d => [d.id, f(others.map(x => x.d[d.id]).filter(v => v != null))])); cmpLab = (ST.cmpTo === "mean" ? "Mittel" : "Median") + " der übrigen " + others.length; }
  else if(ST.cmpTo !== "none"){ cmpUnit = unitByKey(ST.cmpTo); if(cmpUnit && cmpUnit.d){ cmp = cmpUnit.d; cmpLab = cmpUnit.label; } }
  const itemCmp = id => { if(cmpUnit) return cmpUnit.sc[id] ?? null; const v = withItems().filter(x => x.key !== u.key).map(x => x.sc[id]).filter(s => s != null); return ST.cmpTo === "median" ? median(v) : ST.cmpTo === "none" ? null : mean(v); };
  const opt = (v, t, cur) => '<option value="' + v + '"' + (cur === v ? " selected" : "") + ">" + esc(t) + "</option>";
  let h = '<div class="card noprint"><div class="tools"><select data-st="region" class="grow">' + pool.map(x => opt(x.key, x.label + (x.country ? ", " + x.country : "") + (x.d ? "" : " (unvollständig)"), u.key)).join("") + "</select>" +
    '<select data-st="cmpTo">' + opt("mean", "Vergleich: Mittel der übrigen", ST.cmpTo) + opt("median", "Vergleich: Median der übrigen", ST.cmpTo) + opt("none", "Ohne Vergleich", ST.cmpTo) +
    '<optgroup label="Mit einer Region">' + pool.filter(x => x.key !== u.key && x.d).map(x => opt(x.key, x.label, ST.cmpTo)).join("") + "</optgroup></select>" +
    '<label class="small"><input type="checkbox" data-st="anchors"' + (ST.anchors ? " checked" : "") + "> Ankertexte zeigen</label>" +
    (u.base ? "" : '<button data-act="open-sub" data-row="' + u.row + '">Abgabe öffnen</button><button data-act="csv-region">Region (CSV)</button>') + '<button data-act="print">Drucken</button></div></div>';
  h += '<div class="card"><h2 class="mt0">' + esc(u.label) + '</h2><dl class="meta">' +
    [["Land", u.country], ["Gebietsart", u.scope], ["NUTS", (u.nuts || []).join(", ")], ["Gebiet", u.areaDesc], ["Ausgefüllt von", u.roles], ["Abgeschlossen", u.completed ? new Date(u.completed).toLocaleString("de-DE") : u.date],
     ["Bearbeitungszeit", u.minutes != null ? u.minutes + " Minuten" : ""], ["Fassung", u.base ? "Erstanwendung" : "Revision " + u.rev + ", Zeile " + u.row], ["Status", u.status + (u.review ? " (" + u.review + ")" : "")],
     ["Mittlere Confidence", u.conf != null ? num(u.conf) : ""], ["K.O. ausgelöst", (u.ko || []).join(", ") || "keins"]]
      .filter(x => x[1]).map(([a, b]) => "<dt>" + a + "</dt><dd>" + esc(b) + "</dd>").join("") + "</dl></div>";
  if(u.d){
    h += '<div class="cols2"><div class="card"><h3 class="mt0">Dimensionswerte mit Unsicherheitsband</h3>' + dimBars(u, cmp) + '<div class="legend an-leg"><span><i class="thrl"></i>Schwelle Stufe 2</span>' + (cmp ? '<span><i class="cmpl"></i>' + esc(cmpLab) + "</span>" : "") + "</div>" +
      '<table class="an-t mt10"><thead><tr><th>Dimension</th><th class="right">Wert</th><th class="right">Band</th><th class="right">Vergleich</th><th class="right">Differenz</th></tr></thead><tbody>' +
      DIMS.map(d => '<tr><td class="t-' + d.id + '"><b>' + d.id + "</b> " + esc(d.name) + '</td><td class="num right">' + num(u.d[d.id]) + '</td><td class="num right">± ' + num(u.band[d.id]) + '</td><td class="num right">' + (cmp ? num(cmp[d.id]) : "") + '</td><td class="num right ' + (cmp && cmp[d.id] != null ? (u.d[d.id] - cmp[d.id] >= 0 ? "pos" : "neg") : "") + '">' + (cmp && cmp[d.id] != null ? (u.d[d.id] - cmp[d.id] >= 0 ? "+" : "") + num(u.d[d.id] - cmp[d.id]) : "") + "</td></tr>").join("") + "</tbody></table></div>" +
      '<div class="card"><h3 class="mt0">Netzdiagramm</h3>' + radar([{ d:u.d, col:"#1f5c8a", label:u.label }].concat(cmp ? [{ d:cmp, col:"#d9822b", label:cmpLab, dash:true }] : []), 320) +
      '<div class="legend an-leg"><span><i class="dot"></i>' + esc(u.label) + "</span>" + (cmp ? '<span><i class="dot or"></i>' + esc(cmpLab) + "</span>" : "") + "</div></div></div>";
  }
  if(u.base) return h + '<div class="card small">Aus der Erstanwendung liegen in der Konsole nur die Dimensionswerte vor; Item-Antworten und Belegtexte stehen in den Unterlagen der Masterarbeit.</div>';
  /* gaps and quadrants */
  const gaps = gapItems(u), qc = {}; ITEMS.forEach(it => { const q = quadrant(u.sc[it.id], u.cf[it.id]); if(q) qc[q] = (qc[q] || 0) + 1; });
  h += '<div class="cols2"><div class="card"><h3 class="mt0">Wo ansetzen: die fünf größten Lücken zur Stufe 2</h3>' + (gaps.length ? '<ol class="gaps">' + gaps.slice(0, 5).map(g => '<li><b>' + g.it.id + "</b> " + esc(g.it.title) + (g.ko ? ' <span class="kotag">K.O.</span>' : "") +
      '<span class="small"> Stufe ' + g.s + ", Conf. " + (g.c || "k. A.") + "</span>" + ((g.it.anchors || [])[g.s + 1] ? '<div class="small">Nächste Stufe ' + (g.s + 1) + ": " + esc(g.it.anchors[g.s + 1]) + "</div>" : "") + "</li>").join("") + "</ol>" : '<p class="small">Alle Items auf Stufe 2 oder höher.</p>') + '<p class="small mb0">' + gaps.length + " Items unter Stufe 2.</p></div>" +
    '<div class="card"><h3 class="mt0">Score und Confidence</h3><div class="quads">' + QORDER.map(q => '<div class="quad qd-' + q + '"><b>' + (qc[q] || 0) + "</b><span>" + QUAD[q][0] + "</span></div>").join("") + "</div></div></div>";
  /* items */
  h += '<div class="card"><h3 class="mt0">Alle Items mit Belegtexten</h3><table class="an-t items-r"><thead><tr><th>Item</th><th>Stufe</th><th>Conf.</th><th>Quadrant</th><th class="right">' + (ST.cmpTo === "none" ? "" : "Vergleich") + "</th><th>Belegtext</th></tr></thead><tbody>";
  DIMS.forEach(d => {
    h += '<tr class="ghead"><td colspan="6" class="t-' + d.id + '"><b>' + d.id + " " + esc(d.name) + "</b>" + (u.d ? " " + num(u.d[d.id]) : "") + "</td></tr>";
    ITEMS.filter(it => it.dim === d.id).forEach(it => {
      const s = u.sc[it.id], c = u.cf[it.id], q = quadrant(s, c), ic = itemCmp(it.id);
      h += '<tr><td class="row" data-item="' + it.id + '"><b>' + it.id + "</b> " + esc(it.title) + (KO.has(it.id) ? ' <span class="kotag">K.O.</span>' : "") + '</td><td><span class="sc h' + (s == null ? "x" : s) + '">' + (s == null ? "" : s) + '</span></td><td class="num">' + (c || "") + "</td><td>" + (q ? '<span class="chip qd-' + q + '">' + QUAD[q][0] + "</span>" : "") +
        '</td><td class="num right ' + (ic != null && s != null ? (s - ic >= 0 ? "pos" : "neg") : "") + '">' + (ic != null && s != null ? (s - ic >= 0 ? "+" : "") + num(s - ic, 1) : "") + "</td><td>" +
        ((u.ev[it.id] || "").length ? '<div class="ev">' + esc(u.ev[it.id]) + "</div>" : '<div class="ev none">kein Belegtext</div>') +
        ((u.ev[it.id] || "").length ? '<div class="mt6">' + codeChips(u, it.id, false) + ' <button class="linkbtn small" data-key="' + u.key + '" data-cell="' + it.id + '">kodieren</button></div>' : "") +
        (ST.anchors && s != null && (it.anchors || [])[s] ? '<div class="anch"><b>Anker Stufe ' + s + ":</b> " + esc(it.anchors[s]) + "</div>" : "") + "</td></tr>";
    });
  });
  h += "</tbody></table></div>";
  /* history */
  const hist = ALL.filter(x => !x.test && (x.sid === u.sid || nk(x.name) === nk(u.name)) && x.d).sort((a, b) => (a.completed || "").localeCompare(b.completed || "") || a.rev - b.rev);
  const bh = BASE.filter(b => nk(b.name) === nk(u.name));
  if(hist.length + bh.length > 1) h += '<div class="card"><h3 class="mt0">Verlauf dieser Region</h3><table class="an-t"><thead><tr><th>Datum</th><th>Fassung</th>' + DIMS.map(d => '<th class="right">' + d.id + "</th>").join("") + '<th class="right">Conf.</th><th>Status</th></tr></thead><tbody>' +
    bh.map(b => "<tr><td>" + esc(b.date) + "</td><td>Erstanwendung</td>" + DIMS.map(d => '<td class="num right">' + num(b.d[d.id]) + "</td>").join("") + '<td class="num right">' + num(b.conf) + "</td><td></td></tr>").join("") +
    hist.map(x => '<tr class="' + (x.key === u.key ? "sel" : "") + '"><td>' + esc(x.date) + "</td><td>" + (x.sid === u.sid ? "Revision " + x.rev : "andere Abgabe #" + x.row) + "</td>" + DIMS.map(d => '<td class="num right">' + num(x.d[d.id]) + "</td>").join("") + '<td class="num right">' + num(x.conf) + '</td><td class="small">' + esc(x.status) + "</td></tr>").join("") + "</tbody></table></div>";
  return h;
};

R.cp = function(){
  const pool = UB;
  ST.cmp = ST.cmp.filter(k => pool.some(u => u.key === k));
  const sel = ST.cmp.map(k => pool.find(u => u.key === k)).filter(Boolean);
  let h = '<div class="card noprint"><div class="tools"><select data-act="cmp-add" class="grow"><option value="">Region hinzufügen (bis 8)</option>' + pool.filter(u => !ST.cmp.includes(u.key)).map(u => '<option value="' + u.key + '">' + esc(u.label + (u.country ? ", " + u.country : "")) + "</option>").join("") + "</select>" +
    (sel.length ? '<button data-act="cmp-clear">Auswahl leeren</button><button data-act="csv-cmp">Vergleich (CSV)</button>' : "") + '</div><div class="tools mt10">' +
    sel.map((u, j) => '<span class="cchip"><i data-col="' + j + '" class="sw sw' + (j % PAL.length) + '"></i>' + esc(u.label) + ' <button class="linkbtn" data-act="cmp-rm" data-key="' + u.key + '">entfernen</button></span>').join("") + "</div></div>";
  /* second assessments of the same area */
  const prs = [], iu = withItems();
  for(let i = 0; i < iu.length; i++) for(let j = i + 1; j < iu.length; j++){
    const a = iu[i], b = iu[j]; if(a.sid === b.sid) continue;
    const sameNuts = (a.nuts || []).some(n => (b.nuts || []).includes(n)), sameName = nk(a.name) === nk(b.name);
    if(!sameNuts && !sameName) continue;
    const ids = ITEMS.filter(it => a.sc[it.id] != null && b.sc[it.id] != null).map(it => it.id); if(ids.length < 5) continue;
    const x = ids.map(id => a.sc[id]), y = ids.map(id => b.sc[id]);
    prs.push({ a, b, n:ids.length, ex:x.filter((v, k) => v === y[k]).length / ids.length, adj:x.filter((v, k) => Math.abs(v - y[k]) <= 1).length / ids.length, mad:mean(x.map((v, k) => Math.abs(v - y[k]))), kw:kappaW(x, y), why:sameNuts ? "gleicher NUTS-Code" : "gleicher Name" });
  }
  h += '<div class="card"><h3 class="mt0">Zweitbewertungen: mehrere Abgaben für dasselbe Gebiet</h3>' + (prs.length ? '<table class="an-t"><thead><tr><th>Abgabe A</th><th>Abgabe B</th><th>Grund</th><th class="right">Items</th><th class="right">genau gleich</th><th class="right">höchstens 1 Stufe</th><th class="right">mittl. Abstand</th><th class="right">gew. Kappa</th><th></th></tr></thead><tbody>' +
    prs.map(p => "<tr><td>" + esc(p.a.label) + "</td><td>" + esc(p.b.label) + '</td><td class="small">' + p.why + '</td><td class="num right">' + p.n + '</td><td class="num right">' + pct(p.ex) + '</td><td class="num right">' + pct(p.adj) + '</td><td class="num right">' + num(p.mad) + '</td><td class="num right">' + num(p.kw) + '</td><td><button data-act="cmp-pair" data-a="' + p.a.key + '" data-b="' + p.b.key + '">vergleichen</button></td></tr>').join("") +
    '</tbody></table><p class="small mb0">Gewichtetes Kappa (quadratisch) über die gemeinsam beantworteten Items. Laut Vorgehen zählt bis zur gemeinsamen Abgabe die Bewertung des Aufgabenträgers; die andere ist Zweitbewertung.</p>' : '<p class="small mb0">Keine Abgaben verschiedener Stellen für dasselbe Gebiet (gleicher NUTS-Code oder Name) in der Auswahl.</p>') + "</div>";
  if(sel.length < 2) return h + '<div class="card small">Für den Vergleich mindestens zwei Regionen hinzufügen.</div>';
  const dsel = sel.filter(u => u.d);
  h += '<div class="cols2"><div class="card"><h3 class="mt0">Dimensionswerte</h3>' + groupBars(dsel) + "</div>" + '<div class="card"><h3 class="mt0">Netzdiagramm</h3>' + radar(dsel.map(u => ({ d:u.d, col:PAL[sel.indexOf(u) % PAL.length], label:u.label })), 330) + "</div></div>";
  const isel = sel.filter(u => !u.base);
  if(isel.length >= 2){
    const rows = ITEMS.map(it => { const v = isel.map(u => u.sc[it.id]).filter(s => s != null); return { it, v, spread:v.length > 1 ? Math.max(...v) - Math.min(...v) : null }; });
    h += '<div class="card"><div class="tools"><h3 class="grow mt0">Items im Vergleich</h3><span class="small">Zeilen mit großer Spannweite sind markiert; Klick auf eine Zelle zeigt den Belegtext</span></div><div class="hmwrap"><table class="an-t cmpt"><thead><tr><th>Item</th>' +
      isel.map(u => '<th class="center"><i class="sw sw' + (sel.indexOf(u) % PAL.length) + '"></i> ' + esc(u.label) + "</th>").join("") + '<th class="right">Spannweite</th></tr></thead><tbody>';
    DIMS.forEach(d => {
      h += '<tr class="ghead"><td colspan="' + (isel.length + 2) + '" class="t-' + d.id + '"><b>' + d.id + " " + esc(d.name) + "</b></td></tr>";
      rows.filter(r => r.it.dim === d.id).forEach(r => {
        h += '<tr class="' + (r.spread >= 2 ? "wide" : "") + '"><td class="row" data-item="' + r.it.id + '"><b>' + r.it.id + "</b> " + esc(r.it.title) + "</td>" +
          isel.map(u => '<td class="' + hc(u.sc[r.it.id], u.cf[r.it.id], (u.ev[r.it.id] || "").length >= 3) + '" data-key="' + u.key + '" data-cell="' + r.it.id + '">' + (u.sc[r.it.id] ?? "") + "</td>").join("") + '<td class="num right">' + (r.spread ?? "") + "</td></tr>";
      });
    });
    h += "</tbody></table></div>" + legendScore() + "</div>";
  }
  return h;
};

R.x = function(){
  const du = withDims(), iu = withItems();
  const opt = (v, t, cur) => '<option value="' + v + '"' + (cur === v ? " selected" : "") + ">" + esc(t) + "</option>";
  /* groups */
  const gf = { country:u => u.country || "ohne Land", scope:u => u.scope || "ohne Angabe", status:u => u.base ? "Erstanwendung" : (u.review || "noch nicht entschieden"),
    ko:u => (u.ko || []).length ? "K.O. ausgelöst" : "ohne K.O.", conf:u => u.conf == null ? "k. A." : u.conf < 1.75 ? "Confidence unter 1,75" : u.conf < 2.25 ? "Confidence 1,75 bis 2,25" : "Confidence ab 2,25",
    wave:u => u.base ? "Erstanwendung 2026" : (u.formatVersion >= 2 ? "Europäische Erhebung 2026/27" : "Format 1") }[ST.grp] || (u => u.country);
  const groups = new Map(); du.forEach(u => { const k = gf(u); if(!groups.has(k)) groups.set(k, []); groups.get(k).push(u); });
  const gl = [...groups.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0], "de"));
  let h = '<div class="card"><div class="tools"><h3 class="grow mt0">Gruppenvergleich</h3><select data-st="grp">' + opt("country", "nach Land", ST.grp) + opt("scope", "nach Gebietsart", ST.grp) + opt("status", "nach Freigabe", ST.grp) + opt("ko", "nach K.O.-Kappung", ST.grp) + opt("conf", "nach mittlerer Confidence", ST.grp) + opt("wave", "nach Erhebung", ST.grp) +
    '</select><button data-act="csv-groups">Gruppen (CSV)</button></div><table class="an-t"><thead><tr><th>Gruppe</th><th class="right">n</th>' + DIMS.map(d => '<th class="right t-' + d.id + '">' + d.id + "</th>").join("") + '<th class="right">Conf.</th><th class="right">Dim. ab Stufe 2</th></tr></thead><tbody>' +
    gl.map(([k, us]) => { const all = us.flatMap(u => DIMS.map(d => u.d[d.id]));
      return "<tr><td><b>" + esc(k) + '</b></td><td class="num right">' + us.length + "</td>" + DIMS.map(d => { const v = us.map(u => u.d[d.id]); const m = mean(v); return '<td class="num right"><span class="sc h' + lvl(m) + '">' + num(m) + "</span>" + (v.length > 1 ? ' <span class="small">± ' + num(sd(v)) + "</span>" : "") + "</td>"; }).join("") +
        '<td class="num right">' + num(mean(us.map(u => u.conf).filter(v => v != null))) + '</td><td class="num right">' + pct(all.filter(v => v >= READY).length / all.length) + "</td></tr>"; }).join("") +
    '</tbody></table><p class="small mb0">Mittelwerte der Dimensionswerte mit Standardabweichung. Kleine Gruppen nur als Hinweis lesen.</p></div>';
  /* dimension correlations + scatter */
  const vars = DIMS.map(d => [d.id, d.id + " " + d.name, u => u.d ? u.d[d.id] : null]).concat([["conf", "mittlere Confidence", u => u.conf], ["min", "Bearbeitungszeit (Minuten)", u => u.minutes], ["n", "Anzahl Belegtexte", u => u.base ? null : ITEMS.filter(it => (u.ev[it.id] || "").length >= 3).length]])
    .concat(ITEMS.map(it => [it.id, it.id + " " + it.title, u => u.base ? null : u.sc[it.id]]));
  const V = Object.fromEntries(vars.map(v => [v[0], v]));
  h += '<div class="cols2"><div class="card"><h3 class="mt0">Korrelationen der Dimensionen (Spearman)</h3><table class="an-t corr"><thead><tr><th></th>' + DIMS.map(d => '<th class="center">' + d.id + "</th>").join("") + "</tr></thead><tbody>" +
    DIMS.map(a => '<tr><td class="t-' + a.id + '"><b>' + a.id + "</b></td>" + DIMS.map(b => { if(a.id === b.id) return '<td class="center small">1</td>'; const [x, y] = pairs(du, u => u.d[a.id], u => u.d[b.id]); const r = spearman(x, y);
      return '<td class="center cc" data-act="sc-set" data-x="' + a.id + '" data-y="' + b.id + '"><svg class="anc cbox" viewBox="0 0 60 26"' + NSX + '><rect width="60" height="26" rx="5" fill="' + corrColor(r) + '"/>' + T(30, 17, r == null ? "k. A." : num(r), ' text-anchor="middle" class="' + (r != null && Math.abs(r) > 0.6 ? "inv" : "") + '"') + '</svg><div class="small">n ' + x.length + "</div></td>"; }).join("") + "</tr>").join("") +
    '</tbody></table><p class="small mb0">Klick auf eine Zelle zeigt das Streudiagramm. Bei wenigen Regionen sind die Werte unsicher.</p></div>';
  const X = V[ST.scX] || V.PG, Y = V[ST.scY] || V.TSQ;
  const sp = du.concat(iu.filter(u => !u.d)).filter(u => X[2](u) != null && Y[2](u) != null);
  const [sx, sy] = [sp.map(X[2]), sp.map(Y[2])];
  const isScore = k => DIMS.some(d => d.id === k) || !!IT[k];
  h += '<div class="card"><div class="tools"><h3 class="grow mt0">Streudiagramm</h3></div><div class="tools"><select data-st="scX" class="grow">' + vars.map(v => opt(v[0], "x: " + v[1], ST.scX)).join("") + '</select><select data-st="scY" class="grow">' + vars.map(v => opt(v[0], "y: " + v[1], ST.scY)).join("") + "</select></div>" +
    (sp.length >= 2 ? scatter(sp.map(u => ({ x:X[2](u) + (IT[X[0]] ? (((u.row || 3) * 7) % 5 - 2) * 0.03 : 0), y:Y[2](u) + (IT[Y[0]] ? (((u.row || 5) * 11) % 5 - 2) * 0.03 : 0), label:u.label, short:u.name.slice(0, 18), key:u.key, col:u.base ? "#d9822b" : "#1f5c8a", hollow:u.base })),
      { xl:X[1], yl:Y[1], labels:sp.length <= 30, xmin:isScore(X[0]) ? 0 : null, xmax:isScore(X[0]) ? 3 : null, ymin:isScore(Y[0]) ? 0 : null, ymax:isScore(Y[0]) ? 3 : null, vx:isScore(X[0]) ? READY : null, hy:isScore(Y[0]) ? READY : null }) +
      '<p class="small mb0">n = ' + sp.length + ", Spearman r = " + num(spearman(sx, sy)) + ", Pearson r = " + num(pearson(sx, sy)) + (IT[X[0]] || IT[Y[0]] ? ". Item-Stufen leicht versetzt, damit gleiche Werte sichtbar bleiben." : "") + "</p>" : '<p class="small">Zu wenige Werte.</p>') + "</div></div>";
  /* instrument: score vs confidence per item */
  const st = itemStats(iu).filter(s => s.n), low = (INS && INS.metaValidation && INS.metaValidation.lowConfidenceItemThreshold) || 1.5;
  h += '<div class="cols2"><div class="card"><h3 class="mt0">Instrument: Mittelwert und Confidence je Item</h3>' + (st.length ? scatter(st.map(s => ({ x:s.mean, y:s.cmean, label:s.id + " " + s.title, short:s.id, item:s.id, col:DIMCOL[s.dim] || "#1f5c8a" })),
      { xl:"mittlere Stufe", yl:"mittlere Confidence", labels:true, xmin:0, xmax:3, ymin:1, ymax:3, vx:READY, hy:low }) : "") +
    '<p class="small mb0">Items unterhalb der Linie (mittlere Confidence unter ' + num(low, 1) + "): " + esc(st.filter(s => s.cmean != null && s.cmean < low).map(s => s.id).join(", ") || "keine") + ". Dort sind die Anker womöglich unklar oder das Wissen fehlt in den Regionen.</p></div>";
  /* item correlation heatmap */
  const ids = ITEMS.map(it => it.id), cs = 16, L0 = 46, W = L0 + ids.length * cs + 4;
  let g = "";
  ids.forEach((a, i) => { g += T(L0 - 4, 30 + i * cs + 12, a, ' class="ax" text-anchor="end"') + '<text transform="translate(' + (L0 + i * cs + 11) + ' 26) rotate(-90)" class="ax">' + a + "</text>";
    ids.forEach((b, j) => { let r = 1, n = 0; if(i !== j){ const [x, y] = pairs(iu, u => u.sc[a], u => u.sc[b]); r = spearman(x, y); n = x.length; }
      g += '<rect x="' + (L0 + j * cs) + '" y="' + (30 + i * cs) + '" width="' + (cs - 1) + '" height="' + (cs - 1) + '" fill="' + (i === j ? "#dde3ea" : corrColor(r)) + '"><title>' + a + " × " + b + ": " + (i === j ? "1" : num(r) + ", n " + n) + "</title></rect>"; }); });
  h += '<div class="card"><h3 class="mt0">Korrelationen der Items (Spearman)</h3>' + svg(W, 34 + ids.length * cs, g, "corrmap") + '<div class="legend an-leg"><span><i class="cneg"></i>negativ</span><span><i class="czero"></i>um 0</span><span><i class="cpos"></i>positiv</span><span>Zahl beim Darüberfahren</span></div></div></div>';
  h += clusterCard(du, iu);
  return h;
};
function clusterCard(du, iu){
  const opt = (v, t, cur) => '<option value="' + v + '"' + (String(cur) === String(v) ? " selected" : "") + ">" + t + "</option>";
  const items = ST.clBasis === "items";
  const units = items ? iu.filter(u => u.nAns === ITEMS.length) : du;
  const vars = items ? ITEMS.map(it => u => u.sc[it.id]) : DIMS.map(d => u => u.d[d.id]);
  let h = '<div class="card"><div class="tools"><h3 class="grow mt0">Clusteranalyse (Ward, z-standardisiert) und MDS-Karte</h3><select data-st="clBasis">' + opt("dims", "Basis: 4 Dimensionswerte", ST.clBasis) + opt("items", "Basis: " + ITEMS.length + " Item-Stufen", ST.clBasis) +
    '</select><select data-st="clK">' + [2, 3, 4, 5, 6].map(k => opt(k, k + " Cluster", ST.clK)).join("") + "</select>" + (units.length >= 3 ? '<button data-act="csv-cluster">Cluster (CSV)</button>' : "") + "</div>";
  if(units.length < 4) return h + '<p class="small">Mindestens vier vollständige Profile nötig (jetzt ' + units.length + ").</p></div>";
  const X = zData(units, vars), t = ward(X), k = Math.min(+ST.clK || 3, units.length - 1), cl = cutTree(t, k), ord = leafOrder(t), co = mds(X);
  CL = { units, cl };
  /* dendrogram */
  const W = 560, rowH = 18, H = 20 + units.length * rowH, L = 220, hmax = t.merges[t.merges.length - 1].h || 1, xh = h0 => L + (W - L - 20) * h0 / hmax;
  const ypos = new Map(); ord.forEach((leaf, i) => ypos.set(leaf, 14 + i * rowH));
  let g = "";
  ord.forEach(leaf => { const u = units[leaf]; g += '<circle cx="' + (L - 6) + '" cy="' + ypos.get(leaf) + '" r="5" fill="' + PAL[cl[leaf] % PAL.length] + '"/>' + T(L - 16, ypos.get(leaf) + 4, u.label.slice(0, 32), ' class="lab clk" text-anchor="end" data-key="' + u.key + '"'); });
  const xpos = new Map(); for(let i = 0; i < units.length; i++) xpos.set(i, L);
  t.merges.forEach(m => { const ya = ypos.get(m.a), yb = ypos.get(m.b), xa = xpos.get(m.a), xb = xpos.get(m.b), xm = xh(m.h);
    g += '<path d="M' + xa.toFixed(1) + " " + ya + " H" + xm.toFixed(1) + " V" + yb + " H" + xb.toFixed(1) + '" class="dend"/>'; ypos.set(m.id, (ya + yb) / 2); xpos.set(m.id, xm); });
  const cutH = t.merges.length >= k ? (t.merges[t.merges.length - k].h + (t.merges[t.merges.length - k + 1] ? t.merges[t.merges.length - k + 1].h : t.merges[t.merges.length - k].h)) / 2 : null;
  if(cutH != null && k > 1) g += '<line x1="' + xh(cutH).toFixed(1) + '" y1="4" x2="' + xh(cutH).toFixed(1) + '" y2="' + (H - 4) + '" class="thr"/>';
  h += '<div class="cols2"><div>' + svg(W, H, g) + '</div><div>' + (co ? scatter(units.map((u, i) => ({ x:co[i][0], y:co[i][1], label:u.label + ", Cluster " + (cl[i] + 1), short:u.name.slice(0, 16), key:u.key, col:PAL[cl[i] % PAL.length], hollow:u.base })), { xl:"MDS-Achse 1", yl:"MDS-Achse 2", labels:units.length <= 30 }) : "") + "</div></div>";
  /* cluster profiles */
  const groups = [...new Set(cl)].sort((a, b) => a - b);
  h += '<table class="an-t mt10"><thead><tr><th>Cluster</th><th class="right">n</th>' + DIMS.map(d => '<th class="right t-' + d.id + '">' + d.id + "</th>").join("") + "<th>Regionen</th></tr></thead><tbody>" +
    groups.map(c => { const us = units.filter((_, i) => cl[i] === c), dm = us.filter(u => u.d);
      return '<tr><td><i class="sw sw' + (c % PAL.length) + '"></i> <b>' + (c + 1) + '</b></td><td class="num right">' + us.length + "</td>" + DIMS.map(d => { const m = mean(dm.map(u => u.d[d.id])); return '<td class="num right"><span class="sc h' + (m == null ? "x" : lvl(m)) + '">' + num(m) + "</span></td>"; }).join("") +
        '<td class="small">' + esc(us.map(u => u.label).join(", ")) + "</td></tr>"; }).join("") +
    '</tbody></table><p class="small mb0">Agglomerativ nach Ward auf z-standardisierten Werten, euklidische Distanz; die MDS-Karte (klassische Skalierung) zeigt dieselben Distanzen in zwei Dimensionen. Bei wenigen Regionen ist die Lösung instabil; ' + (items ? "nur vollständig ausgefüllte Abgaben." : "Erstanwendung einbeziehbar.") + "</p></div>";
  return h;
}
let CL = null;

R.tm = function(){
  const iu = withItems();
  const opt = (v, t, cur) => '<option value="' + v + '"' + (String(cur) === String(v) ? " selected" : "") + ">" + esc(t) + "</option>";
  const docs = [];
  iu.forEach(u => ITEMS.forEach(it => { const e = u.ev[it.id] || ""; if(e.length < 3) return; if(ST.tDim && it.dim !== ST.tDim) return; if(ST.tItem && it.id !== ST.tItem) return; if(ST.tLvl !== "" && String(u.sc[it.id]) !== String(ST.tLvl)) return; docs.push({ u, it, e }); }));
  const tok = s => (s.toLowerCase().match(/[\p{L}][\p{L}\p{N}-]{2,}/gu) || []).filter(w => !STOP.has(w) && !/^\d+$/.test(w));
  const df = new Map(), tf = new Map(), regs = new Map();
  docs.forEach(d => { let w = tok(d.e); if(ST.bigram) w = w.slice(1).map((x, i) => w[i] + " " + x); const seen = new Set();
    w.forEach(x => { tf.set(x, (tf.get(x) || 0) + 1); if(!seen.has(x)){ seen.add(x); df.set(x, (df.get(x) || 0) + 1); if(!regs.has(x)) regs.set(x, new Set()); regs.get(x).add(d.u.key); } }); });
  const top = [...df.entries()].sort((a, b) => b[1] - a[1] || (tf.get(b[0]) - tf.get(a[0]))).slice(0, 60);
  const max = top.length ? top[0][1] : 1;
  let h = '<div class="card noprint"><div class="tools"><select data-st="tDim"><option value="">Alle Dimensionen</option>' + DIMS.map(d => opt(d.id, d.id + " " + d.name, ST.tDim)).join("") + "</select>" +
    '<select data-st="tItem" class="grow"><option value="">Alle Items</option>' + ITEMS.filter(it => !ST.tDim || it.dim === ST.tDim).map(it => opt(it.id, it.id + " " + it.title, ST.tItem)).join("") + "</select>" +
    '<select data-st="tLvl"><option value="">Alle Stufen</option>' + [0, 1, 2, 3].map(l => opt(String(l), "Stufe " + l, ST.tLvl)).join("") + "</select>" +
    '<label class="small"><input type="checkbox" data-st="bigram"' + (ST.bigram ? " checked" : "") + "> Wortpaare</label>" +
    '<input type="search" data-st="term" placeholder="Begriff suchen" value="' + esc(ST.term) + '"></div><p class="small mb0">' + docs.length + " Belegtexte aus " + new Set(docs.map(d => d.u.key)).size + " Abgaben. Gezählt wird, in wie vielen Belegtexten ein Begriff vorkommt; Füllwörter (deutsch und englisch) sind ausgeblendet.</p></div>";
  h += '<div class="cols2"><div class="card"><h3 class="mt0">Häufigste Begriffe</h3><table class="an-t"><thead><tr><th>Begriff</th><th class="right">Belegtexte</th><th class="right">Regionen</th><th></th></tr></thead><tbody>' +
    top.map(([w, c]) => '<tr class="row' + (w === ST.term ? " sel" : "") + '" data-term="' + esc(w) + '"><td><b>' + esc(w) + '</b></td><td class="num right">' + c + '</td><td class="num right">' + regs.get(w).size + '</td><td><span class="cov"><i data-w="' + (c / max * 100).toFixed(0) + '"></i></span></td></tr>').join("") + "</tbody></table></div>";
  const term = nk(ST.term);
  const hits = term ? docs.filter(d => d.e.toLowerCase().includes(term)) : [];
  const mark = s => { if(!term) return esc(s); const i = s.toLowerCase().indexOf(term); if(i < 0) return esc(s); return esc(s.slice(0, i)) + "<mark>" + esc(s.slice(i, i + term.length)) + "</mark>" + mark(s.slice(i + term.length)); };
  h += '<div class="card"><div class="tools"><h3 class="grow mt0">' + (term ? "Fundstellen für „" + esc(ST.term) + "“ (" + hits.length + ")" : "Begriff anklicken oder suchen") + "</h3>" + (hits.length ? '<button data-act="csv-term">Fundstellen (CSV)</button>' : "") + "</div>" +
    hits.slice(0, 200).map(d => '<div class="evrow"><span class="evreg" data-key="' + d.u.key + '">' + esc(d.u.label) + '</span> <span class="small"><b>' + d.it.id + "</b> " + esc(d.it.title) + ", Stufe " + d.u.sc[d.it.id] + ", Conf. " + (d.u.cf[d.it.id] || "k. A.") + '</span><div class="ev">' + mark(d.e) + "</div></div>").join("") + (hits.length > 200 ? '<p class="small">Erste 200 von ' + hits.length + ".</p>" : "") + "</div></div>";
  TERMHITS = hits;
  return h;
};
let TERMHITS = [];

R.ex = function(){
  const b = (act, t, d) => '<tr><td><button data-act="' + act + '">' + t + '</button></td><td class="small">' + d + "</td></tr>";
  return '<div class="card"><h3 class="mt0">Exporte der aktuellen Auswahl</h3><p class="small">Alle Dateien als CSV mit Semikolon und Dezimalkomma (öffnet direkt in Excel). Es gilt die Auswahl oben: ' + U.length + " Abgaben" + (ST.base ? " plus Erstanwendung, wo nur Dimensionswerte gebraucht werden" : "") + '.</p><table class="an-t"><tbody>' +
    b("csv-matrix", "Datenmatrix (breit)", "Eine Zeile je Abgabe: Metadaten, Dimensionswerte mit Band, mittlere Confidence, K.O., je Item Stufe und Confidence. Für R, SPSS oder Excel.") +
    b("csv-long", "Langformat mit Belegtexten", "Eine Zeile je Abgabe und Item: Stufe, Confidence, Quadrant, Gewicht, Belegtext.") +
    b("csv-items", "Item-Statistik", "Je Item n, Mittel, Median, SD, Verteilung, Anteil unter Stufe 2, mittlere Confidence, Belegtext-Quote, Korrelation mit dem Rest der Dimension.") +
    b("csv-dims", "Dimensionswerte", "Je Abgabe (und Erstanwendung, falls einbezogen) die vier Werte mit Band und Stufenklasse.") +
    b("csv-gaps", "Lücken je Region", "Je Abgabe alle Items unter Stufe 2 mit Rang, gewichteter Lücke und Ankertext der nächsten Stufe.") +
    b("csv-corr", "Korrelationen", "Spearman-Korrelationen aller Dimensionen und Items mit n.") +
    b("csv-codes", "Kodierte Belegtexte", "Eine Zeile je Code und Belegtext: Region, Item, Stufe, Confidence, Code, Beschreibung, Belegtext, kodiert von und am.") +
    b("csv-codemat", "Code × Item", "Häufigkeit jedes Codes je Item (Kreuztabelle).") +
    "</tbody></table></div>" +
    '<div class="card small">Rohdaten (JSON) und die bisherige Tabelle gibt es weiter unter Abgaben, die Belegtextsuche unter Belegtexte.</div>';
};

/* ---------- coding of evidence texts ---------- */
let CODES = { codebook:[], codes:[] }, CI = new Map();
function indexCodes(){ CI = new Map(); for(const c of CODES.codes){ const k = c.sid + "|" + c.item; if(!CI.has(k)) CI.set(k, []); CI.get(k).push(c.code); } updateCodeList(); }
const codesOf = (u, id) => u && !u.base ? (CI.get(u.sid + "|" + id) || []) : [];
function updateCodeList(){
  let dl = document.getElementById("anCodeList");
  if(!dl){ dl = document.createElement("datalist"); dl.id = "anCodeList"; document.body.appendChild(dl); }
  dl.innerHTML = CODES.codebook.map(c => '<option value="' + esc(c.code) + '">').join("");
}
const codeChips = (u, id, edit) => codesOf(u, id).map(c => '<span class="cdchip">' + esc(c) + (edit ? ' <button class="cdx" data-act="code-rm" data-sid="' + esc(u.sid) + '" data-item="' + id + '" data-code="' + esc(c) + '" title="Code entfernen">×</button>' : "") + "</span>").join("");
const codeInput = (u, id) => u.base ? "" : '<span class="cdadd"><input list="anCodeList" class="cdin" data-sid="' + esc(u.sid) + '" data-item="' + id + '" placeholder="Code hinzufügen"><button data-act="code-add" data-sid="' + esc(u.sid) + '" data-item="' + id + '">+</button></span>';
async function codeAct(body){
  try { CODES = await SA.api("codes", { method:"POST", body:JSON.stringify(body) }); indexCodes(); }
  catch(err){ if(err.message !== "abgemeldet") alert("Kodierung nicht gespeichert: " + err.message); return; }
  const side = document.getElementById("anSide"), open = side && !side.classList.contains("hidden") ? [side.dataset.key, side.dataset.item] : null;
  const y = window.scrollY; render(); window.scrollTo(0, y);
  if(open && open[0]) cellPanel(open[0], open[1]);
}
function codeStats(units){
  const byCode = new Map();
  for(const u of units){ if(u.base) continue; for(const it of ITEMS){ for(const c of codesOf(u, it.id)){
    if(!byCode.has(c)) byCode.set(c, []); byCode.get(c).push({ u, it, s:u.sc[it.id], c:u.cf[it.id], e:u.ev[it.id] || "" }); } } }
  return byCode;
}
R.kd = function(){
  const iu = withItems(), byCode = codeStats(iu), opt = (v, t, cur) => '<option value="' + esc(v) + '"' + (String(cur) === String(v) ? " selected" : "") + ">" + esc(t) + "</option>";
  const segs = []; iu.forEach(u => ITEMS.forEach(it => { if((u.ev[it.id] || "").length >= 3) segs.push({ u, it }); }));
  const coded = segs.filter(x => codesOf(x.u, x.it.id).length).length;
  const book = CODES.codebook.slice().sort((a, b) => (byCode.get(b.code) || []).length - (byCode.get(a.code) || []).length || a.code.localeCompare(b.code, "de"));
  let h = '<div class="kpis"><div class="kpi"><b>' + CODES.codebook.length + '</b><span>Codes im Codebuch</span></div><div class="kpi"><b>' + coded + " von " + segs.length + '</b><span>Belegtexte der Auswahl kodiert</span></div><div class="kpi"><b>' + pct(segs.length ? coded / segs.length : null) +
    '</b><span>Fortschritt</span></div><div class="kpi"><b>' + [...byCode.values()].reduce((s, l) => s + l.length, 0) + "</b><span>Kodierungen in der Auswahl</span></div></div>";
  h += '<div class="card"><div class="tools"><h3 class="grow mt0">Codebuch</h3><input id="cdNew" list="anCodeList" placeholder="Neuer Code, z. B. Nahverkehrsplan vorhanden"><input id="cdDesc" class="grow" placeholder="Beschreibung oder Kodierregel (optional)"><button class="primary" data-act="code-define">Anlegen</button>' +
    (book.length ? '<button data-act="csv-codes">Kodierte Belegtexte (CSV)</button><button data-act="csv-codemat">Code × Item (CSV)</button>' : "") + "</div>" +
    (book.length ? '<table class="an-t mt10"><thead><tr><th>Code</th><th>Beschreibung</th><th class="right">Belegtexte</th><th class="right">Regionen</th>' + DIMS.map(d => '<th class="right t-' + d.id + '">' + d.id + "</th>").join("") + '<th class="right">mittl. Stufe</th><th></th></tr></thead><tbody>' +
      book.map(c => { const l = byCode.get(c.code) || [], sv = l.map(x => x.s).filter(v => v != null);
        return '<tr class="row' + (ST.code === c.code ? " sel" : "") + '" data-codesel="' + esc(c.code) + '"><td><span class="cdchip">' + esc(c.code) + '</span></td><td class="small">' + esc(c.description || "") + '</td><td class="num right">' + l.length + '</td><td class="num right">' + new Set(l.map(x => x.u.sid)).size + "</td>" +
          DIMS.map(d => '<td class="num right">' + (l.filter(x => x.it.dim === d.id).length || "") + "</td>").join("") + '<td class="num right">' + num(mean(sv)) + '</td><td class="nowrap"><button class="linkbtn" data-act="code-desc" data-code="' + esc(c.code) + '">Beschreibung</button> <button class="linkbtn" data-act="code-rename" data-code="' + esc(c.code) + '">umbenennen</button> <button class="linkbtn" data-act="code-del" data-code="' + esc(c.code) + '">löschen</button></td></tr>'; }).join("") +
      '</tbody></table><p class="small mb0">Zahlen beziehen sich auf die Auswahl oben. Codes gelten je Abgabe (submissionId) und Item, also auch für spätere Fassungen derselben Abgabe. Klick auf eine Zeile zeigt die Belegtexte des Codes.</p>' : '<p class="small">Noch keine Codes. Lege oben einen an oder vergib Codes direkt im Arbeitsplatz unten, in der Matrix (Klick auf eine Zelle) oder im Regionsprofil.</p>') + "</div>";
  if(ST.code && byCode.has(ST.code)){
    const l = byCode.get(ST.code), cnt = [0, 0, 0, 0]; l.forEach(x => { if(x.s != null) cnt[x.s]++; });
    h += '<div class="card rvbox"><div class="dh"><div><h3 class="mt0">Code „' + esc(ST.code) + "“: " + l.length + ' Belegtexte</h3><p class="small m0">Stufen der kodierten Items: ' + stack(cnt, 200) + '</p></div><button data-act="code-close">Schließen</button></div>' +
      l.slice().sort((a, b) => ITEMS.indexOf(a.it) - ITEMS.indexOf(b.it) || a.u.label.localeCompare(b.u.label, "de")).map(x => '<div class="evrow"><span class="evreg" data-key="' + x.u.key + '">' + esc(x.u.label) + '</span> <span class="small"><b>' + x.it.id + "</b> " + esc(x.it.title) + ", Stufe " + (x.s ?? "k. A.") + ", Conf. " + (x.c || "k. A.") + "</span> " + codeChips(x.u, x.it.id, true) +
        '<div class="ev">' + esc(x.e || "kein Belegtext") + "</div></div>").join("") + "</div>";
  }
  /* cross tables */
  if(book.length){
    const codesUsed = book.filter(c => (byCode.get(c.code) || []).length);
    h += '<div class="cols2"><div class="card"><h3 class="mt0">Code × Stufe</h3><table class="an-t"><thead><tr><th>Code</th>' + [0, 1, 2, 3].map(l => '<th class="right">Stufe ' + l + "</th>").join("") + "</tr></thead><tbody>" +
      codesUsed.map(c => { const l = byCode.get(c.code); return '<tr><td><span class="cdchip">' + esc(c.code) + "</span></td>" + [0, 1, 2, 3].map(v => { const n = l.filter(x => x.s === v).length; return '<td class="num right"><span class="sc ' + (n ? "h" + v : "hx") + '">' + (n || "") + "</span></td>"; }).join("") + "</tr>"; }).join("") +
      '</tbody></table><p class="small mb0">Zeigt, ob ein Inhalt (z. B. „Machbarkeitsstudie“) eher bei niedrigen oder hohen Stufen genannt wird; nützlich zum Schärfen der Ankertexte.</p></div>' +
      '<div class="card"><h3 class="mt0">Code × Item (häufigste Paare)</h3><table class="an-t"><thead><tr><th>Code</th><th>Item</th><th class="right">Belegtexte</th></tr></thead><tbody>' +
      (() => { const m = new Map(); codesUsed.forEach(c => byCode.get(c.code).forEach(x => { const k = c.code + "|" + x.it.id; m.set(k, (m.get(k) || 0) + 1); }));
        return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([k, n]) => { const [c, id] = k.split("|"); return '<tr class="row" data-item="' + id + '"><td><span class="cdchip">' + esc(c) + "</span></td><td><b>" + id + "</b> " + esc(IT[id].title) + '</td><td class="num right">' + n + "</td></tr>"; }).join(""); })() +
      "</tbody></table></div></div>";
  }
  /* workbench */
  const pool = segs.filter(x => (!ST.kDim || x.it.dim === ST.kDim) && (!ST.kItem || x.it.id === ST.kItem) && (ST.kAll || !codesOf(x.u, x.it.id).length));
  h += '<div class="card"><div class="tools"><h3 class="grow mt0">Arbeitsplatz: ' + (ST.kAll ? "alle" : "noch unkodierte") + " Belegtexte (" + pool.length + ')</h3><select data-st="kDim"><option value="">Alle Dimensionen</option>' + DIMS.map(d => opt(d.id, d.id + " " + d.name, ST.kDim)).join("") + "</select>" +
    '<select data-st="kItem"><option value="">Alle Items</option>' + ITEMS.filter(it => !ST.kDim || it.dim === ST.kDim).map(it => opt(it.id, it.id + " " + it.title, ST.kItem)).join("") + "</select>" +
    '<label class="small"><input type="checkbox" data-st="kAll"' + (ST.kAll ? " checked" : "") + "> auch bereits kodierte</label></div>" +
    '<p class="small">Code eintippen (bestehende werden vorgeschlagen) und mit Enter oder + vergeben. Mehrere Codes je Belegtext sind möglich.</p>' +
    pool.sort((a, b) => ITEMS.indexOf(a.it) - ITEMS.indexOf(b.it) || a.u.label.localeCompare(b.u.label, "de")).slice(0, 60).map(x => '<div class="evrow"><span class="evreg" data-key="' + x.u.key + '">' + esc(x.u.label) + '</span> <span class="small"><b>' + x.it.id + "</b> " + esc(x.it.title) + ", Stufe " + (x.u.sc[x.it.id] ?? "k. A.") + ", Conf. " + (x.u.cf[x.it.id] || "k. A.") + "</span>" +
      '<div class="ev">' + esc(x.u.ev[x.it.id]) + '</div><div class="tools mt6">' + codeChips(x.u, x.it.id, true) + codeInput(x.u, x.it.id) + "</div></div>").join("") + (pool.length > 60 ? '<p class="small">Erste 60 von ' + pool.length + "; nach dem Kodieren rücken die nächsten nach.</p>" : "") + "</div>";
  return h;
};

/* ---------- response (Rücklauf), from the outreach data ---------- */
let OS = null, osLoading = null;
function loadOS(force){
  if(OS && !force) return Promise.resolve(OS);
  if(!osLoading) osLoading = SA.api("outreach/state").then(d => { OS = d; return d; }).finally(() => { osLoading = null; });
  return osLoading;
}
const INV = new Set(["invite", "partner", "multiplier", "other"]);
function lineChart(series, from, to){
  const W = 820, H = 260, L = 44, B0 = 34, top = 14, R0 = 120, d0 = Date.parse(from), d1 = Math.max(Date.parse(to), d0 + 864e5);
  const ymax = Math.max(1, ...series.flatMap(s => s.pts.map(p => p[1])));
  const px = t => L + (W - L - R0) * (t - d0) / (d1 - d0), py = v => top + (H - top - B0) * (1 - v / ymax);
  let g = "";
  for(let k = 0; k <= 4; k++){ const v = Math.round(ymax * k / 4); g += '<line x1="' + L + '" y1="' + py(v) + '" x2="' + (W - R0) + '" y2="' + py(v) + '" class="grid"/>' + T(L - 6, py(v) + 4, String(v), ' class="ax" text-anchor="end"'); }
  const days = (d1 - d0) / 864e5, step = days > 120 ? 30 : days > 40 ? 7 : days > 10 ? 2 : 1;
  for(let t = d0; t <= d1; t += step * 864e5) g += T(px(t), H - B0 + 16, new Date(t).toLocaleDateString("de-DE", { day:"2-digit", month:"2-digit" }), ' class="ax" text-anchor="middle"');
  series.forEach(s => {
    if(!s.pts.length) return;
    let d = "M" + px(d0).toFixed(1) + " " + py(0).toFixed(1); let last = 0;
    s.pts.forEach(([t, v]) => { t = Math.max(t, d0); d += " H" + px(t).toFixed(1) + " V" + py(v).toFixed(1); last = v; });
    d += " H" + px(d1).toFixed(1);
    g += '<path d="' + d + '" fill="none" stroke="' + s.col + '" stroke-width="2.2"/>' + T(W - R0 + 6, py(last) + 4, s.name + " " + last, ' class="lab" fill="' + s.col + '"');
  });
  return svg(W, H, g);
}
R.rl = function(){
  if(!OS){ loadOS().then(() => { if(ST.sub === "rl") render(); }).catch(err => { const b = document.getElementById("anBody"); if(b && ST.sub === "rl") b.innerHTML = '<div class="card err">Kontaktdaten nicht ladbar: ' + esc(err.message) + "</div>"; }); return '<div class="card">Kontakte und Versand werden geladen …</div>'; }
  const subs = OS.submissions || [], cs = (OS.contacts || []).map(c => {
    const ev = c.events || [], inv = ev.filter(e => INV.has(e.kind)).map(e => e.at).sort(), rem = ev.filter(e => e.kind === "reminder").map(e => e.at).sort();
    const sd = (c.submissions || []).map(x => { const s = subs.find(y => y.sid === x.sid); return s ? (s.completed || s.received) : null; }).filter(Boolean).sort();
    return { c, multi:/^Multiplikator:/i.test(c.region || ""), inv:inv[0] || null, rem:rem[0] || null, nRem:rem.length, reply:ev.some(e => e.kind === "reply"), bounce:ev.some(e => e.kind === "bounce") || c.status === "Unzustellbar",
      sub:sd[0] || null, done:!!sd.length || c.status === "Ausgefüllt", declined:c.status === "Abgesagt", optout:!!c.optout };
  });
  const reg = cs.filter(x => !x.multi), sent = reg.filter(x => x.inv);
  const days = sent.filter(x => x.sub).map(x => (Date.parse(x.sub) - Date.parse(x.inv)) / 864e5).filter(v => v >= 0);
  const afterRem = sent.filter(x => x.sub && x.rem && x.sub > x.rem).length;
  const kpi = (v, t) => '<div class="kpi"><b>' + v + "</b><span>" + t + "</span></div>";
  let h = '<div class="kpis">' + kpi(reg.length, "Kontakte (ohne Multiplikatoren)") + kpi(sent.length, "angeschrieben") + kpi(sent.filter(x => x.nRem).length, "erinnert") + kpi(sent.filter(x => x.reply).length, "mit Antwort") +
    kpi(sent.filter(x => x.bounce).length, "unzustellbar") + kpi(reg.filter(x => x.done).length, "mit Abgabe") + kpi(pct(sent.length ? sent.filter(x => x.done).length / sent.length : null), "Rücklaufquote der Angeschriebenen") +
    kpi(days.length ? num(median(days), 0) + " Tage" : "k. A.", "Median Einladung bis Abgabe") + "</div>";
  /* timeline */
  const pts = arr => { const s = arr.filter(Boolean).map(t => Date.parse(t)).sort((a, b) => a - b); return s.map((t, i) => [t, i + 1]); };
  const allSubs = subs.map(s => s.completed || s.received).filter(Boolean);
  const series = [{ name:"angeschrieben", col:"#1f5c8a", pts:pts(sent.map(x => x.inv)) }, { name:"erinnert", col:"#7a4a9e", pts:pts(sent.map(x => x.rem)) }, { name:"Antworten", col:"#a5701a", pts:pts(reg.map(x => x.reply ? ((x.c.events || []).find(e => e.kind === "reply") || {}).at : null)) }, { name:"Abgaben", col:"#1d8a6f", pts:pts(allSubs) }];
  const all = series.flatMap(s => s.pts.map(p => p[0])), invT = series[0].pts.map(p => p[0]);
  const t0 = invT.length ? Math.min(...invT) - 3 * 864e5 : Math.min(...all) - 864e5;
  h += '<div class="card"><h3 class="mt0">Verlauf (kumuliert, ab der ersten Einladung)</h3>' + (all.length ? lineChart(series, new Date(t0).toISOString(), new Date(Math.max(Date.now(), ...all)).toISOString()) : '<p class="small">Noch keine Einladungen oder Abgaben.</p>') +
    '<p class="small mb0">Abgaben: alle eingegangenen (neueste Fassung, ohne Tests), auch ohne zugeordneten Kontakt. ' + (afterRem ? afterRem + " Abgaben kamen nach einer Erinnerung." : "") + "</p></div>";
  /* breakdowns */
  const dims = { wave:["Welle", x => x.c.wave || "ohne"], mailbox:["Postfach", x => x.c.mailbox || "ohne Angabe"], lang:["Sprache", x => x.c.lang || "ohne"], country:["Land", x => x.c.country || "ohne"], av:["AV-Bezug", x => x.c.av ? "mit AV-Bezug" : "ohne AV-Bezug"], level:["Ebene", x => x.c.level || "ohne Angabe"] };
  const by = dims[ST.rlBy] ? ST.rlBy : "wave", [lab, f] = dims[by];
  const groups = new Map(); reg.forEach(x => { const k = f(x); if(!groups.has(k)) groups.set(k, []); groups.get(k).push(x); });
  const gl = [...groups.entries()].sort((a, b) => b[1].length - a[1].length || String(a[0]).localeCompare(String(b[0]), "de"));
  RLROWS = gl.map(([k, l]) => { const s = l.filter(x => x.inv); return [k, l.length, s.length, s.filter(x => x.nRem).length, s.filter(x => x.reply).length, s.filter(x => x.bounce).length, l.filter(x => x.declined).length, l.filter(x => x.done).length, s.length ? s.filter(x => x.done).length / s.length : null]; });
  h += '<div class="card"><div class="tools"><h3 class="grow mt0">Rücklauf nach ' + lab + '</h3><select data-st="rlBy">' + Object.entries(dims).map(([k, [t]]) => '<option value="' + k + '"' + (k === by ? " selected" : "") + ">nach " + t + "</option>").join("") +
    '</select><button data-act="csv-rl">Rücklauf (CSV)</button><button data-act="rl-reload">Kontakte neu laden</button></div><table class="an-t"><thead><tr><th>' + lab + '</th><th class="right">Kontakte</th><th class="right">angeschrieben</th><th class="right">erinnert</th><th class="right">Antwort</th><th class="right">unzustellbar</th><th class="right">abgesagt</th><th class="right">Abgabe</th><th class="right">Quote</th><th></th></tr></thead><tbody>' +
    RLROWS.map(r => "<tr><td><b>" + esc(r[0]) + "</b></td>" + r.slice(1, 8).map(v => '<td class="num right">' + v + "</td>").join("") + '<td class="num right">' + pct(r[8]) + '</td><td><span class="cov"><i data-w="' + ((r[8] || 0) * 100).toFixed(0) + '"></i></span></td></tr>').join("") +
    '</tbody></table><p class="small mb0">Quote: Kontakte mit Abgabe je angeschriebene Kontakte. Eine Abgabe zählt für einen Kontakt, wenn sie über den persönlichen Link, die E-Mail-Adresse oder manuell zugeordnet ist (siehe Kontakte).</p></div>';
  if(days.length) h += '<div class="card"><h3 class="mt0">Zeit von der ersten Einladung bis zur Abgabe</h3><table class="an-t"><tbody><tr><td>Abgaben mit zugeordneter Einladung</td><td class="num right">' + days.length + "</td></tr><tr><td>schnellste</td><td class=\"num right\">" + num(Math.min(...days), 1) + ' Tage</td></tr><tr><td>25 %</td><td class="num right">' + num(quant(days, 0.25), 1) + ' Tage</td></tr><tr><td>Median</td><td class="num right">' + num(median(days), 1) + ' Tage</td></tr><tr><td>75 %</td><td class="num right">' + num(quant(days, 0.75), 1) + " Tage</td></tr><tr><td>innerhalb von 14 Tagen</td><td class=\"num right\">" + pct(days.filter(v => v <= 14).length / days.length) + "</td></tr></tbody></table></div>";
  return h;
};
let RLROWS = [];

/* ---------- exports ---------- */
const metaHead = ["Zeile", "submissionId", "Revision", "Test", "Status", "Freigabe", "Region", "Land", "Gebietsart", "NUTS", "Abgeschlossen", "Minuten", "Rollen"];
const metaRow = u => [u.row, u.sid, u.rev, u.test ? 1 : 0, u.status, u.review, u.name, u.country, u.scope, (u.nuts || []).join(" "), u.completed || u.date, u.minutes, u.roles];
const EX = {
  "csv-matrix": () => download("matrix", metaHead.concat(DIMS.flatMap(d => [d.id, d.id + "_band"]), ["conf", "KO"], ITEMS.map(it => it.id), ITEMS.map(it => it.id + "_conf")),
    U.map(u => metaRow(u).concat(DIMS.flatMap(d => u.d ? [u.d[d.id], u.band[d.id]] : [null, null]), [u.conf, (u.ko || []).join(" ")], ITEMS.map(it => u.sc[it.id]), ITEMS.map(it => u.cf[it.id])))),
  "csv-long": () => download("langformat", ["Region", "Land", "Zeile", "Revision", "Dimension", "Item", "Titel", "K.O.", "Gewicht in der Dimension", "Stufe", "Confidence", "Quadrant", "Belegtext"],
    U.flatMap(u => ITEMS.map(it => { const q = quadrant(u.sc[it.id], u.cf[it.id]); return [u.name, u.country, u.row, u.rev, it.dim, it.id, it.title, KO.has(it.id) ? 1 : 0, u.wn[it.id], u.sc[it.id], u.cf[it.id], q ? QUAD[q][0] : "", (u.ev[it.id] || "").replace(/\r?\n/g, " ")]; }))),
  "csv-items": () => download("items", ["Item", "Titel", "Dimension", "K.O.", "Gewicht", "n", "Mittel", "Median", "SD", "Min", "Max", "Stufe 0", "Stufe 1", "Stufe 2", "Stufe 3", "Anteil unter 2", "mittlere Confidence", "Anteil mit Belegtext", "r mit Rest der Dimension", "n r"],
    itemStats(withItems()).map(s => [s.id, s.title, s.dim, s.ko ? 1 : 0, s.w, s.n, s.mean, s.median, s.sd, s.min, s.max].concat(s.cnt, [s.below, s.cmean, s.evq, s.irc, s.ircn]))),
  "csv-dims": () => download("dimensionen", ["Region", "Land", "Quelle", "Zeile", "Revision", "Datum"].concat(DIMS.flatMap(d => [d.id, d.id + "_band", d.id + "_stufe"]), ["conf", "KO"]),
    withDims().map(u => [u.name, u.country, u.base ? "Erstanwendung" : "Abgabe", u.row, u.rev, u.date].concat(DIMS.flatMap(d => [u.d[d.id], u.band[d.id], lvl(u.d[d.id])]), [u.conf, (u.ko || []).join(" ")]))),
  "csv-gaps": () => download("luecken", ["Region", "Land", "Zeile", "Rang", "Item", "Titel", "Dimension", "Stufe", "Confidence", "K.O. auf 0", "gewichtete Lücke", "Anker nächste Stufe"],
    withItems().flatMap(u => gapItems(u).map((g, i) => [u.name, u.country, u.row, i + 1, g.it.id, g.it.title, g.it.dim, g.s, g.c, g.ko ? 1 : 0, g.prio, (g.it.anchors || [])[g.s + 1] || ""]))),
  "csv-corr": () => { const vars = DIMS.map(d => [d.id, u => u.d ? u.d[d.id] : null]).concat(ITEMS.map(it => [it.id, u => u.base ? null : u.sc[it.id]])); const rows = [];
    const pool = withDims().concat(withItems().filter(u => !u.d));
    for(let i = 0; i < vars.length; i++) for(let j = i + 1; j < vars.length; j++){ const [x, y] = pairs(pool, vars[i][1], vars[j][1]); rows.push([vars[i][0], vars[j][0], spearman(x, y), x.length]); }
    download("korrelationen", ["Variable A", "Variable B", "Spearman r", "n"], rows); },
  "csv-region": () => { const u = unitByKey(ST.region); if(!u) return; download("region_" + nk(u.name).replace(/[^a-z0-9]+/g, "-"), ["Item", "Titel", "Dimension", "Stufe", "Confidence", "Quadrant", "Belegtext", "Anker gewählte Stufe"],
    ITEMS.map(it => { const s = u.sc[it.id], q = quadrant(s, u.cf[it.id]); return [it.id, it.title, it.dim, s, u.cf[it.id], q ? QUAD[q][0] : "", u.ev[it.id], s != null ? (it.anchors || [])[s] || "" : ""]; })); },
  "csv-cmp": () => { const sel = ST.cmp.map(unitByKey).filter(Boolean); download("vergleich", ["Item", "Titel"].concat(sel.map(u => u.label), sel.map(u => u.label + " Conf.")),
    DIMS.map(d => [d.id, d.name].concat(sel.map(u => u.d ? u.d[d.id] : null), sel.map(() => null))).concat(ITEMS.map(it => [it.id, it.title].concat(sel.map(u => u.sc[it.id] ?? null), sel.map(u => u.cf[it.id] ?? null))))); },
  "csv-groups": () => { const rows = []; const t = view.querySelector("#anBody .card table"); if(!t) return;
    t.querySelectorAll("tbody tr").forEach(tr => rows.push([...tr.children].map(td => td.textContent.trim()))); download("gruppen_" + ST.grp, [...t.querySelectorAll("thead th")].map(th => th.textContent.trim()), rows); },
  "csv-cluster": () => { if(!CL) return; download("cluster_" + ST.clBasis + "_k" + ST.clK, ["Region", "Land", "Zeile", "Quelle", "Cluster"].concat(DIMS.map(d => d.id)), CL.units.map((u, i) => [u.name, u.country, u.row, u.base ? "Erstanwendung" : "Abgabe", CL.cl[i] + 1].concat(DIMS.map(d => u.d ? u.d[d.id] : null)))); },
  "csv-codes": () => { const desc = Object.fromEntries(CODES.codebook.map(c => [c.code, c.description || ""])), meta = new Map(CODES.codes.map(c => [c.sid + "|" + c.item + "|" + c.code, c])); const rows = [];
    withItems().forEach(u => ITEMS.forEach(it => codesOf(u, it.id).forEach(c => { const m = meta.get(u.sid + "|" + it.id + "|" + c) || {}; rows.push([u.name, u.country, u.sid, u.row, it.dim, it.id, it.title, u.sc[it.id], u.cf[it.id], c, desc[c], (u.ev[it.id] || "").replace(/\r?\n/g, " "), m.by, m.at]); })));
    download("kodierung", ["Region", "Land", "submissionId", "Zeile", "Dimension", "Item", "Titel", "Stufe", "Confidence", "Code", "Beschreibung", "Belegtext", "kodiert von", "kodiert am"], rows); },
  "csv-codemat": () => { const byCode = codeStats(withItems()), codes = [...byCode.keys()].sort((a, b) => a.localeCompare(b, "de"));
    download("code_item", ["Code"].concat(ITEMS.map(it => it.id), ["gesamt"]), codes.map(c => [c].concat(ITEMS.map(it => byCode.get(c).filter(x => x.it.id === it.id).length), [byCode.get(c).length]))); },
  "csv-rl": () => download("ruecklauf_" + ST.rlBy, ["Gruppe", "Kontakte", "angeschrieben", "erinnert", "Antwort", "unzustellbar", "abgesagt", "Abgabe", "Quote"], RLROWS),
  "csv-term": () => download("fundstellen", ["Region", "Land", "Item", "Titel", "Stufe", "Confidence", "Belegtext"], TERMHITS.map(d => [d.u.name, d.u.country, d.it.id, d.it.title, d.u.sc[d.it.id], d.u.cf[d.it.id], d.e])),
};

/* ---------- side panel: one cell ---------- */
function cellPanel(key, id){
  const u = unitByKey(key), it = IT[id]; if(!u || !it) return;
  const s = u.sc[id], c = u.cf[id], q = quadrant(s, c);
  let p = document.getElementById("anSide");
  if(!p){ p = document.createElement("aside"); p.id = "anSide"; document.body.appendChild(p); p.addEventListener("click", onClick); p.addEventListener("keydown", onCodeKey); }
  p.dataset.key = key; p.dataset.item = id;
  p.innerHTML = '<div class="dh"><div><h2>' + it.id + " " + esc(it.title) + '</h2><p class="small m0">' + esc(u.label) + (u.country ? ", " + esc(u.country) : "") + '</p></div><button data-act="side-close">Schließen</button></div>' +
    (it.question ? '<p class="small">' + esc(it.question) + "</p>" : "") +
    '<div class="tools mt10"><span class="sc h' + (s == null ? "x" : s) + '">' + (s ?? "") + "</span> " + esc(s == null ? "keine Antwort" : "Stufe " + s + " " + scaleLabel(s)) + ", Confidence " + (c || "k. A.") + (q ? ' <span class="chip qd-' + q + '">' + QUAD[q][0] + "</span>" : "") + "</div>" +
    "<h3>Belegtext</h3>" + ((u.ev[id] || "").length ? '<div class="ev">' + esc(u.ev[id]) + "</div>" : '<div class="ev none">kein Belegtext</div>') +
    (u.base ? "" : "<h3>Codes</h3>" + '<div class="tools">' + codeChips(u, id, true) + codeInput(u, id) + "</div>") +
    "<h3>Ankertexte</h3>" + (it.anchors || []).map((a, l) => '<div class="anchrow' + (l === s ? " on" : "") + '"><span class="sc h' + l + '">' + l + "</span> " + esc(a) + "</div>").join("") +
    '<div class="tools mt10"><button data-act="go-item" data-item="' + id + '">Alle Regionen zu ' + id + '</button><button data-act="go-region" data-key="' + key + '">Regionsprofil</button></div>';
  p.classList.remove("hidden");
}

/* ---------- events ---------- */
function setST(k, v){
  if(["clK"].includes(k)) v = +v;
  ST[k] = v;
  if(k === "tDim") ST.tItem = "";
  render();
}
function onInput(e){
  const t = e.target, k = t.dataset && t.dataset.st; if(!k) return;
  const v = t.type === "checkbox" ? t.checked : t.value;
  if(t.type === "search" && e.type === "input"){ ST[k] = v; clearTimeout(onInput.tm); onInput.tm = setTimeout(() => { render(); const el = view.querySelector('[data-st="' + k + '"]'); if(el){ el.focus(); el.setSelectionRange(el.value.length, el.value.length); } }, 250); return; }
  if(e.type === "change") setST(k, v);
}
function onClick(e){
  const el = e.target.closest("[data-act],[data-sub],[data-key],[data-item],[data-sort],[data-term],[data-cell],[data-codesel]");
  if(e.target.closest("input,select,textarea,label") && !e.target.closest("[data-act]")) return;
  if(!el) return;
  const a = el.dataset.act;
  if(el.dataset.sub){ ST.sub = el.dataset.sub; render(); window.scrollTo(0, 0); return; }
  if(a === "reload"){ load(true); return; }
  if(a === "print"){ window.print(); return; }
  if(a === "side-close"){ const p = document.getElementById("anSide"); if(p) p.classList.add("hidden"); return; }
  if(a === "item-close"){ ST.itemSel = ""; render(); return; }
  if(a === "open-sub"){ SA.openDetail(+el.dataset.row); return; }
  if(a === "go-item"){ ST.itemSel = el.dataset.item; ST.sub = "it"; const p = document.getElementById("anSide"); if(p) p.classList.add("hidden"); render(); window.scrollTo(0, 0); return; }
  if(a === "go-region"){ ST.region = el.dataset.key; ST.sub = "rg"; const p = document.getElementById("anSide"); if(p) p.classList.add("hidden"); render(); window.scrollTo(0, 0); return; }
  if(a === "cmp-clear"){ ST.cmp = []; render(); return; }
  if(a === "cmp-rm"){ ST.cmp = ST.cmp.filter(k => k !== el.dataset.key); render(); return; }
  if(a === "cmp-pair"){ ST.cmp = [el.dataset.a, el.dataset.b]; render(); return; }
  if(a === "sc-set"){ ST.scX = el.dataset.x; ST.scY = el.dataset.y; render(); return; }
  if(a === "csv-item-ev"){ const id = el.dataset.item; download("belegtexte_" + id, ["Region", "Land", "Stufe", "Confidence", "Belegtext"], withItems().filter(u => u.sc[id] != null).map(u => [u.name, u.country, u.sc[id], u.cf[id], u.ev[id]])); return; }
  if(a && EX[a]){ EX[a](); return; }
  if(a === "code-add"){ const inp = el.parentNode.querySelector("input.cdin") || document.querySelector('#anSide input.cdin'); const code = inp ? inp.value.trim() : ""; if(code) codeAct({ action:"add", sid:el.dataset.sid, item:el.dataset.item, code }); return; }
  if(a === "code-rm"){ codeAct({ action:"remove", sid:el.dataset.sid, item:el.dataset.item, code:el.dataset.code }); return; }
  if(a === "code-define"){ const c = document.getElementById("cdNew"), d = document.getElementById("cdDesc"); if(c && c.value.trim()) codeAct({ action:"define", code:c.value.trim(), description:d ? d.value.trim() : "" }); return; }
  if(a === "code-desc"){ const old = (CODES.codebook.find(c => c.code === el.dataset.code) || {}).description || ""; const v = prompt("Beschreibung oder Kodierregel für „" + el.dataset.code + "“:", old); if(v != null) codeAct({ action:"define", code:el.dataset.code, description:v }); return; }
  if(a === "code-rename"){ const v = prompt("Neuer Name für „" + el.dataset.code + "“ (gleichnamige Codes werden zusammengeführt):", el.dataset.code); if(v && v.trim() && v.trim() !== el.dataset.code){ if(ST.code === el.dataset.code) ST.code = v.trim(); codeAct({ action:"rename", code:el.dataset.code, to:v.trim() }); } return; }
  if(a === "code-del"){ const n = CODES.codes.filter(c => c.code === el.dataset.code).length; if(confirm("Code „" + el.dataset.code + "“ löschen? Er wird von " + n + " Belegtexten entfernt.")){ if(ST.code === el.dataset.code) ST.code = ""; codeAct({ action:"delete", code:el.dataset.code }); } return; }
  if(a === "code-close"){ ST.code = ""; render(); return; }
  if(a === "rl-reload"){ OS = null; render(); return; }
  if(el.dataset.codesel){ ST.code = ST.code === el.dataset.codesel ? "" : el.dataset.codesel; render(); return; }

  if(a === "cmp-add") return;
  if(el.dataset.sort){ const k = el.dataset.sort; if(ST.itemSort === k) ST.itemDir = -ST.itemDir; else { ST.itemSort = k; ST.itemDir = ["order","dim"].includes(k) ? 1 : -1; } render(); return; }
  if(el.dataset.cell){ cellPanel(el.dataset.key, el.dataset.cell); return; }
  if(el.dataset.term){ ST.term = el.dataset.term; render(); return; }
  if(el.dataset.item){ ST.itemSel = el.dataset.item; ST.sub = "it"; render(); window.scrollTo(0, 0); return; }
  if(el.dataset.key){ ST.region = el.dataset.key; ST.sub = "rg"; render(); window.scrollTo(0, 0); return; }
}
view.addEventListener("click", onClick);
view.addEventListener("change", e => { if(e.target.dataset.act === "cmp-add"){ const k = e.target.value; if(k && !ST.cmp.includes(k) && ST.cmp.length < 8) ST.cmp.push(k); render(); return; } onInput(e); });
view.addEventListener("input", e => { if(e.target.type === "search") onInput(e); });
const onCodeKey = e => { if(e.key === "Enter" && e.target.classList && e.target.classList.contains("cdin")){ e.preventDefault(); const v = e.target.value.trim(); if(v) codeAct({ action:"add", sid:e.target.dataset.sid, item:e.target.dataset.item, code:v }); } };
view.addEventListener("keydown", onCodeKey);
document.addEventListener("keydown", e => { if(e.key === "Escape"){ const p = document.getElementById("anSide"); if(p && !p.classList.contains("hidden")) p.classList.add("hidden"); } });

/* ---------- loading and tab hooks ---------- */
async function load(force){
  if(RAW && !force){ render(); return; }
  if(loading) return loading;
  if(!RAW) view.innerHTML = '<div class="card">Auswertung wird geladen …</div>';
  loading = Promise.all([SA.api("analysis"), SA.api("codes").catch(() => ({ codebook:[], codes:[] }))]).then(([d, c]) => { RAW = d; CODES = c; indexCodes(); if(force) OS = null; prep(); shell(); render(); })
    .catch(err => { if(err.message !== "abgemeldet") view.innerHTML = '<div class="card err">Auswertung konnte nicht geladen werden: ' + esc(err.message) + "</div>"; })
    .finally(() => { loading = null; });
  return loading;
}
SA.onTab.an = () => load(false);
const prevReload = SA.onReload;
SA.onReload = async () => { if(prevReload) await prevReload(); if(RAW && !view.classList.contains("hidden")) await load(true); else RAW = null; };
if(SA.startTab === "an" && !view.classList.contains("hidden")) load(false);
})();
