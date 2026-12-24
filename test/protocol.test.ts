import { describe, expect, it } from "vitest";
import { MAX_MESSAGE_BYTES, parsePhoneMessage } from "../shared/protocol";

describe("phone protocol validation", () => {
  it("accepts valid hello, environment and signaling messages", () => {
    expect(parsePhoneMessage('{"type":"hello","phoneId":"p_123"}')).toEqual({ type: "hello", phoneId: "p_123" });
    expect(parsePhoneMessage('{"type":"env","lat":37.7,"lng":-122.4,"accuracy":20,"ts":1,"tz":"UTC"}')?.type).toBe("env");
    const candidate = {
      candidate: "candidate",
      sdpMid: "0",
      sdpMLineIndex: 0,
      usernameFragment: "ufrag",
    };
    expect(parsePhoneMessage(JSON.stringify({ type: "signal", to: "phone_2", candidate }))).toEqual({
      type: "signal",
      to: "phone_2",
      candidate,
    });
    expect(parsePhoneMessage(JSON.stringify({
      type: "signal",
      to: "phone_2",
      candidate: { candidate: "", sdpMid: null, sdpMLineIndex: null, usernameFragment: null },
    }))).not.toBeNull();
  });

  it("rejects malformed JSON, non-object values and payloads over the byte limit", () => {
    expect(parsePhoneMessage("{")).toBeNull();
    expect(parsePhoneMessage("null")).toBeNull();
    expect(parsePhoneMessage("x".repeat(MAX_MESSAGE_BYTES + 1))).toBeNull();
  });

  it("rejects hello messages with missing or invalid phone ids", () => {
    expect(parsePhoneMessage('{"type":"hello"}')).toBeNull();
    expect(parsePhoneMessage('{"type":"hello","phoneId":"not valid!"}')).toBeNull();
    expect(parsePhoneMessage('{"type":"hello","phoneId":"phone","extra":true}')).toBeNull();
  });

  it("rejects out-of-range, incomplete or invalid-timezone heartbeats", () => {
    expect(parsePhoneMessage('{"type":"env","lat":91,"lng":0,"accuracy":1,"ts":1,"tz":"UTC"}')).toBeNull();
    expect(parsePhoneMessage('{"type":"env","lat":0,"lng":181,"accuracy":1,"ts":1,"tz":"UTC"}')).toBeNull();
    expect(parsePhoneMessage('{"type":"env","lat":0,"lng":0,"accuracy":-1,"ts":1,"tz":"UTC"}')).toBeNull();
    expect(parsePhoneMessage('{"type":"env","lat":0,"lng":0,"accuracy":100001,"ts":1,"tz":"UTC"}')).toBeNull();
    expect(parsePhoneMessage('{"type":"env","lat":0,"lng":0,"accuracy":1,"ts":"now","tz":"UTC"}')).toBeNull();
    expect(parsePhoneMessage('{"type":"env","lat":0,"lng":0,"accuracy":1,"ts":1,"tz":"UTC","extra":true}')).toBeNull();
    expect(parsePhoneMessage('{"type":"env","lat":0,"lng":0,"accuracy":1,"ts":1}')).toBeNull();
    expect(parsePhoneMessage('{"type":"env","lat":1e999,"lng":0,"accuracy":1,"ts":1,"tz":"UTC"}')).toBeNull();
    expect(parsePhoneMessage('{"type":"env","lat":0,"lng":0,"accuracy":1,"ts":1,"tz":"No/Such_Zone"}')).toBeNull();
  });

  it("rejects incomplete and oversized signals", () => {
    expect(parsePhoneMessage('{"type":"signal","to":"peer"}')).toBeNull();
    expect(parsePhoneMessage('{"type":"signal","to":"bad peer","sdp":"offer"}')).toBeNull();
    const candidate = { candidate: "candidate", sdpMid: "0", sdpMLineIndex: 0, usernameFragment: null };
    expect(parsePhoneMessage(JSON.stringify({ type: "signal", to: "peer", candidate, extra: true }))).toBeNull();
    expect(parsePhoneMessage(JSON.stringify({ type: "signal", to: "peer", sdp: "x".repeat(12_001) }))).toBeNull();
    expect(parsePhoneMessage(JSON.stringify({
      type: "signal",
      to: "peer",
      candidate: { ...candidate, candidate: "x".repeat(2_049) },
    }))).toBeNull();
    expect(parsePhoneMessage(JSON.stringify({
      type: "signal",
      to: "peer",
      candidate: { ...candidate, candidate: "x".repeat(2_048) },
    }))).not.toBeNull();
    expect(parsePhoneMessage(JSON.stringify({ type: "signal", to: "peer", candidate: "candidate" }))).toBeNull();
    expect(parsePhoneMessage(JSON.stringify({
      type: "signal",
      to: "peer",
      candidate: { ...candidate, sdpMid: "x".repeat(65) },
    }))).toBeNull();
    expect(parsePhoneMessage(JSON.stringify({
      type: "signal",
      to: "peer",
      candidate: { ...candidate, sdpMLineIndex: 0.5 },
    }))).toBeNull();
    expect(parsePhoneMessage(JSON.stringify({
      type: "signal",
      to: "peer",
      candidate: { ...candidate, sdpMLineIndex: "0" },
    }))).toBeNull();
    expect(parsePhoneMessage(JSON.stringify({
      type: "signal",
      to: "peer",
      candidate: { candidate: "candidate", sdpMLineIndex: 0, usernameFragment: null },
    }))).toBeNull();
    expect(parsePhoneMessage(JSON.stringify({
      type: "signal",
      to: "peer",
      candidate: { ...candidate, extra: true },
    }))).toBeNull();
  });
});
