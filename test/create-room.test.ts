import { describe, expect, it } from "vitest";
import { buildRoomRegistration } from "../src/create-room";
import { decryptLinearKey, sha256 } from "../src/crypto";

describe("room registration", () => {
  it("returns random credentials while storing only token hashes and an encrypted Linear key", async () => {
    const now = Date.parse("2025-03-01T00:00:00Z");
    const registration = await buildRoomRegistration(
      { SESSION_SECRET: "test-session-secret-long-enough", ROOM_DAYS: "30" },
      {
        name: "Walk reminders",
        timezone: "America/Los_Angeles",
        linear: { apiKey: "lin_secret_example", teamKey: "ENG" },
      },
      now,
    );
    expect(registration.room.id).toMatch(/^[A-Za-z0-9_-]{22}$/u);
    expect(registration.agentKey).toHaveLength(43);
    expect(registration.joinToken).toHaveLength(43);
    expect(registration.room.agentKeyHash).toBe(await sha256(registration.agentKey));
    expect(registration.room.joinTokenHash).toBe(await sha256(registration.joinToken));
    expect(JSON.stringify(registration.room)).not.toContain(registration.agentKey);
    expect(JSON.stringify(registration.room)).not.toContain(registration.joinToken);
    expect(JSON.stringify(registration.room)).not.toContain("lin_secret_example");
    expect(await decryptLinearKey(registration.room.linear!.encryptedApiKey, "test-session-secret-long-enough")).toBe(
      "lin_secret_example",
    );
    expect(registration.room.expiresAt).toBe(now + 30 * 86_400_000);
  });

  it("registers a room without Linear", async () => {
    const registration = await buildRoomRegistration(
      { SESSION_SECRET: "test-session-secret-long-enough", ROOM_DAYS: "30" },
      { name: "Agent room", timezone: "UTC" },
      1_700_000_000_000,
    );
    expect(registration.room.linear).toBeUndefined();
  });
});
