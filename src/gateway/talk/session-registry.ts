import { throwIfSettledRejected, throwSettledAggregate } from "../../infra/error-graph-internal.js";
import { formatErrorMessage as formatError } from "../../infra/errors.js";
import { GatewayRetainedWorkTimeoutError } from "../../shared/async-work-scope.js";
import { resolveGlobalMap } from "../../shared/global-singleton.js";
import {
  prepareClientVoiceSessionClose,
  withClientVoiceSessionSettlement,
} from "../../talk/client-voice-session-lifecycle.js";
import type { PreparedTalkSessionTarget } from "./session-target.types.js";

type TalkConnectionCleanupKind =
  | "browser-control"
  | "realtime-relay"
  | "transcription-relay"
  | "voice-selection";

type UnifiedTalkSessionRecord =
  | {
      kind: "realtime-relay";
      connId: string;
      relaySessionId: string;
      sessionTarget: PreparedTalkSessionTarget;
    }
  | {
      kind: "transcription-relay";
      connId: string;
      transcriptionSessionId: string;
      sessionTarget?: PreparedTalkSessionTarget;
    }
  | {
      kind: "managed-room";
      handoffId: string;
      roomId: string;
    };

const unifiedTalkSessions = resolveGlobalMap<string, UnifiedTalkSessionRecord>(
  Symbol.for("openclaw.unifiedTalkSessions"),
  "close-and-restart",
);
export type TalkCleanupPhase = "early" | "final" | "disconnect" | "direct";

type TalkConnectionCleanup = {
  run: (phase: TalkCleanupPhase) => void | Promise<void>;
  pending?: Promise<void>;
  failed: boolean;
};

const talkConnectionCleanups = resolveGlobalMap<
  string,
  Map<TalkConnectionCleanupKind, TalkConnectionCleanup>
>(
  Symbol.for("openclaw.talkConnectionCleanups"),
  (connections) => closeTalkConnections(connections.keys()),
  "close-and-restart",
);

function runTalkConnectionCleanup(
  connId: string,
  kind: TalkConnectionCleanupKind,
  cleanup: TalkConnectionCleanup,
  phase: TalkCleanupPhase,
): void | Promise<void> {
  if (cleanup.pending) {
    return cleanup.pending;
  }
  if (talkConnectionCleanups.get(connId)?.get(kind) !== cleanup) {
    return;
  }
  const completed = (): void | Promise<void> => {
    cleanup.pending = undefined;
    cleanup.failed = false;
    const cleanups = talkConnectionCleanups.get(connId);
    if (cleanups?.get(kind) === cleanup) {
      cleanups.delete(kind);
      if (cleanups.size === 0 && talkConnectionCleanups.get(connId) === cleanups) {
        talkConnectionCleanups.delete(connId);
      }
    }
  };
  const failed = (error: unknown): never => {
    cleanup.pending = undefined;
    cleanup.failed = true;
    throw error;
  };
  try {
    const run = cleanup.run;
    const result = run(phase);
    if (result) {
      cleanup.pending = Promise.resolve(result).then(completed, failed);
      return cleanup.pending;
    }
    return completed();
  } catch (error) {
    return failed(error);
  }
}

export function registerTalkConnectionCleanup(
  connId: string,
  kind: TalkConnectionCleanupKind,
  cleanup: (phase: TalkCleanupPhase) => void | Promise<void>,
): void {
  const cleanups =
    talkConnectionCleanups.get(connId) ??
    new Map<TalkConnectionCleanupKind, TalkConnectionCleanup>();
  const previous = cleanups.get(kind);
  // Provider cleanup snapshots the relays before awaiting their closes. Keep a fresh
  // registration for the final scan if another relay arrives during that wait,
  // without dropping the pending close the early scan already owns. A failed early
  // close stays reported through the early scan's settlement; a relay admitted after
  // that failure still needs its own cleanup joined by the final scan.
  if (
    !previous?.pending ||
    kind === "realtime-relay" ||
    kind === "browser-control" ||
    kind === "transcription-relay"
  ) {
    cleanups.set(kind, { run: cleanup, failed: false });
  }
  talkConnectionCleanups.set(connId, cleanups);
}

export function cleanupTalkConnection(
  connId: string,
  log: { warn: (message: string) => void },
): void {
  const cleanups = talkConnectionCleanups.get(connId);
  if (!cleanups) {
    return;
  }
  const snapshot = [...cleanups];
  for (const [kind, cleanup] of snapshot) {
    if (cleanup.pending) {
      continue;
    }
    const report = (error: unknown) => {
      log.warn(
        `failed to run ${kind} Talk cleanup after connection disconnect: ${formatError(error)}`,
      );
    };
    try {
      const pending = runTalkConnectionCleanup(connId, kind, cleanup, "disconnect");
      if (pending) {
        void pending.catch(report);
      }
    } catch (error) {
      report(error);
    }
  }
}

export function prepareTalkConnectionClose(
  clients: Iterable<{ connId: string }>,
  log: { warn: (message: string) => void },
) {
  const persistence = prepareClientVoiceSessionClose();
  const started = new WeakSet<TalkConnectionCleanup>();
  let early: Promise<void> | undefined;
  let final: Promise<void> | undefined;
  const selectUnstartedCleanups = (connIds: Iterable<string>, phase: TalkCleanupPhase) => {
    const selected: Array<{
      connId: string;
      kind: TalkConnectionCleanupKind;
      cleanup: TalkConnectionCleanup;
    }> = [];
    for (const connId of connIds) {
      const cleanups = [...(talkConnectionCleanups.get(connId) ?? [])];
      for (const [kind, cleanup] of cleanups) {
        if (started.has(cleanup) || (phase === "early" && kind === "voice-selection")) {
          continue;
        }
        started.add(cleanup);
        selected.push({ connId, kind, cleanup });
      }
    }
    return selected;
  };
  const closeSelectedCleanups = async (
    selected: Array<{
      connId: string;
      kind: TalkConnectionCleanupKind;
      cleanup: TalkConnectionCleanup;
    }>,
    phase: TalkCleanupPhase,
  ): Promise<void> => runSelectedTalkCleanups(selected, phase);
  const startProviderClose = (phase: TalkCleanupPhase) => {
    const connIds = Array.from(clients, (client) => client.connId);
    // Select unstarted callbacks BEFORE entering voice-session settlement: an empty
    // final scan must not enter (and fail on) the sealed state-read admission.
    const selected = selectUnstartedCleanups(connIds, phase);
    const cleanup = () => closeSelectedCleanups(selected, phase);
    const pending =
      selected.length === 0
        ? Promise.resolve()
        : withClientVoiceSessionSettlement(cleanup, async (error) => {
            try {
              await cleanup();
            } catch (cleanupError) {
              throw new AggregateError([error, cleanupError], "Talk cleanup failed", {
                cause: cleanupError,
              });
            }
            throw error;
          });
    void pending.catch((error: unknown) => log.warn(`Talk cleanup failed: ${formatError(error)}`));
    return pending;
  };
  const beginProviderClose = () => {
    early ??= startProviderClose("early");
  };
  const beginClose = () => {
    final ??= startProviderClose("final");
    persistence.beginClose();
    return final;
  };
  return {
    beginClose,
    beginProviderClose,
    async drain() {
      try {
        const closing = beginClose();
        await persistence.drain();
        throwIfSettledRejected(
          await Promise.allSettled(early ? [early, closing] : [closing]),
          "Talk cleanup failed",
        );
      } catch (error) {
        if (error instanceof GatewayRetainedWorkTimeoutError) {
          log.warn(error.message);
        }
        throw error;
      }
    },
  };
}

async function runSelectedTalkCleanups(
  selected: Array<{
    connId: string;
    kind: TalkConnectionCleanupKind;
    cleanup: TalkConnectionCleanup;
  }>,
  phase: TalkCleanupPhase,
): Promise<void> {
  const pending: Promise<void>[] = [];
  for (const { connId, kind, cleanup } of selected) {
    try {
      pending.push(Promise.resolve(runTalkConnectionCleanup(connId, kind, cleanup, phase)));
    } catch (error) {
      pending.push(Promise.reject(error instanceof Error ? error : new Error(String(error))));
    }
  }
  const results = await Promise.allSettled(pending);
  throwSettledAggregate(results, "Talk provider cleanup did not complete");
}

async function closeTalkConnections(connIds: Iterable<string>): Promise<void> {
  const phase: TalkCleanupPhase = "direct";
  const selected: Array<{
    connId: string;
    kind: TalkConnectionCleanupKind;
    cleanup: TalkConnectionCleanup;
  }> = [];
  for (const connId of connIds) {
    for (const [kind, cleanup] of talkConnectionCleanups.get(connId) ?? []) {
      selected.push({ connId, kind, cleanup });
    }
  }
  return runSelectedTalkCleanups(selected, phase);
}

export function rememberUnifiedTalkSession(
  sessionId: string,
  session: UnifiedTalkSessionRecord,
): void {
  unifiedTalkSessions.set(sessionId, session);
}

export function getUnifiedTalkSession(sessionId: string): UnifiedTalkSessionRecord {
  const session = unifiedTalkSessions.get(sessionId.trim());
  if (!session) {
    throw new Error("Unknown Talk session");
  }
  return session;
}

export function resolveUnifiedTalkSessionTarget(sessionId: string, connId: string | undefined) {
  const id = sessionId.trim();
  const session = unifiedTalkSessions.get(id);
  if (
    (session?.kind !== "realtime-relay" && session?.kind !== "transcription-relay") ||
    !session.sessionTarget
  ) {
    return undefined;
  }
  if (!connId || session.connId !== connId) {
    return undefined;
  }
  const target = session.sessionTarget;
  return {
    target,
    isCurrent: () =>
      unifiedTalkSessions.get(id) === session &&
      session.connId === connId &&
      session.sessionTarget === target,
  };
}

export function forgetUnifiedTalkSession(sessionId: string): void {
  unifiedTalkSessions.delete(sessionId.trim());
}

export function requireUnifiedTalkSessionConn(
  session: Extract<UnifiedTalkSessionRecord, { connId: string }>,
  connId: string | undefined,
): string {
  if (!connId || session.connId !== connId) {
    throw new Error("Talk session is not owned by this connection");
  }
  return connId;
}
