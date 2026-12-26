// Kopi av sikkerhetskopiene utenfor Cloudflare (beslutning 0003, offsite.json).
//
// Leser bøttene med sikkerhetskopier i R2 (flights-backup, wx-backup) med et token som bare kan lese, krypterer hver
// fil for eierens offentlige nøkkel (offsite-crypto.mjs) og legger den i en bøtte hos en annen leverandør med en nøkkel
// som bare kan liste og skrive. Jobben kan verken lese eller slette det som ligger der: bøtta låser hver fil i 30
// dager og sletter den etter `keep_days` (oppsettet hos leverandøren, docs/offsite.md).
//
// Tre slags sett i offsite.json:
//   once      hver fil under prefikset kopieres én gang (dagskopiene av databasen)
//   complete  mappene under prefikset kopieres når de har fila `complete` (ukekopiene med manifest.json).
//             Manifestet kopieres sist, og bare når hver del er kontrollert i målet (finnes, riktig størrelse), så en
//             mappe med manifest i målet er hel. Forsvinner en del underveis, skrives ikke manifestet, og kjøringen feiler
//   snapshot  en full kopi av filene under `prefixes` i <navn>/<target>/<dato>/ når den siste hele er eldre enn
//             `every_days`. Filer med et merke under `exclude_marked` (slettet på siden) er ikke med. Kopien fordeles
//             på flere kjøringer og er hel når manifest.json er skrevet. Mellom de hele kopiene fylles den siste på
//             med nye filer hver natt (manifestet lister det som fantes da den ble hel). Filer som slettes i kilden mens
//             kopien lages, telles i `removed` i manifestet og er ikke med i lista
// I målet heter hver fil <navn>/<nøkkel i kilden>.hn1.
//
// Bruk:
//   node scripts/offsite.mjs --validate          kontrollerer offsite.json (uten nettverk)
//   node scripts/offsite.mjs --keygen            lager et nytt nøkkelpar (eieren, lokalt)
//   node scripts/offsite.mjs                     kopierer (arbeidsflyten offsite.yml)
//   node scripts/offsite.mjs --restore <prefiks> <mappe>   henter og dekrypterer (eieren, med lesenøkkel)
// Kjøringen ender i én av tre tilstander (`state`): complete (alt er kopiert og kontrollert), partial (tiden gikk ut,
// resten tas neste natt) eller failed (en del mangler, prosesskode 1). Arbeidsflyten lukker saken om feil bare ved complete.
// Nøklene kommer fra miljøet: R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, OFFSITE_ACCESS_KEY_ID, OFFSITE_SECRET_ACCESS_KEY,
// og for --restore OFFSITE_PRIVATE_KEY. Loggen har bare antall og størrelser, aldri filnavn: repoet er offentlig.
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { decrypt, encrypt, generateKeys, isPublicKey, OVERHEAD } from "./offsite-crypto.mjs";
import { bucket } from "./s3.mjs";

const DAY = 864e5;
export const SUFFIX = ".hn1";
const KINDS = ["once", "complete", "snapshot"];

/** Feilene i offsite.json, som tekster. Tom liste når fila er i orden. */
export function validateConfig(c) {
  const errors = [];
  if (!c || typeof c !== "object") return ["offsite.json er ikke et objekt"];
  const t = c.target;
  if (!t || typeof t !== "object") errors.push("target mangler");
  else {
    for (const k of ["endpoint", "region", "bucket"]) if (t[k] !== null && typeof t[k] !== "string") errors.push(`target.${k} skal være tekst eller null`);
    if (typeof t.endpoint === "string" && !/^https:\/\/[^/]+$/.test(t.endpoint)) errors.push("target.endpoint skal være https://vert uten sti");
  }
  if (c.public_key !== null && !isPublicKey(c.public_key)) errors.push("public_key skal være null eller en nøkkel fra --keygen (hn1pub:…)");
  if (!Number.isInteger(c.keep_days) || c.keep_days < 31) errors.push("keep_days skal være et heltall på minst 31 (låsen er 30 dager)");
  if (!Number.isInteger(c.max_minutes) || c.max_minutes < 5 || c.max_minutes > 330) errors.push("max_minutes skal være mellom 5 og 330");
  if (!Array.isArray(c.sources) || !c.sources.length) return [...errors, "sources skal være en liste"];
  const names = new Set();
  for (const [i, s] of c.sources.entries()) {
    const at = `sources[${i}]`;
    if (!/^[a-z0-9-]+$/.test(s.name || "")) errors.push(`${at}.name skal være små bokstaver, tall og -`);
    if (names.has(s.name)) errors.push(`${at}.name finnes fra før`);
    names.add(s.name);
    if (!/^https:\/\/[^/]+$/.test(s.endpoint || "")) errors.push(`${at}.endpoint skal være https://vert uten sti`);
    if (typeof s.bucket !== "string" || !s.bucket) errors.push(`${at}.bucket mangler`);
    if (!Array.isArray(s.sets) || !s.sets.length) { errors.push(`${at}.sets skal være en liste`); continue; }
    const targets = new Set();
    for (const [j, set] of s.sets.entries()) {
      const sat = `${at}.sets[${j}]`;
      if (!KINDS.includes(set.kind)) { errors.push(`${sat}.kind skal være ${KINDS.join(", ")}`); continue; }
      const prefixes = set.kind === "snapshot" ? set.prefixes : [set.prefix];
      if (!Array.isArray(prefixes) || !prefixes.length || prefixes.some((p) => typeof p !== "string" || !/^[a-z0-9_-]+\/$/i.test(p))) errors.push(`${sat}: prefiksene skal ende med / og ikke ha flere nivåer`);
      if (set.kind === "complete" && (typeof set.complete !== "string" || !set.complete)) errors.push(`${sat}.complete mangler`);
      if (set.kind === "snapshot") {
        if (!/^[a-z0-9_-]+$/.test(set.target || "")) errors.push(`${sat}.target skal være et mappenavn`);
        if (!Number.isInteger(set.every_days) || set.every_days < 1 || set.every_days > c.keep_days - 7) errors.push(`${sat}.every_days skal være minst 1 og minst en uke under keep_days, så det alltid finnes en hel kopi`);
        if (set.exclude_marked !== undefined && !/^[a-z0-9_-]+\/$/i.test(set.exclude_marked)) errors.push(`${sat}.exclude_marked skal være et prefiks`);
      }
      for (const p of set.kind === "snapshot" ? [set.target + "/"] : prefixes) {
        if (targets.has(p)) errors.push(`${sat}: ${p} brukes av flere sett`);
        targets.add(p);
      }
    }
  }
  return errors;
}

/** Om jobben har alt den trenger for å kopiere: mål, nøkkel og hemmeligheter. */
export function ready(c, env) {
  const missing = [];
  for (const k of ["endpoint", "region", "bucket"]) if (!c.target?.[k]) missing.push(`target.${k}`);
  if (!c.public_key) missing.push("public_key");
  for (const k of ["R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "OFFSITE_ACCESS_KEY_ID", "OFFSITE_SECRET_ACCESS_KEY"]) if (!env[k]) missing.push(k);
  return missing;
}

const dayOf = (t) => new Date(t).toISOString().slice(0, 10);
const isDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s);

/** Kjører oppgavene med høyst `n` samtidig, og stopper å starte nye når `stop()` sier det. */
async function pool(items, n, work, stop) {
  let i = 0;
  const next = async () => { while (i < items.length && !stop()) await work(items[i++]); };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, next));
  return i >= items.length;
}

/**
 * Én kjøring: går gjennom kildene og settene og kopierer det som mangler i målet. `src(name)` og `dst` er bøtter fra
 * s3.mjs (eller falske i testene). Gir tall for loggen og `done: false` når tiden gikk ut før alt var kopiert.
 */
export async function run(config, { src, dst, now = Date.now(), deadline = Infinity, parallel = 12, clock = Date.now }) {
  const stats = { files: 0, bytes: 0, skipped: 0, snapshots: 0, done: true, failed: [], sets: [] };
  const stop = () => clock() > deadline;
  const gone = new Set();
  const copy = async (from, key, name, target) => {
    const data = await from.get(key);
    if (data === null) { stats.skipped++; gone.add(`${name}/${key}`); return null; } // slettet mens kjøringen pågikk
    const t = `${name}/${target ?? key}${SUFFIX}`;
    await dst.put(t, encrypt(data, config.public_key, t));
    stats.files++;
    stats.bytes += data.length;
    return data.length;
  };
  for (const s of config.sources) {
    const from = src(s);
    for (const set of s.sets) {
      if (stop()) { stats.done = false; break; }
      const before = stats.files;
      if (set.kind === "once") {
        const have = await dst.list(`${s.name}/${set.prefix}`);
        const todo = [...(await from.list(set.prefix)).keys()].filter((k) => !have.has(`${s.name}/${k}${SUFFIX}`)).sort();
        if (!(await pool(todo, parallel, (k) => copy(from, k, s.name), stop))) stats.done = false;
      } else if (set.kind === "complete") {
        const all = await from.list(set.prefix);
        const have = await dst.list(`${s.name}/${set.prefix}`);
        const dirs = [...new Set([...all.keys()].filter((k) => k.endsWith("/" + set.complete)).map((k) => k.slice(0, -set.complete.length)))].sort();
        for (const dir of dirs) {
          if (have.has(`${s.name}/${dir}${set.complete}${SUFFIX}`)) continue;
          const expected = [...all].filter(([k]) => k.startsWith(dir) && k !== dir + set.complete);
          const parts = expected.map(([k]) => k).filter((k) => !have.has(`${s.name}/${k}${SUFFIX}`)).sort();
          if (!(await pool(parts, parallel, (k) => copy(from, k, s.name), stop))) { stats.done = false; break; }
          // Merket skrives bare når hver del finnes i målet med riktig størrelse. Ellers prøver neste kjøring igjen
          const got = await dst.list(`${s.name}/${dir}`);
          const lacking = expected.filter(([k, size]) => got.get(`${s.name}/${k}${SUFFIX}`) !== size + OVERHEAD).length;
          if (lacking) { stats.failed.push({ source: s.name, set: set.prefix, missing: lacking }); continue; }
          if ((await copy(from, dir + set.complete, s.name)) === null) stats.failed.push({ source: s.name, set: set.prefix, missing: 1 });
        }
      } else {
        const base = `${s.name}/${set.target}/`;
        const existing = await dst.list(base);
        const snaps = new Map();
        for (const k of existing.keys()) {
          const d = k.slice(base.length).split("/")[0];
          if (!isDay(d)) continue;
          const e = snaps.get(d) || { complete: false, keys: new Map() };
          if (k === `${base}${d}/manifest.json${SUFFIX}`) e.complete = true;
          else e.keys.set(k.slice(base.length + d.length + 1, -SUFFIX.length), existing.get(k));
          snaps.set(d, e);
        }
        const days = [...snaps.keys()].sort();
        const lastComplete = days.filter((d) => snaps.get(d).complete).pop();
        const open = days.filter((d) => !snaps.get(d).complete && (!lastComplete || d > lastComplete)).pop();
        // Er den siste hele kopien ny nok, fylles den på med filene som er kommet til siden, så nye spor ikke venter
        // på neste hele kopi. Ellers fortsetter en påbegynt kopi, eller en ny startes. En påbegynt kopi som er så gammel
        // at de første filene snart slettes av leverandøren, startes på nytt.
        const fresh = lastComplete && !open && now - Date.parse(lastComplete) < set.every_days * DAY;
        const day = fresh ? lastComplete : open && now - Date.parse(open) < (config.keep_days - set.every_days) * DAY ? open : dayOf(now);
        const done = snaps.get(day)?.keys || new Map();
        const marked = set.exclude_marked ? await from.list(set.exclude_marked) : new Map();
        const files = new Map();
        for (const p of set.prefixes) for (const [k, size] of await from.list(p)) if (!marked.has(set.exclude_marked + k)) files.set(k, size);
        // I en kopi som bygges, tas filer med annen størrelse enn i kilden (et spor som er byttet) på nytt. Påfyllet av en hel
        // kopi tar bare nye filer, så den stemmer med manifestet sitt
        const todo = [...files].filter(([k, size]) => (fresh ? !done.has(k) : done.get(k) !== size + OVERHEAD)).map(([k]) => k).sort();
        if (!(await pool(todo, parallel, (k) => copy(from, k, s.name, `${set.target}/${day}/${k}`), stop))) { stats.done = false; continue; }
        if (fresh) { stats.sets.push({ source: s.name, set: set.target, files: stats.files - before }); continue; }
        // Filer som ble slettet i kilden underveis, er ikke med. Resten kontrolleres i målet før manifestet skrives
        let removed = 0;
        for (const k of [...files.keys()]) if (gone.has(`${s.name}/${k}`)) { files.delete(k); removed++; }
        const got = await dst.list(`${base}${day}/`);
        const lacking = [...files].filter(([k, size]) => got.get(`${base}${day}/${k}${SUFFIX}`) !== size + OVERHEAD).length;
        if (lacking) { stats.failed.push({ source: s.name, set: set.target, missing: lacking }); continue; }
        // Manifestet lister det som var i kilden da kopien ble hel, så en gjenoppretting vet hva som skal finnes
        const manifest = JSON.stringify({ day, source: s.bucket, prefixes: set.prefixes, files: files.size, removed, bytes: [...files.values()].reduce((a, b) => a + b, 0), keys: [...files].map(([key, size]) => ({ key, size })) });
        const t = `${base}${day}/manifest.json${SUFFIX}`;
        await dst.put(t, encrypt(Buffer.from(manifest), config.public_key, t));
        stats.snapshots++;
      }
      stats.sets.push({ source: s.name, set: set.kind === "snapshot" ? set.target : set.prefix, files: stats.files - before });
    }
  }
  stats.state = stats.failed.length ? "failed" : stats.done ? "complete" : "partial";
  return stats;
}

/**
 * Filene et manifest sier skal finnes, med stier relativt til mappa det ble hentet til. Forstår manifestene fra
 * snapshot-settene (`keys`), Været (`parts`) og klubbdataene i Flylogg (`tables.*.parts`).
 */
export function expectedFiles(manifestPath, m) {
  const site = manifestPath.split("/")[0];
  const dir = manifestPath.slice(0, manifestPath.lastIndexOf("/") + 1);
  const out = [];
  for (const k of Array.isArray(m?.keys) ? m.keys : []) out.push({ path: dir + k.key, size: k.size });
  for (const p of Array.isArray(m?.parts) ? m.parts : []) out.push({ path: `${site}/${p.key}` });
  for (const t of m?.tables && typeof m.tables === "object" && !Array.isArray(m.tables) ? Object.values(m.tables) : []) for (const p of t?.parts || []) out.push({ path: `${site}/${p.key}` });
  return out;
}

/** Henter alt under `prefix` i målet, dekrypterer det og skriver filene under `dir` med navnene fra kilden. */
export async function restore({ dst, prefix, dir, privateKey }) {
  const keys = [...(await dst.list(prefix)).keys()].filter((k) => k.endsWith(SUFFIX)).sort();
  const root = resolve(dir);
  let n = 0;
  for (const k of keys) {
    const blob = await dst.get(k);
    if (blob === null) continue;
    const out = resolve(root, k.slice(0, -SUFFIX.length));
    if (!out.startsWith(root + sep)) throw new Error("Ugyldig filnavn i kopien");
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, decrypt(blob, privateKey, k));
    n++;
  }
  // Avstemmer mot manifestene: en kopi der en del mangler eller har feil størrelse, er ikke klar til bruk
  let missing = 0, manifests = 0;
  for (const k of keys) {
    const rel = k.slice(0, -SUFFIX.length);
    if (!rel.endsWith("/manifest.json")) continue;
    const file = resolve(root, rel);
    if (!existsSync(file)) continue;
    manifests++;
    for (const f of expectedFiles(rel, JSON.parse(readFileSync(file, "utf8")))) {
      const p = resolve(root, f.path);
      if (!p.startsWith(root + sep) || !existsSync(p) || (f.size !== undefined && statSync(p).size !== f.size)) missing++;
    }
  }
  return { files: n, manifests, missing };
}

const mb = (b) => (b / 1e6).toFixed(1) + " MB";

async function main(argv) {
  const config = JSON.parse(readFileSync(new URL("../offsite.json", import.meta.url), "utf8"));
  if (argv.includes("--keygen")) {
    const { publicKey, privateKey } = generateKeys();
    console.log("Offentlig nøkkel (legges i public_key i offsite.json):\n" + publicKey);
    console.log("\nPrivat nøkkel (bare i passordbehandleren, aldri i GitHub eller i repoet):\n" + privateKey);
    return 0;
  }
  const errors = validateConfig(config);
  if (errors.length) { for (const e of errors) console.error("offsite.json: " + e); return 1; }
  if (argv.includes("--validate")) { console.log("offsite.json er i orden"); return 0; }
  const env = process.env;
  const target = (keyId, secret) => bucket({ endpoint: config.target.endpoint, region: config.target.region, bucket: config.target.bucket, accessKeyId: env[keyId], secretAccessKey: env[secret] });
  const i = argv.indexOf("--restore");
  if (i >= 0) {
    const [prefix, dir] = [argv[i + 1], argv[i + 2]];
    if (!prefix || !dir || !env.OFFSITE_PRIVATE_KEY) { console.error("Bruk: OFFSITE_PRIVATE_KEY=… node scripts/offsite.mjs --restore <prefiks> <mappe>"); return 1; }
    const r = await restore({ dst: target("OFFSITE_ACCESS_KEY_ID", "OFFSITE_SECRET_ACCESS_KEY"), prefix, dir, privateKey: env.OFFSITE_PRIVATE_KEY });
    console.log(`${r.files} filer hentet og dekryptert til ${dir}, kontrollert mot ${r.manifests} manifester`);
    if (r.missing) { console.error(`${r.missing} filer som manifestene lister, mangler eller har feil størrelse. Kopien er ikke klar til bruk.`); return 1; }
    return 0;
  }
  const missing = ready(config, env);
  if (missing.length) { console.error("Mangler: " + missing.join(", ")); return 1; }
  const sources = new Map();
  const src = (s) => {
    if (!sources.has(s.name)) sources.set(s.name, bucket({ endpoint: s.endpoint, region: "auto", bucket: s.bucket, accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY }));
    return sources.get(s.name);
  };
  const started = Date.now();
  const stats = await run(config, { src, dst: target("OFFSITE_ACCESS_KEY_ID", "OFFSITE_SECRET_ACCESS_KEY"), deadline: started + config.max_minutes * 6e4 });
  for (const s of stats.sets) console.log(`${s.source} ${s.set}: ${s.files} filer`);
  console.log(`Kopiert ${stats.files} filer (${mb(stats.bytes)}), ${stats.snapshots} hele kopier av filene, på ${Math.round((Date.now() - started) / 6e4)} min.${stats.done ? "" : " Tiden gikk ut, resten tas neste gang."}`);
  for (const f of stats.failed) console.error(`${f.source} ${f.set}: ${f.missing} filer mangler i målet, kopien er ikke merket hel`);
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `state=${stats.state}\n`);
  return stats.state === "failed" ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => { console.error(e.message); process.exit(1); });
}
