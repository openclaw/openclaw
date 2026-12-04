import { readFileSync } from "node:fs";
import {
  enqueueMessageInjection,
  MessageInjectionAcceptedUnconfirmedError,
  MessageInjectionClosedError,
  withMessageInjectionAdmission,
} from "../../auto-reply/reply/message-injection-authority.js";
import { throwCollectedErrors } from "../../infra/error-graph-internal.js";
import type { ImageContent, TextContent } from "../../llm/types.js";
import { attachRuntimePromptMediaFacts, type MediaFact } from "../../media/media-facts.js";
import type { PromptImageOrderEntry } from "../../media/prompt-image-order.js";
import { readRuntimePromptImageFactIndexes } from "../../media/runtime-prompt-image-provenance.js";
import { annotateInterSessionPromptText } from "../../sessions/input-provenance.js";
import type { PersistedUserTurnMessage } from "../../sessions/user-turn-input.types.js";
import { attachRuntimeUserTurnTranscriptContext } from "../../sessions/user-turn-transcript-runtime-context.js";
import {
  mergePreparedUserTurnMessageForRuntime,
  readModelPromptProjection,
} from "../../sessions/user-turn-transcript.message.js";
import type { UserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.types.js";
import { notifyListeners } from "../../shared/listeners.js";
import { attachSteeringRuntimeContext } from "../embedded-agent-runner/run/runtime-context-prompt.js";
import {
  isOpenClawSystemUpdateMessage,
  orderSystemUpdateMessages,
  resolvePendingRuntimeContextReplay,
  type CurrentInboundPromptContext,
} from "../internal-runtime-context.js";
import type { AgentMessage } from "../runtime/index.js";
import { stripFrontmatter } from "../utils/frontmatter.js";
import { AgentSessionBase } from "./agent-session-base.js";
import type { PromptOptions } from "./agent-session-types.js";
import { formatNoApiKeyFoundMessage, formatNoModelSelectedMessage } from "./auth-guidance.js";
import {
  createCompactionRequestBudget,
  takePromptCompactionRequestBudget,
  withCompactionQueuedContext,
} from "./compaction/request-budget.js";
import type { CustomMessage } from "./messages.js";
import { expandPromptTemplate } from "./prompt-templates.js";
import type { ResourceLoader } from "./resource-loader.js";
import { withSessionManagerAppend } from "./session-manager-append-admission.js";
import { setSteeringMessageIdentity } from "./steering-message-identity.js";

type PostAgentRunAction = "continue" | "settled" | "handoff";
type PromptAdmission = (onAdmitted: (commit?: () => void) => void) => Promise<void>;

function createCustomMessage<T>(
  message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details">,
): CustomMessage<T> {
  return {
    role: "custom",
    customType: message.customType,
    content: message.content,
    display: message.display,
    details: message.details,
    timestamp: Date.now(),
  };
}

/** @internal Host preparation runs after SDK prompt hooks and owns its run cancellation. */
export const agentSessionSetPromptPreparation: unique symbol = Symbol.for(
  "openclaw.agent-session.set-prompt-preparation",
);

/** @internal Queue prompt-owned context with cleanup for preflight exits. */
export const agentSessionQueuePromptContext: unique symbol = Symbol.for(
  "openclaw.agent-session.queue-prompt-context",
);

export abstract class AgentSessionPrompting extends AgentSessionBase {
  private logicalPromptActive = false;
  private promptPreparation?: () => Promise<void | PromptAdmission>;

  [agentSessionQueuePromptContext](message: CustomMessage): () => void;
  [agentSessionQueuePromptContext](
    message: CustomMessage,
    options: { delivery: "current-request" },
  ): Promise<void>;
  [agentSessionQueuePromptContext](
    message: CustomMessage,
    options?: { delivery: "current-request" },
  ): (() => void) | Promise<void> {
    if (options?.delivery === "current-request") {
      return this.persistCustomMessage(message);
    }
    if (this.logicalPromptActive && isOpenClawSystemUpdateMessage(message)) {
      this.agent.steer(message);
      return () => {
        this.agent.cancelSteeringMessage((pending) => pending === message);
      };
    }
    if (isOpenClawSystemUpdateMessage(message)) {
      this.pendingNextTurnMessages.push(message);
    } else {
      this.pendingNextTurnMessages.unshift(message);
    }
    return () => {
      this.pendingNextTurnMessages = this.pendingNextTurnMessages.filter(
        (pending) => pending !== message,
      );
    };
  }

  [agentSessionSetPromptPreparation](
    prepare: (() => Promise<void | PromptAdmission>) | undefined,
  ): void {
    this.promptPreparation = prepare;
  }

  override dispose(): void {
    this.promptPreparation = undefined;
    super.dispose();
  }

  private async runAgentPrompt(messages: AgentMessage | AgentMessage[]): Promise<void> {
    if (this.logicalPromptActive) {
      throw new Error(
        "Agent is already processing a prompt. Use steer() or followUp() to queue messages, or wait for completion.",
      );
    }
    // Retry and compaction gaps briefly make the core idle, but the logical prompt
    // still owns continuation and its one terminal fact until this scope closes.
    this.logicalPromptActive = true;
    let endedForTurnHandoff = false;
    try {
      await this.runPreparedAgentLoop(() => this.agent.prompt(messages));
      while (true) {
        const action = await this.handlePostAgentRun();
        if (action !== "continue") {
          endedForTurnHandoff = action === "handoff";
          break;
        }
        await this.runPreparedAgentLoop(() => this.agent.continue());
      }
    } finally {
      this.systemPromptOverride = undefined;
      this.logicalPromptActive = false;
      // Consume handoff state before callbacks can start a nested run and set it again.
      endedForTurnHandoff ||= this.lastRunEndedForTurnHandoff;
      this.lastRunEndedForTurnHandoff = false;
      // Failed or aborted runs can still be idle; only handoff leaves external delivery pending.
      if (endedForTurnHandoff) {
        this.emit({ type: "agent_handoff" });
      } else {
        this.emit({ type: "agent_settled" });
        await this.currentExtensionRunner.emit({ type: "agent_settled" });
      }
    }
  }

  private async runPreparedAgentLoop(run: () => Promise<void>): Promise<void> {
    const prepare = this.promptPreparation;
    if (!prepare) {
      return run();
    }
    const admit = await prepare();
    const assertCurrent = () => {
      if (prepare !== this.promptPreparation) {
        throw new Error("Session prompt preparation is stale after replacement or disposal.");
      }
    };
    assertCurrent();
    let running: Promise<PromiseSettledResult<void>> | undefined;
    const start = (commit?: () => void) => {
      assertCurrent();
      commit?.();
      assertCurrent();
      // Start under admission custody, but settle outside its reader and writer FIFO.
      running = run().then(
        (value) => ({ status: "fulfilled", value }),
        (reason: unknown) => ({ status: "rejected", reason }),
      );
    };
    try {
      if (admit) {
        await admit(start);
      } else {
        start();
      }
    } catch (error) {
      await running;
      throw error;
    }
    if (!running) {
      throw new Error("Session prompt admission did not start the agent loop.");
    }
    const result = await running;
    if (result.status === "rejected") {
      throw result.reason;
    }
  }

  private async handlePostAgentRun(): Promise<PostAgentRunAction> {
    const msg = this.lastAssistantMessage;
    this.lastAssistantMessage = undefined;
    const endedForTurnHandoff = this.lastRunEndedForTurnHandoff;
    this.lastRunEndedForTurnHandoff = false;
    if (endedForTurnHandoff) {
      // External delivery owns the next run after a deliberate turn handoff.
      return "handoff";
    }
    if (!msg || msg.stopReason === "aborted") {
      return "settled";
    }

    if (this.isRetryableError(msg) && (await this.prepareRetry(msg))) {
      return "continue";
    }

    if (msg.stopReason === "error" && this.retryCount > 0) {
      this.emit({ type: "auto_retry_end" });
      this.retryCount = 0;
    }

    if (await this.checkCompaction(msg)) {
      return "continue";
    }

    // Messages queued by agent_end handlers arrive after the loop's final queue drain.
    // A failed request stays unanswered for the run owner to retry, so queued input
    // must not continue past it; a steer's caller re-queues it when this run settles.
    return msg.stopReason !== "error" && this.agent.hasQueuedMessages() ? "continue" : "settled";
  }

  private createUserMessage(
    text: string,
    images?: ImageContent[],
    preparedMessage?: PersistedUserTurnMessage,
  ): PersistedUserTurnMessage {
    const imageFactIndexes = readRuntimePromptImageFactIndexes(images);
    const message = {
      role: "user",
      content: [{ type: "text", text }, ...(images ?? [])],
      timestamp: Date.now(),
      ...(imageFactIndexes ? { __openclaw: { mediaImageBlockFactIndexes: imageFactIndexes } } : {}),
    } satisfies PersistedUserTurnMessage;
    // Admission facts must precede accepted steering input. Keep expanded runtime
    // content separate from the prepared display text used during persistence.
    return Object.assign(
      message,
      mergePreparedUserTurnMessageForRuntime({ runtimeMessage: message, preparedMessage }),
      { content: message.content },
    );
  }

  /**
   * Send a prompt to the agent.
   * - Handles extension commands immediately, even during streaming
   * - Expands file-based prompt templates by default
   * - During streaming, queues via steer() or followUp() based on streamingBehavior option
   * - Validates model and API key before sending (when not streaming)
   * @throws Error if streaming and no streamingBehavior specified
   * @throws Error if no model selected or no API key available (when not streaming)
   */
  async prompt(text: string, options?: PromptOptions): Promise<void> {
    const preparedCompactionBudget = takePromptCompactionRequestBudget(options);
    const expandPromptTemplates = options?.expandPromptTemplates ?? true;
    const preflightResult = options?.preflightResult;
    let steeringAccepted = false;
    let steeringPreflightReported = false;
    let messages: AgentMessage[];

    try {
      // Handle extension commands first (execute immediately, even during streaming)
      // Extension commands manage their own LLM interaction via the session API.
      if (expandPromptTemplates && text.startsWith("/")) {
        const handled = await this.tryExecuteExtensionCommand(text);
        if (handled) {
          preflightResult?.(true);
          return;
        }
      }

      // Emit input event for extension interception (before skill/template expansion)
      let currentText = text;
      let currentImages = options?.images;
      if (this.currentExtensionRunner.hasHandlers("input")) {
        const inputResult = await this.currentExtensionRunner.emitInput(
          currentText,
          currentImages,
          options?.source ?? "interactive",
        );
        if (inputResult.action === "handled") {
          preflightResult?.(true);
          return;
        }
        if (inputResult.action === "transform") {
          currentText = inputResult.text;
          currentImages = inputResult.images ?? currentImages;
        }
      }

      const expandedText = expandPromptTemplates ? this.expandPrompt(currentText) : currentText;

      if (this.isStreaming || this.logicalPromptActive) {
        if (!options?.streamingBehavior) {
          throw new Error(
            "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
          );
        }
        if (options.streamingBehavior === "followUp") {
          this.queueFollowUp(expandedText, currentImages);
        } else {
          const notify = this.queueSteer(
            this.createSteeringMessage(expandedText, currentImages),
            expandedText,
          );
          steeringAccepted = true;
          notify();
        }
        steeringPreflightReported = steeringAccepted;
        preflightResult?.(true);
        return;
      }

      if (!this.model) {
        throw new Error(formatNoModelSelectedMessage());
      }

      if (!this.sessionModelRegistry.hasConfiguredAuth(this.model)) {
        const isOAuth = this.sessionModelRegistry.isUsingOAuth(this.model);
        if (isOAuth) {
          throw new Error(
            `Authentication failed for "${this.model.provider}". ` +
              `Credentials may have expired or network is unavailable. ` +
              `Run '/login ${this.model.provider}' to re-authenticate.`,
          );
        }
        throw new Error(formatNoApiKeyFoundMessage(this.model.provider));
      }

      // Check if we need to compact before sending (catches aborted responses).
      // The pending user prompt below starts the next run; no intermediate continuation is needed.
      const persistedUserIdempotencyKey = options?.persistedUserIdempotencyKey;
      const contextWindow = this.model.contextWindow;
      const lastAssistant = this.findLastAssistantMessage();
      if (lastAssistant) {
        const pendingQueuedContextMessages = resolvePendingRuntimeContextReplay({
          messages: this.agent.state.messages,
          pendingContextMessages: this.pendingNextTurnMessages,
          persistedUserIdempotencyKey,
        }).pendingContextMessages;
        await this.checkCompaction(
          lastAssistant,
          false,
          preparedCompactionBudget
            ? withCompactionQueuedContext(preparedCompactionBudget, pendingQueuedContextMessages)
            : typeof contextWindow === "number" &&
                Number.isFinite(contextWindow) &&
                contextWindow > 0
              ? createCompactionRequestBudget({
                  contextWindow,
                  reserveTokens: this.settingsManager.getCompactionSettings().reserveTokens,
                  systemPrompt: this.agent.state.systemPrompt,
                  tools: this.agent.state.tools,
                  pendingPrompt: expandedText,
                  pendingImageCount: currentImages?.length,
                  pendingQueuedContextMessages,
                  pendingUserIdempotencyKey: persistedUserIdempotencyKey,
                })
              : undefined,
        );
      }

      // Re-read after compaction: indices and queued context may have changed.
      const { persistedUserIndex, replayPersistedCarrier, pendingContextMessages } =
        resolvePendingRuntimeContextReplay({
          messages: this.agent.state.messages,
          pendingContextMessages: this.pendingNextTurnMessages,
          persistedUserIdempotencyKey,
        });
      const replayPersistedTurn = persistedUserIndex >= 0;
      const persistedUser = this.agent.state.messages[persistedUserIndex];
      if (
        !replayPersistedCarrier &&
        persistedUser?.role === "user" &&
        readModelPromptProjection(persistedUser) === undefined
      ) {
        // Transient replay still consumes freshly resolved text/images. Preserve
        // admission facts; captured prompts and carrier pairs keep their original prefix.
        const runtimeUser = this.createUserMessage(expandedText, currentImages, persistedUser);
        this.agent.state.messages = this.agent.state.messages.with(persistedUserIndex, runtimeUser);
      }

      messages = [];

      if (!replayPersistedTurn) {
        messages.push({
          ...this.createUserMessage(expandedText, currentImages),
          // Host-continuation admission fact: keep budget accounting pinned to the
          // human input this continuation belongs to (#204076 revision-7 P1).
          ...(options?.internalContinuation ? { synthetic: true as const } : {}),
          ...(persistedUserIdempotencyKey ? { idempotencyKey: persistedUserIdempotencyKey } : {}),
        });
      }

      messages.push(...pendingContextMessages);
      this.pendingNextTurnMessages = [];

      const result = await this.currentExtensionRunner.emitBeforeAgentStart(
        expandedText,
        currentImages,
        this.baseSystemPrompt,
        this.baseSystemPromptOptions,
      );
      if (result?.messages) {
        for (const msg of result.messages) {
          messages.push(createCustomMessage(msg));
        }
      }
      this.systemPromptOverride = result?.systemPrompt;
      this.agent.state.systemPrompt =
        this.systemPromptOverride !== undefined ? this.systemPromptOverride : this.baseSystemPrompt;
    } catch (error) {
      if (steeringAccepted) {
        let cause = error;
        if (!steeringPreflightReported) {
          try {
            preflightResult?.(true);
          } catch (preflightError) {
            cause = new AggregateError([error, preflightError], "Steering feedback failed");
          }
        }
        throw new MessageInjectionAcceptedUnconfirmedError({ cause });
      }
      preflightResult?.(false);
      throw error;
    }

    preflightResult?.(true);
    await this.runAgentPrompt(orderSystemUpdateMessages(messages));
  }

  private async tryExecuteExtensionCommand(text: string): Promise<boolean> {
    const spaceIndex = text.indexOf(" ");
    const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
    const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1);

    const command = this.currentExtensionRunner.getCommand(commandName);
    if (!command) {
      return false;
    }

    const ctx = this.currentExtensionRunner.createCommandContext();

    try {
      await command.handler(args, ctx);
    } catch (err) {
      this.currentExtensionRunner.emitError({
        extensionPath: `command:${commandName}`,
        event: "command",
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return true;
  }

  /**
   * Expand skill commands (/skill:name args) to their full content.
   * Returns the expanded text, or the original text if not a skill command or skill not found.
   * Emits errors via extension runner if file read fails.
   */
  private expandSkillCommand(text: string): string {
    if (!text.startsWith("/skill:")) {
      return text;
    }

    const spaceIndex = text.indexOf(" ");
    const skillName = spaceIndex === -1 ? text.slice(7) : text.slice(7, spaceIndex);
    const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1).trim();

    const skill = this.sessionResourceLoader.getSkills().skills.find((s) => s.name === skillName);
    if (!skill) {
      return text;
    }

    try {
      const content = readFileSync(skill.filePath, "utf-8");
      const body = stripFrontmatter(content).trim();
      const skillBlock = `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n${body}\n</skill>`;
      return args ? `${skillBlock}\n\n${args}` : skillBlock;
    } catch (err) {
      this.currentExtensionRunner.emitError({
        extensionPath: skill.filePath,
        event: "skill_expansion",
        error: err instanceof Error ? err.message : String(err),
      });
      return text;
    }
  }

  private expandPrompt(text: string): string {
    return expandPromptTemplate(this.expandSkillCommand(text), [...this.promptTemplates]);
  }

  /**
   * Queue a steering message while the agent is running.
   * Delivered before the next unstarted tool launch or model call. Running tools
   * continue; suppressed calls receive paired synthetic results.
   * Expands skill commands and prompt templates. Errors on extension commands.
   * @param userTurnTranscriptRecorder Prepared channel fields for transcript-only persistence
   * @param currentInboundContext This turn's runtime facts, separate from its command and transcript
   * @throws Error if text is an extension command
   */
  async steer(
    text: string,
    images?: ImageContent[],
    userTurnTranscriptRecorder?: UserTurnTranscriptRecorder,
    media?: MediaFact[],
    imageOrder?: PromptImageOrderEntry[],
    queueIdentity?: string,
    canInject?: () => boolean,
    currentInboundContext?: CurrentInboundPromptContext,
    prepareInjection?: () => Promise<void>,
    onAccepted?: () => void,
  ): Promise<void> {
    if (text.startsWith("/")) {
      this.throwIfExtensionCommand(text);
    }

    const expandedText = this.expandPrompt(text);
    return enqueueMessageInjection(this, async () => {
      const preparedMessage = await userTurnTranscriptRecorder?.resolveMessage();
      const message = this.createSteeringMessage(
        expandedText,
        images,
        preparedMessage && userTurnTranscriptRecorder
          ? { message: preparedMessage, recorder: userTurnTranscriptRecorder }
          : undefined,
        media,
        imageOrder,
        queueIdentity,
        currentInboundContext,
      );
      let notify: (() => void) | undefined;
      let failure: { error: unknown } | undefined;
      try {
        await withMessageInjectionAdmission(prepareInjection, () => {
          if (canInject && !canInject()) {
            throw new MessageInjectionClosedError();
          }
          notify = this.queueSteer(message, expandedText);
          onAccepted?.();
        });
      } catch (error) {
        failure = { error };
      }
      try {
        notify?.();
      } catch (cause) {
        throw new MessageInjectionAcceptedUnconfirmedError({
          cause: failure
            ? new AggregateError(
                [failure.error, cause],
                "Steering admission and notification failed",
              )
            : cause,
        });
      }
      if (failure) {
        throw failure.error;
      }
    });
  }

  /**
   * Queue a follow-up message to be processed after the agent finishes.
   * Delivered only when agent has no more tool calls or steering messages.
   * Expands skill commands and prompt templates. Errors on extension commands.
   * @throws Error if text is an extension command
   */
  async followUp(text: string, images?: ImageContent[]): Promise<void> {
    if (text.startsWith("/")) {
      this.throwIfExtensionCommand(text);
    }

    this.queueFollowUp(this.expandPrompt(text), images);
  }

  private createSteeringMessage(
    text: string,
    images?: ImageContent[],
    transcriptContext?: {
      message: PersistedUserTurnMessage;
      recorder: UserTurnTranscriptRecorder;
    },
    media?: MediaFact[],
    imageOrder?: PromptImageOrderEntry[],
    queueIdentity?: string,
    currentInboundContext?: CurrentInboundPromptContext,
  ): AgentMessage {
    // Cold replay adds this same source envelope; include it before the first model request.
    const runtimeMessage = this.createUserMessage(
      annotateInterSessionPromptText(text, transcriptContext?.message.provenance),
      images,
      transcriptContext?.message,
    );
    const promptMessage = media?.length
      ? attachRuntimePromptMediaFacts(runtimeMessage, media, imageOrder)
      : runtimeMessage;
    attachSteeringRuntimeContext(promptMessage, currentInboundContext);
    setSteeringMessageIdentity(promptMessage, queueIdentity);
    return transcriptContext
      ? attachRuntimeUserTurnTranscriptContext(promptMessage, transcriptContext)
      : promptMessage;
  }

  /** Install only queue state here; arbitrary listeners run after admission cleanup. */
  private queueSteer(message: AgentMessage, text: string): () => void {
    this.trackQueuedUserMessage(message, "steering", text);
    const notifyAgent = this.agent.admitSteeringMessage(message);
    return () => {
      const errors: unknown[] = [];
      notifyListeners([() => this.emitQueueUpdate(), () => notifyAgent()], undefined, (error) =>
        errors.push(error),
      );
      throwCollectedErrors(errors, "Steering notifications failed");
    };
  }

  /** Queue pre-expanded follow-up input without an extension-command check. */
  private queueFollowUp(text: string, images?: ImageContent[]): void {
    const message = this.createUserMessage(text, images);
    this.trackQueuedUserMessage(message, "followUp", text);
    this.emitQueueUpdate();
    this.agent.followUp(message);
  }

  private throwIfExtensionCommand(text: string): void {
    const spaceIndex = text.indexOf(" ");
    const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
    const command = this.currentExtensionRunner.getCommand(commandName);

    if (command) {
      throw new Error(
        `Extension command "/${commandName}" cannot be queued. Use prompt() or execute the command when not streaming.`,
      );
    }
  }

  /**
   * Send a custom message to the session. Creates a CustomMessageEntry.
   *
   * Handles three cases:
   * - Streaming: queues message, processed when loop pulls from queue
   * - Not streaming + triggerTurn: appends to state/session, starts new turn
   * - Not streaming + no trigger: appends to state/session, no turn
   *
   * @param options.triggerTurn If true and not streaming, triggers a new LLM turn
   */
  async sendCustomMessage<T = unknown>(
    message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details">,
    options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
  ): Promise<void> {
    const appMessage = createCustomMessage(message);
    if (options?.deliverAs === "nextTurn") {
      this.pendingNextTurnMessages.push(appMessage);
    } else if (this.isStreaming) {
      if (options?.deliverAs === "followUp") {
        this.agent.followUp(appMessage);
      } else {
        this.agent.steer(appMessage);
      }
    } else if (options?.triggerTurn) {
      await this.runAgentPrompt(appMessage);
    } else {
      await this.persistCustomMessage(appMessage);
    }
  }

  private async persistCustomMessage(message: CustomMessage): Promise<void> {
    await withSessionManagerAppend(this.sessionManager, async () => {
      await this.sessionManager.appendCustomMessageEntryAsync(
        message.customType,
        message.content,
        message.display,
        message.details,
        message.timestamp,
      );
      this.agent.state.messages.push(message);
    });
    this.emit({ type: "message_start", message });
    this.emit({ type: "message_end", message });
  }

  /**
   * Send a user message to the agent. Always triggers a turn.
   * When the agent is streaming, use deliverAs to specify how to queue the message.
   */
  async sendUserMessage(
    content: string | (TextContent | ImageContent)[],
    options?: { deliverAs?: "steer" | "followUp" },
  ): Promise<void> {
    let text: string;
    let images: ImageContent[] | undefined;

    if (typeof content === "string") {
      text = content;
    } else {
      const textParts: string[] = [];
      images = [];
      for (const part of content) {
        if (part.type === "text") {
          textParts.push(part.text);
        } else {
          images.push(part);
        }
      }
      text = textParts.join("\n");
      if (images.length === 0) {
        images = undefined;
      }
    }

    await this.prompt(text, {
      expandPromptTemplates: false,
      streamingBehavior: options?.deliverAs,
      images,
      source: "extension",
    });
  }

  /**
   * Clear all queued messages and return them.
   * Useful for restoring to editor when user aborts.
   */
  clearQueue(): { steering: string[]; followUp: string[] } {
    const steering = this.steeringMessages.map((entry) => entry.text);
    const followUp = this.followUpMessages.map((entry) => entry.text);
    this.steeringMessages = [];
    this.followUpMessages = [];
    this.agent.clearAllQueues();
    this.emitQueueUpdate();
    return { steering, followUp };
  }

  /** Number of pending messages (includes both steering and follow-up) */
  get pendingMessageCount(): number {
    return this.steeringMessages.length + this.followUpMessages.length;
  }

  getSteeringMessages(): readonly string[] {
    return this.steeringMessages.map((entry) => entry.text);
  }

  getFollowUpMessages(): readonly string[] {
    return this.followUpMessages.map((entry) => entry.text);
  }

  get resourceLoader(): ResourceLoader {
    return this.sessionResourceLoader;
  }

  /** Abort the current run; yield callers pass a turnHandoff reason to skip interruption guidance. */
  async abort(reason?: unknown): Promise<void> {
    this.abortRetry();
    this.agent.abort(reason);
    await this.agent.waitForIdle();
  }
}
