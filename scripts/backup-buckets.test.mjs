import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { bucketsOf, plan, resourceOf, withBuckets } from "./backup-buckets.mjs";

const A = "0123456789abcdef0123456789abcdef";
const cfg = { sources: [
  { name: "a", endpoint: `https://${A}.r2.cloudflarestorage.com`, bucket: "a-backup" },
  { name: "b", endpoint: `https://${A}.r2.cloudflarestorage.com`, bucket: "b-backup" },
  { name: "x", endpoint: "https://s3.example.invalid", bucket: "annet" },
] };

test("bøttene i R2 leses fra offsite.json, også den ekte", () => {
  assert.deepEqual(bucketsOf(cfg), { account: A, buckets: ["a-backup", "b-backup"] });
  const real = bucketsOf(JSON.parse(readFileSync(new URL("../offsite.json", import.meta.url), "utf8")));
  for (const b of ["flights-backup", "wx-backup", "account-backup", "knowledge-backup", "airspace-backup", "status-backup"]) assert.ok(real.buckets.includes(b), b);
  assert.throws(() => bucketsOf({ sources: [...cfg.sources, { endpoint: `https://${"f".repeat(32)}.r2.cloudflarestorage.com`, bucket: "c" }] }), /2 Cloudflare-kontoer/);
});

test("planen: bøtter som mangler, og bøtter lesetokenet ikke kan lese; tokenet beholder alt annet", () => {
  const token = { id: "t1", name: "hofstadnet-offsite-read", status: "active", expires_on: "2027-12-01T00:00:00Z",
    policies: [
      { id: "p1", effect: "allow", resources: { [resourceOf(A, "a-backup")]: "*" }, permission_groups: [{ id: "g-read", name: "Workers R2 Storage Bucket Item Read" }] },
      { id: "p2", effect: "allow", resources: { [`com.cloudflare.api.account.${A}`]: "*" }, permission_groups: [{ id: "g-annet" }] },
    ] };
  const p = plan(bucketsOf(cfg), ["a-backup"], token);
  assert.deepEqual([p.create, p.grant], [["b-backup"], ["b-backup"]]);
  const body = withBuckets(token, p.policy, A, p.grant);
  assert.deepEqual(Object.keys(body.policies[0].resources), [resourceOf(A, "a-backup"), resourceOf(A, "b-backup")]);
  assert.deepEqual(body.policies[1].resources, token.policies[1].resources);
  assert.deepEqual(body.policies[0].permission_groups, [{ id: "g-read" }]);
  assert.equal(body.expires_on, token.expires_on);
  assert.equal(body.id, undefined);
  // Alt på plass: ingenting å gjøre
  const done = plan(bucketsOf(cfg), ["a-backup", "b-backup"], { ...token, policies: [{ ...token.policies[0], resources: { ...token.policies[0].resources, [resourceOf(A, "b-backup")]: "*" } }] });
  assert.deepEqual([done.create, done.grant], [[], []]);
  // Uten tokenet: bare bøttene
  assert.deepEqual(plan(bucketsOf(cfg), [], null).grant, []);
  assert.throws(() => plan(bucketsOf(cfg), [], { policies: [token.policies[1]] }), /ingen regel for bøtter/);
});
