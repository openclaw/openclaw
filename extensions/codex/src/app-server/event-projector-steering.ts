import { randomUUID } from "node:crypto";
import { prepareAgentRunTerminalReply } from "openclaw/plugin-sdk/agent-harness-runtime";

type SteeringAssistantPrefix = {
  itemId: string;
  text: string;
  preparedText: string;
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

export class CodexSteeringAssistantSegments {
  streamedPartialAssistantItemId: string | undefined;
  private streamedPartialAssistantItemReplaceable = false;
  private readonly visible = new Set<string>();
  private readonly completed = new Map<string, number>();
  private readonly handoffItems = new Set<string>();
  private handoffGeneration = 0;
  private readonly persisted = new Map<
    string,
    { text: string; preparedText: string; nextSegment: number }
  >();
  private readonly pending = new Map<string, SteeringAssistantPrefix>();
  private readonly occurrences = new Map<string, AssistantOccurrences>();
  private readonly receiptIds = new Map<string, readonly string[]>();
  private readonly heldAfterCut = new Map<
    string,
    { text: string; raw: string; awaiting: Set<string> }
  >();
  private readonly retracted = new Set<string>();

  beginSnapshot(): void {
    this.pending.clear();
  }

  recordStream(itemId: string, knownStableAnswer: boolean) {
    const replace =
      this.streamedPartialAssistantItemId !== undefined &&
      this.streamedPartialAssistantItemId !== itemId;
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

  passStream(
    itemId: string,
    delta: string,
    rawDelta = delta,
  ): { delta: string; resend: boolean } | undefined {
    if (this.retracted.delete(itemId)) {
      this.heldAfterCut.delete(itemId);
      return { delta, resend: true };
    }
    const held = this.heldAfterCut.get(itemId);
    if (!held) {
      return { delta, resend: false };
    }
    if (held.awaiting.size > 0) {
      held.text += delta;
      held.raw += rawDelta;
      return undefined;
    }
    this.heldAfterCut.delete(itemId);
    return { delta: held.text + delta, resend: false };
  }

  settleHolds(steerId: string | undefined): void {
    for (const [itemId, held] of this.heldAfterCut) {
      if (steerId === undefined) {
        held.awaiting.clear();
      } else {
        held.awaiting.delete(steerId);
      }
      if (held.awaiting.size === 0 && !held.raw) {
        this.heldAfterCut.delete(itemId);
      }
    }
  }

  retractAbandoned(itemId: string) {
    const occurrence = this.occurrences.get(itemId);
    if (
      !this.visible.has(itemId) ||
      this.completed.has(itemId) ||
      (this.persisted.has(itemId) && !occurrence?.current) ||
      this.heldAfterCut.has(itemId)
    ) {
      return undefined;
    }
    this.visible.delete(itemId);
    this.retracted.add(itemId);
    const committed = this.persisted.get(itemId)?.preparedText ?? "";
    return {
      itemId,
      occurrenceId: occurrence?.current ?? occurrence?.ids.at(-1),
      text: committed,
      delta: "",
      replace: true as const,
    };
  }

  recordCompletion(itemId: string): void {
    this.heldAfterCut.delete(itemId);
    this.retracted.delete(itemId);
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
    steerId: string,
    preparedText: string,
  ):
    | { itemId: string; text: string; split: boolean; occurrenceIds: readonly string[] }
    | undefined {
    if (text === undefined) {
      return undefined;
    }
    let shown = text;
    let shownPrepared = preparedText;
    if (!completed) {
      const held = this.heldAfterCut.get(itemId) ?? { text: "", raw: "", awaiting: new Set() };
      held.awaiting.add(steerId);
      this.heldAfterCut.set(itemId, held);
      if (held.raw && text.endsWith(held.raw)) {
        shown = text.slice(0, -held.raw.length);
        shownPrepared = preparedText.slice(0, preparedText.length - held.text.length);
      }
    }
    const remainder = this.remainingText(itemId, shown);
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
      text: shown,
      preparedText: shownPrepared,
      completed,
      split,
      segment,
      occurrenceCount: occurrence?.ids.length ?? 0,
    });
    if (occurrence) {
      delete occurrence.current;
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
      this.persisted.set(prefix.itemId, {
        text: prefix.text,
        preparedText: prefix.preparedText,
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
