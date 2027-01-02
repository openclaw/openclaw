import {
  formatAudioTranscriptForDisplay,
  formatAudioTranscripts,
  formatMediaUnderstandingBody,
} from "../../../packages/media-understanding-common/src/format.js";
import {
  prepareChildSessionPublication,
  retryChildSessionPublication,
} from "../../channels/message-access/child-session-publication.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { MEDIA_ONLY_USER_TEXT } from "../../sessions/user-turn-media.js";
import { resolveEnvelopeFormatOptions } from "../envelope.js";
import type { MsgContext } from "../templating.js";
import { refreshQueuedReplyContext } from "./inbound-meta.js";
import { normalizeInboundTextNewlines } from "./inbound-text.js";
import {
  isFollowupRunAborted,
  resolveFollowupAbortSignal,
  type InternalFollowupRun,
} from "./queue/types.js";

export function bindQueuedMessageRefresh(
  source: InternalFollowupRun,
  context: MsgContext,
  selectPreparedLinks?: (edited: string) => string,
) {
  const { MediaUnderstanding: media, LinkUnderstanding: links } = context;
  const lifecycle = source.turnAdoptionLifecycle;
  const message = lifecycle?.queuedMessage;
  const recorder = source.userTurnTranscriptRecorder;
  if (lifecycle?.admission !== "exclusive" || !message || !recorder) {
    return;
  }
  recorder.prepareQueuedMessage = async (signal, batchStartedAt, kind) => {
    const startedAt = batchStartedAt ?? performance.now();
    if (recorder.hasPersisted() || recorder.getPendingInputMessage?.()) {
      return undefined;
    }
    const render = (body: string) =>
      normalizeInboundTextNewlines(
        media?.length ? formatMediaUnderstandingBody({ body, outputs: media }) : body,
      );
    const audio = media?.filter((output) => output.kind === "audio.transcription");
    const renderTranscript = (caption: string) =>
      audio?.length &&
      context.MediaUnderstandingTranscriptText !== undefined &&
      source.transcriptPrompt !== source.prompt
        ? normalizeInboundTextNewlines(
            formatAudioTranscriptForDisplay({
              caption,
              transcript: formatAudioTranscripts(
                audio.filter(
                  (output) =>
                    context.media?.[output.attachmentIndex]?.transcribed === true &&
                    context.media?.[output.attachmentIndex]?.source !== "quote",
                ),
              ),
            }),
          )
        : render(caption);
    const rendered = render(message.original);
    const mediaOnly =
      !rendered && !source.summaryLine && source.prompt.endsWith(MEDIA_ONLY_USER_TEXT);
    const original = mediaOnly ? MEDIA_ONLY_USER_TEXT : rendered;
    const transcriptOriginal = mediaOnly ? original : renderTranscript(message.original);
    const body = mediaOnly ? original : (source.summaryLine ?? original);
    const prompt = source.prompt.trim() === body ? body : source.prompt;
    const offset = prompt.length - body.length;
    const prefix = prompt.slice(0, offset);
    const transcript =
      source.transcriptPrompt === source.prompt
        ? prompt
        : source.transcriptPrompt && normalizeInboundTextNewlines(source.transcriptPrompt);
    const emptyTranscript = !rendered && transcript === prefix.trimEnd();
    const canRefresh =
      body.startsWith(original) &&
      prompt.endsWith(body) &&
      (transcript === undefined ||
        emptyTranscript ||
        transcript.startsWith(prefix + transcriptOriginal));
    if (!canRefresh && (kind !== "queued_followup" || message.deleted === undefined)) {
      return undefined;
    }
    const finishRead = (accepted: boolean) => {
      if (!accepted) {
        retryChildSessionPublication(source.run);
      }
    };
    const remaining = Math.floor(3_000 - (performance.now() - startedAt));
    let latest: string | undefined;
    if (remaining > 0) {
      const abort = resolveFollowupAbortSignal(source);
      const timeout = AbortSignal.timeout(remaining);
      const readSignal = AbortSignal.any(abort ? [signal, abort, timeout] : [signal, timeout]);
      latest = await racePromiseWithAbortSignal(async () => {
        await prepareChildSessionPublication(source.run);
        readSignal.throwIfAborted();
        return message.deleted ? undefined : await message.read(readSignal);
      }, readSignal).catch(() => undefined);
    }
    if (signal.aborted || isFollowupRunAborted(source)) {
      return { finish: finishRead };
    }
    if (kind === "queued_followup" && message.deleted) {
      return { deleted: true, finish: finishRead };
    }
    if (!canRefresh) {
      return { finish: finishRead };
    }
    const reply = latest === undefined ? undefined : lifecycle.readQueuedReplyTarget?.();
    const previous = recorder.message?.content;
    let edited: { prompt: string; summaryLine: string; transcriptPrompt?: string } | undefined;
    if (latest !== undefined && latest !== message.original) {
      const replacement = render(latest);
      const page = links?.length ? "\n\n" + normalizeInboundTextNewlines(links.join("\n")) : "";
      const retainedPage = normalizeInboundTextNewlines(selectPreparedLinks?.(latest) ?? "");
      const update = (
        text: string,
        start: number,
        originalText = original,
        replacementText = replacement,
      ) => {
        const tail = text.slice(start + originalText.length);
        const suffix = page && tail.endsWith(page) ? tail.slice(0, -page.length) : tail;
        const head = text.slice(0, start);
        const before = !body && head && !head.endsWith("\n") ? "\n" : "";
        const after =
          !originalText && replacementText && suffix && !suffix.startsWith("\n") ? "\n\n" : "";
        return (
          head +
          before +
          replacementText +
          after +
          suffix +
          (retainedPage ? "\n\n" + retainedPage : "")
        );
      };
      edited = {
        summaryLine: update(body, 0),
        prompt: update(prompt, offset),
        transcriptPrompt:
          transcript === undefined
            ? undefined
            : update(
                emptyTranscript ? prefix : transcript,
                offset,
                transcriptOriginal,
                renderTranscript(latest),
              ),
      };
      recorder.replaceTextBeforePersistence?.(
        (edited.transcriptPrompt ?? edited.prompt).slice(offset).trim(),
      );
    }
    const refreshed = reply
      ? {
          summaryLine: source.summaryLine ?? body,
          prompt: source.prompt,
          transcriptPrompt: source.transcriptPrompt,
          ...edited,
          messageId: reply.messageId,
          originatingThreadId: reply.threadId,
          originatingReplyToId: reply.replyToId,
          currentInboundContext: refreshQueuedReplyContext(
            source.currentInboundContext,
            context,
            {
              ...context,
              MessageSid: reply.messageId,
              MessageThreadId: reply.promptThreadId,
              ReplyToId: reply.replyToId,
              Timestamp: reply.timestamp,
            },
            resolveEnvelopeFormatOptions(source.run.config),
          ),
        }
      : edited;
    return {
      edited: refreshed,
      finish: (accepted: boolean) => {
        finishRead(accepted);
        if (accepted || recorder.hasPersisted() || recorder.getPendingInputMessage?.()) {
          Object.assign(source, refreshed);
          recorder.prepareQueuedMessage = undefined;
          lifecycle.queuedMessage = undefined;
        } else if (edited) {
          recorder.replaceTextBeforePersistence?.(
            typeof previous === "string"
              ? previous
              : (transcript ?? source.prompt).slice(offset).trim(),
          );
        }
      },
    };
  };
}
