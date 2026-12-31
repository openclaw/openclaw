import { sha256Hex } from "../../infra/crypto-digest.js";
import { copySentMediaDigests, sentMediaDigestsKey } from "../../media/sent-media-digests.js";
import {
  currentMessagingToolText,
  deliveredMessageTextKey,
  getProgressPost,
  type MessagingToolText,
} from "../embedded-agent-helpers/messaging-dedupe.js";
import type {
  MessagingToolSend,
  MessagingToolSourceReplyPayload,
} from "../embedded-agent-messaging.types.js";
import {
  MAX_REDUCED_MESSAGING_ARG_CHARS,
  MAX_SETTLED_MESSAGING_EVIDENCE_CHARS,
  measureToolArgChars,
  reduceMessagingToolArgs,
} from "./execute-event-retention.js";
import { CLI_MESSAGING_EVIDENCE_MAX_CALLS } from "./execute-messaging.js";

function measureSend(send: MessagingToolSend): number {
  const evidence: MessagingToolText = send;
  const digests = copySentMediaDigests(send)[sentMediaDigestsKey];
  return measureToolArgChars({
    ...send,
    delivered: evidence[deliveredMessageTextKey],
    post: getProgressPost(send),
    digests: digests && [...digests],
  });
}

function withComparisonDigest(
  reduced: MessagingToolSend,
  original: MessagingToolSend,
): MessagingToolSend {
  if (getProgressPost(original)) {
    delete reduced.text;
    delete reduced.textComparisonDigest;
    return reduced;
  }
  const text = currentMessagingToolText(original);
  if (text === undefined) {
    return reduced;
  }
  delete reduced.textComparisonDigest;
  if (reduced.text === text) {
    return reduced;
  }
  delete reduced.text;
  const normalized = text.trim();
  if (!normalized) {
    return reduced;
  }
  return { ...reduced, textComparisonDigest: sha256Hex(normalized) };
}

export function createSettledMessagingEvidence() {
  const texts = new Map<string, number>();
  const mediaUrls = new Map<string, number>();
  const textDigests = new Set<string>();
  const mediaUrlDigests = new Set<string>();
  const targets = new Map<string, { send: MessagingToolSend; chars: number }>();
  const sourceReplyPayloads: MessagingToolSourceReplyPayload[] = [];
  let retainedChars = 0;

  const charge = (chars: number): boolean => {
    if (retainedChars + chars > MAX_SETTLED_MESSAGING_EVIDENCE_CHARS) {
      return false;
    }
    retainedChars += chars;
    return true;
  };
  const chargeReduced = (chars: number): void => {
    retainedChars += chars;
  };
  const admitDigest = (digests: Set<string>, digest: string): void => {
    if (digests.has(digest)) {
      return;
    }
    if (digests.size >= CLI_MESSAGING_EVIDENCE_MAX_CALLS) {
      const oldest = digests.keys().next();
      if (!oldest.done) {
        digests.delete(oldest.value);
      }
    }
    digests.add(digest);
  };
  const appendUnique = (
    values: Map<string, number>,
    digests: Set<string>,
    additions: readonly string[],
  ): void => {
    for (const addition of additions) {
      const digest = sha256Hex(addition);
      if (!addition || values.has(addition) || digests.has(digest)) {
        continue;
      }
      if (values.size >= CLI_MESSAGING_EVIDENCE_MAX_CALLS) {
        const oldest = values.keys().next();
        if (!oldest.done) {
          retainedChars -= values.get(oldest.value) ?? 0;
          values.delete(oldest.value);
        }
      }
      if (!charge(addition.length)) {
        admitDigest(digests, digest);
        continue;
      }
      values.set(addition, addition.length);
    }
  };

  return {
    appendTexts: (additions: readonly string[]): void =>
      appendUnique(texts, textDigests, additions),
    appendMediaUrls: (additions: readonly string[]): void =>
      appendUnique(mediaUrls, mediaUrlDigests, additions),
    admitTarget(evidenceKey: string, target: MessagingToolSend): void {
      if (targets.has(evidenceKey)) {
        return;
      }
      if (targets.size >= CLI_MESSAGING_EVIDENCE_MAX_CALLS) {
        const oldest = targets.keys().next();
        const evicted = oldest.done ? undefined : targets.get(oldest.value);
        if (!oldest.done) {
          retainedChars -= evicted?.chars ?? 0;
          targets.delete(oldest.value);
        }
      }
      const chars = measureSend(target);
      if (charge(chars)) {
        targets.set(evidenceKey, { send: target, chars });
        return;
      }
      if (chars <= MAX_REDUCED_MESSAGING_ARG_CHARS) {
        chargeReduced(chars);
        targets.set(evidenceKey, { send: target, chars });
        return;
      }
      const reduction = reduceMessagingToolArgs(target);
      const reduced = withComparisonDigest(
        { ...reduction.args, tool: target.tool, provider: target.provider },
        target,
      );
      const reducedChars = measureSend(reduced);
      chargeReduced(reducedChars);
      targets.set(evidenceKey, { send: reduced, chars: reducedChars });
    },
    pushSourceReplyPayload(
      payload: MessagingToolSourceReplyPayload,
      sourceReplyFinal?: boolean,
    ): void {
      if (sourceReplyPayloads.length >= CLI_MESSAGING_EVIDENCE_MAX_CALLS) {
        sourceReplyPayloads.shift();
      }
      sourceReplyPayloads.push({
        ...payload,
        ...(sourceReplyFinal !== undefined ? { sourceReplyFinal } : {}),
      });
    },
    sourceReplyPayloads: (): MessagingToolSourceReplyPayload[] => [...sourceReplyPayloads],
    texts: (): string[] => [...texts.keys()],
    mediaUrls: (): string[] => [...mediaUrls.keys()],
    targets: (): MessagingToolSend[] => Array.from(targets.values(), ({ send }) => send),
  };
}
