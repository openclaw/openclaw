import type {
  SessionTranscriptRuntimeTarget,
  SessionTranscriptWriteScope,
} from "../../config/sessions/session-accessor.js";
import { withSessionTranscriptHydrationCaller } from "../../config/sessions/session-transcript-hydration-caller.js";
import { withoutSessionTranscriptReadFence } from "../../config/sessions/session-transcript-read-fence.js";
import {
  ABORTED_PARTIAL_PERSISTENCE_WARNING,
  abortedPartialPersistenceError,
  type AbortedPartialSnapshot,
} from "./chat-aborted-partial.js";
import { appendInjectedAssistantMessageToTranscript } from "./chat-transcript-inject.js";

export async function persistAbortedPartials(params: {
  context: { logGateway: { warn: (message: string) => void } };
  snapshots: AbortedPartialSnapshot[];
  missingToolResultText?: string;
  /** False leaves a producer's handed-off save running without waiting for it. */
  awaitDeferred?: boolean;
}): Promise<string | undefined> {
  let warning: string | undefined;
  const deferred: Promise<void>[] = [];
  for (const snapshot of params.snapshots) {
    if (snapshot.ok && snapshot.settlement.deferred) {
      // The producer saves it after it finishes; returning first lets a later write overtake it.
      if (params.awaitDeferred !== false) {
        deferred.push(snapshot.settlement.deferred);
      }
      continue;
    }
    try {
      warning = (await persistAbortedPartial({ ...params, snapshot })) ?? warning;
    } catch (error) {
      throw abortedPartialPersistenceError(error, warning);
    }
  }
  try {
    // Deferred writers report their own save failures; only their tracker can reject here.
    await Promise.all(deferred);
  } catch (error) {
    throw abortedPartialPersistenceError(error, warning);
  }
  return warning;
}

export async function persistAbortedPartial(params: {
  context: { logGateway: { warn: (message: string) => void } };
  snapshot: AbortedPartialSnapshot;
  producerSettled?: true;
  missingToolResultText?: string;
}): Promise<string | undefined> {
  const { snapshot } = params;
  if (!snapshot.ok) {
    throw snapshot.error;
  }
  if (params.missingToolResultText) {
    const [{ SessionManager }, { repairToolUseResultPairing }] = await Promise.all([
      import("../../agents/sessions/session-manager.js"),
      import("../../agents/session-transcript-repair.js"),
    ]);
    const target: SessionTranscriptRuntimeTarget & SessionTranscriptWriteScope = {
      ...snapshot.value,
      expectedWriterRunId: snapshot.runId,
      expectedLifecycleRevision: snapshot.value.expectedLifecycleRevision ?? undefined,
      expectedOwner: {
        lifecycleRevision: snapshot.value.expectedLifecycleRevision ?? undefined,
        activeWriterRunId: snapshot.runId,
      },
    };
    const manager = await withoutSessionTranscriptReadFence(() =>
      withSessionTranscriptHydrationCaller("correction", () => SessionManager.openAsync(target)),
    );
    const messages = manager.buildSessionContext().messages;
    const start = messages.findLastIndex((message) => message.role === "user");
    for (const result of repairToolUseResultPairing(messages.slice(Math.max(0, start)), {
      missingToolResultText: params.missingToolResultText,
    }).added) {
      await manager.appendMessageAsync(result);
    }
    if (!snapshot.value.message.trim()) {
      return undefined;
    }
  }
  const appended = await appendInjectedAssistantMessageToTranscript({
    ...snapshot.value,
    abortMeta: {
      ...snapshot.value.abortMeta,
      ...(params.producerSettled ? { producerSettled: true } : {}),
    },
  });
  if (appended.skipped || appended.ok) {
    return undefined;
  }
  const error = `chat.abort transcript append failed: ${appended.error ?? "unknown error"}`;
  params.context.logGateway.warn(error);
  if (snapshot.abortOrigin === "placement-abandon") {
    throw new Error(error);
  }
  return ABORTED_PARTIAL_PERSISTENCE_WARNING;
}
