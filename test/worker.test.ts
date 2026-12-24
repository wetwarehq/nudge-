import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import app from "../src/index";
import { buildRoomRegistration } from "../src/create-room";
import { encodeBase64Url } from "../src/crypto";

const bindings = env as unknown as Env;
const origin = "https://getwetware.xyz";

async function call(path: string, init?: RequestInit, runtimeEnv: Env = bindings): Promise<Response> {
  return await app.fetch(new Request(`${origin}${path}`, init), runtimeEnv);
}

async function addRoom(now = Date.now()) {
  const registration = await buildRoomRegistration(
    bindings,
    {
      name: "Test room",
      timezone: "UTC",
      linear: { apiKey: "lin_test_key" },
    },
    now,
  );
  const stub = bindings.ROOM.get(bindings.ROOM.idFromName(registration.room.id));
  const response = await stub.fetch(new Request("https://room/init", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(registration.room),
  }));
  expect(response.status).toBe(200);
  return { registration, stub };
}

function json(body: unknown): RequestInit {
  return {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Nudge Worker routes", () => {
  it("serves the minimal landing, contract, phone shell, manifest and generated scripts", async () => {
    const { registration } = await addRoom();
    const landing = await call("/nudge");
    expect(landing.status).toBe(200);
    expect(await landing.text()).toContain("A quiet reminder room");
    expect(landing.headers.get("Referrer-Policy")).toBe("no-referrer");

    const contract = await call("/nudge/llms.txt");
    expect(contract.headers.get("Content-Type")).toContain("text/markdown");
    expect(await contract.text()).toContain("Linear");

    const shell = await call(`/nudge/r/${registration.room.id}`);
    expect(shell.status).toBe(200);
    const html = await shell.text();
    expect(html).toContain(`href="/nudge/manifest.webmanifest?r=${registration.room.id}"`);
    expect(html).not.toContain("joinToken");

    const manifest = await call(`/nudge/manifest.webmanifest?r=${registration.room.id}`);
    expect((await manifest.json() as { start_url: string }).start_url).toBe(`/nudge/r/${registration.room.id}`);
    expect((await call("/nudge/app.js")).status).toBe(200);
    expect((await call("/nudge/sw.js")).status).toBe(200);
  });

  it("returns 400 for an invalid room body before x402 and 402 for a valid unpaid body", async () => {
    const invalid = await call("/nudge/rooms", json({
      name: "No charge",
      timezone: "Not/A_Timezone",
      linear: { apiKey: "lin_fake" },
    }));
    expect(invalid.status).toBe(400);

    const unpaid = await call("/nudge/rooms", json({
      name: "Test",
      timezone: "UTC",
      linear: { apiKey: "lin_fake" },
    }));
    expect(unpaid.status).toBe(402);
    const paymentRequiredHeader = unpaid.headers.get("payment-required");
    expect(paymentRequiredHeader).toBeTruthy();
    const paymentRequired = JSON.parse(atob(paymentRequiredHeader ?? "")) as {
      accepts?: Array<{ network?: string }>;
    };
    expect(paymentRequired.accepts?.map((accept) => accept.network)).toEqual([
      bindings.EVM_NETWORK,
      bindings.SVM_NETWORK,
    ]);
    const manifest = await call("/nudge/.well-known/x402");
    const manifestData = await manifest.json() as {
      x402Version: number;
      resources: Array<{ price: string; networks: Array<{ network: string }> }>;
    };
    expect(manifestData.x402Version).toBe(2);
    expect(manifestData.resources[0]?.price).toBe("$0.25");
    expect(manifestData.resources[0]?.networks.map((network) => network.network)).toEqual([
      bindings.EVM_NETWORK,
      bindings.SVM_NETWORK,
    ]);
    expect(manifestData.resources).toHaveLength(2);
  });

  it("rejects missing and wrong agent keys, allows the correct bearer key, and returns 410 after expiry", async () => {
    const room = await addRoom();
    const path = `/nudge/rooms/${room.registration.room.id}`;
    expect((await call(path)).status).toBe(401);
    expect((await call(path, { headers: { Authorization: "Bearer wrong" } })).status).toBe(401);
    const valid = await call(path, { headers: { Authorization: `Bearer ${room.registration.agentKey}` } });
    expect(valid.status).toBe(200);
    expect((await valid.json() as { room: { name: string } }).room.name).toBe("Test room");

    const expired = await addRoom(Date.now() - 31 * 86_400_000);
    const expiredResponse = await call(`/nudge/rooms/${expired.registration.room.id}`, {
      headers: { Authorization: `Bearer ${expired.registration.agentKey}` },
    });
    expect(expiredResponse.status).toBe(410);
    expect((await call(`/nudge/r/${expired.registration.room.id}`)).status).toBe(410);
  });

  it("accepts public renewal without agent auth while unpaid renewal remains 402", async () => {
    const { registration, stub } = await addRoom(Date.now() - 31 * 86_400_000);
    const response = await call(`/nudge/rooms/${registration.room.id}/renew`, { method: "POST" });
    expect(response.status).toBe(402);
    const renewed = await stub.fetch(new Request("https://room/renew", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ days: 30 }),
    }));
    expect(renewed.status).toBe(200);
    expect((await renewed.json() as { expiresAt: number }).expiresAt).toBeGreaterThan(Date.now());
  });

  it("limits a room to four phone registrations", async () => {
    const { registration } = await addRoom();
    const path = `/nudge/r/${registration.room.id}/push?k=${registration.joinToken}`;
    for (let index = 1; index <= 4; index += 1) {
      const saved = await call(path, json({
        phoneId: `phone_${index}`,
        subscription: { endpoint: "https://fcm.googleapis.com/fake", keys: { p256dh: "key", auth: "auth" } },
      }));
      expect(saved.status).toBe(200);
    }
    const fifth = await call(path, json({
      phoneId: "phone_5",
      subscription: { endpoint: "https://fcm.googleapis.com/fake", keys: { p256dh: "key", auth: "auth" } },
    }));
    expect(fifth.status).toBe(409);
  });

  it("stores and removes phone push subscriptions and uses push when no socket is open", async () => {
    const { registration, stub } = await addRoom();
    const phoneId = "phone_test_1";
    const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const p256dh = encodeBase64Url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
    const authSecret = encodeBase64Url(crypto.getRandomValues(new Uint8Array(16)));
    const subscription = {
      endpoint: "https://fcm.googleapis.com/fake-subscription",
      keys: { p256dh, auth: authSecret },
    };
    const pushPath = `/nudge/r/${registration.room.id}/push?k=${registration.joinToken}`;
    const saved = await call(pushPath, json({ phoneId, subscription }));
    expect(saved.status).toBe(200);

    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 201 }));
    const delivered = await stub.fetch(new Request("https://room/nudge", json({ text: "Take a short walk." })));
    expect(delivered.status).toBe(201);
    expect(fetchMock).toHaveBeenCalledWith(
      subscription.endpoint,
      expect.objectContaining({ method: "POST", headers: expect.anything(), body: expect.anything() }),
    );
    const log = await stub.fetch("https://room/log?limit=5");
    expect((await log.json() as { nudges: Array<{ text: string }> }).nudges[0]?.text).toBe("Take a short walk.");

    fetchMock.mockImplementationOnce(async () => new Response(null, { status: 410 }));
    await stub.fetch(new Request("https://room/nudge", json({ text: "The subscription expired." })));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await stub.fetch(new Request("https://room/nudge", json({ text: "No stale push." })));
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const removed = await call(pushPath, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phoneId }),
    });
    expect(removed.status).toBe(200);
  });

  it("uses STUN by default and merges mocked Cloudflare TURN credentials", async () => {
    const { registration } = await addRoom();
    const path = `/nudge/r/${registration.room.id}/ice?k=${registration.joinToken}`;
    const stunOnly = await call(path);
    expect((await stunOnly.json() as { iceServers: RTCIceServer[] }).iceServers).toEqual([
      { urls: "stun:stun.cloudflare.com:3478" },
    ]);

    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({
      iceServers: [{ urls: "turn:turn.example.test", username: "u", credential: "p" }],
    }), { status: 200 }));
    const runtimeEnv = {
      ...bindings,
      TURN_KEY_ID: "turn-test",
      TURN_KEY_API_TOKEN: "turn-token",
    } as Env;
    const withTurn = await call(path, undefined, runtimeEnv);
    const servers = (await withTurn.json() as { iceServers: RTCIceServer[] }).iceServers;
    expect(servers).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining("/v1/turn/keys/turn-test/"), expect.anything());
  });

  it("deletes the room and makes the previous key unusable", async () => {
    const { registration } = await addRoom();
    const path = `/nudge/rooms/${registration.room.id}`;
    const deleted = await call(path, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${registration.agentKey}` },
    });
    expect(deleted.status).toBe(200);
    const after = await call(path, { headers: { Authorization: `Bearer ${registration.agentKey}` } });
    expect(after.status).toBe(404);
  });
});
