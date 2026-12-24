import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import app from "../src/index";
import { buildRoomRegistration } from "../src/create-room";

const bindings = env as unknown as Env;
const origin = "https://getwetware.xyz";

function issue() {
  return {
    id: "issue-1",
    identifier: "ENG-1",
    title: "Pick up the parcel",
    url: "https://linear.app/acme/issue/ENG-1",
    dueDate: null,
    description: "📍 37.7749, -122.4194 200m",
    state: { type: "started" },
    parent: null,
    children: { nodes: [] },
    relations: { nodes: [] },
    inverseRelations: { nodes: [] },
    team: { key: "ENG" },
    project: { id: "project-1" },
    labels: { nodes: [] },
  };
}

async function addRoom() {
  const registration = await buildRoomRegistration(bindings, {
    name: "Near task room",
    timezone: "UTC",
    linear: { apiKey: "lin_test_key", teamKey: "ENG" },
  });
  const stub = bindings.ROOM.get(bindings.ROOM.idFromName(registration.room.id));
  await stub.fetch(new Request("https://room/init", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(registration.room),
  }));
  return { registration, stub };
}

async function openSocket(roomId: string, joinToken: string): Promise<WebSocket> {
  const response = await app.fetch(
    new Request(`${origin}/nudge/r/${roomId}/ws?k=${encodeURIComponent(joinToken)}`, {
      headers: { Upgrade: "websocket" },
    }),
    bindings,
  );
  expect(response.status).toBe(101);
  const socket = (response as Response & { webSocket?: WebSocket }).webSocket;
  if (!socket) throw new Error("Worker response did not expose its WebSocket");
  socket.accept();
  return socket;
}

function received(socket: WebSocket): unknown[] {
  const messages: unknown[] = [];
  socket.addEventListener("message", (event) => {
    try {
      messages.push(JSON.parse(String(event.data)) as unknown);
    } catch {
      // A malformed message is not useful to the test assertion.
    }
  });
  return messages;
}

async function waitForMessage(
  messages: unknown[],
  predicate: (message: unknown) => boolean,
): Promise<void> {
  await vi.waitFor(() => {
    expect(messages.some(predicate)).toBe(true);
  }, { timeout: 2_000, interval: 10 });
}

function hasType(type: string, extra?: (message: Record<string, unknown>) => boolean) {
  return (value: unknown): boolean =>
    typeof value === "object" &&
    value !== null &&
    (value as Record<string, unknown>).type === type &&
    (!extra || extra(value as Record<string, unknown>));
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("room Durable Object", () => {
  it("syncs Linear, retains last todos on 401, joins phones, relays signals and nudges near once", async () => {
    const { registration, stub } = await addRoom();
    let linearCalls = 0;
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? new URL(input) : new URL(input instanceof URL ? input : input.url);
      if (url.hostname === "api.linear.app") {
        linearCalls += 1;
        if (linearCalls > 1) return new Response(null, { status: 401 });
        return new Response(JSON.stringify({
          data: { issues: { nodes: [issue()], pageInfo: { hasNextPage: false, endCursor: null } } },
        }), { status: 200 });
      }
      if (url.hostname === "openrouter.ai") {
        return new Response(JSON.stringify({
          choices: [{ message: { content: "The parcel is nearby." } }],
        }), { status: 200 });
      }
      return new Response(null, { status: 500 });
    });

    const synced = await stub.fetch(new Request("https://room/sync", { method: "POST" }));
    expect(synced.status).toBe(200);
    const unauthorized = await stub.fetch(new Request("https://room/sync", { method: "POST" }));
    expect(unauthorized.status).toBe(502);
    const status = await stub.fetch("https://room/status");
    const snapshot = await status.json() as {
      ready: Array<{ id: string }>;
      warnings: string[];
    };
    expect(snapshot.ready.map((todo) => todo.id)).toEqual(["issue-1"]);
    expect(snapshot.warnings).toContain("linear_unauthorized");

    const first = await openSocket(registration.room.id, registration.joinToken);
    const firstMessages = received(first);
    first.send(JSON.stringify({ type: "hello", phoneId: "phone-one" }));
    await waitForMessage(firstMessages, hasType("welcome"));

    const second = await openSocket(registration.room.id, registration.joinToken);
    const secondMessages = received(second);
    second.send(JSON.stringify({ type: "hello", phoneId: "phone-two" }));
    await waitForMessage(secondMessages, hasType("welcome"));
    await waitForMessage(firstMessages, hasType("peer-joined"));

    first.send(JSON.stringify({ type: "signal", to: "phone-two", candidate: "candidate:test" }));
    await waitForMessage(
      secondMessages,
      hasType("signal", (message) => message.from === "phone-one" && message.candidate === "candidate:test"),
    );

    const heartbeat = {
      type: "env",
      lat: 37.7749,
      lng: -122.4194,
      accuracy: 20,
      ts: Date.now(),
      tz: "UTC",
    };
    first.send(JSON.stringify(heartbeat));
    await waitForMessage(firstMessages, hasType("nudge"));
    await waitForMessage(secondMessages, hasType("nudge"));
    first.send(JSON.stringify({ ...heartbeat, ts: Date.now() }));
    await new Promise((resolve) => setTimeout(resolve, 75));

    const log = await stub.fetch("https://room/log?limit=10");
    const nudges = (await log.json() as { nudges: Array<{ text: string; todoId?: string }> }).nudges;
    expect(nudges).toHaveLength(1);
    expect(nudges[0]).toMatchObject({ todoId: "issue-1", text: "The parcel is nearby." });
    expect(fetchMock).toHaveBeenCalled();
    const publicStatus = await app.fetch(new Request(`${origin}/nudge/rooms/${registration.room.id}`, {
      headers: { Authorization: `Bearer ${registration.agentKey}` },
    }), bindings);
    expect(await publicStatus.text()).not.toContain("37.7749");
    first.close();
    second.close();
  });
});
