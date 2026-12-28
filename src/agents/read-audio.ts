import { createHash } from "node:crypto";
import {
  providerAudioOmissions,
  type AudioContent,
  type ProviderContext,
  type ProviderMessage,
} from "@openclaw/ai/provider-types";
import type { ImageContent, TextContent } from "@openclaw/llm-core";
import { MAX_AUDIO_BYTES } from "@openclaw/media-core/constants";
import type { MediaFact } from "../media/media-facts.js";
import { applyPluginTextReplacements } from "./plugin-text-transforms.js";
import type { ReadToolOptions } from "./sessions/tools/read.js";

type Clip = Parameters<NonNullable<ReadToolOptions["onReadAudio"]>>[0];
type StoredClip = Omit<Clip, "data"> & { data: Buffer | string };
type Allowance = { limit: number; used: number };

function remainingBytes(allowance: Allowance) {
  return Math.max(0, allowance.limit - allowance.used);
}

type Marker = {
  text: string;
  projected?: boolean;
  reservation: Allowance;
  bytes: number;
  sealed?: { subject: string; unchanged: (content: unknown) => boolean };
};
const historyLimit = "Audio omitted: recording history limit reached. Read a shorter clip.";
const attempts = new WeakMap<
  AbortSignal,
  {
    // A string is the note that stays in place of a clip once it is omitted.
    clips: WeakMap<Marker, StoredClip | string>;
    reservation: Allowance;
    active: boolean;
  }
>();
const markers = new WeakMap<TextContent, Marker>();

export function fitsReadAudioTurn(owner: AbortSignal, media: readonly MediaFact[]) {
  const attempt = attempts.get(owner);
  if (!attempt?.reservation.used) {
    return true;
  }
  let available = remainingBytes(attempt.reservation);
  for (const fact of media) {
    if (fact.nativeAudio) {
      if (fact.sizeBytes === undefined || fact.sizeBytes > available) {
        return false;
      }
      available -= fact.sizeBytes;
    }
  }
  return true;
}

export function isReadAudioBlock(block: TextContent) {
  return markers.get(block)?.text === block.text;
}

export function settleReadAudioMarker(source: TextContent, target?: TextContent) {
  const marker = markers.get(source);
  if (!marker || marker.projected) {
    return;
  }
  markers.delete(source);
  if (source.text === marker.text && target?.text === marker.text) {
    markers.set(target, marker);
  } else {
    marker.reservation.used -= marker.bytes;
  }
}

const digest = (content: unknown) =>
  createHash("sha256").update(JSON.stringify(content)).digest("hex");

/**
 * Binds a captured clip to the whole result that carried it: same array, same blocks, same field
 * values. A policy that replaces or rewrites any part of that result also withholds its sound.
 */
export function sealReadAudio(
  block: TextContent,
  content: (TextContent | ImageContent)[],
  subject: string,
) {
  const marker = markers.get(block);
  if (!marker) {
    return;
  }
  const blocks = [...content];
  const seal = digest(content);
  marker.sealed = {
    subject,
    unchanged: (current) =>
      current === content &&
      content.length === blocks.length &&
      blocks.every((item, at) => content[at] === item) &&
      digest(content) === seal,
  };
}

export function createReadAudioReceiver(
  owner: AbortSignal,
  enabled: boolean | undefined,
  supportsAudio: boolean | "pending" | undefined,
): ReadToolOptions["onReadAudio"] {
  if (!enabled || !supportsAudio) {
    return undefined;
  }
  const attempt = attempts.get(owner) ?? {
    clips: new WeakMap<Marker, StoredClip | string>(),
    reservation: { limit: MAX_AUDIO_BYTES, used: 0 },
    active: supportsAudio === true,
  };
  attempts.set(owner, attempt);
  const capture = (clip: Clip): TextContent => {
    owner.throwIfAborted();
    if (clip.data.length > remainingBytes(attempt.reservation)) {
      return {
        type: "text",
        text: "Audio omitted: recording limit reached. Read a shorter clip in a new turn.",
      };
    }
    attempt.reservation.used += clip.data.length;
    const block: TextContent = {
      type: "text",
      text: clip.note ?? `Read ${clip.mimeType} recording. Sound is available only in this turn.`,
    };
    const marker = { text: block.text, reservation: attempt.reservation, bytes: clip.data.length };
    markers.set(block, marker);
    attempt.clips.set(marker, { ...clip });
    return block;
  };
  return Object.assign(capture, {
    available: () => attempt.active,
    remainingBytes: () => remainingBytes(attempt.reservation),
  });
}

export function projectReadAudio(
  context: ProviderContext,
  owner: AbortSignal,
  budget: { remaining: number },
  inputTransforms?: Parameters<typeof applyPluginTextReplacements>[1],
  preserveHistory?: boolean,
  firstResult = 0,
) {
  const attempt = attempts.get(owner);
  if (!attempt || owner.aborted) {
    return undefined;
  }
  attempt.active = true;
  if (preserveHistory && attempt.reservation.used > budget.remaining) {
    throw new Error("The recordings exceed the audio input limit. Send fewer recordings together.");
  }
  attempt.reservation.limit = budget.remaining;
  let insertions: Map<number, ProviderMessage> | undefined;
  let content: (TextContent | AudioContent)[] = [];
  for (const [index, message] of context.messages.entries()) {
    if (index < firstResult || message.role !== "toolResult") {
      continue;
    }
    if (Array.isArray(message.content)) {
      for (const block of message.content) {
        if (block?.type !== "text") {
          continue;
        }
        const marker = markers.get(block);
        if (!marker) {
          continue;
        }
        const clip = attempt.clips.get(marker);
        if (clip === undefined) {
          continue;
        }
        owner.throwIfAborted();
        const { sealed } = marker;
        const rejected = message.isError || marker.text !== block.text;
        if (rejected && !sealed) {
          if (typeof clip !== "string" && !marker.projected) {
            attempt.clips.delete(marker);
            settleReadAudioMarker(block);
          }
          continue;
        }
        if (typeof clip === "string") {
          content.push({ type: "text", text: clip });
          continue;
        }
        const changed = sealed && (rejected || !sealed.unchanged(message.content));
        if (changed || marker.bytes > budget.remaining) {
          if (!marker.projected) {
            attempt.reservation.used -= marker.bytes;
          }
          const text = sealed
            ? `${sealed.subject} from tool result ${message.toolCallId} was not sent: ${changed ? "the result changed after decoding" : "audio input limit reached. Read a shorter range"}.`
            : historyLimit;
          attempt.clips.set(marker, text);
          content.push({ type: "text", text });
          continue;
        }
        const bytes = marker.bytes;
        budget.remaining -= bytes;
        const first = !marker.projected;
        marker.projected = true;
        if (typeof clip.data !== "string") {
          clip.data = clip.data.toString("base64");
        }
        const audio: AudioContent = {
          type: "audio",
          mimeType: clip.mimeType,
          data: clip.data,
        };
        providerAudioOmissions.set(audio, () => {
          if (typeof attempt.clips.get(marker) === "object") {
            attempt.clips.set(marker, historyLimit);
            if (first) {
              attempt.reservation.used -= bytes;
            }
          }
        });
        content.push(
          {
            type: "text",
            text: `Recording from tool result ${message.toolCallId}${clip.path ? ` (${JSON.stringify(applyPluginTextReplacements(clip.path, inputTransforms))})` : ""}:`,
          },
          audio,
        );
      }
    }
    if (content.length && context.messages[index + 1]?.role !== "toolResult") {
      insertions ??= new Map();
      insertions.set(index, {
        role: "user",
        synthetic: true,
        readAudio: true,
        content,
        timestamp: message.timestamp,
      });
      content = [];
    }
  }
  return insertions;
}
