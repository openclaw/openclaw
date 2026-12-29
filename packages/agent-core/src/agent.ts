import { prepareSystemPrompt, providerToolResultObserver } from "@openclaw/ai/internal/shared";
import type {
  ImageContent,
  Message,
  Model,
  PreparedSystemPrompt,
  SimpleStreamOptions,
  TextContent,
  ThinkingBudgets,
  Transport,
} from "@openclaw/llm-core";
import { runAgentLoop } from "./agent-loop.js";
import { TranscriptNotContinuableError } from "./errors.js";
import {
  attachInternalSyncSteeringGetter,
  getInternalBeforeRequest,
  getInternalToolRepeatPolicy,
  getInternalToolTurnCompletion,
  setInternalBeforeRequest,
} from "./internal-hooks.js";
import { isOpenClawSystemUpdateMessage } from "./operator-messages.js";
import { PendingMessageQueue, type SteeringTiming } from "./pending-message-queue.js";
import { resolveAgentReasoningOption } from "./reasoning.js";
import { type AgentCoreStreamRuntimeDeps, resolveAgentCoreStreamFn } from "./runtime-deps.js";
import { ToolInterruptions, type ToolInterruptionResult } from "./tool-interruption.js";
import { createToolRepeatState, type ToolRepeatState } from "./tool-repeat-guard.js";
import {
  appendInterruptedTurnMessage,
  canResumeSplitAnswer,
  createFailureMessage,
  isTurnHandoffAbort,
} from "./turn-interruption.js";
import type {
  AgentEvent,
  AgentLoopConfig,
  AgentLoopTurnUpdate,
  AgentMessage,
  AgentState,
  AgentTool,
  PrepareNextTurnContext,
  QueueMode,
  StreamFn,
  ToolExecutionMode,
} from "./types.js";

export type { QueueMode } from "./types.js";

function defaultConvertToLlm(messages: AgentMessage[]): Message[] {
  return messages.filter(
    (message) =>
      message.role === "user" || message.role === "assistant" || message.role === "toolResult",
  );
}

const DEFAULT_MODEL = {
  id: "unknown",
  name: "unknown",
  api: "unknown",
  provider: "unknown",
  baseUrl: "",
  reasoning: false,
  input: [],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 0,
  maxTokens: 0,
} satisfies Model;

type MutableAgentState = Omit<
  AgentState,
  "isStreaming" | "streamingMessage" | "pendingToolCalls" | "errorMessage"
> & {
  isStreaming: boolean;
  streamingMessage?: AgentMessage;
  pendingToolCalls: Set<string>;
  errorMessage?: string;
};

export interface AgentOptions {
  repetitionGuard?: AgentLoopConfig["repetitionGuard"];
  initialState?: Partial<
    Omit<AgentState, "pendingToolCalls" | "isStreaming" | "streamingMessage" | "errorMessage">
  >;
  convertToLlm?: AgentLoopConfig["convertToLlm"];
  transformContext?: NonNullable<AgentLoopConfig["transformContext"]>;
  runtime?: AgentCoreStreamRuntimeDeps;
  streamFn?: StreamFn;
  getApiKey?: NonNullable<AgentLoopConfig["getApiKey"]>;
  onPayload?: SimpleStreamOptions["onPayload"];
  onResponse?: SimpleStreamOptions["onResponse"];
  beforeToolCall?: NonNullable<AgentLoopConfig["beforeToolCall"]>;
  resolveDeferredTool?: AgentLoopConfig["resolveDeferredTool"];
  afterToolCall?: NonNullable<AgentLoopConfig["afterToolCall"]>;
  afterToolOutcome?: NonNullable<AgentLoopConfig["afterToolOutcome"]>;
  prepareNextTurn?: (
    signal?: AbortSignal,
  ) => Promise<AgentLoopTurnUpdate | undefined> | AgentLoopTurnUpdate | undefined;
  prepareNextTurnWithContext?: (
    context: PrepareNextTurnContext,
    signal?: AbortSignal,
  ) => Promise<AgentLoopTurnUpdate | undefined> | AgentLoopTurnUpdate | undefined;
  steeringMode?: QueueMode;
  followUpMode?: QueueMode;
  sessionId?: string;
  thinkingBudgets?: ThinkingBudgets;
  transport?: Transport;
  maxRetryDelayMs?: number;
  toolExecution?: ToolExecutionMode;
}

export class Agent {
  private mutableState: MutableAgentState;
  private preparedSystemPrompt?: PreparedSystemPrompt;
  private readonly listeners = new Set<
    (event: AgentEvent, signal: AbortSignal) => Promise<void> | void
  >();
  private readonly steeringQueue: PendingMessageQueue;
  private readonly followUpQueue: PendingMessageQueue;
  private toolRepeatState?: ToolRepeatState;
  private readonly toolInterruptions = new ToolInterruptions();

  public convertToLlm: NonNullable<AgentOptions["convertToLlm"]>;
  public transformContext?: NonNullable<AgentOptions["transformContext"]>;
  public runtime?: AgentCoreStreamRuntimeDeps;
  public streamFn: StreamFn;
  public repetitionGuard?: AgentLoopConfig["repetitionGuard"];
  public getApiKey?: NonNullable<AgentOptions["getApiKey"]>;
  public onPayload?: AgentOptions["onPayload"];
  public onResponse?: AgentOptions["onResponse"];
  public beforeToolCall?: NonNullable<AgentOptions["beforeToolCall"]>;
  public resolveDeferredTool?: AgentOptions["resolveDeferredTool"];
  public afterToolCall?: NonNullable<AgentOptions["afterToolCall"]>;
  public afterToolOutcome?: NonNullable<AgentOptions["afterToolOutcome"]>;
  public prepareNextTurn?: NonNullable<AgentOptions["prepareNextTurn"]>;
  public prepareNextTurnWithContext?: NonNullable<AgentOptions["prepareNextTurnWithContext"]>;
  private activeRun?: {
    promise: Promise<void>;
    resolve: () => void;
    abortController: AbortController;
  };
  public sessionId?: string;
  public thinkingBudgets?: ThinkingBudgets;
  public transport: Transport;
  public maxRetryDelayMs?: number;
  public toolExecution: ToolExecutionMode;

  constructor(options: AgentOptions = {}) {
    const initialState = options.initialState;
    let tools = initialState?.tools?.slice() ?? [];
    let messages = initialState?.messages?.slice() ?? [];

    this.mutableState = {
      systemPrompt: initialState?.systemPrompt ?? "",
      model: initialState?.model ?? DEFAULT_MODEL,
      thinkingLevel: initialState?.thinkingLevel ?? "off",
      get tools() {
        return tools;
      },
      set tools(nextTools: AgentTool[]) {
        tools = nextTools.slice();
      },
      get messages() {
        return messages;
      },
      set messages(nextMessages: AgentMessage[]) {
        messages = nextMessages.slice();
      },
      isStreaming: false,
      streamingMessage: undefined,
      pendingToolCalls: new Set<string>(),
      errorMessage: undefined,
    };
    this.convertToLlm = options.convertToLlm ?? defaultConvertToLlm;
    this.transformContext = options.transformContext;
    this.runtime = options.runtime;
    this.streamFn = resolveAgentCoreStreamFn(options.runtime, options.streamFn);
    this.repetitionGuard = options.repetitionGuard;
    this.getApiKey = options.getApiKey;
    this.onPayload = options.onPayload;
    this.onResponse = options.onResponse;
    providerToolResultObserver.copy(options, this);
    this.beforeToolCall = options.beforeToolCall;
    this.resolveDeferredTool = options.resolveDeferredTool;
    this.afterToolCall = options.afterToolCall;
    this.afterToolOutcome = options.afterToolOutcome;
    this.prepareNextTurn = options.prepareNextTurn;
    this.prepareNextTurnWithContext = options.prepareNextTurnWithContext;
    this.steeringQueue = new PendingMessageQueue(options.steeringMode ?? "one-at-a-time");
    this.followUpQueue = new PendingMessageQueue(options.followUpMode ?? "one-at-a-time");
    this.steeringQueue.subscribe((message, timing) => {
      if (
        timing !== "after-step" &&
        !isOpenClawSystemUpdateMessage(message) &&
        this.steeringQueue.hasPending((pending) => pending === message)
      ) {
        this.toolInterruptions.interrupt(timing);
      }
    });
    this.sessionId = options.sessionId;
    this.thinkingBudgets = options.thinkingBudgets;
    this.transport = options.transport ?? "auto";
    this.maxRetryDelayMs = options.maxRetryDelayMs;
    this.toolExecution = options.toolExecution ?? "parallel";
  }

  subscribe(
    listener: (event: AgentEvent, signal: AbortSignal) => Promise<void> | void,
  ): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  get state(): AgentState {
    return this.mutableState;
  }

  set steeringMode(mode: QueueMode) {
    this.steeringQueue.mode = mode;
  }

  get steeringMode(): QueueMode {
    return this.steeringQueue.mode;
  }

  set followUpMode(mode: QueueMode) {
    this.followUpQueue.mode = mode;
  }

  get followUpMode(): QueueMode {
    return this.followUpQueue.mode;
  }

  steer(message: AgentMessage): void {
    this.admitSteeringMessage(message)();
  }

  admitSteeringMessage(message: AgentMessage, timing?: SteeringTiming): () => void {
    return this.steeringQueue.admit(message, timing);
  }

  cancelSteeringMessage(predicate: (message: AgentMessage) => boolean): AgentMessage | undefined {
    return this.steeringQueue.cancelFirst(predicate);
  }

  followUp(message: AgentMessage): void {
    this.followUpQueue.enqueue(message);
  }

  clearSteeringQueue(): void {
    this.steeringQueue.clear();
  }

  clearFollowUpQueue(): void {
    this.followUpQueue.clear();
  }

  clearAllQueues(): void {
    this.clearSteeringQueue();
    this.clearFollowUpQueue();
  }

  hasQueuedMessages(): boolean {
    return this.steeringQueue.hasItems() || this.followUpQueue.hasItems();
  }

  hasPendingSteeringMessage(predicate: (message: AgentMessage) => boolean): boolean {
    return this.steeringQueue.hasPending(predicate);
  }

  get signal(): AbortSignal | undefined {
    return this.activeRun?.abortController.signal;
  }

  abort(reason?: unknown): void {
    this.activeRun?.abortController.abort(reason);
  }

  getToolInterruptionStatus() {
    return this.toolInterruptions.status();
  }

  subscribeToolInterruptionStatus(listener: () => void): () => void {
    return this.toolInterruptions.subscribe(listener);
  }

  interruptTools(): ToolInterruptionResult {
    const { blocked } = this.toolInterruptions.status();
    return blocked.length > 0
      ? { status: "blocked", tools: blocked }
      : this.toolInterruptions.interrupt();
  }

  waitForIdle(): Promise<void> {
    return this.activeRun?.promise ?? Promise.resolve();
  }

  reset(): void {
    this.mutableState.messages = [];
    this.mutableState.isStreaming = false;
    this.mutableState.streamingMessage = undefined;
    this.mutableState.pendingToolCalls = new Set<string>();
    this.mutableState.errorMessage = undefined;
    this.toolRepeatState = createToolRepeatState();
    this.clearAllQueues();
  }

  async prompt(message: AgentMessage | AgentMessage[]): Promise<void>;
  async prompt(input: string, images?: ImageContent[]): Promise<void>;
  async prompt(
    input: string | AgentMessage | AgentMessage[],
    images?: ImageContent[],
  ): Promise<void> {
    if (this.activeRun) {
      throw new Error(
        "Agent is already processing a prompt. Use steer() or followUp() to queue messages, or wait for completion.",
      );
    }
    let messages: AgentMessage[];
    if (Array.isArray(input)) {
      messages = input;
    } else if (typeof input !== "string") {
      messages = [input];
    } else {
      const content: Array<TextContent | ImageContent> = [{ type: "text", text: input }];
      if (images && images.length > 0) {
        content.push(...images);
      }
      messages = [{ role: "user", content, timestamp: Date.now() }];
    }
    await this.runPromptMessages(messages);
  }

  async continue(): Promise<void> {
    if (this.activeRun) {
      throw new Error("Agent is already processing. Wait for completion before continuing.");
    }

    const lastMessage = this.mutableState.messages[this.mutableState.messages.length - 1];
    if (!lastMessage) {
      throw new Error("No messages to continue from");
    }

    const pendingRecovery = (this.toolRepeatState ?? getInternalToolRepeatPolicy(this)?.state)
      ?.recovery?.pendingGuidance;
    if (
      lastMessage.role === "assistant" ||
      lastMessage.role === "toolResult" ||
      (pendingRecovery && isOpenClawSystemUpdateMessage(lastMessage))
    ) {
      const queuedSteering = this.steeringQueue.drain();
      if (queuedSteering.length > 0) {
        await this.runPromptMessages(queuedSteering, "steer");
        return;
      }

      const queuedFollowUps = this.followUpQueue.drain();
      if (queuedFollowUps.length > 0) {
        await this.runPromptMessages(queuedFollowUps, "followUp");
        return;
      }
    }

    if (
      lastMessage.role === "assistant" &&
      lastMessage.stopReason !== "error" &&
      lastMessage.stopReason !== "aborted" &&
      !canResumeSplitAnswer(lastMessage)
    ) {
      throw new TranscriptNotContinuableError(lastMessage.role);
    }

    await this.runPromptMessages([]);
  }

  private async runPromptMessages(
    messages: AgentMessage[],
    queuedInput?: "steer" | "followUp",
  ): Promise<void> {
    if (this.activeRun) {
      throw new Error("Agent is already processing.");
    }

    const abortController = new AbortController();
    let resolvePromise = () => {};
    const promise = new Promise<void>((resolve) => {
      resolvePromise = resolve;
    });
    this.activeRun = { promise, resolve: resolvePromise, abortController };

    this.mutableState.isStreaming = true;
    this.mutableState.streamingMessage = undefined;
    this.mutableState.errorMessage = undefined;

    try {
      const signal = abortController.signal;
      this.preparedSystemPrompt = prepareSystemPrompt(
        this.mutableState.systemPrompt,
        this.preparedSystemPrompt,
      );
      let heldStopSnapshot = false;
      await runAgentLoop(
        messages,
        {
          systemPrompt: this.mutableState.systemPrompt,
          preparedSystemPrompt: this.preparedSystemPrompt,
          messages: this.mutableState.messages,
          tools: this.mutableState.tools.slice(),
        },
        this.createLoopConfig(queuedInput),
        async (event) => {
          if (event.type === "message_end" && event.message.role === "assistant") {
            heldStopSnapshot =
              event.holdForToolSettlement === true &&
              event.message.openclawSplitAnswer === true &&
              event.message.stopReason === "stop" &&
              event.message.endTurn !== false;
            if (heldStopSnapshot) {
              return;
            }
          }
          if (heldStopSnapshot && event.type === "turn_end") {
            heldStopSnapshot = false;
            await this.processEvents({
              type: "message_end",
              message: event.message,
              ...(canResumeSplitAnswer(event.message) ? { holdForToolSettlement: true } : {}),
            });
          }
          await this.processEvents(event);
        },
        signal,
        this.streamFn,
        this.runtime,
      );
    } catch (error) {
      if (this.runtime?.isLocalError?.(error)) {
        throw error;
      }
      const aborted = abortController.signal.aborted;
      const failureMessage = createFailureMessage(this.mutableState.model, error, aborted);
      await this.processEvents({ type: "message_start", message: failureMessage });
      await this.processEvents({ type: "message_end", message: failureMessage });
      await this.processEvents({ type: "turn_end", message: failureMessage, toolResults: [] });
      const failureMessages: AgentMessage[] = [failureMessage];
      if (aborted && !isTurnHandoffAbort(this.signal)) {
        await appendInterruptedTurnMessage(failureMessages, (event) => this.processEvents(event));
      }
      await this.processEvents({ type: "agent_end", messages: failureMessages });
    } finally {
      this.steeringQueue.restore();
      this.followUpQueue.restore();
      this.mutableState.isStreaming = false;
      this.mutableState.streamingMessage = undefined;
      this.mutableState.pendingToolCalls = new Set<string>();
      this.activeRun?.resolve();
      this.activeRun = undefined;
    }
  }

  private createLoopConfig(queuedInput?: "steer" | "followUp"): AgentLoopConfig {
    const steeringQueue = this.steeringQueue;
    let firstPoll = true;
    const drainSteeringMessages = () => {
      const joiningPrompt = firstPoll;
      firstPoll = false;
      return joiningPrompt && queuedInput === "steer" ? [] : steeringQueue.drain({ joiningPrompt });
    };
    const getSteeringMessages = attachInternalSyncSteeringGetter(
      async () => drainSteeringMessages(),
      drainSteeringMessages,
      {
        peek: () => this.steeringQueue.peek(),
        hasPendingInput: () => this.steeringQueue.hasUndeliveredInput(),
        interruptsStep: () => this.steeringQueue.interruptsStep(),
        subscribe: (listener) => this.steeringQueue.subscribe(listener),
        drainContext: () => [
          ...this.steeringQueue.drainContext(),
          ...this.followUpQueue.drainContext(),
        ],
        reserve: (messages, claimed) => this.steeringQueue.reserve(messages, claimed),
        set onChange(callback: (() => void) | undefined) {
          steeringQueue.onChange = callback;
        },
      },
    );
    const repeat = getInternalToolRepeatPolicy(this);
    const resumeInput = !queuedInput && !this.toolRepeatState && repeat?.resumeInput;
    this.toolRepeatState ??= repeat?.state ?? createToolRepeatState();
    const config: AgentLoopConfig = {
      toolInterruptions: this.toolInterruptions,
      model: this.mutableState.model,
      repetitionGuard: this.repetitionGuard,
      thinkingLevel: this.mutableState.thinkingLevel,
      reasoning: resolveAgentReasoningOption(
        this.mutableState.model,
        this.mutableState.thinkingLevel,
      ),
      sessionId: this.sessionId,
      onPayload: this.onPayload,
      onResponse: this.onResponse,
      transport: this.transport,
      thinkingBudgets: this.thinkingBudgets,
      maxRetryDelayMs: this.maxRetryDelayMs,
      toolExecution: this.toolExecution,
      beforeToolCall: this.beforeToolCall,
      toolRepeatGuard: repeat?.enabled,
      toolRepeatRecoveryAttempts: repeat?.recoveryAttempts,
      resumeToolRepeatInput: resumeInput,
      onToolRepeat: repeat?.onVerdict,
      completesToolTurn: getInternalToolTurnCompletion(this),
      toolRepeatState: this.toolRepeatState,
      resolveDeferredTool: this.resolveDeferredTool,
      afterToolCall: this.afterToolCall,
      afterToolOutcome: this.afterToolOutcome,
      prepareNextTurn:
        this.prepareNextTurnWithContext || this.prepareNextTurn
          ? async (context) => {
              if (this.prepareNextTurnWithContext) {
                return await this.prepareNextTurnWithContext(context, this.signal);
              }
              return await this.prepareNextTurn?.(this.signal);
            }
          : undefined,
      convertToLlm: this.convertToLlm,
      transformContext: this.transformContext,
      getApiKey: this.getApiKey,
      getSteeringMessages,
      getFollowUpMessages: async () => this.followUpQueue.drain(),
      consumeQueuedMessageCancellation: (message) =>
        this.steeringQueue.consumeCancellation(message) ||
        this.followUpQueue.consumeCancellation(message),
    };
    providerToolResultObserver.copy(this, config);
    const beforeRequest = getInternalBeforeRequest(this);
    if (beforeRequest) {
      setInternalBeforeRequest(config, async (signal) => {
        const messages = await beforeRequest(signal);
        if (messages?.length) {
          this.mutableState.messages.push(...messages);
        }
        return messages;
      });
    }
    return config;
  }

  private async processEvents(event: AgentEvent): Promise<void> {
    let publishedToolResult =
      event.type === "message_end" && event.message.role === "toolResult"
        ? event.message
        : undefined;
    const messageIndex = this.mutableState.messages.length;
    switch (event.type) {
      case "agent_start":
      case "turn_start":
      case "tool_execution_update":
        break;

      case "message_start":
        if (
          event.message.role !== "toolResult" ||
          this.mutableState.streamingMessage?.role !== "assistant"
        ) {
          this.mutableState.streamingMessage = event.message;
        }
        break;

      case "message_update":
        this.mutableState.streamingMessage = event.message;
        break;

      case "message_end":
        if (
          event.message.role !== "toolResult" ||
          this.mutableState.streamingMessage?.role !== "assistant"
        ) {
          this.mutableState.streamingMessage = undefined;
        }
        this.mutableState.messages.push(event.message);
        this.steeringQueue.commit(event.message);
        this.followUpQueue.commit(event.message);
        break;

      case "tool_execution_start":
      case "tool_execution_end": {
        const pendingToolCalls = new Set(this.mutableState.pendingToolCalls);
        if (event.type === "tool_execution_start") {
          pendingToolCalls.add(event.toolCallId);
        } else {
          pendingToolCalls.delete(event.toolCallId);
        }
        this.mutableState.pendingToolCalls = pendingToolCalls;
        break;
      }

      case "turn_end":
        if (event.message.role === "assistant" && event.message.errorMessage) {
          this.mutableState.errorMessage = event.message.errorMessage;
        }
        break;

      case "agent_end":
        this.mutableState.streamingMessage = undefined;
        break;
    }

    const signal = this.activeRun?.abortController.signal;
    if (!signal) {
      throw new Error("Agent listener invoked outside active run");
    }
    for (const listener of this.listeners) {
      try {
        await listener(event, signal);
      } finally {
        if (
          publishedToolResult &&
          event.type === "message_end" &&
          event.message.role === "toolResult" &&
          event.message !== publishedToolResult &&
          this.mutableState.messages[messageIndex] === publishedToolResult
        ) {
          publishedToolResult = event.message;
          this.mutableState.messages[messageIndex] = publishedToolResult;
        }
      }
    }
  }
}
