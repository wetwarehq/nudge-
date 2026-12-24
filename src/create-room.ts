import { encryptLinearKey, randomToken, sha256 } from "./crypto";
import type { LinearConfig, RoomRecord } from "./model";

export type CreateRoomInput = {
  name: string;
  timezone: string;
  linear?: {
    apiKey: string;
    teamKey?: string;
    projectId?: string;
    label?: string;
  };
};

export type RoomRegistration = {
  room: RoomRecord;
  agentKey: string;
  joinToken: string;
};

export async function buildRoomRegistration(
  env: Pick<Env, "SESSION_SECRET" | "ROOM_DAYS">,
  input: CreateRoomInput,
  now = Date.now(),
): Promise<RoomRegistration> {
  const roomId = randomToken(16);
  const agentKey = randomToken(32);
  const joinToken = randomToken(32);
  const linear: LinearConfig | undefined = input.linear ? {
    encryptedApiKey: await encryptLinearKey(input.linear.apiKey, env.SESSION_SECRET),
    ...(input.linear.teamKey ? { teamKey: input.linear.teamKey } : {}),
    ...(input.linear.projectId ? { projectId: input.linear.projectId } : {}),
    ...(input.linear.label ? { label: input.linear.label } : {}),
  } : undefined;
  return {
    room: {
      id: roomId,
      name: input.name,
      timezone: input.timezone,
      expiresAt: now + (Number(env.ROOM_DAYS) || 30) * 86_400_000,
      agentKeyHash: await sha256(agentKey),
      joinTokenHash: await sha256(joinToken),
      ...(linear ? { linear } : {}),
      createdAt: now,
      lastSyncAt: now,
      warnings: [],
    },
    agentKey,
    joinToken,
  };
}
