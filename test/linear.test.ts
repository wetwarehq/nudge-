import { describe, expect, it } from "vitest";
import { syncLinear, LinearUnauthorizedError } from "../src/linear";
import type { LinearConfig } from "../src/model";

const config: LinearConfig = {
  encryptedApiKey: { salt: "a", iv: "b", data: "c" },
  teamKey: "ENG",
  projectId: "project-1",
  label: "Field",
};

function issue(
  id: string,
  options: {
    identifier: string;
    title: string;
    parent?: { id: string } | null;
    children?: Array<{ id: string }>;
    inverseRelations?: Array<{ type: string; issue: { id: string } }>;
    description?: string;
  },
) {
  return {
    id,
    identifier: options.identifier,
    title: options.title,
    url: `https://linear.app/acme/issue/${options.identifier}`,
    dueDate: "2025-05-05",
    description: options.description ?? "",
    state: { type: "started" },
    parent: options.parent ?? null,
    children: { nodes: options.children ?? [] },
    relations: { nodes: [] },
    inverseRelations: { nodes: options.inverseRelations ?? [] },
    team: { key: "ENG" },
    project: { id: "project-1" },
    labels: { nodes: [{ name: "Field" }] },
  };
}

describe("Linear sync", () => {
  it("maps blocker edges, parent children and location markers into the todo DAG", async () => {
    const parent = issue("parent", {
      identifier: "ENG-1",
      title: "Collect sample",
      children: [{ id: "child" }],
      inverseRelations: [{ type: "blocks", issue: { id: "child" } }],
    });
    const child = issue("child", {
      identifier: "ENG-2",
      title: "Prepare equipment",
      parent: { id: "parent" },
      description: "Meet by the gate\n📍 37.7749, -122.4194 250m",
    });
    const result = await syncLinear(
      "linear-test-key",
      config,
      async () => new Response(JSON.stringify({
        data: { issues: { nodes: [parent, child], pageInfo: { hasNextPage: false, endCursor: null } } },
      }), { status: 200 }),
    );
    const mappedParent = result.todos.find((todo) => todo.id === "parent");
    const mappedChild = result.todos.find((todo) => todo.id === "child");
    expect(mappedParent?.dependsOn).toEqual(["child"]);
    expect(mappedChild?.place).toEqual({ lat: 37.7749, lng: -122.4194, radiusM: 250 });
    expect(result.warnings).toEqual([]);
  });

  it("keeps 401 distinct so the room can retain the last successful todo snapshot", async () => {
    await expect(syncLinear("bad", config, async () => new Response(null, { status: 401 }))).rejects.toBeInstanceOf(
      LinearUnauthorizedError,
    );
  });
});
