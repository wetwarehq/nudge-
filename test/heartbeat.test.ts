import { afterEach, describe, expect, it, vi } from "vitest";
import { startHeartbeat, type Heartbeat } from "../client/heartbeat";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("location heartbeat", () => {
  it("recovers after a location error only when a fix is sent", () => {
    let onSuccess: PositionCallback | undefined;
    let onGeoError: PositionErrorCallback | undefined;
    const clearWatch = vi.fn();
    const geolocation = {
      watchPosition: (success: PositionCallback, error?: PositionErrorCallback) => {
        onSuccess = success;
        onGeoError = error;
        return 12;
      },
      clearWatch,
    };
    vi.stubGlobal("document", {
      visibilityState: "visible",
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal("navigator", { geolocation });

    const sendHeartbeat = vi.fn((_heartbeat: Heartbeat) => false);
    const onError = vi.fn();
    const onRecover = vi.fn();
    const controller = startHeartbeat(sendHeartbeat, onError, onRecover);
    const error = { code: 2, message: "position unavailable" } as GeolocationPositionError;
    const position = (timestamp: number): GeolocationPosition => ({
      coords: { latitude: 1, longitude: 2, accuracy: 10 } as GeolocationCoordinates,
      timestamp,
    } as GeolocationPosition);
    onSuccess?.(position(1_000));
    onGeoError?.(error);
    onSuccess?.(position(2_000));

    expect(onError).toHaveBeenCalledWith(error);
    expect(onRecover).not.toHaveBeenCalled();
    expect(sendHeartbeat.mock.calls[1]?.[0].ts).toBe(2_000);
    sendHeartbeat.mockReturnValue(true);
    controller.flush();

    expect(onRecover).toHaveBeenCalledOnce();
    expect(sendHeartbeat).toHaveBeenCalledTimes(3);
    expect(sendHeartbeat.mock.calls[2]?.[0].ts).toBe(2_000);
    controller.stop();
    expect(clearWatch).toHaveBeenCalledWith(12);
  });
});
