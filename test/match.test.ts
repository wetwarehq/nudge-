import { describe, expect, it } from "vitest";
import { matchEnv } from "../shared/match";
import type { Todo } from "../shared/dag";

const due = (dueDate: string, place?: Todo["place"]): Todo => ({
  id: "task",
  identifier: "ENG-1",
  title: "task",
  url: "https://linear.app/acme/issue/ENG-1",
  dueDate,
  ...(place ? { place } : {}),
  dependsOn: [],
  done: false,
});

describe("environment matching", () => {
  it("matches due work within the room-local 24-hour window", () => {
    const now = Date.parse("2025-03-01T08:30:00Z");
    expect(matchEnv({}, [due("2025-03-01")], now, "America/Los_Angeles", {})).toEqual([
      { todoId: "task", reason: "due" },
    ]);
  });

  it("marks past due dates overdue in the room timezone", () => {
    expect(
      matchEnv({}, [due("2025-03-01")], Date.parse("2025-03-03T12:00:00Z"), "America/Los_Angeles", {}),
    ).toEqual([{ todoId: "task", reason: "overdue" }]);
  });

  it("handles a timezone boundary across daylight-saving transition", () => {
    const now = Date.parse("2025-03-09T07:00:00Z");
    expect(matchEnv({}, [due("2025-03-09")], now, "America/Los_Angeles", {})).toEqual([
      { todoId: "task", reason: "due" },
    ]);
  });

  it("matches nearby tasks only with good accuracy and honours the six-hour cooldown", () => {
    const task = due("2025-03-20", { lat: 37.7749, lng: -122.4194 });
    const now = Date.parse("2025-03-01T12:00:00Z");
    const env = { lat: 37.7749, lng: -122.4184, accuracy: 40 };
    expect(matchEnv(env, [task], now, "UTC", {})).toEqual([{ todoId: "task", reason: "near" }]);
    expect(matchEnv({ ...env, accuracy: 501 }, [task], now, "UTC", {})).toEqual([]);
    expect(matchEnv(env, [task], now, "UTC", { task: now - 5 * 60 * 60 * 1000 })).toEqual([]);
    expect(matchEnv(env, [task], now, "UTC", { task: now - 7 * 60 * 60 * 1000 })).toEqual([
      { todoId: "task", reason: "near" },
    ]);
  });

  it("ignores invalid calendar dates", () => {
    expect(matchEnv({}, [due("2025-02-30")], Date.parse("2025-02-01T00:00:00Z"), "UTC", {})).toEqual([]);
  });
});
