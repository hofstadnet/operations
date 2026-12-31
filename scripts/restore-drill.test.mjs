// Tester for øvelsen i å hente kopien tilbake (restore-drill.mjs), uten nettverk: node --test scripts/
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { countRows, fingerprint, newest, relationProblems, rowProblems, SETS } from "./restore-drill.mjs";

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

test("finner rader som peker på noe som ikke er med i kopien", () => {
  const dir = mkdtempSync(join(tmpdir(), "drill-"));
  try {
    const put = (p, body) => { mkdirSync(join(dir, p, ".."), { recursive: true }); writeFileSync(join(dir, p), body); };
    // Konto: én tilgang peker på en person som ikke er med
    put("account/backup/2026-01-01/people.json", JSON.stringify([{ id: "p1", level: "basic" }]));
    put("account/backup/2026-01-01/levels.json", JSON.stringify([{ id: "basic" }]));
    put("account/backup/2026-01-01/grants.json", JSON.stringify([{ person_id: "p1" }, { person_id: "p9" }]));
    put("account/backup/2026-01-01/manifest.json", JSON.stringify({ tables: ["people", "levels", "grants"], parts: ["people", "levels", "grants"].map((t) => ({ key: `backup/2026-01-01/${t}.json`, table: t })) }));
    assert.deepEqual(relationProblems(set("account/"), dir, "2026-01-01"), ["grants.person_id → people: 1 rader peker på noe som ikke er i kopien"]);

    // Været: felles strømmer (stasjon «*») og tomme verdier er ikke brudd; en måling uten stasjon er det
    put("wx/backup/2026-01-01/stations/0.ndjson.gz", gzipSync('{"id":"s1"}\n'));
    put("wx/backup/2026-01-01/feeds/0.ndjson.gz", gzipSync('{"station":"*"}\n{"station":"s1"}\n'));
    put("wx/backup/2026-01-01/cameras/0.ndjson.gz", gzipSync('{"id":"c1","station":null}\n'));
    put("wx/backup/2026-01-01/obs/0.ndjson.gz", gzipSync('{"station":"s1"}\n{"station":"s2"}\n'));
    put("wx/backup/2026-01-01/manifest.json", JSON.stringify({ tables: ["stations", "feeds", "cameras", "obs"], parts: ["stations", "feeds", "cameras", "obs"].map((t) => ({ key: `backup/2026-01-01/${t}/0.ndjson.gz`, table: t })) }));
    assert.deepEqual(relationProblems(set("wx/"), dir, "2026-01-01"), ["obs.station → stations: 1 rader peker på noe som ikke er i kopien"]);

    // Kunnskap: koblingen over flere kolonner, og dagskopien i Flylogg
    put("knowledge/backup/2026-01-01/items.json", JSON.stringify([{ kind: "page", id: "a", version: 2, parent: null }]));
    put("knowledge/backup/2026-01-01/versions.json", JSON.stringify([{ kind: "page", id: "a", version: 1 }]));
    put("knowledge/backup/2026-01-01/manifest.json", JSON.stringify({ tables: ["items", "versions"], parts: ["items", "versions"].map((t) => ({ key: `backup/2026-01-01/${t}.json`, table: t })) }));
    assert.deepEqual(relationProblems(set("knowledge/"), dir, "2026-01-01"), ["items.kind+id+version → versions: 1 rader peker på noe som ikke er i kopien"]);
    put("flights/db/2026-01-01.json.gz", gzipSync(JSON.stringify({ tables: { users: [{ id: "u1", club: null }], flights: [{ owner: "u1" }], clubs: [] } })));
    assert.deepEqual(relationProblems(set("flights/db/"), dir, "2026-01-01"), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("dokumentasjonen nevner alle settene, og koblingene gjelder sett som finnes (Codex F25)", async () => {
  const { readFileSync } = await import("node:fs");
  const { RELATIONS } = await import("./restore-drill.mjs");
  const doc = readFileSync(new URL("../docs/restore-drill.md", import.meta.url), "utf8");
  for (const s of SETS) assert.ok(doc.includes(s.name.split(",")[0]), `docs/restore-drill.md nevner ikke ${s.name}`);
  for (const name of Object.keys(RELATIONS)) assert.ok(SETS.some((s) => s.name === name), `RELATIONS har et ukjent sett: ${name}`);
});

test("utvalget av sporene og bildene: fast utvalg fra den nyeste hele kopien, med størrelse kontrollert", async () => {
  const { generateKeys, encrypt } = await import("./offsite-crypto.mjs");
  const { filesSample, sampleOf, fingerprint: fp } = await import("./restore-drill.mjs");
  const { createHash } = await import("node:crypto");
  const keys = generateKeys();
  const files = Object.fromEntries(Array.from({ length: 1500 }, (_, i) => [`x/u1/${i}`, `spor ${i}`]));
  const picked = sampleOf(Object.keys(files));
  assert.ok(picked.length > 0 && picked.length < 30, `utvalget er lite (${picked.length})`);
  const m = new Map();
  const put = (rel, data) => m.set(rel + ".hn1", encrypt(Buffer.from(data), keys.publicKey, rel + ".hn1"));
  for (const day of ["2026-12-01", "2026-12-29"]) {
    for (const [k, v] of Object.entries(files)) put(`flights/files/${day}/${k}`, v);
    put(`flights/files/${day}/manifest.json`, JSON.stringify({ day, keys: Object.entries(files).map(([key, v]) => ({ key, size: Buffer.byteLength(v) })) }));
  }
  put("flights/files/2026-12-31/x/u1/1", "ufullstendig kopi uten manifest");
  const dst = { list: async (p) => new Map([...m].filter(([k]) => k.startsWith(p)).map(([k, v]) => [k, v.length])), get: async (k) => m.get(k) ?? null };
  const dir = mkdtempSync(join(tmpdir(), "utvalg-"));
  try {
    const r = await filesSample({ dst, dir, privateKey: keys.privateKey });
    assert.equal(r.day, "2026-12-29");
    assert.equal(r.listed, 1500);
    assert.deepEqual(r.problems, []);
    // Samme fingeravtrykk som regnes ut på filene i R2
    const want = fp(picked.map((k) => ({ key: k, sha256: createHash("sha256").update(files[k]).digest("hex") })));
    assert.equal(fp(r.files), want);
    // En fil i utvalget som mangler eller har feil størrelse, er et avvik
    m.delete(`flights/files/2026-12-29/${picked[0]}.hn1`);
    put(`flights/files/2026-12-29/${picked[1] ?? picked[0]}`, "annen lengde på innholdet");
    const bad = await filesSample({ dst, dir: join(dir, "2"), privateKey: keys.privateKey });
    assert.ok(bad.problems.includes("en fil i utvalget mangler i kopien"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("settene for Luftrom, Status og dagskopien av Været kjennes igjen", () => {
  const keys = ["airspace/backup/2027-01-03/manifest.json", "airspace/backup/2027-01-04/app_kv/0000.ndjson.gz", "status/backup/2027-01-04/manifest.json", "wx/daily/2027-01-04/manifest.json", "wx/backup/2026-12-29/manifest.json"];
  assert.deepEqual(newest(SETS.find((s) => s.name === "Luftrom"), keys), { day: "2027-01-03", prefix: "airspace/backup/2027-01-03/" });
  assert.equal(newest(SETS.find((s) => s.name === "Status"), keys).day, "2027-01-04");
  assert.equal(newest(SETS.find((s) => s.name === "Været, oppsettet"), keys).prefix, "wx/daily/2027-01-04/");
  assert.equal(newest(SETS.find((s) => s.name === "Været"), keys).day, "2026-12-29");
});
