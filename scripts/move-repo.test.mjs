import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { badNames, buildPlan, decodeTerms, deleteBlockers, fillPlan, isMoveCreated, knownSecrets, parseTerms, repoChanges, stage, termHits } from "./move-repo.mjs";

const config = {
  org: { login: "eksempel", secrets: ["ORG_S"] },
  defaults: { all: { environments: {}, secrets: [] }, public: {}, private: {}, environment: { secrets: [] } },
  rulesets: {},
  repos: {
    app: {
      visibility: "public",
      secrets: ["TERMS"],
      environments: {
        flytting: { reviewers: [{ team: "maintainers" }] },
        production: { secrets: ["DEPLOY", "BUNDLE", "OWNER"] },
        plan: { secrets: ["READ"] },
      },
    },
  },
};
const key = (id) => ({ key_id: id, key: "AAAA" });

test("ordlista leses som i check-sources", () => {
  assert.deepEqual(parseTerms("# kommentar\nEn, to\n\nx\nen"), ["en", "to"]);
});

test("filnavn med ord fra lista", () => {
  assert.deepEqual(badNames(["src/a.js", "docs/Ordet.md"], ["ordet"]), ["docs/Ordet.md"]);
});

test("stegene", () => {
  assert.equal(stage({ current: { isNew: false } }), "ikke-startet");
  assert.equal(stage({ old: {} }), "omdøpt");
  assert.equal(stage({ current: {}, old: {} }), "nytt-laget");
  assert.equal(stage({ current: { isNew: true } }), "ny-uten-gammel");
  assert.equal(stage({}), "mangler");
});

test("bare et repo fra malen med høyst to commits regnes som laget av flyttingen", () => {
  assert.equal(isMoveCreated({ template_repository: { name: "repo-template" } }, 1), true);
  assert.equal(isMoveCreated({ template_repository: { name: "repo-template" } }, 3), false);
  assert.equal(isMoveCreated({ template_repository: null }, 1), false);
});

test("kjente navn tar med organisasjonen, repoet og alle miljøene", () => {
  assert.deepEqual(knownSecrets(config, "app"), ["BUNDLE", "DEPLOY", "ORG_S", "OWNER", "READ", "TERMS"]);
});

test("planen har nøkkelen og navnene per miljø, hopper over miljøer uten hemmeligheter, og melder det som mangler", () => {
  const { plan, missing, manual } = buildPlan({
    config, name: "app", envKeys: { production: key("p"), plan: key("q") },
    oldEnvSecrets: { production: ["DEPLOY", "OWNER", "X1"], plan: ["READ"] }, oldRepoSecrets: [],
  });
  assert.deepEqual(plan.order, ["production", "plan"]);
  assert.deepEqual(plan.envs.production, { key_id: "p", key: "AAAA", names: ["DEPLOY", "BUNDLE", "OWNER"] });
  assert.equal(plan.envs.flytting, undefined);
  assert.equal(plan.target, "eksempel/app");
  assert.deepEqual(missing, [{ env: "production", name: "BUNDLE" }]);
  assert.deepEqual(manual, ["TERMS"]);
  assert.doesNotMatch(JSON.stringify(plan), /X1/);
});

test("hemmeligheter på repo- eller organisasjonsnivå i det gamle regnes som der", () => {
  const { missing } = buildPlan({
    config, name: "app", envKeys: { production: key("p"), plan: key("q") },
    oldEnvSecrets: { production: ["DEPLOY", "OWNER"], plan: [] }, oldRepoSecrets: ["BUNDLE", "READ"],
  });
  assert.deepEqual(missing, []);
});

test("planen stopper uten nøkkel til et miljø", () => {
  assert.throws(() => buildPlan({ config, name: "app", envKeys: {}, oldEnvSecrets: {} }));
});

test("ordlista leses som UTF-8, UTF-8 med BOM og UTF-16 fra PowerShell, og stopper ved feil tegnsett", () => {
  const text = "en\r\nto, tre\n";
  assert.deepEqual(parseTerms(decodeTerms(Buffer.from(text))), ["en", "to", "tre"]);
  assert.deepEqual(parseTerms(decodeTerms(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text)]))), ["en", "to", "tre"]);
  assert.deepEqual(parseTerms(decodeTerms(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]))), ["en", "to", "tre"]);
  const be = Buffer.from(text, "utf16le").swap16();
  assert.deepEqual(parseTerms(decodeTerms(Buffer.concat([Buffer.from([0xfe, 0xff]), be]))), ["en", "to", "tre"]);
  assert.throws(() => decodeTerms(Buffer.from(text, "utf16le")));
  assert.throws(() => decodeTerms(Buffer.from([0x61, 0xff, 0x62])));
});

test("slettingen krever grønn kontroll, kopi og ingenting åpent", () => {
  assert.deepEqual(deleteBlockers({ verified: true, backupOk: true, openPrs: 0, openIssues: 0 }), []);
  assert.equal(deleteBlockers({ verified: false, backupOk: false, openPrs: 1, openIssues: 2 }).length, 4);
  assert.equal(deleteBlockers({ verified: true, backupOk: true, openPrs: 1, openIssues: 2, allowOpen: true }).length, 0);
});

test("ordene finnes i innhold og filnavn i main, uten at ordet skrives ut, og låsefila hoppes over", () => {
  const tmp = mkdtempSync(join(tmpdir(), "move-test-"));
  try {
    const work = join(tmp, "w");
    mkdirSync(join(work, "docs"), { recursive: true });
    writeFileSync(join(work, "a.txt"), "ren linje\nHer står Ordet\n");
    writeFileSync(join(work, "docs", "ordet.md"), "ren\n");
    writeFileSync(join(work, "package-lock.json"), "ordet\n");
    const git = (...a) => execFileSync("git", a, { cwd: work, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "a");
    execFileSync("git", ["clone", "-q", "--mirror", work, join(tmp, "m.git")]);
    const { hits, paths } = termHits(join(tmp, "m.git"), ["ordet"]);
    assert.deepEqual(paths.sort(), ["a.txt", "docs/ordet.md", "package-lock.json"]);
    assert.deepEqual(hits.sort(), ["a.txt: 1 linjer", "docs/ordet.md: navnet på fila"]);
    assert.ok(hits.every((h) => !h.toLowerCase().includes("ordet") || h.startsWith("docs/ordet.md")));
    assert.deepEqual(termHits(join(tmp, "m.git"), ["finnesikke"]).hits, []);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

test("kontrollen ser bare på avvikene i repoet", () => {
  const changes = [{ where: "app" }, { where: "app, miljøet production" }, { where: "organisasjonen" }, { where: "app2" }, { where: "team x" }];
  assert.deepEqual(repoChanges(changes, "app").map((c) => c.where), ["app", "app, miljøet production"]);
});

test("--fill ber bare om det repoet mangler, med nøklene til repoet selv", () => {
  const p = fillPlan({ config, name: "app", envKeys: { production: key("p"), plan: key("r") },
    envSecrets: { production: ["DEPLOY", "OWNER"], plan: ["READ"] } });
  assert.deepEqual(p, { target: "eksempel/app", order: ["production"], envs: { production: { key_id: "p", key: "AAAA", names: ["BUNDLE"] } } });
  assert.deepEqual(fillPlan({ config, name: "app", envKeys: {}, envSecrets: { production: ["DEPLOY", "BUNDLE", "OWNER"], plan: ["READ"] } }).order, []);
  assert.throws(() => fillPlan({ config, name: "app", envKeys: {}, envSecrets: {} }));
});
