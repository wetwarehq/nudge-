import type { Todo } from "../shared/dag";
import type { SealedValue } from "./crypto";

export type LinearConfig = {
  encryptedApiKey: SealedValue;
  teamKey?: string;
  projectId?: string;
  label?: string;
};

export type RoomRecord = {
  id: string;
  name: string;
  timezone: string;
  expiresAt: number;
  agentKeyHash: string;
  joinTokenHash: string;
  linear?: LinearConfig;
  createdAt: number;
  lastSyncAt: number;
  warnings: string[];
};

export type StoredEnvironment = {
  lat: number;
  lng: number;
  accuracy: number;
  ts: number;
  tz: string;
};

export type PhoneState = {
  joinedAt: number;
  lastSeenAt: number;
  env?: StoredEnvironment;
};

export type NudgeRecord = {
  id: string;
  todoId?: string;
  text: string;
  url?: string;
  ts: number;
};

export type PushSubscription = {
  endpoint: string;
  keys: { p256dh: string; auth: string };
};

export type RoomState = {
  room: RoomRecord | null;
  phones: Record<string, PhoneState>;
  todos: Todo[];
  linearTodos: Todo[];
  agentTodos: Todo[];
  linearWarnings: string[];
  nudges: NudgeRecord[];
  lastNudged: Record<string, number>;
  push: Record<string, PushSubscription>;
};

export function emptyRoomState(): RoomState {
  return { room: null, phones: {}, todos: [], linearTodos: [], agentTodos: [], linearWarnings: [], nudges: [], lastNudged: {}, push: {} };
}
