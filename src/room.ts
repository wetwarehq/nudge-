import { DurableObject } from "cloudflare:workers";
import { buildDag, readySet, type Todo } from "../shared/dag";
import { matchEnv, type Match } from "../shared/match";
import { parsePhoneMessage, type ServerMessage } from "../shared/protocol";
import { nudgeText } from "./agent";
import { constantTimeHashMatch, decryptLinearKey, randomToken } from "./crypto";
import { NUDGE_USER_AGENT } from "./http";
import { LinearUnauthorizedError, syncLinear } from "./linear";
import { emptyRoomState, type NudgeRecord, type PhoneState, type RoomRecord, type RoomState, type PushSubscription } from "./model";
import { sendWebPush } from "./push";

const ALARM_INTERVAL = 10 * 60 * 1000;
const MAX_PHONES = 4;
const MAX_NUDGES = 200;
const PHONE_STALE_MS = 7 * 24 * 60 * 60 * 1000;

type SocketAttachment = { phoneId: string };

function linearConfigFingerprint(room: RoomRecord): string | null {
  if (!room.linear) return null;
  return JSON.stringify({
    encryptedApiKey: room.linear.encryptedApiKey,
    teamKey: room.linear.teamKey ?? null,
    projectId: room.linear.projectId ?? null,
    label: room.linear.label ?? null,
  });
}

export class NudgeRoom extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS room_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          data TEXT NOT NULL
        )
      `);
    });
  }

  private load(): RoomState {
    const row = this.ctx.storage.sql.exec<{ data: string }>(
      "SELECT data FROM room_state WHERE id = 1",
    ).toArray()[0];
    if (!row) return emptyRoomState();
    try {
      const value = JSON.parse(row.data) as RoomState;
      const state = { ...emptyRoomState(), ...value };
      if (!Array.isArray(value.linearTodos)) state.linearTodos = Array.isArray(value.todos) ? value.todos : [];
      if (!Array.isArray(value.agentTodos)) state.agentTodos = [];
      if (!Array.isArray(value.linearWarnings)) state.linearWarnings = value.room?.warnings ?? [];
      this.recomputeTodos(state);
      return state;
    } catch {
      return emptyRoomState();
    }
  }

  private save(state: RoomState): void {
    const persisted: Partial<RoomState> = { ...state };
    delete persisted.todos;
    this.ctx.storage.sql.exec(
      "INSERT INTO room_state (id, data) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data",
      JSON.stringify(persisted),
    );
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (request.method === "GET" && request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      return this.openWebSocket();
    }
    if (path === "/init" && request.method === "POST") return this.initialize(request);
    if (path === "/authorize" && request.method === "POST") return this.authorize(request);
    if (path === "/status" && request.method === "GET") return Response.json(this.status());
    if (path === "/log" && request.method === "GET") return Response.json(this.log(Number(url.searchParams.get("limit"))));
    if (path === "/renew" && request.method === "POST") return this.renew(request);
    if (path === "/sync" && request.method === "POST") return this.syncNow();
    if (path === "/todos" && request.method === "PUT") return this.replaceAgentTodos(request);
    if (path === "/nudge" && request.method === "POST") return this.manualNudge(request);
    if (path === "/room" && request.method === "PATCH") return this.updateRoom(request);
    if (path === "/wipe" && request.method === "DELETE") return this.wipe();
    if (path === "/push" && request.method === "POST") return this.savePushSubscription(request);
    if (path === "/push" && request.method === "DELETE") return this.deletePushSubscription(request);
    return new Response("Not found", { status: 404 });
  }

  private async initialize(request: Request): Promise<Response> {
    const state = this.load();
    if (state.room) return Response.json({ error: "room_exists" }, { status: 409 });
    const input = await request.json() as RoomRecord | { room: RoomRecord; agentTodos?: Todo[] };
    const room = "room" in input ? input.room : input;
    if (!room.id || !room.agentKeyHash || !room.joinTokenHash) {
      return Response.json({ error: "invalid_room" }, { status: 400 });
    }
    state.room = room;
    if ("room" in input && Array.isArray(input.agentTodos)) state.agentTodos = input.agentTodos;
    this.recomputeTodos(state);
    this.save(state);
    await this.ctx.storage.setAlarm(Date.now() + ALARM_INTERVAL);
    return Response.json({ ok: true });
  }

  private async authorize(request: Request): Promise<Response> {
    const state = this.load();
    const room = state.room;
    if (!room) return Response.json({ ok: false }, { status: 404 });
    const body = (await request.json()) as { type?: unknown; token?: unknown };
    const expected =
      body.type === "agent" ? room.agentKeyHash : body.type === "phone" ? room.joinTokenHash : null;
    const ok = expected !== null && typeof body.token === "string" && await constantTimeHashMatch(body.token, expected);
    return Response.json({ ok, expired: room.expiresAt <= Date.now() });
  }

  private status(): Record<string, unknown> {
    const state = this.load();
    const room = state.room;
    if (!room) return { room: null };
    const phones = Object.values(state.phones);
    const sockets = this.openSockets();
    return {
      room: {
        id: room.id,
        name: room.name,
        timezone: room.timezone,
        expiresAt: room.expiresAt,
        createdAt: room.createdAt,
        lastSyncAt: room.lastSyncAt,
      },
      phones: {
        total: phones.length,
        online: new Set(sockets.map((socket) => this.phoneIdFor(socket)).filter(Boolean)).size,
        latestEnvAge: phones.reduce<number | null>((latest, phone) => {
          if (!phone.env) return latest;
          const age = Math.max(0, Date.now() - phone.env.ts);
          return latest === null ? age : Math.min(latest, age);
        }, null),
      },
      todosCount: state.todos.length,
      ready: this.publicReadyTodos(state.todos),
      warnings: room.warnings,
      sources: { linear: Boolean(room.linear), agentTodos: state.agentTodos.length },
    };
  }

  private log(limit: number): { nudges: NudgeRecord[] } {
    const state = this.load();
    const safeLimit = Number.isInteger(limit) && limit > 0 ? Math.min(200, limit) : 50;
    return { nudges: state.nudges.slice(-safeLimit).reverse() };
  }

  private async renew(request: Request): Promise<Response> {
    const state = this.load();
    if (!state.room) return Response.json({ error: "not_found" }, { status: 404 });
    const body = (await request.json()) as { days?: unknown };
    const days = typeof body.days === "number" && Number.isFinite(body.days) ? body.days : 30;
    state.room.expiresAt = Math.max(Date.now(), state.room.expiresAt) + Math.round(days) * 86_400_000;
    this.save(state);
    await this.ctx.storage.setAlarm(Date.now() + ALARM_INTERVAL);
    return Response.json({ expiresAt: state.room.expiresAt });
  }

  private async updateRoom(request: Request): Promise<Response> {
    const state = this.load();
    if (!state.room) return Response.json({ error: "not_found" }, { status: 404 });
    const body = (await request.json()) as {
      timezone?: string;
      linear?: (Partial<NonNullable<RoomRecord["linear"]>> & {
        teamKey?: string | null;
        projectId?: string | null;
        label?: string | null;
      }) | null;
    };
    if (body.timezone) state.room.timezone = body.timezone;
    if (body.linear === null) {
      delete state.room.linear;
      state.linearTodos = [];
      state.linearWarnings = [];
    } else if (body.linear) {
      const current = state.room.linear;
      const encryptedApiKey = body.linear.encryptedApiKey ?? current?.encryptedApiKey;
      if (!encryptedApiKey) return Response.json({ error: "invalid_linear" }, { status: 422 });
      const updatedLinear: NonNullable<RoomRecord["linear"]> = {
        encryptedApiKey,
        ...(current?.teamKey ? { teamKey: current.teamKey } : {}),
        ...(current?.projectId ? { projectId: current.projectId } : {}),
        ...(current?.label ? { label: current.label } : {}),
      };
      for (const key of ["teamKey", "projectId", "label"] as const) {
        if (body.linear[key] === null) delete updatedLinear[key];
        else if (typeof body.linear[key] === "string") updatedLinear[key] = body.linear[key];
      }
      state.room.linear = updatedLinear;
    }
    if (body.linear !== undefined) {
      if (body.linear !== null) state.linearWarnings = state.linearWarnings.filter((warning) => warning !== "linear_unauthorized");
      this.recomputeTodos(state);
      this.save(state);
      this.broadcastTodos(state.todos);
      return Response.json({ ok: true });
    }
    this.save(state);
    return Response.json({ ok: true });
  }

  private async replaceAgentTodos(request: Request): Promise<Response> {
    const state = this.load();
    if (!state.room) return Response.json({ error: "not_found" }, { status: 404 });
    const body = await request.json() as { todos?: unknown };
    if (!Array.isArray(body.todos)) return Response.json({ error: "invalid_todos" }, { status: 422 });
    state.agentTodos = body.todos as Todo[];
    this.recomputeTodos(state);
    this.save(state);
    this.broadcastTodos(state.todos);
    await this.matchAndDeliver({}, "sync");
    return Response.json({
      todosCount: state.todos.length,
      ready: this.publicReadyTodos(state.todos),
      warnings: state.room.warnings,
    });
  }

  private recomputeTodos(state: RoomState): void {
    const result = buildDag([...state.linearTodos, ...state.agentTodos]);
    state.todos = result.todos;
    if (state.room) state.room.warnings = [...new Set([...state.linearWarnings, ...result.warnings])];
  }

  private async wipe(): Promise<Response> {
    for (const socket of this.openSockets()) {
      try {
        socket.close(1000, "Room deleted");
      } catch {
        // The connection may already be closed.
      }
    }
    this.ctx.storage.sql.exec("DELETE FROM room_state");
    await this.ctx.storage.deleteAlarm();
    return Response.json({ ok: true });
  }

  private async savePushSubscription(request: Request): Promise<Response> {
    const body = (await request.json()) as {
      phoneId?: unknown;
      subscription?: PushSubscription;
    };
    if (
      typeof body.phoneId !== "string" ||
      !/^[\w-]{1,100}$/u.test(body.phoneId) ||
      !body.subscription ||
      typeof body.subscription.endpoint !== "string" ||
      typeof body.subscription.keys?.p256dh !== "string" ||
      typeof body.subscription.keys?.auth !== "string" ||
      body.subscription.endpoint.length > 2000
    ) {
      return Response.json({ error: "invalid_subscription" }, { status: 400 });
    }
    const state = this.load();
    if (!state.room) return Response.json({ error: "not_found" }, { status: 404 });
    if (!state.phones[body.phoneId]) {
      const now = Date.now();
      if (
        Object.keys(state.phones).length >= MAX_PHONES &&
        !this.evictStalePhone(state, now)
      ) {
        return Response.json({ error: "phone_limit" }, { status: 409 });
      }
      state.phones[body.phoneId] = { joinedAt: now, lastSeenAt: now };
    }
    state.push[body.phoneId] = body.subscription;
    this.save(state);
    return Response.json({ ok: true });
  }

  private evictStalePhone(state: RoomState, now: number): boolean {
    const connectedPhoneIds = new Set(this.connectedPhoneIds());
    const oldest = Object.entries(state.phones)
      .filter(
        ([phoneId, phone]) =>
          !connectedPhoneIds.has(phoneId) &&
          Number.isFinite(phone.lastSeenAt) &&
          phone.lastSeenAt < now - PHONE_STALE_MS,
      )
      .sort(([, first], [, second]) => first.lastSeenAt - second.lastSeenAt)[0];
    if (!oldest) return false;
    delete state.phones[oldest[0]];
    delete state.push[oldest[0]];
    return true;
  }

  private async deletePushSubscription(request: Request): Promise<Response> {
    const body = (await request.json()) as { phoneId?: unknown };
    if (typeof body.phoneId !== "string") return Response.json({ error: "invalid_phone" }, { status: 400 });
    const state = this.load();
    delete state.push[body.phoneId];
    this.save(state);
    return Response.json({ ok: true });
  }

  private async syncNow(): Promise<Response> {
    const original = this.load();
    const room = original.room;
    if (!room) return Response.json({ error: "not_found" }, { status: 404 });
    if (room.expiresAt <= Date.now()) return Response.json({ error: "expired" }, { status: 410 });
    if (!room.linear) {
      this.recomputeTodos(original);
      this.save(original);
      this.broadcastTodos(original.todos);
      await this.matchAndDeliver({}, "sync");
      return Response.json({
        source: "agent",
        todosCount: original.todos.length,
        ready: this.publicReadyTodos(original.todos),
        warnings: room.warnings,
      });
    }
    const fingerprint = linearConfigFingerprint(room);
    try {
      const apiKey = await decryptLinearKey(room.linear.encryptedApiKey, this.env.SESSION_SECRET);
      const result = await syncLinear(apiKey, room.linear);
      const latest = this.load();
      if (!latest.room || latest.room.id !== room.id) return Response.json({ error: "not_found" }, { status: 404 });
      if (linearConfigFingerprint(latest.room) !== fingerprint) {
        return Response.json({ error: "stale_linear_config" }, { status: 409 });
      }
      latest.linearTodos = result.todos;
      latest.linearWarnings = result.warnings;
      latest.room.lastSyncAt = Date.now();
      this.recomputeTodos(latest);
      this.save(latest);
      this.broadcastTodos(latest.todos);
      await this.matchAndDeliver({}, "sync");
      return Response.json({ todosCount: latest.todos.length, warnings: latest.room.warnings });
    } catch (error) {
      const latest = this.load();
      if (!latest.room || latest.room.id !== room.id) return Response.json({ error: "not_found" }, { status: 404 });
      if (linearConfigFingerprint(latest.room) !== fingerprint) {
        return Response.json({ error: "stale_linear_config" }, { status: 409 });
      }
      latest.room.lastSyncAt = Date.now();
      if (error instanceof LinearUnauthorizedError) {
        latest.linearWarnings = [...new Set([...latest.linearWarnings, "linear_unauthorized"])];
        this.recomputeTodos(latest);
        this.save(latest);
        return Response.json({ error: "linear_unauthorized", todosCount: latest.todos.length }, { status: 502 });
      }
      return Response.json({ error: "linear_sync_failed" }, { status: 502 });
    }
  }

  private async manualNudge(request: Request): Promise<Response> {
    const body = (await request.json()) as { text?: unknown; todoId?: unknown };
    if (typeof body.text !== "string" || body.text.length < 1 || body.text.length > 280) {
      return Response.json({ error: "invalid_text" }, { status: 400 });
    }
    const state = this.load();
    if (!state.room) return Response.json({ error: "not_found" }, { status: 404 });
    const todo =
      typeof body.todoId === "string" ? state.todos.find((candidate) => candidate.id === body.todoId) : undefined;
    if (body.todoId && !todo) return Response.json({ error: "unknown_todo" }, { status: 400 });
    const nudge: NudgeRecord = {
      id: crypto.randomUUID(),
      ...(todo ? { todoId: todo.id, url: todo.url } : {}),
      text: body.text,
      ts: Date.now(),
    };
    await this.recordAndDeliver(nudge);
    return Response.json({ id: nudge.id, ts: nudge.ts }, { status: 201 });
  }

  private async openWebSocket(): Promise<Response> {
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") {
      socket.close(1003, "Text messages only");
      return;
    }
    const parsed = parsePhoneMessage(message);
    if (!parsed) {
      socket.close(1008, "Invalid message");
      return;
    }
    const state = this.load();
    if (!state.room || state.room.expiresAt <= Date.now()) {
      socket.close(1008, "Room expired");
      return;
    }
    const attached = this.phoneIdFor(socket);
    if (parsed.type === "hello") {
      const now = Date.now();
      if (
        !state.phones[parsed.phoneId] &&
        Object.keys(state.phones).length >= MAX_PHONES &&
        !this.evictStalePhone(state, now)
      ) {
        socket.close(1008, "Room phone limit reached");
        return;
      }
      for (const open of this.openSockets()) {
        if (open !== socket && this.phoneIdFor(open) === parsed.phoneId) {
          try {
            open.close(1000, "Reconnected");
          } catch {
            // The previous socket may have already closed.
          }
        }
      }
      socket.serializeAttachment({ phoneId: parsed.phoneId } satisfies SocketAttachment);
      const phone = state.phones[parsed.phoneId] ?? { joinedAt: now, lastSeenAt: now };
      phone.lastSeenAt = now;
      state.phones[parsed.phoneId] = phone;
      this.save(state);
      this.send(socket, {
        type: "welcome",
        phoneId: parsed.phoneId,
        peers: this.connectedPhoneIds().filter((phoneId) => phoneId !== parsed.phoneId),
        iceServers: await this.iceServers(),
      });
      this.send(socket, { type: "history", nudges: state.nudges.slice(-20) });
      this.sendTodosTo(socket, state.todos);
      this.broadcast({ type: "peer-joined", phoneId: parsed.phoneId }, parsed.phoneId);
      return;
    }
    if (!attached || !state.phones[attached]) {
      socket.close(1008, "Send hello first");
      return;
    }
    const phone = state.phones[attached]!;
    phone.lastSeenAt = Date.now();
    if (parsed.type === "env") {
      if (Math.abs(Date.now() - parsed.ts) > 5 * 60 * 1000) return;
      phone.env = { lat: parsed.lat, lng: parsed.lng, accuracy: parsed.accuracy, ts: parsed.ts, tz: parsed.tz };
      state.phones[attached] = phone;
      this.save(state);
      await this.matchAndDeliver(
        { lat: parsed.lat, lng: parsed.lng, accuracy: parsed.accuracy },
        "heartbeat",
      );
      return;
    }
    const target = this.openSockets().find((candidate) => this.phoneIdFor(candidate) === parsed.to);
    if (target && parsed.to !== attached) {
      this.send(target, {
        type: "signal",
        from: attached,
        ...(parsed.sdp ? { sdp: parsed.sdp } : {}),
        ...(parsed.candidate ? { candidate: parsed.candidate } : {}),
      });
    }
  }

  webSocketClose(socket: WebSocket): void {
    const phoneId = this.phoneIdFor(socket);
    if (!phoneId || this.connectedPhoneIds().includes(phoneId)) return;
    this.broadcast({ type: "peer-left", phoneId }, phoneId);
  }

  webSocketError(socket: WebSocket): void {
    const phoneId = this.phoneIdFor(socket);
    if (phoneId && !this.connectedPhoneIds().includes(phoneId)) {
      this.broadcast({ type: "peer-left", phoneId }, phoneId);
    }
  }

  async alarm(): Promise<void> {
    const state = this.load();
    const room = state.room;
    if (!room) return;
    if (room.expiresAt <= Date.now()) {
      await this.wipe();
      return;
    }
    if (room.linear && Date.now() - room.lastSyncAt >= ALARM_INTERVAL) await this.syncNow();
    await this.matchAndDeliver({}, "alarm");
    const latest = this.load();
    if (latest.room) await this.ctx.storage.setAlarm(Date.now() + ALARM_INTERVAL);
  }

  private async matchAndDeliver(
    env: { lat?: number; lng?: number; accuracy?: number },
    source: "heartbeat" | "alarm" | "sync",
  ): Promise<void> {
    const state = this.load();
    const room = state.room;
    if (!room || room.expiresAt <= Date.now()) return;
    const matches = matchEnv(env, readySet(state.todos), Date.now(), room.timezone, state.lastNudged);
    const eligible = source === "heartbeat" ? matches : matches.filter((match) => match.reason !== "near");
    if (eligible.length === 0) return;
    const hasDeliveryTarget = (current: RoomState): boolean =>
      Object.keys(current.push).length > 0 ||
      this.openSockets().some((socket) => this.phoneIdFor(socket) !== null);
    if (!hasDeliveryTarget(state)) return;
    const selected: Array<{ match: Match; todo?: Todo; previousLastNudged?: number }> = [];
    const now = Date.now();
    for (const match of eligible) {
      if (now - (state.lastNudged[match.todoId] ?? 0) < 6 * 60 * 60 * 1000) continue;
      const previousLastNudged = state.lastNudged[match.todoId];
      state.lastNudged[match.todoId] = now;
      selected.push({ match, todo: state.todos.find((todo) => todo.id === match.todoId), previousLastNudged });
    }
    this.save(state);
    for (const { match, todo, previousLastNudged } of selected) {
      const distance = env.lat !== undefined && env.lng !== undefined && todo?.place
        ? Math.round(haversine(env.lat, env.lng, todo.place.lat, todo.place.lng))
        : undefined;
      const text = await nudgeText(todo, match.reason, distance, this.env);
      const latest = this.load();
      if (!hasDeliveryTarget(latest)) {
        if (latest.lastNudged[match.todoId] === now) {
          if (previousLastNudged === undefined) delete latest.lastNudged[match.todoId];
          else latest.lastNudged[match.todoId] = previousLastNudged;
          this.save(latest);
        }
        continue;
      }
      const nudge: NudgeRecord = {
        id: crypto.randomUUID(),
        todoId: match.todoId,
        ...(todo?.url ? { url: todo.url } : {}),
        text,
        ts: Date.now(),
      };
      await this.recordAndDeliver(nudge);
    }
  }

  private async recordAndDeliver(nudge: NudgeRecord): Promise<void> {
    const state = this.load();
    if (!state.room) return;
    state.nudges = [...state.nudges, nudge].slice(-MAX_NUDGES);
    this.save(state);
    const openSockets = this.openSockets().filter((socket) => this.phoneIdFor(socket) !== null);
    if (openSockets.length > 0) {
      this.broadcast({ type: "nudge", roomId: state.room.id, ...nudge });
      return;
    }
    const entries = Object.entries(state.push);
    for (const [phoneId, subscription] of entries) {
      try {
        const status = await sendWebPush(
          subscription,
          {
            title: "nudge",
            body: nudge.text,
            url: nudge.url ?? `/nudge/r/${state.room.id}`,
            roomId: state.room.id,
            id: nudge.id,
            ...(nudge.todoId ? { todoId: nudge.todoId } : {}),
            ts: nudge.ts,
          },
          this.env,
        );
        if (status === 404 || status === 410) {
          const latest = this.load();
          delete latest.push[phoneId];
          this.save(latest);
        }
      } catch {
        // A transient push service failure leaves the subscription available for retry.
      }
    }
  }

  private async iceServers(): Promise<RTCIceServer[]> {
    const servers: RTCIceServer[] = [{ urls: "stun:stun.cloudflare.com:3478" }];
    if (!this.env.TURN_KEY_ID || !this.env.TURN_KEY_API_TOKEN) return servers;
    try {
      const response = await fetch(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(this.env.TURN_KEY_ID)}/credentials/generate-ice-servers`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.env.TURN_KEY_API_TOKEN}`,
            "Content-Type": "application/json",
            "User-Agent": NUDGE_USER_AGENT,
          },
          body: JSON.stringify({ ttl: 86400 }),
          signal: AbortSignal.timeout(5_000),
        },
      );
      if (!response.ok) return servers;
      const payload = (await response.json()) as { iceServers?: RTCIceServer[] };
      return [...servers, ...(payload.iceServers ?? [])];
    } catch {
      return servers;
    }
  }

  private openSockets(): WebSocket[] {
    return this.ctx.getWebSockets().filter((socket) => socket.readyState === WebSocket.OPEN);
  }

  private phoneIdFor(socket: WebSocket): string | null {
    const attachment = socket.deserializeAttachment() as SocketAttachment | null;
    return attachment && typeof attachment.phoneId === "string" ? attachment.phoneId : null;
  }

  private connectedPhoneIds(): string[] {
    return [...new Set(this.openSockets().map((socket) => this.phoneIdFor(socket)).filter((id): id is string => !!id))];
  }

  private broadcast(message: ServerMessage, excludePhoneId?: string): void {
    for (const socket of this.openSockets()) {
      if (excludePhoneId && this.phoneIdFor(socket) === excludePhoneId) continue;
      this.send(socket, message);
    }
  }

  private send(socket: WebSocket, message: ServerMessage): void {
    try {
      socket.send(JSON.stringify(message));
    } catch {
      try {
        socket.close(1011, "Send failed");
      } catch {
        // The socket may already have closed.
      }
    }
  }

  private broadcastTodos(todos: Todo[]): void {
    this.broadcast({ type: "todos", ready: this.publicReadyTodos(todos) });
  }

  private sendTodosTo(socket: WebSocket, todos: Todo[]): void {
    this.send(socket, { type: "todos", ready: this.publicReadyTodos(todos) });
  }

  private publicReadyTodos(todos: Todo[]): Array<{ id: string; identifier: string; title: string; url: string }> {
    return readySet(todos)
      .map((todo, index) => ({ todo, index }))
      .sort((left, right) => {
        const priority = (todo: Todo): number => todo.dueDate !== undefined ? 0 : todo.place ? 1 : 2;
        const leftPriority = priority(left.todo);
        const rightPriority = priority(right.todo);
        const priorityDifference = leftPriority - rightPriority;
        if (priorityDifference !== 0) return priorityDifference;
        if (leftPriority === 0 && left.todo.dueDate !== right.todo.dueDate) {
          return left.todo.dueDate!.localeCompare(right.todo.dueDate!);
        }
        return left.index - right.index;
      })
      .map(({ todo }) => this.publicTodo(todo));
  }

  private publicTodo(todo: Todo): { id: string; identifier: string; title: string; url: string } {
    return { id: todo.id, identifier: todo.identifier, title: todo.title, url: todo.url };
  }
}

function haversine(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const radians = (degrees: number): number => (degrees * Math.PI) / 180;
  const dLat = radians(lat2 - lat1);
  const dLng = radians(lng2 - lng1);
  const value = Math.min(1,
    Math.sin(dLat / 2) ** 2 +
    Math.cos(radians(lat1)) * Math.cos(radians(lat2)) * Math.sin(dLng / 2) ** 2,
  );
  return 6_371_000 * 2 * Math.atan2(Math.sqrt(value), Math.sqrt(1 - value));
}
