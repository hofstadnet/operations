// Tester for samspillskontrollen i crosscheck.mjs, uten nettverk: node --test scripts/
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { canonical, isClosed, linksIn, rawUrl, sameContract, statusProblems, validateConfig } from "./crosscheck.mjs";

test("crosscheck.json er gyldig", () => {
  assert.deepEqual(validateConfig(JSON.parse(readFileSync(new URL("../crosscheck.json", import.meta.url), "utf8"))), []);
});

test("ugyldig oppsett gir feil", () => {
  const errors = validateConfig({ branch: "main", contracts: [{ name: "x", owner: "hofstadnet/a:x.json", copies: ["hofstadnet/a:y.json"] }], smoke: {} });
  assert.ok(errors.some((e) => e.includes("samme repo")));
  assert.ok(errors.some((e) => e.includes("smoke.pages")));
  assert.equal(validateConfig({}).length, 3);
  const ok = JSON.parse(readFileSync(new URL("../crosscheck.json", import.meta.url), "utf8"));
  assert.ok(validateConfig({ ...ok, smoke: { ...ok.smoke, blocked: ["http://x.invalid/"] } }).some((e) => e.includes("smoke.blocked")));
});

test("kopiene sammenlignes uten kommentarer og rekkefølge", () => {
  const owner = { $comment: "Eies her", methods: { b: { args: [] }, a: { args: ["x"] } }, owner: "hofstadnet/wx" };
  const copy = { owner: "hofstadnet/wx", methods: { a: { args: ["x"], $comment: "kopi" }, b: { args: [] } }, $comment: "Kopi" };
  assert.ok(sameContract(owner, copy));
  assert.ok(!sameContract(owner, { ...copy, methods: { a: { args: ["x"] } } }));
  assert.ok(!sameContract({ enum: ["a", "b"] }, { enum: ["b", "a"] }), "rekkefølgen i lister teller");
  assert.deepEqual(canonical({ b: 1, a: [{ d: 1, c: 2 }] }), { a: [{ c: 2, d: 1 }], b: 1 });
  assert.equal(rawUrl("hofstadnet/wx:schema/rpc/WxApi.json", "main"), "https://raw.githubusercontent.com/hofstadnet/wx/main/schema/rpc/WxApi.json");
});

test("/api/ er lukket bare ved 401, 403 eller videresending til innloggingen", () => {
  const login = ".cloudflareaccess.com";
  assert.ok(isClosed(401, null, login));
  assert.ok(isClosed(403, null, login));
  assert.ok(isClosed(302, "https://team.cloudflareaccess.com/cdn-cgi/access/login/x", login));
  assert.ok(!isClosed(302, "https://example.invalid/", login));
  assert.ok(!isClosed(302, "https://cloudflareaccess.com.example.invalid/", login));
  assert.ok(!isClosed(200, null, login));
  assert.ok(!isClosed(500, null, login));
  assert.ok(!isClosed(302, "ikke en adresse", login));
});

test("lenkene mellom sidene hentes fra HTML", () => {
  const html = `<a href="https://wx.example.invalid/">Vær</a><a href="https://status.example.invalid/#x">S</a>
    <a href="/lokal">L</a><a href="https://annen.example.invalid/">A</a><a href="https://wx.example.invalid/">igjen</a>`;
  assert.deepEqual(linksIn(html, ["wx.example.invalid", "status.example.invalid"]), ["https://status.example.invalid/", "https://wx.example.invalid/"]);
});

test("statussiden: stille, manglende og gamle rapporter", () => {
  const now = Date.parse("2026-07-15T12:00:00Z");
  const opts = { services: ["flights", "wx"], maxAgeMinutes: 20 };
  const body = (health, generated = "2026-07-15T11:59:00Z") => ({ generated, groups: [{ id: "flights", health }, { id: "wx", health: "ok" }] });
  assert.deepEqual(statusProblems(body("ok"), opts, now), []);
  assert.deepEqual(statusProblems(body("down"), opts, now), [], "en tjeneste som melder feil, sender likevel");
  assert.match(statusProblems(body("silent"), opts, now)[0], /flights: ingen fersk rapport/);
  assert.match(statusProblems(body(null), opts, now)[0], /flights/);
  assert.match(statusProblems(body("ok", "2026-07-15T11:00:00Z"), opts, now)[0], /60 min gammel/);
  assert.match(statusProblems({ generated: "2026-07-15T11:59:00Z", groups: [] }, opts, now).join(), /flights mangler.*wx mangler/);
  assert.match(statusProblems(null, opts, now).join(), /generated/);
});
