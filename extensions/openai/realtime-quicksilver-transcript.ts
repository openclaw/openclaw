import {
  type RealtimeVoiceAgentConsultTranscriptEntry,
  truncateUtf16Safe,
} from "openclaw/plugin-sdk/realtime-voice-provider";
import type { OpenAIQuicksilverInboundEvent } from "./realtime-quicksilver-events.js";
import {
  boundOpenAIQuicksilverContextItems,
  chunkOpenAIQuicksilverAppendText,
  OPENAI_QUICKSILVER_CONTEXT_MAX_UTF8_BYTES,
} from "./realtime-quicksilver-wire.js";

// The Gateway consumes a verified delivery on its first final. Keep one
// voice entry through the readback boundary, even across UTF-8 context chunks.
const PUBLIC_READBACK_MAX_CHARS = 8_000;

type TranscriptEvent = Extract<
  OpenAIQuicksilverInboundEvent,
  { kind: "transcript-delta" | "transcript-done" }
>;
type TranscriptCallback = (role: "user" | "assistant", text: string, final: boolean) => void;
type PublicationTarget = { onTranscript?: TranscriptCallback; isCurrent?: () => boolean };

export class OpenAIQuicksilverTranscript {
  private entries: RealtimeVoiceAgentConsultTranscriptEntry[] = [];
  private pendingUserInput = "";
  private partialRole: "user" | "assistant" | undefined;
  private publication: RealtimeVoiceAgentConsultTranscriptEntry[] = [];
  private publicationBytes = 0;
  private publicReadback = false;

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
    for (const text of chunkOpenAIQuicksilverAppendText(
      event.text,
      OPENAI_QUICKSILVER_CONTEXT_MAX_UTF8_BYTES,
    )) {
      if (!target.canAppend()) {
        return;
      }
      // Only actual speech interrupts a readback. Once it starts, keep spaces between words.
      if (this.publicReadback && event.role === "user" && !text.trim()) {
        continue;
      }
      const bytes = Buffer.byteLength(text, "utf8");
      if (
        this.publicReadback
          ? event.role === "user"
          : this.publicationBytes + bytes > OPENAI_QUICKSILVER_CONTEXT_MAX_UTF8_BYTES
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
        if (!this.publicReadback || aggregate.text.length <= PUBLIC_READBACK_MAX_CHARS) {
          aggregate.text += text;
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
    this.clear();
    return snapshot;
  }

  beginPublicReadback(target: PublicationTarget): void {
    this.publish(this.consumePublication(), target);
    this.publicReadback = true;
  }

  endPublicReadback(target: PublicationTarget): void {
    if (this.publicReadback) {
      this.publish(this.consumePublication(), target);
    }
  }

  private consumePublication(): RealtimeVoiceAgentConsultTranscriptEntry[] {
    const publication = this.publication;
    if (this.publicReadback) {
      publication[0] = {
        role: "assistant",
        text: truncateUtf16Safe(publication[0]?.text ?? "", PUBLIC_READBACK_MAX_CHARS),
      };
      this.publicReadback = false;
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
    this.entries = [];
    this.clearPendingUserInput();
    this.consumePublication();
  }
}
