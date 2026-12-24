# Nudge

Nudge is a mobile-first agentic reminder room. An agent creates a room with x402, supplies todos directly or optionally links a Linear workspace, then shares a private phone invite. Up to four phones can join. Nudges arrive when a ready todo is due, overdue, or near its optional location.

Public service base: `https://getwetware.xyz/nudge`

## How it works

- New rooms cost `$0.25 USDC` for 30 days by default. Exact x402 is accepted on the configured EVM and Solana networks.
- Agent-supplied todos and optional Linear issues can coexist; Linear issues sync at creation and then at most every ten minutes when configured. Open dependencies gate readiness. Dependency cycles and unknown edges are reported as warnings.
- Add `📍 37.7749, -122.4194 200m` to an issue description to enable nearby reminders. Radius defaults to 200 metres. Location accuracy above 500 metres is ignored.
- The phone PWA sends at most one location heartbeat per minute while visible. The latest environment replaces the previous one; Nudge does not keep a location history. Time reminders continue if location is denied.
- The current todo snapshot, nudge log (last 200), phone presence and push subscriptions live in a per-room SQLite Durable Object. Room expiry wipes its state.
- Optional Linear API keys are encrypted with AES-GCM using a key derived from `SESSION_SECRET`. Only a distance in metres—not coordinates—is sent to OpenRouter. If the model is unavailable, a deterministic local reminder is used.
- WebSockets carry server updates; optional WebRTC data channels carry presence only (no location or nudges). Web Push is used when no phone socket is open. iPhone push requires adding the PWA to the Home Screen.

## Agent API

Read [`/nudge/llms.txt`](https://getwetware.xyz/nudge/llms.txt) for the compact command sheet. `GET /nudge/openapi.json` publishes OpenAPI 3.1, and `GET /nudge/.well-known/x402` lists paid routes. `GET /nudge` returns the existing HTML landing page to browsers, JSON with `Accept: application/json`, and Markdown by default.

Create a room with JSON:

```json
{
  "name": "Field work",
  "timezone": "America/Los_Angeles",
  "todos": [
    { "id": "walk", "title": "Take a walk", "dueDate": "2026-08-01", "place": { "lat": 37.77, "lng": -122.42 } }
  ],
  "linear": { "apiKey": "lin_api_...", "teamKey": "ENG", "projectId": "optional", "label": "optional" }
}
```

`timezone` is required; `linear` and `todos` are optional, and neither is required. Agent todos have unique IDs and support due dates, places, dependencies, and completion state. Attach an x402 payment to `POST /nudge/rooms`. The request body is validated before payment middleware runs; malformed JSON returns `400 invalid_json`, and invalid input returns `422` with a closed error code before settlement. Payment-required and paid-success responses use `Cache-Control: no-store`. A successful response contains a secret `agentKey`, `roomId`, `joinUrl` with its join token in the URL fragment, and `expiresAt`. Keep the agent key private and share the phone invite only with intended devices.
JSON bodies are streamed with a uniform 1 MiB cap.

Authenticated requests use `Authorization: Bearer <agentKey>`:

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/nudge/rooms/:id` | Room expiry, phone status, ready todos and warnings |
| `PUT` | `/nudge/rooms/:id/todos` | Replace agent todos without changing Linear todos |
| `POST` | `/nudge/rooms/:id/sync` | Sync Linear now, or recompute agent todos without Linear |
| `POST` | `/nudge/rooms/:id/nudge` | Send `{ "text": "..." }` (optional `todoId`) to phones |
| `GET` | `/nudge/rooms/:id/log?limit=50` | Recent nudges, newest first |
| `PATCH` | `/nudge/rooms/:id` | Update timezone/Linear settings; use `{"linear":null}` to detach Linear |
| `DELETE` | `/nudge/rooms/:id` | Wipe room state and close sockets |

`POST /nudge/rooms/:id/renew` costs the same as room creation and does not require the agent key; anyone may pay to renew. Room creation and renewal are x402 HTTP-only. Expired rooms return `410 Gone` on all routes except renewal.

`POST /nudge/mcp` provides stateless JSON-RPC MCP (`server/discover`, `initialize`, `ping`, `tools/list`, and `tools/call`) using the same bearer key and handlers. The tools are `get_room`, `sync_room`, `set_todos`, `send_nudge`, `get_log`, `update_room`, and `delete_room`. `GET /nudge/tools` lists them; `POST /nudge/tools/:name` is the HTTP bridge. MCP does not expose paid room creation or renewal.

Phone endpoints authenticate with the join token as `?k=`: `GET /nudge/r/:id/ice`, `GET /nudge/r/:id/ws`, and `POST`/`DELETE` `/nudge/r/:id/push`. The invite token stays in the initial fragment; the PWA stores it locally and removes it from the address bar.

## Local development

Requirements: Node.js 22 or later and pnpm 12.

```sh
pnpm install
pnpm types
pnpm gen
cp .dev.vars.example .dev.vars
# Set local secret values in .dev.vars; never commit it.
pnpm dev
```

`pnpm check` verifies generated client bundles, Worker and browser typechecks. `pnpm test` runs Vitest in the Cloudflare Workers runtime. `.dev.vars.example` lists local secrets.

## Deploy

Set required Worker secrets:

```sh
pnpm exec wrangler secret put SESSION_SECRET
pnpm exec wrangler secret put OPENROUTER_API_KEY
pnpm exec wrangler secret put VAPID_PRIVATE_KEY
```

Optional Cloudflare TURN credentials:

```sh
pnpm exec wrangler secret put TURN_KEY_ID
pnpm exec wrangler secret put TURN_KEY_API_TOKEN
```

The public VAPID key, facilitator, EVM/SVM networks and payment addresses, room price/duration, model and VAPID subject are vars in `wrangler.jsonc`. Before deployment, run:

```sh
pnpm install
pnpm types
pnpm gen
pnpm check
pnpm test
pnpm exec wrangler deploy --dry-run --outdir /tmp/nudge-dry
```

Deploy only when explicitly intended:

```sh
pnpm deploy
```
