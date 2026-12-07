import type { AgentContext, SessionUpdate } from "@agentclientprotocol/sdk";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { GatewayClient } from "../gateway/client.js";
import { isApprovalStaleError } from "../infra/approval-errors.js";
import type { ExecApprovalRequest } from "../infra/exec-approvals-core.js";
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
import type { AcpPendingApprovalRelay, AcpPendingPrompt } from "./translator.prompt-state.js";
import type { AcpTranslatorSessionUpdates } from "./translator.session-updates.js";

export class AcpTranslatorAgentEvents {
  constructor(
    private readonly connection: Pick<AgentContext, "request">,
    private readonly gateway: GatewayClient,
    private readonly sessionUpdates: AcpTranslatorSessionUpdates,
    private readonly pendingPrompts: Map<string, AcpPendingPrompt>,
    private readonly approvalRelays: Map<string, AcpPendingApprovalRelay>,
    private readonly findPendingPromptsBySessionKey: (
      sessionKey: string,
      runId?: string,
    ) => AcpPendingPrompt[],
    private readonly log: (msg: string) => void,
  ) {}

  async handleAgentEvent(payload: unknown): Promise<void> {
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
    const pendingList = this.findPendingPromptsBySessionKey(sessionKey, runId);
    const [firstPending] = pendingList;
    if (!firstPending) {
      return;
    }
    if (pendingList.length === 1) {
      await this.handleAgentEventForPending(firstPending, payload, stream, runId, data, sessionKey);
      return;
    }
    const results = await Promise.allSettled(
      pendingList.map((pending) =>
        this.handleAgentEventForPending(pending, payload, stream, runId, data, sessionKey),
      ),
    );
    const rejected = results.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (rejected) {
      throw rejected.reason;
    }
  }

  async handleRecoveredToolEvent(pending: AcpPendingPrompt, payload: unknown): Promise<void> {
    if (!isRecord(payload)) {
      return;
    }
    const stream = typeof payload.stream === "string" ? payload.stream : undefined;
    const runId = typeof payload.runId === "string" ? payload.runId : undefined;
    const data = isRecord(payload.data) ? payload.data : undefined;
    const sessionKey = typeof payload.sessionKey === "string" ? payload.sessionKey : undefined;
    if (stream !== "tool" || !data || !sessionKey) {
      return;
    }
    await this.handleAgentEventForPending(pending, payload, stream, runId, data, sessionKey, true);
  }

  private async handleAgentEventForPending(
    pending: AcpPendingPrompt,
    payload: Record<string, unknown>,
    stream: string,
    runId: string | undefined,
    data: Record<string, unknown>,
    sessionKey: string,
    skipRecoveryWait = false,
  ): Promise<void> {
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
        // One retired preview can contain several subsequently identified items.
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
      // A replacement socket can deliver an update before history restores its start.
      if (
        !skipRecoveryWait &&
        (phase === "result" || phase === "update") &&
        pending.recoverToolResults &&
        !pending.toolCalls?.has(toolCallId)
      ) {
        await pending.recoverToolResults;
        if (!this.findPendingPromptsBySessionKey(sessionKey, runId).includes(pending)) {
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

      if (phase === "start") {
        pending.preamblePreview = undefined;
        pending.sentPreambles?.delete("");
        pending.toolCalls ??= new Map();
        if (pending.toolCalls.has(toolCallId)) {
          return;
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
        update = {
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: phase === "update" ? "in_progress" : data.isError ? "failed" : "completed",
          rawOutput: result,
          content: extractToolCallContent(result),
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
      this.approvalRelays.delete(approvalId);
      if (relay.state === "active") {
        void this.resolveGatewayApproval(approvalId, "deny");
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

  private selectUniqueApprovalOwner(matches: AcpPendingPrompt[]): AcpPendingPrompt | undefined {
    const [firstMatch] = matches;
    if (!firstMatch) {
      return undefined;
    }
    if (matches.length === 1) {
      return firstMatch;
    }
    const sharedRunId = firstMatch.replyRunId ?? firstMatch.idempotencyKey;
    if (matches.some((pending) => (pending.replyRunId ?? pending.idempotencyKey) !== sharedRunId)) {
      return undefined;
    }
    const primaryOwners = matches.filter(
      (pending) => !pending.replyRunId && pending.idempotencyKey === sharedRunId,
    );
    return primaryOwners.length === 1 ? primaryOwners[0] : undefined;
  }

  private findPendingForApproval(params: {
    sessionKey: string;
    runId?: string;
    approvalEvent: GatewayExecApprovalEvent;
  }): AcpPendingPrompt | undefined {
    if (params.runId) {
      return this.selectUniqueApprovalOwner(
        this.findPendingPromptsBySessionKey(params.sessionKey, params.runId),
      );
    }
    const { runId, toolCallId } = params.approvalEvent;
    const matches: AcpPendingPrompt[] = [];
    for (const pending of this.pendingPrompts.values()) {
      if (
        pending.sessionKey !== params.sessionKey ||
        (runId
          ? (pending.replyRunId ?? pending.idempotencyKey) !== runId
          : toolCallId && pending.toolCalls?.get(toolCallId)?.kind !== "execute")
      ) {
        continue;
      }
      matches.push(pending);
    }
    return this.selectUniqueApprovalOwner(matches);
  }

  private async runApprovalRelay(
    relay: AcpPendingApprovalRelay,
    approvalEvent: GatewayExecApprovalEvent,
  ): Promise<void> {
    let resolved = false;
    let decision: GatewayExecApprovalDecision | undefined;
    try {
      let details: GatewayExecApprovalDetails | undefined;
      try {
        details = await this.gateway.request<GatewayExecApprovalDetails>("exec.approval.get", {
          id: relay.approvalId,
        });
      } catch (err) {
        if (isApprovalStaleError(err)) {
          // The request settled after delivery. Do not ask the editor or send another decision.
          resolved = true;
          return;
        }
        this.log(`approval relay hydrate failed for ${relay.approvalId}: ${String(err)}`);
      }
      if (!this.isApprovalRelayActive(relay)) {
        resolved = await this.resolveGatewayApproval(relay.approvalId, "deny");
        return;
      }

      const request = buildAcpPermissionRequest({
        sessionId: relay.sessionId,
        event: approvalEvent,
        details,
      });
      try {
        const response = await this.connection.request("session/request_permission", request);
        decision = resolveGatewayDecisionFromPermissionOutcome(response, request.options);
      } catch (err) {
        this.log(`approval relay request failed for ${relay.approvalId}: ${String(err)}`);
      }

      const selectedDecision = this.isApprovalRelayActive(relay) && decision ? decision : "deny";
      resolved = await this.resolveGatewayApproval(relay.approvalId, selectedDecision);
    } finally {
      const current = this.approvalRelays.get(relay.approvalId);
      if (current === relay && current.state === "active") {
        if (resolved) {
          // Keep completed relays until prompt cleanup as replay/dedup sentinels.
          current.state = "completed";
        } else if (decision) {
          // Approval broadcasts have no catch-up replay. Retain the user's
          // decision until reconnect or a duplicate event can deliver it.
          current.pendingDecision = decision;
        } else {
          this.approvalRelays.delete(relay.approvalId);
        }
      }
    }
  }

  private async retryApprovalRelayDecision(relay: AcpPendingApprovalRelay): Promise<void> {
    const decision = relay.pendingDecision;
    // Prompt cleanup revokes relay ownership. A detached stored decision must
    // never race its cleanup denial at the Gateway authorization boundary.
    if (!decision || !this.isApprovalRelayActive(relay)) {
      return;
    }
    const resolved = await this.resolveGatewayApproval(relay.approvalId, decision);
    if (!resolved || !this.isApprovalRelayActive(relay)) {
      return;
    }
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
        // A snapshot can contain older requests from the same session. Only recover a bound run.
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
    approvalId: string,
    decision: GatewayExecApprovalDecision,
  ): Promise<boolean> {
    try {
      await this.gateway.request("exec.approval.resolve", {
        id: approvalId,
        decision,
      });
      return true;
    } catch (err) {
      this.log(`approval relay resolve failed for ${approvalId}: ${String(err)}`);
      return false;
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
