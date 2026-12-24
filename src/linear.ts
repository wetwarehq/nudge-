import { buildDag, type Todo } from "../shared/dag";
import { NUDGE_USER_AGENT } from "./http";
import type { LinearConfig, RoomRecord } from "./model";

type LinearIssue = {
  id: string;
  identifier: string;
  title: string;
  url: string;
  dueDate?: string | null;
  description?: string | null;
  state: { type: string };
  parent?: { id: string } | null;
  children: { nodes: Array<{ id: string; state: { type: string } }> };
  relations: { nodes: Array<{ type: string; relatedIssue: { id: string; state: { type: string } } }> };
  inverseRelations: { nodes: Array<{ type: string; issue: { id: string; state: { type: string } } }> };
};

function queryFor(config: LinearConfig): string {
  const variables = ["$after: String"];
  const filters = ['state: { type: { nin: ["completed", "canceled"] } }'];
  if (config.teamKey) {
    variables.push("$teamKey: String!");
    filters.push("team: { key: { eq: $teamKey } }");
  }
  if (config.projectId) {
    variables.push("$projectId: ID!");
    filters.push("project: { id: { eq: $projectId } }");
  }
  if (config.label) {
    variables.push("$label: String!");
    filters.push("labels: { name: { eqIgnoreCase: $label } }");
  }
  return `query NudgeIssues(${variables.join(", ")}) {
  issues(first: 100, after: $after, filter: { ${filters.join(", ")} }) {
    nodes {
      id identifier title url dueDate description
      state { type }
      parent { id }
      children { nodes { id state { type } } }
      relations { nodes { type relatedIssue { id state { type } } } }
      inverseRelations { nodes { type issue { id state { type } } } }
    }
    pageInfo { hasNextPage endCursor }
  }
}`;
}

function placeFromDescription(description: string | null | undefined): Todo["place"] {
  const match = description?.match(/📍\s*(-?\d{1,2}(?:\.\d+)?),\s*(-?\d{1,3}(?:\.\d+)?)(?:\s+(\d{1,5})\s*m)?/u);
  if (!match) return undefined;
  const lat = Number(match[1]);
  const lng = Number(match[2]);
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return undefined;
  return { lat, lng, ...(match[3] ? { radiusM: Number(match[3]) } : {}) };
}

function isDoneState(type: string): boolean {
  return ["completed", "canceled"].includes(type.toLowerCase());
}

export async function syncLinear(
  apiKey: string,
  config: LinearConfig,
  fetcher: typeof fetch = fetch,
): Promise<{ todos: Todo[]; warnings: string[] }> {
  const issues: LinearIssue[] = [];
  const query = queryFor(config);
  let after: string | null = null;
  let truncated = false;
  do {
    const variables = {
      after,
      ...(config.teamKey ? { teamKey: config.teamKey } : {}),
      ...(config.projectId ? { projectId: config.projectId } : {}),
      ...(config.label ? { label: config.label } : {}),
    };
    const response = await fetcher("https://api.linear.app/graphql", {
      method: "POST",
      headers: {
        Authorization: apiKey,
        "Content-Type": "application/json",
        "User-Agent": NUDGE_USER_AGENT,
      },
      body: JSON.stringify({ query, variables }),
    });
    if (response.status === 401) throw new LinearUnauthorizedError();
    if (!response.ok) throw new Error(`linear_http_${response.status}`);
    const payload = (await response.json()) as {
      errors?: Array<{ message: string }>;
      data?: { issues?: { nodes?: LinearIssue[]; pageInfo?: { hasNextPage: boolean; endCursor: string | null } } };
    };
    if (payload.errors?.length) throw new Error("linear_graphql_error");
    const page = payload.data?.issues;
    if (!page) throw new Error("linear_invalid_response");
    const nodes = (page.nodes ?? []).filter((issue) => !isDoneState(issue.state.type));
    const remaining = 500 - issues.length;
    issues.push(...nodes.slice(0, remaining));
    if (nodes.length > remaining || (issues.length >= 500 && page.pageInfo?.hasNextPage)) truncated = true;
    if (issues.length >= 500 || !page.pageInfo?.hasNextPage) break;
    after = page.pageInfo.endCursor;
  } while (after);

  const selectedIds = new Set(issues.map((issue) => issue.id));
  const todos: Todo[] = issues.map((issue) => {
    const dependencies = new Set<string>();
    for (const relation of issue.inverseRelations.nodes) {
      if (relation.type.toLowerCase() === "blocks") {
        if (selectedIds.has(relation.issue.id)) {
          dependencies.add(relation.issue.id);
        } else if (!isDoneState(relation.issue.state.type)) {
          dependencies.add(`external:${relation.issue.id}`);
        }
      }
    }
    for (const child of issue.children.nodes) {
      if (selectedIds.has(child.id)) {
        dependencies.add(child.id);
      } else if (!isDoneState(child.state.type)) {
        dependencies.add(`external:${child.id}`);
      }
    }
    return {
      id: issue.id,
      identifier: issue.identifier,
      title: issue.title.slice(0, 500),
      url: issue.url,
      ...(issue.dueDate ? { dueDate: issue.dueDate } : {}),
      ...(placeFromDescription(issue.description) ? { place: placeFromDescription(issue.description) } : {}),
      dependsOn: [...dependencies],
      done: false,
    };
  });
  const dag = buildDag(todos);
  return {
    todos: dag.todos,
    warnings: [...dag.warnings, ...(truncated ? ["linear_truncated"] : [])],
  };
}

export class LinearUnauthorizedError extends Error {
  constructor() {
    super("linear_unauthorized");
    this.name = "LinearUnauthorizedError";
  }
}

export function linearConfigForRoom(room: RoomRecord): LinearConfig {
  return room.linear;
}
