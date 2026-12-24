import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeAgentTodos, type AgentTodoInput } from "../shared/agent-todos";
import app from "../src/index";
import { buildRoomRegistration } from "../src/create-room";
import { encodeBase64Url } from "../src/crypto";

const bindings = env as unknown as Env;
const origin = "https://getwetware.xyz";

async function call(path: string, init?: RequestInit, runtimeEnv: Env = bindings): Promise<Response> {
  return await app.fetch(new Request(`${origin}${path}`, init), runtimeEnv);
}

async function addRoom(now = Date.now()) {
  const registration = await buildRoomRegistration(
    bindings,
    {
      name: "Test room",
      timezone: "UTC",
      linear: { apiKey: "lin_test_key" },
    },
    now,
  );
  const stub = bindings.ROOM.get(bindings.ROOM.idFromName(registration.room.id));
  const response = await stub.fetch(new Request("https://room/init", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(registration.room),
  }));
  expect(response.status).toBe(200);
  return { registration, stub };
}

async function addAgentRoom(todos: AgentTodoInput[] = []) {
  const registration = await buildRoomRegistration(bindings, {
    name: "Agent todo room",
    timezone: "UTC",
  });
  const stub = bindings.ROOM.get(bindings.ROOM.idFromName(registration.room.id));
  const response = await stub.fetch(new Request("https://room/init", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      room: registration.room,
      agentTodos: normalizeAgentTodos(todos, registration.room.id),
    }),
  }));
  expect(response.status).toBe(200);
  return { registration, stub };
}

function json(body: unknown): RequestInit {
  return {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

function oversizedAgentTodoBatch() {
  return Array.from({ length: 500 }, (_, index) => ({
    id: `task-${index}`,
    title: "Task",
    url: `https://example.com/${"a".repeat(1200)}`,
  }));
}

function linearIssueNode() {
  return {
    id: "issue-1",
    identifier: "ENG-1",
    title: "Linear issue",
    url: "https://linear.app/acme/issue/ENG-1",
    dueDate: null,
    description: null,
    state: { type: "started" },
    parent: null,
    children: { nodes: [] },
    relations: { nodes: [] },
    inverseRelations: { nodes: [] },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Nudge Worker routes", () => {
  it("serves the minimal landing, contract, phone shell, manifest and generated scripts", async () => {
    const { registration } = await addRoom();
    const landing = await call("/nudge", {
      headers: { Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" },
    });
    expect(landing.status).toBe(200);
    expect(await landing.text()).toContain("A quiet reminder room");
    expect(landing.headers.get("Vary")).toBe("Accept");
    expect(landing.headers.get("Referrer-Policy")).toBe("no-referrer");

    const index = await call("/nudge", { headers: { Accept: "application/json" } });
    expect(index.headers.get("Content-Type")).toContain("application/json");
    expect(index.headers.get("Vary")).toBe("Accept");
    const indexData = await index.json() as { routes: Array<{ method: string; path: string }> };
    expect(indexData).toMatchObject({
      name: "Nudge",
      docs: "/nudge/llms.txt",
      openapi: "/nudge/openapi.json",
      x402: "/nudge/.well-known/x402",
      mcp: "/nudge/mcp",
    });
    expect(indexData.routes).toContainEqual({ method: "POST", path: "/nudge/mcp", auth: "bearer for tools/call" });
    expect(indexData.routes).toContainEqual({ method: "GET", path: "/nudge/r/{id}" });

    for (const accept of [undefined, "*/*", "text/markdown", "text/plain"]) {
      const response = await call("/nudge", accept ? { headers: { Accept: accept } } : undefined);
      expect(response.headers.get("Content-Type")).toContain("text/markdown");
      expect(response.headers.get("Vary")).toBe("Accept");
      expect(await response.text()).toContain("# Nudge");
    }
    const markdownPreferred = await call("/nudge", {
      headers: { Accept: "text/markdown, application/json;q=0.5" },
    });
    expect(markdownPreferred.headers.get("Content-Type")).toContain("text/markdown");
    const jsonPreferred = await call("/nudge", {
      headers: { Accept: "text/markdown;q=0.5, application/json;q=0.8" },
    });
    expect(jsonPreferred.headers.get("Content-Type")).toContain("application/json");

    const contract = await call("/nudge/llms.txt");
    expect(contract.headers.get("Content-Type")).toContain("text/markdown");
    const LLMS = await contract.text();
    expect(LLMS.length).toBeLessThanOrEqual(4_400);
    expect(LLMS).toContain("Linear");
    expect(LLMS).toContain("WebRTC data channels carry presence only");
    expect(LLMS).toContain("/nudge/openapi.json");
    expect(LLMS).toContain("/nudge/mcp");
    expect(LLMS).toContain("524288 UTF-8 bytes");
    expect(LLMS.split(/\s+/u).filter(Boolean).length).toBeLessThan(1_100);

    const shell = await call(`/nudge/r/${registration.room.id}`);
    expect(shell.status).toBe(200);
    const html = await shell.text();
    expect(html).toContain(`href="/nudge/manifest.webmanifest?r=${registration.room.id}"`);
    expect(html).not.toContain("joinToken");

    const manifest = await call(`/nudge/manifest.webmanifest?r=${registration.room.id}`);
    expect((await manifest.json() as { start_url: string }).start_url).toBe(`/nudge/r/${registration.room.id}`);
    expect((await call("/nudge/app.js")).status).toBe(200);
    expect((await call("/nudge/sw.js")).status).toBe(200);
  });

  it("documents every registered non-asset route with unique OpenAPI operation IDs", async () => {
    const response = await call("/nudge/openapi.json");
    expect(response.status).toBe(200);
    type SchemaNode = {
      description?: string;
      additionalProperties?: boolean;
      const?: number;
      $ref?: string;
      oneOf?: unknown[];
      anyOf?: Array<{ $ref?: string }>;
      required?: string[];
      pattern?: string;
      enum?: string[];
      type?: string;
      properties?: Record<string, SchemaNode>;
    };
    const spec = await response.json() as {
      openapi: string;
      paths: Record<string, Record<string, {
        operationId?: string;
        responses?: Record<string, unknown>;
        requestBody?: { content?: Record<string, { schema?: SchemaNode }> };
      }>>;
      components: {
        schemas: Record<string, SchemaNode>;
      };
    };
    expect(spec.openapi).toBe("3.1.0");
    const excludedAssets = new Set([
      "/nudge/manifest.webmanifest",
      "/nudge/icon.svg",
      "/nudge/sw.js",
      "/nudge/app.js",
    ]);
    for (const route of app.routes) {
      if (!route.path.startsWith("/nudge") || excludedAssets.has(route.path)) continue;
      const path = route.path.replace(/:([^/]+)/gu, "{$1}");
      const method = route.method.toLowerCase();
      expect(spec.paths[path]?.[method], `${route.method} ${route.path}`).toBeDefined();
    }
    const methods = new Set(["get", "post", "put", "patch", "delete", "head", "options", "trace"]);
    const operationIds = Object.values(spec.paths).flatMap((path) =>
      Object.entries(path)
        .filter(([method, operation]) => methods.has(method) && typeof operation.operationId === "string")
        .map(([, operation]) => operation.operationId),
    );
    expect(new Set(operationIds).size).toBe(operationIds.length);
    const toolSchema = spec.paths["/nudge/tools/{name}"]?.post;
    expect(toolSchema).toBeDefined();
    const toolArguments = spec.components.schemas.McpRequest?.properties?.params?.properties?.arguments;
    expect(toolArguments?.oneOf).toBeUndefined();
    expect(toolArguments?.anyOf?.length).toBe(7);
    expect(spec.components.schemas.McpRequest?.properties?.method?.enum).toContain("server/discover");
    expect(spec.components.schemas.McpRequest?.properties?.method?.enum).toContain("ping");
    expect(spec.components.schemas.McpRequest?.properties?.params?.properties?._meta?.type).toBe("object");
    expect(spec.components.schemas.CreateRoomRequest?.required).toEqual(["timezone"]);
    expect(spec.components.schemas.CreateRoomRequest?.properties?.todos?.$ref).toBe("#/components/schemas/AgentTodos");
    expect(spec.components.schemas.CreateRoomRequest?.properties?.todos?.description).toContain("524288");
    expect(spec.components.schemas.ReplaceAgentTodosRequest?.properties?.todos?.description).toContain("524288");
    expect(spec.components.schemas.McpSetTodosArguments?.properties?.todos?.description).toContain("524288");
    expect(spec.components.schemas.ErrorResponse?.properties?.limitBytes?.const).toBe(524288);
    expect(spec.components.schemas.AgentTodo?.additionalProperties).toBe(false);
    expect(spec.components.schemas.UpdateRoomRequest?.properties?.linear?.type).toEqual(["object", "null"]);
    for (const reference of toolArguments?.anyOf ?? []) {
      const schemaName = reference.$ref?.split("/").pop();
      const argumentSchema = schemaName ? spec.components.schemas[schemaName] : undefined;
      expect(argumentSchema?.required).toContain("roomId");
      expect(argumentSchema?.properties?.roomId?.pattern).toBe("^[A-Za-z0-9_-]{22}$");
      expect(argumentSchema?.additionalProperties).toBe(false);
    }
    const httpToolRequest = toolSchema?.requestBody?.content?.["application/json"]?.schema;
    expect(httpToolRequest?.oneOf).toBeUndefined();
    expect(httpToolRequest?.anyOf).toHaveLength(7);
    const sendNudgePath = spec.paths["/nudge/tools/send_nudge"]?.post;
    const sendNudgeRequest = sendNudgePath?.requestBody?.content?.["application/json"]?.schema;
    expect(sendNudgePath?.operationId).toBe("callNudgeSendNudge");
    expect(sendNudgeRequest?.$ref).toBe("#/components/schemas/McpSendNudgeArguments");
    expect(spec.components.schemas.McpSendNudgeArguments?.required).toEqual(["roomId", "text"]);
    expect(sendNudgePath?.responses).toHaveProperty("201");
    expect(sendNudgePath?.responses).not.toHaveProperty("200");
    expect(spec.paths["/nudge/tools/{name}"]?.post?.responses).toHaveProperty("200");
    expect(spec.paths["/nudge/tools/{name}"]?.post?.responses).toHaveProperty("201");
    expect(spec.paths["/nudge/rooms/{id}/nudge"]?.post?.responses).toHaveProperty("201");
  });

  it("lists stateless MCP tools with strict schemas and negotiates protocol versions", async () => {
    const listed = await call("/nudge/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "MCP-Protocol-Version": "2025-11-25",
        "Mcp-Method": "tools/list",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(listed.headers.get("Content-Type")).toContain("application/json");
    expect(listed.headers.get("MCP-Protocol-Version")).toBe("2025-11-25");
    expect(listed.headers.get("Mcp-Method")).toBe("tools/list");
    expect(listed.headers.get("Mcp-Session-Id")).toBeNull();
    const listResult = (await listed.json() as { result: { resultType: string; ttlMs: number; cacheScope: string; tools: Array<{ name: string; inputSchema: { additionalProperties: boolean; required: string[] }; annotations: Record<string, boolean> }> } }).result;
    expect(listResult).toMatchObject({ resultType: "complete", ttlMs: 3_600_000, cacheScope: "public" });
    const tools = listResult.tools;
    expect(tools.map(({ name }) => name)).toEqual([
      "get_room", "sync_room", "set_todos", "send_nudge", "get_log", "update_room", "delete_room",
    ]);
    for (const tool of tools) {
      expect(tool.inputSchema.additionalProperties).toBe(false);
      expect(tool.inputSchema.required).toContain("roomId");
    }
    expect(tools.some(({ name }) => name === "create_room" || name === "renew_room")).toBe(false);
    expect(tools.find(({ name }) => name === "delete_room")?.annotations.destructiveHint).toBe(true);
    expect(tools.find(({ name }) => name === "set_todos")?.annotations).toMatchObject({
      readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false,
    });

    const initialized = await call("/nudge/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
      }),
    });
    expect(initialized.headers.get("MCP-Protocol-Version")).toBe("2025-06-18");
    expect((await initialized.json() as { result: { instructions: string } }).result.instructions).toContain("HTTP-only x402");
  });

  it("calls MCP tools through agent handlers with bearer auth and JSON-RPC errors", async () => {
    const { registration } = await addRoom();
    const headers = { "Content-Type": "application/json", "Mcp-Method": "tools/call", "Mcp-Name": "get_room" };
    const request = {
      jsonrpc: "2.0",
      id: "call-1",
      method: "tools/call",
      params: { name: "get_room", arguments: { roomId: registration.room.id } },
    };
    const unauthorized = await call("/nudge/mcp", { method: "POST", headers, body: JSON.stringify(request) });
    expect(unauthorized.headers.get("Mcp-Method")).toBe("tools/call");
    expect(unauthorized.headers.get("Mcp-Name")).toBe("get_room");
    expect((await unauthorized.json() as { error: { code: number } }).error.code).toBe(-32001);

    const success = await call("/nudge/mcp", {
      method: "POST",
      headers: { ...headers, Authorization: `Bearer ${registration.agentKey}` },
      body: JSON.stringify(request),
    });
    const result = await success.json() as { result: { structuredContent: { room: { id: string } } } };
    expect(result.result.structuredContent.room.id).toBe(registration.room.id);

    const setTodos = await call("/nudge/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Mcp-Method": "tools/call",
        "Mcp-Name": "set_todos",
        Authorization: `Bearer ${registration.agentKey}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "set_todos",
          arguments: { roomId: registration.room.id, todos: [{ id: "mcp-task", title: "MCP task" }] },
        },
      }),
    });
    const todosResult = await setTodos.json() as { result: { structuredContent: { todosCount: number } } };
    expect(todosResult.result.structuredContent.todosCount).toBe(1);

    const unknown = await call("/nudge/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "missing_tool", arguments: {} },
      }),
    });
    expect((await unknown.json() as { error: { code: number; message: string } }).error).toMatchObject({
      code: -32602,
      message: expect.stringContaining("Unknown tool"),
    });
    const invalid = await call("/nudge/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 4, method: "tools/call",
        params: { name: "get_room", arguments: { roomId: registration.room.id, extra: true } },
      }),
    });
    expect((await invalid.json() as { error: { code: number } }).error.code).toBe(-32602);
  });

  it("provides the HTTP tools bridge and rejects GET on MCP and individual tools", async () => {
    const { registration } = await addRoom();
    const listed = await call("/nudge/tools");
    expect((await listed.json() as { tools: unknown[] }).tools).toHaveLength(7);

    const fetchSpy = vi.spyOn(app, "fetch");
    const callerIp = "198.51.100.23";
    const called = await call("/nudge/tools/get_room", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${registration.agentKey}`,
        "Content-Type": "application/json",
        "CF-Connecting-IP": callerIp,
      },
      body: JSON.stringify({ roomId: registration.room.id }),
    });
    expect(called.headers.get("Mcp-Method")).toBe("tools/call");
    expect(called.headers.get("Mcp-Name")).toBe("get_room");
    expect((await called.json() as { room: { id: string } }).room.id).toBe(registration.room.id);
    const internalRequest = fetchSpy.mock.calls
      .map(([request]) => request)
      .find((request) => request instanceof Request &&
        new URL(request.url).pathname === `/nudge/rooms/${registration.room.id}`);
    expect(internalRequest?.headers.get("CF-Connecting-IP")).toBe(callerIp);

    const setTodos = await call("/nudge/tools/set_todos", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${registration.agentKey}`,
        "Content-Type": "application/json",
        "Mcp-Name": "set_todos",
      },
      body: JSON.stringify({ roomId: registration.room.id, todos: [{ id: "http-task", title: "HTTP task" }] }),
    });
    expect(setTodos.status).toBe(200);
    expect(await setTodos.json()).toMatchObject({ todosCount: 1 });
    const oversizedTool = await call("/nudge/tools/set_todos", {
      method: "POST",
      headers: { Authorization: `Bearer ${registration.agentKey}`, "Content-Type": "application/json" },
      body: `${JSON.stringify({ roomId: registration.room.id, todos: [] })}${" ".repeat(1_048_577)}`,
    });
    expect(oversizedTool.status).toBe(413);
    expect(await oversizedTool.json()).toEqual({ error: "body_too_large" });

    for (const path of ["/nudge/mcp", "/nudge/tools/get_room"]) {
      const response = await call(path, { method: "GET" });
      expect(response.status).toBe(405);
      expect(response.headers.get("Allow")).toContain("POST");
    }
    const head = await call("/nudge/mcp", { method: "HEAD" });
    expect(head.status).toBe(405);
    expect(head.headers.get("Allow")).toContain("POST");
  });

  it("keys tool rate limits by caller IP and MCP tool name", async () => {
    const { registration } = await addAgentRoom();
    const callerIp = "198.51.100.24";
    const keys: string[] = [];
    const runtimeEnv = {
      ...bindings,
      LIMITER: {
        limit: async ({ key }: { key: string }) => {
          keys.push(key);
          return { success: true };
        },
      },
    } as unknown as Env;
    for (const name of ["get_room", "sync_room"]) {
      const response = await call("/nudge/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${registration.agentKey}`,
          "Content-Type": "application/json",
          "CF-Connecting-IP": callerIp,
          "Mcp-Method": "tools/call",
          "Mcp-Name": name,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: name,
          method: "tools/call",
          params: { name, arguments: { roomId: registration.room.id } },
        }),
      }, runtimeEnv);
      expect(response.status).toBe(200);
    }
    expect(keys.filter((key) => key.startsWith(`agent-mcp:${callerIp}:`))).toEqual([
      `agent-mcp:${callerIp}:get_room`,
      `agent-mcp:${callerIp}:sync_room`,
    ]);
    expect(keys).toContain(`agent-status:${callerIp}`);
    expect(keys).toContain(`agent-sync:${callerIp}`);
  });

  it("answers discovery HEAD requests without a body and preserves GET headers", async () => {
    const routes = [
      ["/nudge", { Accept: "text/html" }],
      ["/nudge/llms.txt", {}],
      ["/nudge/openapi.json", {}],
      ["/nudge/.well-known/x402", {}],
    ] as const;
    for (const [path, headers] of routes) {
      const get = await call(path, { headers });
      const head = await call(path, { method: "HEAD", headers });
      expect(head.status).toBe(200);
      expect(await head.text()).toBe("");
      get.headers.forEach((value, name) => {
        expect(head.headers.get(name)).toBe(value);
      });
    }
  });

  it("aliases x402 discovery and returns JSON 404 for unknown well-known paths", async () => {
    const canonical = await call("/nudge/.well-known/x402");
    const alias = await call("/nudge/.well-known/x402.json");
    expect(await alias.json()).toEqual(await canonical.json());
    const unknown = await call("/nudge/.well-known/unknown");
    expect(unknown.status).toBe(404);
    expect(unknown.headers.get("Content-Type")).toContain("application/json");
    expect(await unknown.json()).toEqual({ error: "not_found" });
  });

  it("applies route-aware CORS, method, Link and security headers without phone CORS", async () => {
    const options = await call("/nudge/rooms", {
      method: "OPTIONS",
      headers: { "Access-Control-Request-Method": "POST" },
    });
    expect(options.status).toBe(204);
    expect(options.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(options.headers.get("Access-Control-Allow-Methods")).toBe("POST, OPTIONS");
    expect(options.headers.get("Access-Control-Allow-Headers")).toBe(
      "Authorization, Content-Type, Accept, PAYMENT-SIGNATURE, X-PAYMENT, Idempotency-Key, MCP-Protocol-Version, Mcp-Method, Mcp-Name",
    );
    expect(options.headers.get("Access-Control-Expose-Headers")).toBe(
      "PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE, Link",
    );
    const mcpOptions = await call("/nudge/mcp", { method: "OPTIONS" });
    expect(mcpOptions.status).toBe(204);
    expect(mcpOptions.headers.get("Access-Control-Allow-Methods")).toBe("POST, OPTIONS");

    const wrongMethod = await call("/nudge/rooms", { method: "GET" });
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get("Allow")).toBe("POST, OPTIONS");
    expect(await wrongMethod.json()).toEqual({ error: "method_not_allowed" });
    expect(wrongMethod.headers.get("Access-Control-Allow-Origin")).toBe("*");

    const room = await addRoom();
    const agent = await call(`/nudge/rooms/${room.registration.room.id}`);
    expect(agent.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(agent.headers.get("Access-Control-Expose-Headers")).toBe(
      "PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE, Link",
    );
    expect(agent.headers.get("Link")).toBe(
      '</nudge/openapi.json>; rel="service-desc", </nudge/llms.txt>; rel="describedby", </nudge/.well-known/x402>; rel="payment"',
    );
    expect(agent.headers.get("Strict-Transport-Security")).toBe("max-age=31536000");
    expect(agent.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(agent.headers.get("X-Content-Type-Options")).toBe("nosniff");

    const phoneApi = await call(`/nudge/r/${room.registration.room.id}/ice?k=${room.registration.joinToken}`);
    expect(phoneApi.headers.get("Access-Control-Allow-Origin")).toBeNull();
    const phoneShell = await call(`/nudge/r/${room.registration.room.id}`);
    expect(phoneShell.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(phoneShell.headers.get("Link")).toBeNull();
    expect(phoneShell.headers.get("Strict-Transport-Security")).toBe("max-age=31536000");
    const asset = await call("/nudge/app.js");
    expect(asset.headers.get("Link")).toBeNull();
  });

  it("returns closed 422 validation errors before x402 and no-stores payment responses", async () => {
    const invalid = await call("/nudge/rooms", json({
      name: "No charge",
      timezone: "Not/A_Timezone",
      linear: { apiKey: "lin_fake" },
    }));
    expect(invalid.status).toBe(422);
    expect(await invalid.json()).toEqual({ error: "invalid_timezone" });

    const malformed = await call("/nudge/rooms", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{",
    });
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toEqual({ error: "invalid_json" });

    const invalidLinear = await call("/nudge/rooms", json({
      timezone: "UTC",
      linear: { apiKey: "", unexpected: true },
    }));
    expect(invalidLinear.status).toBe(422);
    expect(await invalidLinear.json()).toEqual({ error: "invalid_linear" });
    const invalidTodos = await call("/nudge/rooms", json({
      timezone: "UTC",
      todos: [{ id: "walk", title: "Walk", extra: true }],
    }));
    expect(invalidTodos.status).toBe(422);
    expect(await invalidTodos.json()).toEqual({ error: "invalid_todos" });
    const oversizedTodos = await call("/nudge/rooms", json({
      timezone: "UTC",
      todos: oversizedAgentTodoBatch(),
    }));
    expect(oversizedTodos.status).toBe(422);
    expect(await oversizedTodos.json()).toEqual({
      error: "invalid_todos",
      message: "todos exceed 524288 bytes when JSON-serialized; send fewer or shorter todos",
      limitBytes: 524288,
    });
    const oversizedBody = `${JSON.stringify({ timezone: "UTC" })}${" ".repeat(1_048_577)}`;
    const oversizedCreate = await call("/nudge/rooms", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: oversizedBody,
    });
    expect(oversizedCreate.status).toBe(413);
    expect(await oversizedCreate.json()).toEqual({ error: "body_too_large" });

    const unpaid = await call("/nudge/rooms", json({
      name: "Test",
      timezone: "UTC",
      linear: { apiKey: "lin_fake" },
    }));
    expect(unpaid.status).toBe(402);
    expect(unpaid.headers.get("Cache-Control")).toBe("no-store");
    expect(unpaid.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(unpaid.headers.get("Access-Control-Expose-Headers")).toBe(
      "PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE, Link",
    );
    const paymentRequiredHeader = unpaid.headers.get("payment-required");
    expect(paymentRequiredHeader).toBeTruthy();
    const paymentRequired = JSON.parse(atob(paymentRequiredHeader ?? "")) as {
      accepts?: Array<{ network?: string }>;
    };
    expect(paymentRequired.accepts?.map((accept) => accept.network)).toEqual([
      bindings.EVM_NETWORK,
      bindings.SVM_NETWORK,
    ]);
    const manifest = await call("/nudge/.well-known/x402");
    const manifestData = await manifest.json() as {
      x402Version: number;
      resources: Array<{ price: string; networks: Array<{ network: string }> }>;
    };
    expect(manifestData.x402Version).toBe(2);
    expect(manifestData.resources[0]?.price).toBe("$0.25");
    expect(manifestData.resources[0]?.networks.map((network) => network.network)).toEqual([
      bindings.EVM_NETWORK,
      bindings.SVM_NETWORK,
    ]);
    expect(manifestData.resources).toHaveLength(2);
  });

  it("initializes agent-only rooms and rooms with neither todo source", async () => {
    const agentRoom = await addAgentRoom([{ id: "walk", title: "Take a walk" }]);
    const agentStatus = await agentRoom.stub.fetch("https://room/status");
    expect(await agentStatus.json()).toMatchObject({
      sources: { linear: false, agentTodos: 1 },
      todosCount: 1,
      ready: [{ id: "agent:walk", identifier: "walk", title: "Take a walk", url: `https://getwetware.xyz/nudge/r/${agentRoom.registration.room.id}` }],
    });

    const emptyRoom = await addAgentRoom();
    const emptyStatus = await emptyRoom.stub.fetch("https://room/status");
    expect(await emptyStatus.json()).toMatchObject({
      sources: { linear: false, agentTodos: 0 },
      todosCount: 0,
      ready: [],
    });
  });

  it("replaces strict agent todo lists with namespaced dependencies and readiness", async () => {
    const { registration } = await addAgentRoom();
    const path = `/nudge/rooms/${registration.room.id}/todos`;
    const headers = { Authorization: `Bearer ${registration.agentKey}`, "Content-Type": "application/json" };
    const blocked = await call(path, {
      method: "PUT",
      headers,
      body: JSON.stringify({ todos: [
        { id: "next", title: "Next", dependsOn: ["base"] },
        { id: "base", title: "Base" },
      ] }),
    });
    expect(blocked.status).toBe(200);
    expect(await blocked.json()).toMatchObject({
      todosCount: 2,
      ready: [{ id: "agent:base", identifier: "base" }],
      warnings: [],
    });

    const unknown = await call(path, {
      method: "PUT",
      headers,
      body: JSON.stringify({ todos: [{ id: "orphan", title: "Orphan", dependsOn: ["missing"] }] }),
    });
    expect(await unknown.json()).toMatchObject({
      todosCount: 1,
      ready: [{ id: "agent:orphan" }],
      warnings: ["unknown_dependency:orphan:agent:missing"],
    });

    for (const todos of [
      [{ id: "same", title: "One" }, { id: "same", title: "Two" }],
      Array.from({ length: 501 }, (_, index) => ({ id: `task-${index}`, title: "Task" })),
    ]) {
      const invalid = await call(path, { method: "PUT", headers, body: JSON.stringify({ todos }) });
      expect(invalid.status).toBe(422);
      expect(await invalid.json()).toEqual({ error: "invalid_todos" });
    }
    const oversizedBatch = await call(path, {
      method: "PUT",
      headers,
      body: JSON.stringify({ todos: oversizedAgentTodoBatch() }),
    });
    expect(oversizedBatch.status).toBe(422);
    expect(await oversizedBatch.json()).toEqual({
      error: "invalid_todos",
      message: "todos exceed 524288 bytes when JSON-serialized; send fewer or shorter todos",
      limitBytes: 524288,
    });
    const oversized = `${JSON.stringify({ todos: [] })}${" ".repeat(1_048_577)}`;
    const limited = await call(path, { method: "PUT", headers, body: oversized });
    expect(limited.status).toBe(413);
    expect(await limited.json()).toEqual({ error: "body_too_large" });
  });

  it("rejects missing and wrong agent keys, allows the correct bearer key, and returns 410 after expiry", async () => {
    const room = await addRoom();
    const path = `/nudge/rooms/${room.registration.room.id}`;
    expect((await call(path)).status).toBe(401);
    expect((await call(path, { headers: { Authorization: "Bearer wrong" } })).status).toBe(401);
    const valid = await call(path, { headers: { Authorization: `Bearer ${room.registration.agentKey}` } });
    expect(valid.status).toBe(200);
    expect((await valid.json() as { room: { name: string } }).room.name).toBe("Test room");

    const expired = await addRoom(Date.now() - 31 * 86_400_000);
    const expiredResponse = await call(`/nudge/rooms/${expired.registration.room.id}`, {
      headers: { Authorization: `Bearer ${expired.registration.agentKey}` },
    });
    expect(expiredResponse.status).toBe(410);
    expect((await call(`/nudge/r/${expired.registration.room.id}`)).status).toBe(410);
  });

  it("accepts public renewal without agent auth while unpaid renewal remains 402", async () => {
    const { registration, stub } = await addRoom(Date.now() - 31 * 86_400_000);
    const invalidBody = await call(`/nudge/rooms/${registration.room.id}/renew`, json({ days: 30 }));
    expect(invalidBody.status).toBe(422);
    expect(await invalidBody.json()).toEqual({ error: "invalid_body" });
    const malformed = await call(`/nudge/rooms/${registration.room.id}/renew`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{",
    });
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toEqual({ error: "invalid_json" });
    const response = await call(`/nudge/rooms/${registration.room.id}/renew`, { method: "POST" });
    expect(response.status).toBe(402);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const renewed = await stub.fetch(new Request("https://room/renew", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ days: 30 }),
    }));
    expect(renewed.status).toBe(200);
    expect((await renewed.json() as { expiresAt: number }).expiresAt).toBeGreaterThan(Date.now());
  });

  it("rejects invalid PATCH bodies before changing room settings", async () => {
    const { registration } = await addRoom();
    const path = `/nudge/rooms/${registration.room.id}`;
    const headers = { Authorization: `Bearer ${registration.agentKey}`, "Content-Type": "application/json" };
    const invalidTimezone = await call(path, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ timezone: "Not/A_Timezone" }),
    });
    expect(invalidTimezone.status).toBe(422);
    expect(await invalidTimezone.json()).toEqual({ error: "invalid_timezone" });

    const unknownField = await call(path, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ timezone: "UTC", unexpected: true }),
    });
    expect(unknownField.status).toBe(422);
    expect(await unknownField.json()).toEqual({ error: "invalid_body" });

    const malformed = await call(path, { method: "PATCH", headers, body: "{" });
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toEqual({ error: "invalid_json" });

    const status = await call(path, { headers: { Authorization: headers.Authorization } });
    expect((await status.json() as { room: { timezone: string } }).room.timezone).toBe("UTC");
  });

  it("detaches Linear and rejects attaching filters without an API key", async () => {
    const { registration, stub } = await addRoom();
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? new URL(input) : new URL(input instanceof URL ? input : input.url);
      if (url.hostname === "api.linear.app") {
        return new Response(JSON.stringify({
          data: { issues: { nodes: [linearIssueNode()], pageInfo: { hasNextPage: false, endCursor: null } } },
        }), { status: 200 });
      }
      return new Response(null, { status: 500 });
    });
    await stub.fetch(new Request("https://room/sync", { method: "POST" }));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const headers = { Authorization: `Bearer ${registration.agentKey}`, "Content-Type": "application/json" };
    const detached = await call(`/nudge/rooms/${registration.room.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ linear: null }),
    });
    expect(detached.status).toBe(200);
    expect(await detached.json()).toMatchObject({ sync: { source: "agent", todosCount: 0 } });
    const status = await call(`/nudge/rooms/${registration.room.id}`, { headers: { Authorization: headers.Authorization } });
    expect(await status.json()).toMatchObject({ sources: { linear: false, agentTodos: 0 }, todosCount: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const agentRoom = await addAgentRoom();
    const attach = await call(`/nudge/rooms/${agentRoom.registration.room.id}`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${agentRoom.registration.agentKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ linear: { teamKey: "ENG" } }),
    });
    expect(attach.status).toBe(422);
    expect(await attach.json()).toEqual({ error: "invalid_linear" });
  });

  it("limits a room to four phone registrations", async () => {
    const { registration } = await addRoom();
    const path = `/nudge/r/${registration.room.id}/push?k=${registration.joinToken}`;
    for (let index = 1; index <= 4; index += 1) {
      const saved = await call(path, json({
        phoneId: `phone_${index}`,
        subscription: { endpoint: "https://fcm.googleapis.com/fake", keys: { p256dh: "key", auth: "auth" } },
      }));
      expect(saved.status).toBe(200);
    }
    const fifth = await call(path, json({
      phoneId: "phone_5",
      subscription: { endpoint: "https://fcm.googleapis.com/fake", keys: { p256dh: "key", auth: "auth" } },
    }));
    expect(fifth.status).toBe(409);
  });

  it("stores and removes phone push subscriptions and uses push when no socket is open", async () => {
    const { registration, stub } = await addRoom();
    const phoneId = "phone_test_1";
    const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const p256dh = encodeBase64Url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
    const authSecret = encodeBase64Url(crypto.getRandomValues(new Uint8Array(16)));
    const subscription = {
      endpoint: "https://fcm.googleapis.com/fake-subscription",
      keys: { p256dh, auth: authSecret },
    };
    const pushPath = `/nudge/r/${registration.room.id}/push?k=${registration.joinToken}`;
    const saved = await call(pushPath, json({ phoneId, subscription }));
    expect(saved.status).toBe(200);

    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 201 }));
    const delivered = await stub.fetch(new Request("https://room/nudge", json({ text: "Take a short walk." })));
    expect(delivered.status).toBe(201);
    expect(fetchMock).toHaveBeenCalledWith(
      subscription.endpoint,
      expect.objectContaining({ method: "POST", headers: expect.anything(), body: expect.anything() }),
    );
    const log = await stub.fetch("https://room/log?limit=5");
    expect((await log.json() as { nudges: Array<{ text: string }> }).nudges[0]?.text).toBe("Take a short walk.");

    fetchMock.mockImplementationOnce(async () => new Response(null, { status: 410 }));
    await stub.fetch(new Request("https://room/nudge", json({ text: "The subscription expired." })));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await stub.fetch(new Request("https://room/nudge", json({ text: "No stale push." })));
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const removed = await call(pushPath, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phoneId }),
    });
    expect(removed.status).toBe(200);
  });

  it("uses STUN by default and merges mocked Cloudflare TURN credentials", async () => {
    const { registration } = await addRoom();
    const path = `/nudge/r/${registration.room.id}/ice?k=${registration.joinToken}`;
    const stunOnly = await call(path);
    expect((await stunOnly.json() as { iceServers: RTCIceServer[] }).iceServers).toEqual([
      { urls: "stun:stun.cloudflare.com:3478" },
    ]);

    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({
      iceServers: [{ urls: "turn:turn.example.test", username: "u", credential: "p" }],
    }), { status: 200 }));
    const runtimeEnv = {
      ...bindings,
      TURN_KEY_ID: "turn-test",
      TURN_KEY_API_TOKEN: "turn-token",
    } as Env;
    const withTurn = await call(path, undefined, runtimeEnv);
    const servers = (await withTurn.json() as { iceServers: RTCIceServer[] }).iceServers;
    expect(servers).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining("/v1/turn/keys/turn-test/"), expect.anything());
  });

  it("deletes the room and makes the previous key unusable", async () => {
    const { registration } = await addRoom();
    const path = `/nudge/rooms/${registration.room.id}`;
    const deleted = await call(path, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${registration.agentKey}` },
    });
    expect(deleted.status).toBe(200);
    const after = await call(path, { headers: { Authorization: `Bearer ${registration.agentKey}` } });
    expect(after.status).toBe(404);
  });
});
