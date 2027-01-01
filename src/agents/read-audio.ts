import { AsyncLocalStorage } from "node:async_hooks";
import {
  providerAudioOmissions,
  type AudioContent,
  type ProviderContext,
  type ProviderMessage,
} from "@openclaw/ai/provider-types";
import type { TextContent } from "@openclaw/llm-core";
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
};
const attempts = new WeakMap<
  AbortSignal,
  {
    clips: WeakMap<Marker, StoredClip | null>;
    reservation: Allowance;
    active: boolean;
    ogg?: ReadonlyMap<string, string | (() => Promise<string | undefined>)>;
  }
>();
const markers = new WeakMap<TextContent, Marker>();

export function fitsReadAudioTurn(owner: AbortSignal, media: readonly MediaFact[]) {
  const attempt = attempts.get(owner);
  // The original audio can reduce the limit before the first tool read.
  if (
    !attempt ||
    (attempt.reservation.used === 0 && attempt.reservation.limit === MAX_AUDIO_BYTES)
  ) {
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

export function createReadAudioReceiver(
  owner: AbortSignal,
  enabled: boolean | undefined,
  supportsAudio: boolean | "pending" | undefined,
): ReadToolOptions["onReadAudio"] {
  if (!enabled || !supportsAudio) {
    return undefined;
  }
  const attempt = attempts.get(owner) ?? {
    clips: new WeakMap<Marker, StoredClip | null>(),
    reservation: { limit: MAX_AUDIO_BYTES, used: 0 },
    active: supportsAudio === true,
    ogg: undefined,
  };
  attempts.set(owner, attempt);
  // A verified workspace path belongs to this read, not other calls in the same turn.
  const reading = new AsyncLocalStorage<{ path: string; uri: string; lookup: unknown }>();
  const current = (path: string) => {
    const entry = reading.getStore();
    return entry?.path === path && attempt.ogg?.get(entry.uri) === entry.lookup
      ? entry.uri
      : undefined;
  };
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
      text: `Read ${clip.mimeType} recording. Sound is available only in this turn.`,
    };
    const marker = { text: block.text, reservation: attempt.reservation, bytes: clip.data.length };
    markers.set(block, marker);
    const source =
      clip.mimeType === "audio/ogg" ? clip.path && (current(clip.path) ?? clip.path) : clip.path;
    attempt.clips.set(marker, { ...clip, path: source });
    return block;
  };
  return Object.assign(capture, {
    resolveOgg: async (uri: string) => {
      const lookup = attempt.ogg?.get(uri);
      if (owner.aborted || typeof lookup !== "function") {
        return undefined;
      }
      const path = await lookup();
      if (!path || owner.aborted || attempt.ogg?.get(uri) !== lookup) {
        throw new Error("Recording is no longer available.");
      }
      return { path, run: <T>(read: () => T) => reading.run({ path, uri, lookup }, read) };
    },
    allowsOgg: (path: string) =>
      !owner.aborted && (attempt.ogg?.get(path) === path || current(path) !== undefined),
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
  ogg?: ReadonlyMap<string, string | (() => Promise<string | undefined>)>,
) {
  const attempt = attempts.get(owner);
  if (!attempt || owner.aborted) {
    return undefined;
  }
  attempt.active = true;
  attempt.ogg = ogg;
  if (preserveHistory && attempt.reservation.used > budget.remaining) {
    throw new Error("The recordings exceed the audio input limit. Send fewer recordings together.");
  }
  attempt.reservation.limit = budget.remaining;
  let insertions: Map<number, ProviderMessage> | undefined;
  let content: (TextContent | AudioContent)[] = [];
  for (const [index, message] of context.messages.entries()) {
    if (message.role !== "toolResult") {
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
        if (message.isError || marker.text !== block.text) {
          if (clip && !marker.projected) {
            attempt.clips.delete(marker);
            settleReadAudioMarker(block);
          }
          continue;
        }
        if (clip?.mimeType === "audio/ogg" && (!clip.path || !ogg?.has(clip.path))) {
          continue;
        }
        if (!clip || marker.bytes > budget.remaining) {
          if (clip && !marker.projected) {
            attempt.reservation.used -= marker.bytes;
          }
          attempt.clips.set(marker, null);
          content.push({
            type: "text",
            text: "Audio omitted: recording history limit reached. Read a shorter clip.",
          });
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
          if (attempt.clips.get(marker)) {
            attempt.clips.set(marker, null);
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
