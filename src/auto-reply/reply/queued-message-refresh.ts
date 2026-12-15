import { formatMediaUnderstandingBody } from "../../../packages/media-understanding-common/src/format.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { MEDIA_ONLY_USER_TEXT } from "../../sessions/user-turn-media.js";
import { normalizeInboundTextNewlines } from "./inbound-text.js";
import { isFollowupRunAborted, type InternalFollowupRun } from "./queue/types.js";

type QueuedEdit = Pick<InternalFollowupRun, "summaryLine" | "prompt" | "transcriptPrompt">;

export async function refreshQueuedFollowupMessage(
  queuedSource: InternalFollowupRun,
  signal: AbortSignal,
  assertCurrent: () => void,
  onAborted?: () => Promise<void>,
) {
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
  const renderedOriginal = message ? render(message.original) : undefined;
  const mediaOnly =
    renderedOriginal === "" &&
    !queuedSource.summaryLine &&
    queuedSource.prompt.endsWith(MEDIA_ONLY_USER_TEXT);
  const original = mediaOnly ? MEDIA_ONLY_USER_TEXT : renderedOriginal;
  const sourceBody = mediaOnly ? original : (queuedSource.summaryLine ?? original);
  const promptOffset =
    sourceBody === undefined ? 0 : queuedSource.prompt.length - sourceBody.length;
  const prefix = queuedSource.prompt.slice(0, promptOffset);
  const emptyTranscript = (original === "" || mediaOnly) && preparedTranscript === prefix.trimEnd();
  const recorder = queuedSource.userTurnTranscriptRecorder;
  if (
    lifecycle?.admission === "exclusive" &&
    message &&
    original !== undefined &&
    sourceBody !== undefined &&
    sourceBody.startsWith(original) &&
    queuedSource.prompt.endsWith(sourceBody) &&
    (preparedTranscript === undefined ||
      emptyTranscript ||
      preparedTranscript.startsWith(prefix + original)) &&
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
    const originalContent = recorder?.message?.content;
    let edited: QueuedEdit | undefined;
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
        const head = body.slice(0, offset);
        const before = sourceBody === "" && head && !head.endsWith("\n") ? "\n" : "";
        const after =
          original === "" && replacement && suffix && !suffix.startsWith("\n") ? "\n\n" : "";
        return head + before + replacement + after + suffix;
      };
      edited = {
        summaryLine: update(sourceBody, 0),
        prompt: update(queuedSource.prompt, promptOffset),
        transcriptPrompt:
          preparedTranscript === undefined
            ? undefined
            : update(emptyTranscript ? prefix : preparedTranscript, promptOffset),
      };
      recorder?.replaceTextBeforePersistence?.(
        (edited.transcriptPrompt ?? edited.prompt).slice(promptOffset).trim(),
      );
    }
    return {
      edited,
      finish(approved: boolean) {
        if (approved || recorder?.hasPersisted() || recorder?.getPendingInputMessage?.()) {
          if (edited) {
            Object.assign(queuedSource, edited);
          }
          lifecycle.queuedMessage = undefined;
        } else if (edited) {
          recorder?.replaceTextBeforePersistence?.(
            typeof originalContent === "string"
              ? originalContent
              : (transcript ?? queuedSource.prompt).slice(promptOffset).trim(),
          );
        }
      },
    };
  }
  return undefined;
}
