import type { SessionProjectionEntry } from "@openclaw/gateway-client/browser";
import {
  readPrivateCommandDisplay,
  removePrivateCommandDisplay,
  retainPrivateCommandEntries,
} from "../../../../src/shared/private-command-display.js";
import {
  readPairingQrContent,
  removePairingQrContent,
  retainPairingQrEntries,
} from "./pairing-qr.ts";

export function hasPrivateChatDisplay(message: unknown): boolean {
  return (
    readPrivateCommandDisplay(message) !== undefined || readPairingQrContent(message).length > 0
  );
}

export function removePrivateChatDisplay(message: unknown): unknown {
  return removePairingQrContent(removePrivateCommandDisplay(message));
}

export function retainPrivateChatEntries(
  previous: readonly SessionProjectionEntry[],
  incoming: readonly SessionProjectionEntry[],
): readonly SessionProjectionEntry[] {
  return retainPrivateCommandEntries(
    previous,
    retainPairingQrEntries(previous, incoming),
    removePrivateChatDisplay,
  );
}
