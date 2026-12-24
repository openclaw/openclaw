import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  projectSessionRunFailurePresentation,
  rewriteSessionRunFailurePresentation,
} from "../../sessions/session-run-error-presentation.js";
import { readSessionTranscriptFailureRunId } from "../../sessions/transcript-events.js";
import {
  isProviderErrorDetailsEnabled,
  stripProviderErrorDetails,
} from "../../shared/provider-run-failure-presentation.js";
import { readRunFailurePresentation } from "../../shared/run-failure-notice.js";
import { getRuntimeConfigSnapshot } from "../runtime-snapshot.js";
import { patchSessionEntryTarget } from "./session-accessor.sqlite-entry.js";
import { publishTranscriptUpdate } from "./session-accessor.sqlite-events.js";
import type { CapturedSessionEntryReadSource } from "./session-entry-read-source.types.js";
import { withPreparedTranscriptCorrection } from "./session-transcript-correction.js";
import type { TranscriptEntryAnchor } from "./transcript-entry-anchor.js";
import { withSessionTranscriptWriteAssertion } from "./transcript-write-context.js";

export async function amendSessionFailureNotice(
  input: TranscriptEntryAnchor,
  terminal: { runId: string; sessionId?: string },
  rewrite: { runId: string; notice: string },
  assertCurrent: () => void,
  readSource?: CapturedSessionEntryReadSource,
): Promise<string | undefined> {
  const { runId, notice } = rewrite;
  const storedNotice = isProviderErrorDetailsEnabled(
    getRuntimeConfigSnapshot() ?? undefined,
    "history",
  )
    ? notice
    : stripProviderErrorDetails(notice);
  if (runId !== terminal.runId || (terminal.sessionId && terminal.sessionId !== input.sessionId)) {
    return undefined;
  }
  return withSessionTranscriptWriteAssertion(input, assertCurrent, async () => {
    const id = await withPreparedTranscriptCorrection(
      input,
      async (transcript) => {
        const events = await transcript.readEvents();
        if (!isRecord(events[0]) || events[0].id !== input.entryId) {
          return undefined;
        }
        const index = events.findIndex(
          (event) => readSessionTranscriptFailureRunId(event) === runId,
        );
        const saved = events[index];
        if (
          !isRecord(saved) ||
          !isRecord(saved.details) ||
          typeof saved.id !== "string" ||
          saved.display !== true
        ) {
          return undefined;
        }
        const { desktopNotice: _old, ...details } = saved.details;
        const original = projectSessionRunFailurePresentation({
          summary: typeof saved.content === "string" ? saved.content : undefined,
          summaryAsTitle: details.summaryAsTitle === true,
          storedPresentation: readRunFailurePresentation(details.presentation),
          errorKind: details.errorKind,
          observation: details.cause,
        });
        await transcript.replaceEvents(
          events.with(index, {
            ...saved,
            content: storedNotice,
            details: {
              ...details,
              summaryAsTitle: true,
              presentation: rewriteSessionRunFailurePresentation(
                storedNotice,
                original,
                details.cause,
              ),
            },
          }),
        );
        return transcript.generation && saved.id;
      },
      input.rawSeq - 1,
    );
    if (!id) {
      return undefined;
    }
    await patchSessionEntryTarget(
      {
        ...input,
        readSource,
        target: { canonicalKey: input.sessionKey, storeKeys: [input.sessionKey] },
      },
      (row) =>
        row.sessionId === input.sessionId &&
        row.lastRunId === runId &&
        (!row.activeWriterRunId || row.activeWriterRunId === runId)
          ? { lastRunError: storedNotice }
          : null,
      { preserveActivity: true, skipMaintenance: true, workerGuard: { source: assertCurrent } },
    );
    await publishTranscriptUpdate(input, { messageId: id }, readSource);
    return notice;
  });
}
