// Oppsett én gang hos Backblaze B2 for kopien utenfor Cloudflare (docs/offsite.md). Kjøres lokalt av eieren:
//
//   $env:B2_KEY_ID = "…"; $env:B2_KEY = "…"        # hovednøkkelen (Master Application Key), bare i dette vinduet
//   node scripts/offsite-setup-b2.mjs hofstadnet-offsite
//
// Lager miljøet offsite i GitHub hvis det mangler (bare main), bøtta (privat, kryptert hos B2, lås på 30 dager i
// samsvarsmodus, sletting etter keep_days), en nøkkel for jobben som bare kan liste og skrive i bøtta, og et nøkkelpar
// for krypteringen. Legger nøkkelen for jobben inn som hemmeligheter i miljøet med gh, og skriver ut det som skal i
// offsite.json (ingenting hemmelig) og den private nøkkelen, som bare skal i passordbehandleren. Hovednøkkelen brukes
// bare her og lagres ikke.
//
// Kan kjøres på nytt: en bøtte som finnes, brukes, og en gammel nøkkel for jobben med samme navn slettes, så det bare
// finnes én. gh og innloggingen sjekkes før noe lages hos leverandøren.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { generateKeys } from "./offsite-crypto.mjs";

const REPO = "hofstadnet/operations", ENV = "offsite";
const LOCK_DAYS = 30;

async function b2(url, token, body) {
  const res = await fetch(url, { method: body ? "POST" : "GET", headers: { authorization: token, ...(body ? { "content-type": "application/json" } : {}) }, body: body && JSON.stringify(body) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${new URL(url).pathname}: HTTP ${res.status} ${json.code || ""} ${json.message || ""}`.trim());
  return json;
}

const gh = (args, input) => execFileSync("gh", args, { input, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"], encoding: "utf8" });

/** Lager miljøet med samme regel som de andre (bare main) hvis det mangler. Feiler før noe lages hos leverandøren. */
function ensureEnvironment() {
  try {
    gh(["api", `repos/${REPO}/environments/${ENV}`, "--silent"]);
    return false;
  } catch (e) {
    if (!/HTTP 404/.test(String(e.stderr))) throw new Error(`Får ikke lest miljøene i ${REPO} med gh. Kjør gh auth login som eier og prøv igjen.`);
  }
  gh(["api", "-X", "PUT", `repos/${REPO}/environments/${ENV}`, "--input", "-"], JSON.stringify({ deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } }));
  gh(["api", "-X", "POST", `repos/${REPO}/environments/${ENV}/deployment-branch-policies`, "-f", "name=main", "-f", "type=branch", "--silent"]);
  return true;
}

async function main([name]) {
  const { B2_KEY_ID: id, B2_KEY: key } = process.env;
  if (!name || !/^[a-z0-9-]{6,50}$/.test(name) || !id || !key) {
    console.error("Bruk: sett B2_KEY_ID og B2_KEY (hovednøkkelen), og kjør node scripts/offsite-setup-b2.mjs <bøttenavn>");
    return 1;
  }
  const config = JSON.parse(readFileSync(new URL("../offsite.json", import.meta.url), "utf8"));
  if (ensureEnvironment()) console.log(`Miljøet ${ENV} er laget i ${REPO} (bare main).`);
  const auth = await b2("https://api.backblazeb2.com/b2api/v2/b2_authorize_account", "Basic " + Buffer.from(`${id}:${key}`).toString("base64"));
  const api = (call, body) => b2(`${auth.apiUrl}/b2api/v2/${call}`, auth.authorizationToken, body);
  const region = new URL(auth.s3ApiUrl).hostname.split(".")[1];
  if (!region.startsWith("eu-")) console.warn(`Merk: kontoen er i regionen ${region}, ikke i EU. Regionen velges når kontoen lages.`);

  const existing = (await api("b2_list_buckets", { accountId: auth.accountId, bucketName: name })).buckets[0];
  const bucket = existing || await api("b2_create_bucket", {
    accountId: auth.accountId, bucketName: name, bucketType: "allPrivate", fileLockEnabled: true,
    defaultServerSideEncryption: { mode: "SSE-B2", algorithm: "AES256" },
    lifecycleRules: [{ fileNamePrefix: "", daysFromUploadingToHiding: config.keep_days, daysFromHidingToDeleting: 1 }],
  });
  if (!bucket.fileLockConfiguration?.value?.isFileLockEnabled && !existing) throw new Error("Bøtta fikk ikke lås");
  await api("b2_update_bucket", {
    accountId: auth.accountId, bucketId: bucket.bucketId,
    defaultRetention: { mode: "compliance", period: { duration: LOCK_DAYS, unit: "days" } },
    lifecycleRules: [{ fileNamePrefix: "", daysFromUploadingToHiding: config.keep_days, daysFromHidingToDeleting: 1 }],
  });
  console.log(`Bøtta ${name} er klar: privat, lås ${LOCK_DAYS} dager, slettes etter ${config.keep_days} dager.`);

  // Nøkkelen for jobben: liste og skrive i denne bøtta, ikke lese og ikke slette. En gammel med samme navn slettes.
  const keyName = `${name}-write`;
  for (let start; ;) {
    const page = await api("b2_list_keys", { accountId: auth.accountId, maxKeyCount: 1000, ...(start ? { startApplicationKeyId: start } : {}) });
    for (const k of page.keys) {
      if (k.keyName !== keyName) continue;
      await api("b2_delete_key", { applicationKeyId: k.applicationKeyId });
      console.log(`Den gamle nøkkelen ${keyName} er slettet.`);
    }
    if (!page.nextApplicationKeyId) break;
    start = page.nextApplicationKeyId;
  }
  const jobKey = await api("b2_create_key", { accountId: auth.accountId, keyName, bucketId: bucket.bucketId, capabilities: ["listBuckets", "listFiles", "writeFiles"] });
  for (const [secret, value] of [["OFFSITE_ACCESS_KEY_ID", jobKey.applicationKeyId], ["OFFSITE_SECRET_ACCESS_KEY", jobKey.applicationKey]]) {
    gh(["secret", "set", secret, "--repo", REPO, "--env", ENV], value);
  }
  console.log(`Nøkkelen ${keyName} er lagt inn i miljøet ${ENV} i ${REPO}.`);

  const keys = generateKeys();
  console.log("\nDette skal i offsite.json (ingenting hemmelig, send det gjerne i tråden):");
  console.log(JSON.stringify({ target: { endpoint: auth.s3ApiUrl, region, bucket: name }, public_key: keys.publicKey }, null, 2));
  console.log("\nDen private nøkkelen. Lagre den i passordbehandleren nå. Den vises ikke igjen, og uten den kan kopien ikke leses:");
  console.log(keys.privateKey);
  return 0;
}

main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error(e.message); process.exit(1); });
