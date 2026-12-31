// Tester for kopien utenfor Cloudflare (offsite.mjs, offsite-crypto.mjs, s3.mjs), uten nettverk: node --test scripts/
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { decrypt, encrypt, generateKeys, isPublicKey } from "./offsite-crypto.mjs";
import { expectedFiles, ready, restore, restoreProblems, run, SUFFIX, sumKey, validateConfig } from "./offsite.mjs";
import { bucket, parseList, sign } from "./s3.mjs";

const real = JSON.parse(readFileSync(new URL("../offsite.json", import.meta.url), "utf8"));
const DAY = 864e5;

/** En bøtte i minnet med samme metoder som bucket() i s3.mjs. `writeOnly` gjør som nøkkelen jobben får i målet. */
function fake(initial = {}, { writeOnly = false } = {}) {
  // Listingen gir ETag (MD5 av innholdet) og når objektet sist ble skrevet, som en S3-bøtte. `m` kan endres direkte i
  // testene; da får objektet et nytt tidspunkt neste gang det listes
  const m = new Map(Object.entries(initial).map(([k, v]) => [k, Buffer.from(v)]));
  const when = new Map();
  let tick = 1;
  const stamp = (k) => { const v = m.get(k); const w = when.get(k); if (!w || w.v !== v) when.set(k, { v, t: tick++ }); return when.get(k).t; };
  const md5 = (v) => createHash("md5").update(v).digest("hex");
  return {
    m, gets: 0,
    async entries(prefix) { return new Map([...m.keys()].filter((k) => k.startsWith(prefix)).map((k) => [k, { size: m.get(k).length, etag: md5(m.get(k)), modified: stamp(k) }])); },
    async list(prefix) { return new Map([...m].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, v.length])); },
    async get(k) { if (writeOnly) throw new Error("nøkkelen kan ikke lese"); this.gets++; return m.has(k) ? m.get(k) : null; },
    async put(k, v) { if (writeOnly && m.has(k)) throw new Error("låst"); m.set(k, Buffer.from(v)); stamp(k); },
  };
}

// Uten grensene for alder (max_age_days), som testes for seg
const noAge = (sets) => sets.map(({ max_age_days, ...set }) => set);
const config = (keys, over = {}) => ({
  ...real, target: { endpoint: "https://s3.example.invalid", region: "eu", bucket: "kopi" }, public_key: keys.publicKey, ...over,
  sources: [
    { name: "flights", endpoint: "https://r2.example.invalid", bucket: "flights-backup", sets: noAge(real.sources[0].sets) },
    { name: "wx", endpoint: "https://r2.example.invalid", bucket: "wx-backup", sets: noAge(real.sources[1].sets) },
  ],
});

test("offsite.json er gyldig", () => {
  assert.deepEqual(validateConfig(real), []);
  assert.deepEqual(ready(real, {}), ["R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "OFFSITE_ACCESS_KEY_ID", "OFFSITE_SECRET_ACCESS_KEY"], "uten hemmelighetene er jobben ikke klar");
  const empty = { ...real, target: { endpoint: null, region: null, bucket: null }, public_key: null };
  assert.deepEqual(validateConfig(empty), []);
  assert.deepEqual(ready(empty, {}).slice(0, 4), ["target.endpoint", "target.region", "target.bucket", "public_key"], "uten mål og nøkkel er jobben ikke klar");
});

test("ugyldig oppsett gir feil", () => {
  const e = validateConfig({ target: { endpoint: "http://x/y" }, public_key: "nøkkel", keep_days: 20, max_minutes: 1000, sources: [
    { name: "A", endpoint: "x", sets: [{ kind: "snapshot", target: "files", prefixes: ["t"], every_days: 60 }, { kind: "once", prefix: "files/" }, { kind: "ukjent" }] },
  ] });
  for (const s of ["target.endpoint", "public_key", "keep_days", "max_minutes", "name", "bucket", "prefiksene", "every_days", "flere sett", "kind"]) assert.ok(e.some((x) => x.includes(s)), s);
});

test("krypteringen kan bare leses med den private nøkkelen og under samme navn", () => {
  const k = generateKeys(), other = generateKeys();
  assert.ok(isPublicKey(k.publicKey));
  assert.ok(!isPublicKey(k.privateKey));
  const data = Buffer.from("spor og turer ".repeat(100));
  const blob = encrypt(data, k.publicKey, "a/b");
  assert.ok(!blob.includes(Buffer.from("spor og turer")), "innholdet er ikke lesbart");
  assert.deepEqual(decrypt(blob, k.privateKey, "a/b"), data);
  assert.notDeepEqual(encrypt(data, k.publicKey, "a/b"), blob, "ny engangsnøkkel hver gang");
  assert.throws(() => decrypt(blob, other.privateKey, "a/b"));
  assert.throws(() => decrypt(blob, k.privateKey, "a/c"), "flyttet fil");
  const changed = Buffer.from(blob); changed[60] ^= 1;
  assert.throws(() => decrypt(changed, k.privateKey, "a/b"), "endret fil");
  assert.throws(() => decrypt(Buffer.from("tull"), k.privateKey, "a/b"));
});

test("signaturen er lik eksempelet i dokumentasjonen til S3", () => {
  const h = sign({
    method: "GET", url: "https://examplebucket.s3.amazonaws.com/test.txt", headers: { Range: "bytes=0-9" }, region: "us-east-1",
    accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", now: new Date("2013-05-24T00:00:00Z"),
  });
  assert.equal(h.authorization, "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41");
});

test("klienten lister i sider, sender Content-MD5 og prøver igjen ved 503", async () => {
  const calls = [];
  let fail = 1;
  const f = async (url, init) => {
    calls.push({ url: new URL(url), init });
    const u = new URL(url);
    if (init.method === "PUT") {
      if (fail-- > 0) return new Response("", { status: 503 });
      return new Response("");
    }
    if (u.searchParams.get("list-type")) {
      const second = u.searchParams.get("continuation-token") === "neste";
      return new Response(`<ListBucketResult><IsTruncated>${second ? "false" : "true"}</IsTruncated>${second ? "" : "<NextContinuationToken>neste</NextContinuationToken>"}<Contents><Key>${second ? "b &amp; c" : "a"}</Key><Size>3</Size></Contents></ListBucketResult>`);
    }
    if (u.pathname.endsWith("/borte")) return new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
    return new Response("innhold");
  };
  const b = bucket({ endpoint: "https://s3.example.invalid/", bucket: "kopi", region: "eu", accessKeyId: "id", secretAccessKey: "hemmelig", fetch: f, retries: 2 });
  assert.deepEqual([...(await b.list("p q+/")).keys()], ["a", "b & c"]);
  assert.match(calls[0].url.search, /prefix=p%20q%2B%2F/, "mellomrom og + kodes som i signaturen");
  assert.equal(await b.get("borte"), null);
  assert.equal((await b.get("t/x y.igc")).toString(), "innhold");
  assert.equal(calls.at(-1).url.pathname, "/kopi/t/x%20y.igc");
  await b.put("k", Buffer.from("data"));
  const put = calls.filter((c) => c.init.method === "PUT");
  assert.equal(put.length, 2, "prøvde på nytt etter 503");
  assert.equal(put[1].init.headers["content-md5"], "jXd/OF09/siBXSD3SWAm3A==");
  assert.ok(put[1].init.headers.authorization.includes("SignedHeaders=content-md5;content-type;host;"));
  const err = await bucket({ endpoint: "https://s3.example.invalid", bucket: "kopi", accessKeyId: "id", secretAccessKey: "s", fetch: async () => new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 }) }).get("t/hemmelig-navn").catch((e) => e);
  assert.match(err.message, /HTTP 403 AccessDenied/);
  assert.ok(!err.message.includes("hemmelig-navn"), "filnavnet er ikke med i feilen");
  assert.deepEqual(parseList("<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>"), { objects: [], truncated: false, next: null });
});

test("kopierer kryptert, bare hele ukekopier, og ikke det samme to ganger", async () => {
  const k = generateKeys();
  const flights = fake({
    "db/2026-12-24.json.gz": "dag 1", "db/2026-12-25.json.gz": "dag 2",
    "ext/2026-12-20/ext_flights/0000.ndjson.gz": "del", "ext/2026-12-20/manifest.json": "{}",
    "ext/2026-12-27/ext_flights/0000.ndjson.gz": "uferdig",
    "t/u1/f1.igc": "spor", "img/u1/a.jpg": "bilde", "x/9/1.igc": "klubbspor", "t/u1/slettet.igc": "borte", "gone/t/u1/slettet.igc": "",
    "state/backup.json": "{}",
  });
  const wx = fake({ "backup/2026-12-20/obs/00000.ndjson.gz": "målinger", "backup/2026-12-20/obs/00001.ndjson.gz.1": "ny del", "backup/2026-12-20/manifest.json": "{}" });
  const dst = fake({}, { writeOnly: true });
  const src = (s) => (s.name === "wx" ? wx : flights);
  const now = Date.parse("2026-12-26T03:00:00Z");
  const s1 = await run(config(k), { src, dst, now });
  assert.ok(s1.done);
  assert.equal(s1.state, "complete");
  const keys = [...dst.m.keys()].filter((x) => x.endsWith(SUFFIX)).sort();
  assert.deepEqual(keys, [
    "flights/db/2026-12-24.json.gz.hn1", "flights/db/2026-12-25.json.gz.hn1",
    "flights/ext/2026-12-20/ext_flights/0000.ndjson.gz.hn1", "flights/ext/2026-12-20/manifest.json.hn1",
    "flights/files/2026-12-26/img/u1/a.jpg.hn1", "flights/files/2026-12-26/manifest.json.hn1", "flights/files/2026-12-26/t/u1/f1.igc.hn1", "flights/files/2026-12-26/x/9/1.igc.hn1",
    "wx/backup/2026-12-20/manifest.json.hn1", "wx/backup/2026-12-20/obs/00000.ndjson.gz.hn1", "wx/backup/2026-12-20/obs/00001.ndjson.gz.1.hn1",
  ], "uferdig ukekopi, slettede filer og framdriften er ikke med");
  assert.equal(decrypt(dst.m.get("flights/files/2026-12-26/t/u1/f1.igc.hn1"), k.privateKey, "flights/files/2026-12-26/t/u1/f1.igc.hn1").toString(), "spor");
  const man = JSON.parse(decrypt(dst.m.get("flights/files/2026-12-26/manifest.json.hn1"), k.privateKey, "flights/files/2026-12-26/manifest.json.hn1"));
  assert.equal(man.files, 3);
  for (const v of dst.m.values()) assert.ok(!v.includes(Buffer.from("spor")) && !v.includes(Buffer.from("dag 1")), "ingenting i klartekst");

  // Neste dag: den nye dagskopien, ukekopien som er blitt hel, og det nye sporet i den hele kopien av filene, som er ny nok
  flights.m.set("db/2026-12-26.json.gz", Buffer.from("dag 3"));
  flights.m.set("ext/2026-12-27/manifest.json", Buffer.from("{}"));
  flights.m.set("t/u1/f2.igc", Buffer.from("nytt spor"));
  flights.gets = 0;
  const s2 = await run(config(k), { src, dst, now: now + DAY });
  assert.equal(s2.files, 4);
  assert.equal(s2.snapshots, 0);
  assert.equal(flights.gets, 4, "leser bare det som mangler");
  assert.ok(dst.m.has("flights/ext/2026-12-27/manifest.json.hn1"));
  assert.ok(dst.m.has("flights/files/2026-12-26/t/u1/f2.igc.hn1"), "fylt på i den hele kopien");
  assert.ok(![...dst.m.keys()].some((k) => k.startsWith("flights/files/2026-12-27/")), "ingen ny hel kopi");

  // Etter 28 dager kommer en ny hel kopi av filene, med det nye sporet
  const s3 = await run(config(k), { src, dst, now: now + 28 * DAY });
  assert.equal(s3.snapshots, 1);
  assert.ok(dst.m.has("flights/files/2027-01-23/t/u1/f2.igc.hn1"));
  assert.ok(dst.m.has("flights/files/2027-01-23/manifest.json.hn1"));
});

test("en kopi av filene som ikke ble ferdig, fortsetter neste gang", async () => {
  const k = generateKeys();
  const files = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`x/1/${String(i).padStart(2, "0")}.igc`, "spor " + i]));
  const flights = fake(files), wx = fake();
  const dst = fake({}, { writeOnly: true });
  const now = Date.parse("2026-12-26T03:00:00Z");
  let ticks = 0;
  const s1 = await run(config(k), { src: (s) => (s.name === "wx" ? wx : flights), dst, now, deadline: 10, clock: () => ticks++, parallel: 1 });
  assert.equal(s1.done, false);
  assert.equal(s1.state, "partial", "tiden gikk ut: ikke feil, men heller ikke hel");
  assert.ok(!dst.m.has("flights/files/2026-12-26/manifest.json.hn1"));
  const first = [...dst.m.keys()].length;
  assert.ok(first > 0 && first < 30);
  const s2 = await run(config(k), { src: (s) => (s.name === "wx" ? wx : flights), dst, now: now + DAY });
  assert.ok(s2.done);
  assert.equal(s2.files, 30 - first, "fortsetter i samme kopi, uten å skrive noe på nytt");
  assert.ok(dst.m.has("flights/files/2026-12-26/manifest.json.hn1"));
});

test("gjenopprettingen dekrypterer til navnene fra kilden", async () => {
  const k = generateKeys();
  const dst = fake();
  const name = "flights/db/2026-12-24.json.gz" + SUFFIX;
  dst.m.set(name, encrypt(Buffer.from("dag 1"), k.publicKey, name));
  dst.m.set("../ut" + SUFFIX, encrypt(Buffer.from("x"), k.publicKey, "../ut" + SUFFIX));
  const dir = mkdtempSync(join(tmpdir(), "offsite-"));
  try {
    assert.deepEqual(await restore({ dst, prefix: "flights/", dir, privateKey: k.privateKey }), { files: 1, manifests: 0, missing: 0, mismatch: 0 });
    assert.equal(readFileSync(join(dir, "flights/db/2026-12-24.json.gz"), "utf8"), "dag 1");
    await assert.rejects(restore({ dst, prefix: "", dir, privateKey: k.privateKey }), /Ugyldig filnavn/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** En kilde der `get` gir null for nøklene i `vanish`, som om de ble slettet mellom listing og lesing. */
function vanishing(initial, vanish) {
  const b = fake(initial);
  const get = b.get.bind(b);
  b.get = async (k) => (vanish.has(k) ? null : get(k));
  return b;
}

test("en del som forsvinner, gir ikke ferdigmerke, og neste kjøring reparerer", async () => {
  const k = generateKeys();
  const wxFiles = { "backup/2026-12-20/obs/00000.ndjson.gz": "del 1", "backup/2026-12-20/obs/00001.ndjson.gz": "del 2", "backup/2026-12-20/manifest.json": "{}" };
  const vanish = new Set(["backup/2026-12-20/obs/00001.ndjson.gz"]);
  const wx = vanishing(wxFiles, vanish), flights = fake();
  const dst = fake({}, { writeOnly: true });
  const src = (s) => (s.name === "wx" ? wx : flights);
  const now = Date.parse("2026-12-26T03:00:00Z");
  const s1 = await run(config(k), { src, dst, now });
  assert.equal(s1.state, "failed");
  assert.deepEqual(s1.failed, [{ source: "wx", set: "backup/", missing: 1 }]);
  assert.ok(!dst.m.has("wx/backup/2026-12-20/manifest.json.hn1"), "ikke merket hel");
  vanish.clear();
  const s2 = await run(config(k), { src, dst, now: now + DAY });
  assert.equal(s2.state, "complete");
  assert.equal(s2.files, 2, "bare delen som manglet, og manifestet");
  assert.ok(dst.m.has("wx/backup/2026-12-20/manifest.json.hn1"));
});

test("en del med feil størrelse i målet gir ikke ferdigmerke før den er kopiert på nytt", async () => {
  const k = generateKeys();
  const wx = fake({ "backup/2026-12-20/obs/00000.ndjson.gz": "del 1", "backup/2026-12-20/manifest.json": "{}" });
  // Bøtta i målet har versjoner (kravet for lås): en ny PUT på samme navn blir den gjeldende versjonen
  const dst = fake({ "wx/backup/2026-12-20/obs/00000.ndjson.gz.hn1": "avkortet" });
  const failing = { ...dst, put: async () => { throw new Error("PUT mot kopi: HTTP 500"); } };
  assert.equal((await run(config(k), { src: (x) => (x.name === "wx" ? wx : fake()), dst: failing, now: Date.parse("2026-12-26T03:00:00Z") })).state, "failed");
  assert.ok(!dst.m.has("wx/backup/2026-12-20/manifest.json.hn1"), "ingen ferdigmerke når delen ikke kom fram");
  const s = await run(config(k), { src: (x) => (x.name === "wx" ? wx : fake()), dst, now: Date.parse("2026-12-26T03:00:00Z") });
  assert.equal(s.state, "complete");
  const name = "wx/backup/2026-12-20/obs/00000.ndjson.gz.hn1";
  assert.equal(decrypt(dst.m.get(name), k.privateKey, name).toString(), "del 1");
});

test("avbrudd og endringer i kilden gir aldri ferdigmerke for en blanding av versjoner (F10)", async () => {
  const k = generateKeys();
  const sha = (x) => createHash("sha256").update(x).digest("hex");
  const a = "backup/2026-12-20/a.json", b = "backup/2026-12-20/b.json", mkey = "backup/2026-12-20/manifest.json";
  const name = `wx/${a}${SUFFIX}`;
  const wx = fake({ [a]: "versjon 1", [b]: "del b" });
  const setManifest = (v) => wx.m.set(mkey, Buffer.from(JSON.stringify({ parts: [{ key: a, sha256: sha(v) }, { key: b, sha256: sha("del b") }] })));
  setManifest("versjon 1");
  const dst = fake();
  const src = (s) => (s.name === "wx" ? wx : fake());
  const now = Date.parse("2026-12-26T03:00:00Z");
  // Stopper kjøringen rett etter at delen a er lagt i målet, før b
  const interrupted = async () => {
    let out = false;
    const put = dst.put.bind(dst);
    dst.put = async (key, v) => { await put(key, v); if (key.startsWith(name.slice(0, -SUFFIX.length))) out = true; };
    const s = await run(config(k), { src, dst, now, parallel: 1, deadline: 1, clock: () => (out ? 2 : 0) });
    dst.put = put;
    return s;
  };
  assert.equal((await interrupted()).done, false, "1: a (versjon 1) er kopiert, b ikke");
  wx.m.set(a, Buffer.from("versjon 2"));
  setManifest("versjon 2");
  // 2: a kopieres på nytt (versjon 2), og kjøringen stopper igjen etter delen, før merket for versjon 2 er skrevet
  {
    let out = false;
    const put = dst.put.bind(dst);
    dst.put = async (key, v) => { if (out) throw new Error("avbrutt"); await put(key, v); if (key === name) out = true; };
    assert.equal((await run(config(k), { src, dst, now, parallel: 1 })).state, "failed");
    dst.put = put;
  }
  // Kilden går tilbake til versjon 1. Merket for versjon 1 fra første kjøring finnes fortsatt, men er eldre enn delen
  wx.m.set(a, Buffer.from("versjon 1"));
  setManifest("versjon 1");
  const s = await run(config(k), { src, dst, now: now + DAY });
  assert.equal(s.state, "complete");
  assert.equal(decrypt(dst.m.get(name), k.privateKey, name).toString(), "versjon 1", "delen i målet er den manifestet beskriver");
  const dir = mkdtempSync(join(tmpdir(), "offsite-"));
  try {
    assert.deepEqual(restoreProblems(await restore({ dst, prefix: "wx/", dir, privateKey: k.privateKey })), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("en kilde som ikke kan leses, gjør kjøringen failed uten å stoppe de andre", async () => {
  const k = generateKeys();
  const denied = { ...fake(), list: async () => { throw new Error("LIST mot knowledge-backup: HTTP 403 AccessDenied"); }, entries: async () => { throw new Error("LIST mot knowledge-backup: HTTP 403 AccessDenied"); } };
  const wx = fake({ "backup/2026-12-20/a.json": "a", "backup/2026-12-20/manifest.json": JSON.stringify({ parts: [{ key: "backup/2026-12-20/a.json" }] }) });
  const c = config(k);
  c.sources = [{ name: "knowledge", endpoint: "https://r2.example.invalid", bucket: "knowledge-backup", sets: [{ kind: "complete", prefix: "backup/", complete: "manifest.json" }] }, c.sources[1]];
  const dst = fake();
  const s = await run(c, { src: (x) => (x.name === "wx" ? wx : denied), dst, now: Date.parse("2026-12-26T03:00:00Z") });
  assert.equal(s.state, "failed");
  assert.deepEqual(s.failed, [{ source: "knowledge", set: "backup/", error: "LIST mot knowledge-backup: HTTP 403 AccessDenied" }]);
  assert.ok(dst.m.has("wx/backup/2026-12-20/manifest.json.hn1"), "Været kom med likevel");
});

test("en del uten sjekksum i manifestet som endres med samme lengde, kopieres på nytt (F10)", async () => {
  const k = generateKeys();
  const p = "ext/2026-12-20/ext_flights/0000.ndjson.gz", mkey = "ext/2026-12-20/manifest.json";
  const name = `flights/${p}${SUFFIX}`;
  const flights = fake({ [p]: "aaaa", [mkey]: JSON.stringify({ tables: { ext_flights: { parts: [{ key: p, bytes: 4 }] } } }) });
  const dst = fake();
  const src = (s) => (s.name === "flights" ? flights : fake());
  const c = config(k);
  c.sources = [{ ...c.sources[0], sets: [c.sources[0].sets[1]] }];
  // Første kjøring stopper etter delen, før manifestet. Kilden lager delen på nytt med samme lengde
  const put = dst.put.bind(dst);
  dst.put = async (key, v) => { if (key === `flights/${mkey}${SUFFIX}`) throw new Error("avbrutt"); await put(key, v); };
  assert.equal((await run(c, { src, dst, now: Date.parse("2026-12-26T03:00:00Z") })).state, "failed");
  dst.put = put;
  assert.ok(dst.m.has(name) && !dst.m.has(`flights/${mkey}${SUFFIX}`));
  flights.m.set(p, Buffer.from("bbbb"));
  assert.equal((await run(c, { src, dst, now: Date.parse("2026-12-26T04:00:00Z") })).state, "complete");
  assert.equal(decrypt(dst.m.get(name), k.privateKey, name).toString(), "bbbb");
});

test("en fil som slettes mens kopien av filene lages, er ikke med i manifestet", async () => {
  const k = generateKeys();
  const flights = vanishing({ "t/u1/a.igc": "spor a", "t/u1/b.igc": "spor b" }, new Set(["t/u1/b.igc"]));
  const dst = fake({}, { writeOnly: true });
  const s = await run(config(k), { src: (x) => (x.name === "wx" ? fake() : flights), dst, now: Date.parse("2026-12-26T03:00:00Z") });
  assert.equal(s.state, "complete");
  const name = "flights/files/2026-12-26/manifest.json.hn1";
  const man = JSON.parse(decrypt(dst.m.get(name), k.privateKey, name));
  assert.equal(man.files, 1);
  assert.equal(man.removed, 1);
  assert.deepEqual(man.keys.map((x) => x.key), ["t/u1/a.igc"]);
});

test("gjenopprettingen finner filer som manifestene lister, men som mangler", async () => {
  const k = generateKeys();
  const dst = fake();
  const put = (name, body) => dst.m.set(name + SUFFIX, encrypt(Buffer.from(body), k.publicKey, name + SUFFIX));
  put("flights/files/2026-12-26/manifest.json", JSON.stringify({ keys: [{ key: "t/u1/a.igc", size: 6 }, { key: "t/u1/b.igc", size: 6 }] }));
  put("flights/files/2026-12-26/t/u1/a.igc", "spor a");
  put("wx/backup/2026-12-20/manifest.json", JSON.stringify({ parts: [{ key: "backup/2026-12-20/obs/00000.ndjson.gz" }] }));
  put("flights/ext/2026-12-20/manifest.json", JSON.stringify({ tables: { ext_flights: { parts: [{ key: "ext/2026-12-20/ext_flights/0000.ndjson.gz" }] } } }));
  put("flights/ext/2026-12-20/ext_flights/0000.ndjson.gz", "del");
  const dir = mkdtempSync(join(tmpdir(), "offsite-"));
  try {
    assert.deepEqual(await restore({ dst, prefix: "", dir, privateKey: k.privateKey }), { files: 5, manifests: 3, missing: 2, mismatch: 0 }, "ett spor og én del i Været mangler");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.deepEqual(expectedFiles("wx/backup/d/manifest.json", { parts: [{ key: "backup/d/x" }] }), [{ path: "wx/backup/d/x" }]);
});

test("en del manifestet lister, men som mangler i kilden fra starten, gir ikke ferdigmerke (T13)", async () => {
  const k = generateKeys();
  const a = "backup/2026-12-20/a.json", b = "backup/2026-12-20/b.json";
  const manifest = JSON.stringify({ parts: [{ key: a }, { key: b }] });
  const wx = fake({ [a]: "del a", "backup/2026-12-20/manifest.json": manifest });
  const dst = fake({}, { writeOnly: true });
  const src = (s) => (s.name === "wx" ? wx : fake());
  const now = Date.parse("2026-12-26T03:00:00Z");
  const s1 = await run(config(k), { src, dst, now });
  assert.equal(s1.state, "failed");
  assert.deepEqual(s1.failed, [{ source: "wx", set: "backup/", missing: 1 }]);
  assert.ok(!dst.m.has("wx/backup/2026-12-20/manifest.json.hn1"), "ikke merket hel uten b");
  wx.m.set(b, Buffer.from("del b"));
  const s2 = await run(config(k), { src, dst, now: now + DAY });
  assert.equal(s2.state, "complete");
  assert.ok(dst.m.has(`wx/${b}.hn1`) && dst.m.has("wx/backup/2026-12-20/manifest.json.hn1"), "neste kjøring reparerer");
});

test("en del med annen størrelse eller sjekksum enn manifestet, sendes ikke og gir ikke ferdigmerke", async () => {
  const k = generateKeys();
  const a = "backup/2026-12-20/a.json";
  const sha = createHash("sha256").update("riktig").digest("hex");
  for (const part of [{ key: a, sha256: sha }, { key: a, bytes: 99 }]) {
    const wx = fake({ [a]: "endret", "backup/2026-12-20/manifest.json": JSON.stringify({ parts: [part] }) });
    const dst = fake({}, { writeOnly: true });
    const s = await run(config(k), { src: (x) => (x.name === "wx" ? wx : fake()), dst, now: Date.parse("2026-12-26T03:00:00Z") });
    assert.equal(s.state, "failed");
    assert.ok(!dst.m.has("wx/backup/2026-12-20/manifest.json.hn1"));
  }
});

test("et manifest som ikke kan leses, gir ikke ferdigmerke", async () => {
  const k = generateKeys();
  const wx = fake({ "backup/2026-12-20/a.json": "a", "backup/2026-12-20/manifest.json": "ikke json" });
  const dst = fake({}, { writeOnly: true });
  const s = await run(config(k), { src: (x) => (x.name === "wx" ? wx : fake()), dst, now: Date.parse("2026-12-26T03:00:00Z") });
  assert.equal(s.state, "failed");
  assert.ok(!dst.m.has("wx/backup/2026-12-20/manifest.json.hn1"));
});

test("de små settene i alle kildene tas før kopien av filene, og for gamle kopier gir failed (T21)", async () => {
  const k = generateKeys();
  const flights = fake(Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`t/u/${i}.igc`, "spor"])));
  const account = fake({ "backup/2026-12-26/people.json": "[]", "backup/2026-12-26/manifest.json": JSON.stringify({ parts: [{ key: "backup/2026-12-26/people.json" }] }) });
  const c = config(k);
  c.sources = [...c.sources, { name: "account", endpoint: "https://r2.example.invalid", bucket: "account-backup", sets: [{ kind: "complete", prefix: "backup/", complete: "manifest.json", max_age_days: 2 }] }];
  c.sources[1].sets = [{ ...c.sources[1].sets[0], max_age_days: 9 }];
  const dst = fake({}, { writeOnly: true });
  let t = 0;
  // Tiden går ut midt i kopien av filene i Flylogg, som står først i lista
  const s = await run(c, { src: (x) => (x.name === "account" ? account : x.name === "wx" ? fake() : flights), dst, now: Date.parse("2026-12-26T05:00:00Z"), deadline: 30, clock: () => t++, parallel: 1 });
  assert.ok(dst.m.has("account/backup/2026-12-26/manifest.json.hn1"), "Konto kom med selv om tiden gikk ut");
  assert.ok(dst.m.size < 53, "tiden gikk ut i kopien av filene");
  assert.equal(s.state, "failed", "Været har ingen hel kopi i målet");
  assert.deepEqual(s.stale, [{ source: "wx", set: "backup/", days: null }]);
  assert.deepEqual(s.ages.find((a) => a.source === "account"), { source: "account", set: "backup/", newest: "2026-12-26", days: 0 });
  assert.ok(validateConfig({ ...c, sources: [{ ...c.sources[2], sets: [{ ...c.sources[2].sets[0], max_age_days: 0 }] }] }).some((e) => e.includes("max_age_days")));
});

test("en kopi som fortsetter etter at kilden er endret, tar delen på nytt og kan hentes ut hel (F08)", async () => {
  const k = generateKeys();
  const a = "backup/2026-12-20/a.json", b = "backup/2026-12-20/b.json", mkey = "backup/2026-12-20/manifest.json";
  const sha = (x) => createHash("sha256").update(x).digest("hex");
  const wx = fake({ [a]: "versjon 1", [b]: "del b", [mkey]: JSON.stringify({ parts: [{ key: a, sha256: sha("versjon 1") }, { key: b, sha256: sha("del b") }] }) });
  const dst = fake();
  const src = (s) => (s.name === "wx" ? wx : fake());
  const now = Date.parse("2026-12-26T03:00:00Z");
  // Tiden går ut etter første del: a er kopiert, b ikke
  let out = false;
  const put = dst.put.bind(dst);
  dst.put = async (key, v) => { await put(key, v); if (key === `wx/${a}${SUFFIX}`) out = true; };
  const s1 = await run(config(k), { src, dst, now, parallel: 1, deadline: 1, clock: () => (out ? 2 : 0) });
  dst.put = put;
  assert.equal(s1.done, false);
  assert.ok(dst.m.has(`wx/${a}${SUFFIX}`) && !dst.m.has(`wx/${b}${SUFFIX}`));
  assert.ok(dst.m.has(sumKey("wx", a, sha("versjon 1"))));
  // Kilden lager delen på nytt med samme navn og samme lengde
  wx.m.set(a, Buffer.from("versjon 2"));
  wx.m.set(mkey, Buffer.from(JSON.stringify({ parts: [{ key: a, sha256: sha("versjon 2") }, { key: b, sha256: sha("del b") }] })));
  assert.equal((await run(config(k), { src, dst, now: now + DAY })).state, "complete");
  const dir = mkdtempSync(join(tmpdir(), "offsite-"));
  try {
    const r = await restore({ dst, prefix: "wx/", dir, privateKey: k.privateKey });
    assert.deepEqual(r, { files: 3, manifests: 1, missing: 0, mismatch: 0 });
    assert.deepEqual(restoreProblems(r), []);
    assert.equal(readFileSync(join(dir, "wx", a), "utf8"), "versjon 2");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("uthentingen stopper en del med feil sjekksum, og et tomt mål er ikke en vellykket uthenting (F08)", async () => {
  const k = generateKeys();
  const dst = fake();
  const put = (name, body) => dst.m.set(name + SUFFIX, encrypt(Buffer.from(body), k.publicKey, name + SUFFIX));
  put("wx/backup/d/manifest.json", JSON.stringify({ parts: [{ key: "backup/d/a", sha256: createHash("sha256").update("riktig").digest("hex") }] }));
  put("wx/backup/d/a", "endret");
  const dir = mkdtempSync(join(tmpdir(), "offsite-"));
  try {
    const r = await restore({ dst, prefix: "wx/", dir, privateKey: k.privateKey });
    assert.equal(r.mismatch, 1);
    assert.match(restoreProblems(r).join("\n"), /sjekksummen/);
    const empty = await restore({ dst: fake(), prefix: "wx/", dir, privateKey: k.privateKey });
    assert.deepEqual(empty, { files: 0, manifests: 0, missing: 0, mismatch: 0 });
    assert.match(restoreProblems(empty).join("\n"), /Fant ingen filer/);
    assert.match(restoreProblems({ files: 2, manifests: 0, missing: 0, mismatch: 0 }).join("\n"), /ingen manifester/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
