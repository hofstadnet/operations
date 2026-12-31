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
//             Delene som skal finnes, leses fra manifestet (expectedFiles, samme kontroll som ved uthenting): mangler en
//             del manifestet lister i kilden, har den feil størrelse eller sjekksum, eller er den ikke kommet fram til
//             målet med riktig størrelse, skrives ikke manifestet, og kjøringen feiler. Neste kjøring prøver igjen.
//             Manifestet kopieres sist, så en mappe med manifest i målet er hel. Hver del får et tomt merke med versjonen den ble kopiert
//             fra (sjekksummen i manifestet, ellers ETag i kilden). Merket gjelder bare når det er nyere enn delen, så en
//             gammel bekreftelse aldri dekker en del fra en annen versjon av kilden
// `max_age_days` på et sett: kjøringen feiler når den nyeste hele kopien i målet er eldre enn så mange dager.
// Settene once og complete tas for alle kildene før snapshot, så de store kopiene av filene ikke bruker opp tiden.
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
import { createHash } from "node:crypto";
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
      if (set.max_age_days !== undefined && (!Number.isInteger(set.max_age_days) || set.max_age_days < 1 || set.max_age_days > c.keep_days)) errors.push(`${sat}.max_age_days skal være et heltall mellom 1 og keep_days`);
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

/** Den tomme filen i målet som sier hvilken sjekksum en kopiert del hadde (målet kan listes, ikke leses). */
export const sumKey = (name, key, sha) => `${name}/${key}.sha256-${sha}`;

/** Den tomme filen i målet som sier hvilken versjon av kilden en kopiert del kom fra: sjekksummen fra manifestet når det
 *  har den, ellers ETag fra listingen av kilden. Null når ingen av dem finnes (da sjekkes bare størrelsen). */
export const markKey = (name, key, sha, etag) => (sha ? sumKey(name, key, sha) : etag ? `${name}/${key}.etag-${etag}` : null);

/** Om merket gjelder delen som ligger i målet nå: merket finnes og er skrevet etter delen. En del som er kopiert på nytt
 *  etter merket (et avbrudd mellom delen og merket, eller kilden som byttet tilbake til en eldre versjon), har ikke merke. */
export const markValid = (have, data, mark) => {
  if (!mark) return have.has(data);
  const d = have.get(data), m = have.get(mark);
  if (!d || !m) return false;
  return d.modified == null || m.modified == null || m.modified >= d.modified;
};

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
  const bad = new Set();
  const newestSnap = new Map(); // den nyeste hele kopien av filene per mål, så alderen ikke krever en ny listing
  const copy = async (from, key, name, target, check) => {
    const data = await from.get(key);
    if (data === null) { stats.skipped++; gone.add(`${name}/${key}`); return null; } // slettet mens kjøringen pågikk
    // En del med annen sjekksum enn manifestet sier, sendes ikke. Settet merkes ikke hel, og neste kjøring prøver igjen
    if (check && !check(key, data)) { bad.add(key); return null; }
    const t = `${name}/${target ?? key}${SUFFIX}`;
    await dst.put(t, encrypt(data, config.public_key, t));
    stats.files++;
    stats.bytes += data.length;
    return data.length;
  };
  // Settene som er små og daglige (once, complete), tas for alle kildene før de store kopiene av filene (snapshot), så
  // en lang kopi av filene i én kilde ikke bruker opp tiden for de andre (Konto og Været kommer med hver natt)
  const order = config.sources.flatMap((s) => s.sets.map((set) => [s, set])).sort(([, a], [, b]) => (a.kind === "snapshot") - (b.kind === "snapshot"));
  for (const [s, set] of order) {
    const from = src(s);
    // En feil i én kilde (et token som ikke kan lese bøtta, en kilde som ikke svarer) gjør kjøringen failed, men stopper
    // ikke de andre kildene
    if (stop()) { stats.done = false; break; }
    try {
      const before = stats.files;
      if (set.kind === "once") {
        const have = await dst.list(`${s.name}/${set.prefix}`);
        const todo = [...(await from.list(set.prefix)).keys()].filter((k) => !have.has(`${s.name}/${k}${SUFFIX}`)).sort();
        if (!(await pool(todo, parallel, (k) => copy(from, k, s.name), stop))) stats.done = false;
      } else if (set.kind === "complete") {
        const all = await from.entries(set.prefix);
        const have = await dst.entries(`${s.name}/${set.prefix}`);
        const dirs = [...new Set([...all.keys()].filter((k) => k.endsWith("/" + set.complete)).map((k) => k.slice(0, -set.complete.length)))].sort();
        for (const dir of dirs) {
          if (have.has(`${s.name}/${dir}${set.complete}${SUFFIX}`)) continue;
          // Delene som skal finnes, er de manifestet lister (samme kontroll som ved uthenting, expectedFiles), i tillegg til
          // det som ligger i mappa. En del manifestet lister, men som mangler i kilden, gir ikke ferdigmerke
          const mkey = dir + set.complete;
          const mdata = await from.get(mkey);
          let listed = null;
          try { listed = mdata === null ? null : expectedFiles(`${s.name}/${mkey}`, JSON.parse(mdata.toString("utf8"))); } catch { listed = null; }
          if (listed === null) { stats.failed.push({ source: s.name, set: set.prefix, missing: 1 }); continue; }
          const want = new Map([...all].filter(([k]) => k.startsWith(dir) && k !== mkey).map(([k, o]) => [k, o.size]));
          let absent = 0;
          const sums = new Map();
          for (const f of listed) {
            const k = f.path.slice(s.name.length + 1);
            if (!all.has(k)) { absent++; continue; }
            if (f.size !== undefined && all.get(k).size !== f.size) { absent++; continue; }
            if (f.sha256) sums.set(k, f.sha256);
            want.set(k, all.get(k).size);
          }
          if (absent) { stats.failed.push({ source: s.name, set: set.prefix, missing: absent }); continue; }
          const expected = [...want];
          // Målet kan bare listes, ikke leses. Versjonen av kilden en del ble kopiert fra, står derfor i navnet på en tom fil
          // ved siden av delen (markKey): sjekksummen fra manifestet, ellers ETag fra kilden. Merket skrives etter delen og
          // gjelder bare når det er nyere enn delen (markValid). En del uten gyldig merke kopieres på nytt, så en kopi som
          // fortsetter etter avbrudd og endringer i kilden, aldri beholder en eldre del med et merke fra en annen versjon
          const mark = (k) => markKey(s.name, k, sums.get(k), all.get(k)?.etag);
          const partOk = (list, k) => list.get(`${s.name}/${k}${SUFFIX}`)?.size === want.get(k) + OVERHEAD && markValid(list, `${s.name}/${k}${SUFFIX}`, mark(k));
          const parts = expected.map(([k]) => k).filter((k) => !partOk(have, k)).sort();
          const check = (k, data) => !sums.has(k) || createHash("sha256").update(data).digest("hex") === sums.get(k);
          const copyPart = async (k) => {
            if ((await copy(from, k, s.name, undefined, check)) === null) return;
            const m = mark(k);
            if (m) await dst.put(m, Buffer.alloc(0));
          };
          if (!(await pool(parts, parallel, copyPart, stop))) { stats.done = false; break; }
          // Merket skrives bare når hver del finnes i målet med riktig størrelse og sjekksum. Ellers prøver neste kjøring igjen
          const got = await dst.entries(`${s.name}/${dir}`);
          const lacking = expected.filter(([k]) => !partOk(got, k)).length + bad.size;
          bad.clear();
          if (lacking) { stats.failed.push({ source: s.name, set: set.prefix, missing: lacking }); continue; }
          const t = `${s.name}/${mkey}${SUFFIX}`;
          await dst.put(t, encrypt(mdata, config.public_key, t));
          stats.files++;
          stats.bytes += mdata.length;
          have.set(t, { size: mdata.length + OVERHEAD, modified: null });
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
        if (lastComplete) newestSnap.set(base, lastComplete);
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
        newestSnap.set(base, day);
      }
      stats.sets.push({ source: s.name, set: set.kind === "snapshot" ? set.target : set.prefix, files: stats.files - before });
    } catch (e) {
      stats.failed.push({ source: s.name, set: set.kind === "snapshot" ? set.target : set.prefix, error: e.message });
    }
  }
  // Alderen på den nyeste hele kopien per sett i målet. Er den eldre enn `max_age_days`, er kjøringen failed, så saken
  // åpnes selv om hver kjøring for seg går bra (for eksempel når tiden går ut før en kilde kommer med)
  stats.ages = [];
  for (const [s, set] of order) {
    if (set.max_age_days === undefined) continue;
    const name = set.kind === "snapshot" ? set.target : set.prefix;
    const known = set.kind === "snapshot" ? newestSnap.get(`${s.name}/${set.target}/`) : undefined;
    const keys = known ? [] : [...(await dst.list(`${s.name}/${set.kind === "snapshot" ? set.target + "/" : set.prefix}`)).keys()];
    const whole = set.kind === "once" ? keys : keys.filter((k) => k.endsWith(`/${set.kind === "snapshot" ? "manifest.json" : set.complete}${SUFFIX}`));
    const newest = whole.map((k) => /\d{4}-\d{2}-\d{2}/.exec(k.slice(s.name.length))?.[0]).filter(Boolean).sort().pop() || known || null;
    const days = newest ? Math.floor((now - Date.parse(newest)) / DAY) : null;
    stats.ages.push({ source: s.name, set: name, newest, days });
    if (days === null || days > set.max_age_days) stats.stale = [...(stats.stale || []), { source: s.name, set: name, days }];
  }
  stats.state = stats.failed.length || stats.stale?.length ? "failed" : stats.done ? "complete" : "partial";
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
  // Størrelse (`bytes`) og sjekksum (`sha256`) tas med når manifestet har dem (Konto har begge, Været sjekksum)
  const part = (p) => ({ path: `${site}/${p.key}`, ...(Number.isInteger(p.bytes) ? { size: p.bytes } : {}), ...(typeof p.sha256 === "string" ? { sha256: p.sha256 } : {}) });
  for (const p of Array.isArray(m?.parts) ? m.parts : []) out.push(part(p));
  for (const t of m?.tables && typeof m.tables === "object" && !Array.isArray(m.tables) ? Object.values(m.tables) : []) for (const p of t?.parts || []) out.push(part(p));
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
  // Avstemmer mot manifestene: en kopi der en del mangler, har feil størrelse eller annen sjekksum enn manifestet sier
  // (når det har en), er ikke klar til bruk. Det gjelder også en del som ble kopiert før kilden endret seg
  let missing = 0, manifests = 0, mismatch = 0;
  for (const k of keys) {
    const rel = k.slice(0, -SUFFIX.length);
    if (!rel.endsWith("/manifest.json")) continue;
    const file = resolve(root, rel);
    if (!existsSync(file)) continue;
    manifests++;
    for (const f of expectedFiles(rel, JSON.parse(readFileSync(file, "utf8")))) {
      const p = resolve(root, f.path);
      if (!p.startsWith(root + sep) || !existsSync(p) || (f.size !== undefined && statSync(p).size !== f.size)) { missing++; continue; }
      if (f.sha256 && createHash("sha256").update(readFileSync(p)).digest("hex") !== f.sha256) mismatch++;
    }
  }
  return { files: n, manifests, missing, mismatch };
}

/** Hvorfor en uthenting ikke er klar til bruk, som linjer til loggen. Tom liste: klar. Ingen filer eller ingen manifester
 *  (feil prefiks, tomt mål, feil nøkkel til målet) er også en feil, ikke en vellykket uthenting av ingenting. */
export function restoreProblems(r) {
  const out = [];
  if (!r.files) out.push("Fant ingen filer under prefikset. Sjekk prefikset og nøkkelen til målet.");
  else if (!r.manifests) out.push("Fant ingen manifester, så ingen hel kopi kan kontrolleres. Hent en mappe med manifest.json.");
  if (r.missing) out.push(`${r.missing} filer som manifestene lister, mangler eller har feil størrelse. Kopien er ikke klar til bruk.`);
  if (r.mismatch) out.push(`${r.mismatch} filer stemmer ikke med sjekksummen i manifestet. Kopien er ikke klar til bruk.`);
  return out;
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
    return restoreProblems(r).reduce((code, line) => { console.error(line); return 1; }, 0);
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
  for (const f of stats.failed) console.error(f.error ? `${f.source} ${f.set}: ${f.error}` : `${f.source} ${f.set}: ${f.missing} filer mangler eller stemmer ikke med manifestet, kopien er ikke merket hel`);
  for (const a of stats.ages) console.log(`${a.source} ${a.set}: nyeste hele kopi ${a.newest ?? "mangler"}${a.days === null ? "" : ` (${a.days} d)`}`);
  for (const a of stats.stale || []) console.error(`${a.source} ${a.set}: den nyeste hele kopien i målet er ${a.days === null ? "ikke der" : `${a.days} dager gammel`}, over grensen i offsite.json`);
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `state=${stats.state}\n`);
  return stats.state === "failed" ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => { console.error(e.message); process.exit(1); });
}
