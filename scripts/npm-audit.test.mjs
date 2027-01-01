// Tester for kontrollen av npm-pakkene i npm-audit.mjs, uten nettverk: node --test scripts/
// Pakkene, sårbarhetene, låsefilene og svarene fra npm og GitHub er oppdiktet.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { HttpError } from "./github-state.mjs";
import { askNpm, checkRepos, packagesIn, toText, unalerted } from "./npm-audit.mjs";

const HEST = "GHSA-2222-3333-4444";
const KU = "GHSA-5555-6666-7777";
const advisory = (id) => ({ id: 1, url: `https://github.com/advisories/${id}`, title: `Feil i ${id}`, severity: "high", vulnerable_versions: "<2.0.0" });
const KNOWN = { "hestesko@1.0.0": [advisory(HEST)], "kubjelle@1.0.0": [advisory(KU)], "minimist@0.0.8": [advisory("GHSA-8888-9999-2222")] };

/** npm-registeret: gir sårbarhetene som gjelder versjonene det får. */
const registry = async (_url, { body }) => Response.json(Object.fromEntries(Object.entries(JSON.parse(body))
  .map(([name, versions]) => [name, versions.flatMap((v) => KNOWN[`${name}@${v}`] ?? [])])
  .filter(([, list]) => list.length)));

const lock = (deps) => ({
  lockfileVersion: 3,
  packages: { "": { name: "prove" }, ...Object.fromEntries(Object.entries(deps).map(([n, version]) => [`node_modules/${n}`, { version }])) },
});
const alert = (id, name, manifest_path, state = "open") => ({ state, security_advisory: { ghsa_id: id }, dependency: { package: { ecosystem: "npm", name }, manifest_path } });

/** GitHub: {repo: {files: {sti: innhold}, alerts: [varsler] eller en HTTP-status, …}}. */
function github(repos) {
  return {
    async getAll() {
      return Object.entries(repos).map(([name, r]) => ({ name, default_branch: "main", archived: r.archived ?? false }));
    },
    async get(path) {
      const [, name, rest] = path.match(/^\/repos\/acme\/([^/]+)\/(.+)$/);
      const { files, alerts = [], truncated = false } = repos[name];
      if (rest === "git/trees/main?recursive=1") return { truncated, tree: Object.keys(files).map((p) => ({ path: p, sha: encodeURIComponent(p) })) };
      if (rest.startsWith("git/blobs/")) return { content: Buffer.from(JSON.stringify(files[decodeURIComponent(rest.slice(10))])).toString("base64") };
      if (!rest.startsWith("dependabot/alerts?")) throw new Error(`uventet kall: ${path}`);
      if (Array.isArray(alerts)) return alerts.filter((a) => new URLSearchParams(rest.split("?")[1]).get("state").split(",").includes(a.state));
      if (typeof alerts === "string") return alerts;
      throw new HttpError("GET", path, alerts, { message: repos[name].message });
    },
  };
}
const check = (repos, { fetcher = registry, ...options } = {}) =>
  checkRepos({ org: "acme", api: github(repos), ask: (p) => askNpm(p, { fetcher, pause: 0 }), ...options });
const failures = (result) => result.failures.map((f) => `${f.where}: ${f.message}`).sort();
const where = (findings) => findings.map((f) => `${f.repo}/${f.path} ${f.name} ${f.id}`).sort();

test("sier fra når npm finner noe GitHub ikke har varslet om, og tier når GitHub har varslet om alt", async () => {
  const files = {
    "package-lock.json": lock({ hestesko: "1.0.0", kubjelle: "2.0.0" }),
    "worker/package-lock.json": lock({ hestesko: "1.0.0" }),
    "node_modules/x/package-lock.json": lock({ kubjelle: "1.0.0" }), // hører til en pakke, ikke til repoet
    "docs/package-lock.json.md": "ikke en låsefil",
  };
  const alerts = [alert(HEST, "hestesko", "package-lock.json")];
  const missing = await check({ web: { files, alerts }, docs: { files: { "README.md": "" } } });
  assert.deepEqual(where(unalerted(missing)), [`web/worker/package-lock.json hestesko ${HEST}`]);
  assert.match(toText(missing), /^Kontrollerte 2 låsefiler i 2 repoer\.\n\nFunn som må ses på: 1\./);

  const all = await check({ web: { files, alerts: [...alerts, alert(HEST, "hestesko", "worker/package-lock.json")] } });
  assert.equal(all.findings.length, 2);
  assert.deepEqual(unalerted(all), []);
  assert.equal(toText(all), "Kontrollerte 2 låsefiler i 1 repoer.\n\nIngen funn som må ses på.");

  const none = await check({ web: { files: { "package-lock.json": lock({ hestesko: "2.0.0" }) } } });
  assert.deepEqual(none.findings, []);
  assert.match(toText(none), /Ingen funn som må ses på/);
});

test("svarer ikke npm, er det en feil og ikke «ingen funn»", async () => {
  const answers = {
    "HTTP 503": async () => new Response("nede", { status: 503 }),
    ECONNREFUSED: async () => { throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } }); },
    tidsavbrudd: async () => { throw new DOMException("for sent", "TimeoutError"); },
    "uventet svar": async () => Response.json([]),
    "uventet svar ": async () => Response.json({ hestesko: [{ navn: "nytt format" }] }),
    "uventet svar  ": async () => new Response('{"hestesko":[{"url":"https://github.com/advi', { status: 200 }),
  };
  for (const [problem, fetcher] of Object.entries(answers)) {
    const result = await check({ web: { files: { "package-lock.json": lock({ hestesko: "1.0.0" }) } } }, { fetcher });
    assert.deepEqual(failures(result), ["kontrollprøven", "web/package-lock.json"].map((x) => `${x}: npm svarte ikke som ventet (${problem.trim()})`));
    assert.equal(result.lockfiles, 0);
    assert.doesNotMatch(toText(result), /Ingen funn/);
    assert.match(toText(result), /Kontrollen er ikke fullstendig/);
  }
});

test("kjenner ikke npm igjen kontrollprøven, er et tomt svar en feil", async () => {
  const result = await check({ web: { files: { "package-lock.json": lock({ hestesko: "1.0.0" }) } } }, { fetcher: async () => Response.json({}) });
  assert.deepEqual(failures(result), ["kontrollprøven: npm kjente ikke igjen en pakke med kjente sårbarheter"]);
  assert.doesNotMatch(toText(result), /Ingen funn/);
});

test("et enkelt blaff hos npm gir et nytt forsøk, og en låsefil uten pakker gir ikke noe spørsmål", async () => {
  let calls = 0;
  const flaky = async (...a) => (++calls < 3 ? new Response("", { status: 502 }) : registry(...a));
  assert.equal((await askNpm({ hestesko: ["1.0.0"] }, { fetcher: flaky, pause: 0 }))[0].id, HEST);
  assert.equal(calls, 3);
  assert.deepEqual(await askNpm({}, { fetcher: () => assert.fail("skal ikke spørre") }), []);
});

test("det alle kan lese, har aldri navnet på en pakke eller et repo med funn", async () => {
  const repos = { "repo-a": { files: { "worker/package-lock.json": lock({ hestesko: "1.0.0" }) } }, "repo-b": { files: { "package-lock.json": lock({ kubjelle: "1.0.0" }) }, alerts: 403 } };
  const result = await check(repos);
  assert.equal(unalerted(result).length, 2);
  for (const name of ["hestesko", "kubjelle", "repo-a", "repo-b", "worker", "GHSA", "high", "Feil i"]) assert.ok(!toText(result).includes(name), name);
  const details = toText(result, { details: true });
  assert.match(details, new RegExp(`GitHub har ikke varslet om:\n\n- repo-a/worker/package-lock.json: hestesko 1.0.0 \\(high, sårbar: <2.0.0\\) ${HEST} Feil i`));

  // Svarer GitHub med noe uventet om varslene, feiler også repoene uten funn. Ellers ville feilen vist hvor funnene er.
  const files = (version) => ({ "package-lock.json": lock({ hestesko: version }) });
  for (const alerts of ["<html>", [{ state: "open" }]]) {
    const odd = await check({ "repo-a": { files: files("1.0.0"), alerts }, "repo-b": { files: files("2.0.0"), alerts } });
    assert.deepEqual(odd.failures.map((f) => f.publicWhere).sort(), ["repo-a", "repo-b"]);
  }

  // Et nytt format hos npm feiler bare der det er sårbarheter. Hvor det var, vises bare lokalt.
  const renamed = async (...a) => Response.json(Object.fromEntries(Object.keys(await (await registry(...a)).json()).map((n) => [n, [{ ny: 1 }]])));
  const changed = await check({ "repo-a": { files: files("1.0.0") }, "repo-b": { files: files("2.0.0") } }, { fetcher: renamed });
  assert.match(toText(changed), /- én eller flere låsefiler: npm svarte ikke som ventet/);
  assert.doesNotMatch(toText(changed), /repo-|hestesko/);
  assert.match(toText(changed, { details: true }), /- repo-a\/package-lock\.json: npm svarte ikke/);

  // I Actions avvises --details før noe er hentet.
  const script = fileURLToPath(new URL("./npm-audit.mjs", import.meta.url));
  const run = spawnSync(process.execPath, [script, "--details"], { env: { ...process.env, GITHUB_ACTIONS: "true" }, encoding: "utf8" });
  assert.equal(run.status, 2);
  assert.equal(run.stdout, "");
  assert.match(run.stderr, /Kjør det lokalt/);
});

test("et åpent varsel og et eieren har avvist teller, for samme pakke, sårbarhet og mappe", async () => {
  const counts = async (...alerts) => {
    const result = await check({ web: { files: { "worker/package-lock.json": lock({ hestesko: "1.0.0" }) }, alerts } });
    return unalerted(result).length === 0;
  };
  const path = "worker/package-lock.json";
  assert.equal(await counts(alert(HEST, "hestesko", path, "open")), true);
  assert.equal(await counts(alert(HEST, "hestesko", path, "dismissed")), true);
  assert.equal(await counts(alert(HEST, "hestesko", "worker/package.json")), true);
  assert.equal(await counts(alert(HEST, "hestesko", path, "auto_dismissed")), false, "avvist av GitHub, så ingen har sett det");
  assert.equal(await counts(alert(HEST, "hestesko", path, "fixed")), false, "GitHub tror det er rettet, men npm finner det fortsatt");
  assert.equal(await counts(alert(KU, "hestesko", path)), false);
  assert.equal(await counts(alert(HEST, "hestesko-es", path)), false);
  assert.equal(await counts(alert(HEST, "hestesko", "package-lock.json")), false);
});

test("uten tilgang til varslene meldes alt npm finner, og rapporten sier hvorfor", async () => {
  for (const status of [403, 404]) {
    const result = await check({ web: { files: { "package-lock.json": lock({ hestesko: "1.0.0" }) }, alerts: status } });
    assert.equal(unalerted(result).length, 1);
    assert.deepEqual(result.failures, []);
    assert.match(toText(result), /Dependabot-varslene ikke kunne leses: 1\. Tokenet mangler/);
  }
  for (const [alerts, message] of [[502], [401], [429], [403, "API rate limit exceeded"]]) {
    const down = await check({ web: { files: { "package-lock.json": lock({ hestesko: "1.0.0" }) }, alerts, message } });
    assert.match(failures(down)[0], new RegExp(`^web: GET .*dependabot/alerts.*HTTP ${alerts}`));
    assert.equal(down.withoutAlerts, 0);
  }
});

test("det som ikke kan kontrolleres, meldes som feil, og resten blir kontrollert", async () => {
  const result = await check({
    web: { files: { "package-lock.json": lock({ hestesko: "1.0.0" }) } },
    gammel: { files: { "package-lock.json": { lockfileVersion: 1, dependencies: { kubjelle: { version: "1.0.0" } } } } },
    stor: { files: {}, truncated: true },
    arkivert: { files: { "package-lock.json": lock({ kubjelle: "1.0.0" }) }, archived: true },
  }, { expected: ["web", "arkivert", "privat"] });
  assert.deepEqual(failures(result), [
    "gammel/package-lock.json: låsefila mangler «packages» (krever lockfileVersion 2 eller 3)",
    "privat: kontrollen ser ikke repoet",
    "stor: fillista er for lang til å leses i ett kall",
  ]);
  assert.deepEqual(where(unalerted(result)), [`web/package-lock.json hestesko ${HEST}`]);
  assert.equal(result.lockfiles, 1);
  assert.match(toText(result), /Funn som må ses på: 1\.[^]*Kontrollen er ikke fullstendig/);
});

test("pakkene leses fra låsefila slik npm gjør det", () => {
  assert.deepEqual(packagesIn({
    packages: {
      "": { name: "prove", version: "1.0.0" },
      "node_modules/hestesko": { version: "1.0.0" },
      "node_modules/kubjelle/node_modules/hestesko": { version: "2.0.0" },
      "node_modules/gris/node_modules/hestesko": { version: "1.0.0" },
      "node_modules/@bond/gard": { version: "3.0.0" },
      "node_modules/gammel-hestesko": { name: "hestesko", version: "0.9.0" }, // alias
      "node_modules/lokal": { resolved: "packages/lokal", link: true },
      "packages/lokal": { name: "lokal", version: "1.0.0" },
      "packages/lokal/node_modules/kubjelle": { version: "1.0.0" },
      "node_modules/uten-versjon": {},
    },
  }), { hestesko: ["1.0.0", "2.0.0", "0.9.0"], "@bond/gard": ["3.0.0"], kubjelle: ["1.0.0"] });
  assert.throws(() => packagesIn({ lockfileVersion: 1, dependencies: {} }), /lockfileVersion 2 eller 3/);
});

// Hele skriptet slik arbeidsflyten kjører det, med en liksom-fetch som lastes først.
function run({ version, npm = "ok", alertsToken = "varsler" }) {
  const fake = async (npmState, lockfile, known) => {
    const { readFileSync } = await import("node:fs");
    const names = Object.keys(JSON.parse(readFileSync("github.json", "utf8")).repos);
    const wait = globalThis.setTimeout;
    globalThis.setTimeout = (f) => wait(f, 0); // ingen pause mellom forsøkene
    globalThis.fetch = async (url, { headers, body }) => {
      const json = (data, status = 200) => Response.json(data, { status });
      const { pathname, searchParams } = new URL(url);
      if (url.startsWith("https://registry.npmjs.org/")) {
        const probe = "minimist" in JSON.parse(body);
        if (probe) await new Promise((r) => wait(r, 200)); // kontrollprøven svarer sist
        if (npmState === "nede" || (npmState === "uten kontrollprøve" && probe)) return json({}, 503);
        return json(Object.fromEntries(Object.entries(JSON.parse(body)).filter(([n, v]) => known[`${n}@${v}`]).map(([n, v]) => [n, known[`${n}@${v}`]])));
      }
      if (pathname.endsWith("/dependabot/alerts")) {
        if (headers.authorization !== "Bearer varsler") return json({ message: "Resource not accessible" }, 403);
        return json([]);
      }
      if (headers.authorization !== "Bearer repoer") return json({}, 401);
      if (pathname === "/orgs/acme/repos") return json(searchParams.get("page") === "1" ? names.map((name) => ({ name, default_branch: "trunk" })) : []);
      if (pathname.endsWith("/git/trees/trunk")) return json({ tree: pathname.includes(`/${names[0]}/`) ? [{ path: "package-lock.json", sha: "s" }] : [] });
      if (pathname.endsWith("/git/blobs/s")) return json({ content: Buffer.from(JSON.stringify(lockfile)).toString("base64") });
      return json({}, 500);
    };
  };
  const dir = mkdtempSync(join(tmpdir(), "npm-audit-"));
  const output = join(dir, "output");
  const preload = `data:text/javascript,${encodeURIComponent(`await (${fake})(${JSON.stringify(npm)}, ${JSON.stringify(lock({ hestesko: version }))}, ${JSON.stringify(KNOWN)});`)}`;
  const r = spawnSync(process.execPath, ["--import", preload, "scripts/npm-audit.mjs"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8",
    env: { ...process.env, GITHUB_ACTIONS: "true", GITHUB_OUTPUT: output, GH_TOKEN: "repoer", ALERTS_TOKEN: alertsToken, ORG: "acme" },
  });
  const written = readFileSync(output, "utf8");
  rmSync(dir, { recursive: true });
  return { status: r.status, output: written, text: r.stdout + r.stderr };
}

test("skriptet gir antallet og riktig avslutningskode til arbeidsflyten", () => {
  const found = run({ version: "1.0.0" });
  assert.deepEqual([found.status, found.output], [0, "findings=1\n"], found.text);
  assert.match(found.text, /Funn som må ses på: 1\./);
  assert.doesNotMatch(found.text, /hestesko|package-lock|GHSA|ikke kunne leses/);

  const none = run({ version: "2.0.0" });
  assert.deepEqual([none.status, none.output], [0, "findings=0\n"], none.text);
  assert.match(none.text, /Ingen funn som må ses på/);

  for (const npm of ["nede", "uten kontrollprøve"]) {
    const down = run({ version: "2.0.0", npm });
    assert.equal(down.status, 2, down.text);
    assert.doesNotMatch(down.text, /Ingen funn/);
  }
  assert.match(run({ version: "1.0.0", alertsToken: "" }).text, /ikke kunne leses: 1\./);
});
