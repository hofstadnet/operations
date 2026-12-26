// Flytter et repo til et nytt repo med samme navn og bare én commit, når historikken ikke skal følge med
// (docs/move-repo.md). Kjøres lokalt av en eier, med gh innlogget. Uten valg vises bare planen.
//
//   node scripts/move-repo.mjs wx flights --terms <fil>             planen: hva som er gjort, og hva som gjenstår
//   node scripts/move-repo.mjs wx flights --terms <fil> --move      flytter, publiserer og kontrollerer
//   node scripts/move-repo.mjs wx flights --verify                  bare kontrollen
//   node scripts/move-repo.mjs wx --rollback                        tilbake til det gamle repoet (før --delete)
//   node scripts/move-repo.mjs wx --delete                          sletter det gamle, når kontrollen er grønn
//   --backup <mappe>                                                kopiene og tilstanden (standard ../flytting)
//   --allow-open                                                    med --delete: slett selv om noe er åpent
//   --fill                                                          før --move: lag hemmeligheter repoet mangler, av
//                                                                   det det har i eldre form (Flytting i repoet selv)
//   --allow-missing                                                 med --move: kopier selv om hemmeligheter mangler
//
// Flyttingen kan kjøres på nytt: hvert steg ser hva som alt er gjort, og stopper ved første feil. Det gamle repoet får
// navnet <navn>-gammel og beholder alt til --delete. Før det tas en full kopi (git clone --mirror, med alle PR-ene)
// og en liste over saker og PR-er i backup-mappa. --terms er ordlista med navn som ikke skal finnes i repoet
// (SOURCE_TERMS): flyttingen stopper hvis et av ordene står i filene, og ordlista legges inn som hemmelighet når
// github.json ber om den. Ord og verdier skrives aldri ut. Kode 0 når alt er grønt, 1 når noe gjenstår, 2 ved feil.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { createApi, diff, expandRepo, getToken, readLive } from "./github-state.mjs";

export const OLD_SUFFIX = "-gammel";
export const MOVE_WORKFLOW = "flytting.yml";
export const MOVE_ENV = "flytting";
export const TEMPLATE = "repo-template";
export const COMMIT_MESSAGE = "Første versjon i nytt repo\n\nHistorikken før dette ligger ikke i repoet.";
const SKIP_FILES = new Set(["package-lock.json"]);

// --- Rene hjelpere (testes i move-repo.test.mjs) ---------------------------------------------------------------

/**
 * Teksten i ordlista. PowerShell 5.1 skriver UTF-16 med `>` og Out-File, så BOM-en avgjør tegnsettet. Ord med
 * kontrolltegn betyr feil tegnsett, og stopper, så sjekken ikke blir tom uten at noen ser det.
 */
export function decodeTerms(buf) {
  let text;
  if (buf[0] === 0xff && buf[1] === 0xfe) text = new TextDecoder("utf-16le").decode(buf.subarray(2));
  else if (buf[0] === 0xfe && buf[1] === 0xff) text = new TextDecoder("utf-16be").decode(buf.subarray(2));
  else text = new TextDecoder("utf-8", { fatal: true }).decode(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? buf.subarray(3) : buf);
  text = text.replace(/\r\n?/g, "\n");
  if (/[\u0000-\u0008\u000b-\u001f\u007f]/.test(text)) throw new Error("ordlista har kontrolltegn: lagre den som UTF-8 (Set-Content -Encoding UTF8)");
  return text;
}

/** Ordlista slik check-sources leser den: én per linje eller kommadelt, minst to tegn, # er kommentar. */
export function parseTerms(text) {
  return [...new Set(String(text || "").split(/[\n,]/).map((t) => t.trim().toLowerCase()).filter((t) => t.length >= 2 && !t.startsWith("#")))];
}

/** Filnavn med et av ordene, uten å si hvilket. */
export function badNames(paths, terms) {
  return paths.filter((p) => terms.some((t) => p.toLowerCase().includes(t)));
}

/** Hvor langt flyttingen har kommet, ut fra hvilke repoer som finnes. */
export function stage({ current, old }) {
  if (current && !old) return current.isNew ? "ny-uten-gammel" : "ikke-startet";
  if (!current && old) return "omdøpt";
  if (current && old) return "nytt-laget";
  return "mangler";
}

/** Et repo kan slettes av --rollback bare når det er laget av flyttingen: fra malen, og med høyst to commits. */
export function isMoveCreated(repo, commits) {
  return repo?.template_repository?.name === TEMPLATE && commits <= 2;
}

/** Alle hemmelighetsnavn i github.json for repoet, også organisasjonens. */
export function knownSecrets(config, name) {
  const r = expandRepo(config, name);
  const names = new Set([...(config.org?.secrets || []), ...(r.secrets || [])]);
  for (const env of Object.values(r.environments || {})) for (const s of env.secrets || []) names.add(s);
  return [...names].sort();
}

/**
 * Planen til arbeidsflyten Flytting: den offentlige nøkkelen og navnene for hvert miljø med hemmeligheter i
 * github.json. `missing` er navnene det gamle repoet ikke har (de må legges inn der først, eller hoppes over), og
 * `manual` repohemmelighetene som ikke kopieres (SOURCE_TERMS legges inn fra ordlista).
 */
export function buildPlan({ config, name, envKeys, oldEnvSecrets, oldRepoSecrets = [] }) {
  const r = expandRepo(config, name);
  const envs = {}, order = [], missing = [];
  const org = config.org?.secrets || [];
  for (const [env, e] of Object.entries(r.environments || {})) {
    if (!(e.secrets || []).length) continue;
    const key = envKeys[env];
    if (!key) throw new Error(`mangler nøkkelen til miljøet ${env} i det nye repoet`);
    const have = new Set([...(oldEnvSecrets[env] || []), ...oldRepoSecrets, ...org]);
    for (const s of e.secrets) if (!have.has(s)) missing.push({ env, name: s });
    envs[env] = { key_id: key.key_id, key: key.key, names: [...e.secrets] };
    order.push(env);
  }
  const manual = (r.secrets || []).filter((s) => s !== "SOURCE_TERMS");
  return { plan: { target: `${config.org.login}/${name}`, order, envs }, missing, manual };
}

/** Det som må på plass før det gamle repoet kan slettes. Tom liste betyr at det kan slettes. */
export function deleteBlockers({ verified, backupOk, openPrs, openIssues, allowOpen }) {
  const out = [];
  if (!verified) out.push("kontrollen av det nye repoet er ikke grønn");
  if (!backupOk) out.push("kopien av det gamle repoet mangler eller er ødelagt");
  if (!allowOpen && openPrs) out.push(`${openPrs} åpne pull requests i det gamle repoet`);
  if (!allowOpen && openIssues) out.push(`${openIssues} åpne saker i det gamle repoet`);
  return out;
}

// --- Mot GitHub og git ------------------------------------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sh(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], maxBuffer: 1 << 28, ...opts });
}

// git bruker samme innlogging som gh, med tilgangene som er sjekket (workflow trengs for å pushe arbeidsflytene).
const GIT_AUTH = ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"];
const git = (...args) => sh("git", [...GIT_AUTH, ...args]);

/** Avvikene fra github.json som gjelder repoet (ikke resten av organisasjonen). */
export function repoChanges(changes, name) {
  return changes.filter((c) => c.where === name || c.where.startsWith(`${name},`) || c.where.startsWith(`${name} `));
}

function makeGh(token) {
  const api = createApi(token, { userAgent: "operations-move-repo" });
  async function call(method, path, body, ok = [200, 201, 202, 204]) {
    const r = await api.request(method, path, body);
    if (!ok.includes(r.status)) throw new Error(`${method} ${path}: HTTP ${r.status} ${r.data?.message || ""}`.trim());
    return r.data;
  }
  async function repo(org, name) {
    const r = await api.request("GET", `/repos/${org}/${name}`);
    if (r.status === 404) return null;
    if (r.status !== 200) throw new Error(`GET /repos/${org}/${name}: HTTP ${r.status}`);
    // Et omdøpt repo svarer også på det gamle navnet. Bare et repo med akkurat dette navnet teller.
    return r.data.name === name ? r.data : null;
  }
  async function commitCount(org, name) {
    const r = await api.request("GET", `/repos/${org}/${name}/commits?per_page=3`);
    return r.status === 200 ? r.data.length : 0;
  }
  async function secretNames(path) {
    const r = await api.request("GET", `${path}?per_page=100`);
    return r.status === 200 ? r.data.secrets.map((s) => s.name) : [];
  }
  return { api, call, repo, commitCount, secretNames };
}

async function waitFor(fn, { what, timeoutMs = 30 * 60e3, everyMs = 10e3 }) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`ga opp å vente på ${what}`);
    await sleep(everyMs);
  }
}

/** Starter en arbeidsflyt på main og gir kjøringen. */
async function dispatch(gh, full, workflow, inputs) {
  const since = Date.now() - 5000;
  const path = `/repos/${full}/actions/workflows/${workflow}/dispatches`;
  let res = await gh.api.request("POST", path, { ref: "main", inputs, return_run_details: true });
  if (res.status === 422) res = await gh.api.request("POST", path, { ref: "main", inputs });
  if (![200, 204].includes(res.status)) throw new Error(`kunne ikke starte ${workflow} i ${full}: HTTP ${res.status} ${res.data?.message || ""}`);
  if (res.data?.workflow_run_id) return res.data.workflow_run_id;
  return waitFor(async () => {
    const r = await gh.call("GET", `/repos/${full}/actions/workflows/${workflow}/runs?event=workflow_dispatch&branch=main&per_page=5`);
    return r.workflow_runs.find((w) => Date.parse(w.created_at) >= since)?.id;
  }, { what: `kjøringen av ${workflow}`, timeoutMs: 120e3, everyMs: 3e3 });
}

/** Venter på kjøringen. Miljøene i `approve` godkjennes underveis; venter den på et annet miljø, stopper vi. */
async function waitRun(gh, full, id, approve = []) {
  return waitFor(async () => {
    const run = await gh.call("GET", `/repos/${full}/actions/runs/${id}`);
    if (run.status === "completed") return run;
    if (run.status === "waiting") {
      const pending = await gh.call("GET", `/repos/${full}/actions/runs/${id}/pending_deployments`);
      const ok = pending.filter((p) => approve.includes(p.environment.name) && p.current_user_can_approve);
      const other = pending.filter((p) => !approve.includes(p.environment.name));
      if (ok.length) {
        await gh.call("POST", `/repos/${full}/actions/runs/${id}/pending_deployments`,
          { environment_ids: ok.map((p) => p.environment.id), state: "approved", comment: "Godkjent av move-repo.mjs" });
      } else if (other.length) {
        return { ...run, conclusion: "waiting", waitingFor: other.map((p) => p.environment.name) };
      }
    }
    return null;
  }, { what: `kjøringen ${run_url(full, id)}` });
}
const run_url = (full, id) => `https://github.com/${full}/actions/runs/${id}`;

function readState(dir, name) {
  const f = join(dir, `${name}.state.json`);
  return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : {};
}
function writeState(dir, name, patch) {
  const s = { ...readState(dir, name), ...patch, updated: new Date().toISOString() };
  writeFileSync(join(dir, `${name}.state.json`), JSON.stringify(s, null, 2));
  return s;
}

function applySettings(name, mode) {
  const args = [fileURLToPath(new URL("./apply-settings.mjs", import.meta.url)), "--repo", name];
  if (mode) args.push(mode);
  try {
    process.stdout.write(sh(process.execPath, args, { cwd: fileURLToPath(new URL("..", import.meta.url)) }));
    return 0;
  } catch (e) {
    process.stdout.write(e.stdout || "");
    process.stderr.write(e.stderr || "");
    return e.status ?? 2;
  }
}

/** Full kopi av det gamle repoet, med PR-ene, og listen over saker og PR-er. */
async function backup(gh, org, name, from, dir) {
  const mirror = join(dir, `${name}.git`);
  const url = `https://github.com/${org}/${from}.git`;
  if (!existsSync(mirror)) git("clone", "--mirror", "--quiet", url, mirror);
  else git("--git-dir", mirror, "remote", "set-url", "origin", url), git("--git-dir", mirror, "fetch", "--prune", "--quiet", "origin");
  git("--git-dir", mirror, "bundle", "create", join(dir, `${name}.bundle`), "--all");
  const issues = await gh.api.getAll(`/repos/${org}/${from}/issues?state=all`);
  const comments = await gh.api.getAll(`/repos/${org}/${from}/issues/comments`);
  const reviewComments = await gh.api.getAll(`/repos/${org}/${from}/pulls/comments`);
  writeFileSync(join(dir, `${name}.issues.json`), JSON.stringify({ issues, comments, reviewComments }, null, 1));
  return mirror;
}

function backupOk(dir, name) {
  try {
    sh("git", ["--git-dir", join(dir, `${name}.git`), "bundle", "verify", join(dir, `${name}.bundle`)]);
    return existsSync(join(dir, `${name}.issues.json`));
  } catch { return false; }
}

/** Filer i main som har et av ordene, i navnet eller innholdet. Skriver aldri ordet. */
export function termHits(git, terms) {
  const paths = sh("git", ["--git-dir", git, "ls-tree", "-r", "--name-only", "main"]).split("\n").filter(Boolean);
  const hits = badNames(paths, terms).map((p) => `${p}: navnet på fila`);
  const tmp = mkdtempSync(join(tmpdir(), "move-"));
  try {
    writeFileSync(join(tmp, "t"), terms.join("\n"));
    let out = "";
    try {
      out = sh("git", ["--git-dir", git, "grep", "-I", "-i", "-F", "-c", "-f", join(tmp, "t"), "main", "--",
        ".", ...[...SKIP_FILES].map((f) => `:(exclude,glob)**/${f}`)]);
    } catch (e) { if (e.status !== 1) throw e; }
    for (const l of out.split("\n").filter(Boolean)) {
      const m = l.match(/^main:(.*):(\d+)$/);
      if (m) hits.push(`${m[1]}: ${m[2]} linjer`);
    }
  } finally { rmSync(tmp, { recursive: true, force: true }); }
  return { hits, paths };
}

// --- Stegene -----------------------------------------------------------------------------------------------------

async function plan(ctx, name) {
  const { gh, org, dir } = ctx;
  const current = await gh.repo(org, name);
  const old = await gh.repo(org, name + OLD_SUFFIX);
  if (current) current.isNew = isMoveCreated(current, await gh.commitCount(org, name));
  const st = stage({ current, old });
  const state = readState(dir, name);
  console.log(`\n${org}/${name}: ${{
    "ikke-startet": "ikke startet",
    "omdøpt": `det gamle heter ${name}${OLD_SUFFIX}, det nye er ikke laget`,
    "nytt-laget": `det nye er laget, det gamle heter ${name}${OLD_SUFFIX}${state.verified ? " (kontrollert)" : ""}`,
    "ny-uten-gammel": "flyttet, det gamle er slettet",
    mangler: "finnes ikke",
  }[st]}`);
  const src = old || current;
  if (src && st !== "ny-uten-gammel") {
    const prs = await gh.api.getAll(`/repos/${org}/${src.name}/pulls?state=open`);
    if (prs.length) console.log(`  Åpne pull requests: ${prs.map((p) => `#${p.number}`).join(", ")}. De følger ikke med.`);
    const issues = (await gh.api.getAll(`/repos/${org}/${src.name}/issues?state=open`)).filter((i) => !i.pull_request);
    if (issues.length) console.log(`  Åpne saker: ${issues.map((i) => `#${i.number}`).join(", ")}. De følger ikke med.`);
    const branches = (await gh.api.getAll(`/repos/${org}/${src.name}/branches`)).filter((b) => b.name !== "main" && !b.name.startsWith("gh-readonly-queue/"));
    if (branches.length) console.log(`  Andre grener: ${branches.length}. De ligger i kopien, ikke i det nye repoet.`);
    const wf = await gh.api.request("GET", `/repos/${org}/${src.name}/contents/.github/workflows/${MOVE_WORKFLOW}?ref=main`);
    if (wf.status !== 200) console.log(`  Mangler .github/workflows/${MOVE_WORKFLOW} på main: legg den inn med en pull request først.`);
  }
  if (st === "ikke-startet") {
    console.log("  Det --move først endrer i innstillingene (apply-settings --repo):");
    applySettings(name);
  }
  return { st, current, old };
}

async function move(ctx, name) {
  const { gh, org, config, dir, terms } = ctx;
  const full = `${org}/${name}`, oldName = name + OLD_SUFFIX, oldFull = `${org}/${oldName}`;
  const want = expandRepo(config, name);
  let { st } = await plan(ctx, name);
  if (st === "mangler" || st === "ny-uten-gammel") return st === "ny-uten-gammel" ? 0 : 2;
  const step = (t) => console.log(`- ${t}`);

  if (st === "ikke-startet") {
    const prs = await gh.api.getAll(`/repos/${full}/pulls?state=open`);
    if (prs.length) throw new Error(`${full} har åpne pull requests. Slå dem sammen eller lukk dem før flyttingen.`);
    const wf = await gh.api.request("GET", `/repos/${full}/contents/.github/workflows/${MOVE_WORKFLOW}?ref=main`);
    if (wf.status !== 200) throw new Error(`${full} mangler .github/workflows/${MOVE_WORKFLOW} på main.`);
    step("innstillingene i det gamle repoet (miljøet flytting)");
    if (applySettings(name, "--apply") !== 0) throw new Error("apply-settings feilet");
  }

  step("kopi av det gamle repoet");
  const mirror = await backup(gh, org, name, st === "ikke-startet" ? name : oldName, dir);
  const { hits, paths } = termHits(mirror, terms);
  if (hits.length) throw new Error(`ord fra ordlista står i main:\n  ${hits.join("\n  ")}\nRett dem med en pull request først.`);
  const missingTpl = (await templateFiles(gh, org)).filter((f) => !paths.includes(f));
  if (missingTpl.length) throw new Error(`filene fra ${TEMPLATE} mangler i main: ${missingTpl.join(", ")}`);
  const tree = git("--git-dir", mirror, "rev-parse", "main^{tree}").trim();
  writeState(dir, name, { tree, verified: false });

  if (st === "ikke-startet") {
    step(`gir det gamle navnet ${oldName}`);
    await gh.call("PATCH", `/repos/${full}`, { name: oldName });
    await waitFor(async () => (await gh.repo(org, oldName)) && !(await gh.repo(org, name)), { what: "navnebyttet", timeoutMs: 60e3, everyMs: 2e3 });
    st = "omdøpt";
  }

  // Arbeidsflytene i det gamle stoppes, unntatt Flytting, så ingenting publiseres eller varsles to ganger.
  const state = readState(dir, name);
  const wfs = (await gh.call("GET", `/repos/${oldFull}/actions/workflows?per_page=100`)).workflows;
  const disabled = new Set(state.disabled || []);
  for (const w of wfs) {
    // Dynamiske (CodeQL, Dependabot) styres av GitHub, ikke av en fil
    if (w.path.endsWith(`/${MOVE_WORKFLOW}`) || w.path.startsWith("dynamic/") || w.state !== "active") continue;
    await gh.call("PUT", `/repos/${oldFull}/actions/workflows/${w.id}/disable`);
    disabled.add(w.id);
    writeState(dir, name, { disabled: [...disabled] }); // etter hver, så --rollback slår på alle som ble stoppet
  }
  step(`arbeidsflytene i ${oldName} er stoppet (${disabled.size})`);

  if (st === "omdøpt") {
    step(`lager ${full} fra ${TEMPLATE}`);
    await gh.call("POST", `/repos/${org}/${TEMPLATE}/generate`, {
      owner: org, name, private: want.visibility === "private", include_all_branches: false,
      description: want.settings?.description || undefined,
    });
    await waitFor(async () => (await gh.api.request("GET", `/repos/${full}/branches/main`)).status === 200, { what: `${full}`, timeoutMs: 120e3, everyMs: 3e3 });
  }
  const created = await gh.repo(org, name);
  if (!isMoveCreated(created, await gh.commitCount(org, name))) {
    throw new Error(`${full} finnes og er ikke laget av flyttingen. Stopper.`);
  }

  const head = await gh.call("GET", `/repos/${full}/commits/main`);
  if (head.commit.tree.sha !== tree) {
    step("stopper Actions i det nye repoet til innstillingene er på plass");
    await gh.call("PUT", `/repos/${full}/actions/permissions`, { enabled: false });
    step("én commit med innholdet i main");
    const sha = git("--git-dir", mirror, "commit-tree", tree, "-m", COMMIT_MESSAGE).trim();
    git("--git-dir", mirror, "push", "--force", "--quiet", `https://github.com/${full}.git`, `${sha}:refs/heads/main`);
  }

  step("innstillingene i det nye repoet (github.json)");
  if (applySettings(name, "--apply") !== 0) throw new Error("apply-settings feilet");

  await copySecrets(ctx, name);

  step("publiserer fra det nye repoet");
  // Ingen godkjenning her: vil infra endre noe i Cloudflare, venter kjøringen på miljøet cloudflare, og kontrollen
  // stopper, så planen kan leses først.
  for (const [wf, approve] of [["infra.yml", []], ["ci.yml", []]]) {
    const exists = (await gh.api.request("GET", `/repos/${full}/actions/workflows/${wf}`)).status === 200;
    if (!exists) continue;
    const id = await dispatch(gh, full, wf, {});
    const run = await waitRun(gh, full, id, approve);
    console.log(`  ${wf}: ${run.conclusion}${run.waitingFor ? ` (venter på ${run.waitingFor.join(", ")}: se planen)` : ""} ${run_url(full, id)}`);
  }
  return verify(ctx, name);
}

async function templateFiles(gh, org) {
  const t = await gh.call("GET", `/repos/${org}/${TEMPLATE}/git/trees/HEAD?recursive=1`);
  return t.tree.filter((e) => e.type === "blob").map((e) => e.path);
}

async function copySecrets(ctx, name) {
  const { gh, org, config, termsText, allowMissing } = ctx;
  const full = `${org}/${name}`, oldFull = `${org}/${name}${OLD_SUFFIX}`;
  const want = expandRepo(config, name);
  const envNames = Object.entries(want.environments || {}).filter(([, e]) => (e.secrets || []).length).map(([n]) => n);
  const have = {};
  for (const env of envNames) have[env] = await gh.secretNames(`/repos/${full}/environments/${encodeURIComponent(env)}/secrets`);
  const done = envNames.every((env) => want.environments[env].secrets.every((s) => have[env].includes(s)));
  if (!done) {
    console.log("- kopierer hemmelighetene kryptert fra det gamle repoet (arbeidsflyten Flytting)");
    const envKeys = {}, oldEnvSecrets = {};
    for (const env of envNames) {
      envKeys[env] = await gh.call("GET", `/repos/${full}/environments/${encodeURIComponent(env)}/secrets/public-key`);
      oldEnvSecrets[env] = await gh.secretNames(`/repos/${oldFull}/environments/${encodeURIComponent(env)}/secrets`);
    }
    const oldRepoSecrets = await gh.secretNames(`/repos/${oldFull}/actions/secrets`);
    const { plan, missing, manual } = buildPlan({ config, name, envKeys, oldEnvSecrets, oldRepoSecrets });
    if (missing.length && !allowMissing) {
      throw new Error(`det gamle repoet mangler hemmeligheter fra github.json. Legg dem inn der, eller kjør med --allow-missing:\n  `
        + missing.map((m) => `gh secret set ${m.name} --repo ${oldFull} --env ${m.env}`).join("\n  "));
    }
    for (const m of manual) console.log(`  ${m} er en repohemmelighet og kopieres ikke: gh secret set ${m} --repo ${full}`);
    await sealInto(gh, oldFull, full, plan);
  }
  if ((want.secrets || []).includes("SOURCE_TERMS") && termsText && !(await gh.secretNames(`/repos/${full}/actions/secrets`)).includes("SOURCE_TERMS")) {
    console.log("- legger inn ordlista (SOURCE_TERMS)");
    sh("gh", ["secret", "set", "SOURCE_TERMS", "--repo", full], { input: termsText });
  }
}

/**
 * Kjører Flytting i `from` med planen, og legger de krypterte verdiene inn i `to`. Artefakten slettes etterpå.
 * `to` kan være samme repo som `from` (--fill).
 */
async function sealInto(gh, from, to, plan) {
  const id = await dispatch(gh, from, MOVE_WORKFLOW, { plan: JSON.stringify(plan) });
  const run = await waitRun(gh, from, id, [MOVE_ENV, ...plan.order]);
  if (run.conclusion !== "success") throw new Error(`Flytting feilet: ${run_url(from, id)}`);
  const tmp = mkdtempSync(join(tmpdir(), "move-"));
  try {
    sh("gh", ["run", "download", String(id), "-R", from, "-D", tmp]);
    let n = 0;
    for (const d of readdirSync(tmp)) {
      for (const s of JSON.parse(readFileSync(join(tmp, d, "sealed.json"), "utf8"))) {
        if (!plan.envs[s.env]?.names.includes(s.name)) continue;
        await gh.call("PUT", `/repos/${to}/environments/${encodeURIComponent(s.env)}/secrets/${s.name}`,
          { encrypted_value: s.encrypted_value, key_id: s.key_id });
        n++;
      }
    }
    console.log(`  ${n} hemmeligheter lagt inn`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    for (const a of (await gh.call("GET", `/repos/${from}/actions/runs/${id}/artifacts`)).artifacts) {
      await gh.call("DELETE", `/repos/${from}/actions/artifacts/${a.id}`);
    }
  }
}

/**
 * Planen for --fill: bare hemmelighetene fra github.json som repoet mangler, med nøklene til repoet selv. Flytting
 * lager dem av det repoet har i en eldre form (seal.mjs i repoet), så de finnes før --move.
 */
export function fillPlan({ config, name, envKeys, envSecrets }) {
  const r = expandRepo(config, name);
  const envs = {}, order = [];
  for (const [env, e] of Object.entries(r.environments || {})) {
    const lack = (e.secrets || []).filter((s) => !(envSecrets[env] || []).includes(s));
    if (!lack.length) continue;
    const key = envKeys[env];
    if (!key) throw new Error(`mangler nøkkelen til miljøet ${env}`);
    envs[env] = { key_id: key.key_id, key: key.key, names: lack };
    order.push(env);
  }
  return { target: `${config.org.login}/${name}`, order, envs };
}

async function fill(ctx, name) {
  const { gh, org, config } = ctx;
  const full = `${org}/${name}`;
  if (await gh.repo(org, name + OLD_SUFFIX)) { console.error(`--fill er bare for før --move, og ${full}${OLD_SUFFIX} finnes.`); return 2; }
  const want = expandRepo(config, name);
  const envNames = Object.entries(want.environments || {}).filter(([, e]) => (e.secrets || []).length).map(([n]) => n);
  const read = async () => {
    const out = {};
    for (const env of envNames) out[env] = await gh.secretNames(`/repos/${full}/environments/${encodeURIComponent(env)}/secrets`);
    return out;
  };
  const envKeys = {};
  for (const env of envNames) envKeys[env] = await gh.call("GET", `/repos/${full}/environments/${encodeURIComponent(env)}/secrets/public-key`);
  const plan = fillPlan({ config, name, envKeys, envSecrets: await read() });
  if (!plan.order.length) { console.log(`${full} har alle hemmelighetene fra github.json.`); return 0; }
  for (const env of plan.order) console.log(`- ${env}: lager ${plan.envs[env].names.join(", ")}`);
  await sealInto(gh, full, full, plan);
  const left = fillPlan({ config, name, envKeys, envSecrets: await read() });
  for (const env of left.order) console.log(`  ${env} mangler fortsatt ${left.envs[env].names.join(", ")}`);
  return left.order.length ? 1 : 0;
}

async function verify(ctx, name) {
  const { gh, org, dir } = ctx;
  const full = `${org}/${name}`;
  const fails = [];
  const ok = (cond, what) => { console.log(`  ${cond ? "ok " : "NEI"} ${what}`); if (!cond) fails.push(what); };
  console.log(`\nKontroll av ${full}:`);
  const repo = await gh.repo(org, name);
  ok(!!repo, "repoet finnes");
  if (!repo) return 1;
  const state = readState(dir, name);
  const head = await gh.call("GET", `/repos/${full}/commits/main`);
  // Nye PR-er etter flyttingen er greit: det som sjekkes, er den første commiten, som flyttingen laget.
  const commits = await gh.api.getAll(`/repos/${full}/commits?sha=main`);
  const count = commits.length, root = commits[count - 1];
  ok(!!root && root.parents.length === 0 && root.commit.message === COMMIT_MESSAGE,
    count === 1 ? "main har én commit" : `den første commiten er fra flyttingen (${count - 1} nye etter den)`);
  const oldRepo = await gh.repo(org, name + OLD_SUFFIX);
  const oldTree = oldRepo ? (await gh.call("GET", `/repos/${org}/${oldRepo.name}/commits/main`)).commit.tree.sha : state.tree;
  ok(!!oldTree && root?.commit.tree.sha === oldTree, "innholdet er det samme som i main i det gamle");
  const left = repoChanges(diff(ctx.config, await readLive(gh.api, ctx.config, { repos: [name] })), name);
  ok(left.length === 0, "innstillingene og hemmelighetene følger github.json");
  for (const c of left) console.log(`      ${c.where}: ${[].concat(c.what).join("; ")}`);
  for (const wf of ["ci.yml", "infra.yml"]) {
    const r = await gh.api.request("GET", `/repos/${full}/actions/workflows/${wf}/runs?branch=main&per_page=1`);
    if (r.status !== 200) continue;
    const run = r.data.workflow_runs[0];
    ok(run?.head_sha === head.sha && run.conclusion === "success", `${wf} er grønn på main${run ? ` (${run.html_url})` : ""}`);
    if (wf === "ci.yml" && run) {
      const jobs = (await gh.call("GET", `/repos/${full}/actions/runs/${run.id}/jobs?per_page=100`)).jobs;
      ok(jobs.some((j) => j.name === "deploy" && j.conclusion === "success"), "publiseringen gikk");
    }
  }
  const verified = fails.length === 0;
  writeState(dir, name, { verified, verifiedSha: verified ? head.sha : undefined });
  console.log(verified ? `  Alt er grønt for ${full}.` : `  ${fails.length} gjenstår.`);
  return verified ? 0 : 1;
}

async function confirm(text) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try { return (await rl.question(`Skriv ${text} for å bekrefte: `)).trim() === text; } finally { rl.close(); }
}

async function rollback(ctx, name) {
  const { gh, org, dir } = ctx;
  const full = `${org}/${name}`, oldName = name + OLD_SUFFIX, oldFull = `${org}/${oldName}`;
  const old = await gh.repo(org, oldName);
  if (!old) { console.log(`${oldFull} finnes ikke: ingenting å gå tilbake til.`); return 1; }
  const current = await gh.repo(org, name);
  if (current) {
    if (!isMoveCreated(current, await gh.commitCount(org, name))) throw new Error(`${full} er ikke laget av flyttingen. Stopper.`);
    console.log(`Sletter det nye ${full} (laget av flyttingen) og gir ${oldName} navnet tilbake.`);
    if (!(await confirm(full))) { console.log("Avbrutt."); return 1; }
    await gh.call("DELETE", `/repos/${full}`);
    await waitFor(async () => !(await gh.repo(org, name)), { what: "slettingen", timeoutMs: 60e3, everyMs: 2e3 });
  }
  await gh.call("PATCH", `/repos/${oldFull}`, { name });
  const state = readState(dir, name);
  for (const id of state.disabled || []) await gh.call("PUT", `/repos/${full}/actions/workflows/${id}/enable`);
  writeState(dir, name, { disabled: [], verified: false, rolledBack: new Date().toISOString() });
  console.log(`${full} er tilbake, med arbeidsflytene på. Kjør Build på main for å publisere derfra igjen.`);
  return 0;
}

async function remove(ctx, name, allowOpen) {
  const { gh, org, dir } = ctx;
  const oldName = name + OLD_SUFFIX, oldFull = `${org}/${oldName}`;
  if (!(await gh.repo(org, oldName))) { console.log(`${oldFull} finnes ikke.`); return 0; }
  const verified = (await verify(ctx, name)) === 0;
  if (verified) await backup(gh, org, name, oldName, dir);
  const openPrs = (await gh.api.getAll(`/repos/${oldFull}/pulls?state=open`)).length;
  const openIssues = (await gh.api.getAll(`/repos/${oldFull}/issues?state=open`)).filter((i) => !i.pull_request).length;
  const blockers = deleteBlockers({ verified, backupOk: backupOk(dir, name), openPrs, openIssues, allowOpen });
  if (blockers.length) { console.log(`Sletter ikke ${oldFull}:\n- ${blockers.join("\n- ")}`); return 1; }
  console.log(`\n${oldFull} slettes for godt, med historikk, PR-er og saker. Kopien ligger i ${resolve(dir)}.`);
  if (!(await confirm(oldFull))) { console.log("Avbrutt."); return 1; }
  await gh.call("DELETE", `/repos/${oldFull}`);
  console.log(`${oldFull} er slettet.`);
  return 0;
}

async function scopesOk(token, need) {
  const res = await fetch("https://api.github.com/user", { headers: { authorization: `Bearer ${token}`, "user-agent": "operations-move-repo" } });
  const scopes = res.headers.get("x-oauth-scopes");
  if (scopes === null) return [];
  const have = scopes.split(",").map((s) => s.trim());
  if (have.includes("admin:org")) have.push("read:org");
  return need.filter((s) => !have.includes(s));
}

async function main(argv) {
  const flag = (f) => argv.includes(f);
  const opt = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
  const names = argv.filter((a, i) => !a.startsWith("--") && !["--terms", "--backup"].includes(argv[i - 1]));
  const config = JSON.parse(readFileSync(new URL("../github.json", import.meta.url), "utf8"));
  if (!names.length) { console.error("Bruk: node scripts/move-repo.mjs <repo> … [--terms <fil>] [--move|--verify|--rollback|--delete]"); return 2; }
  for (const n of names) if (!config.repos[n]) { console.error(`${n} står ikke i github.json.`); return 2; }
  const token = getToken();
  if (!token) { console.error("Fant ikke noe token: logg inn med `gh auth login`."); return 2; }
  const need = flag("--rollback") || flag("--delete") ? ["repo", "workflow", "read:org", "delete_repo"] : ["repo", "workflow", "read:org"];
  const missing = await scopesOk(token, need);
  if (missing.length) { console.error(`Tokenet mangler ${missing.join(", ")}. Kjør: gh auth refresh -h github.com -s ${missing.join(",")}`); return 2; }
  const dir = resolve(opt("--backup") || "../flytting");
  mkdirSync(dir, { recursive: true });
  const termsFile = opt("--terms");
  const termsText = termsFile ? decodeTerms(readFileSync(termsFile)) : "";
  const terms = parseTerms(termsText);
  if ((flag("--move") || !argv.some((a) => ["--verify", "--rollback", "--delete", "--fill"].includes(a))) && !terms.length) {
    console.error("--terms <fil> mangler eller er tom: ordlista trengs for å sjekke innholdet før det legges i det nye repoet.");
    return 2;
  }
  const ctx = { gh: makeGh(token), org: config.org.login, config, dir, terms, termsText, allowMissing: flag("--allow-missing") };
  let code = 0;
  for (const name of names) {
    let c;
    if (flag("--move")) c = await move(ctx, name);
    else if (flag("--fill")) c = await fill(ctx, name);
    else if (flag("--verify")) c = await verify(ctx, name);
    else if (flag("--rollback")) c = await rollback(ctx, name);
    else if (flag("--delete")) c = await remove(ctx, name, flag("--allow-open"));
    else { await plan(ctx, name); c = 0; }
    code = Math.max(code, c);
    if (c === 2) break;
  }
  if (!argv.some((a) => ["--move", "--verify", "--rollback", "--delete", "--fill"].includes(a))) console.log("\nBare planen. Kjør med --move for å flytte.");
  return code;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error(`Stoppet: ${e.message}`); process.exit(2); });
}
