import { Hono, type Context, type MiddlewareHandler } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  AGENT_TODOS_MAX_BYTES,
  AGENT_TODOS_TOO_LARGE_MESSAGE,
  agentTodoBatchExceedsLimit,
  normalizeAgentTodos,
  parseAgentTodos,
  type AgentTodoInput,
} from "../shared/agent-todos";
import { APP_JS, SW_JS } from "./client-bundle";
import { encryptLinearKey } from "./crypto";
import { buildRoomRegistration } from "./create-room";
import { NUDGE_USER_AGENT } from "./http";
import {
  handleMcpRequest,
  isMcpToolName,
  MCP_INSTRUCTIONS,
  MCP_PROTOCOL_VERSIONS,
  MCP_TOOLS,
  validateToolArguments,
  type McpToolArguments,
  type McpToolName,
} from "./mcp";
import { openApiDocument } from "./openapi";
import { x402PaymentMiddleware } from "./pay";
export { NudgeRoom } from "./room";
type AppVariables = {
  createInput: CreateInput;
};

type AppContext = Context<{ Bindings: Env; Variables: AppVariables }>;
type AppMiddleware = MiddlewareHandler<{ Bindings: Env; Variables: AppVariables }>;

type CreateInput = {
  name: string;
  timezone: string;
  linear?: {
    apiKey: string;
    teamKey?: string;
    projectId?: string;
    label?: string;
  };
  todos?: AgentTodoInput[];
};

const BASE = "/nudge";
const app = new Hono<{ Bindings: Env; Variables: AppVariables }>();
const publicHtmlHeaders = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Permissions-Policy": "geolocation=(self), notifications=(self)",
};
const privateJsonHeaders = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};
const serviceLinks = '</nudge/openapi.json>; rel="service-desc", </nudge/llms.txt>; rel="describedby", </nudge/.well-known/x402>; rel="payment"';
const assetPaths = new Set([
  `${BASE}/manifest.webmanifest`,
  `${BASE}/icon.svg`,
  `${BASE}/sw.js`,
  `${BASE}/app.js`,
]);
const corsHeaders = "Authorization, Content-Type, Accept, PAYMENT-SIGNATURE, X-PAYMENT, Idempotency-Key, MCP-Protocol-Version, Mcp-Method, Mcp-Name";
const corsExposedHeaders = "PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE, Link";
const securityHeaders = {
  "Strict-Transport-Security": "max-age=31536000",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Permissions-Policy": "geolocation=(self), notifications=(self)",
};

app.use("*", async (c, next) => {
  const path = c.req.path;
  if (path !== BASE && !path.startsWith(`${BASE}/`)) {
    await next();
    return;
  }
  const matches = routesForPath(path);
  if (c.req.method === "OPTIONS" && matches.length && !isPhonePath(path)) {
    return c.body(null, 204, {
      ...securityHeaders,
      ...(shouldAddServiceLinks(path) ? { Link: serviceLinks } : {}),
      Allow: allowMethods(matches, path),
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": allowMethods(matches, path),
      "Access-Control-Allow-Headers": corsHeaders,
      "Access-Control-Expose-Headers": corsExposedHeaders,
    });
  }
  if (c.req.method === "HEAD" && matches.some((route) => route.method.toUpperCase() === "GET")) {
    const response = await app.fetch(
      new Request(c.req.url, { method: "GET", headers: c.req.raw.headers }),
      c.env,
    );
    return new Response(null, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }
  await next();
  const response = c.res;
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(securityHeaders)) headers.set(name, value);
  if (
    !isPhonePath(path) &&
    !assetPaths.has(path) &&
    (headers.get("Content-Type")?.toLowerCase().includes("application/json") || response.status === 402)
  ) {
    headers.set("Access-Control-Allow-Origin", "*");
    headers.set("Access-Control-Expose-Headers", corsExposedHeaders);
  }
  if (shouldAddServiceLinks(path)) headers.set("Link", serviceLinks);
  if (
    response.status === 402 ||
    (
      c.req.method === "POST" &&
      response.status >= 200 &&
      response.status < 300 &&
      (path === `${BASE}/rooms` || /^\/nudge\/rooms\/[^/]+\/renew$/u.test(path))
    )
  ) {
    headers.set("Cache-Control", "no-store");
  }
  if (c.req.header("Upgrade")?.toLowerCase() === "websocket") {
    for (const [name, value] of Object.entries(securityHeaders)) {
      try {
        response.headers.set(name, value);
      } catch {
        continue;
      }
    }
    if (shouldAddServiceLinks(path)) {
      try {
        response.headers.set("Link", serviceLinks);
      } catch {
        return;
      }
    }
    return;
  }
  c.res = new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
});

app.get(`${BASE}`, (c) => {
  const representation = indexRepresentation(c.req.header("Accept"));
  const varyHeaders = { "Vary": "Accept" };
  if (representation === "json") {
    return c.json({
      name: "Nudge",
      description: "Agent-supplied todos with optional Linear sync in reminder rooms.",
      docs: `${BASE}/llms.txt`,
      openapi: `${BASE}/openapi.json`,
      x402: `${BASE}/.well-known/x402`,
      mcp: `${BASE}/mcp`,
      routes: [
        { method: "POST", path: `${BASE}/rooms`, paid: true },
        { method: "POST", path: `${BASE}/rooms/{id}/renew`, paid: true },
        { method: "GET", path: `${BASE}/rooms/{id}`, auth: "bearer" },
        { method: "POST", path: `${BASE}/rooms/{id}/sync`, auth: "bearer" },
        { method: "PUT", path: `${BASE}/rooms/{id}/todos`, auth: "bearer" },
        { method: "POST", path: `${BASE}/rooms/{id}/nudge`, auth: "bearer" },
        { method: "GET", path: `${BASE}/rooms/{id}/log`, auth: "bearer" },
        { method: "PATCH", path: `${BASE}/rooms/{id}`, auth: "bearer" },
        { method: "DELETE", path: `${BASE}/rooms/{id}`, auth: "bearer" },
        { method: "POST", path: `${BASE}/mcp`, auth: "bearer for tools/call" },
        { method: "GET", path: `${BASE}/tools` },
        { method: "POST", path: `${BASE}/tools/{name}`, auth: "bearer" },
        { method: "GET", path: `${BASE}/r/{id}` },
        { method: "GET", path: `${BASE}/r/{id}/ice`, auth: "join token" },
        { method: "GET", path: `${BASE}/r/{id}/ws`, auth: "join token" },
        { method: "POST", path: `${BASE}/r/{id}/push`, auth: "join token" },
        { method: "DELETE", path: `${BASE}/r/{id}/push`, auth: "join token" },
      ],
    }, 200, varyHeaders);
  }
  if (representation === "markdown") {
    return c.text(LLMS_COMPACT, 200, {
      ...varyHeaders,
      "Content-Type": "text/markdown; charset=utf-8",
      "Cache-Control": "public, max-age=300",
    });
  }
  return c.html(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="theme-color" content="#fff"><title>Nudge</title><style>${landingCss}</style></head><body><main><div class="mark" aria-hidden="true">n</div><h1>Nudge</h1><p class="intro">A quiet reminder room for your Linear work.</p><p>Connect a Linear workspace, then invite up to four phones. Your phones can nudge you when a task is due or when you are near its place.</p><a class="button" href="${BASE}/llms.txt">Read the agent guide</a><footer>Agentic reminders · <a href="${BASE}/llms.txt">llms.txt</a></footer></main></body></html>`,
    200,
    { ...publicHtmlHeaders, ...varyHeaders },
  );
});

app.get(`${BASE}/`, (c) => c.redirect(BASE, 308));

app.get(`${BASE}/llms.txt`, (c) =>
  c.text(LLMS_COMPACT, 200, {
    "Content-Type": "text/markdown; charset=utf-8",
    "Cache-Control": "public, max-age=300",
    "X-Content-Type-Options": "nosniff",
  }),
);

app.get(`${BASE}/openapi.json`, (c) =>
  c.json(openApiDocument, 200, { "Cache-Control": "public, max-age=300" }),
);

app.post(`${BASE}/mcp`, rateLimit("agent-mcp", (c) => {
  const name = c.req.header("Mcp-Name");
  return name && isMcpToolName(name) ? name : undefined;
}), (c) =>
  handleMcpRequest(c.req.raw, (name, args) => invokeAgentTool(c, name, args)),
);

app.get(`${BASE}/tools`, (c) => c.json({ description: MCP_INSTRUCTIONS, tools: MCP_TOOLS }));

app.post(`${BASE}/tools/:name`, rateLimit("agent-tools", (c) => {
  const name = c.req.param("name");
  return name && isMcpToolName(name) ? name : undefined;
}), async (c) => {
  const name = c.req.param("name");
  if (!isMcpToolName(name)) return c.json({ error: "unknown_tool" }, 404);
  const version = c.req.header("MCP-Protocol-Version");
  if (version && !MCP_PROTOCOL_VERSIONS.some((supported) => supported === version)) {
    return c.json({ error: "unsupported_protocol_version" }, 400);
  }
  if (c.req.header("Mcp-Method") && c.req.header("Mcp-Method") !== "tools/call") {
    return c.json({ error: "invalid_mcp_method" }, 400);
  }
  if (c.req.header("Mcp-Name") && c.req.header("Mcp-Name") !== name) {
    return c.json({ error: "invalid_mcp_name" }, 400);
  }
  const parsed = await readJson(c, 1_048_576);
  if (!parsed.ok) {
    return parsed.error === "invalid_json"
      ? c.json({ error: "invalid_json" }, 400)
      : parsed.error === "body_too_large"
        ? c.json({ error: "body_too_large" }, 413)
      : c.json({ error: "invalid_params" }, 422);
  }
  const validation = validateToolArguments(name, parsed.value);
  if (validation) return c.json({ error: "invalid_params", message: validation }, 422);
  try {
    const result = await invokeAgentTool(c, name, parsed.value as McpToolArguments);
    return c.json(result.body, result.status as ContentfulStatusCode, {
      ...privateJsonHeaders,
      "Mcp-Method": "tools/call",
      "Mcp-Name": name,
      ...(version ? { "MCP-Protocol-Version": version } : {}),
    });
  } catch {
    return c.json({ error: "tool_failed" }, 500, {
      ...privateJsonHeaders,
      "Mcp-Method": "tools/call",
      "Mcp-Name": name,
      ...(version ? { "MCP-Protocol-Version": version } : {}),
    });
  }
});

app.get(`${BASE}/.well-known/x402`, (c) => {
  const origin = new URL(c.req.url).origin;
  const networks = [
    { network: c.env.EVM_NETWORK, asset: "USDC", payTo: c.env.PAY_TO_EVM },
    { network: c.env.SVM_NETWORK, asset: "USDC", payTo: c.env.PAY_TO_SVM },
  ];
  return c.json(
    {
      x402Version: 2,
      provider: { name: "Wetware", url: `${origin}${BASE}` },
      resources: [
        {
          url: `${origin}${BASE}/rooms`,
          method: "POST",
          type: "http",
          description: "Create a 30-day reminder room",
          price: `$${c.env.ROOM_PRICE_USD}`,
          scheme: "exact",
          facilitator: c.env.FACILITATOR_URL,
          networks,
        },
        {
          url: `${origin}${BASE}/rooms/{id}/renew`,
          method: "POST",
          type: "http",
          price: `$${c.env.ROOM_PRICE_USD}`,
          description: "Renew a reminder room for 30 days",
          scheme: "exact",
          facilitator: c.env.FACILITATOR_URL,
          networks,
        },
      ],
    },
    200,
    { "Cache-Control": "public, max-age=300" },
  );
});

app.get(`${BASE}/.well-known/x402.json`, (c) => {
  const origin = new URL(c.req.url).origin;
  const networks = [
    { network: c.env.EVM_NETWORK, asset: "USDC", payTo: c.env.PAY_TO_EVM },
    { network: c.env.SVM_NETWORK, asset: "USDC", payTo: c.env.PAY_TO_SVM },
  ];
  return c.json(
    {
      x402Version: 2,
      provider: { name: "Wetware", url: `${origin}${BASE}` },
      resources: [
        {
          url: `${origin}${BASE}/rooms`,
          method: "POST",
          type: "http",
          description: "Create a 30-day reminder room",
          price: `$${c.env.ROOM_PRICE_USD}`,
          scheme: "exact",
          facilitator: c.env.FACILITATOR_URL,
          networks,
        },
        {
          url: `${origin}${BASE}/rooms/{id}/renew`,
          method: "POST",
          type: "http",
          price: `$${c.env.ROOM_PRICE_USD}`,
          description: "Renew a reminder room for 30 days",
          scheme: "exact",
          facilitator: c.env.FACILITATOR_URL,
          networks,
        },
      ],
    },
    200,
    { "Cache-Control": "public, max-age=300" },
  );
});

app.post(
  `${BASE}/rooms`,
  rateLimit("room-create"),
  validateCreateBody,
  validateCreateConfig,
  (c, next) =>
    x402PaymentMiddleware(c.env, `POST ${c.req.path}`, {
      price: c.env.ROOM_PRICE_USD,
      description: "Create a 30-day Nudge reminder room.",
      unpaidMessage: `Pay $${c.env.ROOM_PRICE_USD} USDC with x402 to create a 30-day reminder room.`,
    })(c, next),
  async (c) => createRoom(c),
);

app.post(`${BASE}/rooms/:id/renew`, rateLimit("room-renew"), validateRenewBody, async (c, next) => {
  const id = c.req.param("id");
  if (!validRoomId(id)) return c.json({ error: "not_found" }, 404, privateJsonHeaders);
  const response = await roomFetch(c.env, id, "/status");
  const data = await response.json() as { room?: { expiresAt: number } | null };
  if (!data.room) return c.json({ error: "not_found" }, 404, privateJsonHeaders);
  await next();
}, (c, next) =>
  x402PaymentMiddleware(c.env, `POST ${c.req.path}`, {
    price: c.env.ROOM_PRICE_USD,
    description: "Renew a Nudge room for 30 days",
    unpaidMessage: `Pay $${c.env.ROOM_PRICE_USD} USDC with x402 to renew this room for 30 days.`,
  })(c, next), async (c) => {
  const id = c.req.param("id");
  const response = await roomFetch(c.env, id, "/renew", "POST", { days: Number(c.env.ROOM_DAYS) || 30 });
  return c.json(await response.json(), response.status as ContentfulStatusCode, privateJsonHeaders);
});

app.get(`${BASE}/rooms/:id`, rateLimit("agent-status"), async (c) => {
  const auth = await authorize(c.env, c.req.param("id"), "agent", bearer(c.req.header("Authorization")));
  if (auth.response) return auth.response;
  const response = await roomFetch(c.env, c.req.param("id"), "/status");
  const data = await response.json() as Record<string, unknown>;
  return c.json(data, 200, privateJsonHeaders);
});

app.post(`${BASE}/rooms/:id/sync`, rateLimit("agent-sync"), async (c) => {
  const auth = await authorize(c.env, c.req.param("id"), "agent", bearer(c.req.header("Authorization")));
  if (auth.response) return auth.response;
  const response = await roomFetch(c.env, c.req.param("id"), "/sync", "POST", {});
  return c.json(await response.json(), response.status as ContentfulStatusCode, privateJsonHeaders);
});

app.put(`${BASE}/rooms/:id/todos`, rateLimit("agent-todos"), async (c) => {
  const id = c.req.param("id");
  const auth = await authorize(c.env, id, "agent", bearer(c.req.header("Authorization")));
  if (auth.response) return auth.response;
  const parsed = await readJson(c, 1_048_576);
  if (!parsed.ok) {
    return parsed.error === "invalid_json"
      ? c.json({ error: "invalid_json" }, 400, privateJsonHeaders)
      : parsed.error === "body_too_large"
        ? c.json({ error: "body_too_large" }, 413, privateJsonHeaders)
      : validationError(c, "invalid_todos");
  }
  if (!isRecord(parsed.value) || Object.keys(parsed.value).some((key) => key !== "todos")) {
    return validationError(c, "invalid_todos");
  }
  const parsedTodos = parseAgentTodos(parsed.value.todos);
  if (!parsedTodos) return agentTodosValidationError(c, parsed.value.todos);
  const response = await roomFetch(c.env, id, "/todos", "PUT", {
    todos: normalizeAgentTodos(parsedTodos, id),
  });
  return c.json(await response.json(), response.status as ContentfulStatusCode, privateJsonHeaders);
});

app.post(`${BASE}/rooms/:id/nudge`, rateLimit("agent-nudge"), async (c) => {
  const auth = await authorize(c.env, c.req.param("id"), "agent", bearer(c.req.header("Authorization")));
  if (auth.response) return auth.response;
  const parsed = await readJson(c, 4_096);
  if (!parsed.ok || !isRecord(parsed.value)) return c.json({ error: "invalid_body" }, 400, privateJsonHeaders);
  const text = parsed.value.text;
  const todoId = parsed.value.todoId;
  if (typeof text !== "string" || text.length < 1 || text.length > 280) {
    return c.json({ error: "invalid_text" }, 400, privateJsonHeaders);
  }
  if (todoId !== undefined && (typeof todoId !== "string" || todoId.length > 200)) {
    return c.json({ error: "invalid_todo_id" }, 400, privateJsonHeaders);
  }
  const response = await roomFetch(c.env, c.req.param("id"), "/nudge", "POST", {
    text,
    ...(typeof todoId === "string" ? { todoId } : {}),
  });
  return c.json(await response.json(), response.status as ContentfulStatusCode, privateJsonHeaders);
});

app.get(`${BASE}/rooms/:id/log`, rateLimit("agent-log"), async (c) => {
  const auth = await authorize(c.env, c.req.param("id"), "agent", bearer(c.req.header("Authorization")));
  if (auth.response) return auth.response;
  const rawLimit = c.req.query("limit");
  const limit = rawLimit && /^\d{1,3}$/u.test(rawLimit) ? Number(rawLimit) : 50;
  const response = await roomFetch(c.env, c.req.param("id"), `/log?limit=${Math.min(200, Math.max(1, limit))}`);
  return c.json(await response.json(), response.status as ContentfulStatusCode, privateJsonHeaders);
});

app.patch(`${BASE}/rooms/:id`, rateLimit("agent-update"), async (c) => {
  const auth = await authorize(c.env, c.req.param("id"), "agent", bearer(c.req.header("Authorization")));
  if (auth.response) return auth.response;
  const parsed = await readJson(c, 8_192);
  if (!parsed.ok) {
    return parsed.error === "invalid_json"
      ? c.json({ error: "invalid_json" }, 400, privateJsonHeaders)
      : parsed.error === "body_too_large"
        ? c.json({ error: "body_too_large" }, 413, privateJsonHeaders)
      : validationError(c, "invalid_body");
  }
  if (
    !isRecord(parsed.value) ||
    Object.keys(parsed.value).some((key) => key !== "timezone" && key !== "linear")
  ) {
    return validationError(c, "invalid_body");
  }
  const body = parsed.value;
  const update: { timezone?: string; linear?: Record<string, unknown> | null } = {};
  if (body.timezone !== undefined) {
    if (!validTimezone(body.timezone)) return validationError(c, "invalid_timezone");
    update.timezone = body.timezone;
  }
  if (body.linear !== undefined) {
    if (body.linear === null) {
      update.linear = null;
    } else if (!isRecord(body.linear) || Object.keys(body.linear).length === 0) return validationError(c, "invalid_linear");
    else {
    if (Object.keys(body.linear).some((key) => !["apiKey", "teamKey", "projectId", "label"].includes(key))) {
      return validationError(c, "invalid_linear");
    }
    const linear: Record<string, unknown> = {};
    if (body.linear.apiKey !== undefined) {
      if (typeof body.linear.apiKey !== "string" || body.linear.apiKey.length < 1 || body.linear.apiKey.length > 4096) {
        return validationError(c, "invalid_linear");
      }
      if (!c.env.SESSION_SECRET || c.env.SESSION_SECRET.length < 24) {
        return c.json({ error: "room_update_unavailable" }, 503, privateJsonHeaders);
      }
      linear.encryptedApiKey = await encryptLinearKey(body.linear.apiKey, c.env.SESSION_SECRET);
    }
    for (const key of ["teamKey", "projectId", "label"] as const) {
      const value = body.linear[key];
      if (value === undefined) continue;
      if (value !== null && (typeof value !== "string" || value.length > 200)) {
        return validationError(c, "invalid_linear");
      }
      linear[key] = value;
    }
    update.linear = linear;
    }
  }
  if (Object.keys(update).length === 0) return validationError(c, "invalid_body");
  const response = await roomFetch(c.env, c.req.param("id"), "/room", "PATCH", update);
  if (!response.ok) return c.json(await response.json(), response.status as ContentfulStatusCode, privateJsonHeaders);
  const sync = await roomFetch(c.env, c.req.param("id"), "/sync", "POST", {});
  return c.json({ ok: true, sync: await sync.json() }, 200, privateJsonHeaders);
});

app.delete(`${BASE}/rooms/:id`, rateLimit("agent-delete"), async (c) => {
  const auth = await authorize(c.env, c.req.param("id"), "agent", bearer(c.req.header("Authorization")));
  if (auth.response) return auth.response;
  const response = await roomFetch(c.env, c.req.param("id"), "/wipe", "DELETE");
  return c.json(await response.json(), response.status as ContentfulStatusCode, privateJsonHeaders);
});

app.get(`${BASE}/r/:id`, rateLimit("phone-shell"), async (c) => {
  const id = c.req.param("id");
  if (!validRoomId(id)) return c.notFound();
  const response = await roomFetch(c.env, id, "/status");
  const status = await response.json() as { room?: { expiresAt: number } | null };
  if (!status.room) return c.notFound();
  if (status.room.expiresAt <= Date.now()) return c.text("Room expired", 410, privateJsonHeaders);
  const vapidPublicKey = escapeHtml(c.env.VAPID_PUBLIC_KEY ?? "");
  return c.html(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,viewport-fit=cover"><meta name="theme-color" content="#fff"><link rel="manifest" href="${BASE}/manifest.webmanifest?r=${encodeURIComponent(id)}"><title>Nudge room</title><style>${phoneCss}</style></head><body><main id="app" data-room-id="${id}" data-vapid-key="${vapidPublicKey}"><header><div class="brand"><span class="dot"></span><span>nudge</span></div><span id="connection" class="status">Not started</span></header><section class="hero"><p class="eyebrow">YOUR REMINDER ROOM</p><h1>A little closer<br>to what matters.</h1><p class="hint">Nudges stay here. Your location is only used to match nearby tasks.</p><button id="start" type="button">Start</button><p id="message" role="status" aria-live="polite">Tap Start to share your location and join.</p></section><section class="section"><div class="section-title"><h2>Ready next</h2><span id="todo-count">0</span></div><ul id="todos" class="todos"><li class="empty">Ready tasks will appear here.</li></ul></section><section class="section"><div class="section-title"><h2>Recent nudges</h2><button id="clear" class="quiet" type="button">Clear</button></div><ul id="feed" class="feed"><li class="empty">Nothing yet.</li></ul></section><p class="install-hint" id="install-hint">For reliable notifications on iPhone, add Nudge to your Home Screen.</p><footer>Location is not saved as a history.</footer></main><script src="${BASE}/app.js" defer></script></body></html>`,
    200,
    {
      ...publicHtmlHeaders,
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data:; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    },
  );
});

app.get(`${BASE}/manifest.webmanifest`, (c) => {
  const id = c.req.query("r");
  const start = validRoomId(id) ? `${BASE}/r/${id}` : BASE;
  return c.json(
    {
      id: start,
      name: "Nudge reminder room",
      short_name: "Nudge",
      description: "A quiet reminder room for your Linear work.",
      start_url: start,
      scope: `${BASE}/`,
      display: "standalone",
      background_color: "#ffffff",
      theme_color: "#ffffff",
      icons: [{ src: `${BASE}/icon.svg`, sizes: "any", type: "image/svg+xml", purpose: "any maskable" }],
    },
    200,
    { "Content-Type": "application/manifest+json; charset=utf-8", "Cache-Control": "public, max-age=3600" },
  );
});

app.get(`${BASE}/icon.svg`, (c) =>
  c.body(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 192 192"><rect width="192" height="192" rx="48" fill="#141414"/><circle cx="96" cy="96" r="28" fill="#c5f16d"/></svg>`,
    200,
    { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400" },
  ),
);

app.get(`${BASE}/sw.js`, (c) =>
  c.body(SW_JS, 200, {
    "Content-Type": "application/javascript; charset=utf-8",
    "Cache-Control": "public, max-age=300",
    "Service-Worker-Allowed": `${BASE}/`,
  }),
);

app.get(`${BASE}/app.js`, (c) =>
  c.body(APP_JS, 200, {
    "Content-Type": "application/javascript; charset=utf-8",
    "Cache-Control": "public, max-age=300",
  }),
);

app.get(`${BASE}/r/:id/ice`, rateLimit("phone-ice"), async (c) => {
  const auth = await authorize(c.env, c.req.param("id"), "phone", c.req.query("k") ?? null);
  if (auth.response) return auth.response;
  const servers: RTCIceServer[] = [{ urls: "stun:stun.cloudflare.com:3478" }];
  if (c.env.TURN_KEY_ID && c.env.TURN_KEY_API_TOKEN) {
    try {
      const response = await fetch(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(c.env.TURN_KEY_ID)}/credentials/generate-ice-servers`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${c.env.TURN_KEY_API_TOKEN}`,
            "Content-Type": "application/json",
            "User-Agent": NUDGE_USER_AGENT,
          },
          body: JSON.stringify({ ttl: 86400 }),
          signal: AbortSignal.timeout(5_000),
        },
      );
      if (response.ok) {
        const body = await response.json() as { iceServers?: RTCIceServer[] };
        servers.push(...(body.iceServers ?? []));
      }
    } catch {
      // STUN remains available when TURN credentials cannot be fetched.
    }
  }
  return c.json({ iceServers: servers }, 200, privateJsonHeaders);
});

app.get(`${BASE}/r/:id/ws`, rateLimit("phone-ws"), async (c) => {
  const auth = await authorize(c.env, c.req.param("id"), "phone", c.req.query("k") ?? null);
  if (auth.response) return auth.response;
  if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
    return c.json({ error: "websocket_required" }, 426, privateJsonHeaders);
  }
  return roomStub(c.env, c.req.param("id")).fetch(c.req.raw);
});

app.post(`${BASE}/r/:id/push`, rateLimit("phone-push"), async (c) => {
  const auth = await authorize(c.env, c.req.param("id"), "phone", c.req.query("k") ?? null);
  if (auth.response) return auth.response;
  const parsed = await readJson(c, 8_192);
  if (!parsed.ok) return c.json({ error: parsed.error }, 400, privateJsonHeaders);
  const response = await roomFetch(c.env, c.req.param("id"), "/push", "POST", parsed.value);
  return c.json(await response.json(), response.status as ContentfulStatusCode, privateJsonHeaders);
});

app.delete(`${BASE}/r/:id/push`, rateLimit("phone-push-delete"), async (c) => {
  const auth = await authorize(c.env, c.req.param("id"), "phone", c.req.query("k") ?? null);
  if (auth.response) return auth.response;
  const parsed = await readJson(c, 2_048);
  if (!parsed.ok) return c.json({ error: parsed.error }, 400, privateJsonHeaders);
  const response = await roomFetch(c.env, c.req.param("id"), "/push", "DELETE", parsed.value);
  return c.json(await response.json(), response.status as ContentfulStatusCode, privateJsonHeaders);
});

app.notFound((c) => {
  const matches = routesForPath(c.req.path);
  if (matches.length) {
    return c.json(
      { error: "method_not_allowed" },
      405,
      { Allow: allowMethods(matches, c.req.path) },
    );
  }
  return c.json({ error: "not_found" }, 404);
});
app.onError((error, c) => {
  console.error("nudge_request_failed", { path: c.req.path, name: error.name });
  return c.json({ error: "internal_error" }, 500, privateJsonHeaders);
});

async function invokeAgentTool(
  c: AppContext,
  name: McpToolName,
  args: McpToolArguments,
): Promise<{ status: number; body: unknown }> {
  const roomId = args.roomId;
  if (typeof roomId !== "string") return { status: 400, body: { error: "invalid_room_id" } };
  const roomPath = `${BASE}/rooms/${encodeURIComponent(roomId)}`;
  let path = roomPath;
  let method = "GET";
  let body: Record<string, unknown> | undefined;
  switch (name) {
    case "get_room":
      break;
    case "sync_room":
      method = "POST";
      body = {};
      path += "/sync";
      break;
    case "set_todos":
      method = "PUT";
      body = { todos: args.todos };
      path += "/todos";
      break;
    case "send_nudge":
      method = "POST";
      body = { text: args.text };
      if (args.todoId !== undefined) body.todoId = args.todoId;
      path += "/nudge";
      break;
    case "get_log": {
      const limit = typeof args.limit === "number" ? args.limit : 10;
      path += `/log?limit=${limit}`;
      break;
    }
    case "update_room":
      method = "PATCH";
      body = {};
      for (const [key, value] of Object.entries(args)) {
        if (key !== "roomId") body[key] = value;
      }
      break;
    case "delete_room":
      method = "DELETE";
      break;
  }
  const headers = new Headers();
  const authorization = c.req.header("Authorization");
  if (authorization) headers.set("Authorization", authorization);
  const clientIp = c.req.header("CF-Connecting-IP");
  if (clientIp) headers.set("CF-Connecting-IP", clientIp);
  if (body !== undefined) headers.set("Content-Type", "application/json");
  const response = await app.fetch(new Request(new URL(path, c.req.url), {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }), c.env);
  let responseBody: unknown;
  try {
    responseBody = await response.json() as unknown;
  } catch {
    responseBody = { error: "invalid_response" };
  }
  return { status: response.status, body: responseBody };
}

async function createRoom(c: AppContext): Promise<Response> {
  const body = c.get("createInput");
  if (!c.env.SESSION_SECRET || c.env.SESSION_SECRET.length < 24) {
    return c.json({ error: "room_creation_unavailable" }, 503, privateJsonHeaders);
  }
  const registration = await buildRoomRegistration(c.env, body);
  const { room, agentKey, joinToken } = registration;
  const response = await roomFetch(c.env, room.id, "/init", "POST", {
    room,
    agentTodos: normalizeAgentTodos(body.todos ?? [], room.id),
  });
  if (!response.ok) return c.json({ error: "room_create_failed" }, 503, privateJsonHeaders);
  if (room.linear) {
    c.executionCtx.waitUntil(
      roomFetch(c.env, room.id, "/sync", "POST", {}).then(() => undefined).catch(() => undefined),
    );
  }
  return c.json(
    {
      roomId: room.id,
      agentKey,
      joinUrl: `https://getwetware.xyz/nudge/r/${room.id}#k=${joinToken}`,
      expiresAt: room.expiresAt,
    },
    201,
    privateJsonHeaders,
  );
}

async function validateCreateBody(c: AppContext, next: Parameters<AppMiddleware>[1]): ReturnType<AppMiddleware> {
  const parsed = await readJson(c, 1_048_576);
  if (!parsed.ok) {
    return parsed.error === "invalid_json"
      ? c.json({ error: "invalid_json" }, 400, privateJsonHeaders)
      : parsed.error === "body_too_large"
        ? c.json({ error: "body_too_large" }, 413, privateJsonHeaders)
        : validationError(c, "invalid_body");
  }
  if (!isRecord(parsed.value)) return validationError(c, "invalid_body");
  const body = parsed.value;
  if (Object.keys(body).some((key) => !["name", "timezone", "linear", "todos"].includes(key))) {
    return validationError(c, "invalid_body");
  }
  if (body.name !== undefined && (typeof body.name !== "string" || body.name.length > 80)) {
    return validationError(c, "invalid_body");
  }
  if (!validTimezone(body.timezone)) return validationError(c, "invalid_timezone");
  let linear: CreateInput["linear"];
  if (body.linear !== undefined) {
    if (!isRecord(body.linear)) return validationError(c, "invalid_linear");
    const input = body.linear;
    if (Object.keys(input).some((key) => !["apiKey", "teamKey", "projectId", "label"].includes(key))) {
      return validationError(c, "invalid_linear");
    }
    if (typeof input.apiKey !== "string" || input.apiKey.length < 1 || input.apiKey.length > 4096) {
      return validationError(c, "invalid_linear");
    }
    const optional: { teamKey?: string; projectId?: string; label?: string } = {};
    for (const key of ["teamKey", "projectId", "label"] as const) {
      const value = input[key];
      if (value === undefined) continue;
      if (typeof value !== "string" || value.length > 200) return validationError(c, "invalid_linear");
      optional[key] = value;
    }
    linear = { apiKey: input.apiKey, ...optional };
  }
  let todos: AgentTodoInput[] | undefined;
  if (body.todos !== undefined) {
    const parsedTodos = parseAgentTodos(body.todos);
    if (!parsedTodos) return agentTodosValidationError(c, body.todos);
    todos = parsedTodos;
  }
  c.set("createInput", {
    name: typeof body.name === "string" && body.name.trim() ? body.name.trim() : "My reminders",
    timezone: body.timezone,
    ...(linear ? { linear } : {}),
    ...(todos ? { todos } : {}),
  });
  await next();
}

async function validateRenewBody(c: AppContext, next: Parameters<AppMiddleware>[1]): ReturnType<AppMiddleware> {
  if (!c.req.raw.body) {
    await next();
    return;
  }
  const parsed = await readJson(c, 4_096);
  if (!parsed.ok) {
    return parsed.error === "invalid_json"
      ? c.json({ error: "invalid_json" }, 400, privateJsonHeaders)
      : validationError(c, "invalid_body");
  }
  if (!isRecord(parsed.value) || Object.keys(parsed.value).length > 0) {
    return validationError(c, "invalid_body");
  }
  await next();
}

async function validateCreateConfig(c: AppContext, next: Parameters<AppMiddleware>[1]): ReturnType<AppMiddleware> {
  if (
    !c.env.SESSION_SECRET ||
    c.env.SESSION_SECRET.length < 24 ||
    !c.env.VAPID_PRIVATE_KEY ||
    !c.env.VAPID_PUBLIC_KEY ||
    !c.env.VAPID_SUBJECT
  ) {
    return c.json({ error: "room_creation_unavailable" }, 503, privateJsonHeaders);
  }
  await next();
}

function validationError(c: AppContext, error: "invalid_body" | "invalid_timezone" | "invalid_linear" | "invalid_todos"): Response {
  return c.json({ error }, 422, privateJsonHeaders);
}

function agentTodosValidationError(c: AppContext, value: unknown): Response {
  if (agentTodoBatchExceedsLimit(value)) {
    return c.json({
      error: "invalid_todos",
      message: AGENT_TODOS_TOO_LARGE_MESSAGE,
      limitBytes: AGENT_TODOS_MAX_BYTES,
    }, 422, privateJsonHeaders);
  }
  return validationError(c, "invalid_todos");
}

async function readJson(c: AppContext, maxBytes: number): Promise<{ ok: true; value: unknown } | { ok: false; error: string }> {
  const rawLength = c.req.header("Content-Length");
  const contentLength = rawLength && /^\d+$/u.test(rawLength) ? Number(rawLength) : 0;
  if (contentLength > maxBytes) return { ok: false, error: "body_too_large" };
  try {
    const reader = c.req.raw.body?.getReader();
    if (!reader) return { ok: false, error: "invalid_json" };
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, error: "body_too_large" };
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { ok: true, value: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown };
  } catch {
    return { ok: false, error: "invalid_json" };
  }
}

function rateLimit(bucket: string, scope?: (c: AppContext) => string | undefined): AppMiddleware {
  return async (c, next) => {
    const ip = c.req.header("CF-Connecting-IP") ?? "unknown";
    const suffix = scope?.(c);
    const result = await c.env.LIMITER.limit({ key: `${bucket}:${ip}${suffix ? `:${suffix}` : ""}` });
    if (!result.success) return c.json({ error: "rate_limited" }, 429, privateJsonHeaders);
    await next();
  };
}

async function authorize(
  env: Env,
  id: string,
  type: "agent" | "phone",
  token: string | null,
): Promise<{ response?: Response }> {
  if (!validRoomId(id)) return { response: Response.json({ error: "not_found" }, { status: 404, headers: privateJsonHeaders }) };
  if (!token || token.length > 128) {
    return { response: Response.json({ error: "unauthorized" }, { status: 401, headers: privateJsonHeaders }) };
  }
  const response = await roomFetch(env, id, "/authorize", "POST", { type, token });
  if (response.status === 404) return { response: Response.json({ error: "not_found" }, { status: 404, headers: privateJsonHeaders }) };
  const result = await response.json() as { ok?: boolean; expired?: boolean };
  if (!result.ok) return { response: Response.json({ error: "unauthorized" }, { status: 401, headers: privateJsonHeaders }) };
  if (result.expired) return { response: Response.json({ error: "expired" }, { status: 410, headers: privateJsonHeaders }) };
  return {};
}

function bearer(header: string | undefined): string | null {
  const match = header?.match(/^Bearer\s+(\S+)$/iu);
  return match?.[1] ?? null;
}

function roomStub(env: Env, id: string): DurableObjectStub {
  return env.ROOM.get(env.ROOM.idFromName(id));
}

function roomFetch(
  env: Env,
  id: string,
  path: string,
  method = "GET",
  body?: unknown,
): Promise<Response> {
  return roomStub(env, id).fetch(
    new Request(`https://nudge-room${path}`, {
      method,
      ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    }),
  );
}

function routesForPath(path: string) {
  return app.routes.filter((route) => route.path.startsWith(BASE) && routePathMatches(route.path, path));
}

function routePathMatches(routePath: string, path: string): boolean {
  const routeSegments = routePath.split("/");
  const pathSegments = path.split("/");
  return routeSegments.length === pathSegments.length && routeSegments.every((segment, index) => {
    const requested = pathSegments[index];
    return segment === "*" || segment.startsWith(":") || segment === requested;
  });
}

function allowMethods(matches: ReturnType<typeof routesForPath>, path: string): string {
  const methods = new Set(matches.map((route) => route.method.toUpperCase()));
  if (methods.has("GET")) methods.add("HEAD");
  if (!isPhonePath(path)) methods.add("OPTIONS");
  return ["GET", "HEAD", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"].filter((method) => methods.has(method)).join(", ");
}

function isPhonePath(path: string): boolean {
  return path.startsWith(`${BASE}/r/`);
}

function shouldAddServiceLinks(path: string): boolean {
  return !assetPaths.has(path) && !/^\/nudge\/r\/[^/]+$/u.test(path);
}

function validRoomId(value: string | undefined): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{22}$/u.test(value);
}

function validTimezone(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 1 || value.length > 80) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function indexRepresentation(accept: string | undefined): "html" | "json" | "markdown" {
  if (!accept?.trim()) return "markdown";
  const quality = (mediaType: string): number => {
    let best = 0;
    for (const entry of accept.split(",")) {
      const [type, ...parameters] = entry.trim().toLowerCase().split(";");
      if (type !== mediaType) continue;
      const q = parameters.find((parameter) => parameter.trim().startsWith("q="));
      const value = q ? Number(q.trim().slice(2)) : 1;
      if (Number.isFinite(value) && value >= 0 && value <= 1) best = Math.max(best, value);
    }
    return best;
  };
  const htmlQuality = quality("text/html");
  const jsonQuality = quality("application/json");
  const markdownQuality = Math.max(quality("text/markdown"), quality("text/plain"));
  if (htmlQuality > 0 && htmlQuality >= Math.max(jsonQuality, markdownQuality)) return "html";
  if (jsonQuality > markdownQuality) return "json";
  return "markdown";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

const landingCss = `*{box-sizing:border-box}body{margin:0;background:#fff;color:#151515;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;min-height:100svh;display:grid;place-items:center;padding:24px}main{width:min(100%,420px)}.mark{width:42px;height:42px;border-radius:14px;background:#151515;color:#c5f16d;display:grid;place-items:center;font-weight:800;font-size:24px}h1{font-size:48px;letter-spacing:-.06em;margin:30px 0 8px}.intro{font-size:20px;font-weight:600;line-height:1.3;margin:0 0 14px}p{font-size:16px;line-height:1.65;color:#555}.button{margin-top:18px;display:inline-flex;min-height:52px;align-items:center;padding:0 20px;border-radius:14px;background:#151515;color:#fff;text-decoration:none;font-weight:650}footer{margin-top:64px;font-size:13px;color:#777}footer a{color:inherit}`;

const phoneCss = `:root{color-scheme:light;--ink:#151515;--muted:#747474;--line:#ededed;--lime:#c5f16d}*{box-sizing:border-box}body{margin:0;background:#fff;color:var(--ink);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}main{max-width:560px;min-height:100svh;margin:auto;padding:calc(18px + env(safe-area-inset-top)) 20px calc(24px + env(safe-area-inset-bottom));display:flex;flex-direction:column}header{display:flex;align-items:center;justify-content:space-between}.brand{font-size:17px;font-weight:750;letter-spacing:-.04em;display:flex;gap:9px;align-items:center}.dot{width:11px;height:11px;border-radius:50%;background:var(--lime)}.status{font-size:12px;color:var(--muted);padding:8px 11px;background:#f5f5f5;border-radius:99px}.status.connected{background:#f1f8e6;color:#38501d}.hero{padding:49px 0 26px}.eyebrow{font-size:11px;letter-spacing:.13em;font-weight:700;color:#777;margin:0 0 14px}.hero h1{font-size:clamp(39px,12vw,58px);line-height:.98;letter-spacing:-.065em;margin:0}.hint{max-width:350px;font-size:15px;line-height:1.5;color:#666;margin:17px 0 22px}#start{appearance:none;border:0;width:100%;height:58px;border-radius:16px;background:var(--ink);color:#fff;font-size:17px;font-weight:650;touch-action:manipulation}#start:disabled{opacity:.5}#message{min-height:20px;color:#777;font-size:13px;margin:11px 2px}.section{border-top:1px solid var(--line);padding:20px 0 17px}.section-title{display:flex;justify-content:space-between;align-items:center}.section-title h2{font-size:16px;letter-spacing:-.02em;margin:0}.section-title>span{color:#777;font-size:13px}.quiet{border:0;background:transparent;color:#777;font-size:13px;padding:6px}.todos,.feed{list-style:none;padding:0;margin:12px 0 0}.todos li,.feed li{padding:13px 0;border-bottom:1px solid #f1f1f1}.todos a{color:var(--ink);font-weight:600;font-size:15px;text-decoration:none}.todos small{display:block;color:#888;margin-top:5px}.feed li{font-size:14px;line-height:1.4}.feed time{display:block;color:#999;font-size:11px;margin-top:5px}.empty{color:#999;font-size:13px}.install-hint{margin:10px 0;color:#777;font-size:12px;line-height:1.5}footer{margin-top:auto;padding-top:10px;color:#aaa;font-size:11px;text-align:center}`;

const LLMS = `# Nudge\n\nNudge is an agentic reminder room for Linear todos. An agent buys a room with x402, links a Linear workspace, and shares a phone invite. Up to four phones can join.\n\n## Buy a room\n\nSend \`POST /nudge/rooms\` with JSON \`{ \"name\": \"...\", \"timezone\": \"America/Los_Angeles\", \"linear\": { \"apiKey\": \"...\", \"teamKey\": \"...\", \"projectId\": \"...\", \"label\": \"...\" } }\`. The room costs the configured \`ROOM_PRICE_USD\` (currently $0.25 USDC) for \`ROOM_DAYS\` days (currently 30). Exact x402 is accepted on configured EVM and Solana networks. Validate the body before attaching payment. The response contains a secret \`agentKey\`, \`roomId\`, expiry and a \`joinUrl\`; store the agent key securely and share the join URL only with the intended phones.\n\n## Link Linear and reminders\n\nThe supplied Linear API key is encrypted with AES-GCM using a key derived from \`SESSION_SECRET\`. Nudge periodically syncs open issues, dependencies, due dates and optional location markers. Add a line like \`📍 37.7749, -122.4194 200m\` to an issue description to enable proximity reminders. A task is ready after its open dependencies are complete. Cycles and unknown dependencies are reported as warnings. An invalid Linear key produces \`linear_unauthorized\` and keeps the last successful todo snapshot.\n\nNudge uses the configured language model to write a short friendly reminder. Only the task title, reason, due date and distance in metres are sent; exact coordinates are not sent to the model. If the model is unavailable, local fallback wording is used.\n\n## Join phones\n\nOpen the room invite on a phone and tap **Start**. Grant location and notification permissions. Up to four phone IDs may join a room. Location heartbeats are sent at most once per minute while the page is visible; current location replaces the previous one and no location history is kept. Time-based reminders work if location permission is denied. For iPhone notifications, install the PWA using **Add to Home Screen**.\n\nPhones use WebSocket for realtime updates and peer-to-peer WebRTC for optional phone-to-phone relaying. Push notifications are sent only when no phone socket is connected. Room invites carry a join token in the URL fragment; the phone app stores it in local storage and removes the fragment before network requests.\n\n## API\n\n- \`GET /nudge/rooms/:id\`: status, phone presence, ready todos, expiry and warnings.\n- \`POST /nudge/rooms/:id/sync\`: sync Linear.\n- \`POST /nudge/rooms/:id/nudge\`: send \`{ \"text\": \"...\", \"todoId\": \"optional\" }\` to phones.\n- \`GET /nudge/rooms/:id/log?limit=50\`: recent nudge log, newest first.\n- \`PATCH /nudge/rooms/:id\`: update timezone and/or Linear key or filters.\n- \`DELETE /nudge/rooms/:id\`: delete room state and connections.\n- \`POST /nudge/rooms/:id/renew\`: anyone may pay to extend a room by 30 days.\n- Phone API: \`GET /nudge/r/:id/ice?k=...\`, \`WS /nudge/r/:id/ws?k=...\`, and \`POST|DELETE /nudge/r/:id/push?k=...\`.\n- \`GET /nudge/.well-known/x402\`: machine-readable paid route manifest.\n\nAgent routes require \`Authorization: Bearer <agentKey>\`. Phone routes require the room join token \`k\`. Agent and phone routes are rate limited. Expired rooms return HTTP 410 except renewal.\n\n## Privacy and safety\n\nNudge stores a room name, timezone, encrypted Linear API key, hashed agent and join tokens, current todo snapshot, nudge log, phone presence and the latest heartbeat per phone. It does not keep a location timeline. Location is used only for a nearby match and is not sent to OpenRouter. Deleting a room wipes its state. Rooms expire after their paid period. Use synthetic or personal data only when authorized; do not share room links or agent keys publicly.\n\n## Configuration\n\nSet \`SESSION_SECRET\`, \`OPENROUTER_API_KEY\`, and \`VAPID_PRIVATE_KEY\` as Worker secrets. Optional \`TURN_KEY_ID\` and \`TURN_KEY_API_TOKEN\` enable Cloudflare TURN. The public VAPID key, payment addresses, model, room price/duration and VAPID subject are Wrangler vars.`;

const LLMS_COMPACT = `# Nudge

Agentic reminder rooms. An agent buys a room with x402; up to four phones join its PWA. Todos may come from an agent, optional Linear sync, or both.

## Discovery and payment

- \`GET /nudge\`: HTML for browsers, JSON for \`Accept: application/json\`, Markdown otherwise.
- \`GET /nudge/openapi.json\`: OpenAPI 3.1. \`GET /nudge/llms.txt\`: this guide.
- \`GET /nudge/.well-known/x402\`: paid routes. \`POST /nudge/rooms\` creates a 30-day room; \`POST /nudge/rooms/{id}/renew\` renews it. Both are x402 HTTP-only.
- JSON request bodies are capped at 1 MiB.
- Create body: \`{timezone, name?, linear?: {apiKey, teamKey?, projectId?, label?}, todos?: AgentTodo[]}\`. Linear and todos are independently optional. Invalid todos return \`422 invalid_todos\` before payment. Unpaid create returns 402 with \`PAYMENT-REQUIRED\`; use an x402 client to pay and retry. Paid responses are \`no-store\`.
- AgentTodo: strict \`id\`/ \`title\`, optional HTTPS \`url\`, \`dueDate\` (YYYY-MM-DD), \`place\` ({lat,lng,radiusM?}), \`dependsOn\` IDs and \`done\`; max 500, unique IDs. Serialized lists must not exceed 524288 UTF-8 bytes. IDs become \`agent:<id>\`.

## Agent API

Keep \`agentKey\` private. Use \`Authorization: Bearer <agentKey>\`:

- \`GET /nudge/rooms/{id}\`: status, ready todos, warnings, \`sources\`.
- \`PUT /nudge/rooms/{id}/todos\` with \`{todos:[...]}\`: replace agent todos; Linear todos remain.
- \`POST /nudge/rooms/{id}/sync\`: sync Linear, or recompute agent todos when Linear is absent.
- \`PATCH /nudge/rooms/{id}\`: update timezone/Linear settings; \`{"linear":null}\` detaches Linear.
- \`POST /nudge/rooms/{id}/nudge\` with \`{text, todoId?}\`; \`GET /nudge/rooms/{id}/log?limit=10\`; \`DELETE /nudge/rooms/{id}\`.

## MCP and phones

\`POST /nudge/mcp\` is stateless MCP (\`tools/list\`, \`tools/call\`); \`GET /nudge/tools\` lists tools and \`POST /nudge/tools/{name}\` is the HTTP bridge. Tools include \`set_todos\`. Room creation and renewal are never tools.

Open the invite at \`/nudge/r/{id}\`; its fragment join token is stored locally. Location heartbeats are sent while visible; no location history is kept. The model receives task context and distance, never coordinates. WebRTC data channels carry presence only; nudges come from the server.

## Curl sheet

\`\`\`sh
# Unpaid create returns 402; an x402 client attaches PAYMENT-SIGNATURE and retries.
curl -i -X POST https://getwetware.xyz/nudge/rooms -H 'Content-Type: application/json' -d '{"timezone":"UTC","todos":[{"id":"walk","title":"Take a walk"}]}'
export ROOM_ID='room-id' AGENT_KEY='agent-key'
curl -H "Authorization: Bearer $AGENT_KEY" https://getwetware.xyz/nudge/rooms/$ROOM_ID
curl -X PUT -H "Authorization: Bearer $AGENT_KEY" -H 'Content-Type: application/json' -d '{"todos":[{"id":"walk","title":"Take a walk"}]}' https://getwetware.xyz/nudge/rooms/$ROOM_ID/todos
curl -X POST -H "Authorization: Bearer $AGENT_KEY" https://getwetware.xyz/nudge/rooms/$ROOM_ID/sync
curl -X POST -H "Authorization: Bearer $AGENT_KEY" -H 'Content-Type: application/json' -d '{"text":"Take a short break"}' https://getwetware.xyz/nudge/rooms/$ROOM_ID/nudge
curl -H "Authorization: Bearer $AGENT_KEY" "https://getwetware.xyz/nudge/rooms/$ROOM_ID/log?limit=10"
curl -X POST -H "Authorization: Bearer $AGENT_KEY" -H 'Content-Type: application/json' -d "{\"roomId\":\"$ROOM_ID\",\"todos\":[{\"id\":\"walk\",\"title\":\"Take a walk\"}]}" https://getwetware.xyz/nudge/tools/set_todos
curl -X POST -H 'Content-Type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' https://getwetware.xyz/nudge/mcp
\`\`\`

Never share agent keys or join links publicly.`;

export default app;
