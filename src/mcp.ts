import {
  AGENT_TODO_SCHEMA,
  AGENT_TODOS_TOO_LARGE_MESSAGE,
  agentTodoBatchExceedsLimit,
  parseAgentTodos,
} from "../shared/agent-todos";

export const MCP_PROTOCOL_VERSIONS = ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"] as const;
export const MCP_INSTRUCTIONS =
  "Nudge reminder-room tools require Authorization: Bearer <agentKey>. Room creation and renewal are HTTP-only x402 operations; no paid tools are exposed.";

type ToolAnnotation = {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
};

type ToolDefinition = {
  name: string;
  title: string;
  description: string;
  inputSchema: {
    type: "object";
    additionalProperties: false;
    required: readonly string[];
    properties: Readonly<Record<string, unknown>>;
  };
  annotations: ToolAnnotation;
};

const roomIdProperty = {
  type: "string",
  minLength: 22,
  maxLength: 22,
  pattern: "^[A-Za-z0-9_-]{22}$",
};

export const MCP_TOOLS = [
  {
    name: "get_room",
    title: "Get room status",
    description: "Read room status, phone presence, ready todos, expiry and warnings.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["roomId"],
      properties: { roomId: roomIdProperty },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "sync_room",
    title: "Sync todos",
    description: "Recompute agent todos or sync the latest Linear issues into this room.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["roomId"],
      properties: { roomId: roomIdProperty },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: "set_todos",
    title: "Set agent todos",
    description: "Replace all agent-supplied todos in one composed bulk operation.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["roomId", "todos"],
      properties: {
        roomId: roomIdProperty,
        todos: { type: "array", maxItems: 500, items: AGENT_TODO_SCHEMA },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "send_nudge",
    title: "Send a nudge",
    description: "Send a reminder of up to 280 characters to this room's phones.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["roomId", "text"],
      properties: {
        roomId: roomIdProperty,
        text: { type: "string", minLength: 1, maxLength: 280 },
        todoId: { type: "string", maxLength: 200 },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: "get_log",
    title: "Get nudge log",
    description: "Read recent nudges, newest first; limit defaults to 10 and cannot exceed 25.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["roomId"],
      properties: {
        roomId: roomIdProperty,
        limit: { type: "integer", minimum: 1, maximum: 25, default: 10 },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "update_room",
    title: "Update room settings",
    description: "Update the room timezone or Linear settings, including detaching Linear.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["roomId"],
      properties: {
        roomId: roomIdProperty,
        timezone: { type: "string", minLength: 1, maxLength: 80 },
        linear: {
          type: ["object", "null"],
          additionalProperties: false,
          minProperties: 1,
          properties: {
            apiKey: { type: "string", minLength: 1, maxLength: 4096 },
            teamKey: { type: ["string", "null"], maxLength: 200 },
            projectId: { type: ["string", "null"], maxLength: 200 },
            label: { type: ["string", "null"], maxLength: 200 },
          },
        },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: "delete_room",
    title: "Delete room",
    description: "Delete the room and wipe all stored data and connections.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["roomId"],
      properties: { roomId: roomIdProperty },
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
] as const satisfies readonly ToolDefinition[];

export type McpToolName = typeof MCP_TOOLS[number]["name"];
export type McpToolArguments = Record<string, unknown>;
export type ToolInvocation = (name: McpToolName, args: McpToolArguments) => Promise<{ status: number; body: unknown }>;

type JsonRpcId = string | number | null;

export function isMcpToolName(value: string): value is McpToolName {
  return MCP_TOOLS.some((tool) => tool.name === value);
}

export function validateToolArguments(name: string, value: unknown): string | null {
  if (!isMcpToolName(name)) return `Unknown tool "${name}".`;
  if (!isRecord(value)) return "Tool arguments must be a JSON object.";
  const tool = MCP_TOOLS.find((item) => item.name === name);
  if (!tool) return `Unknown tool "${name}".`;
  const allowed = new Set(Object.keys(tool.inputSchema.properties));
  if (Object.keys(value).some((key) => !allowed.has(key))) return "Tool arguments contain an unsupported field.";
  if (typeof value.roomId !== "string" || !/^[A-Za-z0-9_-]{22}$/u.test(value.roomId)) {
    return "roomId must be a 22-character room identifier.";
  }
  if (name === "send_nudge") {
    if (typeof value.text !== "string" || value.text.length < 1 || value.text.length > 280) {
      return "text must contain between 1 and 280 characters.";
    }
    if (value.todoId !== undefined && (typeof value.todoId !== "string" || value.todoId.length > 200)) {
      return "todoId must be a string of at most 200 characters.";
    }
  }
  if (name === "get_log" && value.limit !== undefined &&
    (typeof value.limit !== "number" || !Number.isInteger(value.limit) || value.limit < 1 || value.limit > 25)) {
    return "limit must be an integer between 1 and 25.";
  }
  if (name === "set_todos") {
    if (agentTodoBatchExceedsLimit(value.todos)) return AGENT_TODOS_TOO_LARGE_MESSAGE;
    if (!parseAgentTodos(value.todos)) return "todos must be a valid array of at most 500 agent todos.";
  }
  if (name === "update_room") {
    if (value.timezone !== undefined && !validTimezone(value.timezone)) {
      return "timezone must be a valid IANA timezone.";
    }
    if (value.linear !== undefined) {
      if (value.linear !== null) {
        if (!isRecord(value.linear) || Object.keys(value.linear).length === 0) {
          return "linear must be null or a non-empty object.";
        }
        if (Object.keys(value.linear).some((key) => !["apiKey", "teamKey", "projectId", "label"].includes(key))) {
          return "linear contains an unsupported field.";
        }
        if (
          value.linear.apiKey !== undefined &&
          (typeof value.linear.apiKey !== "string" || value.linear.apiKey.length < 1 || value.linear.apiKey.length > 4096)
        ) {
          return "linear.apiKey must contain between 1 and 4096 characters.";
        }
        for (const key of ["teamKey", "projectId", "label"] as const) {
          const field = value.linear[key];
          if (field !== undefined && field !== null && (typeof field !== "string" || field.length > 200)) {
            return `linear.${key} must be a string of at most 200 characters or null.`;
          }
        }
      }
    }
    if (value.timezone === undefined && value.linear === undefined) {
      return "Provide timezone and/or linear settings to update.";
    }
  }
  return null;
}

export async function handleMcpRequest(request: Request, invoke: ToolInvocation): Promise<Response> {
  const requestedVersion = request.headers.get("MCP-Protocol-Version");
  const requestedMethodHeader = request.headers.get("Mcp-Method");
  const requestedNameHeader = request.headers.get("Mcp-Name");
  const fallbackVersion = MCP_PROTOCOL_VERSIONS[0];
  const contentLength = request.headers.get("Content-Length");
  if (contentLength && /^\d+$/u.test(contentLength) && Number(contentLength) > 1_048_576) {
    return jsonResponse(rpcError(null, -32600, "Request exceeds the 1 MiB limit."), 413, requestedVersion ?? fallbackVersion, requestedMethodHeader);
  }
  let bytes: Uint8Array | null;
  try {
    bytes = await readBodyWithLimit(request, 1_048_576);
  } catch {
    return jsonResponse(rpcError(null, -32700, "Could not read the JSON-RPC request body."), 200, requestedVersion ?? fallbackVersion, requestedMethodHeader);
  }
  if (!bytes) {
    return jsonResponse(rpcError(null, -32600, "Request exceeds the 1 MiB limit."), 413, requestedVersion ?? fallbackVersion, requestedMethodHeader);
  }
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  } catch {
    return jsonResponse(rpcError(null, -32700, "Request body must be valid JSON."), 200, requestedVersion ?? fallbackVersion, requestedMethodHeader);
  }
  if (!isRecord(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
    return jsonResponse(rpcError(null, -32600, "Request must be a JSON-RPC 2.0 object with a method."), 200, requestedVersion ?? fallbackVersion, requestedMethodHeader);
  }
  if (Object.keys(body).some((key) => !["jsonrpc", "id", "method", "params"].includes(key))) {
    return jsonResponse(rpcError(null, -32600, "JSON-RPC request contains an unsupported field."), 200, requestedVersion ?? fallbackVersion, body.method);
  }
  const method = body.method;
  const id = body.id;
  const hasId = Object.hasOwn(body, "id");
  if (hasId && !isJsonRpcId(id)) {
    return jsonResponse(rpcError(null, -32600, "Request id must be a string or number."), 200, requestedVersion ?? fallbackVersion, method);
  }
  const rpcId: JsonRpcId = hasId ? id as JsonRpcId : null;
  const rawParams = body.params === undefined ? {} : body.params;
  if (!isRecord(rawParams)) {
    return jsonResponse(rpcError(rpcId, -32602, "params must be a JSON object."), 200, requestedVersion ?? fallbackVersion, method);
  }
  if (rawParams._meta !== undefined && !isRecord(rawParams._meta)) {
    return jsonResponse(rpcError(rpcId, -32602, "params._meta must be an object."), 200, requestedVersion ?? fallbackVersion, method);
  }
  const params = { ...rawParams };
  delete params._meta;
  if (requestedMethodHeader && requestedMethodHeader !== method) {
    return jsonResponse(rpcError(rpcId, -32602, "Mcp-Method must match the JSON-RPC method."), 200, requestedVersion ?? fallbackVersion, method);
  }
  if (requestedNameHeader && method !== "tools/call") {
    return jsonResponse(rpcError(rpcId, -32602, "Mcp-Name is only valid for tools/call."), 200, requestedVersion ?? fallbackVersion, method);
  }
  if (requestedVersion && !isProtocolVersion(requestedVersion)) {
    return jsonResponse({
      jsonrpc: "2.0",
      id: rpcId,
      error: {
        code: -32022,
        message: "Unsupported protocol version",
        data: { supported: MCP_PROTOCOL_VERSIONS, requested: requestedVersion },
      },
    }, 200, fallbackVersion, method);
  }

  let protocolVersion = requestedVersion ?? fallbackVersion;
  if (method === "initialize") {
    const requestedInitializeVersion = params.protocolVersion;
    if (requestedInitializeVersion !== undefined) {
      if (!isProtocolVersion(requestedInitializeVersion)) {
        protocolVersion = fallbackVersion;
      } else if (requestedVersion && requestedVersion !== requestedInitializeVersion) {
        return jsonResponse(rpcError(rpcId, -32602, "MCP-Protocol-Version must match initialize.params.protocolVersion."), 200, protocolVersion, method);
      } else {
        protocolVersion = requestedInitializeVersion;
      }
    }
  }

  if (method === "notifications/initialized" && !hasId) {
    return emptyResponse(202, protocolVersion, method);
  }
  if (!hasId) {
    return emptyResponse(202, protocolVersion, method);
  }
  if (method === "initialize") {
    return jsonResponse({
      jsonrpc: "2.0",
      id: rpcId,
      result: {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "nudge", version: "1.0.0" },
        instructions: MCP_INSTRUCTIONS,
      },
    }, 200, protocolVersion, method);
  }
  if (method === "server/discover") {
    if (Object.keys(params).length > 0) {
      return jsonResponse(rpcError(rpcId, -32602, "server/discover does not accept parameters."), 200, protocolVersion, method);
    }
    return jsonResponse({
      jsonrpc: "2.0",
      id: rpcId,
      result: {
        resultType: "complete",
        supportedVersions: MCP_PROTOCOL_VERSIONS,
        capabilities: { tools: {} },
        _meta: {
          "io.modelcontextprotocol/serverInfo": { name: "nudge", version: "1.0.0" },
        },
        instructions: MCP_INSTRUCTIONS,
        ttlMs: 3_600_000,
        cacheScope: "public",
      },
    }, 200, protocolVersion, method);
  }
  if (method === "ping") {
    return jsonResponse({ jsonrpc: "2.0", id: rpcId, result: {} }, 200, protocolVersion, method);
  }
  if (method === "tools/list") {
    if (Object.keys(params).length > 0) {
      return jsonResponse(rpcError(rpcId, -32602, "tools/list does not accept parameters."), 200, protocolVersion, method);
    }
    return jsonResponse({
      jsonrpc: "2.0",
      id: rpcId,
      result: { resultType: "complete", tools: MCP_TOOLS, ttlMs: 3_600_000, cacheScope: "public" },
    }, 200, protocolVersion, method);
  }
  if (method === "tools/call") {
    if (
      Object.keys(params).some((key) => key !== "name" && key !== "arguments") ||
      typeof params.name !== "string" ||
      !isMcpToolName(params.name)
    ) {
      return jsonResponse(
        rpcError(rpcId, -32602, "Unknown tool or invalid tools/call parameters."),
        200,
        protocolVersion,
        method,
        typeof params.name === "string" ? params.name : undefined,
      );
    }
    const name = params.name;
    if (requestedNameHeader && requestedNameHeader !== name) {
      return jsonResponse(rpcError(rpcId, -32602, "Mcp-Name must match tools/call params.name."), 200, protocolVersion, method, name);
    }
    const args = params.arguments;
    const validation = validateToolArguments(name, args);
    if (validation) {
      return jsonResponse(rpcError(rpcId, -32602, validation), 200, protocolVersion, method, name);
    }
    let operation: { status: number; body: unknown };
    try {
      operation = await invoke(name, args as McpToolArguments);
    } catch {
      return jsonResponse(rpcError(rpcId, -32000, `Tool "${name}" failed. Retry or inspect the room status.`), 200, protocolVersion, method, name);
    }
    if (operation.status === 401 || operation.status === 403) {
      return jsonResponse(rpcError(rpcId, -32001, "Unauthorized. Supply a valid Authorization: Bearer <agentKey> header."), 200, protocolVersion, method, name);
    }
    if (operation.status === 404) {
      return jsonResponse(rpcError(rpcId, -32004, "Room not found."), 200, protocolVersion, method, name);
    }
    if (operation.status === 410) {
      return jsonResponse(rpcError(rpcId, -32010, "Room has expired. Renew it over the paid HTTP endpoint."), 200, protocolVersion, method, name);
    }
    if (operation.status === 429) {
      return jsonResponse(rpcError(rpcId, -32005, "Rate limit reached. Retry after a short delay."), 200, protocolVersion, method, name);
    }
    if (operation.status < 200 || operation.status >= 300) {
      const details = isRecord(operation.body) && typeof operation.body.error === "string" ? operation.body.error : "request_failed";
      const code = operation.status === 400 || operation.status === 422 ? -32602 : -32000;
      return jsonResponse(rpcError(rpcId, code, `Tool "${name}" failed: ${details}.`), 200, protocolVersion, method, name);
    }
    const result = {
      content: [{ type: "text", text: JSON.stringify(operation.body) }],
      structuredContent: operation.body,
      isError: false,
    };
    return jsonResponse({ jsonrpc: "2.0", id: rpcId, result }, 200, protocolVersion, method, name);
  }
  return jsonResponse(rpcError(rpcId, -32601, `Method "${method}" is not supported.`), 200, protocolVersion, method);
}

function jsonResponse(
  body: unknown,
  status: number,
  protocolVersion: string,
  method?: string | null,
  name?: string,
): Response {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  headers.set("MCP-Protocol-Version", protocolVersion);
  if (method && /^[A-Za-z0-9_./-]{1,100}$/u.test(method)) headers.set("Mcp-Method", method);
  if (name && /^[A-Za-z0-9_.-]{1,80}$/u.test(name)) headers.set("Mcp-Name", name);
  return new Response(JSON.stringify(body), { status, headers });
}

function emptyResponse(status: number, protocolVersion: string, method: string): Response {
  return new Response(null, {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "MCP-Protocol-Version": protocolVersion,
      "Mcp-Method": method,
    },
  });
}

function rpcError(id: JsonRpcId, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

async function readBodyWithLimit(request: Request, maxBytes: number): Promise<Uint8Array | null> {
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function isJsonRpcId(value: unknown): value is string | number {
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

function isProtocolVersion(value: unknown): value is typeof MCP_PROTOCOL_VERSIONS[number] {
  return typeof value === "string" && MCP_PROTOCOL_VERSIONS.some((version) => version === value);
}

function validTimezone(value: unknown): boolean {
  if (typeof value !== "string" || value.length < 1 || value.length > 80) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
