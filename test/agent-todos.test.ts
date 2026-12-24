import { describe, expect, it } from "vitest";
import { agentTodoBatchExceedsLimit, normalizeAgentTodos, parseAgentTodos } from "../shared/agent-todos";

describe("agent todos", () => {
  it("validates strict input and namespaces ids, dependencies, and fallback URLs", () => {
    const parsed = parseAgentTodos([{
      id: "walk:today",
      title: "Take a walk",
      dueDate: "2026-08-01",
      place: { lat: 37.77, lng: -122.42, radiusM: 150 },
      dependsOn: ["setup"],
      done: false,
    }]);
    expect(parsed).not.toBeNull();
    const [todo] = normalizeAgentTodos(parsed!, "room_123");
    expect(todo).toMatchObject({
      id: "agent:walk:today",
      identifier: "walk:today",
      url: "https://getwetware.xyz/nudge/r/room_123",
      dependsOn: ["agent:setup"],
      done: false,
    });

    const invalid = [
      [{ id: "a", title: "A", extra: true }],
      [{ id: "bad id", title: "A" }],
      [{ id: "a", title: "A", url: "http://example.test" }],
      [{ id: "a", title: "A", dueDate: "2026-02-31" }],
      [{ id: "a", title: "A", place: { lat: 91, lng: 0 } }],
      [{ id: "a", title: "A", place: { lat: 0, lng: 0, radiusM: 9 } }],
      [{ id: "a", title: "A", dependsOn: Array.from({ length: 21 }, (_, index) => `d${index}`) }],
      [{ id: "same", title: "One" }, { id: "same", title: "Two" }],
      Array.from({ length: 501 }, (_, index) => ({ id: `task-${index}`, title: "Task" })),
    ];
    for (const value of invalid) expect(parseAgentTodos(value)).toBeNull();
  });

  it("rejects todo batches whose serialized UTF-8 payload exceeds 512 KiB", () => {
    const oversized = Array.from({ length: 500 }, (_, index) => ({
      id: `task-${index}`,
      title: "Task",
      url: `https://example.com/${"a".repeat(1200)}`,
    }));
    expect(parseAgentTodos(oversized)).toBeNull();
    expect(agentTodoBatchExceedsLimit(oversized)).toBe(true);
  });
});
