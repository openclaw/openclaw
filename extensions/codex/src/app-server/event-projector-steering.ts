import { randomUUID } from "node:crypto";
import { prepareAgentRunTerminalReply } from "openclaw/plugin-sdk/agent-harness-runtime";

type SteeringAssistantPrefix = {
  itemId: string;
  text: string;
  completed: boolean;
  split: boolean;
  segment: number;
  occurrenceCount: number;
};

type AssistantOccurrences = {
  current?: string;
  ids: string[];
  ownedCount: number;
};

/** Owns the raw assistant cutoffs committed before each steer in one native turn. */
export class CodexSteeringAssistantSegments {
  streamedPartialAssistantItemId: string | undefined;
  private streamedPartialAssistantItemReplaceable = false;
  private readonly visible = new Set<string>();
  private readonly completed = new Map<string, number>();
  private readonly handoffItems = new Set<string>();
  private handoffGeneration = 0;
  private readonly persisted = new Map<string, { text: string; nextSegment: number }>();
  private readonly pending = new Map<string, SteeringAssistantPrefix>();
  private readonly occurrences = new Map<string, AssistantOccurrences>();
  private readonly receiptIds = new Map<string, readonly string[]>();
  // Bytes of a cut answer streamed while its steer is being submitted. Codex may
  // abandon that answer for the steer, so they stay off the live stream until
  // Codex consumes the steer and continues the same answer, or completes it.
  private readonly heldAfterCut = new Map<string, { text: string; released: boolean }>();
  private readonly retracted = new Set<string>();

  beginSnapshot(): void {
    this.pending.clear();
  }

  recordStream(itemId: string, knownStableAnswer: boolean) {
    const replace =
      this.streamedPartialAssistantItemId !== undefined &&
      this.streamedPartialAssistantItemId !== itemId;
    // Codex partial_answer and final_answer text is stable. Replacement mode is for
    // phase-unknown/provisional items; append-only consumers cannot retract bytes.
    if (replace && (!knownStableAnswer || this.streamedPartialAssistantItemReplaceable)) {
      this.streamedPartialAssistantItemReplaceable = true;
    } else if (this.streamedPartialAssistantItemId === undefined) {
      this.streamedPartialAssistantItemReplaceable = !knownStableAnswer;
    }
    this.streamedPartialAssistantItemId = itemId;
    const replaceable = this.streamedPartialAssistantItemReplaceable;
    const replacement = replace && replaceable;
    if (replacement) {
      this.visible.clear();
    }
    this.visible.add(itemId);
    let occurrence = this.occurrences.get(itemId);
    if (!occurrence) {
      occurrence = { ids: [], ownedCount: 0 };
      this.occurrences.set(itemId, occurrence);
    }
    if (!occurrence.current) {
      occurrence.current = randomUUID();
      occurrence.ids.push(occurrence.current);
    }
    return { occurrenceId: occurrence.current, replacement, replaceable };
  }

  clearProvisionalStream(itemId: string) {
    if (
      this.streamedPartialAssistantItemId === itemId &&
      this.streamedPartialAssistantItemReplaceable
    ) {
      this.streamedPartialAssistantItemId = undefined;
      const occurrence = this.occurrences.get(itemId);
      return {
        itemId,
        occurrenceId: occurrence?.current ?? occurrence?.ids.at(-1),
        text: "",
        delta: "",
        replace: true as const,
      };
    }
    return undefined;
  }

  collectOccurrenceIds(itemIds: readonly string[]): string[] {
    return [...new Set(itemIds.flatMap((itemId) => this.occurrences.get(itemId)?.ids ?? []))];
  }

  isVisible(itemId: string): boolean {
    return this.visible.has(itemId);
  }

  /**
   * Decides what a delta may stream. Undefined while held: bytes of a cut answer
   * streamed while its steer was being submitted wait until Codex consumes the steer
   * and continues the same answer. A retracted answer that streams on is re-sent whole.
   */
  passStream(itemId: string, delta: string): { delta: string; resend: boolean } | undefined {
    if (this.retracted.delete(itemId)) {
      this.heldAfterCut.delete(itemId);
      return { delta, resend: true };
    }
    const held = this.heldAfterCut.get(itemId);
    if (!held) {
      return { delta, resend: false };
    }
    if (!held.released) {
      held.text += delta;
      return undefined;
    }
    this.heldAfterCut.delete(itemId);
    return { delta: held.text + delta, resend: false };
  }

  /** Codex consumed steering input: a cut answer that streams on is continuing. */
  recordSteerConsumed(): void {
    for (const held of this.heldAfterCut.values()) {
      held.released = true;
    }
  }

  /**
   * Codex abandons an answer it was streaming when it consumes a steer. A visible,
   * incomplete answer with no committed prefix was never persisted, so it leaves
   * the live stream instead of lingering beside the next answer.
   */
  retractAbandoned(itemId: string) {
    if (
      !this.visible.has(itemId) ||
      this.completed.has(itemId) ||
      this.persisted.has(itemId) ||
      this.heldAfterCut.has(itemId) ||
      this.retracted.has(itemId)
    ) {
      return undefined;
    }
    this.retracted.add(itemId);
    const occurrence = this.occurrences.get(itemId);
    return {
      itemId,
      occurrenceId: occurrence?.current ?? occurrence?.ids.at(-1),
      text: "",
      delta: "",
      replace: true as const,
    };
  }

  recordCompletion(itemId: string): void {
    // A completion owns the whole answer; held bytes reach the transcript through it.
    this.heldAfterCut.delete(itemId);
    this.retracted.delete(itemId);
    // Replays cannot move a completed answer past a later native handoff.
    if (!this.completed.has(itemId)) {
      this.completed.set(itemId, this.handoffGeneration);
    }
  }

  isCompleted(itemId: string): boolean {
    return this.completed.has(itemId);
  }

  recordHandoff(itemId: string): boolean {
    if (itemId && this.handoffItems.has(itemId)) {
      return false;
    }
    if (itemId) {
      this.handoffItems.add(itemId);
    }
    this.handoffGeneration += 1;
    return true;
  }

  survivesHandoff(itemId: string): boolean {
    const completedAt = this.completed.get(itemId);
    return (
      this.persisted.has(itemId) &&
      (completedAt === undefined || completedAt >= this.handoffGeneration)
    );
  }

  remainingText(itemId: string, text: string): string {
    const prefix = this.persisted.get(itemId);
    return prefix && text.startsWith(prefix.text) ? text.slice(prefix.text.length) : text;
  }

  capture(
    itemId: string,
    text: string | undefined,
    completed: boolean,
  ):
    | { itemId: string; text: string; split: boolean; occurrenceIds: readonly string[] }
    | undefined {
    if (text === undefined) {
      return undefined;
    }
    const remainder = this.remainingText(itemId, text);
    if (
      prepareAgentRunTerminalReply({ rawText: remainder }).terminalReply.disposition !== "visible"
    ) {
      return undefined;
    }
    const prefix = this.persisted.get(itemId);
    const split = prefix !== undefined || !completed;
    const segment = prefix?.nextSegment ?? 0;
    const mirrorItemId = split ? `${itemId}:segment:${segment}` : itemId;
    const occurrence = this.occurrences.get(itemId);
    const unownedIds = occurrence?.ids.slice(occurrence.ownedCount) ?? [];
    const occurrenceIds = unownedIds.length
      ? unownedIds
      : (this.receiptIds.get(mirrorItemId) ?? []);
    this.receiptIds.set(mirrorItemId, occurrenceIds);
    this.pending.set(mirrorItemId, {
      itemId,
      text,
      completed,
      split,
      segment,
      occurrenceCount: occurrence?.ids.length ?? 0,
    });
    // The commit awaits I/O. Bytes arriving after this capture must belong to
    // another occurrence even before the captured candidate becomes durable.
    if (occurrence) {
      delete occurrence.current;
    }
    if (!completed && !this.heldAfterCut.has(itemId)) {
      this.heldAfterCut.set(itemId, { text: "", released: false });
    }
    return { itemId: mirrorItemId, text: remainder, split, occurrenceIds };
  }

  consume(mirrorItemId: string): { itemId: string; completed: boolean } | undefined {
    const prefix = this.pending.get(mirrorItemId);
    if (!prefix) {
      return undefined;
    }
    this.pending.delete(mirrorItemId);
    const occurrence = this.occurrences.get(prefix.itemId);
    if (occurrence) {
      occurrence.ownedCount = Math.max(occurrence.ownedCount, prefix.occurrenceCount);
    }
    if (prefix.split) {
      // Each committed candidate owns its captured bytes even if a later write fails.
      this.persisted.set(prefix.itemId, {
        text: prefix.text,
        nextSegment: prefix.segment + 1,
      });
    }
    return { itemId: prefix.itemId, completed: prefix.completed };
  }

  adoptCompletion(sourceId: string, itemId: string, text: string, sourceText?: string): boolean {
    const pending = [...this.pending.values()].find((prefix) => prefix.itemId === sourceId);
    const persisted = this.persisted.get(sourceId);
    const prefix = pending?.text ?? persisted?.text ?? sourceText;
    if (!prefix || !text.startsWith(prefix)) {
      return false;
    }
    if (persisted) {
      this.persisted.set(itemId, persisted);
    }
    const occurrence = this.occurrences.get(sourceId);
    if (occurrence) {
      this.occurrences.set(itemId, occurrence);
    }
    if (pending) {
      pending.itemId = itemId;
    }
    this.visible.delete(sourceId);
    return true;
  }
}
