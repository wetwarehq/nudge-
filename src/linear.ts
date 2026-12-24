import { buildDag, type Todo } from "../shared/dag";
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
  team: { key: string };
  project?: { id: string } | null;
  labels: { nodes: Array<{ name: string }> };
};

const QUERY = `query NudgeIssues($after: String) {
  issues(first: 100, after: $after, filter: { state: { type: { nin: ["completed", "canceled"] } } }) {
    nodes {
      id identifier title url dueDate description
      state { type }
      parent { id }
      children { nodes { id state { type } } }
      relations { nodes { type relatedIssue { id state { type } } } }
      inverseRelations { nodes { type issue { id state { type } } } }
      team { key }
      project { id }
      labels { nodes { name } }
    }
    pageInfo { hasNextPage endCursor }
  }
}`;

function placeFromDescription(description: string | null | undefined): Todo["place"] {
  const match = description?.match(/📍\s*(-?\d{1,2}(?:\.\d+)?),\s*(-?\d{1,3}(?:\.\d+)?)(?:\s+(\d{1,5})\s*m)?/u);
  if (!match) return undefined;
  const lat = Number(match[1]);
  const lng = Number(match[2]);
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return undefined;
  return { lat, lng, ...(match[3] ? { radiusM: Number(match[3]) } : {}) };
}

function matchesFilters(issue: LinearIssue, config: LinearConfig): boolean {
  if (config.teamKey && issue.team.key !== config.teamKey) return false;
  if (config.projectId && issue.project?.id !== config.projectId) return false;
  if (config.label && !issue.labels.nodes.some((label) => label.name.toLowerCase() === config.label!.toLowerCase())) {
    return false;
  }
  return true;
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
  let after: string | null = null;
  do {
    const response = await fetcher("https://api.linear.app/graphql", {
      method: "POST",
      headers: { Authorization: apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({ query: QUERY, variables: { after } }),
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
    issues.push(...(page.nodes ?? []).filter((issue) => !["completed", "canceled"].includes(issue.state.type)));
    if (issues.length >= 500 || !page.pageInfo?.hasNextPage) break;
    after = page.pageInfo.endCursor;
  } while (after);

  const selected = issues.filter((issue) => matchesFilters(issue, config));
  const selectedIds = new Set(selected.map((issue) => issue.id));
  const todos: Todo[] = selected.map((issue) => {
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
  return { todos: dag.todos, warnings: dag.warnings };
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
