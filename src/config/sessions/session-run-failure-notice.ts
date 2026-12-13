import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { readSessionTranscriptFailureRunId } from "../../sessions/transcript-events.js";
import { patchSessionEntryTarget } from "./session-accessor.sqlite-entry.js";
import { publishTranscriptUpdate } from "./session-accessor.sqlite-events.js";
import type { CapturedSessionEntryReadSource } from "./session-entry-read-source.types.js";
import { withPreparedTranscriptCorrection } from "./session-transcript-correction.js";
import type { TranscriptEntryAnchor } from "./transcript-entry-anchor.js";
import { withSessionTranscriptWriteAssertion } from "./transcript-write-context.js";

/** Amend only the emitting run's existing receipt in the admitted user's transcript. */
export async function amendSessionFailureNotice(
  input: TranscriptEntryAnchor,
  terminal: { runId: string; sessionId?: string },
  rewrite: { runId: string; notice: string },
  assertCurrent: () => void,
  readSource?: CapturedSessionEntryReadSource,
): Promise<string | undefined> {
  const { runId, notice } = rewrite;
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
        await transcript.replaceEvents(
          events.with(index, {
            ...saved,
            content: notice,
            details: { ...details, summaryAsTitle: true, presentation: { title: notice } },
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
          ? { lastRunError: notice }
          : null,
      { preserveActivity: true, skipMaintenance: true, workerGuard: { source: assertCurrent } },
    );
    await publishTranscriptUpdate(input, { messageId: id }, readSource);
    return notice;
  });
}
