import type { Todo } from "./dag";

export type Match = {
  todoId: string;
  reason: "due" | "overdue" | "near";
};

export type Environment = {
  lat?: number;
  lng?: number;
  accuracy?: number;
};

const SIX_HOURS = 6 * 60 * 60 * 1000;
const DAY = 24 * 60 * 60 * 1000;

function zonedParts(timestamp: number, timeZone: string): Record<string, number> {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(timestamp);
  return Object.fromEntries(parts.filter((part) => part.type !== "literal").map((part) => [part.type, Number(part.value)]));
}

function dueEndUtc(dueDate: string, timeZone: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) return null;
  const [year, month, day] = dueDate.split("-").map(Number);
  const valid = new Date(Date.UTC(year!, month! - 1, day!));
  if (valid.getUTCFullYear() !== year || valid.getUTCMonth() + 1 !== month || valid.getUTCDate() !== day) {
    return null;
  }
  const localTarget = Date.UTC(year, month - 1, day, 23, 59, 59);
  let candidate = localTarget;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const actual = zonedParts(candidate, timeZone);
    const represented = Date.UTC(actual.year!, actual.month! - 1, actual.day!, actual.hour!, actual.minute!, actual.second!);
    candidate += localTarget - represented;
  }
  return Number.isFinite(candidate) ? candidate : null;
}

function distanceMeters(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const radians = (degrees: number): number => (degrees * Math.PI) / 180;
  const dLat = radians(bLat - aLat);
  const dLng = radians(bLng - aLng);
  const x = Math.min(1,
    Math.sin(dLat / 2) ** 2 +
    Math.cos(radians(aLat)) * Math.cos(radians(bLat)) * Math.sin(dLng / 2) ** 2,
  );
  return 6_371_000 * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}

export function matchEnv(
  env: Environment,
  ready: Todo[],
  now: number,
  timeZone: string,
  lastNudged: Record<string, number>,
): Match[] {
  const matches: Match[] = [];
  for (const todo of ready) {
    if (now - (lastNudged[todo.id] ?? 0) < SIX_HOURS) continue;
    let reason: Match["reason"] | undefined;
    if (todo.dueDate) {
      const dueAt = dueEndUtc(todo.dueDate, timeZone);
      if (dueAt !== null) {
        if (dueAt < now) reason = "overdue";
        else if (dueAt <= now + DAY) reason = "due";
      }
    }
    if (
      !reason &&
      todo.place &&
      env.lat !== undefined &&
      env.lng !== undefined &&
      env.accuracy !== undefined &&
      env.accuracy <= 500 &&
      distanceMeters(env.lat, env.lng, todo.place.lat, todo.place.lng) <= (todo.place.radiusM ?? 200)
    ) {
      reason = "near";
    }
    if (reason) matches.push({ todoId: todo.id, reason });
  }
  return matches;
}
