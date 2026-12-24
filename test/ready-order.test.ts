import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { normalizeAgentTodos, type AgentTodoInput } from "../shared/agent-todos";
import { buildRoomRegistration } from "../src/create-room";

const bindings = env as unknown as Env;

describe("ready todo ordering", () => {
  it("orders dated todos first, then place todos, preserving stable ties", async () => {
    const registration = await buildRoomRegistration(bindings, {
      name: "Ready ordering",
      timezone: "UTC",
    });
    const stub = bindings.ROOM.get(bindings.ROOM.idFromName(registration.room.id));
    const todos: AgentTodoInput[] = [
      { id: "later", title: "Later", dueDate: "2026-08-02" },
      { id: "regular", title: "Regular" },
      { id: "place", title: "Place", place: { lat: 37.77, lng: -122.42 } },
      { id: "earlier", title: "Earlier", dueDate: "2026-08-01" },
      { id: "later-tie", title: "Later tie", dueDate: "2026-08-02" },
    ];
    await stub.fetch(new Request("https://room/init", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        room: registration.room,
        agentTodos: normalizeAgentTodos(todos, registration.room.id),
      }),
    }));
    const status = await stub.fetch("https://room/status");
    const snapshot = await status.json() as { ready: Array<{ id: string }> };
    expect(snapshot.ready.map((todo) => todo.id)).toEqual([
      "agent:earlier",
      "agent:later",
      "agent:later-tie",
      "agent:place",
      "agent:regular",
    ]);
  });
});
