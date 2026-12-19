import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { openSameOriginWindow } from "../open-external-url.ts";
import { listen } from "../reactive/listener.ts";
import type { Membership } from "./membership.ts";

export function openMemberKit(inventory: Membership, receive: (key: string | null) => void) {
  const member = inventory.members.find((row) => row.accountId === inventory.accountId);
  if (inventory.role !== "member" || !member?.grantId) {
    return undefined;
  }
  const popup = openSameOriginWindow("/_loader/v2.html?member-kit");
  if (!popup) {
    return undefined;
  }
  function stop() {
    removeListener();
    popup?.close();
  }
  function onMessage(event: MessageEvent<unknown>) {
    const data = event.data;
    if (
      event.origin !== location.origin ||
      event.source !== popup ||
      !isRecord(data) ||
      data.type !== "ocl-v2-member-kit"
    ) {
      return;
    }
    stop();
    receive(
      data.clawId === inventory.clawId &&
        data.generation === inventory.generation &&
        data.accountId === inventory.accountId &&
        data.grantId === member?.grantId &&
        data.rootPin === inventory.rootPin &&
        typeof data.recoveryKey === "string" &&
        /^[A-Za-z0-9_-]{3456}$/.test(data.recoveryKey)
        ? data.recoveryKey
        : null,
    );
  }
  const removeListener = listen(window, "message", onMessage);
  return stop;
}
