import { isDeepStrictEqual } from "node:util";
import type { AgentContext, SessionUpdate } from "@agentclientprotocol/sdk";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { mergeChatStreamMessage } from "../../packages/gateway-client/src/chat-stream-message.js";
import type { GatewayClient } from "../gateway/client.js";
import { isApprovalStaleError } from "../infra/approval-errors.js";
import {
  canReviewLogin,
  loginGrantForDecision,
  type ExecApprovalRequest,
} from "../infra/exec-approvals-core.js";
import {
  extractToolCallContent,
  extractToolCallLocations,
  formatToolTitle,
  inferToolKind,
} from "./event-mapper.js";
import {
  buildAcpPermissionRequest,
  parseGatewayExecApprovalEventData,
  parseGatewayExecApprovalRequestEventPayload,
  resolveGatewayDecisionFromPermissionOutcome,
  type GatewayExecApprovalDecision,
  type GatewayExecApprovalDetails,
  type GatewayExecApprovalEvent,
} from "./permission-relay.js";
import {
  cumulativeSentText,
  type AcpPendingApprovalRelay,
  type AcpPendingPrompt,
} from "./translator.prompt-state.js";
import type { AcpTranslatorSessionUpdates } from "./translator.session-updates.js";

function matchesApprovalPrompt(
  pending: AcpPendingPrompt | undefined,
  sessionKey: string | null | undefined,
  runId: string | null | undefined,
) {
  return (
    pending && pending.sessionKey === sessionKey && (!runId || pending.idempotencyKey === runId)
  );
}

export class AcpTranslatorAgentEvents {
  constructor(
    private readonly connection: Pick<AgentContext, "request">,
    private readonly gateway: GatewayClient,
    private readonly sessionUpdates: AcpTranslatorSessionUpdates,
    private readonly pendingPrompts: Map<string, AcpPendingPrompt>,
    private readonly approvalRelays: Map<string, AcpPendingApprovalRelay>,
    private readonly findPendingBySessionKey: (
      sessionKey: string,
      runId?: string,
    ) => AcpPendingPrompt | undefined,
    private readonly log: (msg: string) => void,
  ) {}

  async handleAgentEvent(payload: unknown, source: "live" | "history"): Promise<void> {
    if (!isRecord(payload)) {
      return;
    }
    const stream = payload.stream as string | undefined;
    const runId = payload.runId as string | undefined;
    const data = payload.data as Record<string, unknown> | undefined;
    const sessionKey = payload.sessionKey as string | undefined;
    if (!stream || !data || !sessionKey) {
      return;
    }

    if (stream === "approval") {
      const approvalEvent = parseGatewayExecApprovalEventData(data);
      if (approvalEvent) {
        this.startApprovalRelay({ sessionKey, runId, approvalEvent });
      }
      return;
    }

    if (stream !== "tool" && (stream !== "item" || data.kind !== "preamble")) {
      return;
    }
    const pending = this.findPendingBySessionKey(sessionKey, runId);
    if (!pending) {
      return;
    }

    let update: SessionUpdate;
    if (stream === "item") {
      const text = typeof data.progressText === "string" ? data.progressText.trimEnd() : "";
      if (!text) {
        return;
      }
      const projection = payload.preamble;
      if (
        !isRecord(projection) ||
        (projection.retainedText !== undefined && typeof projection.retainedText !== "string")
      ) {
        return;
      }
      const itemId = normalizeOptionalString(data.itemId) ?? "";
      const preambles = (pending.sentPreambles ??= new Map());
      const isNewPreamble = !preambles.has(itemId);
      let sent = preambles.get(itemId) ?? "";
      const previous = pending.preamblePreview;
      const baseline = previous?.itemId === itemId ? previous.text : sent;
      if (!isNewPreamble && !text.startsWith(baseline)) {
        return;
      }
      let preceding = "";
      if (isNewPreamble && previous) {
        sent = previous.sent.slice(previous.text.length).replace(/^\n+/, "");
        preambles.set(previous.itemId, previous.text);
        pending.preamblePreview = undefined;
      }
      if (isNewPreamble && projection.retainedText !== undefined) {
        sent = "";
        const retained = projection.retainedText.trimEnd();
        const answer = pending.sentText ?? "";
        if (answer.startsWith(retained)) {
          const preview = answer.slice(retained.length).replace(/^\n+/, "");
          if (text.startsWith(preview) || preview.startsWith(text)) {
            sent = preview;
          }
        }
        preceding = retained.startsWith(answer) ? retained.slice(answer.length) : "";
        pending.sentText = retained;
        if (
          pending.liveTextInterval &&
          !retained.startsWith(pending.liveTextInterval.retainedPrefix)
        ) {
          pending.liveTextInterval = undefined;
        }
        pending.retainedTextAfterReset = undefined;
        pending.streamMessage = mergeChatStreamMessage(pending.streamMessage, {
          deltaText: retained,
          replace: true,
        });
      }
      const delta = sent.startsWith(text)
        ? ""
        : text.startsWith(sent)
          ? text.slice(sent.length)
          : text;
      preambles.set(itemId, sent.startsWith(text) ? sent : text);
      if (sent.startsWith(text) && sent.length > text.length) {
        pending.preamblePreview = { itemId, text, sent };
      } else if (pending.preamblePreview?.itemId === itemId) {
        pending.preamblePreview = undefined;
      }
      if (!preceding && !delta) {
        if (isNewPreamble) {
          pending.preambleNeedsSeparator = true;
        }
        return;
      }
      const separator =
        isNewPreamble && !sent && pending.preambleNeedsSeparator && !delta.startsWith("\n")
          ? "\n"
          : "";
      pending.preambleNeedsSeparator = true;
      update = {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: preceding && delta ? `${preceding}\n\n${delta}` : separator + preceding + delta,
        },
      };
    } else {
      const phase = data.phase as string | undefined;
      const name = data.name as string | undefined;
      const toolCallId = data.toolCallId as string | undefined;
      if (!toolCallId) {
        return;
      }
      if (
        (phase === "result" || phase === "update") &&
        pending.recoverToolResults &&
        !pending.toolCalls?.has(toolCallId)
      ) {
        await pending.recoverToolResults;
        if (this.findPendingBySessionKey(sessionKey, runId) !== pending) {
          return;
        }
      }
      if ((phase === "start" || phase === "result") && typeof payload.seq === "number") {
        const seen = (pending.toolEventSeq ??= new Map());
        if (payload.seq <= (seen.get(toolCallId) ?? 0)) {
          return;
        }
        seen.set(toolCallId, payload.seq);
      }

      if (phase === "start" || phase === "result") {
        (pending.seenToolCallIds ??= new Set()).add(toolCallId);
      }

      if (phase === "start") {
        pending.preamblePreview = undefined;
        pending.sentPreambles?.delete("");
        pending.toolCalls ??= new Map();
        if (pending.toolCalls.has(toolCallId)) {
          return;
        }
        if (source === "live" && pending.retainedTextAfterReset !== undefined) {
          pending.liveTextInterval = {
            cumulativeBeforeTool: cumulativeSentText(pending),
            retainedPrefix: pending.retainedTextAfterReset,
          };
          pending.sentText = pending.retainedTextAfterReset;
          pending.retainedTextAfterReset = undefined;
        }
        if (typeof data.textLengthBeforeTool === "number") {
          pending.textLengthBeforeTool = data.textLengthBeforeTool;
        }
        const args = data.args as Record<string, unknown> | undefined;
        const title = formatToolTitle(name, args);
        const kind = inferToolKind(name);
        const locations = extractToolCallLocations(args);
        pending.toolCalls.set(toolCallId, {
          title,
          kind,
          locations,
        });
        update = {
          sessionUpdate: "tool_call",
          toolCallId,
          title,
          status: "in_progress",
          rawInput: args,
          kind,
          locations,
        };
      } else if (phase === "update" || phase === "result") {
        const toolState = pending.toolCalls?.get(toolCallId);
        const result = phase === "update" ? data.partialResult : data.result;
        if (phase === "result") {
          pending.toolCalls?.delete(toolCallId);
        }
        const content = extractToolCallContent(result);
        const outputTruncated = data.outputTruncated === true;
        update = {
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: phase === "update" ? "in_progress" : data.isError ? "failed" : "completed",
          rawOutput: outputTruncated ? undefined : result,
          content: outputTruncated
            ? [
                ...(content ?? []),
                {
                  type: "content",
                  content: { type: "text", text: "The full output is unavailable." },
                },
              ]
            : content,
          locations: extractToolCallLocations(toolState?.locations, result),
        };
      } else {
        return;
      }
      pending.preambleNeedsSeparator = false;
    }
    if (runId) {
      void pending.confirmAcceptance?.();
    }
    await this.sessionUpdates.emit({
      sessionId: pending.sessionId,
      sessionKey: pending.sessionKey,
      ...(pending.ledgerSessionId ? { ledgerSessionId: pending.ledgerSessionId } : {}),
      runId: pending.idempotencyKey,
      record: true,
      update,
    });
  }

  handleExecApprovalRequest(payload: unknown): void {
    if (!isRecord(payload)) {
      return;
    }
    const approvalEvent = parseGatewayExecApprovalRequestEventPayload(payload);
    if (!approvalEvent) {
      return;
    }
    const request = payload.request as Record<string, unknown> | undefined;
    const sessionKey = normalizeOptionalString(request?.sessionKey);
    if (!sessionKey) {
      return;
    }
    this.startApprovalRelay({ sessionKey, approvalEvent });
  }

  clearApprovalRelaysForPrompt(sessionId: string, runId: string): void {
    for (const [approvalId, relay] of this.approvalRelays) {
      if (relay.sessionId !== sessionId || relay.runId !== runId) {
        continue;
      }
      if (relay.state === "active") {
        relay.pendingDecision = "deny";
        relay.permissionRequest?.abort();
        void this.retryApprovalRelayDecision(relay);
      } else {
        this.approvalRelays.delete(approvalId);
      }
    }
  }

  private startApprovalRelay(params: {
    sessionKey: string;
    runId?: string;
    approvalEvent: GatewayExecApprovalEvent;
  }): void {
    const approvalEvent = params.approvalEvent;
    const existing = this.approvalRelays.get(approvalEvent.approvalId);
    if (existing) {
      void this.retryApprovalRelayDecision(existing);
      return;
    }

    const pending = this.findPendingForApproval(params);
    if (!pending) {
      return;
    }
    const pendingToolCall = approvalEvent.toolCallId
      ? pending.toolCalls?.get(approvalEvent.toolCallId)
      : undefined;
    const correlatedApprovalEvent =
      !approvalEvent.title && pendingToolCall?.kind === "execute"
        ? { ...approvalEvent, title: pendingToolCall.title }
        : approvalEvent;

    const relay: AcpPendingApprovalRelay = {
      approvalId: approvalEvent.approvalId,
      runId: pending.idempotencyKey,
      sessionId: pending.sessionId,
      state: "active",
    };
    this.approvalRelays.set(relay.approvalId, relay);
    void this.runApprovalRelay(relay, correlatedApprovalEvent);
  }

  private findPendingForApproval(params: {
    sessionKey: string;
    runId?: string;
    approvalEvent: GatewayExecApprovalEvent;
  }): AcpPendingPrompt | undefined {
    if (params.runId) {
      return this.findPendingBySessionKey(params.sessionKey, params.runId);
    }
    const { runId, toolCallId } = params.approvalEvent;
    let match: AcpPendingPrompt | undefined;
    for (const pending of this.pendingPrompts.values()) {
      if (
        !matchesApprovalPrompt(pending, params.sessionKey, runId) ||
        (!runId && toolCallId && pending.toolCalls?.get(toolCallId)?.kind !== "execute")
      ) {
        continue;
      }
      if (match) {
        return undefined;
      }
      match = pending;
    }
    return match;
  }

  private async runApprovalRelay(
    relay: AcpPendingApprovalRelay,
    approvalEvent: GatewayExecApprovalEvent,
  ): Promise<void> {
    let decision: GatewayExecApprovalDecision | undefined;
    try {
      let details: GatewayExecApprovalDetails | undefined;
      try {
        details = await this.gateway.request<GatewayExecApprovalDetails>("exec.approval.get", {
          id: relay.approvalId,
        });
      } catch (err) {
        if (isApprovalStaleError(err)) {
          this.completeApprovalRelay(relay);
          return;
        }
        this.log(`approval relay hydrate failed for ${relay.approvalId}: ${String(err)}`);
      }
      if (!this.isApprovalRelayActive(relay)) {
        return;
      }

      if (
        details?.loginOperation &&
        canReviewLogin(details, relay.approvalId) &&
        matchesApprovalPrompt(
          this.pendingPrompts.get(relay.sessionId),
          details.sessionKey,
          details.runId,
        ) &&
        (!approvalEvent.loginOperation || approvalEvent.loginOperation === details.loginOperation)
      ) {
        relay.review = { ...details };
      }
      const request = buildAcpPermissionRequest({
        review: relay.review,
        sessionId: relay.sessionId,
        event: approvalEvent,
        details,
      });
      relay.permissionRequest = new AbortController();
      try {
        const response = await this.connection.request("session/request_permission", request, {
          cancellationSignal: relay.permissionRequest.signal,
        });
        decision = resolveGatewayDecisionFromPermissionOutcome(response, request.options);
      } catch (err) {
        this.log(`approval relay request failed for ${relay.approvalId}: ${String(err)}`);
      }
    } finally {
      relay.permissionRequest = undefined;
    }
    if (this.isApprovalRelayActive(relay)) {
      relay.pendingDecision = decision ?? "deny";
      await this.retryApprovalRelayDecision(relay);
    }
  }

  private async retryApprovalRelayDecision(relay: AcpPendingApprovalRelay): Promise<void> {
    if (relay.resolving) {
      await relay.resolving;
    }
    const decision = relay.pendingDecision;
    const revoked = !this.isApprovalRelayActive(relay);
    if (!decision || relay.resolving || (revoked && decision !== "deny")) {
      return;
    }
    relay.resolving = this.resolveGatewayApproval(relay, decision);
    const terminal = await relay.resolving;
    relay.resolving = undefined;
    if (terminal) {
      this.completeApprovalRelay(relay);
    }
  }

  private completeApprovalRelay(relay: AcpPendingApprovalRelay): void {
    if (relay.state === "active" && !this.isApprovalRelayActive(relay)) {
      this.approvalRelays.delete(relay.approvalId);
    }
    relay.review = undefined;
    relay.pendingDecision = undefined;
    relay.state = "completed";
  }

  async recoverApprovalsOnReconnect(): Promise<void> {
    for (const relay of this.approvalRelays.values()) {
      await this.retryApprovalRelayDecision(relay);
    }
    if (!this.pendingPrompts.size) {
      return;
    }
    try {
      const pending = await this.gateway.request<ExecApprovalRequest[]>("exec.approval.list", {});
      for (const approval of pending) {
        if (
          normalizeOptionalString(approval.request.runId) &&
          !this.approvalRelays.has(approval.id)
        ) {
          this.handleExecApprovalRequest(approval);
        }
      }
    } catch (err) {
      this.log(`approval recovery failed: ${String(err)}`);
    }
  }

  private async resolveGatewayApproval(
    relay: AcpPendingApprovalRelay,
    decision: GatewayExecApprovalDecision,
  ): Promise<boolean> {
    const { approvalId } = relay;
    const review = decision !== "deny" ? relay.review : undefined;
    try {
      if (review) {
        const current = await this.gateway.request<GatewayExecApprovalDetails>(
          "exec.approval.get",
          { id: approvalId },
        );
        if (
          !this.isApprovalRelayActive(relay) ||
          !isDeepStrictEqual(review, current) ||
          !canReviewLogin(current, approvalId)
        ) {
          this.notifyUnconfirmedReview(relay);
          return relay.pendingDecision === decision;
        }
      }
      const loginGrant = review ? loginGrantForDecision(review.loginInput, decision) : undefined;
      await this.gateway.request("exec.approval.resolve", {
        id: approvalId,
        decision,
        ...(loginGrant ? { loginGrant } : {}),
      });
      return true;
    } catch (err) {
      this.log(`approval relay resolve failed for ${approvalId}: ${String(err)}`);
      if (!review) {
        return isApprovalStaleError(err);
      }
      if (err instanceof Error && err.message === "gateway not connected") {
        return false;
      }
      this.notifyUnconfirmedReview(relay);
      return true;
    }
  }

  private notifyUnconfirmedReview(relay: AcpPendingApprovalRelay) {
    if (this.isApprovalRelayActive(relay)) {
      void this.sessionUpdates.emit({
        sessionId: relay.sessionId,
        waitForDelivery: false,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: "Could not confirm the login decision. Check the current request in OpenClaw.",
          },
        },
      });
    }
  }

  private isApprovalRelayActive(relay: AcpPendingApprovalRelay): boolean {
    return (
      this.approvalRelays.get(relay.approvalId) === relay &&
      relay.state === "active" &&
      this.pendingPrompts.get(relay.sessionId)?.idempotencyKey === relay.runId
    );
  }
}
