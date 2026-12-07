import { randomUUID } from "node:crypto";
import type {
  AgentContext,
  CancelNotification,
  PromptRequest,
  PromptResponse,
  StopReason,
} from "@agentclientprotocol/sdk";
import { readBool, readMetadataString, readNonNegativeInteger } from "@openclaw/acp-core/meta";
import type { AcpSessionStore } from "@openclaw/acp-core/session";
import type { AcpServerOptions } from "@openclaw/acp-core/types";
import {
  classifyAgentRunTerminalOutcome,
  resolveAgentRunWaitTerminalFacts,
} from "@openclaw/normalization-core/agent-run-terminal-outcome";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { parseAgentSessionKeyParts } from "@openclaw/session-url-contract";
import { GatewayChatStreamProjection } from "../../packages/gateway-client/src/chat-stream-projection.js";
import { recoverTerminalReply } from "../../packages/gateway-client/src/run-recovery-text.js";
import type { EventFrame } from "../../packages/gateway-protocol/src/index.js";
import type { InFlightRunSnapshot } from "../gateway/chat-inflight-snapshot.js";
import { GatewayClientRequestError, type GatewayClient } from "../gateway/client.js";
import { normalizeTerminalChatSendAckStatus } from "../shared/chat-send-ack-status.js";
import { createDeferredCore, type Deferred } from "../shared/deferred.js";
import { AcpTranslatorAgentEvents } from "./translator.agent-events.js";
import { AcpTranslatorDisconnects, isGatewayCloseError } from "./translator.disconnects.js";
import { prepareAcpPromptInput } from "./translator.prompt-input.js";
import type {
  AcpAgentWaitResult,
  AcpDisconnectContext,
  AcpPendingApprovalRelay,
  AcpPendingPrompt,
} from "./translator.prompt-state.js";
import type { GatewayChatContentBlock } from "./translator.replay.js";
import type { AcpTranslatorSessionState } from "./translator.session-state.js";
import type { AcpTranslatorSessionUpdates } from "./translator.session-updates.js";

// Shutdown owns only a brief best-effort abort window so EOF and signals cannot
// inherit the Gateway client's normal request timeout before process teardown.
const ACP_SHUTDOWN_ABORT_TIMEOUT_MS = 1_000;

type ChatSendAck = {
  runId?: unknown;
  status?: unknown;
  steerTargetRunId?: unknown;
};

type AcpPendingPromptAdmission = {
  session: NonNullable<ReturnType<AcpSessionStore["getSession"]>>;
  previous?: AcpPendingPromptAdmission;
  closed: boolean;
  closure: Deferred;
  settled: Deferred;
};

function isTokenLimit(stopReason: unknown): boolean {
  return stopReason === "length" || stopReason === "max_tokens";
}

function isAdminScopeProvenanceRejection(err: unknown): boolean {
  return (
    err instanceof Error &&
    err.name === "GatewayClientRequestError" &&
    "gatewayCode" in err &&
    err.gatewayCode === "INVALID_REQUEST" &&
    err.message.includes("system provenance fields require admin scope")
  );
}

function extractChatTextFromMessage(message: unknown): string {
  if (!isRecord(message)) {
    return "";
  }
  if (typeof message.content === "string") {
    return message.content;
  }
  if (!Array.isArray(message.content)) {
    return "";
  }
  return message.content
    .filter((block): block is Record<string, unknown> => isRecord(block) && block.type === "text")
    .map((block) => (typeof block.text === "string" ? block.text : ""))
    .join("\n");
}

export class AcpTranslatorPromptStream {
  private readonly pendingPrompts = new Map<string, AcpPendingPrompt>();
  private readonly pendingPromptAdmissions = new Map<string, AcpPendingPromptAdmission>();
  private readonly settlingPromptKeys = new Set<string>();
  /** Session key each ACP session subscribed on the current Gateway connection. */
  private readonly messageSubscriptions = new Map<string, { key: string; ready: Promise<void> }>();
  /** Connection-owned chat stream baselines so steered handoffs keep append-only continuity. */
  private readonly chatStream = new GatewayChatStreamProjection();
  private chatStreamGeneration = 0;
  private readonly agentEvents: AcpTranslatorAgentEvents;
  private readonly disconnects: AcpTranslatorDisconnects;
  private stopped = false;

  constructor(
    connection: Pick<AgentContext, "request">,
    private readonly gateway: GatewayClient,
    private readonly opts: AcpServerOptions,
    private readonly sessionStore: AcpSessionStore,
    private readonly sessionUpdates: AcpTranslatorSessionUpdates,
    private readonly sessionState: AcpTranslatorSessionState,
    readonly approvalRelays: Map<string, AcpPendingApprovalRelay>,
    private readonly log: (msg: string) => void,
  ) {
    this.agentEvents = new AcpTranslatorAgentEvents(
      connection,
      gateway,
      sessionUpdates,
      this.pendingPrompts,
      this.approvalRelays,
      (sessionKey, runId) => this.findPendingPromptsBySessionKey(sessionKey, runId),
      log,
    );
    this.disconnects = new AcpTranslatorDisconnects(
      gateway,
      this.pendingPrompts,
      (sessionId, runId) => this.getPendingPrompt(sessionId, runId),
      (pending, result, context) => this.settleRecoveredPrompt(pending, result, context),
      (pending, error, options) => this.rejectPendingPrompt(pending, error, options),
      log,
    );
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
    this.chatStreamGeneration += 1;
    this.chatStream.clear();
    this.disconnects.shutdown();
    const sessions = new Map<
      string,
      { sessionId: string; sessionKey: string; activeRunId: string | null }
    >();
    for (const pending of this.pendingPrompts.values()) {
      sessions.set(pending.sessionId, {
        sessionId: pending.sessionId,
        sessionKey: pending.sessionKey,
        activeRunId: pending.idempotencyKey,
      });
    }
    for (const admission of this.pendingPromptAdmissions.values()) {
      sessions.set(admission.session.sessionId, admission.session);
    }
    await Promise.all(
      [...sessions.values()].map((session) =>
        this.cancelSessionWork(session, ACP_SHUTDOWN_ABORT_TIMEOUT_MS),
      ),
    );
  }

  handleGatewayReconnect(): void {
    for (const pending of this.pendingPrompts.values()) {
      const sent = pending.sentText;
      if (!pending.disconnectContext) {
        continue;
      }
      // Read retained results and text offsets while the run still owns its live buffer.
      const previous = pending.textLengthBeforeTool;
      const replyRunId = this.activeReplyRunId(pending);
      const readSnapshot = (resume: boolean) =>
        this.gateway.request<{ inFlightRun?: InFlightRunSnapshot }>("chat.history", {
          sessionKey: pending.sessionKey,
          ...(resume ? { resumeToolEventsForRun: replyRunId } : {}),
          limit: 1,
        });
      const snapshot = readSnapshot(true).catch((err: unknown) => {
        if (
          err instanceof GatewayClientRequestError &&
          err.gatewayCode === "INVALID_REQUEST" &&
          err.message.includes("unexpected property 'resumeToolEventsForRun'")
        ) {
          return readSnapshot(false);
        }
        throw err;
      });
      pending.recoverToolResults = snapshot
        .then(async ({ inFlightRun: run }) => {
          if (
            !run ||
            this.getPendingPrompt(pending.sessionId, pending.idempotencyKey) !== pending ||
            this.activeReplyRunId(pending) !== run.runId
          ) {
            return;
          }
          for (const event of run.events ?? []) {
            const { phase, toolCallId, isError, result } = event.data;
            if (
              event.stream === "tool" &&
              this.getPendingPrompt(pending.sessionId, pending.idempotencyKey) === pending &&
              this.activeReplyRunId(pending) === event.runId &&
              typeof toolCallId === "string" &&
              (phase === "start" ||
                (phase === "result" &&
                  pending.toolCalls?.has(toolCallId) &&
                  (typeof isError === "boolean" || result !== undefined)))
            ) {
              await this.agentEvents.handleRecoveredToolEvent(pending, event);
            }
          }
        })
        .catch((err: unknown) => this.log(`tool recovery failed: ${String(err)}`));
      pending.textLengthBeforeTool = snapshot
        .then(({ inFlightRun: run }) => {
          if (
            !sent ||
            !run ||
            this.getPendingPrompt(pending.sessionId, pending.idempotencyKey) !== pending ||
            this.activeReplyRunId(pending) !== run.runId ||
            !run.text.startsWith(sent)
          ) {
            return previous;
          }
          const end = run.events?.findLast(
            (event) =>
              event.stream === "tool" &&
              event.data.phase === "start" &&
              !event.data.parentToolCallId &&
              typeof event.data.bufferEnd === "number",
          )?.data.bufferEnd;
          return typeof end === "number" && end > 0 && end <= run.text.length
            ? run.text.slice(0, end)
            : previous;
        })
        .catch(() => previous);
    }
    void this.agentEvents.recoverApprovalsOnReconnect();
    this.disconnects.handleGatewayReconnect();
  }

  handleGatewayDisconnect(reason: string): void {
    // The Gateway drops a connection's subscriptions and live-text receipts when it closes.
    this.chatStreamGeneration += 1;
    this.chatStream.clear();
    for (const pending of this.pendingPrompts.values()) {
      if (!pending.sentText) {
        pending.steeredPreHandoff = undefined;
      }
    }
    this.messageSubscriptions.clear();
    this.disconnects.handleGatewayDisconnect(reason);
  }

  async handleGatewayEvent(evt: EventFrame): Promise<void> {
    if (evt.event === "chat") {
      const projected = this.chatStream.project(evt).event;
      const payload = projected.payload as Record<string, unknown> | undefined;
      if (!payload) {
        return;
      }

      const sessionKey = payload.sessionKey as string | undefined;
      const state = payload.state as string | undefined;
      const runId = payload.runId as string | undefined;
      if (!sessionKey || !state) {
        return;
      }

      const pendingList = this.findPendingPromptsBySessionKey(sessionKey, runId);
      const [firstPending] = pendingList;
      if (!firstPending) {
        return;
      }
      if (pendingList.length === 1) {
        await this.handleChatEventForPending(firstPending, payload, state, runId);
        return;
      }
      const results = await Promise.allSettled(
        pendingList.map((pending) =>
          this.handleChatEventForPending(pending, payload, state, runId),
        ),
      );
      const rejected = results.find(
        (result): result is PromiseRejectedResult => result.status === "rejected",
      );
      if (rejected) {
        throw rejected.reason;
      }
      return;
    }
    if (evt.event === "exec.approval.requested") {
      this.agentEvents.handleExecApprovalRequest(evt.payload);
      return;
    }
    if (evt.event === "agent") {
      await this.agentEvents.handleAgentEvent(evt.payload);
    }
  }

  private async handleChatEventForPending(
    pending: AcpPendingPrompt,
    payload: Record<string, unknown>,
    state: string,
    runId: string | undefined,
  ): Promise<void> {
    if (runId && (state === "delta" || state === "final")) {
      void pending.confirmAcceptance?.();
    }
    if (state !== "delta" && pending.recoverToolResults) {
      await pending.recoverToolResults;
      if (this.getPendingPrompt(pending.sessionId, pending.idempotencyKey) !== pending) {
        return;
      }
    }
    const messageData = payload.message;
    if (isRecord(messageData) && (state === "delta" || state === "final")) {
      if (state === "delta" && !pending.sentText && pending.steeredPreHandoff) {
        if (payload.replace === true || payload.agentId !== pending.steeredPreHandoff.agentId) {
          pending.steeredPreHandoff = undefined;
        }
      }
      // Consume the terminal snapshot before settling the append-only ACP stream.
      const content = messageData.content as GatewayChatContentBlock[] | undefined;
      const sessionId = pending.sessionId;
      if (this.getPendingPrompt(sessionId, pending.idempotencyKey) !== pending) {
        return;
      }

      for (const [blockType, field, sentField, kind] of [
        ["thinking", "thinking", "sentThought", "agent_thought_chunk"],
        ["text", "text", "sentText", "agent_message_chunk"],
      ] as const) {
        const fullText = content
          ?.filter((block) => block?.type === blockType)
          .map((block) => block[field] ?? "")
          .join("\n")
          .trimEnd();
        let sent = pending[sentField] ?? "";
        if (state === "delta" && blockType === "text" && !sent && pending.steeredPreHandoff) {
          const pre = pending.steeredPreHandoff.text;
          const preTrimmed = pre.trimEnd();
          if (
            !fullText ||
            (!fullText.startsWith(pre) && !(preTrimmed && fullText.startsWith(preTrimmed)))
          ) {
            pending.steeredPreHandoff = undefined;
          }
        }
        if (!fullText) {
          continue;
        }
        let remainder: string | undefined;
        if (state === "final" && blockType === "text" && !fullText.startsWith(sent)) {
          let boundary = pending.textLengthBeforeTool;
          if (boundary instanceof Promise) {
            const recovered = await boundary;
            if (typeof recovered === "string") {
              // Only retire narration that the editor actually received from this snapshot.
              const count = Math.min(recovered.length, sent.length);
              boundary = sent.startsWith(recovered.slice(0, count)) ? count : undefined;
            } else {
              boundary = recovered;
            }
            if (this.getPendingPrompt(sessionId, pending.idempotencyKey) !== pending) {
              return;
            }
          }
          // Native live text includes narration and a paragraph break; the final may be answer-only.
          if (boundary !== undefined && boundary <= sent.length) {
            sent = sent.slice(boundary).replace(/^\n{1,2}/u, "");
          } else {
            const reconciled = this.reconcileCommittedReplyPrefix(pending, sent, fullText);
            if (!reconciled || !reconciled.remainder) {
              continue;
            }
            remainder = reconciled.remainder;
          }
        }
        if (remainder === undefined) {
          if (fullText.length <= sent.length || !fullText.startsWith(sent)) {
            continue;
          }
          remainder = fullText.slice(sent.length);
          pending[sentField] = fullText;
        } else {
          pending.sentText = `${sent}${remainder}`;
        }
        await this.emitPromptChunk(pending, kind, remainder);
        if (this.getPendingPrompt(sessionId, pending.idempotencyKey) !== pending) {
          return;
        }
      }

      if (
        this.getPendingPrompt(pending.sessionId, pending.idempotencyKey) !== pending ||
        state === "delta"
      ) {
        return;
      }
    }

    const atTokenLimit = isTokenLimit(payload.stopReason);
    if (state === "final") {
      if (payload.message === undefined) {
        const steerTargetRunId = this.readSteerTargetRunId(payload, runId);
        if (steerTargetRunId) {
          await this.handoffSteeredPrompt(pending, steerTargetRunId);
          return;
        }
        // Queued follow-up finals leave the reply text to the transcript.
        const recovered = await this.emitCommittedReplyRemainder(pending);
        if (this.getPendingPrompt(pending.sessionId, pending.idempotencyKey) !== pending) {
          return;
        }
        if (!pending.replyRunId && recovered.steerTargetRunId) {
          await this.handoffSteeredPrompt(pending, recovered.steerTargetRunId);
          return;
        }
      }
      const stopReason: StopReason = atTokenLimit ? "max_tokens" : "end_turn";
      await this.finishPrompt(pending.sessionId, pending, stopReason);
      return;
    }
    const interruption =
      typeof payload.errorMessage === "string" ? payload.errorMessage : undefined;
    if (state === "aborted") {
      await this.finishPrompt(pending.sessionId, pending, "cancelled", { interruption });
      return;
    }
    if (state === "error") {
      const stopReason: StopReason = atTokenLimit
        ? "max_tokens"
        : payload.errorKind === "refusal"
          ? "refusal"
          : "end_turn";
      await this.finishPrompt(pending.sessionId, pending, stopReason, { interruption });
    }
  }

  async prompt(params: PromptRequest): Promise<PromptResponse> {
    const session = this.sessionStore.getSession(params.sessionId);
    if (!session) {
      throw new Error(`Session ${params.sessionId} not found`);
    }

    const admission: AcpPendingPromptAdmission = {
      session,
      previous: this.pendingPromptAdmissions.get(params.sessionId),
      closed: this.stopped,
      closure: createDeferredCore(),
      settled: createDeferredCore(),
    };
    this.pendingPromptAdmissions.set(params.sessionId, admission);
    // Each predecessor already closed its own predecessor; keep its abort barrier intact.
    if (admission.previous) {
      admission.previous.closed = true;
    }

    try {
      if (!this.ownsPromptAdmission(admission)) {
        return { stopReason: "cancelled" };
      }
      if (session.abortController || this.pendingPrompts.has(params.sessionId)) {
        await Promise.race([
          this.cancelSessionWork(session, undefined, admission),
          admission.closure.promise,
        ]);
        // Cancellation or session closure can win while the previous Gateway abort is pending.
        if (!this.ownsPromptAdmission(admission)) {
          return { stopReason: "cancelled" };
        }
      }
      if (admission.previous) {
        // Abort the active owner first; explicit closure can still release a blocked predecessor.
        await Promise.race([admission.previous.settled.promise, admission.closure.promise]);
        if (!this.ownsPromptAdmission(admission)) {
          return { stopReason: "cancelled" };
        }
        // Closure traversal no longer needs a settled predecessor or its retained ancestors.
        admission.previous = undefined;
      }
      const prepared = prepareAcpPromptInput(params, session, this.opts, this.gateway);
      const input =
        prepared instanceof Promise
          ? await Promise.race([prepared, admission.closure.promise])
          : prepared;
      if (!input || !this.ownsPromptAdmission(admission)) {
        return { stopReason: "cancelled" };
      }
      const { message, attachments, systemInputProvenance, systemProvenanceReceipt } = input;
      const deliver = readBool(params["_meta"], ["deliver"]);
      const restoreSubscription = () =>
        this.subscribeSessionMessages(session.sessionId, session.sessionKey);
      if (deliver) {
        await restoreSubscription();
        if (!this.ownsPromptAdmission(admission)) {
          return { stopReason: "cancelled" };
        }
      }

      const abortController = new AbortController();
      const runId = randomUUID();
      this.sessionStore.setActiveRun(params.sessionId, runId, abortController);
      const requestParams = {
        sessionKey: session.sessionKey,
        message,
        attachments: attachments.length > 0 ? attachments : undefined,
        idempotencyKey: runId,
        thinking: readMetadataString(params["_meta"], ["thinking", "thinkingLevel"]),
        deliver,
        timeoutMs: readNonNegativeInteger(params["_meta"], ["timeoutMs"]),
      };

      const submitted = new Promise<PromptResponse>((resolve, reject) => {
        const pending: AcpPendingPrompt = {
          sessionId: params.sessionId,
          sessionKey: session.sessionKey,
          ...(session.ledgerSessionId ? { ledgerSessionId: session.ledgerSessionId } : {}),
          idempotencyKey: runId,
          confirmAcceptance: () => {
            // The ACK and same-run output can both confirm acceptance. Queue the question once.
            pending.sendAccepted = true;
            pending.confirmAcceptance = undefined;
            return this.sessionUpdates.recordUserPrompt(pending, runId, params.prompt);
          },
          restoreSubscription: deliver ? restoreSubscription : undefined,
          disconnectContext: this.disconnects.activeContext ?? undefined,
          resolve,
          reject,
        };
        this.pendingPrompts.set(params.sessionId, pending);
        this.disconnects.armForActiveContext();

        const sendWithProvenanceFallback = async () => {
          const sendChat = async (payload: Record<string, unknown>): Promise<void> => {
            const ack = await this.gateway.request<ChatSendAck>("chat.send", payload, {
              timeoutMs: null,
            });
            if (this.getPendingPrompt(params.sessionId, runId) !== pending) {
              return;
            }
            const status = normalizeTerminalChatSendAckStatus(ack?.status);
            if (status === "timeout") {
              return this.finishPrompt(params.sessionId, pending, "cancelled");
            }
            if (status === "error") {
              return this.rejectPendingPrompt(
                pending,
                new Error("Chat failed before the run started; try again."),
              );
            }
            const steerTargetRunId = this.readSteerTargetRunId(ack, runId);
            if (steerTargetRunId) {
              await this.handoffSteeredPrompt(pending, steerTargetRunId);
              return;
            }
            await pending.confirmAcceptance?.();
            if (status === "ok") {
              if (pending.replyRunId) {
                return;
              }
              await this.finishPrompt(params.sessionId, pending, "end_turn");
            }
          };

          try {
            await sendChat({
              ...requestParams,
              systemInputProvenance,
              systemProvenanceReceipt,
            });
          } catch (err) {
            if (
              (systemInputProvenance || systemProvenanceReceipt) &&
              isAdminScopeProvenanceRejection(err)
            ) {
              if (!this.getPendingPrompt(params.sessionId, runId)) {
                return;
              }
              await sendChat(requestParams);
              return;
            }
            throw err;
          }
        };

        void sendWithProvenanceFallback().catch(async (err: unknown) => {
          const promptKey = this.pendingPromptKey(params.sessionId, runId);
          if (this.settlingPromptKeys.has(promptKey)) {
            return;
          }
          if (isGatewayCloseError(err) && this.getPendingPrompt(params.sessionId, runId)) {
            return;
          }
          const error = err instanceof Error ? err : new Error(String(err));
          const current = this.getPendingPrompt(params.sessionId, runId);
          if (current) {
            await this.rejectPendingPrompt(current, error);
          }
        });
      });
      return await Promise.race([
        submitted,
        admission.closure.promise.then(() => ({ stopReason: "cancelled" as const })),
      ]);
    } finally {
      admission.settled.resolve();
      if (this.pendingPromptAdmissions.get(params.sessionId) === admission) {
        this.pendingPromptAdmissions.delete(params.sessionId);
      }
    }
  }

  private subscribeSessionMessages(sessionId: string, key: string): Promise<void> {
    const current = this.messageSubscriptions.get(sessionId);
    if (current?.key === key) {
      return current.ready;
    }
    const ready: Promise<void> = this.gateway
      .request<void>("sessions.messages.subscribe", { key, subscriptionId: `acp:${sessionId}` })
      .catch((err: unknown) => {
        if (this.messageSubscriptions.get(sessionId)?.ready === ready) {
          this.messageSubscriptions.delete(sessionId);
        }
        throw err;
      });
    this.messageSubscriptions.set(sessionId, { key, ready });
    return ready;
  }

  async releaseSessionMessages(sessionId: string): Promise<void> {
    const subscription = this.messageSubscriptions.get(sessionId);
    if (!subscription) {
      return;
    }
    this.messageSubscriptions.delete(sessionId);
    const generation = this.chatStreamGeneration;
    try {
      await subscription.ready;
      const result = await this.gateway.request<{ key?: unknown }>(
        "sessions.messages.unsubscribe",
        {
          key: subscription.key,
          subscriptionId: `acp:${sessionId}`,
        },
      );
      if (generation === this.chatStreamGeneration) {
        const key = typeof result?.key === "string" && result.key ? result.key : subscription.key;
        const agentId =
          parseAgentSessionKeyParts(key)?.agentId ??
          (key === "global" ? parseAgentSessionKeyParts(subscription.key)?.agentId : undefined);
        this.chatStream.retire((stream) => {
          const streamAgentId =
            stream.agentId ?? parseAgentSessionKeyParts(stream.sessionKey)?.agentId;
          return stream.sessionKey === key && streamAgentId === agentId;
        });
      }
    } catch (err) {
      // A closed Gateway connection already dropped its subscriptions.
      this.log(`sessions.messages.unsubscribe failed for ${sessionId}: ${String(err)}`);
    }
  }

  async cancel(params: CancelNotification): Promise<void> {
    const session = this.sessionStore.getSession(params.sessionId);
    if (!session) {
      return;
    }
    await this.cancelSessionWork(session);
  }

  async cancelSessionWork(
    session: {
      sessionId: string;
      sessionKey: string;
      activeRunId: string | null;
    },
    abortTimeoutMs?: number,
    retainedAdmission?: AcpPendingPromptAdmission,
  ): Promise<void> {
    const closingAdmissions: Promise<void>[] = [];
    if (!retainedAdmission) {
      let admission = this.pendingPromptAdmissions.get(session.sessionId);
      while (admission) {
        admission.closed = true;
        admission.closure.resolve();
        closingAdmissions.push(admission.settled.promise);
        admission = admission.previous;
      }
    }

    const pending = this.pendingPrompts.get(session.sessionId);
    const scopedRunId = session.activeRunId ?? pending?.idempotencyKey;

    if (!scopedRunId) {
      await Promise.all(closingAdmissions);
      return;
    }

    const abortRunId =
      pending?.idempotencyKey === scopedRunId ? this.activeReplyRunId(pending) : scopedRunId;
    this.sessionStore.cancelActiveRun(session.sessionId, scopedRunId);
    if (pending?.idempotencyKey === scopedRunId && this.claimPendingPrompt(pending)) {
      pending.resolve({ stopReason: "cancelled" });
    }

    await this.disconnects.abortGatewayRun(session.sessionKey, abortRunId, abortTimeoutMs);
    await Promise.all(closingAdmissions);
  }

  private ownsPromptAdmission(admission: AcpPendingPromptAdmission): boolean {
    return (
      !this.stopped &&
      !admission.closed &&
      this.pendingPromptAdmissions.get(admission.session.sessionId) === admission &&
      this.sessionStore.getSession(admission.session.sessionId) === admission.session
    );
  }

  private pendingPromptKey(sessionId: string, runId: string): string {
    return `${sessionId}\u0000${runId}`;
  }

  private getPendingPrompt(sessionId: string, runId: string): AcpPendingPrompt | undefined {
    const pending = this.pendingPrompts.get(sessionId);
    return pending?.idempotencyKey === runId ? pending : undefined;
  }

  private activeReplyRunId(pending: AcpPendingPrompt): string {
    return pending.replyRunId ?? pending.idempotencyKey;
  }

  private readSteerTargetRunId(
    record: Record<string, unknown> | undefined,
    currentRunId: string | undefined,
  ): string | undefined {
    const target = normalizeOptionalString(record?.steerTargetRunId);
    return target && target !== currentRunId ? target : undefined;
  }

  private async handoffSteeredPrompt(
    pending: AcpPendingPrompt,
    steerTargetRunId: string,
  ): Promise<void> {
    if (
      this.getPendingPrompt(pending.sessionId, pending.idempotencyKey) !== pending ||
      pending.replyRunId === steerTargetRunId
    ) {
      return;
    }
    pending.replyRunId = steerTargetRunId;
    const preHandoff = this.chatStream.getRunSnapshot(steerTargetRunId, pending.sessionKey);
    const preHandoffText = extractChatTextFromMessage(preHandoff?.message);
    pending.steeredPreHandoff =
      preHandoff && preHandoffText
        ? { agentId: preHandoff.agentId, text: preHandoffText }
        : undefined;
    pending.textLengthBeforeTool = undefined;
    pending.recoverToolResults = undefined;
    pending.toolEventSeq = undefined;
    pending.sentPreambles = undefined;
    pending.preambleNeedsSeparator = undefined;
    pending.preamblePreview = undefined;
    await pending.confirmAcceptance?.();
    if (this.getPendingPrompt(pending.sessionId, pending.idempotencyKey) !== pending) {
      return;
    }
    // The consuming run may have already finished before this handoff arrived.
    let result: AcpAgentWaitResult | undefined;
    try {
      result = await this.gateway.request(
        "agent.wait",
        { runId: steerTargetRunId, timeoutMs: 0 },
        { timeoutMs: null },
      );
    } catch (err) {
      this.log(`agent.wait steer handoff probe failed for ${steerTargetRunId}: ${String(err)}`);
      return;
    }
    const currentPending = this.getPendingPrompt(pending.sessionId, pending.idempotencyKey);
    if (currentPending !== pending || currentPending.replyRunId !== steerTargetRunId) {
      return;
    }
    const disposition = result?.terminalReply?.disposition;
    const terminal = result ? resolveAgentRunWaitTerminalFacts(result) : undefined;
    const cancelled =
      terminal !== undefined && classifyAgentRunTerminalOutcome(terminal) === "cancellation";
    if (
      result?.status === "ok" ||
      result?.status === "error" ||
      (result?.status === "timeout" &&
        (disposition === "visible" ||
          (result.endedAt !== undefined && (disposition !== undefined || cancelled))))
    ) {
      await this.settleRecoveredPrompt(currentPending, result);
    }
  }

  private claimPendingPrompt(pending: AcpPendingPrompt): boolean {
    if (this.getPendingPrompt(pending.sessionId, pending.idempotencyKey) !== pending) {
      return false;
    }
    this.agentEvents.clearApprovalRelaysForPrompt(pending.sessionId, pending.idempotencyKey);
    this.pendingPrompts.delete(pending.sessionId);
    this.sessionStore.clearActiveRun(pending.sessionId, pending.idempotencyKey);
    this.disconnects.clearWhenIdle();
    return true;
  }

  private async finishPrompt(
    sessionId: string,
    pending: AcpPendingPrompt,
    stopReason: StopReason,
    options: { claimed?: boolean; interruption?: string } = {},
  ): Promise<void> {
    if (!options.claimed && !this.claimPendingPrompt(pending)) {
      return;
    }
    if (options.interruption) {
      // Persist the visible reason before settlement without waiting for client delivery.
      await this.emitInterruption(pending, options.interruption);
    }
    const promptKey = this.pendingPromptKey(sessionId, pending.idempotencyKey);
    this.settlingPromptKeys.add(promptKey);
    try {
      const sessionSnapshot = await this.sessionState.getSnapshot(pending.sessionKey);
      try {
        await this.sessionState.sendSnapshotUpdate(
          {
            sessionId,
            sessionKey: pending.sessionKey,
            ...(pending.ledgerSessionId ? { ledgerSessionId: pending.ledgerSessionId } : {}),
          },
          sessionSnapshot,
          {
            includeControls: false,
            record: true,
            runId: pending.idempotencyKey,
          },
        );
      } catch (err) {
        this.log(`session snapshot update failed for ${sessionId}: ${String(err)}`);
      }
      pending.resolve({ stopReason });
    } finally {
      this.settlingPromptKeys.delete(promptKey);
    }
  }

  private emitInterruption(pending: AcpPendingPrompt, message: string): Promise<void> {
    return this.emitPromptChunk(
      pending,
      "agent_message_chunk",
      `[OpenClaw interruption] ${message}`,
      false,
    );
  }

  private async emitPromptChunk(
    pending: AcpPendingPrompt,
    kind: "agent_message_chunk" | "agent_thought_chunk",
    text: string,
    waitForDelivery = true,
  ): Promise<void> {
    await this.sessionUpdates.emit({
      sessionId: pending.sessionId,
      sessionKey: pending.sessionKey,
      ...(pending.ledgerSessionId ? { ledgerSessionId: pending.ledgerSessionId } : {}),
      runId: pending.idempotencyKey,
      record: true,
      ...(waitForDelivery ? {} : { waitForDelivery: false }),
      update: {
        sessionUpdate: kind,
        content: { type: "text", text },
      },
    });
  }

  private readCommittedReply(pending: AcpPendingPrompt, result?: AcpAgentWaitResult) {
    const signal =
      this.sessionStore.getSession(pending.sessionId)?.abortController?.signal ??
      new AbortController().signal;
    return recoverTerminalReply({
      runId: this.activeReplyRunId(pending),
      ...(pending.replyRunId ? { userTurnKey: `${pending.idempotencyKey}:user` } : {}),
      scope: { sessionKey: pending.sessionKey },
      result,
      request: (method, params, requestSignal) =>
        this.gateway.request(method, params, { signal: requestSignal }),
      signal,
    }).catch(() => ({
      outputText: undefined,
      unavailable: "recovery-cancelled",
      steerTargetRunId: undefined,
    }));
  }

  private reconcileCommittedReplyPrefix(
    pending: AcpPendingPrompt,
    sent: string,
    outputText: string,
  ): { remainder: string } | undefined {
    if (outputText.startsWith(sent)) {
      return { remainder: outputText.slice(sent.length) };
    }
    const preHandoff = pending.steeredPreHandoff?.text;
    if (!preHandoff) {
      return undefined;
    }
    const preTrimmed = preHandoff.trimEnd();
    const matchedPrefix = sent.startsWith(preHandoff)
      ? preHandoff
      : preTrimmed && sent.startsWith(preTrimmed)
        ? preTrimmed
        : undefined;
    if (!matchedPrefix) {
      return undefined;
    }
    const postHandoff = sent.slice(matchedPrefix.length);
    if (!postHandoff) {
      return { remainder: outputText };
    }
    if (outputText.startsWith(postHandoff)) {
      return { remainder: outputText.slice(postHandoff.length) };
    }
    const stripped = postHandoff.replace(/^(?:\n{1,2}| )/u, "");
    if (stripped && outputText.startsWith(stripped)) {
      return { remainder: outputText.slice(stripped.length) };
    }
    return undefined;
  }

  /** Streams committed reply text the live stream did not deliver; the prompt settles as before. */
  private async emitCommittedReplyRemainder(
    pending: AcpPendingPrompt,
  ): Promise<{ steerTargetRunId?: string }> {
    const reply = await this.readCommittedReply(pending);
    const fullText = reply.outputText?.trimEnd() ?? "";
    const sent = pending.sentText ?? "";
    const reconciled = fullText
      ? this.reconcileCommittedReplyPrefix(pending, sent, fullText)
      : undefined;
    if (
      !reconciled?.remainder ||
      this.getPendingPrompt(pending.sessionId, pending.idempotencyKey) !== pending
    ) {
      return { steerTargetRunId: reply.steerTargetRunId };
    }
    pending.sentText = `${sent}${reconciled.remainder}`;
    await this.emitPromptChunk(pending, "agent_message_chunk", reconciled.remainder);
    return { steerTargetRunId: reply.steerTargetRunId };
  }

  private async settleRecoveredPrompt(
    pending: AcpPendingPrompt,
    result: AcpAgentWaitResult,
    disconnectContext?: AcpDisconnectContext,
  ): Promise<void> {
    const { sessionId } = pending;
    const disposition = result.terminalReply?.disposition;
    const terminal = resolveAgentRunWaitTerminalFacts(result);
    const cancelled = terminal && classifyAgentRunTerminalOutcome(terminal) === "cancellation";
    if (disposition || cancelled) {
      // The exact run confirms acceptance even if Stop or a read failure interrupts recovery.
      void pending.confirmAcceptance?.();
    }
    if (pending.recoverToolResults) {
      await pending.recoverToolResults;
      if (this.getPendingPrompt(sessionId, pending.idempotencyKey) !== pending) {
        return;
      }
    }
    if (result.status === "timeout" && (disposition === "empty" || disposition === "silent")) {
      return this.finishPrompt(sessionId, pending, "cancelled", {
        interruption: result.error?.trim() || "The run timed out before replying.",
      });
    }
    const reply = await this.readCommittedReply(pending, result);
    if (
      reply.unavailable === "history-request-failed" &&
      pending.disconnectContext &&
      pending.disconnectContext !== disconnectContext
    ) {
      // The newer disconnect owns the next history read and its grace deadline.
      return;
    }
    // A live final or cancellation can win while history is being read.
    if (!this.claimPendingPrompt(pending)) {
      return;
    }
    const outputText = reply.outputText;
    if (outputText !== undefined) {
      // Committed history can confirm a run that had no terminal reply metadata.
      void pending.confirmAcceptance?.();
    }
    const sentText = pending.sentText ?? "";
    const reconciled =
      outputText !== undefined
        ? this.reconcileCommittedReplyPrefix(pending, sentText, outputText)
        : undefined;
    const unavailable =
      reply.unavailable ??
      (disposition !== "silent" && outputText !== undefined && !reconciled
        ? "reply-rewritten"
        : undefined);
    // A Stop can leave a saved partial without reply metadata, or no answer at all.
    if (unavailable && !(cancelled && !disposition && unavailable === "reply-not-found")) {
      const message = `Full reply recovery unavailable (${unavailable}). Check the session history.`;
      await this.emitInterruption(pending, message);
      await this.rejectPendingPrompt(pending, new Error(message), { claimed: true });
      return;
    }
    const recoveredText = disposition === "silent" ? undefined : reconciled?.remainder;
    const recording = recoveredText
      ? this.emitPromptChunk(pending, "agent_message_chunk", recoveredText, false)
      : undefined;
    const message = result.error?.trim() || (cancelled ? "" : "run failed");
    // A plain Stop replays the Gateway summary "aborted", not an interruption cause.
    const showInterruption = cancelled
      ? message && message !== "aborted"
      : result.status === "error";
    // Queue both chunks under this turn before waiting for either ledger write.
    await Promise.all([recording, showInterruption && this.emitInterruption(pending, message)]);
    if (cancelled) {
      return this.finishPrompt(sessionId, pending, "cancelled", { claimed: true });
    }
    if ((result.status === "ok" || result.status === "error") && isTokenLimit(result.stopReason)) {
      return this.finishPrompt(sessionId, pending, "max_tokens", { claimed: true });
    }
    if (result.status === "error") {
      return this.rejectPendingPrompt(pending, new Error(message), { claimed: true });
    }
    return this.finishPrompt(sessionId, pending, "end_turn", { claimed: true });
  }

  private findPendingPromptsBySessionKey(sessionKey: string, runId?: string): AcpPendingPrompt[] {
    const matches: AcpPendingPrompt[] = [];
    for (const pending of this.pendingPrompts.values()) {
      if (pending.sessionKey !== sessionKey) {
        continue;
      }
      if (runId && this.activeReplyRunId(pending) !== runId) {
        continue;
      }
      matches.push(pending);
      if (!runId) {
        return matches;
      }
    }
    if (runId) {
      for (const pending of this.pendingPrompts.values()) {
        if (pending.sessionKey === sessionKey || this.activeReplyRunId(pending) !== runId) {
          continue;
        }
        this.log(`session key reconciled: ${pending.sessionKey} -> ${sessionKey}`);
        pending.sessionKey = sessionKey;
        const session = this.sessionStore.getSession(pending.sessionId);
        if (session?.activeRunId === pending.idempotencyKey) {
          session.sessionKey = sessionKey;
        }
        matches.push(pending);
      }
    }
    return matches;
  }

  private async rejectPendingPrompt(
    pending: AcpPendingPrompt,
    error: Error,
    options: { claimed?: boolean; recordDisconnectNotice?: boolean } = {},
  ): Promise<void> {
    if (!options.claimed && !this.claimPendingPrompt(pending)) {
      return;
    }

    const promptKey = this.pendingPromptKey(pending.sessionId, pending.idempotencyKey);
    this.settlingPromptKeys.add(promptKey);

    try {
      if (options.recordDisconnectNotice) {
        const text = pending.sendAccepted
          ? "[OpenClaw interruption] The Gateway disconnected after accepting this message, so its final outcome is unknown. Check the session before retrying."
          : "[OpenClaw interruption] The Gateway disconnected before OpenClaw could confirm whether this message was accepted, so its final outcome is unknown. Check the session before retrying.";
        await this.emitPromptChunk(pending, "agent_message_chunk", text, false);
      }
    } catch (noticeError) {
      this.log(`disconnect notice failed for ${pending.idempotencyKey}: ${String(noticeError)}`);
    } finally {
      pending.reject(error);
      this.settlingPromptKeys.delete(promptKey);
    }
  }
}
