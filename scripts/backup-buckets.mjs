#!/usr/bin/env node
// Bøttene for sikkerhetskopiene i Cloudflare og lesetokenet for kopien utenfor Cloudflare. Leser bøttene i R2 fra
// offsite.json (kildene med en adresse hos r2.cloudflarestorage.com), lager de som mangler (Vest-Europa), og gir
// lesetokenet hofstadnet-offsite-read tilgang til dem. Nøklene til tokenet endres ikke, så miljøet offsite i GitHub
// trenger ingen ny hemmelighet. Kjøres av eieren når en ny kilde legges i offsite.json, med et kortlivet
// oppstartstoken i CLOUDFLARE_API_TOKEN (Workers R2 Storage Edit og Account API Tokens Edit). Uten --apply vises bare
// hva som ville blitt gjort.
//
//   node scripts/backup-buckets.mjs            planen (bare lesing)
//   node scripts/backup-buckets.mjs --apply    lager bøttene og gir lesetokenet tilgang
//
// Skriver bare navn på bøtter og tokenet, aldri verdier.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const READ_TOKEN = "hofstadnet-offsite-read";
const API = "https://api.cloudflare.com/client/v4";
const R2_HOST = /^https:\/\/([0-9a-f]{32})\.r2\.cloudflarestorage\.com\/?$/;

/** Kontoen og bøttene i R2 fra offsite.json: { account, buckets }. Kaster når kildene er i flere kontoer. */
export function bucketsOf(config) {
  const accounts = new Set(), buckets = [];
  for (const s of config.sources || []) {
    const m = R2_HOST.exec(s.endpoint || "");
    if (!m) continue;
    accounts.add(m[1]);
    if (!buckets.includes(s.bucket)) buckets.push(s.bucket);
  }
  if (accounts.size !== 1) throw new Error(`fant ${accounts.size} Cloudflare-kontoer i offsite.json, ventet én`);
  return { account: [...accounts][0], buckets };
}

export const resourceOf = (account, bucket) => `com.cloudflare.edge.r2.bucket.${account}_default_${bucket}`;

/**
 * Hva som må gjøres: bøttene som mangler, og bøttene lesetokenet ikke kan lese. token er svaret fra
 * GET /accounts/{id}/tokens/{id} (eller null når tokenet ikke ble funnet).
 */
export function plan({ account, buckets }, existing, token) {
  const create = buckets.filter((b) => !existing.includes(b));
  let grant = [], policy = null;
  if (token) {
    policy = (token.policies || []).find((p) => Object.keys(p.resources || {}).some((r) => r.startsWith("com.cloudflare.edge.r2.bucket.")));
    if (!policy) throw new Error(`${READ_TOKEN} har ingen regel for bøtter i R2`);
    grant = buckets.filter((b) => !(resourceOf(account, b) in policy.resources));
  }
  return { create, grant, policy };
}

/** Tokenet med de nye bøttene i regelen for R2, i formen PUT /accounts/{id}/tokens/{id} vil ha. */
export function withBuckets(token, policy, account, add) {
  const policies = token.policies.map((p) => ({
    effect: p.effect,
    resources: p === policy ? { ...p.resources, ...Object.fromEntries(add.map((b) => [resourceOf(account, b), "*"])) } : p.resources,
    permission_groups: (p.permission_groups || []).map((g) => ({ id: g.id })),
  }));
  const body = { name: token.name, policies };
  for (const k of ["status", "expires_on", "not_before", "condition"]) if (token[k]) body[k] = token[k];
  return body;
}

async function cf(path, { method = "GET", body } = {}) {
  const res = await fetch(API + path, {
    method,
    headers: { Authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || j.success === false) throw new Error(`${method} ${path.replace(/[0-9a-f]{32}/g, "…")}: HTTP ${res.status} ${(j.errors || []).map((e) => e.message).join("; ")}`);
  return j;
}

async function main(apply) {
  if (!process.env.CLOUDFLARE_API_TOKEN) throw new Error("CLOUDFLARE_API_TOKEN mangler (oppstartstoken med Workers R2 Storage Edit og Account API Tokens Edit)");
  const here = dirname(fileURLToPath(import.meta.url));
  const want = bucketsOf(JSON.parse(readFileSync(resolve(here, "../offsite.json"), "utf8")));
  const { account } = want;
  const existing = ((await cf(`/accounts/${account}/r2/buckets?per_page=1000`)).result?.buckets || []).map((b) => b.name);
  const tokens = [];
  for (let page = 1; ; page++) {
    const r = await cf(`/accounts/${account}/tokens?per_page=50&page=${page}`);
    tokens.push(...(r.result || []));
    if (!r.result_info || page >= r.result_info.total_pages) break;
  }
  const found = tokens.filter((t) => t.name === READ_TOKEN);
  if (found.length > 1) throw new Error(`fant ${found.length} tokens som heter ${READ_TOKEN}`);
  const token = found.length ? (await cf(`/accounts/${account}/tokens/${found[0].id}`)).result : null;
  const p = plan(want, existing, token);
  console.log(`Bøtter i offsite.json: ${want.buckets.join(", ")}`);
  console.log(p.create.length ? `Mangler: ${p.create.join(", ")}` : "Alle bøttene finnes.");
  if (!token) console.log(`Fant ikke ${READ_TOKEN} blant kontotokenene. Gi det tilgang for hånd: R2 → Manage API tokens → ${READ_TOKEN} → Edit.`);
  else console.log(p.grant.length ? `${READ_TOKEN} kan ikke lese: ${p.grant.join(", ")}` : `${READ_TOKEN} kan lese alle bøttene.`);
  if (!apply) { if (p.create.length || p.grant.length) console.log("\nKjør med --apply for å gjøre det."); return; }
  for (const b of p.create) {
    await cf(`/accounts/${account}/r2/buckets`, { method: "POST", body: { name: b, locationHint: "weur" } });
    console.log(`Laget ${b}.`);
  }
  if (token && p.grant.length) {
    await cf(`/accounts/${account}/tokens/${token.id}`, { method: "PUT", body: withBuckets(token, p.policy, account, p.grant) });
    console.log(`${READ_TOKEN} kan nå lese ${p.grant.join(", ")}. Nøklene er de samme som før.`);
  }
  console.log("\nFerdig. Slett oppstartstokenet i Cloudflare nå.");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.includes("--apply")).catch((e) => { console.error("Stopper:", e.message); process.exit(1); });
}
