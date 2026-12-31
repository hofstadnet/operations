// Øvelse i å hente kopien utenfor Cloudflare tilbake (docs/restore-drill.md). Kjøres lokalt av eieren:
//
//   node scripts/restore-drill.mjs <mappe> [--behold]
//
// Henter den nyeste hele kopien av hvert sett (Konto, dagskopien og klubbdataene i Flylogg, Været, Kunnskap) fra målet, dekrypterer
// den til <mappe>, kontrollerer hver del mot manifestet (finnes, størrelse, sjekksum) og teller radene per tabell mot
// manifestet. Til slutt skrives et fingeravtrykk per sett: SHA-256 over lista «<nøkkel i kilden> <sha256>» sortert, for
// alle filene unntatt manifest.json (det er kontrollert over, og API-et til R2 gir det ikke alltid tilbake byte for byte).
// Det samme regnes ut på filene i R2, så like fingeravtrykk betyr at kopien utenfor Cloudflare gir de samme bytene tilbake.
// Sporene og bildene (flights/files/) er ikke med: de er store, og innholdet er det samme som i R2.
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
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { restore, SUFFIX } from "./offsite.mjs";
import { bucket } from "./s3.mjs";

/** Settene som øves på: hvor de ligger i målet, og hvordan den nyeste hele kopien kjennes igjen. */
export const SETS = [
  { name: "Konto", site: "account", prefix: "account/backup/", whole: /^account\/backup\/(\d{4}-\d{2}-\d{2})\/manifest\.json$/ },
  { name: "Flylogg, brukertabellene", site: "flights", prefix: "flights/db/", whole: /^flights\/db\/(\d{4}-\d{2}-\d{2})\.json\.gz$/, file: true },
  { name: "Flylogg, klubbdataene", site: "flights", prefix: "flights/ext/", whole: /^flights\/ext\/(\d{4}-\d{2}-\d{2})\/manifest\.json$/ },
  { name: "Været", site: "wx", prefix: "wx/backup/", whole: /^wx\/backup\/(\d{4}-\d{2}-\d{2})\/manifest\.json$/ },
  { name: "Kunnskap", site: "knowledge", prefix: "knowledge/backup/", whole: /^knowledge\/backup\/(\d{4}-\d{2}-\d{2})\/manifest\.json$/ },
];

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

/** Rader per tabell i filene som er hentet, og hva manifestet sier, for de tre formatene. */
export function countRows(set, dir, day) {
  const root = resolve(dir, set.site);
  const rows = {}, expected = {};
  if (set.file) {
    const d = JSON.parse(gunzipSync(readFileSync(resolve(root, `db/${day}.json.gz`))).toString("utf8"));
    for (const [t, list] of Object.entries(d.tables || {})) rows[t] = list.length;
    return { rows, expected: null, at: d.at ? new Date(d.at).toISOString() : null };
  }
  const base = set.prefix.slice(set.site.length + 1) + day + "/";
  const man = JSON.parse(readFileSync(resolve(root, base + "manifest.json"), "utf8"));
  const byTable = man.tables && !Array.isArray(man.tables);
  let parts = Array.isArray(man.parts) ? man.parts : byTable ? Object.entries(man.tables).flatMap(([t, x]) => (x.parts || []).map((p) => ({ ...p, table: t }))) : null;
  // Eldre kopier av Været har ikke lista over delene: da telles filene i mappa for hver tabell
  if (!parts) parts = (man.tables || []).flatMap((t) => (existsSync(resolve(root, base + t)) ? readdirSync(resolve(root, base + t)) : []).map((f) => ({ key: `${base}${t}/${f}`, table: t })));
  for (const p of parts) {
    const buf = readFileSync(resolve(root, p.key));
    const n = p.key.endsWith(".gz") ? gunzipSync(buf).toString("utf8").split("\n").filter(Boolean).length : JSON.parse(buf.toString("utf8")).length;
    rows[p.table] = (rows[p.table] || 0) + n;
  }
  if (byTable) for (const [t, x] of Object.entries(man.tables)) expected[t] = x.rows;
  else Object.assign(expected, man.rows || {});
  return { rows, expected, at: man.at || null };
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
      if (!problems.length) {
        count = countRows(set, dir, pick.day);
        problems.push(...rowProblems(count));
      }
      const files = keys.filter((k) => k.startsWith(pick.prefix) && !k.endsWith("/manifest.json")).map((k) => ({ key: k.slice(set.site.length + 1), sha256: sha(readFileSync(resolve(dir, k))) }));
      const secs = ((Date.now() - started) / 1000).toFixed(1);
      console.log(`\n${set.name}: kopien fra ${pick.day}${count?.at ? ` (laget ${count.at})` : ""}, ${r.files} filer på ${secs} s`);
      if (count) console.log("  Rader: " + Object.entries(count.rows).map(([t, n]) => `${t} ${n}`).join(", "));
      console.log(`  Fingeravtrykk: ${fingerprint(files)}`);
      if (problems.length) { failed++; for (const p of problems) console.error("  Avvik: " + p); }
      else console.log("  Stemmer med manifestet" + (set.file ? " (dagskopien har ikke manifest: sjekk fingeravtrykket)" : ""));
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
