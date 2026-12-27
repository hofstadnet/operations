// Samspillet mellom sidene i hofstadnet, sett utenfra og uten innlogging (crosscheck.json):
//  - contracts: hver kopi av en kontrakt (skjema eller RPC) i et annet repo er lik den hos eieren. Leser de offentlige
//    filene på main. «$comment» teller ikke.
//  - smoke: forsidene svarer, /api/ er lukket uten innlogging, stiene som bare brukes på tjenestenes egne adresser gir
//    404 på app.hofstad.net, helsesjekkene svarer, statussiden har ferske rapporter fra tjenestene, og lenkene mellom
//    sidene virker.
// Ingen nøkler, ingen konto. Hver sjekk prøves tre ganger før den regnes som feil, så et enkelt nettverksblaff ikke gir
// rødt. Skriver én linje per sjekk og avslutter med kode 1 når noe feiler (2 når crosscheck.json er ugyldig).
//
//   node scripts/crosscheck.mjs [--contracts] [--smoke]   (uten valg: begge)
//   node scripts/crosscheck.mjs --validate
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const UA = "hofstadnet-crosscheck";
const SPEC = /^hofstadnet\/[\w.-]+:[\w./-]+\.json$/;

export function validateConfig(c) {
  const errors = [];
  if (typeof c?.branch !== "string" || !c.branch) errors.push("«branch» mangler");
  if (!Array.isArray(c?.contracts) || !c.contracts.length) errors.push("«contracts» mangler");
  for (const [i, k] of (c?.contracts || []).entries()) {
    if (typeof k.name !== "string" || !k.name) errors.push(`contracts[${i}]: «name» mangler`);
    if (!SPEC.test(k.owner || "")) errors.push(`contracts[${i}]: «owner» må være «hofstadnet/repo:sti.json»`);
    if (!Array.isArray(k.copies) || !k.copies.length || !k.copies.every((x) => SPEC.test(x))) errors.push(`contracts[${i}]: «copies» må være en liste med «hofstadnet/repo:sti.json»`);
    if ((k.copies || []).some((x) => x.split(":")[0] === (k.owner || "").split(":")[0])) errors.push(`contracts[${i}]: en kopi i samme repo som eieren`);
  }
  const s = c?.smoke;
  const urls = (l) => Array.isArray(l) && l.length && l.every((u) => typeof u === "string" && u.startsWith("https://"));
  if (!s) errors.push("«smoke» mangler");
  else {
    for (const k of ["pages", "closed", "health"]) if (!urls(s[k])) errors.push(`smoke.${k} må være en liste med https-adresser`);
    if (!urls([s.status?.url]) || !Array.isArray(s.status?.services) || !s.status.services.length || !(s.status.maxAgeMinutes > 0)) errors.push("smoke.status trenger url, services og maxAgeMinutes");
    if (s.blocked !== undefined && !urls(s.blocked)) errors.push("smoke.blocked må være en liste med https-adresser");
    if (!Array.isArray(s.linkHosts) || !s.linkHosts.length) errors.push("smoke.linkHosts mangler");
    if (typeof s.loginHost !== "string" || !s.loginHost.startsWith(".")) errors.push("smoke.loginHost må begynne med punktum");
  }
  return errors;
}

/** Innholdet uten «$comment» (på alle nivåer) og med nøklene sortert, så rekkefølge og kommentarer ikke teller. */
export function canonical(v) {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.keys(v).filter((k) => k !== "$comment").sort().map((k) => [k, canonical(v[k])]));
  }
  return v;
}
export const sameContract = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

export const rawUrl = (spec, branch) => {
  const [repo, path] = spec.split(":");
  return `https://raw.githubusercontent.com/${repo}/${branch}/${path}`;
};

/** Er svaret fra en adresse under /api/ lukket? 401/403, eller videresending til innloggingen. */
export function isClosed(status, location, loginHost) {
  if (status === 401 || status === 403) return true;
  if (status >= 300 && status < 400 && location) {
    try { return new URL(location).hostname.endsWith(loginHost); } catch { return false; }
  }
  return false;
}

/** Absolutte lenker i HTML til vertene i listen, uten #. Bare https. */
export function linksIn(html, hosts) {
  const out = new Set();
  for (const [, href] of String(html).matchAll(/\bhref="(https:\/\/[^"#\s]+)[^"]*"/g)) {
    try {
      const u = new URL(href.replace(/&amp;/g, "&"));
      if (hosts.includes(u.hostname)) out.add(u.href);
    } catch { /* ikke en adresse */ }
  }
  return [...out].sort();
}

/** Tjenestene i status.json som mangler eller er stille (ingen rapport på 15 minutter), og om svaret er for gammelt. */
export function statusProblems(body, { services, maxAgeMinutes }, now = Date.now()) {
  const problems = [];
  const generated = Date.parse(body?.generated);
  if (!Number.isFinite(generated)) problems.push("status.json mangler «generated»");
  else if (now - generated > maxAgeMinutes * 60e3) problems.push(`status.json er ${Math.round((now - generated) / 60e3)} min gammel`);
  const groups = Array.isArray(body?.groups) ? body.groups : [];
  for (const s of services) {
    const g = groups.find((x) => x.id === s);
    if (!g) problems.push(`${s} mangler i status.json`);
    else if (!g.health || g.health === "silent") problems.push(`${s}: ingen fersk rapport (${g.health || "ingen"})`);
  }
  return problems;
}

async function get(url, { redirect = "follow" } = {}) {
  return fetch(url, { redirect, headers: { "user-agent": UA }, signal: AbortSignal.timeout(20000) });
}

/** Prøver sjekken opptil tre ganger. Gir null når den gikk bra, ellers siste feiltekst. */
async function attempt(check, { tries = 3, pause = 10000 } = {}) {
  let last;
  for (let i = 1; i <= tries; i++) {
    try {
      const problem = await check();
      if (!problem) return null;
      last = problem;
    } catch (e) {
      last = e.name === "TimeoutError" ? "tidsavbrudd" : e.message;
    }
    if (i < tries) await new Promise((r) => setTimeout(r, pause * i));
  }
  return last;
}

async function contracts(config, report) {
  const cache = new Map();
  const load = (spec) => {
    if (!cache.has(spec)) {
      cache.set(spec, (async () => {
        const res = await get(rawUrl(spec, config.branch));
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      })());
    }
    return cache.get(spec);
  };
  for (const k of config.contracts) {
    for (const copy of k.copies) {
      const problem = await attempt(async () => {
        cache.delete(k.owner); cache.delete(copy);
        let owner, other;
        try { owner = await load(k.owner); } catch (e) { return `eieren ${k.owner}: ${e.message}`; }
        try { other = await load(copy); } catch (e) { return `kopien ${copy}: ${e.message}`; }
        return sameContract(owner, other) ? null : `${copy} er ikke lik ${k.owner}`;
      });
      report(`Kontrakt: ${k.name} → ${copy.split(":")[0]}`, problem);
    }
  }
}

async function smoke({ smoke: s }, report) {
  const pages = new Map();
  for (const url of s.pages) {
    report(`Forside: ${url}`, await attempt(async () => {
      const res = await get(url);
      if (res.status !== 200) return `HTTP ${res.status}`;
      if (!(res.headers.get("content-type") || "").includes("text/html")) return "ikke HTML";
      pages.set(url, await res.text());
      return null;
    }));
  }
  for (const url of s.closed) {
    report(`Lukket uten innlogging: ${url}`, await attempt(async () => {
      const res = await get(url, { redirect: "manual" });
      return isClosed(res.status, res.headers.get("location"), s.loginHost) ? null : `HTTP ${res.status}, ventet 401, 403 eller innloggingen`;
    }));
  }
  // Stier som den samlede siden ikke skal slippe gjennom (token, MCP, mottak). 404 fra skallet, ikke fra tjenesten.
  for (const url of s.blocked || []) {
    report(`Stoppet på den samlede siden: ${url}`, await attempt(async () => {
      const res = await get(url, { redirect: "manual" });
      await res.body?.cancel();
      return res.status === 404 ? null : `HTTP ${res.status}, ventet 404`;
    }));
  }
  for (const url of s.health) {
    // Helsesjekken kan si at noe er galt (503): det vises på statussiden. Her sjekkes bare at den svarer.
    report(`Helsesjekk svarer: ${url}`, await attempt(async () => {
      const res = await get(url, { redirect: "manual" });
      if (![200, 503].includes(res.status)) return `HTTP ${res.status}`;
      const body = await res.json().catch(() => null);
      return typeof body?.ok === "boolean" ? null : "ikke helsesvar";
    }));
  }
  report(`Statussiden har ferske rapporter: ${s.status.services.join(", ")}`, await attempt(async () => {
    const res = await get(s.status.url);
    if (res.status !== 200) return `HTTP ${res.status}`;
    const problems = statusProblems(await res.json(), s.status);
    return problems.length ? problems.join("; ") : null;
  }));
  const links = [...new Set([...pages.values()].flatMap((html) => linksIn(html, s.linkHosts)))].sort();
  for (const url of links) {
    report(`Lenke: ${url}`, await attempt(async () => {
      const res = await get(url);
      await res.body?.cancel();
      return res.status < 400 ? null : `HTTP ${res.status}`;
    }));
  }
}

async function main() {
  const args = process.argv.slice(2);
  const file = new URL("../crosscheck.json", import.meta.url);
  const config = JSON.parse(readFileSync(file, "utf8"));
  const errors = validateConfig(config);
  if (errors.length) {
    console.error(`crosscheck.json er ugyldig:\n- ${errors.join("\n- ")}`);
    process.exit(2);
  }
  if (args.includes("--validate")) {
    console.error("crosscheck.json er gyldig.");
    return;
  }
  const all = !args.includes("--contracts") && !args.includes("--smoke");
  let failed = 0;
  const report = (name, problem) => {
    if (problem) failed++;
    console.log(problem ? `FEIL  ${name}: ${problem}` : `OK    ${name}`);
  };
  if (all || args.includes("--contracts")) await contracts(config, report);
  if (all || args.includes("--smoke")) await smoke(config, report);
  console.log(failed ? `\n${failed} sjekk(er) feilet.` : "\nAlt i orden.");
  process.exitCode = failed ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
