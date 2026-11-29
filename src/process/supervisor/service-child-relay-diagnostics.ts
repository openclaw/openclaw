import { performance } from "node:perf_hooks";
import type { Duplex, Readable } from "node:stream";
import {
  readServiceChildMessage,
  type ServiceChildAnchorMessage,
} from "./service-child-protocol.js";

type AnchorChannelState = "starting" | "active" | "closing" | "closed" | "identity-lost";

/**
 * Build the fallback message for an anchor channel that closed without a
 * matching closing receipt.
 *
 * The bare string was identical whether the anchor died before it ever emitted
 * `ready` or the receipt was lost after it, so a live failure could not be told
 * apart from a stalled handshake. The observable state now travels with it.
 */
export function describeMissingReceipt(
  state: AnchorChannelState,
  childExited: boolean,
  child: { exitCode: number | null; signalCode: NodeJS.Signals | null },
  childError: unknown,
  controlError: unknown,
  control: Duplex | null,
  lineage: Readable | null,
  useLinuxSubreaper: boolean,
  anchorPid: number | undefined,
  commandPid: number | undefined,
  generation: string,
  constructionStartedAt: number,
): string {
  return (
    "anchor channel closed without a matching closing receipt (" +
    "readiness=" +
    (state === "starting" ? "none" : "observed") +
    ", childExited=" +
    childExited +
    ", exitCode=" +
    (child.exitCode ?? "none") +
    ", exitSignal=" +
    (child.signalCode ?? "none") +
    ", observedError=" +
    (childError ? "process" : controlError ? "control" : "none") +
    ", controlEnded=" +
    (control?.readableEnded ?? false) +
    ", lineageEnded=" +
    (lineage?.readableEnded ?? false) +
    ", elapsedMs=" +
    Math.round(performance.now() - constructionStartedAt) +
    ", treeOwnership=" +
    (useLinuxSubreaper ? "linux-subreaper" : "process-group") +
    ", anchorPid=" +
    (anchorPid ?? "none") +
    ", commandPid=" +
    (commandPid ?? "none") +
    ", generation=" +
    generation +
    ")"
  );
}

/**
 * Route one inbound relay-channel frame on the POSIX relay host.
 *
 * Extracted from the relay host so its capped source stays within the
 * file-length budget; the host keeps every authority and passes its closures.
 */
export function routeRelayMessage(
  raw: unknown,
  useWindowsJobAnchor: boolean,
  generation: string,
  handleAnchorMessage: (message: ServiceChildAnchorMessage) => void,
  recordSignalError: (error: Error) => boolean,
  loseIdentity: (message: string) => void,
): void {
  const message = readServiceChildMessage(raw);
  if (!message || typeof message !== "object") {
    if (useWindowsJobAnchor) {
      loseIdentity("invalid anchor message");
    }
    return;
  }
  if (useWindowsJobAnchor) {
    if (!("sequence" in message)) {
      loseIdentity("invalid anchor message");
      return;
    }
    handleAnchorMessage(message);
    return;
  }
  if (message.generation !== generation) {
    return;
  }
  if (message.type === "relay-error") {
    if (!recordSignalError(new Error(message.error))) {
      loseIdentity(message.error);
    }
  }
}

export type { AnchorChannelState };
