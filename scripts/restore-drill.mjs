// Øvelse i å hente kopien utenfor Cloudflare tilbake (docs/restore-drill.md). Kjøres lokalt av eieren:
//
//   node scripts/restore-drill.mjs <mappe> [--behold]
//
// Henter den nyeste hele kopien av hvert sett (Konto, dagskopien og klubbdataene i Flylogg, Været og dagskopien av oppsettet,
// Kunnskap, Luftrom og Status) fra målet, dekrypterer
// den til <mappe>, kontrollerer hver del mot manifestet (finnes, størrelse, sjekksum) og teller radene per tabell mot
// manifestet. Til slutt skrives et fingeravtrykk per sett: SHA-256 over lista «<nøkkel i kilden> <sha256>» sortert, for
// alle filene unntatt manifest.json (det er kontrollert over, og API-et til R2 gir det ikke alltid tilbake byte for byte).
// Det samme regnes ut på filene i R2, så like fingeravtrykk betyr at kopien utenfor Cloudflare gir de samme bytene tilbake.
// Koblingene mellom tabellene kontrolleres også (RELATIONS), fordi rader og sjekksummer ikke viser om det som hører
// sammen, er med i den samme kopien (en kopi tatt over flere timer kan ha en rad uten raden den peker på).
// Sporene og bildene (flights/files/) er store, så bare et fast utvalg hentes: filene i den nyeste hele kopien der
// SHA-256 av nøkkelen begynner med SAMPLE_PREFIX (omtrent én av 256). Utvalget er det samme hver gang og kan regnes ut
// på filene i R2, så fingeravtrykket for utvalget sammenlignes på samme måte (sampleOf, filesSample).
//
// Skriver bare antall, datoer, tabellnavn og sjekksummer, aldri innhold. Mappa slettes etterpå, med mindre --behold er
// med, fordi den har personopplysninger i klartekst. Ingenting skrives til målet eller til Cloudflare.
//
// Nøklene kommer fra miljøet:
//   OFFSITE_PRIVATE_KEY                            den private nøkkelen (hn1priv:…) fra passordbehandleren
//   OFFSITE_ACCESS_KEY_ID, OFFSITE_SECRET_ACCESS_KEY   en nøkkel hos leverandøren som kan lese bøtta, eller
//   B2_KEY_ID, B2_KEY                              hovednøkkelen hos Backblaze: da lages en lesenøkkel bare for bøtta
//                                                  som gjelder i én time, og den slettes når øvelsen er ferdig
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { decrypt } from "./offsite-crypto.mjs";
import { restore, SUFFIX } from "./offsite.mjs";
import { bucket } from "./s3.mjs";

/** Settene som øves på: hvor de ligger i målet, og hvordan den nyeste hele kopien kjennes igjen. */
export const SETS = [
  { name: "Konto", site: "account", prefix: "account/backup/", whole: /^account\/backup\/(\d{4}-\d{2}-\d{2})\/manifest\.json$/ },
  { name: "Flylogg, brukertabellene", site: "flights", prefix: "flights/db/", whole: /^flights\/db\/(\d{4}-\d{2}-\d{2})\.json\.gz$/, file: true },
  { name: "Flylogg, klubbdataene", site: "flights", prefix: "flights/ext/", whole: /^flights\/ext\/(\d{4}-\d{2}-\d{2})\/manifest\.json$/ },
  { name: "Været", site: "wx", prefix: "wx/backup/", whole: /^wx\/backup\/(\d{4}-\d{2}-\d{2})\/manifest\.json$/ },
  { name: "Kunnskap", site: "knowledge", prefix: "knowledge/backup/", whole: /^knowledge\/backup\/(\d{4}-\d{2}-\d{2})\/manifest\.json$/ },
  { name: "Været, oppsettet", site: "wx", prefix: "wx/daily/", whole: /^wx\/daily\/(\d{4}-\d{2}-\d{2})\/manifest\.json$/ },
  { name: "Luftrom", site: "airspace", prefix: "airspace/backup/", whole: /^airspace\/backup\/(\d{4}-\d{2}-\d{2})\/manifest\.json$/ },
  { name: "Status", site: "status", prefix: "status/backup/", whole: /^status\/backup\/(\d{4}-\d{2}-\d{2})\/manifest\.json$/ },
];

/** Utvalget av sporene og bildene: nøklene i kilden der SHA-256 av nøkkelen begynner med SAMPLE_PREFIX. */
export const SAMPLE_PREFIX = "00";
export const sampleOf = (keys) => keys.filter((k) => sha(k).startsWith(SAMPLE_PREFIX)).sort();

/**
 * Henter utvalget fra den nyeste hele kopien av filene i Flylogg (flights/files/<dag>/), dekrypterer det til mappa og
 * kontrollerer størrelsen mot manifestet. Gir { day, listed, files: [{ key, sha256 }], problems } eller null uten hel kopi.
 */
export async function filesSample({ dst, dir, privateKey }) {
  const all = [...(await dst.list("flights/files/")).keys()].filter((k) => k.endsWith(SUFFIX)).map((k) => k.slice(0, -SUFFIX.length));
  const day = all.map((k) => /^flights\/files\/(\d{4}-\d{2}-\d{2})\/manifest\.json$/.exec(k)?.[1]).filter(Boolean).sort().pop();
  if (!day) return null;
  const base = `flights/files/${day}/`, root = resolve(dir);
  const get = async (rel) => {
    const blob = await dst.get(rel + SUFFIX);
    if (blob === null) return null;
    const out = resolve(root, rel);
    if (!out.startsWith(root + sep)) throw new Error("Ugyldig filnavn i kopien");
    const data = decrypt(blob, privateKey, rel + SUFFIX);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, data);
    return data;
  };
  const man = JSON.parse((await get(base + "manifest.json")).toString("utf8"));
  const sizes = new Map((man.keys || []).map((x) => [x.key, x.size]));
  const problems = [], files = [];
  for (const key of sampleOf([...sizes.keys()])) {
    const data = await get(base + key);
    if (data === null) { problems.push("en fil i utvalget mangler i kopien"); continue; }
    if (data.length !== sizes.get(key)) problems.push("en fil i utvalget har feil størrelse");
    files.push({ key, sha256: sha(data) });
  }
  return { day, listed: sizes.size, files, problems };
}

/** Den nyeste hele kopien av settet blant nøklene i målet (uten .hn1), som { day, prefix }, eller null. */
export function newest(set, keys) {
  let best = null;
  for (const k of keys) {
    const m = set.whole.exec(k);
    if (m && (!best || m[1] > best)) best = m[1];
  }
  if (!best) return null;
  return { day: best, prefix: set.file ? `${set.prefix}${best}.json.gz` : `${set.prefix}${best}/` };
}

const sha = (buf) => createHash("sha256").update(buf).digest("hex");

/** Fingeravtrykket til et sett: SHA-256 over «<nøkkel i kilden> <sha256>\n», sortert på nøkkelen. Samme utregning i R2. */
export function fingerprint(files) {
  return sha([...files].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)).map((f) => `${f.key} ${f.sha256}\n`).join(""));
}

/** Delene i en kopi som { key, table }, for de tre formatene, med manifestet. Dagskopien (file) har ingen deler. */
function partsOf(set, dir, day) {
  const root = resolve(dir, set.site);
  const base = set.prefix.slice(set.site.length + 1) + day + "/";
  const man = JSON.parse(readFileSync(resolve(root, base + "manifest.json"), "utf8"));
  const byTable = man.tables && !Array.isArray(man.tables);
  let parts = Array.isArray(man.parts) ? man.parts : byTable ? Object.entries(man.tables).flatMap(([t, x]) => (x.parts || []).map((p) => ({ ...p, table: t }))) : null;
  // Eldre kopier av Været har ikke lista over delene: da telles filene i mappa for hver tabell
  if (!parts) parts = (man.tables || []).flatMap((t) => (existsSync(resolve(root, base + t)) ? readdirSync(resolve(root, base + t)) : []).map((f) => ({ key: `${base}${t}/${f}`, table: t })));
  return { root, man, byTable, parts };
}

/** Radene i én del: en JSON-liste, eller én rad per linje når den er pakket (.gz). */
function partRows(root, key) {
  const buf = readFileSync(resolve(root, key));
  return key.endsWith(".gz") ? gunzipSync(buf).toString("utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : JSON.parse(buf.toString("utf8"));
}

/** Rader per tabell i filene som er hentet, og hva manifestet sier, for de tre formatene. */
export function countRows(set, dir, day) {
  const rows = {}, expected = {};
  if (set.file) {
    const d = JSON.parse(gunzipSync(readFileSync(resolve(dir, set.site, `db/${day}.json.gz`))).toString("utf8"));
    for (const [t, list] of Object.entries(d.tables || {})) rows[t] = list.length;
    return { rows, expected: null, at: d.at ? new Date(d.at).toISOString() : null };
  }
  const { root, man, byTable, parts } = partsOf(set, dir, day);
  for (const p of parts) rows[p.table] = (rows[p.table] || 0) + partRows(root, p.key).length;
  if (byTable) for (const [t, x] of Object.entries(man.tables)) expected[t] = x.rows;
  else Object.assign(expected, man.rows || {});
  return { rows, expected, at: man.at || null };
}

/**
 * Koblingene mellom tabellene som skal holde i en hel kopi: hver rad i table med en verdi i cols skal ha en rad i ref
 * med de samme verdiene i refCols. skip er verdier som ikke peker på noe (felles strømmer i Været har stasjonen «*»).
 * Kontrollert mot driften 31.12.2026: ingen brudd. Klubbdataene i Flylogg er ikke med: de hentes inn igjen fra kilden.
 */
export const RELATIONS = {
  Konto: [
    { table: "grants", cols: ["person_id"], ref: "people", refCols: ["id"] },
    { table: "tokens", cols: ["person_id"], ref: "people", refCols: ["id"] },
    { table: "prefs", cols: ["person_id"], ref: "people", refCols: ["id"] },
    { table: "people", cols: ["level"], ref: "levels", refCols: ["id"] },
  ],
  "Flylogg, brukertabellene": [
    { table: "flights", cols: ["owner"], ref: "users", refCols: ["id"] },
    { table: "user_emails", cols: ["user_id"], ref: "users", refCols: ["id"] },
    { table: "kv", cols: ["user_id"], ref: "users", refCols: ["id"] },
    { table: "avatars", cols: ["user_id"], ref: "users", refCols: ["id"] },
    { table: "club_requests", cols: ["user_id"], ref: "users", refCols: ["id"] },
    { table: "club_requests", cols: ["club_id"], ref: "clubs", refCols: ["id"] },
    { table: "users", cols: ["club"], ref: "clubs", refCols: ["id"] },
  ],
  "Været": [
    { table: "feeds", cols: ["station"], ref: "stations", refCols: ["id"], skip: ["*"] },
    { table: "obs", cols: ["station"], ref: "stations", refCols: ["id"] },
    { table: "obs_hour", cols: ["station"], ref: "stations", refCols: ["id"] },
    { table: "backfill", cols: ["station"], ref: "stations", refCols: ["id"] },
    { table: "cameras", cols: ["station"], ref: "stations", refCols: ["id"] },
    { table: "vision_obs", cols: ["camera"], ref: "cameras", refCols: ["id"] },
  ],
  "Været, oppsettet": [
    { table: "feeds", cols: ["station"], ref: "stations", refCols: ["id"], skip: ["*"] },
    { table: "cameras", cols: ["station"], ref: "stations", refCols: ["id"] },
  ],
  Kunnskap: [
    { table: "items", cols: ["kind", "id", "version"], ref: "versions", refCols: ["kind", "id", "version"] },
    { table: "items", cols: ["parent"], ref: "items", refCols: ["id"] },
  ],
};

/**
 * Brutte koblinger i kopien (RELATIONS), som tekster med antall. Leser én tabell om gangen, så store tabeller ikke må
 * ligge i minnet samtidig: nøklene i ref samles først, så sjekkes radene i table. En tabell som ikke er i kopien, er
 * ikke et brudd (eldre kopier).
 */
export function relationProblems(set, dir, day, relations = RELATIONS[set.name] || []) {
  if (!relations.length) return [];
  let tables;
  if (set.file) {
    const d = JSON.parse(gunzipSync(readFileSync(resolve(dir, set.site, `db/${day}.json.gz`))).toString("utf8"));
    tables = (t, each) => { for (const r of d.tables?.[t] || []) each(r); return t in (d.tables || {}); };
  } else {
    const { root, parts } = partsOf(set, dir, day);
    tables = (t, each) => { const ps = parts.filter((p) => p.table === t); for (const p of ps) for (const r of partRows(root, p.key)) each(r); return ps.length > 0; };
  }
  const keyOf = (r, cols) => JSON.stringify(cols.map((c) => r[c] ?? null));
  const out = [];
  for (const rel of relations) {
    const keys = new Set();
    if (!tables(rel.ref, (r) => keys.add(keyOf(r, rel.refCols)))) continue;
    let broken = 0, seen = false;
    const has = tables(rel.table, (r) => {
      seen = true;
      const v = rel.cols.map((c) => r[c] ?? null);
      if (v.some((x) => x == null) || (rel.skip && v.length === 1 && rel.skip.includes(v[0]))) return;
      if (!keys.has(JSON.stringify(v))) broken++;
    });
    if (has && seen && broken) out.push(`${rel.table}.${rel.cols.join("+")} → ${rel.ref}: ${broken} rader peker på noe som ikke er i kopien`);
  }
  return out;
}

/** Avvik mellom radene som er talt og manifestet, som tekster. */
export function rowProblems({ rows, expected }) {
  if (!expected) return [];
  const out = [];
  for (const t of new Set([...Object.keys(rows), ...Object.keys(expected)])) {
    if ((rows[t] ?? 0) !== (expected[t] ?? 0)) out.push(`${t}: ${rows[t] ?? 0} rader, manifestet sier ${expected[t] ?? 0}`);
  }
  return out;
}

async function b2(url, token, body) {
  const res = await fetch(url, { method: body ? "POST" : "GET", headers: { authorization: token, ...(body ? { "content-type": "application/json" } : {}) }, body: body && JSON.stringify(body) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${new URL(url).pathname}: HTTP ${res.status} ${json.code || ""}`.trim());
  return json;
}

/** Lager en lesenøkkel for bøtta med hovednøkkelen hos Backblaze. Gir { keyId, key, remove }. */
async function tempReadKey(id, secret, bucketName) {
  const auth = await b2("https://api.backblazeb2.com/b2api/v2/b2_authorize_account", "Basic " + Buffer.from(`${id}:${secret}`).toString("base64"));
  const api = (call, body) => b2(`${auth.apiUrl}/b2api/v2/${call}`, auth.authorizationToken, body);
  const b = (await api("b2_list_buckets", { accountId: auth.accountId, bucketName })).buckets[0];
  if (!b) throw new Error("Fant ikke bøtta hos leverandøren");
  const k = await api("b2_create_key", { accountId: auth.accountId, keyName: "hofstadnet-restore-drill", capabilities: ["listBuckets", "listFiles", "readFiles"], bucketId: b.bucketId, validDurationInSeconds: 3600 });
  return { keyId: k.applicationKeyId, key: k.applicationKey, remove: () => api("b2_delete_key", { applicationKeyId: k.applicationKeyId }) };
}

async function main(argv) {
  const config = JSON.parse(readFileSync(new URL("../offsite.json", import.meta.url), "utf8"));
  const env = process.env;
  const dir = argv.find((a) => !a.startsWith("--"));
  const keep = argv.includes("--behold");
  if (!dir || !env.OFFSITE_PRIVATE_KEY || !((env.OFFSITE_ACCESS_KEY_ID && env.OFFSITE_SECRET_ACCESS_KEY) || (env.B2_KEY_ID && env.B2_KEY))) {
    console.error("Bruk: sett OFFSITE_PRIVATE_KEY og en lesenøkkel (OFFSITE_ACCESS_KEY_ID og OFFSITE_SECRET_ACCESS_KEY) eller hovednøkkelen (B2_KEY_ID og B2_KEY), og kjør node scripts/restore-drill.mjs <mappe>");
    return 1;
  }
  if (existsSync(dir)) { console.error(`${dir} finnes fra før. Velg en mappe som ikke finnes, så ingenting blandes.`); return 1; }
  let temp = null;
  if (!env.OFFSITE_ACCESS_KEY_ID) {
    temp = await tempReadKey(env.B2_KEY_ID, env.B2_KEY, config.target.bucket);
    console.log("Lesenøkkel for bøtta laget (gjelder én time, slettes til slutt).");
  }
  const dst = bucket({ endpoint: config.target.endpoint, region: config.target.region, bucket: config.target.bucket,
    accessKeyId: temp ? temp.keyId : env.OFFSITE_ACCESS_KEY_ID, secretAccessKey: temp ? temp.key : env.OFFSITE_SECRET_ACCESS_KEY });
  let failed = 0;
  try {
    for (const set of SETS) {
      const started = Date.now();
      const keys = [...(await dst.list(set.prefix)).keys()].filter((k) => k.endsWith(SUFFIX)).map((k) => k.slice(0, -SUFFIX.length));
      const pick = newest(set, keys);
      if (!pick) { console.error(`${set.name}: ingen hel kopi i målet`); failed++; continue; }
      const r = await restore({ dst, prefix: pick.prefix, dir, privateKey: env.OFFSITE_PRIVATE_KEY });
      const problems = [];
      if (!r.files) problems.push("ingen filer");
      if (!set.file && !r.manifests) problems.push("manifestet mangler");
      if (r.missing) problems.push(`${r.missing} deler mangler eller har feil størrelse`);
      if (r.mismatch) problems.push(`${r.mismatch} deler har feil sjekksum`);
      let count = null;
      let links = null;
      if (!problems.length) {
        count = countRows(set, dir, pick.day);
        problems.push(...rowProblems(count));
        // Koblingene mellom tabellene (RELATIONS): at radene som hører sammen, er med i den samme kopien
        links = relationProblems(set, dir, pick.day);
        problems.push(...links);
      }
      const files = keys.filter((k) => k.startsWith(pick.prefix) && !k.endsWith("/manifest.json")).map((k) => ({ key: k.slice(set.site.length + 1), sha256: sha(readFileSync(resolve(dir, k))) }));
      const secs = ((Date.now() - started) / 1000).toFixed(1);
      console.log(`\n${set.name}: kopien fra ${pick.day}${count?.at ? ` (laget ${count.at})` : ""}, ${r.files} filer på ${secs} s`);
      if (count) console.log("  Rader: " + Object.entries(count.rows).map(([t, n]) => `${t} ${n}`).join(", "));
      if (links && !links.length && RELATIONS[set.name]) console.log(`  Koblingene mellom tabellene holder (${RELATIONS[set.name].length} kontrollert)`);
      console.log(`  Fingeravtrykk: ${fingerprint(files)}`);
      if (problems.length) { failed++; for (const p of problems) console.error("  Avvik: " + p); }
      else console.log("  Stemmer med manifestet" + (set.file ? " (dagskopien har ikke manifest: sjekk fingeravtrykket)" : ""));
    }
    // Sporene og bildene: et fast utvalg av den nyeste hele kopien (filesSample)
    {
      const started = Date.now();
      const r = await filesSample({ dst, dir, privateKey: env.OFFSITE_PRIVATE_KEY });
      if (!r) { console.error("\nFlylogg, spor og bilder: ingen hel kopi i målet"); failed++; }
      else {
        console.log(`\nFlylogg, spor og bilder: kopien fra ${r.day}, utvalg ${r.files.length} av ${r.listed} filer på ${((Date.now() - started) / 1000).toFixed(1)} s`);
        console.log(`  Fingeravtrykk for utvalget: ${fingerprint(r.files)}`);
        if (!r.files.length) r.problems.push("utvalget er tomt");
        if (r.problems.length) { failed++; for (const p of new Set(r.problems)) console.error(`  Avvik: ${p} (${r.problems.filter((x) => x === p).length})`); }
        else console.log("  Alle filene i utvalget finnes og har riktig størrelse");
      }
    }
  } finally {
    if (temp) await temp.remove().then(() => console.log("\nLesenøkkelen er slettet."), () => console.error("\nFikk ikke slettet lesenøkkelen. Den går ut av seg selv etter én time."));
    if (!keep) rmSync(dir, { recursive: true, force: true });
  }
  console.log(failed ? `\n${failed} sett har avvik. Kopien er ikke klar til bruk for dem.` : `\nAlle settene er hentet, dekryptert og kontrollert.${keep ? "" : " Mappa er slettet."}`);
  return failed ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => { console.error(e.message); process.exit(1); });
}
