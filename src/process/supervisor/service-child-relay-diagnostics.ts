import { performance } from "node:perf_hooks";
import type { Duplex, Readable } from "node:stream";
import { extractErrorCode } from "../../infra/errors.js";
import { isPidDefinitelyDead } from "../../shared/pid-alive.js";
import {
  readServiceChildMessage,
  type ServiceChildAnchorMessage,
} from "./service-child-protocol.js";

type AnchorChannelState = "starting" | "active" | "closing" | "closed" | "identity-lost";

const ANCHOR_STDERR_CAPTURE_BYTES = 512;

/**
 * A control write to an anchor whose peer is already gone fails at the transport,
 * not at the protocol. Such a failure carries the same fact as a closed channel —
 * the close is the diagnosis — so it must not preempt the pre-ready missing-receipt
 * line. Only errno-level close faults are treated this way; anything else stays news.
 *
 * Identity loss is FIRST-WINS, so every control-write sink that charges a raw
 * transport fault verbatim replaces the richer no-receipt diagnosis
 * `finishPosixAuthority` builds a moment later. On this layout the relay host's
 * control writes split into:
 * - sinks that feed `loseIdentity`, all of which apply this predicate: the
 *   `lineage-closed` notification, `launch` and the refusal path's `cancel` (both via
 *   `grantServiceChildLaunch`'s `onError`, issued the moment the anchor reports
 *   `prepared`, still pre-`ready`), `startup-error-ack`, cancellation and `worker-close`;
 * - writes that record into `controlError` (`stdin-end`, which a CLI-backed transport
 *   issues first on shutdown, and `closing-ack`): the no-receipt line applies this
 *   predicate to that error before `ready`, so a pre-ready transport close cannot
 *   replace the diagnosis there either;
 * - writes that touch no identity: `worker-start` rejects the caller's gate promise,
 *   and the hand-off's `closing-ack`/`release` are best-effort.
 *
 * Kept here rather than in the relay host so its capped source stays within budget,
 * and so every control-write sink classifies failures identically.
 */
export function isTransportCloseError(error: unknown): boolean {
  const code = extractErrorCode(error);
  return code === "EPIPE" || code === "ERR_STREAM_DESTROYED" || code === "ERR_IPC_CHANNEL_CLOSED";
}

/** Wrap a control-write failure sink so a transport-close fault is not charged. */
export function unlessTransportClose(charge: (error: unknown) => void): (error: unknown) => void {
  return (error) => {
    if (!isTransportCloseError(error)) {
      charge(error);
    }
  };
}

/**
 * Capture the anchor's first pre-`ready` stderr line for the no-receipt diagnosis.
 *
 * A pre-`ready` anchor death leaves `observedError=none`: the anchor's own reason is
 * not a process error, a control error, or lineage EOF. The captured line is bounded
 * to one line and only meaningful before readiness; a later line is ordinary command
 * output and must not be reattributed to the anchor. The caller owns the liveness gate
 * so a line observed after readiness is never captured.
 */
export function captureAnchorStderrReason(
  stderrRelay: { tap: (listener: (chunk: string) => void) => void },
  isPreReady: () => boolean,
): () => string | undefined {
  let reason: string | undefined;
  stderrRelay.tap((chunk) => {
    if (!isPreReady() || reason !== undefined) {
      return;
    }
    const line = chunk.split("\n").find((candidate) => candidate.trim() !== "");
    if (line !== undefined) {
      reason = line.trim().slice(0, ANCHOR_STDERR_CAPTURE_BYTES);
    }
  });
  return () => reason;
}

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
  anchorStderrReason?: string,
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
    ", anchorStderr=" +
    (anchorStderrReason === undefined ? "none" : JSON.stringify(anchorStderrReason)) +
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
  onCustodyClosed?: () => void,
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
  if (message.type === "custody-closed") {
    onCustodyClosed?.();
  } else if (message.type === "relay-error") {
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

/**
 * Bind the relay host's fixed channel facts once, so the capped host only passes the
 * facts that change (state, exit, errors, pids) when it builds the no-receipt line.
 *
 * `stderrRelay` is omitted when stderr is piped to a dedicated destination: the
 * consumer there owns the stream, so the anchor's pre-`ready` line is not captured.
 */
export function createPreReadyDiagnosis(
  channel: {
    child: { exitCode: number | null; signalCode: NodeJS.Signals | null };
    control: Duplex | null;
    lineage: Readable | null;
    generation: string;
    useLinuxSubreaper: boolean;
    constructionStartedAt: number;
  },
  stderrRelay: Parameters<typeof captureAnchorStderrReason>[0] | undefined,
  isPreReady: () => boolean,
) {
  const anchorStderrReason = stderrRelay
    ? captureAnchorStderrReason(stderrRelay, isPreReady)
    : () => undefined;
  return {
    describe: (
      state: AnchorChannelState,
      childExited: boolean,
      childError: unknown,
      controlError: unknown,
      anchorPid: number | undefined,
      commandPid: number | undefined,
    ) =>
      describeMissingReceipt(
        state,
        childExited,
        channel.child,
        childError,
        controlError,
        channel.control,
        channel.lineage,
        channel.useLinuxSubreaper,
        anchorPid,
        commandPid,
        channel.generation,
        channel.constructionStartedAt,
        anchorStderrReason(),
      ),
  };
}

export type { AnchorChannelState };
