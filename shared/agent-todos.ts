import type { Todo } from "./dag";

export type AgentTodoInput = {
  id: string;
  title: string;
  url?: string;
  dueDate?: string;
  place?: { lat: number; lng: number; radiusM?: number };
  dependsOn?: string[];
  done?: boolean;
};

export const AGENT_TODO_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["id", "title"],
  properties: {
    id: { type: "string", minLength: 1, maxLength: 64, pattern: "^[A-Za-z0-9._:-]+$" },
    title: { type: "string", minLength: 1, maxLength: 200 },
    url: { type: "string", format: "uri", pattern: "^https://", maxLength: 2048 },
    dueDate: { type: "string", format: "date", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
    place: {
      type: "object",
      additionalProperties: false,
      required: ["lat", "lng"],
      properties: {
        lat: { type: "number", minimum: -90, maximum: 90 },
        lng: { type: "number", minimum: -180, maximum: 180 },
        radiusM: { type: "number", minimum: 10, maximum: 50000 },
      },
    },
    dependsOn: {
      type: "array",
      maxItems: 20,
      items: { type: "string", minLength: 1, maxLength: 64, pattern: "^[A-Za-z0-9._:-]+$" },
    },
    done: { type: "boolean" },
  },
} as const;

const agentIdPattern = /^[A-Za-z0-9._:-]{1,64}$/u;
export const AGENT_TODOS_MAX_BYTES = 512 * 1024;
export const AGENT_TODOS_TOO_LARGE_MESSAGE =
  "todos exceed 524288 bytes when JSON-serialized; send fewer or shorter todos";

export function agentTodoBatchExceedsLimit(value: unknown): boolean {
  if (!Array.isArray(value) || value.length > 500) return false;
  try {
    const serialized = JSON.stringify(value);
    return serialized !== undefined && new TextEncoder().encode(serialized).byteLength > AGENT_TODOS_MAX_BYTES;
  } catch {
    return false;
  }
}

export function parseAgentTodos(value: unknown): AgentTodoInput[] | null {
  if (!Array.isArray(value) || value.length > 500) return null;
  if (agentTodoBatchExceedsLimit(value)) return null;
  const ids = new Set<string>();
  const todos: AgentTodoInput[] = [];
  for (const item of value) {
    if (!isRecord(item) || Object.keys(item).some((key) =>
      !["id", "title", "url", "dueDate", "place", "dependsOn", "done"].includes(key)
    )) return null;
    if (
      typeof item.id !== "string" ||
      !agentIdPattern.test(item.id) ||
      ids.has(item.id) ||
      typeof item.title !== "string" ||
      item.title.length < 1 ||
      item.title.length > 200
    ) return null;
    ids.add(item.id);
    const todo: AgentTodoInput = { id: item.id, title: item.title };
    if (item.url !== undefined) {
      if (
        typeof item.url !== "string" ||
        item.url.length > 2048 ||
        !isHttpsUrl(item.url)
      ) return null;
      todo.url = item.url;
    }
    if (item.dueDate !== undefined) {
      if (typeof item.dueDate !== "string" || !validDueDate(item.dueDate)) return null;
      todo.dueDate = item.dueDate;
    }
    if (item.place !== undefined) {
      if (!isRecord(item.place) || Object.keys(item.place).some((key) => !["lat", "lng", "radiusM"].includes(key))) {
        return null;
      }
      const { lat, lng, radiusM } = item.place;
      if (
        typeof lat !== "number" || !Number.isFinite(lat) || lat < -90 || lat > 90 ||
        typeof lng !== "number" || !Number.isFinite(lng) || lng < -180 || lng > 180 ||
        (radiusM !== undefined &&
          (typeof radiusM !== "number" || !Number.isFinite(radiusM) || radiusM < 10 || radiusM > 50_000))
      ) return null;
      todo.place = { lat, lng, ...(radiusM !== undefined ? { radiusM } : {}) };
    }
    if (item.dependsOn !== undefined) {
      if (
        !Array.isArray(item.dependsOn) ||
        item.dependsOn.length > 20 ||
        item.dependsOn.some((dependency) => typeof dependency !== "string" || !agentIdPattern.test(dependency))
      ) return null;
      todo.dependsOn = [...item.dependsOn] as string[];
    }
    if (item.done !== undefined) {
      if (typeof item.done !== "boolean") return null;
      todo.done = item.done;
    }
    todos.push(todo);
  }
  return todos;
}

export function normalizeAgentTodos(todos: AgentTodoInput[], roomId: string): Todo[] {
  return todos.map((todo) => ({
    id: `agent:${todo.id}`,
    identifier: todo.id,
    title: todo.title,
    url: todo.url ?? `https://getwetware.xyz/nudge/r/${roomId}`,
    ...(todo.dueDate ? { dueDate: todo.dueDate } : {}),
    ...(todo.place ? { place: todo.place } : {}),
    dependsOn: (todo.dependsOn ?? []).map((dependency) => `agent:${dependency}`),
    done: todo.done ?? false,
  }));
}

function validDueDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
