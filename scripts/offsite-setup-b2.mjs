// Oppsett én gang hos Backblaze B2 for kopien utenfor Cloudflare (docs/offsite.md). Kjøres lokalt av eieren:
//
//   $env:B2_KEY_ID = "…"; $env:B2_KEY = "…"        # hovednøkkelen (Master Application Key), bare i dette vinduet
//   node scripts/offsite-setup-b2.mjs hofstadnet-offsite
//
// Lager bøtta (privat, kryptert hos B2, lås på 30 dager i samsvarsmodus, sletting etter keep_days), en nøkkel for
// jobben som bare kan liste og skrive i bøtta, og et nøkkelpar for krypteringen. Legger nøkkelen for jobben inn som
// hemmeligheter i miljøet offsite med gh, og skriver ut det som skal i offsite.json (ingenting hemmelig) og den
// private nøkkelen, som bare skal i passordbehandleren. Hovednøkkelen brukes bare her og lagres ikke.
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

async function main([name]) {
  const { B2_KEY_ID: id, B2_KEY: key } = process.env;
  if (!name || !/^[a-z0-9-]{6,50}$/.test(name) || !id || !key) {
    console.error("Bruk: sett B2_KEY_ID og B2_KEY (hovednøkkelen), og kjør node scripts/offsite-setup-b2.mjs <bøttenavn>");
    return 1;
  }
  const config = JSON.parse(readFileSync(new URL("../offsite.json", import.meta.url), "utf8"));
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

  // Nøkkelen for jobben: liste og skrive i denne bøtta, ikke lese og ikke slette
  const jobKey = await api("b2_create_key", { accountId: auth.accountId, keyName: `${name}-write`, bucketId: bucket.bucketId, capabilities: ["listBuckets", "listFiles", "writeFiles"] });
  for (const [secret, value] of [["OFFSITE_ACCESS_KEY_ID", jobKey.applicationKeyId], ["OFFSITE_SECRET_ACCESS_KEY", jobKey.applicationKey]]) {
    execFileSync("gh", ["secret", "set", secret, "--repo", REPO, "--env", ENV], { input: value, stdio: ["pipe", "inherit", "inherit"] });
  }
  console.log(`Nøkkelen ${name}-write er lagt inn i miljøet ${ENV} i ${REPO}.`);

  const keys = generateKeys();
  console.log("\nDette skal i offsite.json (ingenting hemmelig, send det gjerne i tråden):");
  console.log(JSON.stringify({ target: { endpoint: auth.s3ApiUrl, region, bucket: name }, public_key: keys.publicKey }, null, 2));
  console.log("\nDen private nøkkelen. Lagre den i passordbehandleren nå. Den vises ikke igjen, og uten den kan kopien ikke leses:");
  console.log(keys.privateKey);
  return 0;
}

main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error(e.message); process.exit(1); });
