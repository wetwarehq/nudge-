import { decodeBase64Url, encodeBase64Url, toArrayBuffer } from "./crypto";
import { NUDGE_USER_AGENT } from "./http";
import type { PushSubscription } from "./model";

const encoder = new TextEncoder();

function concat(...values: Uint8Array[]): Uint8Array {
  const result = new Uint8Array(values.reduce((total, value) => total + value.length, 0));
  let offset = 0;
  for (const value of values) {
    result.set(value, offset);
    offset += value.length;
  }
  return result;
}

async function deriveHkdf(
  ikm: Uint8Array,
  salt: Uint8Array,
  info: Uint8Array,
  length: number,
): Promise<Uint8Array> {
  const material = await crypto.subtle.importKey("raw", toArrayBuffer(ikm), "HKDF", false, ["deriveBits"]);
  return new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt: toArrayBuffer(salt), info: toArrayBuffer(info) },
      material,
      length * 8,
    ),
  );
}

async function encryptPayload(
  payload: Uint8Array,
  subscription: PushSubscription,
): Promise<Uint8Array> {
  const userPublic = decodeBase64Url(subscription.keys.p256dh);
  const authSecret = decodeBase64Url(subscription.keys.auth);
  if (userPublic.length !== 65 || authSecret.length < 16) throw new Error("invalid_push_keys");

  const ephemeral = (await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  )) as CryptoKeyPair;
  const serverPublic = new Uint8Array(await crypto.subtle.exportKey("raw", ephemeral.publicKey));
  const receiverPublic = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(userPublic),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const sharedSecret = new Uint8Array(
    await crypto.subtle.deriveBits({ name: "ECDH", public: receiverPublic }, ephemeral.privateKey, 256),
  );
  const inputKeyMaterial = await deriveHkdf(
    sharedSecret,
    authSecret,
    concat(encoder.encode("WebPush: info\0"), userPublic, serverPublic),
    32,
  );
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const contentKey = await deriveHkdf(
    inputKeyMaterial,
    salt,
    encoder.encode("Content-Encoding: aes128gcm\0"),
    16,
  );
  const nonce = await deriveHkdf(
    inputKeyMaterial,
    salt,
    encoder.encode("Content-Encoding: nonce\0"),
    12,
  );
  const plaintext = concat(payload, new Uint8Array([2]));
  const aesKey = await crypto.subtle.importKey("raw", toArrayBuffer(contentKey), "AES-GCM", false, ["encrypt"]);
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: toArrayBuffer(nonce) },
      aesKey,
      toArrayBuffer(plaintext),
    ),
  );
  const recordSize = new Uint8Array([0, 0, 16, 0]);
  return concat(salt, recordSize, new Uint8Array([serverPublic.length]), serverPublic, ciphertext);
}

async function vapidToken(
  endpoint: string,
  env: Pick<Env, "VAPID_PRIVATE_KEY" | "VAPID_PUBLIC_KEY" | "VAPID_SUBJECT">,
): Promise<string> {
  const url = new URL(endpoint);
  const [x, y] = (() => {
    const point = decodeBase64Url(env.VAPID_PUBLIC_KEY);
    if (point.length !== 65 || point[0] !== 4) throw new Error("invalid_vapid_public_key");
    return [
      encodeBase64Url(point.slice(1, 33)),
      encodeBase64Url(point.slice(33, 65)),
    ];
  })();
  const privateKey = await crypto.subtle.importKey(
    "jwk",
    { kty: "EC", crv: "P-256", x, y, d: env.VAPID_PRIVATE_KEY, ext: true, key_ops: ["sign"] },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const header = encodeBase64Url(encoder.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = encodeBase64Url(
    encoder.encode(
      JSON.stringify({
        aud: url.origin,
        exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60,
        sub: env.VAPID_SUBJECT,
      }),
    ),
  );
  const unsigned = `${header}.${claims}`;
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    privateKey,
    encoder.encode(unsigned),
  );
  return `${unsigned}.${encodeBase64Url(new Uint8Array(signature))}`;
}

export async function sendWebPush(
  subscription: PushSubscription,
  payload: { title: string; body: string; url: string; roomId: string; id: string; todoId?: string; ts: number },
  env: Pick<Env, "VAPID_PRIVATE_KEY" | "VAPID_PUBLIC_KEY" | "VAPID_SUBJECT">,
  fetcher: typeof fetch = fetch,
): Promise<number> {
  const endpoint = new URL(subscription.endpoint);
  if (
    endpoint.protocol !== "https:" ||
    (endpoint.port !== "" && endpoint.port !== "443") ||
    !isPublicEndpointHost(endpoint.hostname)
  ) {
    throw new Error("invalid_push_endpoint");
  }
  const body = await encryptPayload(encoder.encode(JSON.stringify(payload)), subscription);
  const token = await vapidToken(subscription.endpoint, env);
  const response = await fetcher(subscription.endpoint, {
    method: "POST",
    headers: {
      Authorization: `vapid t=${token}, k=${env.VAPID_PUBLIC_KEY}`,
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: "86400",
      "User-Agent": NUDGE_USER_AGENT,
    },
    body: toArrayBuffer(body),
    redirect: "manual",
  });
  return response.status;
}

function isPublicEndpointHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "0.0.0.0" ||
    host === "::1"
  ) {
    return false;
  }
  if (/^[\d.:[\]]+$/u.test(host)) return false;
  return (
    host === "fcm.googleapis.com" ||
    host === "push.services.mozilla.com" ||
    host === "updates.push.services.mozilla.com" ||
    host === "web.push.apple.com"
  );
}
