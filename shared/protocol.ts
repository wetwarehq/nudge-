export type IceCandidate = {
  candidate: string;
  sdpMid: string | null;
  sdpMLineIndex: number | null;
  usernameFragment?: string | null;
};

export type PhoneMessage =
  | { type: "hello"; phoneId: string }
  | { type: "env"; lat: number; lng: number; accuracy: number; ts: number; tz: string }
  | { type: "signal"; to: string; sdp?: string; candidate?: IceCandidate };

export type ServerMessage =
  | { type: "welcome"; phoneId: string; peers: string[]; iceServers: RTCIceServer[] }
  | { type: "peer-joined"; phoneId: string }
  | { type: "peer-left"; phoneId: string }
  | { type: "signal"; from: string; sdp?: string; candidate?: IceCandidate }
  | { type: "nudge"; roomId: string; id: string; todoId?: string; text: string; url?: string; ts: number }
  | { type: "history"; nudges: Array<{ id: string; todoId?: string; text: string; url?: string; ts: number }> }
  | { type: "todos"; ready: Array<{ id: string; identifier: string; title: string; url: string }> };

export const MAX_MESSAGE_BYTES = 16 * 1024;

export function parsePhoneMessage(raw: string): PhoneMessage | null {
  if (new TextEncoder().encode(raw).byteLength > MAX_MESSAGE_BYTES) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(value) || typeof value.type !== "string") return null;
  if (value.type === "hello") {
    return hasOnlyKeys(value, ["type", "phoneId"]) &&
      typeof value.phoneId === "string" &&
      validId(value.phoneId)
      ? { type: "hello", phoneId: value.phoneId }
      : null;
  }
  if (value.type === "env") {
    if (
      hasOnlyKeys(value, ["type", "lat", "lng", "accuracy", "ts", "tz"]) &&
      finite(value.lat) &&
      value.lat >= -90 &&
      value.lat <= 90 &&
      finite(value.lng) &&
      value.lng >= -180 &&
      value.lng <= 180 &&
      finite(value.accuracy) &&
      value.accuracy >= 0 &&
      value.accuracy <= 100_000 &&
      finite(value.ts) &&
      typeof value.tz === "string" &&
      value.tz.length <= 80
    ) {
      try {
        new Intl.DateTimeFormat("en", { timeZone: value.tz });
        return { type: "env", lat: value.lat, lng: value.lng, accuracy: value.accuracy, ts: value.ts, tz: value.tz };
      } catch {
        return null;
      }
    }
    return null;
  }
  if (value.type === "signal") {
    const candidate = validIceCandidate(value.candidate) ? value.candidate : undefined;
    if (
      hasOnlyKeys(value, ["type", "to", "sdp", "candidate"]) &&
      typeof value.to === "string" &&
      validId(value.to) &&
      (value.sdp === undefined || (typeof value.sdp === "string" && value.sdp.length <= 12_000)) &&
      (value.candidate === undefined || candidate !== undefined) &&
      (typeof value.sdp === "string" || candidate !== undefined)
    ) {
      return {
        type: "signal",
        to: value.to,
        ...(typeof value.sdp === "string" ? { sdp: value.sdp } : {}),
        ...(candidate ? { candidate } : {}),
      };
    }
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function validId(value: string): boolean {
  return /^[\w-]{1,100}$/.test(value);
}

function validIceCandidate(value: unknown): value is IceCandidate {
  return isRecord(value) &&
    hasOnlyKeys(value, ["candidate", "sdpMid", "sdpMLineIndex", "usernameFragment"]) &&
    typeof value.candidate === "string" &&
    value.candidate.length <= 2_048 &&
    (value.sdpMid === null || (typeof value.sdpMid === "string" && value.sdpMid.length <= 64)) &&
    (value.sdpMLineIndex === null || (typeof value.sdpMLineIndex === "number" && Number.isInteger(value.sdpMLineIndex))) &&
    (value.usernameFragment === undefined ||
      value.usernameFragment === null ||
      (typeof value.usernameFragment === "string" && value.usernameFragment.length <= 256));
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}
