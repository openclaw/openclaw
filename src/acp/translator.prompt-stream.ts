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
import type { AcpServerOptions, AcpSession } from "@openclaw/acp-core/types";
import { createAsyncLock } from "@openclaw/fs-safe/advanced";
import {
  classifyAgentRunTerminalOutcome,
  resolveAgentRunWaitTerminalFacts,
} from "@openclaw/normalization-core/agent-run-terminal-outcome";
import { asRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { mergeChatStreamMessage } from "../../packages/gateway-client/src/chat-stream-message.js";
import { recoverTerminalReply } from "../../packages/gateway-client/src/run-recovery-text.js";
import type { EventFrame } from "../../packages/gateway-protocol/src/index.js";
import type { InFlightRunSnapshot } from "../gateway/chat-inflight-snapshot.js";
import { GatewayClientRequestError, type GatewayClient } from "../gateway/client.js";
import { normalizeTerminalChatSendAckStatus } from "../shared/chat-send-ack-status.js";
import { createDeferredCore, type Deferred } from "../shared/deferred.js";
import { AcpTranslatorAgentEvents } from "./translator.agent-events.js";
import { AcpTranslatorDisconnects, isGatewayCloseError } from "./translator.disconnects.js";
import { prepareAcpPromptInput } from "./translator.prompt-input.js";
import {
  activeReplyRunId,
  type AcpAgentWaitResult,
  type AcpPendingApprovalRelay,
  type AcpPendingPrompt,
  type AcpSessionMessageSubscription,
} from "./translator.prompt-state.js";
import { requestChatHistory, type GatewayChatContentBlock } from "./translator.replay.js";
import type { AcpTranslatorSessionState } from "./translator.session-state.js";
import type { AcpTranslatorSessionUpdates } from "./translator.session-updates.js";

const ACP_SHUTDOWN_ABORT_TIMEOUT_MS = 1_000;

function matchSeparatorOffset(fullText: string, offset: number, turn: string): number | undefined {
  const rest = fullText.slice(offset);
  const newlineSeparator = rest.match(/^[ \t]*(?:\r?\n[ \t]*)*\r?\n/u);
  if (newlineSeparator) {
    const sep = newlineSeparator[0];
    for (let end = sep.length; end > 0; end -= 1) {
      if (sep[end - 1] === "\n" && fullText.startsWith(turn, offset + end)) {
        return offset + end;
      }
    }
  }
  if (fullText.startsWith(turn, offset)) {
    return offset;
  }
  const inlineWhitespace = rest.match(/^[ \t]+/u)?.[0].length ?? 0;
  for (let end = inlineWhitespace; end > 0; end -= 1) {
    if (fullText.startsWith(turn, offset + end)) {
      return offset + end;
    }
  }
  return undefined;
}

function matchRetiredPrefix(fullText: string, turns: string[]): string | undefined {
  let offset = 0;
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i];
    if (!turn) {
      continue;
    }
    if (i > 0) {
      const nextOffset = matchSeparatorOffset(fullText, offset, turn);
      if (nextOffset === undefined) {
        return undefined;
      }
      offset = nextOffset;
    } else if (!fullText.startsWith(turn, offset)) {
      return undefined;
    }
    offset += turn.length;
  }
  const trailing = fullText.slice(offset);
  const trailingWs = trailing.match(/^\s+$/u) ?? trailing.match(/^[ \t]+(?=\r?\n|$)/u);
  if (trailingWs) {
    offset += trailingWs[0].length;
  }
  return fullText.slice(0, offset);
}

function findPartialRetiredSplit(
  sent: string,
  fullText: string,
  isReplace: boolean,
): { retired: string; surviving: string; survivingOffset: number } | undefined {
  let pos = sent.indexOf("\n");
  while (pos !== -1) {
    let nextStart = pos + 1;
    while (sent[nextStart] === "\n") {
      nextStart += 1;
    }
    const retired = sent.slice(0, pos).trimEnd();
    const surviving = sent.slice(nextStart);
    if (retired && surviving && fullText.startsWith(surviving)) {
      return { retired, surviving, survivingOffset: nextStart };
    }
    pos = sent.indexOf("\n", nextStart);
  }
  if (isReplace && fullText.length < sent.length && sent.endsWith(fullText)) {
    const splitIdx = sent.length - fullText.length;
    const retired = sent.slice(0, splitIdx).trimEnd();
    if (retired && !/[\p{L}\p{N}_]/u.test(sent[splitIdx - 1] ?? "")) {
      return { retired, surviving: fullText, survivingOffset: splitIdx };
    }
  }
  return undefined;
}

function findRetiredSubsequencePrefixLength(sent: string, fullText: string): number | undefined {
  if (sent.startsWith(fullText) && sent[fullText.length] === "\n") {
    return fullText.length;
  }
  const blocks = sent.split(/\n{2,}/u).filter(Boolean);
  const first = blocks[0];
  if (blocks.length < 2 || !first || !fullText.startsWith(first)) {
    return undefined;
  }
  let offset = first.length;
  let skipped = 0;
  let lastMatched = 0;
  for (let i = 1; i < blocks.length; i += 1) {
    const block = blocks[i];
    if (!block) {
      continue;
    }
    const nextOffset = matchSeparatorOffset(fullText, offset, block);
    if (nextOffset !== undefined) {
      offset = nextOffset + block.length;
      lastMatched = i;
    } else {
      skipped += 1;
    }
  }
  if (skipped === 0) {
    return undefined;
  }
  if (offset === fullText.length || lastMatched === blocks.length - 1) {
    return offset;
  }
  // Trailing blocks were retired; later text must start a new block, not extend a surviving one.
  return /^\s/u.test(fullText.slice(offset)) ? offset : undefined;
}

function rebaseToolBoundary(
  boundary: AcpPendingPrompt["textLengthBeforeTool"],
  offset: number,
): AcpPendingPrompt["textLengthBeforeTool"] {
  if (typeof boundary === "number") {
    return Math.max(0, boundary - offset);
  }
  if (boundary instanceof Promise) {
    return boundary.then((value) =>
      typeof value === "number"
        ? Math.max(0, value - offset)
        : typeof value === "string"
          ? value.slice(offset)
          : value,
    );
  }
  return boundary;
}

type ChatSendAck = {
  runId?: unknown;
  status?: unknown;
};

type AcpPendingPromptAdmission = {
  session: AcpSession;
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

export class AcpTranslatorPromptStream {
  private readonly pendingPrompts = new Map<string, AcpPendingPrompt>();
  private readonly pendingPromptAdmissions = new Map<string, AcpPendingPromptAdmission>();
  private readonly settlingPromptKeys = new Set<string>();
  private readonly messageSubscriptions = new Map<string, AcpSessionMessageSubscription>();
  private legacySubscriptions = new Map<string, number>();
  private readonly withLegacySubscriptionLock = createAsyncLock();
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
      (sessionKey, runId) => this.findPendingBySessionKey(sessionKey, runId),
      log,
    );
    this.disconnects = new AcpTranslatorDisconnects(
      gateway,
      this.pendingPrompts,
      (sessionId, runId) => this.getPendingPrompt(sessionId, runId),
      (pending, result, context) => this.settleRecoveredPrompt(pending, result, context),
      (pending, error, options) => this.rejectPendingPrompt(pending, error, options),
      (pending) => this.ensureMessageSubscription(pending.messageSubscription),
      (pending, runId) => void this.followSteerTarget(pending, runId),
      log,
    );
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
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
      const previous = pending.textLengthBeforeTool;
      const missingTools = new Map(pending.toolCalls);
      const readSnapshot = (resume: boolean) =>
        requestChatHistory<{ inFlightRun?: InFlightRunSnapshot }>(this.gateway, {
          sessionKey: pending.sessionKey,
          ...(resume ? { resumeToolEventsForRun: pending.idempotencyKey } : {}),
          limit: 1,
        });
      const snapshot = Promise.resolve(this.ensureMessageSubscription(pending.messageSubscription))
        .then(() => readSnapshot(true))
        .catch((err: unknown) => {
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
          if (!run || this.getPendingPrompt(pending.sessionId, run.runId) !== pending) {
            return;
          }
          for (const event of run.events ?? []) {
            const { phase, toolCallId, isError, result } = event.data;
            if (
              event.stream === "tool" &&
              this.getPendingPrompt(pending.sessionId, event.runId) === pending &&
              typeof toolCallId === "string" &&
              (phase === "start" ||
                (phase === "result" &&
                  pending.toolCalls?.has(toolCallId) &&
                  (typeof isError === "boolean" || result !== undefined)))
            ) {
              missingTools.delete(toolCallId);
              await this.agentEvents.handleAgentEvent(event);
            }
          }
          if (missingTools.size > 0) {
            await this.readCommittedReply(pending, undefined, missingTools);
          }
        })
        .catch((err: unknown) => this.log(`tool recovery failed: ${String(err)}`));
      pending.textLengthBeforeTool = snapshot
        .then(({ inFlightRun: run }) => {
          if (
            !sent ||
            !run ||
            this.getPendingPrompt(pending.sessionId, run.runId) !== pending ||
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
    for (const subscription of this.messageSubscriptions.values()) {
      void this.ensureMessageSubscription(subscription)?.catch((err: unknown) => {
        this.log(`sessions.messages.subscribe failed: ${String(err)}`);
      });
    }
  }

  handleGatewayDisconnect(reason: string): void {
    this.legacySubscriptions = new Map();
    for (const subscription of this.messageSubscriptions.values()) {
      subscription.ready = undefined;
      subscription.legacyRelease = undefined;
    }
    for (const pending of this.pendingPrompts.values()) {
      pending.messageSubscription.ready = undefined;
      pending.messageSubscription.legacyRelease = undefined;
    }
    this.disconnects.handleGatewayDisconnect(reason);
  }

  async handleGatewayEvent(evt: EventFrame): Promise<void> {
    if (evt.event === "chat.side_result") {
      const { sessionKey, runId, text, isError } = asRecord(evt.payload);
      if (
        typeof sessionKey !== "string" ||
        !sessionKey ||
        typeof runId !== "string" ||
        !runId ||
        typeof text !== "string"
      ) {
        return;
      }
      const pending = this.findPendingBySessionKey(sessionKey, runId);
      if (!pending || !this.claimPendingPrompt(pending)) {
        return;
      }
      void pending.confirmAcceptance?.();
      try {
        await this.sessionUpdates.emit({
          sessionId: pending.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: isError ? `[OpenClaw interruption] ${text}` : text },
          },
        });
        await this.finishPrompt(pending.sessionId, pending, "end_turn", { claimed: true });
      } catch (err) {
        await this.rejectPendingPrompt(
          pending,
          err instanceof Error ? err : new Error(String(err)),
          { claimed: true },
        );
      }
      return;
    }
    if (evt.event === "chat") {
      const payload = evt.payload as Record<string, unknown> | undefined;
      if (!payload) {
        return;
      }

      const sessionKey = payload.sessionKey as string | undefined;
      const state = payload.state as string | undefined;
      const runId = payload.runId as string | undefined;
      if (!sessionKey || !state) {
        return;
      }

      const pending = this.findPendingBySessionKey(sessionKey, runId);
      if (!pending || pending.replyRunId) {
        return;
      }

      if (runId && (state === "delta" || state === "final")) {
        void pending.confirmAcceptance?.();
      }
      if (state !== "delta" && pending.recoverToolResults) {
        await pending.recoverToolResults;
        if (this.getPendingPrompt(pending.sessionId, pending.idempotencyKey) !== pending) {
          return;
        }
      }
      const isReplace = state === "delta" && payload.replace === true;
      const messageData =
        state === "delta"
          ? mergeChatStreamMessage(pending.streamMessage, payload)
          : payload.message;
      if (isRecord(messageData) && (state === "delta" || state === "final")) {
        pending.streamMessage = messageData;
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
          if (!fullText) {
            if (isReplace && blockType === "text" && pending.sentText) {
              pending.bufferCleared = true;
            }
            continue;
          }
          let sent = pending[sentField] ?? "";
          if (state === "delta" && blockType === "text") {
            if (pending.retiredSentTexts?.length) {
              const turns = sent ? [...pending.retiredSentTexts, sent] : pending.retiredSentTexts;
              const matched = matchRetiredPrefix(fullText, turns);
              if (matched !== undefined) {
                pending.retiredSentTexts = undefined;
                pending.sentText = matched;
                pending.textLengthBeforeTool = undefined;
                pending.bufferCleared = false;
                sent = matched;
              }
            }
            if (sent && !pending.bufferCleared && !fullText.startsWith(sent)) {
              const subseqLen = findRetiredSubsequencePrefixLength(sent, fullText);
              if (subseqLen !== undefined) {
                const remainder = fullText.slice(subseqLen);
                if (!remainder) {
                  continue;
                }
                pending.sentText = `${sent}${remainder}`;
                pending.toolSinceText = false;
                pending.bufferCleared = false;
                await this.emitPromptChunk(pending, kind, remainder);
                if (this.getPendingPrompt(sessionId, pending.idempotencyKey) !== pending) {
                  return;
                }
                continue;
              }
            }
            if (
              pending.toolSinceText &&
              sent &&
              (pending.bufferCleared || !fullText.startsWith(sent))
            ) {
              const partial = !pending.bufferCleared
                ? findPartialRetiredSplit(sent, fullText, isReplace)
                : undefined;
              if (partial) {
                (pending.retiredSentTexts ??= []).push(partial.retired);
                pending.sentText = partial.surviving;
                pending.textLengthBeforeTool = rebaseToolBoundary(
                  pending.textLengthBeforeTool,
                  partial.survivingOffset,
                );
                sent = partial.surviving;
              } else {
                this.retireSentText(pending);
                sent = "";
              }
            }
          }
          if (
            state === "final" &&
            blockType === "text" &&
            (Boolean(pending.retiredSentTexts?.length) || !fullText.startsWith(sent))
          ) {
            sent = await this.resolveSentReplyText(pending, fullText);
            if (this.getPendingPrompt(sessionId, pending.idempotencyKey) !== pending) {
              return;
            }
          }
          if (fullText.length <= sent.length || !fullText.startsWith(sent)) {
            continue;
          }
          pending[sentField] = fullText;
          if (blockType === "text") {
            pending.toolSinceText = false;
            pending.bufferCleared = false;
            if (state === "final") {
              pending.retiredSentTexts = undefined;
            }
          }
          await this.emitPromptChunk(pending, kind, fullText.slice(sent.length));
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
        const stopReason: StopReason = atTokenLimit ? "max_tokens" : "end_turn";
        if (payload.message === undefined) {
          const disconnectContext = pending.disconnectContext;
          const { steerTargetRunId, unavailable } = await this.emitCommittedReplyRemainder(pending);
          if (this.getPendingPrompt(pending.sessionId, pending.idempotencyKey) !== pending) {
            return;
          }
          if (steerTargetRunId) {
            void this.followSteerTarget(pending, steerTargetRunId);
            return;
          }
          if (unavailable) {
            if (pending.disconnectContext && pending.disconnectContext !== disconnectContext) {
              return;
            }
            await this.finishPrompt(pending.sessionId, pending, stopReason, {
              interruption: `Full reply recovery unavailable (${unavailable}). Check the session history.`,
            });
            return;
          }
        }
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
        if (!this.ownsPromptAdmission(admission)) {
          return { stopReason: "cancelled" };
        }
      }
      if (admission.previous) {
        await Promise.race([admission.previous.settled.promise, admission.closure.promise]);
        if (!this.ownsPromptAdmission(admission)) {
          return { stopReason: "cancelled" };
        }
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
      const subscription = this.subscribeSessionMessages(
        session.sessionId,
        session.sessionKey,
        session,
      );
      const messageSubscription =
        subscription instanceof Promise
          ? await Promise.race([subscription, admission.closure.promise])
          : subscription;
      if (
        !messageSubscription ||
        !this.ownsPromptAdmission(admission) ||
        messageSubscription.key !== session.sessionKey
      ) {
        return { stopReason: "cancelled" };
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
            pending.sendAccepted = true;
            pending.confirmAcceptance = undefined;
            return this.sessionUpdates.recordUserPrompt(pending, runId, params.prompt);
          },
          messageSubscription,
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
            await pending.confirmAcceptance?.();
            if (status === "ok") {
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

  subscribeSessionMessages(
    sessionId: string,
    key: string,
    owner?: AcpSession,
  ): AcpSessionMessageSubscription | Promise<AcpSessionMessageSubscription> {
    const current = this.messageSubscriptions.get(sessionId);
    if (current?.key === key) {
      return this.ensureMessageSubscription(current)?.then(() => current) ?? current;
    }
    const subscription = { key, subscriptionId: `acp:${randomUUID()}` };
    return Promise.resolve(this.ensureMessageSubscription(subscription)).then(() => {
      if (
        owner &&
        (this.sessionStore.getSession(sessionId) !== owner || owner.sessionKey !== key)
      ) {
        void this.unsubscribeSessionMessages(subscription);
        return subscription;
      }
      const previous = this.messageSubscriptions.get(sessionId);
      this.messageSubscriptions.set(sessionId, subscription);
      if (previous && this.pendingPrompts.get(sessionId)?.messageSubscription !== previous) {
        void this.unsubscribeSessionMessages(previous);
      }
      return subscription;
    });
  }

  private ensureMessageSubscription(subscription: AcpSessionMessageSubscription) {
    if (subscription.ready) {
      return subscription.ready === true ? undefined : subscription.ready;
    }
    const { key, subscriptionId } = subscription;
    const legacySubscriptions = this.legacySubscriptions;
    const ready = this.gateway
      .request<void>("sessions.messages.subscribe", { key, subscriptionId })
      .catch(async (err: unknown) => {
        if (
          !(err instanceof GatewayClientRequestError) ||
          err.gatewayCode !== "INVALID_REQUEST" ||
          legacySubscriptions !== this.legacySubscriptions
        ) {
          throw err;
        }
        if (err.message === "unknown method: sessions.messages.subscribe") {
          subscription.legacyRelease = false;
          return;
        }
        if (err.message.includes("unexpected property 'subscriptionId'")) {
          await this.withLegacySubscriptionLock(async () => {
            if (legacySubscriptions !== this.legacySubscriptions) {
              throw err;
            }
            const target = await this.gateway.request<{ key: string; agentId?: string }>(
              "sessions.messages.subscribe",
              { key },
            );
            if (legacySubscriptions !== this.legacySubscriptions) {
              throw err;
            }
            const { key: canonicalKey, agentId } = target;
            const address = JSON.stringify([canonicalKey, agentId]);
            legacySubscriptions.set(address, (legacySubscriptions.get(address) ?? 0) + 1);
            subscription.legacyRelease = () =>
              this.withLegacySubscriptionLock(async () => {
                if (legacySubscriptions !== this.legacySubscriptions) {
                  return;
                }
                const owners = legacySubscriptions.get(address) ?? 0;
                if (owners > 1) {
                  legacySubscriptions.set(address, owners - 1);
                } else if (owners === 1) {
                  legacySubscriptions.delete(address);
                  await this.gateway.request("sessions.messages.unsubscribe", {
                    key: canonicalKey,
                    ...(agentId ? { agentId } : {}),
                  });
                }
              });
          });
          return;
        }
        throw err;
      })
      .then(
        () => {
          if (subscription.ready === ready) {
            subscription.ready = true;
          }
        },
        (err: unknown) => {
          if (subscription.ready === ready) {
            subscription.ready = undefined;
          }
          throw err;
        },
      );
    subscription.ready = ready;
    return ready;
  }

  async releaseSessionMessages(sessionId: string): Promise<void> {
    const subscription = this.messageSubscriptions.get(sessionId);
    if (!subscription) {
      return;
    }
    this.messageSubscriptions.delete(sessionId);
    if (this.pendingPrompts.get(sessionId)?.messageSubscription !== subscription) {
      await this.unsubscribeSessionMessages(subscription);
    }
  }

  private async unsubscribeSessionMessages(subscription: AcpSessionMessageSubscription) {
    if (!subscription.ready) {
      return;
    }
    const { key, subscriptionId } = subscription;
    try {
      await subscription.ready;
      const legacyRelease = subscription.legacyRelease;
      if (legacyRelease === undefined) {
        await this.gateway.request("sessions.messages.unsubscribe", { key, subscriptionId });
      } else if (legacyRelease) {
        subscription.legacyRelease = false;
        await legacyRelease();
      }
    } catch (err) {
      this.log(`sessions.messages.unsubscribe failed: ${String(err)}`);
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

    const activePrompt = pending?.idempotencyKey === scopedRunId ? pending : undefined;
    this.sessionStore.cancelActiveRun(session.sessionId, scopedRunId);
    if (activePrompt && this.claimPendingPrompt(activePrompt)) {
      activePrompt.resolve({ stopReason: "cancelled" });
    }

    await this.disconnects.abortGatewayRun(
      activePrompt?.sessionKey ?? session.sessionKey,
      scopedRunId,
      abortTimeoutMs,
    );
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

  private claimPendingPrompt(pending: AcpPendingPrompt): boolean {
    if (this.getPendingPrompt(pending.sessionId, pending.idempotencyKey) !== pending) {
      return false;
    }
    this.agentEvents.clearApprovalRelaysForPrompt(pending.sessionId, pending.idempotencyKey);
    this.pendingPrompts.delete(pending.sessionId);
    if (this.messageSubscriptions.get(pending.sessionId) !== pending.messageSubscription) {
      void this.unsubscribeSessionMessages(pending.messageSubscription);
    }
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

  private retireSentText(pending: AcpPendingPrompt): void {
    if (pending.sentText) {
      (pending.retiredSentTexts ??= []).push(pending.sentText);
      pending.sentText = "";
    }
    pending.textLengthBeforeTool = undefined;
    pending.toolSinceText = false;
    pending.bufferCleared = false;
  }

  private async resolveSentReplyText(pending: AcpPendingPrompt, fullText: string | undefined) {
    const sent = pending.sentText ?? "";
    const retired = pending.retiredSentTexts;
    const combinedTurns = retired?.length ? (sent ? [...retired, sent] : retired) : undefined;
    if (combinedTurns && fullText) {
      const matched = matchRetiredPrefix(fullText, combinedTurns);
      if (matched !== undefined) {
        return matched;
      }
      if (sent && fullText.startsWith(sent)) {
        return sent;
      }
    }
    if (!fullText || (!combinedTurns && fullText.startsWith(sent))) {
      return combinedTurns ? combinedTurns.join("\n\n") : sent;
    }
    let boundary = pending.textLengthBeforeTool;
    if (boundary instanceof Promise) {
      const recovered = await boundary;
      if (typeof recovered === "string") {
        const count = Math.min(recovered.length, sent.length);
        boundary = sent.startsWith(recovered.slice(0, count)) ? count : undefined;
      } else {
        boundary = recovered;
      }
    }
    if (boundary !== undefined && boundary <= sent.length) {
      return sent.slice(boundary).replace(/^\n{1,2}/u, "");
    }
    return combinedTurns ? combinedTurns.join("\n\n") : sent;
  }

  private async readCommittedReply(
    pending: AcpPendingPrompt,
    result?: AcpAgentWaitResult,
    missingTools?: AcpPendingPrompt["toolCalls"],
  ) {
    const signal =
      this.sessionStore.getSession(pending.sessionId)?.abortController?.signal ??
      new AbortController().signal;
    type ToolEvent = {
      order: number;
      data: { phase: "start" | "result"; toolCallId: string } & Record<string, unknown>;
    };
    const starts = new Map<string, ToolEvent>();
    const results = new Map<string, ToolEvent>();
    let order = 0;
    const recoverUnseenTools = result !== undefined;
    const isPendingTool = (id: string) => {
      const tool = pending.toolCalls?.get(id);
      return tool !== undefined && (!missingTools || missingTools.get(id) === tool);
    };
    const recoverTools = recoverUnseenTools || Boolean(pending.toolCalls?.size);
    const noReply =
      result?.terminalReply?.disposition === "silent" ||
      result?.terminalReply?.disposition === "empty";
    const reply = await recoverTerminalReply({
      runId: activeReplyRunId(pending),
      ...(pending.replyRunId ? { userTurnRunId: pending.idempotencyKey } : { followSteer: true }),
      scope: { sessionKey: pending.sessionKey },
      result: noReply && recoverTools ? { ...result, terminalReply: undefined } : result,
      request: (method, params, requestSignal) =>
        method === "chat.history"
          ? requestChatHistory(this.gateway, params, requestSignal)
          : this.gateway.request(method, params, { signal: requestSignal }),
      signal,
      onMessage: recoverTools
        ? (message) => {
            const blocks = message.role === "toolResult" ? [message] : message.content;
            for (const block of Array.isArray(blocks) ? blocks : []) {
              if (!isRecord(block)) {
                continue;
              }
              const id = block.toolCallId ?? block.tool_use_id ?? block.id;
              if (typeof id !== "string" || id.length === 0) {
                continue;
              }
              const type =
                typeof block.type === "string"
                  ? block.type.toLowerCase()
                  : message.role === "toolResult"
                    ? "toolresult"
                    : undefined;
              if (type === "toolcall" || type === "tool_use") {
                results.delete(id);
                starts.delete(id);
                if (
                  recoverUnseenTools &&
                  typeof block.name === "string" &&
                  !pending.seenToolCallIds?.has(id)
                ) {
                  starts.set(id, {
                    order: order++,
                    data: {
                      phase: "start",
                      toolCallId: id,
                      name: block.name,
                      args: isRecord(block.arguments)
                        ? block.arguments
                        : isRecord(block.input)
                          ? block.input
                          : undefined,
                    },
                  });
                }
              } else if (
                (type === "tool_result" || type === "toolresult") &&
                (starts.has(id) || isPendingTool(id))
              ) {
                const blockMetadata = asRecord(block["__openclaw"]);
                const omitted =
                  blockMetadata.truncated === true && blockMetadata.reason === "oversized";
                const content = omitted ? undefined : block.content;
                results.set(id, {
                  order: order++,
                  data: {
                    phase: "result",
                    toolCallId: id,
                    isError: block.is_error === true || block.isError === true,
                    outputTruncated: omitted || asRecord(message["__openclaw"]).truncated === true,
                    result:
                      type === "tool_result" && !Array.isArray(content)
                        ? content
                        : { content, details: block.details },
                  },
                });
              }
            }
          }
        : undefined,
    }).catch((): Awaited<ReturnType<typeof recoverTerminalReply>> => ({
      unavailable: "recovery-cancelled",
    }));
    if (!reply.unavailable || noReply) {
      const events = [...results.values()];
      if (!reply.unavailable) {
        for (const [id, start] of starts) {
          if (results.has(id)) {
            events.push(start);
          }
        }
      }
      for (const { data } of events.toSorted((a, b) => a.order - b.order)) {
        if (this.getPendingPrompt(pending.sessionId, pending.idempotencyKey) !== pending) {
          break;
        }
        const { phase, toolCallId } = data;
        if (
          phase === "start" ? pending.seenToolCallIds?.has(toolCallId) : !isPendingTool(toolCallId)
        ) {
          continue;
        }
        await this.agentEvents.handleAgentEvent({
          sessionKey: pending.sessionKey,
          runId: pending.idempotencyKey,
          stream: "tool",
          data,
        });
      }
    }
    return noReply ? { outputText: "" } : reply;
  }

  private async emitCommittedReplyRemainder(
    pending: AcpPendingPrompt,
  ): Promise<{ steerTargetRunId?: string; unavailable?: string }> {
    const reply = await this.readCommittedReply(pending);
    if (reply.steerTargetRunId || reply.unavailable === "history-request-failed") {
      return reply;
    }
    const fullText = reply.outputText?.trimEnd() ?? "";
    const sent = await this.resolveSentReplyText(pending, fullText);
    if (
      fullText.length <= sent.length ||
      !fullText.startsWith(sent) ||
      this.getPendingPrompt(pending.sessionId, pending.idempotencyKey) !== pending
    ) {
      return {};
    }
    pending.sentText = fullText;
    pending.retiredSentTexts = undefined;
    await this.emitPromptChunk(pending, "agent_message_chunk", fullText.slice(sent.length));
    return {};
  }

  private async followSteerTarget(pending: AcpPendingPrompt, runId: string): Promise<void> {
    pending.replyRunId = runId;
    pending.disconnectContext = undefined;
    const signal = this.sessionStore.getSession(pending.sessionId)?.abortController?.signal;
    try {
      let result: AcpAgentWaitResult;
      do {
        result = await this.gateway.request<AcpAgentWaitResult>(
          "agent.wait",
          { runId },
          { timeoutMs: null, signal },
        );
      } while (result.status === "timeout" && result.endedAt === undefined);
      if (this.getPendingPrompt(pending.sessionId, pending.idempotencyKey) === pending) {
        await this.settleRecoveredPrompt(pending, result);
      }
    } catch (err) {
      this.log(`steered run ${runId} wait failed: ${String(err)}`);
      if (!isGatewayCloseError(err) && !pending.disconnectContext && !signal?.aborted) {
        await this.finishPrompt(pending.sessionId, pending, "end_turn", {
          interruption: "Full reply recovery unavailable (wait-failed). Check the session history.",
        });
      }
    }
  }

  private async settleRecoveredPrompt(
    pending: AcpPendingPrompt,
    result: AcpAgentWaitResult,
    disconnectContext = pending.disconnectContext,
  ): Promise<void> {
    const { sessionId } = pending;
    const disposition = result.terminalReply?.disposition;
    const terminal = resolveAgentRunWaitTerminalFacts(result);
    const cancelled = terminal && classifyAgentRunTerminalOutcome(terminal) === "cancellation";
    if (disposition || cancelled) {
      void pending.confirmAcceptance?.();
    }
    if (pending.recoverToolResults) {
      await pending.recoverToolResults;
      if (this.getPendingPrompt(sessionId, pending.idempotencyKey) !== pending) {
        return;
      }
    }
    const reply = await this.readCommittedReply(pending, result);
    if (reply.steerTargetRunId) {
      void this.followSteerTarget(pending, reply.steerTargetRunId);
      return;
    }
    if (result.status === "timeout" && (disposition === "empty" || disposition === "silent")) {
      return this.finishPrompt(sessionId, pending, "cancelled", {
        interruption: result.error?.trim() || "The run timed out before replying.",
      });
    }
    if (
      reply.unavailable === "history-request-failed" &&
      pending.disconnectContext &&
      pending.disconnectContext !== disconnectContext
    ) {
      return;
    }
    const sentText = await this.resolveSentReplyText(pending, reply.outputText);
    if (!this.claimPendingPrompt(pending)) {
      return;
    }
    const outputText = reply.outputText;
    if (outputText !== undefined) {
      void pending.confirmAcceptance?.();
    }
    const unavailable =
      reply.unavailable ??
      (disposition !== "silent" && outputText?.startsWith(sentText) === false
        ? "reply-rewritten"
        : undefined);
    if (unavailable && !(cancelled && !disposition && unavailable === "reply-not-found")) {
      const message = `Full reply recovery unavailable (${unavailable}). Check the session history.`;
      await this.emitInterruption(pending, message);
      await this.rejectPendingPrompt(pending, new Error(message), { claimed: true });
      return;
    }
    const recoveredText = outputText?.slice(sentText.length);
    const recording = recoveredText
      ? this.emitPromptChunk(pending, "agent_message_chunk", recoveredText, false)
      : undefined;
    const message = result.error?.trim() || (cancelled ? "" : "run failed");
    const showInterruption = cancelled
      ? message && message !== "aborted"
      : result.status === "error";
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

  private findPendingBySessionKey(
    sessionKey: string,
    runId?: string,
  ): AcpPendingPrompt | undefined {
    for (const pending of this.pendingPrompts.values()) {
      if (pending.sessionKey !== sessionKey) {
        continue;
      }
      if (runId && pending.idempotencyKey !== runId) {
        continue;
      }
      return pending;
    }
    if (runId) {
      for (const pending of this.pendingPrompts.values()) {
        if (pending.idempotencyKey !== runId) {
          continue;
        }
        if (pending.sessionKey === sessionKey) {
          return pending;
        }
        this.log(`session key reconciled: ${pending.sessionKey} -> ${sessionKey}`);
        pending.sessionKey = sessionKey;
        const session = this.sessionStore.getSession(pending.sessionId);
        if (session?.activeRunId === pending.idempotencyKey) {
          session.sessionKey = sessionKey;
        }
        return pending;
      }
    }
    return undefined;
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
