import { describe, expect, it } from "vitest";
import { syncLinear, LinearUnauthorizedError } from "../src/linear";
import { NUDGE_USER_AGENT } from "../src/http";
import { readySet } from "../shared/dag";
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
    children?: Array<{ id: string; state?: { type: string } }>;
    relations?: Array<{ type: string; relatedIssue: { id: string; state?: { type: string } } }>;
    inverseRelations?: Array<{ type: string; issue: { id: string; state?: { type: string } } }>;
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
    children: { nodes: (options.children ?? []).map((child) => ({ ...child, state: child.state ?? { type: "started" } })) },
    relations: {
      nodes: (options.relations ?? []).map((relation) => ({
        ...relation,
        relatedIssue: { ...relation.relatedIssue, state: relation.relatedIssue.state ?? { type: "started" } },
      })),
    },
    inverseRelations: {
      nodes: (options.inverseRelations ?? []).map((relation) => ({
        ...relation,
        issue: { ...relation.issue, state: relation.issue.state ?? { type: "started" } },
      })),
    },
    team: { key: "ENG" },
    project: { id: "project-1" },
    labels: { nodes: [{ name: "Field" }] },
  };
}

describe("Linear sync", () => {
  it("identifies outbound Linear requests with the service User-Agent", async () => {
    let requestHeaders: Headers | undefined;
    await syncLinear("linear-test-key", config, async (_input, init) => {
      requestHeaders = new Headers(init?.headers);
      return new Response(JSON.stringify({
        data: { issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } },
      }), { status: 200 });
    });
    expect(requestHeaders?.get("User-Agent")).toBe(NUDGE_USER_AGENT);
  });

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

  it("keeps open external blockers and children unfinished but ignores completed ones", async () => {
    const open = issue("open", {
      identifier: "ENG-3",
      title: "Wait for external work",
      inverseRelations: [{ type: "blocks", issue: { id: "external-blocker", state: { type: "started" } } }],
      children: [{ id: "external-child", state: { type: "unstarted" } }],
      relations: [{ type: "blocks", relatedIssue: { id: "related", state: { type: "started" } } }],
    });
    const closed = issue("closed", {
      identifier: "ENG-4",
      title: "Proceed after closed work",
      inverseRelations: [{ type: "blocks", issue: { id: "completed-blocker", state: { type: "completed" } } }],
      children: [{ id: "canceled-child", state: { type: "canceled" } }],
    });
    const result = await syncLinear(
      "linear-test-key",
      config,
      async () => new Response(JSON.stringify({
        data: { issues: { nodes: [open, closed], pageInfo: { hasNextPage: false, endCursor: null } } },
      }), { status: 200 }),
    );
    const openTodo = result.todos.find((todo) => todo.id === "open");
    const closedTodo = result.todos.find((todo) => todo.id === "closed");
    expect(openTodo?.dependsOn).toEqual(["external:external-blocker", "external:external-child"]);
    expect(closedTodo?.dependsOn).toEqual([]);
    expect(readySet(result.todos).map((todo) => todo.id)).toEqual(["closed"]);
  });

  it("sends configured filters to Linear and warns when the 500-issue cap truncates results", async () => {
    const requests: Array<{ query: string; variables: Record<string, unknown> }> = [];
    await syncLinear(
      "linear-test-key",
      config,
      async (_input, init) => {
        requests.push(JSON.parse(String(init?.body)) as typeof requests[number]);
        return new Response(JSON.stringify({
          data: { issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } },
        }), { status: 200 });
      },
    );
    expect(requests[0]?.query).toContain("team: { key: { eq: $teamKey } }");
    expect(requests[0]?.query).toContain("$teamKey: String!");
    expect(requests[0]?.query).toContain("$projectId: ID!");
    expect(requests[0]?.query).toContain("$label: String!");
    expect(requests[0]?.query).toContain("project: { id: { eq: $projectId } }");
    expect(requests[0]?.query).toContain("labels: { name: { eqIgnoreCase: $label } }");
    expect(requests[0]?.variables).toMatchObject({
      after: null,
      teamKey: "ENG",
      projectId: "project-1",
      label: "Field",
    });

    let requestCount = 0;
    const cursors: Array<string | null> = [];
    const truncated = await syncLinear(
      "linear-test-key",
      config,
      async (_input, init) => {
        const request = JSON.parse(String(init?.body)) as { variables: { after: string | null } };
        const variables = request.variables;
        cursors.push(variables.after);
        const pageNumber = ++requestCount;
        const nodes = Array.from({ length: 100 }, (_, index) => {
          const issueNumber = ((pageNumber - 1) * 100) + index + 1;
          return issue(`issue-${issueNumber}`, {
            identifier: `ENG-${issueNumber}`,
            title: `Issue ${issueNumber}`,
          });
        });
        return new Response(JSON.stringify({
          data: {
            issues: {
              nodes,
              pageInfo: { hasNextPage: pageNumber < 6, endCursor: String(pageNumber) },
            },
          },
        }), { status: 200 });
      },
    );
    expect(requestCount).toBe(5);
    expect(cursors).toEqual([null, "1", "2", "3", "4"]);
    expect(truncated.todos).toHaveLength(500);
    expect(truncated.warnings).toContain("linear_truncated");
  });

  it("keeps 401 distinct so the room can retain the last successful todo snapshot", async () => {
    await expect(syncLinear("bad", config, async () => new Response(null, { status: 401 }))).rejects.toBeInstanceOf(
      LinearUnauthorizedError,
    );
  });
});
