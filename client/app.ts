import { isRoomFullClose } from "./connection";
import { startHeartbeat, type Heartbeat } from "./heartbeat";
import { RTCMesh } from "./rtc";

type Message =
  | { type: "welcome"; phoneId: string; peers: string[]; iceServers: RTCIceServer[] }
  | { type: "peer-joined"; phoneId: string }
  | { type: "peer-left"; phoneId: string }
  | { type: "signal"; from: string; sdp?: string; candidate?: RTCIceCandidateInit }
  | { type: "nudge"; roomId: string; id: string; todoId?: string; text: string; url?: string; ts: number }
  | { type: "history"; nudges: Array<{ id: string; todoId?: string; text: string; url?: string; ts: number }> }
  | { type: "todos"; ready: Array<{ id: string; identifier: string; title: string; url: string }> };

const root = document.querySelector<HTMLElement>("#app");
if (root) {
  const roomId = root.dataset.roomId ?? "";
  const keyName = `nudge:${roomId}:join`;
  let joinToken = localStorage.getItem(keyName);
  const fromFragment = new URLSearchParams(location.hash.slice(1)).get("k");
  if (fromFragment) {
    joinToken = fromFragment;
    localStorage.setItem(keyName, fromFragment);
    history.replaceState(null, "", location.pathname);
  }
  const phoneKey = `nudge:${roomId}:phone`;
  let phoneId = localStorage.getItem(phoneKey);
  if (!phoneId) {
    phoneId = crypto.randomUUID();
    localStorage.setItem(phoneKey, phoneId);
  }

  const startButton = document.querySelector<HTMLButtonElement>("#start")!;
  const message = document.querySelector<HTMLElement>("#message")!;
  const connectionLabel = document.querySelector<HTMLElement>("#connection")!;
  const feed = document.querySelector<HTMLUListElement>("#feed")!;
  const todos = document.querySelector<HTMLUListElement>("#todos")!;
  const todoCount = document.querySelector<HTMLElement>("#todo-count")!;
  const feedKey = `nudge:${roomId}:feed`;
  const clearedAtKey = `nudge:${roomId}:clearedAt`;
  const storedClearedAt = Number(localStorage.getItem(clearedAtKey));
  let clearedAt = Number.isFinite(storedClearedAt) ? storedClearedAt : 0;
  const seen = new Set<string>();
  let socket: WebSocket | null = null;
  let mesh: RTCMesh | null = null;
  let heartbeat: ReturnType<typeof startHeartbeat> | null = null;
  let retry = 0;
  let stopped = false;
  let connecting = false;

  const setStatus = (text: string, connected = false): void => {
    connectionLabel.textContent = text;
    connectionLabel.classList.toggle("connected", connected);
  };
  const saveNudge = (nudge: Extract<Message, { type: "nudge" }>, notify = true): void => {
    if (nudge.roomId !== roomId || nudge.ts <= clearedAt) return;
    if (seen.has(nudge.id)) return;
    seen.add(nudge.id);
    const items = JSON.parse(localStorage.getItem(feedKey) ?? "[]") as Array<{ id: string; text: string; url?: string; ts: number }>;
    const entry = { id: nudge.id, text: nudge.text, ...(nudge.url ? { url: nudge.url } : {}), ts: nudge.ts };
    const next = [entry, ...items.filter((item) => item.id !== nudge.id)].slice(0, 50);
    localStorage.setItem(feedKey, JSON.stringify(next));
    drawFeed(next);
    if (notify && "serviceWorker" in navigator) {
      void navigator.serviceWorker.ready.then((registration) => {
        registration.active?.postMessage({ type: "show", nudge });
      }).catch(() => undefined);
    }
  };
  const drawFeed = (items: Array<{ id: string; text: string; url?: string; ts: number }>): void => {
    feed.replaceChildren();
    if (!items.length) {
      const empty = document.createElement("li");
      empty.className = "empty";
      empty.textContent = "Nothing yet.";
      feed.appendChild(empty);
      return;
    }
    for (const item of items) {
      const element = document.createElement("li");
      element.textContent = item.text;
      const time = document.createElement("time");
      time.dateTime = new Date(item.ts).toISOString();
      time.textContent = new Date(item.ts).toLocaleString();
      element.appendChild(time);
      feed.appendChild(element);
    }
  };
  const drawTodos = (items: Array<{ id: string; identifier: string; title: string; url: string }>): void => {
    todos.replaceChildren();
    todoCount.textContent = String(items.length);
    if (!items.length) {
      const empty = document.createElement("li");
      empty.className = "empty";
      empty.textContent = "No ready tasks right now.";
      todos.appendChild(empty);
      return;
    }
    for (const todo of items.slice(0, 100)) {
      const item = document.createElement("li");
      const url = safeUrl(todo.url);
      const title = document.createElement(url ? "a" : "span");
      title.textContent = todo.title;
      if (url && title instanceof HTMLAnchorElement) {
        title.href = url;
        title.target = "_blank";
        title.rel = "noopener noreferrer";
      }
      const identifier = document.createElement("small");
      identifier.textContent = todo.identifier;
      item.appendChild(title);
      item.appendChild(identifier);
      todos.appendChild(item);
    }
  };
  const onPeerData = (value: unknown): void => {
    if (!isRecord(value) || value.type !== "presence") return;
  };
  const replaceSocket = (next: WebSocket): void => {
    const previous = socket;
    if (previous) {
      previous.onclose = null;
      previous.onmessage = null;
      previous.onopen = null;
      previous.onerror = null;
      previous.close();
    }
    socket = next;
  };
  const connect = async (): Promise<void> => {
    if (!joinToken) {
      setStatus("Invite needed");
      message.textContent = "Open your room invite link on this phone to join.";
      startButton.disabled = true;
      return;
    }
    if (
      connecting ||
      socket?.readyState === WebSocket.OPEN ||
      socket?.readyState === WebSocket.CONNECTING
    ) return;
    connecting = true;
    stopped = false;
    setStatus("Connecting");
    try {
      const iceResponse = await fetch(`/nudge/r/${encodeURIComponent(roomId)}/ice?k=${encodeURIComponent(joinToken)}`, { cache: "no-store" });
      if (iceResponse.status === 410) throw new Error("This room has expired.");
      if (!iceResponse.ok) throw new Error("Could not join this room. Check the invite and try again.");
      const ice = await iceResponse.json() as { iceServers: RTCIceServer[] };
      const nextSocket = new WebSocket(`${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/nudge/r/${encodeURIComponent(roomId)}/ws?k=${encodeURIComponent(joinToken)}`);
      replaceSocket(nextSocket);
      nextSocket.onopen = () => {
        if (socket !== nextSocket) return;
        setStatus("Connected", true);
        nextSocket.send(JSON.stringify({ type: "hello", phoneId }));
      };
      nextSocket.onmessage = (event: MessageEvent<string>) => {
        if (socket !== nextSocket) return;
        let incoming: Message;
        try {
          incoming = JSON.parse(event.data) as Message;
        } catch {
          return;
        }
        if (incoming.type === "welcome") {
          retry = 0;
          mesh?.close();
          mesh = new RTCMesh(phoneId!, incoming.iceServers.length ? incoming.iceServers : ice.iceServers, (signal) => {
            if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(signal));
          }, onPeerData);
          for (const peerId of incoming.peers) mesh.add(peerId);
          heartbeat?.flush();
        } else if (incoming.type === "history") {
          for (const nudge of incoming.nudges) {
            saveNudge({ type: "nudge", roomId, ...nudge }, false);
          }
        } else if (incoming.type === "peer-joined") {
          mesh?.add(incoming.phoneId);
        } else if (incoming.type === "peer-left") {
          mesh?.remove(incoming.phoneId);
        } else if (incoming.type === "signal") {
          void mesh?.receive(incoming.from, incoming);
        } else if (incoming.type === "nudge") {
          saveNudge(incoming);
        } else if (incoming.type === "todos") {
          drawTodos(incoming.ready);
        }
      };
      nextSocket.onclose = (event: CloseEvent) => {
        if (socket !== nextSocket) return;
        mesh?.close();
        if (isRoomFullClose(event)) {
          stopped = true;
          setStatus("Room full");
          message.textContent = "This room already has 4 phones. Close Nudge on another phone and tap Start.";
          startButton.disabled = false;
          return;
        }
        setStatus("Reconnecting");
        if (!stopped) window.setTimeout(() => void connect(), Math.min(30_000, 1_000 * 2 ** retry++));
      };
      nextSocket.onerror = () => {
        if (socket === nextSocket) setStatus("Connection issue");
      };
    } catch (error) {
      setStatus("Offline");
      message.textContent = error instanceof Error ? error.message : "Could not connect.";
      if (!stopped) window.setTimeout(() => void connect(), Math.min(30_000, 1_000 * 2 ** retry++));
    } finally {
      connecting = false;
    }
  };
  const sendHeartbeat = (heartbeat: Heartbeat): boolean => {
    if (document.visibilityState !== "visible" || socket?.readyState !== WebSocket.OPEN) return false;
    try {
      socket.send(JSON.stringify(heartbeat));
      return true;
    } catch {
      return false;
    }
  };
  const subscribePush = async (): Promise<void> => {
    if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window) || Notification.permission !== "granted") return;
    const publicKey = root.dataset.vapidKey ?? "";
    if (!publicKey) return;
    try {
      const registration = await navigator.serviceWorker.register("/nudge/sw.js", { scope: "/nudge/" });
      await navigator.serviceWorker.ready;
      let subscription = await registration.pushManager.getSubscription();
      if (!subscription) {
        subscription = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: decodeKey(publicKey),
        });
      }
      await fetch(`/nudge/r/${encodeURIComponent(roomId)}/push?k=${encodeURIComponent(joinToken!)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phoneId, subscription: subscription.toJSON() }),
      });
    } catch {
      message.textContent = "Connected. Push setup failed; keep Nudge open for reminders.";
    }
  };

  const savedNudges = JSON.parse(localStorage.getItem(feedKey) ?? "[]") as Array<{ id: string; text: string; url?: string; ts: number }>;
  const visibleNudges = savedNudges.filter((item) => item.ts > clearedAt);
  if (visibleNudges.length !== savedNudges.length) localStorage.setItem(feedKey, JSON.stringify(visibleNudges));
  drawFeed(visibleNudges);
  for (const item of visibleNudges) seen.add(item.id);
  if ("serviceWorker" in navigator) {
    void navigator.serviceWorker.register("/nudge/sw.js", { scope: "/nudge/" }).catch(() => undefined);
  }
  if (!/iPad|iPhone|iPod/u.test(navigator.userAgent)) document.querySelector("#install-hint")?.remove();
  startButton.addEventListener("click", async () => {
    if (
      connecting ||
      socket?.readyState === WebSocket.OPEN ||
      socket?.readyState === WebSocket.CONNECTING
    ) return;
    startButton.disabled = true;
    message.textContent = "Connecting to your room…";
    try {
      if (!("Notification" in window)) {
        message.textContent = "This browser does not support notifications. Keep Nudge open to receive reminders.";
      } else if (Notification.permission === "default") {
        try {
          await Notification.requestPermission();
        } catch {
          message.textContent = "Notifications could not be enabled. You can still use Nudge while it is open.";
        }
      }
      await connect();
      if ("Notification" in window && Notification.permission === "denied") {
        message.textContent = "Notifications are off. You can still receive nudges while this page is open.";
      } else if ("Notification" in window && (!("serviceWorker" in navigator) || !("PushManager" in window))) {
        message.textContent = "Push notifications are unsupported here. Keep Nudge open for reminders.";
      } else if ("Notification" in window) {
        message.textContent = "Room connected. Location is checked only while this page is visible.";
      }
      try {
        heartbeat?.stop();
        heartbeat = startHeartbeat(sendHeartbeat, (error) => {
          if (error.code === error.PERMISSION_DENIED) {
            message.textContent = "Location is denied. Time-based reminders will still arrive.";
          } else {
            message.textContent = "Location is unavailable. Time-based reminders will still arrive.";
          }
        }, () => {
          message.textContent = "Room connected. Location is checked only while this page is visible.";
        });
      } catch {
        message.textContent = "Location is unavailable. Time-based reminders will still arrive.";
      }
      await subscribePush();
    } finally {
      startButton.disabled = false;
    }
  });
  document.querySelector<HTMLButtonElement>("#clear")?.addEventListener("click", () => {
    const currentNudges = JSON.parse(localStorage.getItem(feedKey) ?? "[]") as Array<{ ts: number }>;
    clearedAt = currentNudges.reduce(
      (latest, nudge) => Number.isFinite(nudge.ts) ? Math.max(latest, nudge.ts) : latest,
      clearedAt,
    );
    localStorage.setItem(clearedAtKey, String(clearedAt));
    localStorage.removeItem(feedKey);
    seen.clear();
    drawFeed([]);
  });
  window.addEventListener("pagehide", () => {
    stopped = true;
    heartbeat?.stop();
    mesh?.close();
    socket?.close();
  });
  navigator.serviceWorker?.addEventListener("message", (event: MessageEvent) => {
    if (
      event.data?.type === "push" &&
      event.data.roomId === roomId &&
      event.data.nudge?.roomId === roomId
    ) {
      saveNudge(event.data.nudge as Extract<Message, { type: "nudge" }>, false);
    }
  });
}

function decodeKey(value: string): ArrayBuffer {
  const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4));
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  const result = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(result).set(bytes);
  return result;
}

function safeUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
