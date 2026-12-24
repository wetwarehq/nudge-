export type Heartbeat = {
  type: "env";
  lat: number;
  lng: number;
  accuracy: number;
  ts: number;
  tz: string;
};

export type HeartbeatController = {
  stop: () => void;
  flush: () => void;
};

export function startHeartbeat(
  onHeartbeat: (heartbeat: Heartbeat) => boolean,
  onError: (error: GeolocationPositionError) => void = () => undefined,
  onRecover: () => void = () => undefined,
): HeartbeatController {
  if (!navigator.geolocation) throw new Error("unsupported");
  let lastSentAt = 0;
  let latestHeartbeat: Heartbeat | null = null;
  let recovering = false;
  const sendLatest = (): void => {
    if (!latestHeartbeat || document.visibilityState !== "visible") return;
    if (onHeartbeat(latestHeartbeat)) {
      lastSentAt = Date.now();
      latestHeartbeat = null;
      if (recovering) {
        recovering = false;
        onRecover();
      }
    }
  };
  const watchId = navigator.geolocation.watchPosition(
    (position) => {
      if (document.visibilityState !== "visible" || Date.now() - lastSentAt < 60_000) return;
      latestHeartbeat = {
        type: "env",
        lat: position.coords.latitude,
        lng: position.coords.longitude,
        accuracy: position.coords.accuracy,
        ts: position.timestamp,
        tz: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
      };
      sendLatest();
    },
    (error) => {
      recovering = true;
      latestHeartbeat = null;
      onError(error);
    },
    { enableHighAccuracy: false, maximumAge: 30_000, timeout: 20_000 },
  );
  const visibility = (): void => {
    if (document.visibilityState === "visible") {
      lastSentAt = Math.min(lastSentAt, Date.now() - 60_000);
      sendLatest();
    }
  };
  document.addEventListener("visibilitychange", visibility);
  return {
    flush: sendLatest,
    stop: () => {
      navigator.geolocation.clearWatch(watchId);
      document.removeEventListener("visibilitychange", visibility);
    },
  };
}
