import { describe, expect, it } from "vitest";
import { buildDag, readySet, type Todo } from "../shared/dag";

const todo = (id: string, dependsOn: string[] = [], done = false): Todo => ({
  id,
  identifier: id.toUpperCase(),
  title: id,
  url: `https://linear.app/acme/issue/${id}`,
  dependsOn,
  done,
});

describe("todo DAG", () => {
  it("drops unknown dependencies and records a warning", () => {
    const result = buildDag([todo("a", ["missing"])]);
    expect(result.todos[0]?.dependsOn).toEqual([]);
    expect(result.warnings).toContain("unknown_dependency:A:missing");
    expect(readySet(result.todos)).toHaveLength(1);
  });

  it("marks every cycle member blocked and excludes it from readiness", () => {
    const result = buildDag([todo("a", ["b"]), todo("b", ["c"]), todo("c", ["a"]), todo("d", ["a"])]);
    expect(result.warnings).toContain("dependency_cycle:a,b,c");
    expect(result.todos.filter((item) => item.blocked).map((item) => item.id).sort()).toEqual(["a", "b", "c"]);
    expect(readySet(result.todos)).toEqual([]);
  });

  it("marks every node in overlapping cycles even with a completed dependency", () => {
    const result = buildDag([
      todo("a", ["b", "done"]),
      todo("b", ["a", "c"]),
      todo("c", ["b"]),
      todo("done", [], true),
    ]);
    expect(result.warnings).toContain("dependency_cycle:a,b,c");
    expect(result.todos.filter((item) => item.blocked).map((item) => item.id).sort()).toEqual(["a", "b", "c"]);
    expect(readySet(result.todos)).toEqual([]);
  });

  it("marks self-dependent todos as cyclic", () => {
    const result = buildDag([todo("self", ["self"])]);
    expect(result.warnings).toContain("dependency_cycle:self");
    expect(result.todos[0]?.blocked).toBe(true);
    expect(readySet(result.todos)).toEqual([]);
  });

  it("returns only open todos whose dependencies are done or absent from the open set", () => {
    const todos = [todo("done", [], true), todo("ready", ["done"]), todo("waiting", ["ready"])];
    expect(readySet(todos).map((item) => item.id)).toEqual(["ready"]);
  });
});
