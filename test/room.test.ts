import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeAgentTodos, type AgentTodoInput } from "../shared/agent-todos";
import app from "../src/index";
import { buildRoomRegistration } from "../src/create-room";
import type { RoomState } from "../src/model";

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

async function addAgentRoom(todos: AgentTodoInput[] = []) {
  const registration = await buildRoomRegistration(bindings, {
    name: "Agent room",
    timezone: "UTC",
  });
  const stub = bindings.ROOM.get(bindings.ROOM.idFromName(registration.room.id));
  await stub.fetch(new Request("https://room/init", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      room: registration.room,
      agentTodos: normalizeAgentTodos(todos, registration.room.id),
    }),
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
  it("matches agent todos without Linear and skips Linear fetches on sync and alarms", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const { registration, stub } = await addAgentRoom([
      { id: "due", title: "Due agent task", dueDate: today },
      { id: "near", title: "Nearby agent task", place: { lat: 37.7749, lng: -122.4194 } },
    ]);
    const requestedHosts: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? new URL(input) : new URL(input instanceof URL ? input : input.url);
      requestedHosts.push(url.hostname);
      return new Response(JSON.stringify({ choices: [{ message: { content: "Agent reminder." } }] }), { status: 200 });
    });
    const socket = await openSocket(registration.room.id, registration.joinToken);
    const messages = received(socket);
    socket.send(JSON.stringify({ type: "hello", phoneId: "agent-phone" }));
    await waitForMessage(messages, hasType("welcome"));

    const synced = await stub.fetch(new Request("https://room/sync", { method: "POST" }));
    expect(synced.status).toBe(200);
    expect(await synced.json()).toMatchObject({ source: "agent", todosCount: 2 });
    await waitForMessage(messages, hasType("nudge", (message) => message.todoId === "agent:due"));

    socket.send(JSON.stringify({
      type: "env",
      lat: 37.7749,
      lng: -122.4194,
      accuracy: 20,
      ts: Date.now(),
      tz: "UTC",
    }));
    await waitForMessage(messages, hasType("nudge", (message) => message.todoId === "agent:near"));

    await runInDurableObject(stub, (_instance, state) => {
      const row = state.storage.sql.exec<{ data: string }>("SELECT data FROM room_state WHERE id = 1").one();
      const value = JSON.parse(row.data) as { room: { lastSyncAt: number } };
      value.room.lastSyncAt = 0;
      state.storage.sql.exec("UPDATE room_state SET data = ? WHERE id = 1", JSON.stringify(value));
    });
    await runInDurableObject(stub, (instance) => {
      if (typeof instance.alarm !== "function") throw new Error("Durable Object alarm handler is unavailable");
      return instance.alarm();
    });
    expect(requestedHosts).not.toContain("api.linear.app");
    socket.close();
  });

  it("loads legacy todos as the Linear source", async () => {
    const { stub } = await addRoom();
    await runInDurableObject(stub, (_instance, state) => {
      const row = state.storage.sql.exec<{ data: string }>("SELECT data FROM room_state WHERE id = 1").one();
      const legacy = JSON.parse(row.data) as Record<string, unknown>;
      legacy.todos = [{
        id: "legacy-1",
        identifier: "LEG-1",
        title: "Legacy todo",
        url: "https://linear.app/acme/issue/LEG-1",
        dependsOn: [],
        done: false,
      }];
      delete legacy.linearTodos;
      delete legacy.agentTodos;
      delete legacy.linearWarnings;
      state.storage.sql.exec("UPDATE room_state SET data = ? WHERE id = 1", JSON.stringify(legacy));
    });
    const status = await stub.fetch("https://room/status");
    expect(await status.json()).toMatchObject({
      sources: { linear: true, agentTodos: 0 },
      ready: [{ id: "legacy-1", title: "Legacy todo" }],
    });
  });

  it("omits derived merged todos from persisted room state", async () => {
    const { registration, stub } = await addAgentRoom();
    const response = await stub.fetch(new Request("https://room/todos", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        todos: normalizeAgentTodos([{ id: "saved", title: "Saved task" }], registration.room.id),
      }),
    }));
    expect(response.status).toBe(200);
    const persisted = await runInDurableObject(stub, (_instance, state) => {
      const row = state.storage.sql.exec<{ data: string }>(
        "SELECT data FROM room_state WHERE id = 1",
      ).one();
      return JSON.parse(row.data) as Record<string, unknown>;
    });
    expect(persisted).not.toHaveProperty("todos");
    expect(persisted.agentTodos).toMatchObject([{ id: "agent:saved" }]);
  });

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
    const storedAgentTodos = await stub.fetch(new Request("https://room/todos", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ todos: normalizeAgentTodos([{ id: "agent-work", title: "Agent work" }], registration.room.id) }),
    }));
    expect(storedAgentTodos.status).toBe(200);
    const unauthorized = await stub.fetch(new Request("https://room/sync", { method: "POST" }));
    expect(unauthorized.status).toBe(502);
    const status = await stub.fetch("https://room/status");
    const snapshot = await status.json() as {
      ready: Array<{ id: string }>;
      warnings: string[];
      sources: { linear: boolean; agentTodos: number };
    };
    expect(snapshot.ready.map((todo) => todo.id)).toEqual(["issue-1", "agent:agent-work"]);
    expect(snapshot.warnings).toContain("linear_unauthorized");
    expect(snapshot.sources).toEqual({ linear: true, agentTodos: 1 });

    const first = await openSocket(registration.room.id, registration.joinToken);
    const firstMessages = received(first);
    first.send(JSON.stringify({ type: "hello", phoneId: "phone-one" }));
    await waitForMessage(firstMessages, hasType("welcome"));

    const second = await openSocket(registration.room.id, registration.joinToken);
    const secondMessages = received(second);
    second.send(JSON.stringify({ type: "hello", phoneId: "phone-two" }));
    await waitForMessage(secondMessages, hasType("welcome"));
    await waitForMessage(firstMessages, hasType("peer-joined"));

    const candidate = { candidate: "candidate:test", sdpMid: "0", sdpMLineIndex: 0, usernameFragment: "test" };
    first.send(JSON.stringify({ type: "signal", to: "phone-two", candidate }));
    await waitForMessage(
      secondMessages,
      hasType("signal", (message) => {
        const relayed = message.candidate as typeof candidate | undefined;
        return message.from === "phone-one" &&
          relayed?.candidate === candidate.candidate &&
          relayed.sdpMid === candidate.sdpMid &&
          relayed.sdpMLineIndex === candidate.sdpMLineIndex &&
          relayed.usernameFragment === candidate.usernameFragment;
      }),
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

  it("discards a Linear result when a PATCH changes the config during the fetch", async () => {
    const { stub } = await addRoom();
    let releaseLinear!: () => void;
    let markStarted!: () => void;
    const linearStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const linearGate = new Promise<void>((resolve) => {
      releaseLinear = resolve;
    });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? new URL(input) : new URL(input instanceof URL ? input : input.url);
      if (url.hostname === "api.linear.app") {
        markStarted();
        await linearGate;
        return new Response(JSON.stringify({
          data: { issues: { nodes: [issue()], pageInfo: { hasNextPage: false, endCursor: null } } },
        }), { status: 200 });
      }
      return new Response(null, { status: 500 });
    });

    const result = await runInDurableObject(stub, async (instance) => {
      const syncPromise = instance.fetch(new Request("https://room/sync", { method: "POST" }));
      await linearStarted;
      const patched = await instance.fetch(new Request("https://room/room", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ linear: { label: "Changed" } }),
      }));
      releaseLinear();
      const sync = await syncPromise;
      const status = await instance.fetch(new Request("https://room/status"));
      const statusBody = await status.json() as { todosCount: number };
      return { patchStatus: patched.status, syncStatus: sync.status, todosCount: statusBody.todosCount };
    });
    expect(result.patchStatus).toBe(200);
    expect(result.syncStatus).toBe(409);
    expect(result.todosCount).toBe(0);
  });

  it("does not consume the nudge cooldown when there is no delivery target", async () => {
    const { registration, stub } = await addRoom();
    const dueDate = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? new URL(input) : new URL(input instanceof URL ? input : input.url);
      if (url.hostname === "api.linear.app") {
        return new Response(JSON.stringify({
          data: { issues: { nodes: [{ ...issue(), dueDate }], pageInfo: { hasNextPage: false, endCursor: null } } },
        }), { status: 200 });
      }
      if (url.hostname === "openrouter.ai") {
        return new Response(JSON.stringify({
          choices: [{ message: { content: "The parcel is overdue." } }],
        }), { status: 200 });
      }
      return new Response(null, { status: 500 });
    });

    const withoutTarget = await stub.fetch(new Request("https://room/sync", { method: "POST" }));
    expect(withoutTarget.status).toBe(200);
    const emptyLog = await stub.fetch("https://room/log?limit=10");
    expect((await emptyLog.json() as { nudges: unknown[] }).nudges).toHaveLength(0);

    const socket = await openSocket(registration.room.id, registration.joinToken);
    const messages = received(socket);
    socket.send(JSON.stringify({ type: "hello", phoneId: "phone-ready" }));
    await waitForMessage(messages, hasType("welcome"));
    const withTarget = await stub.fetch(new Request("https://room/sync", { method: "POST" }));
    expect(withTarget.status).toBe(200);
    await waitForMessage(messages, hasType("nudge"));
    const log = await stub.fetch("https://room/log?limit=10");
    expect((await log.json() as { nudges: unknown[] }).nudges).toHaveLength(1);
    socket.close();
  });

  it("sends the latest 20 nudges after the welcome message", async () => {
    const { registration, stub } = await addRoom();
    await runInDurableObject(stub, (_instance, state) => {
      const row = state.storage.sql.exec<{ data: string }>(
        "SELECT data FROM room_state WHERE id = 1",
      ).one();
      const roomState = JSON.parse(row.data) as RoomState;
      roomState.nudges = Array.from({ length: 21 }, (_, index) => ({
        id: `nudge-${index + 1}`,
        text: `Reminder ${index + 1}`,
        ts: index + 1,
      }));
      state.storage.sql.exec(
        "UPDATE room_state SET data = ? WHERE id = 1",
        JSON.stringify(roomState),
      );
    });

    const socket = await openSocket(registration.room.id, registration.joinToken);
    const messages = received(socket);
    socket.send(JSON.stringify({ type: "hello", phoneId: "phone-history" }));
    await waitForMessage(messages, hasType("history"));
    const welcomeIndex = messages.findIndex((message) => hasType("welcome")(message));
    const historyIndex = messages.findIndex((message) => hasType("history")(message));
    expect(historyIndex).toBeGreaterThan(welcomeIndex);
    const history = messages[historyIndex] as { nudges: Array<{ id: string }> };
    expect(history.nudges.map((nudge) => nudge.id)).toEqual(
      Array.from({ length: 20 }, (_, index) => `nudge-${index + 2}`),
    );
    socket.close();
  });

  it("evicts the oldest stale offline phone and rejects when no phone is eligible", async () => {
    const { registration, stub } = await addRoom();
    const day = 24 * 60 * 60 * 1000;
    const now = Date.now();
    const open = await openSocket(registration.room.id, registration.joinToken);
    const openMessages = received(open);
    open.send(JSON.stringify({ type: "hello", phoneId: "phone-open" }));
    await waitForMessage(openMessages, hasType("welcome"));

    const writeState = async (mutate: (state: RoomState) => void): Promise<void> => {
      await runInDurableObject(stub, (_instance, state) => {
        const row = state.storage.sql.exec<{ data: string }>(
          "SELECT data FROM room_state WHERE id = 1",
        ).one();
        const roomState = JSON.parse(row.data) as RoomState;
        mutate(roomState);
        state.storage.sql.exec(
          "UPDATE room_state SET data = ? WHERE id = 1",
          JSON.stringify(roomState),
        );
      });
    };
    const readState = (): Promise<RoomState> =>
      runInDurableObject(stub, (_instance, state) => {
        const row = state.storage.sql.exec<{ data: string }>(
          "SELECT data FROM room_state WHERE id = 1",
        ).one();
        return JSON.parse(row.data) as RoomState;
      });

    await writeState((state) => {
      state.phones["phone-open"]!.lastSeenAt = now - 20 * day;
      state.phones["phone-oldest"] = { joinedAt: now - 12 * day, lastSeenAt: now - 12 * day };
      state.phones["phone-stale"] = { joinedAt: now - 9 * day, lastSeenAt: now - 9 * day };
      state.phones["phone-recent"] = { joinedAt: now - 6 * day, lastSeenAt: now - 6 * day };
      state.push["phone-oldest"] = { endpoint: "https://push.example/oldest", keys: { p256dh: "key", auth: "auth" } };
      state.push["phone-stale"] = { endpoint: "https://push.example/stale", keys: { p256dh: "key", auth: "auth" } };
    });

    const fresh = await openSocket(registration.room.id, registration.joinToken);
    const freshMessages = received(fresh);
    fresh.send(JSON.stringify({ type: "hello", phoneId: "phone-hello-new" }));
    await waitForMessage(freshMessages, hasType("welcome"));
    let roomState = await readState();
    expect(roomState.phones["phone-oldest"]).toBeUndefined();
    expect(roomState.push["phone-oldest"]).toBeUndefined();
    expect(roomState.phones["phone-stale"]).toBeDefined();

    const pushSaved = await stub.fetch(new Request("https://room/push", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        phoneId: "phone-push-new",
        subscription: { endpoint: "https://push.example/new", keys: { p256dh: "key", auth: "auth" } },
      }),
    }));
    expect(pushSaved.status).toBe(200);
    roomState = await readState();
    expect(roomState.phones["phone-stale"]).toBeUndefined();
    expect(roomState.push["phone-stale"]).toBeUndefined();

    const pushRejected = await stub.fetch(new Request("https://room/push", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        phoneId: "phone-push-denied",
        subscription: { endpoint: "https://push.example/denied", keys: { p256dh: "key", auth: "auth" } },
      }),
    }));
    expect(pushRejected.status).toBe(409);

    const denied = await openSocket(registration.room.id, registration.joinToken);
    denied.send(JSON.stringify({ type: "hello", phoneId: "phone-hello-denied" }));
    await vi.waitFor(() => expect(denied.readyState).toBe(WebSocket.CLOSED), { timeout: 2_000 });

    open.close();
    fresh.close();
  });
});
