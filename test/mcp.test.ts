import { describe, expect, it, vi } from "vitest";
import { handleMcpRequest, MCP_PROTOCOL_VERSIONS, validateToolArguments } from "../src/mcp";

const endpoint = "https://getwetware.xyz/nudge/mcp";
const invoke = vi.fn(async () => ({ status: 200, body: { ok: true } }));

function request(body: unknown, headers: HeadersInit = {}): Request {
  const requestHeaders = new Headers(headers);
  requestHeaders.set("Content-Type", "application/json");
  return new Request(endpoint, {
    method: "POST",
    headers: requestHeaders,
    body: JSON.stringify(body),
  });
}

describe("stateless MCP protocol", () => {
  it("rejects bodies over 1 MiB before or while reading with 413", async () => {
    const declared = await handleMcpRequest(
      new Request(endpoint, {
        method: "POST",
        headers: { "Content-Length": "1048577" },
        body: "{}",
      }),
      invoke,
    );
    expect(declared.status).toBe(413);

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(1_048_577));
        controller.close();
      },
    });
    const streamed = await handleMcpRequest(new Request(endpoint, {
      method: "POST",
      body: stream,
    }), invoke);
    expect(streamed.status).toBe(413);
  });

  it("accepts a Linear detach through update_room", () => {
    expect(validateToolArguments("update_room", { roomId: "A".repeat(22), linear: null })).toBeNull();
  });

  it("reports oversized set_todos as an actionable invalid-params error", async () => {
    const todos = Array.from({ length: 500 }, (_, index) => ({
      id: `task-${index}`,
      title: "Task",
      url: `https://example.com/${"a".repeat(1200)}`,
    }));
    const response = await handleMcpRequest(request({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "set_todos",
        arguments: { roomId: "A".repeat(22), todos },
      },
    }), invoke);
    expect(await response.json()).toMatchObject({
      error: {
        code: -32602,
        message: "todos exceed 524288 bytes when JSON-serialized; send fewer or shorter todos",
      },
    });
  });

  it("accepts params metadata and implements server discovery", async () => {
    const listed = await handleMcpRequest(request({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: { _meta: { progressToken: "p1" } },
    }), invoke);
    const result = (await listed.json() as {
      result: { resultType: string; tools: unknown[]; ttlMs: number; cacheScope: string };
    }).result;
    expect(result).toMatchObject({ resultType: "complete", ttlMs: 3_600_000, cacheScope: "public" });
    expect(result.tools).toHaveLength(7);

    const discovered = await handleMcpRequest(request({
      jsonrpc: "2.0",
      id: 2,
      method: "server/discover",
      params: { _meta: {} },
    }), invoke);
    expect(await discovered.json()).toMatchObject({
      result: {
        resultType: "complete",
        supportedVersions: MCP_PROTOCOL_VERSIONS,
        _meta: { "io.modelcontextprotocol/serverInfo": { name: "nudge" } },
        capabilities: { tools: {} },
        cacheScope: "public",
      },
    });

    const initialized = await handleMcpRequest(request({
      jsonrpc: "2.0",
      id: 3,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
        _meta: {},
      },
    }), invoke);
    expect((await initialized.json() as { result: { protocolVersion: string } }).result.protocolVersion)
      .toBe("2025-11-25");
  });

  it("falls forward for unsupported initialize versions and responds to ping", async () => {
    const initialized = await handleMcpRequest(request({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "1900-01-01",
        capabilities: {},
        clientInfo: { name: "legacy", version: "1" },
      },
    }), invoke);
    expect((await initialized.json() as { result: { protocolVersion: string } }).result.protocolVersion)
      .toBe(MCP_PROTOCOL_VERSIONS[0]);

    const ping = await handleMcpRequest(request({ jsonrpc: "2.0", id: 2, method: "ping" }), invoke);
    expect(await ping.json()).toEqual({ jsonrpc: "2.0", id: 2, result: {} });
  });

  it("ignores params metadata on tool calls", async () => {
    const result = await handleMcpRequest(request({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "get_room",
        arguments: { roomId: "abcdefghijklmnopqrstuv" },
        _meta: { progressToken: "p2" },
      },
    }), invoke);
    expect((await result.json() as { result: { isError: boolean } }).result.isError).toBe(false);
    expect(invoke).toHaveBeenCalledWith("get_room", { roomId: "abcdefghijklmnopqrstuv" });
  });
});
