import type { RealtimeVoiceAgentConsultTranscriptEntry } from "openclaw/plugin-sdk/realtime-voice-provider";
import { sliceUtf16Safe } from "openclaw/plugin-sdk/string-normalization-runtime";
import type { OpenAIQuicksilverInboundEvent } from "./realtime-quicksilver-events.js";
import {
  boundOpenAIQuicksilverContextItems,
  chunkOpenAIQuicksilverAppendText,
  OPENAI_QUICKSILVER_CONTEXT_MAX_UTF8_BYTES,
} from "./realtime-quicksilver-wire.js";

// The Gateway consumes a verified delivery on its first final. Keep one
// voice entry through the readback boundary, even across UTF-8 context chunks.
const PUBLIC_READBACK_MAX_CHARS = 8_000;
const PUBLIC_READBACK_PREFIX_CHARS = 256;
const PUBLIC_READBACK_GAP = "\n…\n";

// Match Chat's live Talk caption so the saved snapshot keeps the same opening,
// omission marker and latest words. A split surrogate can shorten the prefix by one.
function boundPublicReadback(text: string): string {
  if (text.length <= PUBLIC_READBACK_MAX_CHARS) {
    return text;
  }
  const gap = text.indexOf(PUBLIC_READBACK_GAP);
  const end = gap === PUBLIC_READBACK_PREFIX_CHARS - 1 ? gap : PUBLIC_READBACK_PREFIX_CHARS;
  const prefix = sliceUtf16Safe(text, 0, end).replace(/[\uD800-\uDBFF]$/, "");
  const tailLength = PUBLIC_READBACK_MAX_CHARS - prefix.length - PUBLIC_READBACK_GAP.length;
  return prefix + PUBLIC_READBACK_GAP + sliceUtf16Safe(text, -tailLength);
}

type TranscriptEvent = Extract<
  OpenAIQuicksilverInboundEvent,
  { kind: "transcript-delta" | "transcript-done" }
>;
type TranscriptCallback = (role: "user" | "assistant", text: string, final: boolean) => void;
type PublicationTarget = { onTranscript?: TranscriptCallback; isCurrent?: () => boolean };

type PublicReadback = { eventIds: ReadonlySet<string>; deliver: () => void };

export class OpenAIQuicksilverTranscript {
  private entries: RealtimeVoiceAgentConsultTranscriptEntry[] = [];
  private pendingUserInput = "";
  private partialRole: "user" | "assistant" | undefined;
  private publication: RealtimeVoiceAgentConsultTranscriptEntry[] = [];
  private publicationBytes = 0;
  private publicOutput: "idle" | "expected" | "speaking" = "idle";
  private pendingReadback?: PublicReadback;
  private publicReadback?: { eventIds: ReadonlySet<string>; allowUnkeyed: boolean };

  append(event: TranscriptEvent): void {
    const last = this.entries.at(-1);
    if (last?.role === event.role && this.partialRole === event.role) {
      last.text = event.kind === "transcript-delta" ? last.text + event.text : event.text;
    } else {
      this.entries.push({ role: event.role, text: event.text });
    }
    this.partialRole = event.kind === "transcript-delta" ? event.role : undefined;
    this.entries = boundOpenAIQuicksilverContextItems(this.entries);
  }

  appendPublic(
    event: TranscriptEvent,
    target: PublicationTarget & { canAppend: () => boolean },
  ): void {
    if (!target.canAppend()) {
      return;
    }
    if (event.role === "user") {
      // A blank microphone fragment is not an interruption. Retain spaces within user speech.
      if (event.text.trim()) {
        this.publicOutput = "idle";
        if (this.publicReadback || this.pendingReadback) {
          this.pendingReadback = undefined;
          this.publish(this.consumePublication(), target);
        }
      } else if (this.publicReadback || this.pendingReadback) {
        return;
      }
    } else {
      const id = event.kind === "transcript-delta" ? event.clientEventId : undefined;
      const pending = this.pendingReadback;
      const active = this.publicReadback;
      if (!event.text.trim()) {
        // A tagged blank can precede an unkeyed acknowledgment. Wait for the
        // command's first word and keep only spaces inside ongoing speech.
        if (!active && id && pending?.eventIds.has(id)) {
          this.expectPublicSpeech();
          return;
        }
        if (this.publicOutput !== "speaking" || (active && id && !active.eventIds.has(id))) {
          return;
        }
      } else if (pending && (id ? pending.eventIds.has(id) : this.publicOutput === "idle")) {
        this.startPublicReadback(pending, target);
      } else if (active && (id ? !active.eventIds.has(id) : !active.allowUnkeyed)) {
        // A delayed acknowledgment ends the old speech without claiming the queued answer.
        this.publish(this.consumePublication(), target);
      }
      this.publicOutput = "speaking";
    }
    for (const text of chunkOpenAIQuicksilverAppendText(
      event.text,
      OPENAI_QUICKSILVER_CONTEXT_MAX_UTF8_BYTES,
    )) {
      if (!target.canAppend()) {
        return;
      }
      const bytes = Buffer.byteLength(text, "utf8");
      if (
        !this.publicReadback &&
        this.publicationBytes + bytes > OPENAI_QUICKSILVER_CONTEXT_MAX_UTF8_BYTES
      ) {
        this.publish(this.consumePublication(), target);
        if (!target.canAppend()) {
          return;
        }
      }
      // A bound answer is already in session history. Publish its speech to Chat only.
      if (!this.publicReadback) {
        this.appendPublicContext({ ...event, text });
      }
      const aggregate = this.publication.find((entry) => entry.role === event.role);
      if (aggregate) {
        aggregate.text += text;
        if (this.publicReadback) {
          aggregate.text = boundPublicReadback(aggregate.text);
        }
      } else {
        this.publication.push({ role: event.role, text });
      }
      this.publicationBytes += bytes;
      target.onTranscript?.(event.role, text, false);
    }
  }

  private appendPublicContext(event: TranscriptEvent): void {
    if (event.role === "user") {
      this.pendingUserInput = boundOpenAIQuicksilverContextItems(
        chunkOpenAIQuicksilverAppendText(this.pendingUserInput + event.text).map((text) => ({
          role: "user",
          text,
        })),
      )
        .map((entry) => entry.text)
        .join("");
    }
    const last = this.entries.at(-1);
    let text = event.text;
    if (last?.role === event.role && this.partialRole === event.role) {
      this.entries.pop();
      text = last.text + text;
    }
    this.entries.push(
      ...chunkOpenAIQuicksilverAppendText(text).map((chunk) => ({ role: event.role, text: chunk })),
    );
    this.entries = boundOpenAIQuicksilverContextItems(this.entries);
    this.partialRole = event.role;
  }

  latestUserInput(): string {
    return this.pendingUserInput;
  }

  clearPendingUserInput(): void {
    this.pendingUserInput = "";
    this.partialRole = undefined;
  }

  consume() {
    const snapshot = { context: this.entries, publication: this.consumePublication() };
    this.entries = [];
    this.clearPendingUserInput();
    this.pendingReadback = undefined;
    return snapshot;
  }

  expectPublicSpeech(): void {
    // A send is not a speech boundary. Keep accepting the old command's
    // fragments, but the next unkeyed speech can belong to the new request.
    if (this.publicOutput === "idle") {
      this.publicOutput = "expected";
    }
    if (this.publicReadback) {
      this.publicReadback.allowUnkeyed = false;
    }
  }

  queuePublicReadback(readback: PublicReadback): void {
    this.pendingReadback = readback;
  }

  private startPublicReadback(readback: PublicReadback, target: PublicationTarget): void {
    this.pendingReadback = undefined;
    this.publish(this.consumePublication(), target);
    this.partialRole = undefined;
    this.publicReadback = { eventIds: readback.eventIds, allowUnkeyed: true };
    readback.deliver();
  }

  private consumePublication(): RealtimeVoiceAgentConsultTranscriptEntry[] {
    const publication = this.publication;
    if (this.publicReadback) {
      publication[0] ??= { role: "assistant", text: "" };
      this.publicReadback = undefined;
    }
    this.publication = [];
    this.publicationBytes = 0;
    return publication;
  }

  publish(
    publication: readonly RealtimeVoiceAgentConsultTranscriptEntry[],
    target: PublicationTarget,
  ): void {
    for (const entry of publication) {
      if (target.isCurrent?.() === false) {
        break;
      }
      target.onTranscript?.(entry.role, entry.text, true);
    }
  }

  clear(): void {
    this.consume();
    this.publicOutput = "idle";
  }
}
