import {
  createStreamingDirectiveAccumulator,
  prepareAgentRunTerminalReply,
  type StreamingDirectiveAccumulator,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import type { AssistantMessage } from "openclaw/plugin-sdk/llm";
import { readStringField as readString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { readCodexAsyncQuestions, type CodexAsyncQuestion } from "./async-questions.js";
import type { CodexRunAttemptParams } from "./attempt-params.js";
import {
  createAssistantAsyncDelivery as buildAssistantAsyncDelivery,
  createAssistantCommentaryMessage as buildAssistantCommentaryMessage,
  createAssistantMessage as buildAssistantMessage,
  type AssistantMessageOptions,
} from "./event-projector-assistant-message.js";
import {
  createAssistantItemSuppression,
  type AssistantCompletion,
  shouldAdvancePersistableAssistantBarrier,
  shouldClearTerminalPresentationForNativeItem,
} from "./event-projector-items.js";
import { CodexSteeringAssistantSegments } from "./event-projector-steering.js";
import type { CodexThreadItem, JsonObject } from "./protocol.js";
import type { CodexTranscriptCheckpointEntry } from "./transcript-checkpoint.js";
import { attachCodexAssistantItemIds } from "./upstream-prompt-provenance.js";

type AgentEvent = Parameters<NonNullable<CodexRunAttemptParams["onAgentEvent"]>>[0];
type AnswerCandidateStatus = "candidate" | "superseded" | "selected";

export class CodexAssistantProjection {
  readonly assistantTextByItem = new Map<string, string>();
  private readonly assistantItemOrder: string[] = [];
  private readonly preparedStreams = new Map<
    string,
    { accumulator: StreamingDirectiveAccumulator; text: string }
  >();
  private readonly assistantTimestampByItem = new Map<string, number>();
  private readonly assistantPhaseByItem = new Map<string, string>();
  private readonly assistantDeliveryByItem = new Map<string, string>();
  private readonly assistantQuestionsByItem = new Map<string, CodexAsyncQuestion[]>();
  private latestTerminalAssistantCandidateItemId: string | undefined;
  private latestTerminalAssistantCandidateSuperseded = false;
  private terminalAssistantCandidateEarlierActiveItemIds = new Set<string>();
  private pendingRawTerminalAssistantEchoItemId: string | undefined;
  private readonly lastCommentaryProgressEventByItem = new Map<
    string,
    { phase: "update" | "end"; text: string }
  >();
  private readonly lastAnswerCandidateEventByItem = new Map<
    string,
    { status: AnswerCandidateStatus; text: string }
  >();
  private visibleAnswerCandidateItemId: string | undefined;
  // Codex emits each typed item completion before its matching raw response item.
  // Pair by protocol order because contributors may rewrite only the typed text.
  private pendingRawCommentaryEchoes = 0;
  // Raw lane re-emissions are the echo channel; typed agentMessage completions are deliberate
  // finals (codex-rs userShell injects as user-role, never assistant). Filtering typed items
  // would drop legitimate verbatim answers ("reply with exactly the command output").
  private readonly rawPromotedAssistantItemIds = new Set<string>();
  private readonly suppressItem = createAssistantItemSuppression(() => this.hasDeliveredFinal?.());
  private assistantStarted = false;
  private responseModel: string | undefined;
  // Native handoffs retire earlier finals; terminal summaries contain only the last answer.
  private persistableAssistantBarrier = 0;
  private readonly rejectedDraftIds = new Set<string>();
  // Stable partial answers survive native work, but not a completed transcript mirror.
  private persistedAssistantBarrier = 0;
  // A completed answer mirrored before a steer is already durable. Do not
  // replay it as the enclosing turn's terminal answer if Codex emits no coda.
  private persistedAssistantBoundary = false;
  private readonly steeringSegments = new CodexSteeringAssistantSegments();

  constructor(
    private readonly params: CodexRunAttemptParams,
    private readonly emitAgentEvent: (event: AgentEvent) => void,
    private readonly matchesToolProgressEcho: (text: string) => boolean,
    private readonly nextTranscriptTimestamp: () => number,
    private readonly checkpointCommentary?: (
      itemId: string,
      entry: CodexTranscriptCheckpointEntry,
    ) => void,
    private readonly hasDeliveredFinal?: () => boolean,
  ) {}

  handleNotification(method: string, params: JsonObject): void {
    if (method === "model/rerouted") {
      this.responseModel = readString(params, "toModel") ?? this.responseModel;
    }
  }

  async handleAssistantDelta(params: JsonObject, final = false): Promise<void> {
    const itemId = readString(params, "itemId") ?? "assistant";
    const delta = readString(params, "delta") ?? "";
    if ((!delta && !final) || this.suppressItem(itemId)) {
      return;
    }
    if (itemId !== this.pendingRawTerminalAssistantEchoItemId) {
      this.pendingRawTerminalAssistantEchoItemId = undefined;
    }
    // Deltas carry no phase; item/started has already recorded it.
    const isCommentary = this.isCommentaryAssistantItem(itemId);
    const isAsync = this.isAsyncAssistantItem(itemId);
    const opensNewCandidate = delta && itemId !== this.latestTerminalAssistantCandidateItemId;
    if (opensNewCandidate && !isCommentary && !isAsync) {
      this.markTerminalAssistantCandidateSupersededBy();
    }
    if (!this.assistantStarted) {
      this.assistantStarted = true;
      await this.params.onAssistantMessageStart?.();
    }
    if (this.suppressItem(itemId)) {
      return;
    }
    this.rememberAssistantItem(itemId);
    const text = `${this.assistantTextByItem.get(itemId) ?? ""}${delta}`;
    this.assistantTextByItem.set(itemId, text);
    if (isAsync || this.hasScopedScribeReport()) {
      return;
    }
    if (isCommentary) {
      this.emitCommentaryProgress({ itemId, text, phase: "update" });
      return;
    }
    const phase = this.assistantPhaseByItem.get(itemId);
    const knownStableAnswer = phase === "partial_answer" || phase === "final_answer";
    const { occurrenceId, replacement, replaceable } = this.steeringSegments.recordStream(
      itemId,
      knownStableAnswer,
    );
    let prepared = this.preparedStreams.get(itemId);
    if (!prepared) {
      prepared = { accumulator: createStreamingDirectiveAccumulator(), text: "" };
      this.preparedStreams.set(itemId, prepared);
    }
    const preparedDelta = prepared.accumulator.consume(delta, { final })?.text ?? "";
    const appendBase = prepared.text;
    prepared.text += preparedDelta;
    if (phase === "final_answer") {
      this.emitAnswerCandidate(itemId, "candidate", preparedDelta || delta);
    }
    if (!preparedDelta && !replacement) {
      return;
    }
    const streamPayload = {
      text: prepared.text,
      delta: replacement ? "" : preparedDelta,
      ...(replacement ? { replace: true as const } : {}),
    };
    this.emitAgentEvent({
      stream: "assistant",
      assistantAppendBase: replacement ? undefined : appendBase,
      data: {
        itemId,
        occurrenceId,
        ...streamPayload,
        ...(replaceable ? { replaceable: true as const } : {}),
      },
    });
    // Legacy channel preview callbacks are append-oriented and do not all
    // understand replacement snapshots.
    if (knownStableAnswer && !replaceable) {
      await this.params.onPartialReply?.(streamPayload);
    }
  }

  async recordItemStarted(
    item: CodexThreadItem | undefined,
    itemId: string | undefined,
  ): Promise<void> {
    if (item?.type === "agentMessage" && this.suppressItem(item.id)) {
      return;
    }
    this.noteNativeWorkBarrier(item);
    this.rememberAssistantPhase(item);
    if (
      item?.type === "agentMessage" &&
      itemId &&
      !this.isNonTerminalAssistantItem(itemId) &&
      itemId !== this.pendingRawTerminalAssistantEchoItemId
    ) {
      this.pendingRawTerminalAssistantEchoItemId = undefined;
    }
    if (item?.type === "agentMessage" && itemId) {
      this.rememberAssistantItem(itemId);
    }
    if (
      itemId &&
      !this.isNonTerminalAssistantItem(itemId) &&
      itemId !== this.latestTerminalAssistantCandidateItemId
    ) {
      this.markTerminalAssistantCandidateSupersededBy(itemId, {
        preserveEarlierActiveItem: true,
      });
      if (this.latestTerminalAssistantCandidateSuperseded) {
        this.pendingRawTerminalAssistantEchoItemId = undefined;
      }
    }
    if (
      item?.type === "agentMessage" &&
      itemId &&
      item.text &&
      !this.assistantTextByItem.has(itemId)
    ) {
      // Codex may seed visible text in item/started before sending further deltas.
      await this.handleAssistantDelta({ itemId, delta: item.text });
    }
  }

  recordItemCompleted(
    item: CodexThreadItem | undefined,
    notification?: { itemId: string | undefined; activeItemIds: ReadonlySet<string> },
  ): { itemId: string; message: AssistantMessage; text: string } | undefined {
    if (item?.type === "agentMessage" && this.suppressItem(item.id)) {
      return undefined;
    }
    this.adoptSteeringPrefixForCompletion(item);
    if (item?.type === "agentMessage" && (!notification || notification.itemId)) {
      this.steeringSegments.recordCompletion(notification?.itemId ?? item.id);
    }
    if (notification) {
      this.noteNativeWorkBarrier(item);
    }
    this.rememberAssistantPhase(item);
    if (notification) {
      const { itemId, activeItemIds } = notification;
      if (
        item?.type === "agentMessage" &&
        itemId &&
        !this.isNonTerminalAssistantItem(itemId) &&
        itemId !== this.pendingRawTerminalAssistantEchoItemId
      ) {
        this.pendingRawTerminalAssistantEchoItemId = undefined;
      }
      if (item?.type === "agentMessage" && !this.isNonTerminalAssistantItem(item.id)) {
        this.markLatestTerminalAssistantCandidate(item.id, activeItemIds);
        this.pendingRawTerminalAssistantEchoItemId = item.id;
      } else if (itemId && !this.isNonTerminalAssistantItem(itemId)) {
        this.markTerminalAssistantCandidateSupersededBy(itemId, {
          preserveEarlierActiveItem: true,
        });
        if (this.latestTerminalAssistantCandidateSuperseded) {
          this.pendingRawTerminalAssistantEchoItemId = undefined;
        }
      }
    }
    if (item?.type === "agentMessage" && typeof item.text === "string") {
      this.rememberAssistantItem(item.id);
      this.recordCompletedAssistantText(item.id, item.text);
      if (notification) {
        if (this.isCommentaryAssistantItem(item.id)) {
          this.emitCommentaryProgress({ itemId: item.id, text: item.text, phase: "end" });
          this.pendingRawCommentaryEchoes += 1;
        } else if (
          item.text &&
          !this.isAsyncAssistantItem(item.id) &&
          this.assistantPhaseByItem.get(item.id) === "final_answer"
        ) {
          this.emitAnswerCandidate(item.id, "candidate");
        }
      }
      return this.createAsyncDelivery(item.id);
    }
    return undefined;
  }

  handleRawResponseItemCompleted(
    item: JsonObject,
    activeItemIds: ReadonlySet<string>,
    text: string | undefined,
  ): void {
    const phase = readString(item, "phase");
    const rawItemId = readString(item, "id");
    const candidateWasSupersededBeforeRaw = this.latestTerminalAssistantCandidateSuperseded;
    const pendingTerminalAssistantEchoItemId = this.pendingRawTerminalAssistantEchoItemId;
    const isPendingTerminalAssistantEcho =
      item.role === "assistant" &&
      phase !== "commentary" &&
      pendingTerminalAssistantEchoItemId !== undefined &&
      (rawItemId === undefined || rawItemId === pendingTerminalAssistantEchoItemId);
    if (pendingTerminalAssistantEchoItemId !== undefined && !isPendingTerminalAssistantEcho) {
      this.pendingRawTerminalAssistantEchoItemId = undefined;
    }
    if (!isPendingTerminalAssistantEcho) {
      this.markTerminalAssistantCandidateSupersededBy(rawItemId);
    }
    if (item.role !== "assistant" || this.suppressItem(rawItemId)) {
      return;
    }
    if (phase === "commentary" && this.pendingRawCommentaryEchoes > 0) {
      this.pendingRawCommentaryEchoes -= 1;
      return;
    }
    if (isPendingTerminalAssistantEcho) {
      this.pendingRawTerminalAssistantEchoItemId = undefined;
      // Contributors may rewrite or erase typed text without changing its raw echo.
      return;
    }
    if (
      text === undefined ||
      (!text &&
        (phase === "commentary" ||
          activeItemIds.size > 0 ||
          readString(item, "type") !== "message"))
    ) {
      return;
    }
    const itemId = rawItemId ?? `raw-assistant-${this.assistantItemOrder.length + 1}`;
    const isIdlessTerminalAssistantAfterCompletedWork =
      rawItemId === undefined &&
      pendingTerminalAssistantEchoItemId === undefined &&
      activeItemIds.size === 0;
    if (
      text &&
      phase !== "commentary" &&
      candidateWasSupersededBeforeRaw &&
      itemId !== this.steeringSegments.streamedPartialAssistantItemId &&
      !isIdlessTerminalAssistantAfterCompletedWork
    ) {
      return;
    }
    this.adoptSteeringPrefixForCompletion({ ...item, type: "agentMessage", id: itemId, text });
    if (phase) {
      this.assistantPhaseByItem.set(itemId, phase);
    }
    this.steeringSegments.recordCompletion(itemId);
    this.rememberAssistantItem(itemId);
    this.recordCompletedAssistantText(itemId, text);
    // Empty raw finals prove an actual stop; retain that fact without publishing fake output.
    if (!text) {
      return;
    }
    this.rawPromotedAssistantItemIds.add(itemId);
    if (phase === "commentary") {
      this.emitCommentaryProgress({ itemId, text, phase: "end" });
    } else {
      this.markLatestTerminalAssistantCandidate(itemId, activeItemIds);
    }
  }

  collectAssistantTexts(): string[] {
    const afterHandoff = this.collectPersistableAssistantTexts(this.persistableAssistantBarrier);
    if (afterHandoff.length > 0 || this.persistedAssistantBoundary) {
      return afterHandoff;
    }
    return this.collectPersistableAssistantTexts(0).slice(-1);
  }

  collectCommentaryMessages(): Array<{ itemId: string; message: AssistantMessage }> {
    return this.assistantItemOrder.flatMap((itemId) => {
      const message = this.readCommentaryMessage(itemId);
      return message ? [{ itemId, message }] : [];
    });
  }

  collectTerminalAssistantItemIds(): string[] {
    // A settled terminal row supersedes orphan previews as well as selected items.
    return this.steeringSegments.collectOccurrenceIds(
      this.assistantItemOrder.filter(
        (itemId) => !this.isCommentaryAssistantItem(itemId) && !this.isAsyncAssistantItem(itemId),
      ),
    );
  }

  private readCommentaryMessage(itemId: string): AssistantMessage | undefined {
    const text = this.assistantTextByItem.get(itemId)?.trim();
    const timestamp = this.assistantTimestampByItem.get(itemId);
    return this.isCommentaryAssistantItem(itemId) &&
      text &&
      timestamp !== undefined &&
      !this.isDraftScribeReport(text)
      ? buildAssistantCommentaryMessage(this.params, text, itemId, timestamp)
      : undefined;
  }

  collectAsyncMessages(): Array<{ itemId: string; message: AssistantMessage }> {
    return this.assistantItemOrder.flatMap((itemId) => {
      const delivery = this.createAsyncDelivery(itemId);
      return delivery ? [{ itemId, message: delivery.message }] : [];
    });
  }

  collectSteeringAssistantMessages(
    completedItemIds: ReadonlySet<string>,
    options: AssistantMessageOptions,
  ): Array<{ itemId: string; message: AssistantMessage }> {
    this.steeringSegments.beginSnapshot();
    return this.assistantItemOrder.flatMap((itemId) => {
      const sourceText = this.assistantTextByItem.get(itemId);
      const completed = completedItemIds.has(itemId);
      if (
        (!completed && !this.steeringSegments.isVisible(itemId)) ||
        this.isNonTerminalAssistantItem(itemId) ||
        (sourceText &&
          (this.isToolProgressEchoText(itemId, sourceText.trim()) ||
            this.isDraftScribeReport(sourceText)))
      ) {
        return [];
      }
      const segment = this.steeringSegments.capture(itemId, sourceText, completed);
      if (!segment) {
        return [];
      }
      const message = attachCodexAssistantItemIds(
        this.createAssistantMessage(segment.text, options),
        segment.occurrenceIds,
      );
      message.timestamp = segment.split
        ? this.nextTranscriptTimestamp()
        : (this.assistantTimestampByItem.get(itemId) ?? message.timestamp);
      return [{ itemId: segment.itemId, message }];
    });
  }

  markSteeringMessagePersisted(mirrorItemId: string): void {
    const prefix = this.steeringSegments.consume(mirrorItemId);
    if (!prefix) {
      return;
    }
    if (prefix.completed) {
      const index = this.assistantItemOrder.indexOf(prefix.itemId);
      this.persistableAssistantBarrier = Math.max(this.persistableAssistantBarrier, index + 1);
      this.persistedAssistantBarrier = Math.max(this.persistedAssistantBarrier, index + 1);
    }
    this.persistedAssistantBoundary = true;
  }

  finalizeAnswerCandidate(turn: { status?: string; items?: CodexThreadItem[] }): void {
    const turnItems = turn.items ?? [];
    const lastHook = turnItems.findLastIndex((item) => item.type === "hookPrompt");
    for (const item of turnItems.slice(0, Math.max(lastHook, 0))) {
      if (item.type === "agentMessage") {
        this.rejectDraft(item.id);
      }
    }
    if (turn.status !== "completed" || this.hasDeliveredFinal?.()) {
      this.supersedeVisibleAnswerCandidate();
      return;
    }
    // Native completion may replace a streamed item ID. Cutoffs already own durable
    // prefixes; retire unmatched previews so they cannot replay beside the authoritative answer.
    for (const itemId of this.assistantItemOrder) {
      if (
        !this.steeringSegments.isCompleted(itemId) &&
        !this.isAsyncAssistantItem(itemId) &&
        (this.assistantPhaseByItem.get(itemId) === "final_answer" ||
          this.isCommentaryAssistantItem(itemId))
      ) {
        if (itemId === this.visibleAnswerCandidateItemId) {
          // Activity needs the preview text to publish its superseded transition.
          this.supersedeVisibleAnswerCandidate();
        }
        this.assistantTextByItem.delete(itemId);
      }
    }
    const authoritativeIndex = turnItems.findLastIndex((item) => {
      if (
        item.type !== "agentMessage" ||
        this.rejectedDraftIds.has(item.id) ||
        this.suppressItem(item.id) ||
        typeof item.text !== "string" ||
        item.text.trim().length === 0
      ) {
        return false;
      }
      const phase = readString(item, "phase");
      const delivery = readString(item, "delivery");
      return delivery !== "async" && (phase === "final_answer" || phase === undefined);
    });
    const authoritative = authoritativeIndex >= 0 ? turnItems[authoritativeIndex] : undefined;
    if (this.rejectedDraftIds.size > 0 && this.collectAssistantTexts().length === 0) {
      this.clearRejectedDraftStreams();
    }
    const invalidatedByLaterTool = turnItems
      .slice(authoritativeIndex + 1)
      .some(shouldClearTerminalPresentationForNativeItem);
    if (
      invalidatedByLaterTool ||
      (authoritative?.id === this.latestTerminalAssistantCandidateItemId &&
        this.latestTerminalAssistantCandidateSuperseded)
    ) {
      this.supersedeVisibleAnswerCandidate();
      return;
    }
    const itemId = authoritative?.id ?? this.visibleAnswerCandidateItemId;
    if (!itemId) {
      return;
    }
    if (itemId !== this.visibleAnswerCandidateItemId) {
      this.supersedeVisibleAnswerCandidate();
      this.visibleAnswerCandidateItemId = itemId;
    }
    this.emitAnswerCandidate(itemId, "selected");
  }

  hasAssistantItemTextForSynthesis(): boolean {
    return this.assistantItemOrder.some(
      (itemId) =>
        !this.isNonTerminalAssistantItem(itemId) && Boolean(this.assistantTextByItem.get(itemId)),
    );
  }

  createCurrentAttemptAssistantMessage(
    options: AssistantMessageOptions,
  ): AssistantMessage | undefined {
    for (let i = this.assistantItemOrder.length - 1; i >= 0; i -= 1) {
      const itemId = this.assistantItemOrder[i];
      if (
        !itemId ||
        this.isNonTerminalAssistantItem(itemId) ||
        !this.assistantTextByItem.has(itemId)
      ) {
        continue;
      }
      const text = this.remainingAssistantText(itemId) ?? "";
      const normalizedText = text.trim();
      if (normalizedText && this.isToolProgressEchoText(itemId, normalizedText)) {
        continue;
      }
      return this.createAssistantMessage(text, options);
    }
    return undefined;
  }

  createAssistantMessage(text: string, options: AssistantMessageOptions): AssistantMessage {
    const message = buildAssistantMessage(this.params, text, options);
    return this.responseModel ? { ...message, responseModel: this.responseModel } : message;
  }

  private recordCompletedAssistantText(itemId: string, text: string): void {
    if (
      this.visibleAnswerCandidateItemId === itemId &&
      !prepareAgentRunTerminalReply({ rawText: text }).text.trim()
    ) {
      this.supersedeVisibleAnswerCandidate();
    }
    // Completed text is authoritative even when it replaces rather than extends
    // the streamed prefix. Never let a prepared preview mask its replacement.
    this.preparedStreams.delete(itemId);
    this.assistantTextByItem.set(itemId, text);
  }

  private remainingAssistantText(itemId: string): string | undefined {
    const text = this.assistantTextByItem.get(itemId);
    return text === undefined ? undefined : this.steeringSegments.remainingText(itemId, text);
  }

  private adoptSteeringPrefixForCompletion(item: AssistantCompletion | undefined): void {
    const sourceId = this.steeringSegments.streamedPartialAssistantItemId;
    if (
      item?.type !== "agentMessage" ||
      !sourceId ||
      item.id === sourceId ||
      this.steeringSegments.isCompleted(sourceId) ||
      this.assistantTimestampByItem.has(item.id) ||
      this.isNonTerminalAssistantItem(sourceId) ||
      item.delivery === "async" ||
      (item.phase !== undefined && item.phase !== this.assistantPhaseByItem.get(sourceId))
    ) {
      return;
    }
    const sourceText = this.assistantTextByItem.get(sourceId);
    if (!this.steeringSegments.adoptCompletion(sourceId, item.id, item.text, sourceText)) {
      return;
    }
    // A completion may replace the current uncompleted output ID. A separately
    // started item owns its own text even when it happens to repeat this prefix.
    if (this.visibleAnswerCandidateItemId === sourceId) {
      this.supersedeVisibleAnswerCandidate();
    }
    this.assistantTextByItem.delete(sourceId);
    this.steeringSegments.streamedPartialAssistantItemId = item.id;
  }

  private rememberAssistantPhase(item: CodexThreadItem | undefined): void {
    if (item?.type !== "agentMessage") {
      return;
    }
    const phase = readString(item, "phase");
    if (phase) {
      this.assistantPhaseByItem.set(item.id, phase);
    }
    const delivery = readString(item, "delivery");
    if (delivery) {
      this.assistantDeliveryByItem.set(item.id, delivery);
    }
    if (item.questions !== undefined) {
      const questions = readCodexAsyncQuestions(item.questions);
      if (questions && delivery === "async") {
        this.assistantQuestionsByItem.set(item.id, questions);
      } else {
        this.assistantQuestionsByItem.delete(item.id);
      }
    }
  }

  private isCommentaryAssistantItem(itemId: string): boolean {
    return this.assistantPhaseByItem.get(itemId) === "commentary";
  }

  private isAsyncAssistantItem(itemId: string): boolean {
    return this.assistantDeliveryByItem.get(itemId) === "async";
  }

  private isNonTerminalAssistantItem(itemId: string): boolean {
    return (
      this.isCommentaryAssistantItem(itemId) ||
      this.isAsyncAssistantItem(itemId) ||
      this.rejectedDraftIds.has(itemId)
    );
  }

  private clearRejectedDraftStreams(): void {
    for (const itemId of this.rejectedDraftIds) {
      const occurrenceId = this.steeringSegments.collectOccurrenceIds([itemId]).at(-1);
      if (occurrenceId) {
        this.emitAgentEvent({
          stream: "assistant",
          data: { itemId, occurrenceId, text: "", delta: "", replace: true, replaceable: true },
        });
      }
    }
  }

  private rejectDraft(itemId: string): void {
    if (
      !this.isNonTerminalAssistantItem(itemId) &&
      this.assistantPhaseByItem.get(itemId) !== "partial_answer"
    ) {
      this.rejectedDraftIds.add(itemId);
      if (itemId === this.visibleAnswerCandidateItemId) {
        this.supersedeVisibleAnswerCandidate();
      }
    }
  }

  private hasScopedScribeReport(): boolean {
    return typeof this.params.toolBindings?.knowledge_memory_import_report === "function";
  }

  private isDraftScribeReport(text: string): boolean {
    const format = this.params.toolBindings?.knowledge_memory_import_report;
    return typeof format === "function" && typeof format(text) === "string";
  }

  private emitCommentaryProgress(params: {
    itemId: string;
    text: string;
    phase: "update" | "end";
  }): void {
    const cleared = this.steeringSegments.clearProvisionalStream(params.itemId);
    if (cleared) {
      this.emitAgentEvent({ stream: "assistant", data: cleared });
    }
    const progressText = params.text.trimEnd();
    // Codex completes an item with the same text as its last delta. Channels
    // need that boundary before their first notifying post, so agents must not
    // collapse completion into a text-only duplicate or invent a timer instead.
    const previous = this.lastCommentaryProgressEventByItem.get(params.itemId);
    if (
      !progressText.trim() ||
      this.isDraftScribeReport(progressText) ||
      (previous?.phase === params.phase && previous.text === progressText)
    ) {
      return;
    }
    const current = { phase: params.phase, text: progressText };
    this.lastCommentaryProgressEventByItem.set(params.itemId, current);
    this.emitAgentEvent({
      stream: "item",
      data: {
        itemId: params.itemId,
        kind: "preamble",
        title: "Preamble",
        phase: params.phase,
        progressText,
        source: "codex-app-server",
      },
    });
  }

  private emitAnswerCandidate(itemId: string, status: AnswerCandidateStatus, delta = ""): void {
    if (status !== "selected" && this.hasScopedScribeReport()) {
      return;
    }
    const previous = this.lastAnswerCandidateEventByItem.get(itemId);
    // The assistant stream owns growing text; snapshots belong to lifecycle boundaries.
    if (delta && (previous?.status === status || (!previous && !delta.trim()))) {
      return;
    }
    const text = (
      this.preparedStreams.get(itemId)?.text ??
      prepareAgentRunTerminalReply({ rawText: this.assistantTextByItem.get(itemId) }).text
    ).trim();
    if (!text) {
      return;
    }
    if (status === "candidate" && this.visibleAnswerCandidateItemId !== itemId) {
      this.supersedeVisibleAnswerCandidate();
      this.visibleAnswerCandidateItemId = itemId;
    }
    if (previous?.status === status && previous.text === text) {
      return;
    }
    this.lastAnswerCandidateEventByItem.set(itemId, { status, text });
    this.emitAgentEvent({
      stream: "item",
      data: {
        itemId,
        kind: "answer_candidate",
        title: "Answer candidate",
        phase: "update",
        status,
        progressText: text,
        source: "codex-app-server",
        // Activity consumes this event directly; channel progress must never render it.
        hideFromChannelProgress: true,
      },
    });
  }

  private supersedeVisibleAnswerCandidate(): void {
    const itemId = this.visibleAnswerCandidateItemId;
    if (itemId) {
      this.emitAnswerCandidate(itemId, "superseded");
      this.visibleAnswerCandidateItemId = undefined;
    }
  }

  private markLatestTerminalAssistantCandidate(
    itemId: string,
    activeItemIds: ReadonlySet<string>,
  ): void {
    this.latestTerminalAssistantCandidateItemId = itemId;
    this.latestTerminalAssistantCandidateSuperseded = false;
    this.terminalAssistantCandidateEarlierActiveItemIds = new Set(activeItemIds);
  }

  private markTerminalAssistantCandidateSupersededBy(
    itemId?: string,
    options?: { preserveEarlierActiveItem?: boolean },
  ): void {
    if (!this.latestTerminalAssistantCandidateItemId) {
      return;
    }
    // Preserve app-server ordering where an item already active at assistant
    // completion reports its delayed completion afterward.
    if (itemId && this.terminalAssistantCandidateEarlierActiveItemIds.has(itemId)) {
      if (!options?.preserveEarlierActiveItem) {
        this.terminalAssistantCandidateEarlierActiveItemIds.delete(itemId);
      }
      return;
    }
    this.latestTerminalAssistantCandidateSuperseded = true;
    this.terminalAssistantCandidateEarlierActiveItemIds.clear();
    this.supersedeVisibleAnswerCandidate();
  }

  private collectPersistableAssistantTexts(minIndex: number): string[] {
    let texts: string[] = [];
    let replaceable = false;
    // Walk time order. Unphased text replaces the current segment. Stable partial
    // and final answers accumulate unless they follow a replacement. Native item identity,
    // not text content, determines which answer survives.
    for (const [index, itemId] of this.assistantItemOrder.entries()) {
      const phase = this.assistantPhaseByItem.get(itemId);
      const cutoff = phase === "partial_answer" ? this.persistedAssistantBarrier : minIndex;
      if (
        this.isNonTerminalAssistantItem(itemId) ||
        (index < cutoff && !this.steeringSegments.survivesHandoff(itemId))
      ) {
        continue;
      }
      const text = this.remainingAssistantText(itemId);
      if (!text?.trim() || this.isToolProgressEchoText(itemId, text.trim())) {
        continue;
      }
      const isStableAnswer = phase === "partial_answer" || phase === "final_answer";
      if (!isStableAnswer || replaceable) {
        texts = [text];
        replaceable = !isStableAnswer;
        continue;
      }
      texts.push(text);
    }
    return texts;
  }

  private noteNativeWorkBarrier(item: CodexThreadItem | undefined): void {
    if (
      item &&
      shouldAdvancePersistableAssistantBarrier(item) &&
      this.steeringSegments.recordHandoff(item.id)
    ) {
      this.persistableAssistantBarrier = this.assistantItemOrder.length;
      if (item.type === "hookPrompt") {
        for (const itemId of this.assistantItemOrder) {
          this.rejectDraft(itemId);
        }
      }
    }
  }

  private rememberAssistantItem(itemId: string): void {
    if (!itemId) {
      return;
    }
    if (!this.assistantTimestampByItem.has(itemId)) {
      this.assistantItemOrder.push(itemId);
      this.assistantTimestampByItem.set(itemId, this.nextTranscriptTimestamp());
    }
    if (this.isCommentaryAssistantItem(itemId)) {
      this.checkpointCommentary?.(itemId, {
        read: () => this.readCommentaryMessage(itemId),
        ready: () => this.steeringSegments.isCompleted(itemId),
      });
    }
  }

  private createAsyncDelivery(itemId: string) {
    return this.isAsyncAssistantItem(itemId)
      ? buildAssistantAsyncDelivery(
          this.params,
          this.assistantTextByItem.get(itemId),
          itemId,
          this.assistantTimestampByItem.get(itemId),
          this.assistantQuestionsByItem.get(itemId),
        )
      : undefined;
  }

  private isToolProgressEchoText(itemId: string, text: string): boolean {
    return this.rawPromotedAssistantItemIds.has(itemId) && this.matchesToolProgressEcho(text);
  }
}
