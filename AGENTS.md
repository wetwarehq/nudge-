# Nudge agent contract

Nudge is a Cloudflare Worker at `/nudge`, built with pnpm, strict TypeScript ESM, Hono, SQLite Durable Objects and Vitest Workers tests.

## Workflow

- Use pnpm only. Run `pnpm gen`, `pnpm check`, and `pnpm test` after changes. `pnpm types` regenerates Worker bindings from `wrangler.jsonc`.
- Keep all local credentials in ignored `.dev.vars` or Wrangler secrets. Never commit `.dev.vars`, API keys, join tokens, agent keys or generated private keys.
- Keep `wrangler.jsonc` as the bindings source of truth. Do not deploy unless explicitly requested.

## Security and data

- Store only hashes of room agent keys and phone join tokens. Encrypt Linear API keys with the `SESSION_SECRET`-derived key.
- Phone invite tokens belong in the URL fragment until the PWA stores them locally. Do not render or log them.
- Store only the latest phone environment; never create a location history. Do not send coordinates to OpenRouter.
- Validate user input before any payment middleware. Keep phone and agent routes rate-limited.
- Room creation and renewal are x402 HTTP-only; stateless MCP and `/tools` expose only the seven bearer-authenticated agent operations.
- Linear is optional. Agent todo input is strict, capped at 500 unique IDs, and stored in its own namespaced source; keep the merged DAG as the matching surface.
- Rooms use per-room SQLite Durable Objects and expire after the paid term. Expiry wipes room state; deletion closes sockets and wipes state.
- `buildDag`, `readySet`, `matchEnv`, and protocol validators stay pure and deterministic.

## Stack

- Cloudflare Workers, `wrangler.jsonc`, `nodejs_compat`, Hono
- x402 exact EVM and SVM schemes
- Vitest with `@cloudflare/vitest-plugin`
- Browser client source in `client/`; `pnpm gen` bundles app and service worker into `src/client-bundle.ts`.

Run `pnpm exec wrangler deploy --dry-run --outdir /tmp/nudge-dry` before release checks. Deploy only when requested.

## Routes

- Discovery: `GET /nudge` (HTML for browsers, JSON by Accept, Markdown default), `/nudge/llms.txt`, `/nudge/openapi.json`, and `/nudge/.well-known/x402`.
- Paid: `POST /nudge/rooms` and `POST /nudge/rooms/:id/renew`.
- Agent: `GET|PATCH|DELETE /nudge/rooms/:id`, `POST /nudge/rooms/:id/{sync,nudge}`, `PUT /nudge/rooms/:id/todos`, and `GET /nudge/rooms/:id/log`.
- MCP/tools: `POST /nudge/mcp`, `GET /nudge/tools`, and `POST /nudge/tools/:name`; tools include `set_todos`, use the agent bearer key and share HTTP handlers.
- Phone: `GET /nudge/r/:id` PWA, `GET /nudge/r/:id/ice`, `GET /nudge/r/:id/ws`, and `POST|DELETE /nudge/r/:id/push` with the room join token.
