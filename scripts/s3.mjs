// En liten S3-klient uten pakker: signatur (AWS Signature V4), liste, hente og legge inn objekter. Brukes av
// offsite.mjs mot R2 (kilden) og mot leverandøren utenfor Cloudflare (målet). Adressene er alltid på formen
// <endpoint>/<bøtte>/<nøkkel> (path-style), som både R2 og de vanlige S3-leverandørene støtter.
import { createHash, createHmac } from "node:crypto";

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const hmac = (key, data) => createHmac("sha256", key).update(data).digest();

/** Koder en del av stien slik S3 vil ha det: alt unntatt A–Z a–z 0–9 - _ . ~ kodes, og / står urørt. */
export const encodePath = (key) => key.split("/").map((p) => encodeURIComponent(p).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase())).join("/");
const encodeQuery = (v) => encodeURIComponent(v).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

/**
 * Signerer en forespørsel med AWS Signature V4 og gir hodene som skal sendes. `now` kan settes i testene.
 * Hele innholdet hashes (ingen UNSIGNED-PAYLOAD), så leverandøren avviser en fil som er endret på veien.
 */
export function sign({ method, url, headers = {}, body = "", region, accessKeyId, secretAccessKey, now = new Date() }) {
  const u = new URL(url);
  const amzDate = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const day = amzDate.slice(0, 8);
  const payloadHash = sha256(body);
  const all = { ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim()])), host: u.host, "x-amz-content-sha256": payloadHash, "x-amz-date": amzDate };
  const names = Object.keys(all).sort();
  const query = u.search.slice(1).split("&").filter(Boolean).map((p) => p.split("=")).map(([k, v = ""]) => [encodeQuery(decodeURIComponent(k)), encodeQuery(decodeURIComponent(v))]).sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join("&");
  const canonical = [method, u.pathname, query, names.map((n) => `${n}:${all[n]}\n`).join(""), names.join(";"), payloadHash].join("\n");
  const scope = `${day}/${region}/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonical)].join("\n");
  let k = hmac("AWS4" + secretAccessKey, day);
  for (const part of [region, "s3", "aws4_request"]) k = hmac(k, part);
  const signature = createHmac("sha256", k).update(toSign).digest("hex");
  delete all.host;
  return { ...all, authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}` };
}

const unxml = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
const tag = (xml, name) => { const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml); return m ? unxml(m[1]) : null; };

/** Leser svaret fra ListObjectsV2. */
export function parseList(xml) {
  // ETag og LastModified tas med, så en kopi kan bindes til den versjonen av objektet den ble laget fra (offsite.mjs)
  const objects = [...xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)].map(([, c]) => {
    const etag = (tag(c, "ETag") || "").replace(/[^0-9a-z-]/gi, "").toLowerCase() || null;
    const modified = Date.parse(tag(c, "LastModified") || "");
    return { key: tag(c, "Key"), size: Number(tag(c, "Size")), etag, modified: Number.isFinite(modified) ? modified : null };
  });
  return { objects, truncated: tag(xml, "IsTruncated") === "true", next: tag(xml, "NextContinuationToken") };
}

/**
 * Klient for én bøtte. `fetch` kan byttes i testene. Feil fra leverandøren gir en feilmelding med metoden og
 * statusen, aldri nøkkelen (den kan være et filnavn fra brukerne, og loggene i repoet er offentlige).
 */
export function bucket({ endpoint, bucket: name, region = "auto", accessKeyId, secretAccessKey, fetch: f = fetch, retries = 4 }) {
  const base = endpoint.replace(/\/+$/, "") + "/" + encodePath(name);
  async function call(method, key, { query = {}, headers = {}, body } = {}) {
    // Spørrestrengen bygges med samme koding som i signaturen (mellomrom som %20, ikke +)
    const qs = Object.entries(query).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => `${encodeQuery(k)}=${encodeQuery(v)}`).join("&");
    const url = base + (key === undefined ? "" : "/" + encodePath(key)) + (qs ? "?" + qs : "");
    for (let attempt = 0; ; attempt++) {
      const h = sign({ method, url, headers, body: body ?? "", region, accessKeyId, secretAccessKey });
      let res;
      try {
        res = await f(url, { method, headers: h, body });
      } catch (e) {
        if (attempt < retries) { await new Promise((r) => setTimeout(r, 500 * 2 ** attempt)); continue; }
        throw new Error(`${method} mot ${name} feilet uten svar`, { cause: e });
      }
      if ((res.status >= 500 || res.status === 429) && attempt < retries) {
        await res.arrayBuffer().catch(() => {});
        await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
        continue;
      }
      return res;
    }
  }
  const fail = async (res, method) => {
    const text = await res.text().catch(() => "");
    return new Error(`${method} mot ${name}: HTTP ${res.status}${tag(text, "Code") ? " " + tag(text, "Code") : ""}`);
  };
  return {
    name,
    /** Alle objektene under et prefiks, som Map fra nøkkel til { size, etag, modified } (modified i ms, eller null). */
    async entries(prefix) {
      const out = new Map();
      for (let token; ;) {
        const res = await call("GET", undefined, { query: { "list-type": "2", prefix, "continuation-token": token, "max-keys": "1000" } });
        if (!res.ok) throw await fail(res, "LIST");
        const page = parseList(await res.text());
        for (const o of page.objects) out.set(o.key, { size: o.size, etag: o.etag, modified: o.modified });
        if (!page.truncated) return out;
        token = page.next;
      }
    },
    /** Alle objektene under et prefiks, som Map fra nøkkel til størrelse. */
    async list(prefix) {
      return new Map([...(await this.entries(prefix))].map(([k, o]) => [k, o.size]));
    },
    /** Innholdet som Buffer, eller null når objektet ikke finnes. */
    async get(key) {
      const res = await call("GET", key);
      if (res.status === 404) { await res.arrayBuffer().catch(() => {}); return null; }
      if (!res.ok) throw await fail(res, "GET");
      return Buffer.from(await res.arrayBuffer());
    },
    /** Legger inn et objekt. Content-MD5 sendes alltid, fordi bøtter med lås krever det. */
    async put(key, body, contentType = "application/octet-stream") {
      const md5 = createHash("md5").update(body).digest("base64");
      const res = await call("PUT", key, { body, headers: { "content-type": contentType, "content-md5": md5 } });
      if (!res.ok) throw await fail(res, "PUT");
      await res.arrayBuffer().catch(() => {});
    },
  };
}
