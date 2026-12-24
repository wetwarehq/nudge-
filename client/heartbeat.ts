export type Heartbeat = {
  type: "env";
  lat: number;
  lng: number;
  accuracy: number;
  ts: number;
  tz: string;
};

export function startHeartbeat(
  onHeartbeat: (heartbeat: Heartbeat) => void,
  onError: (error: GeolocationPositionError) => void = () => undefined,
): () => void {
  if (!navigator.geolocation) throw new Error("unsupported");
  let lastSentAt = 0;
  const watchId = navigator.geolocation.watchPosition(
    (position) => {
      if (document.visibilityState !== "visible" || Date.now() - lastSentAt < 60_000) return;
      lastSentAt = Date.now();
      onHeartbeat({
        type: "env",
        lat: position.coords.latitude,
        lng: position.coords.longitude,
        accuracy: position.coords.accuracy,
        ts: position.timestamp,
        tz: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
      });
    },
    onError,
    { enableHighAccuracy: false, maximumAge: 30_000, timeout: 20_000 },
  );
  const visibility = (): void => {
    if (document.visibilityState === "visible") lastSentAt = Math.min(lastSentAt, Date.now() - 60_000);
  };
  document.addEventListener("visibilitychange", visibility);
  return () => {
    navigator.geolocation.clearWatch(watchId);
    document.removeEventListener("visibilitychange", visibility);
  };
}
