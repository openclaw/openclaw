import { fileURLToPath } from "node:url";
import {
  captureCodexSessionContextReader,
  readCodexSessionContextProjection,
  SessionTranscriptReadFenceError,
  type CodexSessionContextReader,
} from "openclaw/plugin-sdk/codex-session-transcript-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import {
  resolveRuntimeWorkerArgv,
  resolveRuntimeWorkerUrl,
  WorkerTaskPool,
} from "openclaw/plugin-sdk/process-runtime";
import { codexHistoryWorkerEntrypoint } from "./session-history-worker-entrypoint.js";
import type {
  CodexHistoryWorkerInput,
  CodexHistoryWorkerResult,
} from "./session-history.worker.js";
import {
  codexHistoryRejectionReason,
  type CodexHistoryReadResult,
} from "./src/app-server/history-rejection.js";
import type { JsonValue } from "./src/app-server/protocol.js";
import { consumeCodexHistory } from "./src/app-server/session-history-read.js";
import {
  resolveCodexHistoryTarget,
  type CodexMirroredSessionHistoryTarget,
} from "./src/app-server/session-history.js";
import type { SettledTurnMessages } from "./src/app-server/settled-turn-evidence.js";
import { projectVerifiedSettledCodexMessages } from "./src/app-server/settled-turn-evidence.js";

const sourceWorkerUrl = resolveRuntimeWorkerUrl(codexHistoryWorkerEntrypoint);
const sourceNeedsBuiltFallback =
  /\.[cm]?ts$/u.test(sourceWorkerUrl.pathname) &&
  (typeof process.versions.bun === "string" ||
    resolveRuntimeWorkerArgv(sourceWorkerUrl).length === 1);
const historyReads = new WorkerTaskPool<CodexHistoryWorkerInput, CodexHistoryWorkerResult>({
  workerUrl: sourceNeedsBuiltFallback
    ? resolveRuntimeWorkerUrl({
        ...codexHistoryWorkerEntrypoint,
        root: fileURLToPath(new URL("../..", import.meta.url)),
      })
    : sourceWorkerUrl,
  workerClass: "reader",
});

export async function projectCodexSettledHistoryInWorker(
  target: CodexMirroredSessionHistoryTarget & SettledTurnMessages,
  signal?: AbortSignal,
  contextReader?: CodexSessionContextReader,
): Promise<CodexHistoryReadResult<JsonValue[]>> {
  signal?.throwIfAborted();
  const resolved = await resolveCodexHistoryTarget(target);
  const reader =
    contextReader ??
    (resolved.kind === "sqlite"
      ? captureCodexSessionContextReader({ ...target.sessionTarget, ...resolved.target }, signal)
      : undefined);
  if (reader) {
    if (resolved.kind !== "sqlite") {
      throw new Error("Actor history requires a complete matching sessionTarget");
    }
    let result: CodexHistoryReadResult<JsonValue[]>;
    try {
      result = await reader(resolved.target, (messages, header) => {
        signal?.throwIfAborted();
        try {
          return {
            status: "ok",
            value: consumeCodexHistory(messages, header, target.sessionId, (history) =>
              projectVerifiedSettledCodexMessages(history, target),
            ),
          };
        } catch (error) {
          return { status: "rejected", reason: codexHistoryRejectionReason(error) };
        }
      });
    } catch (error) {
      if (error instanceof SessionTranscriptReadFenceError) {
        result = { status: "rejected", reason: "snapshot_invalidated" };
      } else {
        throw error;
      }
    }
    signal?.throwIfAborted();
    return result;
  }
  const evidence = {
    mirroredMessages: target.mirroredMessages,
    settledMessages: target.settledMessages,
    turnId: target.turnId,
    ...(target.promptIdentity ? { promptIdentity: target.promptIdentity } : {}),
    ...(target.promptSuppressed ? { promptSuppressed: true } : {}),
  };
  if (resolved.kind === "sqlite") {
    try {
      return await readCodexSessionContextProjection(
        resolved.target,
        async ({ target: captured, admission, physicalSource }) => {
          const input: CodexHistoryWorkerInput = {
            target: { kind: "sqlite", target: captured },
            sessionId: target.sessionId,
            admission,
            physicalSource,
            evidence,
          };
          const result = await historyReads.run(input, {
            timeoutMs: resolveTimeoutMs("plugin.codex.history.worker", 60_000),
            signal,
          });
          return { value: result.result, version: result.version };
        },
        signal,
      );
    } catch (error) {
      signal?.throwIfAborted();
      return {
        status: "rejected",
        reason:
          error instanceof SessionTranscriptReadFenceError
            ? "snapshot_invalidated"
            : codexHistoryRejectionReason(error),
      };
    }
  }
  const input: CodexHistoryWorkerInput = {
    target: resolved,
    sessionId: target.sessionId,
    evidence,
  };
  const result = await historyReads.run(input, {
    timeoutMs: resolveTimeoutMs("plugin.codex.history.worker", 60_000),
    signal,
  });
  signal?.throwIfAborted();
  return result.result;
}
