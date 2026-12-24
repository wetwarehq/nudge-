export function isRoomFullClose(event: Pick<CloseEvent, "code" | "reason">): boolean {
  return event.code === 1008 && event.reason === "Room phone limit reached";
}
