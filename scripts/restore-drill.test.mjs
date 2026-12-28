// Tester for øvelsen i å hente kopien tilbake (restore-drill.mjs), uten nettverk: node --test scripts/
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { countRows, fingerprint, newest, rowProblems, SETS } from "./restore-drill.mjs";

const set = (site) => SETS.find((s) => s.prefix.startsWith(site));

test("velger den nyeste hele kopien, ikke en som mangler manifest", () => {
  const keys = ["account/backup/2026-01-01/manifest.json", "account/backup/2026-01-02/people.json", "account/backup/2026-01-01/people.json"];
  assert.deepEqual(newest(set("account/"), keys), { day: "2026-01-01", prefix: "account/backup/2026-01-01/" });
  assert.deepEqual(newest(set("flights/db/"), ["flights/db/2026-01-01.json.gz", "flights/db/2026-01-03.json.gz"]), { day: "2026-01-03", prefix: "flights/db/2026-01-03.json.gz" });
  assert.equal(newest(set("wx/"), ["wx/backup/2026-01-01/stations/00000.ndjson.gz"]), null);
});

test("fingeravtrykket avhenger ikke av rekkefølgen, men av hver sjekksum", () => {
  const a = [{ key: "b", sha256: "2" }, { key: "a", sha256: "1" }];
  assert.equal(fingerprint(a), fingerprint([...a].reverse()));
  assert.notEqual(fingerprint(a), fingerprint([{ key: "a", sha256: "1" }, { key: "b", sha256: "3" }]));
});

test("teller radene i alle tre formatene og finner avvik mot manifestet", () => {
  const dir = mkdtempSync(join(tmpdir(), "drill-"));
  try {
    const put = (p, body) => { mkdirSync(join(dir, p, ".."), { recursive: true }); writeFileSync(join(dir, p), body); };
    put("account/backup/2026-01-01/people.json", JSON.stringify([{ id: "p1" }, { id: "p2" }]));
    put("account/backup/2026-01-01/manifest.json", JSON.stringify({ rows: { people: 2 }, tables: ["people"], parts: [{ key: "backup/2026-01-01/people.json", table: "people" }] }));
    const acc = countRows(set("account/"), dir, "2026-01-01");
    assert.deepEqual(acc.rows, { people: 2 });
    assert.deepEqual(rowProblems(acc), []);

    put("flights/ext/2026-01-01/ext_x/0000.ndjson.gz", gzipSync('{"a":1}\n{"a":2}\n{"a":3}\n'));
    put("flights/ext/2026-01-01/manifest.json", JSON.stringify({ tables: { ext_x: { rows: 4, parts: [{ key: "ext/2026-01-01/ext_x/0000.ndjson.gz", rows: 3 }] } } }));
    const ext = countRows(set("flights/ext/"), dir, "2026-01-01");
    assert.deepEqual(ext.rows, { ext_x: 3 });
    assert.deepEqual(rowProblems(ext), ["ext_x: 3 rader, manifestet sier 4"]);

    // Eldre kopi av Været uten liste over delene
    put("wx/backup/2026-01-01/stations/00000.ndjson.gz", gzipSync('{"id":1}\n'));
    put("wx/backup/2026-01-01/manifest.json", JSON.stringify({ rows: { stations: 1, feeds: 0 }, tables: ["stations", "feeds"] }));
    assert.deepEqual(rowProblems(countRows(set("wx/"), dir, "2026-01-01")), []);

    put("flights/db/2026-01-01.json.gz", gzipSync(JSON.stringify({ at: 0, tables: { users: [{ id: 1 }], flights: [] } })));
    const day = countRows(set("flights/db/"), dir, "2026-01-01");
    assert.deepEqual(day.rows, { users: 1, flights: 0 });
    assert.equal(day.expected, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
