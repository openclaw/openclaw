import { randomUUID } from "node:crypto";
import { prepareAgentRunTerminalReply } from "openclaw/plugin-sdk/agent-harness-runtime";

type AssistantOccurrences = {
  current?: string;
  ids: string[];
  ownedCount: number;
};

type SavedText = { text: string; kept?: string; nextSegment: number; split: boolean };

export class CodexSteeringAssistantSegments {
  streamedPartialAssistantItemId: string | undefined;
  private streamedPartialAssistantItemReplaceable = false;
  private readonly visible = new Set<string>();
  private readonly completed = new Map<string, number>();
  private readonly handoffItems = new Set<string>();
  private handoffGeneration = 0;
  private readonly saved = new Map<string, SavedText>();
  private proposed = new Map<string, { text: string; split: boolean; completed: boolean }>();
  private readonly steeredText = new Map<string, string>();
  private readonly occurrences = new Map<string, AssistantOccurrences>();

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

  recordCompletion(itemId: string): void {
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
      this.steeredText.has(itemId) &&
      (completedAt === undefined || completedAt >= this.handoffGeneration)
    );
  }

  remainingText(itemId: string, text: string): string {
    const prefix = this.steeredText.get(itemId);
    return prefix && text.startsWith(prefix) ? text.slice(prefix.length) : text;
  }

  unsavedText(itemId: string, text: string): string {
    const saved = this.saved.get(itemId);
    const prefix = saved?.kept ?? saved?.text;
    return prefix && text.startsWith(prefix) ? text.slice(prefix.length) : text;
  }

  proposeSteer(): void {
    this.proposed = new Map(
      [...this.saved].flatMap(([itemId, { text, split }]) =>
        text ? [[itemId, { text, split, completed: this.isCompleted(itemId) }]] : [],
      ),
    );
  }

  acceptSteer() {
    const accepted = [...this.proposed].map(([itemId, { text, split, completed }]) => {
      if (split) {
        this.steeredText.set(itemId, text);
      }
      const saved = this.saved.get(itemId);
      if (saved?.kept !== undefined) {
        saved.kept = text;
      }
      return { itemId, completed };
    });
    this.proposed.clear();
    return accepted;
  }

  take(itemId: string, text: string) {
    const previous = this.saved.get(itemId);
    const remainder = previous?.text === text ? "" : this.unsavedText(itemId, text);
    if (
      prepareAgentRunTerminalReply({ rawText: remainder }).terminalReply.disposition !== "visible"
    ) {
      return undefined;
    }
    const segment = previous?.nextSegment ?? 0;
    const split = segment > 0 || !this.isCompleted(itemId);
    const next: SavedText = { text, nextSegment: segment + 1, split };
    this.saved.set(itemId, next);
    const occurrence = this.occurrences.get(itemId);
    const ownedCount = occurrence?.ownedCount ?? 0;
    const occurrenceIds = occurrence?.ids.slice(ownedCount) ?? [];
    if (occurrence) {
      occurrence.ownedCount = occurrence.ids.length;
      delete occurrence.current;
    }
    return {
      itemId: split ? `${itemId}:segment:${segment}` : itemId,
      text: remainder,
      split,
      occurrenceIds,
      release: (omitted = false) => {
        const owner = [...this.saved].find(([, current]) => current === next)?.[0];
        if (owner === undefined) {
          return false;
        }
        if (omitted) {
          next.kept = previous?.kept ?? previous?.text ?? "";
          return true;
        }
        this.saved.set(owner, { ...next, text: previous?.text ?? "", kept: previous?.kept });
        this.proposed.delete(owner);
        if (occurrence) {
          occurrence.ownedCount = ownedCount;
        }
        return true;
      },
    };
  }

  adoptCompletion(sourceId: string, itemId: string, text: string, sourceText?: string): boolean {
    const saved = this.saved.get(sourceId);
    const prefix = saved?.text || sourceText;
    if (!prefix || !text.startsWith(prefix)) {
      return false;
    }
    if (saved) {
      this.saved.set(itemId, saved);
      this.saved.delete(sourceId);
    }
    const proposed = this.proposed.get(sourceId);
    if (proposed) {
      this.proposed.set(itemId, proposed);
    }
    const steered = this.steeredText.get(sourceId);
    if (steered !== undefined) {
      this.steeredText.set(itemId, steered);
    }
    const occurrence = this.occurrences.get(sourceId);
    if (occurrence) {
      this.occurrences.set(itemId, occurrence);
    }
    this.visible.delete(sourceId);
    return true;
  }
}
