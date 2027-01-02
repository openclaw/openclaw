import {
  scanReasoningTags,
  stripReasoningTagsFromMarkdown,
} from "../../../packages/markdown-core/src/reasoning-tags-batch.js";
import {
  createReasoningTagTextPartitioner,
  type ReasoningTagTextPartitioner,
} from "../../../packages/markdown-core/src/reasoning-tags.js";
import { hasReplyPayloadContent } from "../../interactive/payload.js";
import {
  parseInlineDirectives,
  stripInlineDirectiveTagsForDelivery,
} from "../../utils/directive-tags.js";
import { isSilentReplyText, SILENT_REPLY_TOKEN } from "../tokens.js";
import {
  couldBeModelFramedSilentReplyText,
  isModelFramedSilentReplyText,
  stripMixedSilentReplyTokens,
} from "./mixed-silent-reply-tokens.js";
import type { ReplyDirectiveParseResult } from "./reply-directives.js";
import { findReplyEnvelopeStart } from "./tagged-reply-control.js";

type ConsumeOptions = {
  final?: boolean;
};

export type StreamingDirectiveAccumulator = {
  readonly sourceText: string;
  readonly sourceAppend: string | undefined;
  consume(raw: string, options?: ConsumeOptions): ReplyDirectiveParseResult | null;
  reset(): void;
};

export const streamingMediaPrefix =
  /(?:^|[\r\n])[^\S\r\n]*(?:[*_]{1,2}|`+[^\S\r\n]*)?(?:MEDIA:|(?:MEDIA|MEDI|MED|ME|M)$)/iu;

export const splitTrailingDirective = (
  text: string,
  options?: { preserveTrailingWhitespace?: boolean },
): { text: string; tail: string } => {
  let bufferStart = text.length;
  let trimTextBeforeTail = false;

  const openIndex = text.lastIndexOf("[[");
  if (openIndex >= 0 && !text.includes("]]", openIndex + 2)) {
    bufferStart = openIndex;
    trimTextBeforeTail = true;
  }
  if (text.endsWith("[") && text.length - 1 < bufferStart) {
    bufferStart = text.length - 1;
    trimTextBeforeTail = true;
  }

  const mediaLineStart = Math.max(text.lastIndexOf("\n"), text.lastIndexOf("\r")) + 1;
  const lastLine = text.slice(mediaLineStart);
  if (streamingMediaPrefix.test(lastLine)) {
    bufferStart = Math.min(bufferStart, mediaLineStart);
  }

  if (bufferStart >= text.length) {
    return { text, tail: "" };
  }

  const head = text.slice(0, bufferStart);
  return {
    text: trimTextBeforeTail && !options?.preserveTrailingWhitespace ? head.trimEnd() : head,
    tail: text.slice(bufferStart),
  };
};

const OPEN_REASONING_RETAINED_TAIL = 64;

const stripReasoningForSilenceCheck = (text: string, recoverUnclosed = false) =>
  text.includes("<")
    ? stripReasoningTagsFromMarkdown(text, { mode: "strict", scope: "all", recoverUnclosed })
    : text;

export function createStreamingDirectiveAccumulator(): StreamingDirectiveAccumulator {
  return createStreamingDirectiveSnapshotAccumulator();
}

export function createStreamingDirectiveSnapshotAccumulator(): StreamingDirectiveAccumulator & {
  readonly sourceSettled: boolean;
  consumeSnapshot(raw: string, options: ConsumeOptions & { append?: string }): string | null;
} {
  let pendingTail = "";
  let pendingSeparator = "";
  let replyToId: string | undefined;
  let replyToCurrent = false;
  let replyToTag = false;
  let hasReturnedText = false;
  let pendingProtocol = "";
  let releasedProtocol = 0;
  let protocolResolved = false;
  let protocolParser: ReasoningTagTextPartitioner | undefined;
  let reasoningHold = false;
  let reasoningHoldReleases = false;
  let probeEnvelope = true;
  let envelopeParser: ReasoningTagTextPartitioner | undefined;
  let envelopeSource = "";
  let visibleHead = "";
  let probeTail = "";
  let insideFinalEnvelope = false;
  let sourceText = "";
  let sourceAppend: string | undefined;
  let snapshot: { raw: string; identity: boolean; appendable: boolean; dirty: boolean } | undefined;

  const reset = () => {
    pendingTail = "";
    pendingSeparator = "";
    replyToId = undefined;
    replyToCurrent = false;
    replyToTag = false;
    hasReturnedText = false;
    pendingProtocol = "";
    releasedProtocol = 0;
    protocolResolved = false;
    protocolParser = undefined;
    reasoningHold = false;
    reasoningHoldReleases = false;
    probeEnvelope = true;
    envelopeParser = undefined;
    envelopeSource = "";
    visibleHead = "";
    probeTail = "";
    insideFinalEnvelope = false;
    sourceText = "";
    sourceAppend = undefined;
    snapshot = undefined;
  };

  const consume = (raw: string, options?: ConsumeOptions): ReplyDirectiveParseResult | null => {
    sourceAppend = "";
    let prepared = raw ?? "";
    if (probeEnvelope && (envelopeParser || prepared.trimStart())) {
      if (!envelopeParser && !prepared.trimStart().startsWith("<")) {
        probeEnvelope = false;
      } else {
        envelopeParser ??= createReasoningTagTextPartitioner();
        const deltas = envelopeParser.pushVisible(prepared);
        if (options?.final) {
          deltas.push(...envelopeParser.flush({ recoverUnclosed: false }));
        }
        for (const delta of deltas) {
          if (delta.kind === "text" && visibleHead.length < "<final>".length) {
            const text = visibleHead ? delta.text : delta.text.trimStart();
            visibleHead += text.slice(0, "<final>".length - visibleHead.length).toLowerCase();
          }
        }
        if (!options?.final && visibleHead !== "<final>" && "<final>".startsWith(visibleHead)) {
          const probe = probeTail + prepared;
          probeTail = probe.slice(-6);
          if (envelopeSource || /<final>/i.test(probe)) {
            envelopeSource += prepared;
            return null;
          }
        } else {
          prepared = envelopeSource + prepared;
          if (visibleHead === "<final>") {
            const source = sourceText + pendingProtocol.slice(releasedProtocol) + prepared;
            const start = findReplyEnvelopeStart(source);
            if (start !== undefined) {
              sourceAppend = undefined;
              sourceText = source.slice(0, start);
              prepared = source.slice(start);
              pendingProtocol = "";
              releasedProtocol = 0;
              protocolResolved = false;
              insideFinalEnvelope = true;
            }
          }
          probeEnvelope = false;
          envelopeParser = undefined;
          envelopeSource = "";
        }
      }
    }
    if (!protocolResolved) {
      pendingProtocol += prepared;
      // Defer batch silence checks while the incremental partitioner shows
      // an unclosed reasoning block is still the only content; they would
      // otherwise rescan the whole pending protocol on every delta.
      let heldReasoning = false;
      if (!insideFinalEnvelope) {
        protocolParser ??= createReasoningTagTextPartitioner();
        const deltas = protocolParser.pushVisible(prepared);
        heldReasoning =
          reasoningHold &&
          !options?.final &&
          protocolParser.isInsideReasoning() &&
          !deltas.some((delta) => delta.kind === "text" && delta.text.trim());
        if (heldReasoning && reasoningHoldReleases) {
          releasedProtocol = pendingProtocol.length;
        } else if (heldReasoning) {
          return null;
        } else {
          reasoningHold = false;
        }
      }
      let close = -1;
      if (insideFinalEnvelope) {
        const trimmed = pendingProtocol.trimEnd();
        for (
          let index = trimmed.indexOf("<");
          index >= 0;
          index = trimmed.indexOf("<", index + 1)
        ) {
          const window = trimmed.slice(index, index + "</final>".length).toLowerCase();
          if (
            window === "</final>" ||
            (index + window.length === trimmed.length && "</final>".startsWith(window))
          ) {
            close = index;
            break;
          }
        }
      }
      const closingTail = close < 0 ? "" : pendingProtocol.slice(close).trimEnd().toLowerCase();
      const candidateText =
        close >= 0 &&
        "</final>".startsWith(closingTail) &&
        (!options?.final || closingTail === "</final>")
          ? pendingProtocol.slice(0, close)
          : pendingProtocol;
      const body = heldReasoning
        ? ""
        : insideFinalEnvelope
          ? candidateText
          : stripReasoningForSilenceCheck(candidateText);
      const stripped = heldReasoning ? null : stripMixedSilentReplyTokens(pendingProtocol);
      if (heldReasoning) {
        // Release this chunk downstream; protocol stays unresolved.
      } else if (stripped !== null) {
        prepared = stripped;
        protocolResolved = true;
      } else if (options?.final) {
        if (
          isModelFramedSilentReplyText(body) &&
          (!insideFinalEnvelope || closingTail === "</final>")
        ) {
          if (close >= 0) {
            sourceAppend = undefined;
            sourceText += pendingProtocol.slice(close);
          }
          const reasoningClose = releasedProtocol
            ? scanReasoningTags(pendingProtocol).tags.findLast((tag) => tag.isClose)
            : undefined;
          const reasoningEnd = reasoningClose
            ? reasoningClose.index + reasoningClose.text.length
            : 0;
          if (reasoningEnd > releasedProtocol) {
            sourceAppend = undefined;
            sourceText += pendingProtocol.slice(releasedProtocol, reasoningEnd);
          }
          pendingProtocol = "";
          releasedProtocol = 0;
          protocolResolved = true;
          return null;
        }
        prepared = pendingProtocol.slice(releasedProtocol);
        protocolResolved = true;
      } else {
        const candidate = body.trimStart().toUpperCase();
        if (
          !candidate ||
          SILENT_REPLY_TOKEN.startsWith(candidate) ||
          isSilentReplyText(candidate) ||
          couldBeModelFramedSilentReplyText(body)
        ) {
          if (candidate || body === candidateText) {
            if (candidate && protocolParser?.isInsideReasoning()) {
              reasoningHold = true;
              reasoningHoldReleases = false;
            }
            return null;
          }
          prepared = pendingProtocol.slice(releasedProtocol);
          const openerEnd = pendingProtocol.indexOf(">") + 1;
          const tailStart = pendingProtocol.length - OPEN_REASONING_RETAINED_TAIL;
          if (
            tailStart > openerEnd &&
            stripReasoningForSilenceCheck(pendingProtocol, true).trim()
          ) {
            pendingProtocol =
              pendingProtocol.slice(0, openerEnd) + pendingProtocol.slice(tailStart);
          }
          releasedProtocol = pendingProtocol.length;
          reasoningHold = protocolParser?.isInsideReasoning() === true;
          reasoningHoldReleases = reasoningHold;
        } else {
          prepared = pendingProtocol.slice(releasedProtocol);
          protocolResolved = true;
        }
      }
      if (protocolResolved) {
        pendingProtocol = "";
        releasedProtocol = 0;
        protocolParser = undefined;
        reasoningHold = false;
        reasoningHoldReleases = false;
      }
    }
    sourceAppend = sourceAppend === "" && prepared === raw ? raw : undefined;
    sourceText += prepared;
    const hadPendingTail = pendingTail.length > 0;
    const heldSeparator = pendingSeparator;
    let combined = `${pendingTail}${prepared}`;
    pendingTail = "";
    pendingSeparator = "";

    if (!options?.final) {
      const split = splitTrailingDirective(combined);
      if (split.tail) {
        const tailStart = combined.length - split.tail.length;
        const separator = combined.slice(split.text.length, tailStart);
        pendingSeparator = split.text ? separator : `${heldSeparator}${separator}`;
      }
      combined = split.text;
      pendingTail = split.tail;
    }

    if (!combined) {
      return null;
    }

    const parsed = combined.includes("[[") ? parseInlineDirectives(combined) : undefined;
    let text = parsed && (parsed.hasReplyTag || parsed.hasAudioTag) ? parsed.text : combined;
    if (hadPendingTail && heldSeparator && text.startsWith("[")) {
      text = heldSeparator + text;
    }
    if (options?.final && !hasReturnedText) {
      text = stripInlineDirectiveTagsForDelivery(text).text;
    }
    replyToId = parsed?.replyToExplicitId ?? replyToId;
    replyToCurrent ||= parsed?.replyToCurrent === true;
    replyToTag ||= parsed?.hasReplyTag === true;

    const combinedResult = {
      text,
      replyToId,
      replyToExplicitId: parsed?.replyToExplicitId,
      replyToCurrent,
      replyToTag,
      audioAsVoice: parsed?.audioAsVoice ?? false,
    };

    const streamedWhitespace = hasReturnedText && text.length > 0;
    if (
      !streamedWhitespace &&
      !hasReplyPayloadContent(combinedResult) &&
      !combinedResult.audioAsVoice
    ) {
      return null;
    }

    hasReturnedText ||= Boolean(combinedResult.text);
    return combinedResult;
  };

  return {
    get sourceText() {
      return sourceText;
    },
    get sourceAppend() {
      return sourceAppend;
    },
    get sourceSettled() {
      return protocolResolved && !probeEnvelope;
    },
    consumeSnapshot(raw, { final, append }) {
      if (!final && snapshot?.appendable) {
        const delta =
          append !== undefined && raw.length === snapshot.raw.length + append.length
            ? append
            : raw.startsWith(snapshot.raw)
              ? raw.slice(snapshot.raw.length)
              : null;
        if (delta !== null) {
          sourceText = snapshot.identity ? raw : sourceText + delta;
          sourceAppend = undefined;
          snapshot.raw = raw;
          snapshot.dirty ||= Boolean(delta);
          return delta;
        }
      }
      reset();
      consume(raw, { final });
      sourceAppend = undefined;
      snapshot = {
        raw,
        identity: sourceText === raw,
        appendable:
          !final && protocolResolved && !probeEnvelope && !raw.trimStart().startsWith("<"),
        dirty: false,
      };
      return null;
    },
    consume(raw, options) {
      const replayed = snapshot?.dirty === true;
      if (snapshot?.dirty) {
        const previous = snapshot.raw;
        reset();
        consume(previous);
      }
      snapshot = undefined;
      const result = consume(raw, options);
      if (replayed) {
        sourceAppend = undefined;
      }
      return result;
    },
    reset,
  };
}
