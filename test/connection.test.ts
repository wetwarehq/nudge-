import { describe, expect, it } from "vitest";
import { isRoomFullClose } from "../client/connection";

describe("phone WebSocket close handling", () => {
  it("identifies only the room phone-limit policy close", () => {
    expect(isRoomFullClose({ code: 1008, reason: "Room phone limit reached" })).toBe(true);
    expect(isRoomFullClose({ code: 1008, reason: "Room expired" })).toBe(false);
    expect(isRoomFullClose({ code: 1008, reason: "Invalid message" })).toBe(false);
    expect(isRoomFullClose({ code: 1000, reason: "Room phone limit reached" })).toBe(false);
  });
});
