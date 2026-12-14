import { formatMediaUnderstandingBody } from "../../../packages/media-understanding-common/src/format.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { normalizeInboundTextNewlines } from "./inbound-text.js";
import { isFollowupRunAborted, type InternalFollowupRun } from "./queue/types.js";

export async function refreshQueuedFollowupMessage(
  queuedSource: InternalFollowupRun,
  signal: AbortSignal,
  assertCurrent: () => void,
  onAborted?: () => Promise<void>,
): Promise<Pick<InternalFollowupRun, "summaryLine" | "prompt" | "transcriptPrompt"> | undefined> {
  const lifecycle = queuedSource.turnAdoptionLifecycle;
  const message = lifecycle?.queuedMessage;
  const outputs = queuedSource.queuedMessageMedia;
  const render = (body: string) =>
    normalizeInboundTextNewlines(
      outputs?.length ? formatMediaUnderstandingBody({ body, outputs }) : body,
    );
  const transcript = queuedSource.transcriptPrompt;
  const preparedTranscript =
    message && transcript ? normalizeInboundTextNewlines(transcript) : transcript;
  const original = message?.original && render(message.original);
  const sourceBody = queuedSource.summaryLine ?? original;
  const promptOffset = sourceBody ? queuedSource.prompt.length - sourceBody.length : 0;
  const recorder = queuedSource.userTurnTranscriptRecorder;
  if (
    lifecycle?.admission === "exclusive" &&
    message &&
    original &&
    sourceBody?.startsWith(original) &&
    queuedSource.prompt.endsWith(sourceBody) &&
    (preparedTranscript === undefined ||
      preparedTranscript.startsWith(
        queuedSource.prompt.slice(0, promptOffset + original.length),
      )) &&
    !recorder?.hasPersisted() &&
    !recorder?.getPendingInputMessage?.()
  ) {
    const latest = await racePromiseWithAbortSignal(() => message.read(signal), signal).catch(
      () => undefined,
    );
    if (signal.aborted) {
      await onAborted?.();
    }
    assertCurrent();
    if (
      latest !== undefined &&
      latest !== message.original &&
      !isFollowupRunAborted(queuedSource)
    ) {
      const replacement = render(latest);
      const links = queuedSource.queuedLinks;
      const retained = links?.render(latest) ?? "";
      const update = (body: string, offset: number) => {
        const tail = body.slice(offset + original.length);
        const suffix =
          links && tail.endsWith(links.suffix)
            ? tail.slice(0, -links.suffix.length) + retained
            : tail;
        return body.slice(0, offset) + replacement + suffix;
      };
      const edited = {
        summaryLine: update(sourceBody, 0),
        prompt: update(queuedSource.prompt, promptOffset),
        transcriptPrompt:
          preparedTranscript === undefined ? undefined : update(preparedTranscript, promptOffset),
      };
      recorder?.replaceTextBeforePersistence?.(
        (edited.transcriptPrompt ?? edited.prompt).slice(promptOffset).trim(),
      );
      Object.assign(queuedSource, edited);
      lifecycle.queuedMessage = undefined;
      return edited;
    }
    lifecycle.queuedMessage = undefined;
  }
}
