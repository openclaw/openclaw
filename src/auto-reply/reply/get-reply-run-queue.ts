import { formatMediaUnderstandingBody } from "../../../packages/media-understanding-common/src/format.js";
import type { GetReplyOptions } from "../get-reply-options.types.js";
import type { TemplateContext } from "../templating.js";
import type { ReplyPayload } from "../types.js";
import {
  formatTelegramCurrentMessageContext,
  projectTelegramCurrentMessageCarrier,
} from "./inbound-meta.current-message.js";
import { sanitizeTranscriptText } from "./inbound-meta.text.js";
import { normalizeInboundTextNewlines } from "./inbound-text.js";
import type { FollowupRun, QueueSettings } from "./queue/types.js";

export const REPLY_RUN_STILL_SHUTTING_DOWN_TEXT =
  "⚠️ Previous run is still shutting down. Please try again in a moment.";
const REPLY_RUN_WRITER_FENCE_BLOCKED_TEXT =
  "⚠️ Previous run could not be safely retired because its writer is still active. Start a separate session or restart the Gateway before retrying this session.";

export function prepareQueuedOriginDelivery(opts: GetReplyOptions | undefined) {
  return {
    deliveryCorrelations: opts?.queuedDeliveryCorrelations,
    prepareQueuedOriginReply: opts?.prepareQueuedOriginReply,
    queuedOriginReply: opts?.queuedOriginReply,
    ...(opts && "onQueuedFollowupReplyBatch" in opts
      ? {
          queuedFollowupReplyDisposition: opts.onQueuedFollowupReplyBatch
            ? { kind: "deliver" as const, deliver: opts.onQueuedFollowupReplyBatch }
            : { kind: "drop" as const, reason: "source-unavailable" as const },
        }
      : {}),
  };
}

export function bindQueuedMessageEdit(source: FollowupRun, ctx: TemplateContext) {
  const {
    userTurnTranscriptRecorder: recorder,
    turnAdoptionLifecycle: lifecycle,
    prompt,
    summaryLine,
    transcriptPrompt,
  } = source;
  const read = lifecycle?.readQueuedEdit;
  const raw = ctx.RawBody?.trim();
  if (
    !recorder?.replaceTextBeforePersistence ||
    lifecycle?.admission !== "exclusive" ||
    !read ||
    !raw ||
    !summaryLine ||
    !transcriptPrompt
  ) {
    return;
  }
  const outputs = ctx.MediaUnderstanding ?? [];
  const render = (body: string) =>
    normalizeInboundTextNewlines(formatMediaUnderstandingBody({ body, outputs }));
  const original = render(raw);
  const prefix = prompt.slice(0, prompt.length - summaryLine.length);
  const transcript = normalizeInboundTextNewlines(transcriptPrompt);
  if (
    !prompt.endsWith(summaryLine) ||
    !summaryLine.startsWith(original) ||
    !transcript.startsWith(prefix + original)
  ) {
    return;
  }
  const pages = ctx.LinkUnderstanding?.length
    ? normalizeInboundTextNewlines(`\n\n${ctx.LinkUnderstanding.join("\n")}`)
    : undefined;
  const suffix = (body: string) => {
    const tail = body.slice(prefix.length + original.length);
    return pages && tail.endsWith(pages) ? tail.slice(0, -pages.length) : tail;
  };
  const inline = formatTelegramCurrentMessageContext(ctx);
  const carrier = inline && projectTelegramCurrentMessageCarrier(inline, ctx);
  const quote =
    carrier &&
    source.currentInboundContext?.fragments?.find(
      (fragment) => fragment.kind === "conversation-data" && fragment.text.endsWith(carrier),
    );
  const originalQuote = quote ? quote.text : undefined;
  const quoteText =
    originalQuote && carrier ? originalQuote.slice(0, -carrier.length) + inline : undefined;
  let changed = false;
  recorder.refreshQueuedMessage = async (waitingPrompt) => {
    if (
      waitingPrompt !== prompt ||
      recorder.hasPersisted() ||
      recorder.getPendingInputMessage?.()
    ) {
      return undefined;
    }
    const latest = (await read()) ?? raw;
    if (latest === raw && !changed) {
      return undefined;
    }
    const updated = prefix + render(latest);
    const nextPrompt = latest === raw ? prompt : updated + suffix(prompt);
    const nextTranscript = latest === raw ? transcript : updated + suffix(transcript);
    const text = nextTranscript.slice(prefix.length).trim();
    recorder.replaceTextBeforePersistence?.(text);
    const message = await recorder.resolveMessage();
    if (message?.content !== text) {
      return undefined;
    }
    if (quote && quoteText && originalQuote) {
      const body = sanitizeTranscriptText(latest, "body");
      quote.text = latest === raw ? originalQuote : body ? `${quoteText} ${body}` : quoteText;
    }
    changed = latest !== raw;
    return { prompt: nextPrompt, transcriptPrompt: nextTranscript, message };
  };
}

export async function waitForPreparedReplyQueue(params: {
  activeSessionId: string;
  queueMode: QueueSettings["mode"];
  interruptActiveRun: () => Promise<boolean>;
  waitForActiveRunEnd: (sessionId: string) => Promise<unknown>;
  refreshPreparedState: () => Promise<void>;
  resolveBusyState: () => { isActive: boolean; terminalProducerBlocked?: boolean };
}): Promise<ReplyPayload | undefined> {
  if (params.queueMode === "interrupt") {
    if (!(await params.interruptActiveRun())) {
      return { text: REPLY_RUN_STILL_SHUTTING_DOWN_TEXT };
    }
  } else {
    await params.waitForActiveRunEnd(params.activeSessionId);
  }
  await params.refreshPreparedState();
  const busy = params.resolveBusyState();
  return busy.isActive
    ? {
        text: busy.terminalProducerBlocked
          ? REPLY_RUN_WRITER_FENCE_BLOCKED_TEXT
          : REPLY_RUN_STILL_SHUTTING_DOWN_TEXT,
      }
    : undefined;
}
