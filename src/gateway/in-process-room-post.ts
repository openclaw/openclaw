import type { ConversationAuthority } from "../config/sessions/conversation-authority.types.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

export type RoomPostFence = {
  authority: ConversationAuthority;
  origin: string;
  signal?: AbortSignal;
  onClaimed: () => void;
};
const fences = resolveGlobalSingleton(
  Symbol.for("openclaw.roomPostFences"),
  () => new WeakMap<object, RoomPostFence>(),
);

export function bindRoomPostFence<T extends object>(params: T, fence: RoomPostFence): T {
  fences.set(params, fence);
  return params;
}

export function getRoomPostFence(params: object): RoomPostFence | undefined {
  return fences.get(params);
}
