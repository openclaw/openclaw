import type { Turn as SDKTurn } from "openai/resources/beta/agents/sessions/turns";
import { createAgentHarnessAssistantMessage } from "openclaw/plugin-sdk/agent-harness-attempt-runtime";
import {
  classifyAgentHarnessTerminalOutcome,
  normalizeUsage,
  type AgentHarnessAttemptParamsV2,
  type AgentHarnessAttemptResult,
  type NormalizedUsage,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import type { AssistantMessage } from "openclaw/plugin-sdk/llm";
import type { SessionTurnHistory } from "openclaw/plugin-sdk/session-transcript-runtime";
import {
  isAgentsApiTerminalTurn,
  type AgentsApiEvent,
  type AgentsApiItem,
} from "./agentsapi-client.js";
import { AgentsApiNativeToolProjection } from "./agentsapi-native-tool-projection.js";
import { readAgentsApiFinalItems, readAgentsApiFinalText } from "./agentsapi-text.js";
import {
  canRecordAgentsApiTranscriptText,
  iterateAgentsApiTranscriptItems,
  joinTextParts,
  readTextParts,
} from "./agentsapi-transcript.js";
import { aggregateAgentsApiUsage, makeAgentsApiZeroUsage } from "./agentsapi-usage.js";

type AgentEvent = Parameters<NonNullable<AgentHarnessAttemptParamsV2["onAgentEvent"]>>[0];
type NativeTurn = SDKTurn | NonNullable<AgentsApiEvent["turn"]>;
type AgentsApiReply = {
  lastAssistant?: AssistantMessage;
  usage?: NormalizedUsage;
  assistantUsage: AssistantMessage["usage"];
};
type AssistantRow = AssistantMessage & {
  idempotencyKey: string;
  openclawStreamFallback?: unknown;
  openclawDisplayContent?: unknown;
};

type NativeTextState = {
  turnId: string;
  item: AgentsApiItem;
  terminal: boolean;
  completionObserved: boolean;
  saved: boolean;
  texts: Map<number, string>;
  summaries: Map<number, string>;
  recoveredPartial: boolean;
  lastCommentary?: { phase: "update" | "end"; text: string };
  lastAssistantText?: string;
};

export class AgentsApiMessageProjection {
  readonly reply: AgentsApiReply = { assistantUsage: makeAgentsApiZeroUsage() };
  private readonly items = new Map<string, NativeTextState>();
  private readonly turnByItem = new Map<string, string>();
  private readonly usageByTurn = new Map<string, NormalizedUsage>();
  private canonicalUsageRecorded = false;
  private readonly nativeTools: AgentsApiNativeToolProjection;
  private visibleAssistantItemId: string | undefined;
  private reasoningOpen = false;
  private lastReasoningText = "";
  private finalTurnId: string | undefined;
  private classification: AgentHarnessAttemptResult["agentHarnessResultClassification"];
  private timestamp = Date.now();
  private presentationEnabled = true;
  private readonly recordedGatewayCallIds = new Set<string>();
  private readonly finishedAnswers = new Set<NativeTextState>();
  private readonly turnIds: string[] = [];

  constructor(
    private readonly params: AgentHarnessAttemptParamsV2,
    private readonly history: SessionTurnHistory,
    private readonly remoteSessionId: string,
    private readonly emitEvent: (event: AgentEvent) => void | Promise<void>,
    private readonly assertCurrent: () => void,
  ) {
    this.nativeTools = new AgentsApiNativeToolProjection(
      params,
      history,
      remoteSessionId,
      (event) => this.emit(event),
      assertCurrent,
      () => this.nextTimestamp(),
      () => this.presentationEnabled,
    );
  }

  get toolMetas(): AgentHarnessAttemptResult["toolMetas"] {
    return this.nativeTools.toolMetas;
  }

  get lastToolError(): AgentHarnessAttemptResult["lastToolError"] {
    return this.nativeTools.lastToolError;
  }

  get itemLifecycle(): AgentHarnessAttemptResult["itemLifecycle"] {
    const states = [...this.items.values()];
    const completedCount = states.filter((state) => state.terminal).length;
    const tools = this.nativeTools.itemLifecycle;
    return {
      startedCount: states.length + tools.startedCount,
      completedCount: completedCount + tools.completedCount,
      activeCount: states.length - completedCount + tools.activeCount,
    };
  }

  get resultClassification(): AgentHarnessAttemptResult["agentHarnessResultClassification"] {
    return this.classification;
  }

  recordUsage(model: AgentHarnessAttemptParamsV2["model"], turns: SDKTurn[]): void {
    this.canonicalUsageRecorded = true;
    const aggregated = aggregateAgentsApiUsage(model, turns, this.usageByTurn);
    this.reply.usage = aggregated.usage;
    this.reply.assistantUsage = aggregated.assistantUsage;
  }

  get tokenUsage(): NormalizedUsage | undefined {
    if (this.canonicalUsageRecorded) {
      return this.reply.usage;
    }
    return aggregateAgentsApiUsage(this.params.model, [], this.usageByTurn).usage;
  }

  async observe(event: AgentsApiEvent): Promise<void> {
    this.assertCurrent();
    if (this.finalTurnId) {
      return;
    }
    if (
      event.turn?.subagent_id === null &&
      [
        "agent.session.turn.completed",
        "agent.session.turn.failed",
        "agent.session.turn.cancelled",
      ].includes(event.type)
    ) {
      this.recordTurnUsage({ ...event.turn, usage: event.usage ?? event.turn.usage });
    }
    if (event.item) {
      const turnId =
        event.item.turn_id ??
        event.turn_id ??
        this.turnByItem.get(event.item.id) ??
        this.nativeTools.resolveTurnId(event.item.id);
      if (!turnId) {
        throw new Error("Agents API output item has no turn identity");
      }
      this.rememberTurn(turnId);
      const itemId = event.item.id;
      await this.saveFinishedAnswers((state) => state.item.id !== itemId);
      await this.recordItem(turnId, event.item, event.type === "agent.session.turn.item.done");
      return;
    }
    if (event.type === "agent.output.command_execution_output.delta") {
      await this.nativeTools.observeOutput(event);
      return;
    }
    if (
      event.type === "agent.session.turn.output_text.delta" ||
      event.type === "agent.session.turn.output_text.done" ||
      ((event.type === "agent.session.turn.content_part.added" ||
        event.type === "agent.session.turn.content_part.done") &&
        event.part?.type === "output_text")
    ) {
      const state = this.eventItem(event);
      if (!state) {
        return;
      }
      const index = event.content_index ?? 0;
      state.texts.set(
        index,
        event.type.endsWith(".delta")
          ? (state.texts.get(index) ?? "") + (event.delta ?? "")
          : (event.text ?? event.part?.text ?? ""),
      );
      await this.emitAssistant(state, false, event.delta ?? "");
      return;
    }
    if (event.type.startsWith("agent.session.turn.reasoning_summary_")) {
      const state = this.eventItem(event);
      if (!state) {
        return;
      }
      const index = event.summary_index ?? 0;
      if (event.type.endsWith("text.delta")) {
        state.summaries.set(index, (state.summaries.get(index) ?? "") + (event.delta ?? ""));
      } else if (event.type.endsWith("text.done") || event.type.endsWith("part.done")) {
        state.summaries.set(index, event.text ?? event.part?.text ?? "");
      } else if (event.part?.text) {
        state.summaries.set(index, event.part.text);
      }
      await this.emitReasoning();
      return;
    }
    if (event.type.startsWith("agent.session.environment.")) {
      await this.emitEnvironment(event);
    }
  }

  recordGatewayTranscriptReceipt(turnId: string, callId: string): void {
    this.assertCurrent();
    this.recordedGatewayCallIds.add(`${turnId}:${callId}`);
  }

  async saveFinishedAnswers(
    belongs: (state: NativeTextState) => boolean = () => true,
  ): Promise<void> {
    for (const state of [...this.finishedAnswers].filter(belongs)) {
      this.finishedAnswers.delete(state);
      const id = this.identity(state.turnId, state.item.id);
      const text = joinTextParts(state.texts);
      await this.saveText(
        state,
        {
          ...createAgentHarnessAssistantMessage(this.attribution(), text, {
            aborted: false,
            timestamp: this.nextTimestamp(),
          }),
          stopReason: "toolUse",
          openclawStreamFallback: { replacementText: text, source: "segment", itemId: id },
          idempotencyKey: `${id}:answer`,
        },
        [id],
      );
    }
  }

  private rememberTurn(turnId: string): number {
    const index = this.turnIds.indexOf(turnId);
    return index >= 0 ? index : this.turnIds.push(turnId) - 1;
  }

  async reconcile(
    turn: NativeTurn,
    items: AgentsApiItem[],
    options: { presentation?: boolean } = {},
  ): Promise<void> {
    this.assertCurrent();
    if (this.finalTurnId) {
      return;
    }
    const previousPresentation = this.presentationEnabled;
    this.presentationEnabled = previousPresentation && options.presentation !== false;
    try {
      const terminalTurn = isAgentsApiTerminalTurn(turn.status);
      const turnIndex = this.rememberTurn(turn.id);
      const reached = new Set<string>();
      await this.saveFinishedAnswers((state) => this.turnIds.indexOf(state.turnId) < turnIndex);
      for (const projected of iterateAgentsApiTranscriptItems(
        turn.id,
        items,
        turn.status,
        terminalTurn,
        this.recordedGatewayCallIds,
        (itemId) => this.items.get(this.identity(turn.id, itemId))?.completionObserved === true,
      )) {
        const { item, terminal, transcriptReady } = projected;
        await this.saveFinishedAnswers((state) => reached.has(state.item.id));
        reached.add(item.id);
        await this.recordItem(
          turn.id,
          item,
          terminal,
          turn.status,
          true,
          transcriptReady || terminalTurn,
        );
      }
      this.recordTurnUsage(turn);
      if (isAgentsApiTerminalTurn(turn.status)) {
        for (const state of this.items.values()) {
          if (state.turnId !== turn.id || state.terminal) {
            continue;
          }
          state.terminal = true;
        }
        await this.nativeTools.reconcileRemaining(turn.id, turn.status);
      }
    } finally {
      this.presentationEnabled = previousPresentation;
    }
  }

  async commit(turn: NativeTurn, items: AgentsApiItem[]): Promise<void> {
    this.assertCurrent();
    if (this.finalTurnId) {
      if (this.finalTurnId !== turn.id) {
        throw new Error("Agents API reply was already committed for a different terminal turn");
      }
      return;
    }
    await this.reconcile(turn, items);
    await this.endReasoning();
    const text = readAgentsApiFinalText(items);
    if (!this.canonicalUsageRecorded) {
      this.recordUsage(this.params.model, []);
    }
    const assistant = createAgentHarnessAssistantMessage(this.attribution(), text, {
      aborted: turn.status === "cancelled",
      promptError: turn.error?.message,
      timestamp: this.nextTimestamp(),
    });
    assistant.usage = this.reply.assistantUsage;
    this.classification = classifyAgentHarnessTerminalOutcome({
      assistantTexts: [text],
      reasoningText: this.reasoningText(),
      promptError: turn.error,
      turnCompleted: isAgentsApiTerminalTurn(turn.status),
    });
    const finals = readAgentsApiFinalItems(items).map((item) => ({
      item,
      state: this.items.get(this.identity(turn.id, item.id)),
    }));
    const unsaved = finals.filter(({ state }) => !state?.saved).map(({ item }) => item);
    const remainder = readAgentsApiFinalText(unsaved);
    const replyItemId = `agentsapi:${this.remoteSessionId}:${turn.id}:reply`;
    if (text) {
      const assistantItemIds = this.visibleAssistantItemId
        ? [this.visibleAssistantItemId, replyItemId]
        : [replyItemId];
      this.finishedAnswers.clear();
      this.reply.lastAssistant = await this.append(
        {
          ...assistant,
          ...(unsaved.length < finals.length
            ? { openclawDisplayContent: remainder ? [{ type: "text", text: remainder }] : [] }
            : {}),
          idempotencyKey: `agentsapi:${this.remoteSessionId}:${turn.id}`,
        },
        assistantItemIds,
      );
      this.assertCurrent();
      await this.params.onAssistantMessageStart?.();
      this.assertCurrent();
    }
    await this.emitAssistantSnapshot(replyItemId, text);
    if (text) {
      this.assertCurrent();
      await this.params.onPartialReply?.({ text });
      this.assertCurrent();
    }
    this.finalTurnId = turn.id;
  }

  async commitUsage(turn: NativeTurn): Promise<void> {
    this.assertCurrent();
    if (this.reply.usage?.total === undefined) {
      return;
    }
    await this.append({
      ...createAgentHarnessAssistantMessage(this.attribution(), "", {
        aborted: false,
        content: [],
        timestamp: this.nextTimestamp(),
      }),
      usage: this.reply.assistantUsage,
      idempotencyKey: `agentsapi:${this.remoteSessionId}:${turn.id}`,
    });
  }

  private async recordItem(
    turnId: string,
    item: AgentsApiItem,
    terminal: boolean,
    enclosingStatus?: string,
    canonical = false,
    recordTranscript = true,
  ): Promise<void> {
    if (
      item.type === "function_call" ||
      item.type === "function_call_output" ||
      item.role === "user"
    ) {
      return;
    }
    if (
      await this.nativeTools.recordItem(
        turnId,
        item,
        terminal,
        enclosingStatus,
        canonical,
        recordTranscript,
      )
    ) {
      return;
    }
    if (item.type !== "message" && item.type !== "reasoning") {
      return;
    }
    const id = this.identity(turnId, item.id);
    let state = this.items.get(id);
    if (state?.terminal && !canonical) {
      return;
    }
    if (!state) {
      state = {
        turnId,
        item,
        terminal: false,
        completionObserved: false,
        saved: false,
        texts: new Map(),
        summaries: new Map(),
        recoveredPartial: false,
      };
      this.items.set(id, state);
      this.turnByItem.set(item.id, turnId);
    }
    state.item = item;
    if (!canonical && terminal) {
      state.completionObserved = true;
    }
    if (canonical && !terminal) {
      state.recoveredPartial = true;
    }
    if (item.type === "message" && item.role === "assistant") {
      if (terminal || canonical || state.texts.size === 0) {
        state.texts = readTextParts(item.content, "output_text");
      }
      await this.emitAssistant(state, terminal);
      if (
        state.saved ||
        !recordTranscript ||
        !(terminal || canonical) ||
        !canRecordAgentsApiTranscriptText(item, enclosingStatus, state.completionObserved) ||
        !joinTextParts(state.texts)
      ) {
        state.terminal = terminal;
        return;
      }
      if (item.phase !== "commentary") {
        this.finishedAnswers.add(state);
      } else {
        await this.saveText(state, {
          ...createAgentHarnessAssistantMessage(this.attribution(), joinTextParts(state.texts), {
            aborted: false,
            timestamp: this.nextTimestamp(),
          }),
          openclawStreamFallback: {
            replacementText: joinTextParts(state.texts),
            source: "segment",
            itemId: id,
          },
          idempotencyKey: `${id}:commentary`,
        });
      }
    } else if (item.type === "reasoning") {
      if (terminal || canonical || state.summaries.size === 0) {
        state.summaries = readTextParts(item.summary, "summary_text");
      }
      await this.emitReasoning();
      if (terminal) {
        const text = joinTextParts(state.summaries);
        if (
          !state.saved &&
          recordTranscript &&
          canRecordAgentsApiTranscriptText(item, enclosingStatus, state.completionObserved) &&
          text
        ) {
          await this.saveText(state, {
            ...createAgentHarnessAssistantMessage(this.attribution(), "", {
              aborted: false,
              timestamp: this.nextTimestamp(),
              content: [{ type: "thinking", thinking: text }],
            }),
            idempotencyKey: `${id}:reasoning`,
          });
        }
        await this.endReasoning();
      }
    }
    state.terminal = terminal;
  }

  private async emitAssistant(
    state: NativeTextState,
    terminal: boolean,
    delta = "",
  ): Promise<void> {
    const id = this.identity(state.turnId, state.item.id);
    const text = joinTextParts(state.texts);
    if (state.item.phase === "commentary") {
      if (this.visibleAssistantItemId === id) {
        this.visibleAssistantItemId = undefined;
        state.lastAssistantText = undefined;
        await this.emit({
          stream: "assistant",
          data: { itemId: id, text: "", delta: "", replace: true },
        });
      }
      const phase = terminal ? "end" : "update";
      if (
        !text.trim() ||
        (state.lastCommentary?.phase === phase && state.lastCommentary.text === text)
      ) {
        return;
      }
      state.lastCommentary = { phase, text };
      await this.emit({
        stream: "item",
        data: {
          itemId: id,
          kind: "preamble",
          title: "Preamble",
          phase,
          progressText: text,
          source: "agentsapi",
        },
      });
      return;
    }
    if (!text || state.lastAssistantText === text) {
      return;
    }
    state.lastAssistantText = text;
    await this.emitAssistantSnapshot(id, text, delta);
  }

  private async emitAssistantSnapshot(itemId: string, text: string, delta = ""): Promise<void> {
    const replace = this.visibleAssistantItemId !== itemId;
    this.visibleAssistantItemId = itemId;
    await this.emit({
      stream: "assistant",
      data: {
        itemId,
        text,
        delta: replace ? "" : delta,
        replaceable: true,
        ...(replace ? { replace: true } : {}),
      },
    });
  }

  private async emitReasoning(): Promise<void> {
    this.assertCurrent();
    if (!this.presentationEnabled) {
      return;
    }
    const text = this.reasoningText();
    if (!text.trim() || text === this.lastReasoningText) {
      return;
    }
    this.lastReasoningText = text;
    this.reasoningOpen = true;
    await this.params.onReasoningStream?.({ text, isReasoningSnapshot: true });
    this.assertCurrent();
  }

  private async endReasoning(): Promise<void> {
    if (!this.reasoningOpen) {
      return;
    }
    this.reasoningOpen = false;
    this.assertCurrent();
    if (!this.presentationEnabled) {
      return;
    }
    await this.params.onReasoningEnd?.();
    this.assertCurrent();
  }

  private reasoningText(): string {
    return [...this.items.values()]
      .filter((state) => state.item.type === "reasoning")
      .map((state) => joinTextParts(state.summaries))
      .filter((text) => text.trim())
      .join("\n\n");
  }

  private recordTurnUsage(turn: NativeTurn): void {
    this.assertCurrent();
    if (this.canonicalUsageRecorded) {
      return;
    }
    const usage = normalizeUsage(turn.usage) ?? this.usageByTurn.get(turn.id);
    if (!usage) {
      return;
    }
    this.usageByTurn.set(turn.id, { ...usage, contextUsage: { state: "unavailable" } });
  }

  private async emitEnvironment(event: AgentsApiEvent): Promise<void> {
    const status = event.type.slice("agent.session.environment.".length);
    if (!ENVIRONMENT_TITLES.has(status)) {
      return;
    }
    await this.emit({
      stream: "item",
      data: {
        itemId: `agentsapi:${this.remoteSessionId}:environment`,
        kind: "environment",
        title: ENVIRONMENT_TITLES.get(status),
        phase: status === "pending" ? "start" : "end",
        ...(status === "disconnected"
          ? { summary: "Connection unavailable" }
          : {
              status:
                status === "failed" ? "failed" : status === "pending" ? "running" : "completed",
            }),
        source: "agentsapi",
      },
    });
  }

  private eventItem(event: AgentsApiEvent): NativeTextState | undefined {
    if (!event.item_id) {
      throw new Error("Agents API output event has no item identity");
    }
    const turnId = event.turn_id ?? this.turnByItem.get(event.item_id);
    const state = turnId ? this.items.get(this.identity(turnId, event.item_id)) : undefined;
    return state && !state.terminal && (!state.recoveredPartial || event.type.endsWith(".done"))
      ? state
      : undefined;
  }

  private identity(turnId: string, itemId: string): string {
    return `agentsapi:${this.remoteSessionId}:${turnId}:${itemId}`;
  }

  private attribution() {
    return { api: "openai-agents" as const, provider: "openai", modelId: this.params.model.id };
  }

  private nextTimestamp(): number {
    this.timestamp = Math.max(Date.now(), this.timestamp + 1);
    return this.timestamp;
  }

  private async emit(event: AgentEvent): Promise<void> {
    this.assertCurrent();
    if (!this.presentationEnabled) {
      return;
    }
    await this.emitEvent(event);
    this.assertCurrent();
  }

  private async saveText(
    state: NativeTextState,
    message: AssistantRow,
    itemIds?: readonly string[],
  ): Promise<void> {
    this.assertCurrent();
    state.saved = true;
    try {
      await this.history.append([message], { itemIds, onlyUnsaved: true });
    } catch (error) {
      state.saved = false;
      throw error;
    }
    this.assertCurrent();
  }

  private async append(
    message: AssistantRow,
    itemIds?: readonly string[],
  ): Promise<AssistantMessage> {
    this.assertCurrent();
    const [saved] = await this.history.append([message], { itemIds });
    this.assertCurrent();
    if (saved?.message.role !== "assistant") {
      throw new Error("Agents API reply was not saved");
    }
    return { ...saved.message, usage: message.usage };
  }
}

const ENVIRONMENT_TITLES = new Map([
  ["pending", "Agent environment starting"],
  ["ready", "Agent environment ready"],
  ["connected", "Agent environment connected"],
  ["disconnected", "Agent environment disconnected"],
  ["failed", "Agent environment failed"],
]);
