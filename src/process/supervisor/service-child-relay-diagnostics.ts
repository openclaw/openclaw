import { performance } from "node:perf_hooks";
import type { Duplex, Readable } from "node:stream";
import { isPidDefinitelyDead } from "../../shared/pid-alive.js";
import {
  readServiceChildMessage,
  type ServiceChildAnchorMessage,
} from "./service-child-protocol.js";

type AnchorChannelState = "starting" | "active" | "closing" | "closed" | "identity-lost";

/**
 * Cheap liveness read for the direct child when its exit was never observed.
 * The POSIX relay host's direct child IS the group anchor in linux-subreaper
 * mode, so `unknown` (no anchor pid to probe) and `false` (proven-dead) are
 * distinct from a live anchor on the other side of a broken control channel.
 */
function describeAnchorAlive(
  childExited: boolean,
  anchorPid: number | undefined,
): "true" | "false" | "unknown" {
  if (childExited) {
    return "false";
  }
  if (anchorPid === undefined) {
    return "unknown";
  }
  return isPidDefinitelyDead(anchorPid) ? "false" : "true";
}

/**
 * Build the fallback message for an anchor channel that closed without a
 * matching closing receipt.
 *
 * The bare string was identical whether the anchor died before it ever emitted
 * `ready` or the receipt was lost after it, so a live failure could not be told
 * apart from a stalled handshake. The observable state now travels with it,
 * including whether the direct child (the group anchor on linux-subreaper) was
 * seen to exit, its liveness when it was not, and whether the control channel
 * ended in a clean EOF or an error.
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
    ", anchorExited=" +
    childExited +
    ", exitCode=" +
    (child.exitCode ?? "none") +
    ", exitSignal=" +
    (child.signalCode ?? "none") +
    ", observedError=" +
    (childError ? "process" : controlError ? "control" : "none") +
    ", controlEnded=" +
    (control?.readableEnded ?? false) +
    ", controlEnd=" +
    (controlError ? "error" : control?.readableEnded ? "eof" : "error") +
    ", lineageEnded=" +
    (lineage?.readableEnded ?? false) +
    ", elapsedMs=" +
    Math.round(performance.now() - constructionStartedAt) +
    ", treeOwnership=" +
    (useLinuxSubreaper ? "linux-subreaper" : "process-group") +
    ", anchorPid=" +
    (anchorPid ?? "none") +
    ", anchorAlive=" +
    describeAnchorAlive(childExited, anchorPid) +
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

/**
 * Route one line read from the POSIX anchor control pipe.
 *
 * Extracted from the relay host for the same file-length budget as
 * `routeRelayMessage`. A malformed line, or a handler that throws on it, still
 * loses identity exactly as before.
 */
export function routeControlLine(
  line: string,
  handleAnchorMessage: (message: ServiceChildAnchorMessage) => void,
  loseIdentity: (message: string) => void,
): void {
  try {
    const message = readServiceChildMessage(JSON.parse(line));
    if (!("sequence" in message)) {
      throw new Error("invalid anchor message");
    }
    handleAnchorMessage(message);
  } catch {
    loseIdentity("invalid anchor message");
  }
}

export type { AnchorChannelState };
