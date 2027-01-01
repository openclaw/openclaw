import { formatMediaUnderstandingBody } from "../../../packages/media-understanding-common/src/format.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { MEDIA_ONLY_USER_TEXT } from "../../sessions/user-turn-media.js";
import type { MsgContext } from "../templating.js";
import { refreshQueuedReplyContext } from "./inbound-meta.js";
import { normalizeInboundTextNewlines } from "./inbound-text.js";
import {
  isFollowupRunAborted,
  resolveFollowupAbortSignal,
  type FollowupRun,
} from "./queue/types.js";

export function bindQueuedMessageRefresh(
  source: FollowupRun,
  {
    MediaUnderstanding: media,
    LinkUnderstanding: links,
  }: Pick<MsgContext, "MediaUnderstanding" | "LinkUnderstanding">,
  selectPreparedLinks?: (edited: string) => string,
) {
  const lifecycle = source.turnAdoptionLifecycle;
  const message = lifecycle?.queuedMessage;
  const recorder = source.userTurnTranscriptRecorder;
  if (lifecycle?.admission !== "exclusive" || !message || !recorder) {
    return;
  }
  recorder.prepareQueuedMessage = async (signal, batchStartedAt = performance.now()) => {
    if (recorder.hasPersisted() || recorder.getPendingInputMessage?.()) {
      return undefined;
    }
    const render = (body: string) =>
      normalizeInboundTextNewlines(
        media?.length ? formatMediaUnderstandingBody({ body, outputs: media }) : body,
      );
    const rendered = render(message.original);
    const mediaOnly =
      !rendered && !source.summaryLine && source.prompt.endsWith(MEDIA_ONLY_USER_TEXT);
    const original = mediaOnly ? MEDIA_ONLY_USER_TEXT : rendered;
    const body = mediaOnly ? original : (source.summaryLine ?? original);
    const prompt = source.prompt.trim() === body ? body : source.prompt;
    const offset = prompt.length - body.length;
    const prefix = prompt.slice(0, offset);
    const transcript =
      source.transcriptPrompt === source.prompt
        ? prompt
        : source.transcriptPrompt && normalizeInboundTextNewlines(source.transcriptPrompt);
    const emptyTranscript = !rendered && transcript === prefix.trimEnd();
    if (
      !body.startsWith(original) ||
      !prompt.endsWith(body) ||
      (transcript !== undefined && !emptyTranscript && !transcript.startsWith(prefix + original))
    ) {
      return undefined;
    }
    const remaining = Math.floor(3_000 - (performance.now() - batchStartedAt));
    let refreshed: Awaited<ReturnType<typeof message.read>>;
    if (remaining > 0) {
      const abort = resolveFollowupAbortSignal(source);
      const timeout = AbortSignal.timeout(remaining);
      const readSignal = AbortSignal.any(abort ? [signal, abort, timeout] : [signal, timeout]);
      refreshed = await racePromiseWithAbortSignal(
        () => message.read(readSignal),
        readSignal,
      ).catch(() => undefined);
    }
    if (signal.aborted || isFollowupRunAborted(source)) {
      return undefined;
    }
    const latest = typeof refreshed === "string" ? refreshed : refreshed?.text;
    const reply = typeof refreshed === "object" ? refreshed.reply : undefined;
    const previous = recorder.message?.content;
    let edited: NonNullable<
      Awaited<ReturnType<NonNullable<typeof recorder.prepareQueuedMessage>>>
    >["edited"];
    if (latest !== undefined && latest !== message.original) {
      const replacement = render(latest);
      const page = links?.length ? "\n\n" + normalizeInboundTextNewlines(links.join("\n")) : "";
      const retainedPage = normalizeInboundTextNewlines(selectPreparedLinks?.(latest) ?? "");
      const update = (text: string, start: number) => {
        const tail = text.slice(start + original.length);
        const suffix = page && tail.endsWith(page) ? tail.slice(0, -page.length) : tail;
        const head = text.slice(0, start);
        const before = !body && head && !head.endsWith("\n") ? "\n" : "";
        const after = !original && replacement && suffix && !suffix.startsWith("\n") ? "\n\n" : "";
        return (
          head + before + replacement + after + suffix + (retainedPage ? "\n\n" + retainedPage : "")
        );
      };
      edited = {
        summaryLine: update(body, 0),
        prompt: update(prompt, offset),
        transcriptPrompt:
          transcript === undefined
            ? undefined
            : update(emptyTranscript ? prefix : transcript, offset),
      };
      recorder.replaceTextBeforePersistence?.(
        (edited.transcriptPrompt ?? edited.prompt).slice(offset).trim(),
      );
    }
    if (reply) {
      edited = {
        summaryLine: source.summaryLine ?? body,
        prompt: source.prompt,
        transcriptPrompt: source.transcriptPrompt,
        ...edited,
        messageId: reply.messageId,
        originatingThreadId: reply.threadId,
        originatingReplyToId: reply.replyToId,
        currentInboundContext: refreshQueuedReplyContext(source.currentInboundContext, reply),
      };
    }
    return {
      edited,
      finish: (accepted: boolean) => {
        if (accepted || recorder.hasPersisted() || recorder.getPendingInputMessage?.()) {
          Object.assign(source, edited);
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
