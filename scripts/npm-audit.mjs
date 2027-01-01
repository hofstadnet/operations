// Finner sårbare npm-pakker i repoene i organisasjonen, og sier fra når npm kjenner en sårbarhet som GitHub ikke har
// varslet om: Dependabot-varslene kan komme sent eller utebli. Leser hver package-lock.json på standardgrenen, spør npm
// om versjonene i den (samme spørsmål som «npm audit --package-lock-only», uten å installere noe) og sammenligner med
// Dependabot-varslene i repoet.
//
//   node scripts/npm-audit.mjs             bare antallet som må ses på (det «Pakkesjekk» kjører)
//   node scripts/npm-audit.mjs --details   pakkene og repoene. Bare lokalt: i Actions kan alle lese loggen
//
// Repoene leses med GH_TOKEN, eller innloggingen fra gh. Varslene leses med ALERTS_TOKEN hvis det er satt. Avslutter med
// kode 2 når noe ikke kunne kontrolleres. Det regnes aldri som «ingen funn».
import { appendFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { dirname } from "node:path/posix";
import { fileURLToPath } from "node:url";
import { createApi, getToken, isObj } from "./github-state.mjs";

// Endepunktet «npm audit» bruker (beskrevet i «npm help audit»). Det gir sårbarhetene som gjelder versjonene det får.
const ADVISORIES = "https://registry.npmjs.org/-/npm/v1/security/advisories/bulk";
// Kontrollprøve: en gammel versjon med kjente sårbarheter. Kjenner ikke npm igjen den, er «ingen funn» uten verdi.
const KNOWN_VULNERABLE = { minimist: ["0.0.8"] };
const MODULES = "node_modules/";

/** Navn og versjoner i låsefila, slik npm sender dem. Lenker og pakkene i repoet selv er ikke med. */
export function packagesIn(lock) {
  if (!isObj(lock?.packages)) throw new Error("låsefila mangler «packages» (krever lockfileVersion 2 eller 3)");
  const versions = new Map();
  for (const [path, p] of Object.entries(lock.packages)) {
    const at = path.lastIndexOf(MODULES);
    if (at === -1 || p.link || !p.version) continue;
    const name = p.name ?? path.slice(at + MODULES.length); // «name» står der når pakken er installert under et alias
    versions.set(name, (versions.get(name) ?? new Set()).add(p.version));
  }
  return Object.fromEntries([...versions].map(([name, set]) => [name, [...set]]));
}

/** Sårbarhetene npm kjenner i pakkene. Feiler når npm ikke gir et brukbart svar. Feilen havner i en åpen logg, og har
 *  derfor aldri noe fra svaret i seg. */
export async function askNpm(packages, { fetcher = fetch, tries = 3, pause = 5000 } = {}) {
  if (!Object.keys(packages).length) return [];
  for (let i = 1; ; i++) {
    let problem;
    try {
      const res = await fetcher(ADVISORIES, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(packages),
        signal: AbortSignal.timeout(30000),
      });
      const body = res.ok ? await res.json() : undefined;
      if (isObj(body) && Object.values(body).every((list) => Array.isArray(list) && list.every((a) => typeof a?.url === "string"))) {
        return Object.entries(body).flatMap(([name, list]) => list.map((a) => ({
          name,
          id: a.url.match(/GHSA(-\w{4}){3}/)?.[0] ?? a.url, // den samme id-en som i Dependabot-varslet
          severity: a.severity,
          range: a.vulnerable_versions,
          title: a.title,
        })));
      }
      problem = res.ok ? "uventet svar" : `HTTP ${res.status}`;
    } catch (e) {
      problem = e.name === "TimeoutError" ? "tidsavbrudd" : e.cause?.code ?? "uventet svar";
    }
    if (i >= tries) throw new Error(`npm svarte ikke som ventet (${problem})`);
    await new Promise((r) => setTimeout(r, pause * i));
  }
}

/** Et varsel gjelder et funn når sårbarheten, pakken og mappa er den samme. */
const keyOf = (id, name, path) => `${id} ${name} ${dirname(path)}`;

/** Kontrollerer alle repoene. Feiler én del, står den i `failures`, og resten blir likevel kontrollert. */
export async function checkRepos({ org, expected = [], api, alertsApi = api, ask = askNpm }) {
  const result = { repos: 0, lockfiles: 0, findings: [], failures: [], withoutAlerts: 0 };
  const part = async (where, work, publicWhere = where) => {
    try { await work(); } catch (e) { result.failures.push({ where, publicWhere, message: e.message }); }
  };
  const knownVulnerable = part("kontrollprøven", async () => {
    if (!(await ask(KNOWN_VULNERABLE)).length) throw new Error("npm kjente ikke igjen en pakke med kjente sårbarheter");
  });

  const all = await api.getAll(`/orgs/${org}/repos?type=all`);
  for (const name of expected) if (!all.some((r) => r.name === name)) await part(name, () => { throw new Error("kontrollen ser ikke repoet"); });
  const repos = all.filter((r) => !r.archived);
  await Promise.all(repos.map((repo) => part(repo.name, async () => {
    const base = `/repos/${org}/${repo.name}`;
    const { tree, truncated } = await api.get(`${base}/git/trees/${encodeURIComponent(repo.default_branch)}?recursive=1`);
    if (truncated) throw new Error("fillista er for lang til å leses i ett kall");
    result.repos++;
    const files = tree.filter((f) => /(^|\/)package-lock\.json$/.test(f.path) && !f.path.includes(MODULES));
    if (!files.length) return;
    // Et varsel eieren har avvist, er også et varsel. Ett GitHub har avvist selv (auto_dismissed), har ingen sett.
    // Varslene leses og tolkes også der npm ikke finner noe, så en feil her aldri viser hvilke repoer som har funn.
    // Har repoet flere enn 100 varsler, regnes resten som ikke varslet.
    const alerts = await alertsApi.get(`${base}/dependabot/alerts?state=open,dismissed&ecosystem=npm&per_page=100`).catch((e) => {
      if (![403, 404].includes(e.status) || /rate limit/i.test(e.message)) throw e;
      result.withoutAlerts++;
      return [];
    });
    const alerted = new Set(alerts.map((a) => keyOf(a.security_advisory.ghsa_id, a.dependency.package.name, a.dependency.manifest_path)));
    await Promise.all(files.map((file) => part(`${repo.name}/${file.path}`, async () => {
      const blob = await api.get(`${base}/git/blobs/${file.sha}`);
      const packages = packagesIn(JSON.parse(Buffer.from(blob.content, "base64").toString("utf8")));
      // Et svar i et nytt format feiler bare når det har sårbarheter, så den åpne loggen sier ikke hvilken låsefil det var.
      await part(`${repo.name}/${file.path}`, async () => {
        for (const f of await ask(packages)) {
          result.findings.push({
            ...f, repo: repo.name, path: file.path, versions: packages[f.name], alerted: alerted.has(keyOf(f.id, f.name, file.path)),
          });
        }
        result.lockfiles++;
      }, "én eller flere låsefiler");
    })));
  })));
  await knownVulnerable;
  return result;
}

export const unalerted = (result) => result.findings.filter((f) => !f.alerted);

/** Rapporten. Uten `details` kan alle lese den, og da har den aldri navnet på en pakke eller et repo med funn. */
export function toText(result, { details = false } = {}) {
  const open = unalerted(result);
  const out = [`Kontrollerte ${result.lockfiles} låsefiler i ${result.repos} repoer.`];
  const list = (title, rows) => out.push(`${title}\n\n${rows.map((r) => `- ${r}`).join("\n")}`);
  const line = (f) => `${f.repo}/${f.path}: ${f.name} ${f.versions.join(", ")} (${f.severity}, sårbar: ${f.range}) ${f.id} ${f.title}`;
  if (details) {
    if (open.length) list("GitHub har ikke varslet om:", open.map(line).sort());
    if (open.length < result.findings.length) list("GitHub har varslet om:", result.findings.filter((f) => f.alerted).map(line).sort());
  } else if (open.length) {
    out.push(`Funn som må ses på: ${open.length}. Alle kan lese dette, så navnene står ikke her. Kjør \`node scripts/npm-audit.mjs --details\` lokalt for å se dem.`);
  }
  const failures = result.failures.map((f) => `${details ? f.where : f.publicWhere}: ${f.message}`);
  if (failures.length) list("Kontrollen er ikke fullstendig. Dette feilet:", [...new Set(failures)].sort());
  else if (!open.length) out.push("Ingen funn som må ses på.");
  if (result.withoutAlerts) {
    out.push(`Repoer der Dependabot-varslene ikke kunne leses: ${result.withoutAlerts}. Tokenet mangler rettigheten Dependabot alerts (lese), eller varslingen er av. Alt npm finner der, regnes som ikke varslet.`);
  }
  return out.join("\n\n");
}

async function main() {
  const details = process.argv.includes("--details");
  if (details && process.env.GITHUB_ACTIONS) throw new Error("--details viser hvor de sårbare pakkene er, og alle kan lese loggen i Actions. Kjør det lokalt.");
  const token = getToken();
  if (!token) throw new Error("GH_TOKEN mangler, og gh er ikke logget inn.");
  const config = JSON.parse(readFileSync(new URL("../github.json", import.meta.url), "utf8"));
  const result = await checkRepos({
    org: process.env.ORG || config.org.login,
    expected: Object.keys(config.repos),
    api: createApi(token, { userAgent: "operations-npm-audit" }),
    alertsApi: createApi(process.env.ALERTS_TOKEN || token, { userAgent: "operations-npm-audit" }),
  });
  console.log(toText(result, { details }));
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `findings=${unalerted(result).length}\n`);
  if (result.failures.length) process.exitCode = 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch((e) => { console.error(e.message); process.exitCode = 2; });
}
