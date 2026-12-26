// Kryptering av kopien utenfor Cloudflare (beslutning 0003). Hver fil krypteres for eierens offentlige nøkkel, så
// jobben som sender kopien, kan kryptere, men ikke lese noe. Den private nøkkelen finnes bare hos eieren.
//
// Format (HN1), én fil:
//   "HN1\0" (4 byte) | engangsnøkkel X25519 (32) | IV (12) | AES-256-GCM-chiffer med merke (16 byte til slutt)
// Nøkkelen til AES er HKDF-SHA256 av den delte hemmeligheten, med begge de offentlige nøklene som salt. Navnet på
// fila i målet er med som tilleggsdata (AAD), så en fil som flyttes til et annet navn, ikke kan dekrypteres der.
import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes } from "node:crypto";

const MAGIC = Buffer.from("HN1\0", "latin1");
const INFO = Buffer.from("hofstadnet offsite v1");
const PREFIX_PUB = "hn1pub:", PREFIX_PRIV = "hn1priv:";

const b64u = (buf) => Buffer.from(buf).toString("base64url");
const raw = (s, prefix) => {
  if (typeof s !== "string" || !s.startsWith(prefix)) throw new Error(`Nøkkelen skal begynne med ${prefix}`);
  const b = Buffer.from(s.slice(prefix.length), "base64url");
  if (b.length !== 32) throw new Error("Nøkkelen har feil lengde");
  return b;
};
const publicKeyOf = (x) => createPublicKey({ key: { kty: "OKP", crv: "X25519", x: b64u(x) }, format: "jwk" });

/** Nytt nøkkelpar. Den offentlige nøkkelen står i offsite.json, den private bare hos eieren. */
export function generateKeys() {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  const jwk = privateKey.export({ format: "jwk" });
  return { publicKey: PREFIX_PUB + jwk.x, privateKey: PREFIX_PRIV + jwk.d + "." + jwk.x };
}

/** Kontrollerer at teksten er en offentlig nøkkel i riktig format. */
export function isPublicKey(s) {
  try { raw(s, PREFIX_PUB); return true; } catch { return false; }
}

function aesKey(shared, ephPub, recipientPub) {
  return Buffer.from(hkdfSync("sha256", shared, Buffer.concat([ephPub, recipientPub]), INFO, 32));
}

/** Krypterer `data` for den offentlige nøkkelen. `name` er navnet fila får i målet. */
/** Hvor mye større en kryptert fil er enn innholdet: merke, engangsnøkkel, iv og kontrollsum. */
export const OVERHEAD = 4 + 32 + 12 + 16;

export function encrypt(data, publicKey, name) {
  const recipientPub = raw(publicKey, PREFIX_PUB);
  const eph = generateKeyPairSync("x25519");
  const ephPub = Buffer.from(eph.publicKey.export({ format: "jwk" }).x, "base64url");
  const key = aesKey(diffieHellman({ privateKey: eph.privateKey, publicKey: publicKeyOf(recipientPub) }), ephPub, recipientPub);
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(Buffer.from(name));
  const body = Buffer.concat([c.update(data), c.final()]);
  return Buffer.concat([MAGIC, ephPub, iv, body, c.getAuthTag()]);
}

/** Dekrypterer en fil laget av encrypt(). Feil nøkkel, feil navn eller endret innhold gir en feil. */
export function decrypt(blob, privateKey, name) {
  const [d, x] = String(privateKey).startsWith(PREFIX_PRIV) ? privateKey.slice(PREFIX_PRIV.length).split(".") : [];
  if (!d || !x) throw new Error(`Den private nøkkelen skal begynne med ${PREFIX_PRIV}`);
  const priv = createPrivateKey({ key: { kty: "OKP", crv: "X25519", d, x }, format: "jwk" });
  const buf = Buffer.from(blob);
  if (buf.length < 64 || !buf.subarray(0, 4).equals(MAGIC)) throw new Error("Ikke en fil i formatet HN1");
  const ephPub = buf.subarray(4, 36), iv = buf.subarray(36, 48), tag = buf.subarray(buf.length - 16), body = buf.subarray(48, buf.length - 16);
  const recipientPub = Buffer.from(x, "base64url");
  const key = aesKey(diffieHellman({ privateKey: priv, publicKey: publicKeyOf(ephPub) }), ephPub, recipientPub);
  const dc = createDecipheriv("aes-256-gcm", key, iv);
  dc.setAAD(Buffer.from(name));
  dc.setAuthTag(tag);
  return Buffer.concat([dc.update(body), dc.final()]);
}
