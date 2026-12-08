/* Dump all submissions as .json files for the AV-RRI dashboard
   (drag & drop). Run server-side: node export_json.js */
const fs = require("node:fs"), path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const DATA = process.env.DATA_DIR || (fs.existsSync("/data") ? "/data" : __dirname);
const db = new DatabaseSync(path.join(DATA, "submissions.db"), { readOnly: true });
const out = path.join(__dirname, "export");
fs.mkdirSync(out, { recursive: true });
let n = 0;
for (const r of db.prepare("SELECT * FROM submissions ORDER BY id").all()) {
  const safe = String(r.region || "region").replace(/[^\w-]+/g, "_");
  /* submissions sent in test mode (?test=1) get the prefix test_ */
  fs.writeFileSync(path.join(out, (r.test ? "test_" : "") + "submission_" + String(r.id).padStart(3, "0") + "_" + safe + ".json"), r.payload);
  n++;
}
console.log("exported " + n + " submissions to " + out);
