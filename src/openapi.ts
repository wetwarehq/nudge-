import { AGENT_TODO_SCHEMA, AGENT_TODOS_MAX_BYTES } from "../shared/agent-todos";

const jsonObject = {
  type: "object",
  additionalProperties: true,
} as const;

const errorResponse = {
  description: "Nudge API error",
  content: {
    "application/json": {
      schema: { $ref: "#/components/schemas/ErrorResponse" },
    },
  },
} as const;

const roomIdParameter = {
  name: "id",
  in: "path",
  required: true,
  schema: { type: "string", minLength: 22, maxLength: 22, pattern: "^[A-Za-z0-9_-]{22}$" },
} as const;

const joinTokenParameter = {
  name: "k",
  in: "query",
  required: true,
  schema: { type: "string", minLength: 1, maxLength: 128 },
} as const;

const bearerSecurity = [{ BearerAuth: [] }];
const phoneSecurity = [{ PhoneJoinToken: [] }];

const toolCallOperation = (
  operationId: string,
  summary: string,
  schemaName: string,
  successStatus: "200" | "201" = "200",
) => ({
  operationId,
  summary,
  security: bearerSecurity,
  requestBody: {
    required: true,
    content: {
      "application/json": {
        schema: { $ref: `#/components/schemas/${schemaName}` },
      },
    },
  },
  responses: {
    [successStatus]: {
      description: successStatus === "201" ? "Nudge sent" : "Tool result",
      content: { "application/json": { schema: jsonObject } },
    },
    "401": errorResponse,
    "404": errorResponse,
    "422": errorResponse,
  },
});

export const openApiDocument = {
  openapi: "3.1.0",
  info: {
    title: "Nudge API",
    version: "1.0.0",
    description: "Agent and phone HTTP interface for Nudge reminder rooms.",
  },
  paths: {
    "/nudge": {
      get: {
        operationId: "getNudgeIndex",
        summary: "Get the content-negotiated Nudge index",
        responses: {
          "200": {
            description: "HTML, JSON or Markdown according to Accept",
            content: {
              "text/html": { schema: { type: "string" } },
              "application/json": { schema: jsonObject },
              "text/markdown": { schema: { type: "string" } },
            },
          },
        },
      },
    },
    "/nudge/": {
      get: {
        operationId: "redirectNudgeIndex",
        summary: "Redirect to the Nudge index",
        responses: { "308": { description: "Permanent redirect to /nudge" } },
      },
    },
    "/nudge/llms.txt": {
      get: {
        operationId: "getNudgeAgentGuide",
        summary: "Get the agent guide",
        responses: {
          "200": {
            description: "Agent instructions and command sheet",
            content: { "text/markdown": { schema: { type: "string" } } },
          },
        },
      },
    },
    "/nudge/openapi.json": {
      get: {
        operationId: "getOpenApiSpec",
        summary: "Get the OpenAPI document",
        responses: {
          "200": {
            description: "OpenAPI 3.1 document",
            content: { "application/json": { schema: jsonObject } },
          },
        },
      },
    },
    "/nudge/mcp": {
      post: {
        operationId: "postMcpJsonRpc",
        summary: "Call Nudge tools over stateless MCP",
        description: "tools/call requires Authorization: Bearer <agentKey>; initialize and tools/list are public. Paid room creation and renewal remain HTTP-only.",
        security: [{ BearerAuth: [] }, {}],
        requestBody: {
          required: true,
          content: { "application/json": { schema: { $ref: "#/components/schemas/McpRequest" } } },
        },
        responses: {
          "200": { description: "JSON-RPC response", content: { "application/json": { schema: jsonObject } } },
        },
      },
    },
    "/nudge/tools": {
      get: {
        operationId: "listNudgeTools",
        summary: "List Nudge agent tools",
        responses: {
          "200": { description: "Tool definitions", content: { "application/json": { schema: jsonObject } } },
        },
      },
    },
    "/nudge/tools/get_room": {
      post: toolCallOperation("callNudgeGetRoom", "Get room status", "McpGetRoomArguments"),
    },
    "/nudge/tools/sync_room": {
      post: toolCallOperation("callNudgeSyncRoom", "Sync room todos", "McpSyncRoomArguments"),
    },
    "/nudge/tools/set_todos": {
      post: toolCallOperation("callNudgeSetTodos", "Replace agent todos", "McpSetTodosArguments"),
    },
    "/nudge/tools/send_nudge": {
      post: toolCallOperation("callNudgeSendNudge", "Send a room nudge", "McpSendNudgeArguments", "201"),
    },
    "/nudge/tools/get_log": {
      post: toolCallOperation("callNudgeGetLog", "Get the nudge log", "McpGetLogArguments"),
    },
    "/nudge/tools/update_room": {
      post: toolCallOperation("callNudgeUpdateRoom", "Update room settings", "McpUpdateRoomArguments"),
    },
    "/nudge/tools/delete_room": {
      post: toolCallOperation("callNudgeDeleteRoom", "Delete a room", "McpDeleteRoomArguments"),
    },
    "/nudge/tools/{name}": {
      post: {
        operationId: "callNudgeToolHttp",
        summary: "Call a Nudge agent tool over HTTP",
        security: bearerSecurity,
        parameters: [{
          name: "name",
          in: "path",
          required: true,
          schema: { type: "string", enum: ["get_room", "sync_room", "set_todos", "send_nudge", "get_log", "update_room", "delete_room"] },
        }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                anyOf: [
                  { $ref: "#/components/schemas/McpGetRoomArguments" },
                  { $ref: "#/components/schemas/McpSyncRoomArguments" },
                  { $ref: "#/components/schemas/McpSetTodosArguments" },
                  { $ref: "#/components/schemas/McpSendNudgeArguments" },
                  { $ref: "#/components/schemas/McpGetLogArguments" },
                  { $ref: "#/components/schemas/McpUpdateRoomArguments" },
                  { $ref: "#/components/schemas/McpDeleteRoomArguments" },
                ],
              },
            },
          },
        },
        responses: {
          "200": { description: "Tool result", content: { "application/json": { schema: jsonObject } } },
          "201": { description: "Nudge sent", content: { "application/json": { schema: jsonObject } } },
          "401": errorResponse,
          "404": errorResponse,
          "422": errorResponse,
        },
      },
    },
    "/nudge/.well-known/x402": {
      get: {
        operationId: "getX402Manifest",
        summary: "Get paid-route discovery",
        responses: {
          "200": {
            description: "x402 payment resources",
            content: { "application/json": { schema: jsonObject } },
          },
        },
      },
    },
    "/nudge/.well-known/x402.json": {
      get: {
        operationId: "getX402JsonManifestAlias",
        summary: "Get the x402 payment manifest alias",
        responses: {
          "200": {
            description: "x402 payment resources",
            content: { "application/json": { schema: jsonObject } },
          },
        },
      },
    },
    "/nudge/rooms": {
      post: {
        operationId: "createRoom",
        summary: "Create a reminder room",
        description: "Requires x402 payment. Invalid requests are rejected before payment settlement.",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/CreateRoomRequest" },
            },
          },
        },
        responses: {
          "201": {
            description: "Room created",
            headers: {
              "Cache-Control": { description: "Paid responses are not cached", schema: { type: "string", const: "no-store" } },
            },
            content: { "application/json": { schema: jsonObject } },
          },
          "400": errorResponse,
          "402": {
            description: "x402 payment required",
            headers: {
              "PAYMENT-REQUIRED": {
                description: "Payment requirements for the accepted networks",
                schema: { type: "string" },
              },
              "Cache-Control": { description: "Payment responses are not cached", schema: { type: "string", const: "no-store" } },
            },
            content: { "application/json": { schema: jsonObject } },
          },
          "422": errorResponse,
        },
      },
    },
    "/nudge/rooms/{id}/renew": {
      post: {
        operationId: "renewRoom",
        summary: "Renew a reminder room",
        description: "Requires x402 payment and does not require agent authentication.",
        parameters: [roomIdParameter],
        requestBody: {
          required: false,
          content: {
            "application/json": {
              schema: { type: "object", additionalProperties: false, properties: {} },
            },
          },
        },
        responses: {
          "200": {
            description: "Room renewed",
            headers: {
              "Cache-Control": { description: "Paid responses are not cached", schema: { type: "string", const: "no-store" } },
            },
            content: { "application/json": { schema: jsonObject } },
          },
          "400": errorResponse,
          "402": {
            description: "x402 payment required",
            headers: {
              "PAYMENT-REQUIRED": {
                description: "Payment requirements for the accepted networks",
                schema: { type: "string" },
              },
              "Cache-Control": { description: "Payment responses are not cached", schema: { type: "string", const: "no-store" } },
            },
            content: { "application/json": { schema: jsonObject } },
          },
          "404": errorResponse,
          "422": errorResponse,
        },
      },
    },
    "/nudge/rooms/{id}": {
      get: {
        operationId: "getRoom",
        summary: "Get room status and ready todos",
        security: bearerSecurity,
        parameters: [roomIdParameter],
        responses: {
          "200": { description: "Room status", content: { "application/json": { schema: jsonObject } } },
          "401": errorResponse,
          "404": errorResponse,
          "410": errorResponse,
        },
      },
      patch: {
        operationId: "updateRoom",
        summary: "Update room settings",
        security: bearerSecurity,
        parameters: [roomIdParameter],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/UpdateRoomRequest" },
            },
          },
        },
        responses: {
          "200": { description: "Room updated", content: { "application/json": { schema: jsonObject } } },
          "400": errorResponse,
          "401": errorResponse,
          "404": errorResponse,
          "410": errorResponse,
          "422": errorResponse,
        },
      },
      delete: {
        operationId: "deleteRoom",
        summary: "Delete a room and wipe its state",
        security: bearerSecurity,
        parameters: [roomIdParameter],
        responses: {
          "200": { description: "Room deleted", content: { "application/json": { schema: jsonObject } } },
          "401": errorResponse,
          "404": errorResponse,
        },
      },
    },
    "/nudge/rooms/{id}/sync": {
      post: {
        operationId: "syncRoom",
        summary: "Sync Linear issues",
        security: bearerSecurity,
        parameters: [roomIdParameter],
        responses: {
          "200": { description: "Sync result", content: { "application/json": { schema: jsonObject } } },
          "401": errorResponse,
          "404": errorResponse,
          "410": errorResponse,
        },
      },
    },
    "/nudge/rooms/{id}/todos": {
      put: {
        operationId: "replaceAgentTodos",
        summary: "Replace agent-supplied todos",
        security: bearerSecurity,
        parameters: [roomIdParameter],
        requestBody: {
          required: true,
          content: { "application/json": { schema: { $ref: "#/components/schemas/ReplaceAgentTodosRequest" } } },
        },
        responses: {
          "200": { description: "Updated merged todo snapshot", content: { "application/json": { schema: jsonObject } } },
          "401": errorResponse,
          "404": errorResponse,
          "410": errorResponse,
          "413": errorResponse,
          "422": errorResponse,
        },
      },
    },
    "/nudge/rooms/{id}/nudge": {
      post: {
        operationId: "sendNudge",
        summary: "Send a manual nudge",
        security: bearerSecurity,
        parameters: [roomIdParameter],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/SendNudgeRequest" },
            },
          },
        },
        responses: {
          "201": { description: "Nudge sent", content: { "application/json": { schema: jsonObject } } },
          "401": errorResponse,
          "404": errorResponse,
          "410": errorResponse,
          "422": errorResponse,
        },
      },
    },
    "/nudge/rooms/{id}/log": {
      get: {
        operationId: "getRoomLog",
        summary: "Get recent nudge history",
        security: bearerSecurity,
        parameters: [
          roomIdParameter,
          { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 200, default: 50 } },
        ],
        responses: {
          "200": { description: "Nudge log", content: { "application/json": { schema: jsonObject } } },
          "401": errorResponse,
          "404": errorResponse,
          "410": errorResponse,
        },
      },
    },
    "/nudge/r/{id}": {
      get: {
        operationId: "getPhoneShell",
        summary: "Get the phone PWA shell",
        parameters: [roomIdParameter],
        responses: {
          "200": {
            description: "Phone app HTML",
            content: { "text/html": { schema: { type: "string" } } },
          },
          "404": errorResponse,
          "410": { description: "Room expired" },
        },
      },
    },
    "/nudge/r/{id}/ice": {
      get: {
        operationId: "getPhoneIceServers",
        summary: "Get phone WebRTC ICE servers",
        security: phoneSecurity,
        parameters: [roomIdParameter, joinTokenParameter],
        responses: {
          "200": { description: "ICE servers", content: { "application/json": { schema: jsonObject } } },
          "401": errorResponse,
          "404": errorResponse,
        },
      },
    },
    "/nudge/r/{id}/ws": {
      get: {
        operationId: "connectPhoneWebSocket",
        summary: "Upgrade the phone connection to WebSocket",
        security: phoneSecurity,
        parameters: [
          roomIdParameter,
          joinTokenParameter,
          { name: "Upgrade", in: "header", required: true, schema: { type: "string", const: "websocket" } },
        ],
        responses: {
          "101": { description: "WebSocket connection established" },
          "401": errorResponse,
          "426": errorResponse,
        },
        "x-websocket": true,
      },
    },
    "/nudge/r/{id}/push": {
      post: {
        operationId: "savePhonePushSubscription",
        summary: "Register phone push delivery",
        security: phoneSecurity,
        parameters: [roomIdParameter, joinTokenParameter],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/PushSubscriptionRequest" },
            },
          },
        },
        responses: {
          "200": { description: "Push subscription saved", content: { "application/json": { schema: jsonObject } } },
          "401": errorResponse,
          "409": errorResponse,
        },
      },
      delete: {
        operationId: "deletePhonePushSubscription",
        summary: "Remove phone push delivery",
        security: phoneSecurity,
        parameters: [roomIdParameter, joinTokenParameter],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/DeletePushSubscriptionRequest" },
            },
          },
        },
        responses: {
          "200": { description: "Push subscription removed", content: { "application/json": { schema: jsonObject } } },
          "401": errorResponse,
        },
      },
    },
  },
  components: {
    securitySchemes: {
      BearerAuth: { type: "http", scheme: "bearer" },
      PhoneJoinToken: { type: "apiKey", in: "query", name: "k" },
    },
    schemas: {
      ErrorResponse: {
        type: "object",
        additionalProperties: false,
        required: ["error"],
        properties: {
          error: { type: "string" },
          message: { type: "string" },
          limitBytes: { type: "integer", const: AGENT_TODOS_MAX_BYTES },
        },
      },
      CreateRoomRequest: {
        type: "object",
        additionalProperties: false,
        required: ["timezone"],
        properties: {
          name: { type: "string", maxLength: 80 },
          timezone: { type: "string", minLength: 1, maxLength: 80 },
          linear: {
            type: "object",
            additionalProperties: false,
            required: ["apiKey"],
            properties: {
              apiKey: { type: "string", minLength: 1, maxLength: 4096 },
              teamKey: { type: "string", maxLength: 200 },
              projectId: { type: "string", maxLength: 200 },
              label: { type: "string", maxLength: 200 },
            },
          },
          todos: {
            $ref: "#/components/schemas/AgentTodos",
            description: `JSON-serialized todos must not exceed ${AGENT_TODOS_MAX_BYTES} UTF-8 bytes.`,
          },
        },
      },
      AgentTodo: AGENT_TODO_SCHEMA,
      AgentTodos: {
        type: "array",
        maxItems: 500,
        description: `The JSON-serialized array must not exceed ${AGENT_TODOS_MAX_BYTES} UTF-8 bytes.`,
        items: { $ref: "#/components/schemas/AgentTodo" },
      },
      ReplaceAgentTodosRequest: {
        type: "object",
        additionalProperties: false,
        required: ["todos"],
        properties: {
          todos: {
            $ref: "#/components/schemas/AgentTodos",
            description: `JSON-serialized todos must not exceed ${AGENT_TODOS_MAX_BYTES} UTF-8 bytes.`,
          },
        },
      },
      SendNudgeRequest: {
        type: "object",
        additionalProperties: false,
        required: ["text"],
        properties: {
          text: { type: "string", minLength: 1, maxLength: 280 },
          todoId: { type: "string", maxLength: 200 },
        },
      },
      UpdateRoomRequest: {
        type: "object",
        additionalProperties: false,
        minProperties: 1,
        properties: {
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
      PushSubscriptionRequest: {
        type: "object",
        additionalProperties: false,
        required: ["phoneId", "subscription"],
        properties: {
          phoneId: { type: "string", minLength: 1, maxLength: 80 },
          subscription: {
            type: "object",
            additionalProperties: false,
            required: ["endpoint", "keys"],
            properties: {
              endpoint: { type: "string", format: "uri", maxLength: 2048 },
              keys: {
                type: "object",
                additionalProperties: false,
                required: ["p256dh", "auth"],
                properties: {
                  p256dh: { type: "string", maxLength: 256 },
                  auth: { type: "string", maxLength: 256 },
                },
              },
            },
          },
        },
      },
      DeletePushSubscriptionRequest: {
        type: "object",
        additionalProperties: false,
        required: ["phoneId"],
        properties: { phoneId: { type: "string", minLength: 1, maxLength: 80 } },
      },
      McpRequest: {
        type: "object",
        additionalProperties: false,
        required: ["jsonrpc", "method"],
        properties: {
          jsonrpc: { type: "string", const: "2.0" },
          id: { oneOf: [{ type: "string" }, { type: "number" }] },
          method: { type: "string", enum: ["initialize", "server/discover", "ping", "tools/list", "tools/call", "notifications/initialized"] },
          params: {
            type: "object",
            additionalProperties: false,
            properties: {
              _meta: { type: "object", additionalProperties: true },
              protocolVersion: { type: "string", enum: ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"] },
              capabilities: { type: "object", additionalProperties: false, properties: {} },
              clientInfo: {
                type: "object",
                additionalProperties: false,
                required: ["name", "version"],
                properties: {
                  name: { type: "string" },
                  version: { type: "string" },
                  title: { type: "string" },
                  description: { type: "string" },
                },
              },
              name: { type: "string", enum: ["get_room", "sync_room", "set_todos", "send_nudge", "get_log", "update_room", "delete_room"] },
              arguments: {
                anyOf: [
                  { $ref: "#/components/schemas/McpGetRoomArguments" },
                  { $ref: "#/components/schemas/McpSyncRoomArguments" },
                  { $ref: "#/components/schemas/McpSetTodosArguments" },
                  { $ref: "#/components/schemas/McpSendNudgeArguments" },
                  { $ref: "#/components/schemas/McpGetLogArguments" },
                  { $ref: "#/components/schemas/McpUpdateRoomArguments" },
                  { $ref: "#/components/schemas/McpDeleteRoomArguments" },
                ],
              },
            },
          },
        },
      },
      McpGetRoomArguments: {
        type: "object",
        additionalProperties: false,
        required: ["roomId"],
        properties: { roomId: { type: "string", pattern: "^[A-Za-z0-9_-]{22}$" } },
      },
      McpSyncRoomArguments: {
        type: "object",
        additionalProperties: false,
        required: ["roomId"],
        properties: { roomId: { type: "string", pattern: "^[A-Za-z0-9_-]{22}$" } },
      },
      McpSetTodosArguments: {
        type: "object",
        additionalProperties: false,
        required: ["roomId", "todos"],
        properties: {
          roomId: { type: "string", pattern: "^[A-Za-z0-9_-]{22}$" },
          todos: {
            $ref: "#/components/schemas/AgentTodos",
            description: `JSON-serialized todos must not exceed ${AGENT_TODOS_MAX_BYTES} UTF-8 bytes.`,
          },
        },
      },
      McpSendNudgeArguments: {
        type: "object",
        additionalProperties: false,
        required: ["roomId", "text"],
        properties: {
          roomId: { type: "string", pattern: "^[A-Za-z0-9_-]{22}$" },
          text: { type: "string", minLength: 1, maxLength: 280 },
          todoId: { type: "string", maxLength: 200 },
        },
      },
      McpGetLogArguments: {
        type: "object",
        additionalProperties: false,
        required: ["roomId"],
        properties: {
          roomId: { type: "string", pattern: "^[A-Za-z0-9_-]{22}$" },
          limit: { type: "integer", minimum: 1, maximum: 25, default: 10 },
        },
      },
      McpUpdateRoomArguments: {
        type: "object",
        additionalProperties: false,
        required: ["roomId"],
        properties: {
          roomId: { type: "string", pattern: "^[A-Za-z0-9_-]{22}$" },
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
      McpDeleteRoomArguments: {
        type: "object",
        additionalProperties: false,
        required: ["roomId"],
        properties: { roomId: { type: "string", pattern: "^[A-Za-z0-9_-]{22}$" } },
      },
    },
  },
} as const;
