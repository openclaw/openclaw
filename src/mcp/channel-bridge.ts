import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { McpServer } from "@modelcontextprotocol/server";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalLowercaseString,
} from "@openclaw/normalization-core/string-coerce";
import {
  GatewayClientRequestError,
  GatewayClientRequestTimeoutError,
} from "../../packages/gateway-client/src/request-error.js";
import {
  DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS,
  addSafeTimeoutDelayGraceMs,
  resolveConnectChallengeTimeoutMs,
} from "../../packages/gateway-client/src/timeouts.js";
import type { EventFrame } from "../../packages/gateway-protocol/src/index.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { GatewayClient } from "../gateway/client.js";
import { summarizeApprovalScope } from "../infra/approval-scope.js";
import type { ChannelApprovalKind } from "../infra/approval-types.js";
import {
  canReviewLogin,
  displayLoginWarning,
  LOGIN_STARTUP_WARNING,
  type ExecApprovalLookup,
} from "../infra/exec-approvals-core.js";
import { extractFirstTextBlock } from "../shared/chat-message-content.js";
import { createDeferredCore } from "../shared/deferred.js";
import { VERSION } from "../version.js";
import type {
  ApprovalDecision,
  ChatHistoryResult,
  ClaudeChannelMode,
  ConversationDescriptor,
  EventCursorGap,
  EventPollResult,
  EventWaitResult,
  PendingApproval,
  QueueEvent,
  SessionDescribeResult,
  SessionListResult,
  SessionMessagePayload,
  WaitFilter,
} from "./channel-shared.js";
import { matchEventFilter, toConversation, toText } from "./channel-shared.js";

type PendingWaiter = {
  filter: WaitFilter;
  settle: (event: QueueEvent | null) => void;
};

function loginApprovalReference(
  loginOperation: unknown,
  request?: { sessionKey?: unknown; runId?: unknown },
) {
  return {
    loginOperation,
    sessionKey: request?.sessionKey ?? undefined,
    runId: request?.runId ?? undefined,
  };
}

const LOGIN_DECISION_STATUS = {
  checking: "Checking this login approval. Wait for the result.",
  submitted: "Decision already submitted. Check its status in OpenClaw.",
};

type PendingApprovalEntry = {
  approval: PendingApproval;
  review?: ExecApprovalLookup | keyof typeof LOGIN_DECISION_STATUS;
  trackedAtMs: number;
};

type ServerNotification = {
  method: string;
  params?: Record<string, unknown>;
};

type NotificationDeliveryOutcome = "delivered" | "unavailable" | "failed";

const CLAUDE_PERMISSION_REPLY_RE = /^(yes|no)\s+([a-km-z]{5})$/i;
const QUEUE_LIMIT = 1_000;
const PENDING_CLAUDE_PERMISSION_TTL_MS = 60 * 60 * 1_000;
const PENDING_APPROVAL_DEFAULT_TTL_MS = 30 * 60 * 1_000;
const PENDING_SWEEP_INTERVAL_MS = 5 * 60 * 1_000;
const GATEWAY_SUBSCRIPTION_REQUEST_TIMEOUT_MS = Math.max(
  DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS,
  180_000,
);
const GATEWAY_READY_TIMEOUT_GRACE_MS = 15_000;

/**
 * Bounded readiness wait: the connect challenge budget plus one subscription request budget.
 * A wedged endpoint keeps retrying the challenge, so without this deadline tool calls never fail;
 * deriving it from the same timeout owners keeps every supported startup budget intact.
 */
function resolveGatewayReadyTimeoutMs(configuredPreauthTimeoutMs?: number): number {
  const challengeMs = resolveConnectChallengeTimeoutMs(undefined, {
    configuredTimeoutMs: configuredPreauthTimeoutMs ?? null,
  });
  return addSafeTimeoutDelayGraceMs(
    challengeMs + GATEWAY_SUBSCRIPTION_REQUEST_TIMEOUT_MS,
    GATEWAY_READY_TIMEOUT_GRACE_MS,
  );
}

export class OpenClawChannelBridge {
  private gateway: GatewayClient | null = null;
  private readonly verbose: boolean;
  private readonly claudeChannelMode: ClaudeChannelMode;
  private readonly queue: QueueEvent[] = [];
  private readonly pendingWaiters = new Set<PendingWaiter>();
  private readonly pendingClaudePermissions = new Map<string, number>();
  private readonly pendingApprovals = new Map<string, PendingApprovalEntry>();
  private pendingSweepInterval: NodeJS.Timeout | null = null;
  private server: McpServer | null = null;
  private cursor = 0;
  private closed = false;
  private ready = false;
  private started = false;
  private retryingInitialConnect = false;
  private readonly readiness = createDeferredCore();
  private gatewayEndpoint = "the configured Gateway";
  private gatewayReadyTimeoutMs = resolveGatewayReadyTimeoutMs(undefined);

  constructor(
    private readonly cfg: OpenClawConfig,
    private readonly params: {
      gatewayUrl?: string;
      gatewayToken?: string;
      gatewayPassword?: string;
      claudeChannelMode: ClaudeChannelMode;
      verbose: boolean;
    },
  ) {
    this.verbose = params.verbose;
    this.claudeChannelMode = params.claudeChannelMode;
  }

  setServer(server: McpServer): void {
    this.server = server;
  }

  async start(): Promise<void> {
    if (this.started) {
      await this.readiness.promise;
      return;
    }
    this.started = true;
    const [
      { resolveGatewayClientBootstrap },
      { GatewayClient: GatewayClientCtor },
      { startGatewayClientWhenEventLoopReady },
      { APPROVALS_SCOPE, READ_SCOPE, WRITE_SCOPE },
      { GATEWAY_CLIENT_CAPS, GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES },
    ] = await Promise.all([
      import("../gateway/client-bootstrap.js"),
      import("../gateway/client.js"),
      import("../../packages/gateway-client/src/readiness.js"),
      import("../gateway/method-scopes.js"),
      import("../../packages/gateway-protocol/src/client-info.js"),
    ]);
    const bootstrap = await resolveGatewayClientBootstrap({
      config: this.cfg,
      gatewayUrl: this.params.gatewayUrl,
      explicitAuth: {
        token: this.params.gatewayToken,
        password: this.params.gatewayPassword,
      },
      env: process.env,
    });
    if (this.closed) {
      this.readiness.resolve();
      return;
    }

    this.gatewayEndpoint = bootstrap.url;
    this.gatewayReadyTimeoutMs = resolveGatewayReadyTimeoutMs(bootstrap.preauthHandshakeTimeoutMs);
    this.gateway = new GatewayClientCtor({
      url: bootstrap.url,
      deviceAuthScope: bootstrap.deviceAuthScope,
      ...(bootstrap.sshTunnel ? { sshTunnel: bootstrap.sshTunnel } : {}),
      token: bootstrap.auth.token,
      password: bootstrap.auth.password,
      preauthHandshakeTimeoutMs: bootstrap.preauthHandshakeTimeoutMs,
      tlsFingerprint: bootstrap.tlsFingerprint,
      clientName: GATEWAY_CLIENT_NAMES.CLI,
      clientDisplayName: "OpenClaw MCP",
      clientVersion: VERSION,
      mode: GATEWAY_CLIENT_MODES.CLI,
      caps: [GATEWAY_CLIENT_CAPS.APPROVALS, GATEWAY_CLIENT_CAPS.SESSION_SCOPED_EVENTS],
      scopes: [READ_SCOPE, WRITE_SCOPE, APPROVALS_SCOPE],
      requestTimeoutMs: GATEWAY_SUBSCRIPTION_REQUEST_TIMEOUT_MS,
      onEvent: (event) => {
        void this.dispatchGatewayEvent(event);
      },
      onHelloOk: () => {
        this.retryingInitialConnect = false;
        void this.handleHelloOk();
      },
      onConnectError: (error) => {
        if (shouldRetryInitialMcpGatewayConnect(error)) {
          this.retryingInitialConnect = true;
          return;
        }
        this.readiness.reject(error);
      },
      onClose: (code, reason) => {
        for (const [id, entry] of this.pendingApprovals) {
          if (entry.approval.request?.loginOperation && entry.review !== "submitted") {
            this.pendingApprovals.set(id, { ...entry, review: undefined });
          }
        }
        if (!this.ready && !this.closed && !this.retryingInitialConnect) {
          this.readiness.reject(new Error(`gateway closed before ready (${code}): ${reason}`));
        }
        this.retryingInitialConnect = false;
      },
    });
    const readiness = await startGatewayClientWhenEventLoopReady(this.gateway, {
      clientOptions: { preauthHandshakeTimeoutMs: bootstrap.preauthHandshakeTimeoutMs },
    });
    if (!readiness.ready) {
      this.readiness.reject(new Error("gateway event loop readiness timeout"));
    }
    await this.readiness.promise;
  }

  async waitUntilReady(): Promise<void> {
    await this.readiness.promise;
  }

  private async awaitReadyForToolCall(): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(this.gatewayReadyTimeoutError()), this.gatewayReadyTimeoutMs);
      timer.unref?.();
    });
    try {
      await Promise.race([this.waitUntilReady(), deadline]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  private gatewayReadyTimeoutError(): Error {
    return new Error(
      `Gateway did not complete its handshake with ${this.gatewayEndpoint} within ${Math.round(this.gatewayReadyTimeoutMs / 1000)}s. ` +
        "The endpoint accepted the connection but never answered, so tool calls cannot proceed. " +
        "Run `openclaw gateway status --deep --require-rpc` to inspect Gateway health.",
    );
  }

  /** Stop Gateway IO and release waiters so MCP shutdown cannot hang on pending polls. */
  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.readiness.resolve();
    if (this.pendingSweepInterval) {
      clearInterval(this.pendingSweepInterval);
      this.pendingSweepInterval = null;
    }
    this.pendingClaudePermissions.clear();
    this.pendingApprovals.clear();
    for (const waiter of this.pendingWaiters) {
      waiter.settle(null);
    }
    const gateway = this.gateway;
    this.gateway = null;
    await gateway?.stopAndWait();
  }

  async listConversations(params?: {
    limit?: number;
    search?: string;
    channel?: string;
    includeDerivedTitles?: boolean;
    includeLastMessage?: boolean;
  }): Promise<ConversationDescriptor[]> {
    await this.awaitReadyForToolCall();
    const requestedChannel = normalizeOptionalLowercaseString(params?.channel);
    const targetLimit = params?.limit ?? 50;
    const options = {
      limit: targetLimit,
      search: params?.search,
      includeDerivedTitles: params?.includeDerivedTitles ?? true,
      includeLastMessage: params?.includeLastMessage ?? true,
    };
    const conversations = new Map<string, ConversationDescriptor>();
    let offset = 0;
    while (conversations.size < targetLimit) {
      const { sessions, hasMore, nextOffset } = await this.requestGateway<SessionListResult>(
        "sessions.list",
        offset ? { ...options, limit: Math.max(targetLimit, 50), offset } : options,
      );
      if (!sessions?.length) {
        break;
      }
      for (const row of sessions) {
        const conversation = toConversation(row);
        if (!conversation || (requestedChannel && conversation.channel !== requestedChannel)) {
          continue;
        }
        conversations.set(conversation.sessionKey, conversation);
        if (conversations.size === targetLimit) {
          break;
        }
      }
      if (
        !hasMore ||
        typeof nextOffset !== "number" ||
        !Number.isSafeInteger(nextOffset) ||
        nextOffset <= offset
      ) {
        break;
      }
      offset = nextOffset;
    }
    return [...conversations.values()];
  }

  async getConversation(sessionKey: string): Promise<ConversationDescriptor | null> {
    const normalizedSessionKey = sessionKey.trim();
    if (!normalizedSessionKey) {
      return null;
    }
    await this.awaitReadyForToolCall();
    const response: SessionDescribeResult = await this.requestGateway("sessions.describe", {
      key: normalizedSessionKey,
      includeDerivedTitles: true,
      includeLastMessage: true,
    });
    return response.session ? toConversation(response.session) : null;
  }

  async readMessages(
    sessionKey: string,
    limit = 20,
  ): Promise<NonNullable<ChatHistoryResult["messages"]>> {
    await this.awaitReadyForToolCall();
    const response: ChatHistoryResult = await this.requestGateway("sessions.get", {
      key: sessionKey,
      limit,
    });
    return response.messages ?? [];
  }

  async readMessage(sessionKey: string, messageId: string) {
    await this.awaitReadyForToolCall();
    const result = await this.requestGateway("chat.message.get", {
      sessionKey,
      messageId,
    });
    return result.ok === true ? (result.message ?? null) : null;
  }

  async sendMessage(params: {
    sessionKey: string;
    text: string;
  }): Promise<Record<string, unknown>> {
    const conversation = await this.getConversation(params.sessionKey);
    if (!conversation) {
      throw new Error(`Conversation not found for session ${params.sessionKey}`);
    }
    return await this.requestGateway("send", {
      to: conversation.to,
      channel: conversation.channel,
      accountId: conversation.accountId,
      threadId: conversation.threadId == null ? undefined : String(conversation.threadId),
      message: params.text,
      sessionKey: conversation.sessionKey,
      idempotencyKey: randomUUID(),
    });
  }

  async listPendingApprovals(): Promise<PendingApproval[]> {
    this.sweepPendingExpired();
    const entries = [...this.pendingApprovals.values()].toSorted(
      (a, b) => (a.approval.createdAtMs ?? 0) - (b.approval.createdAtMs ?? 0),
    );
    return Promise.all(entries.map((entry) => this.describeApproval(entry)));
  }

  private async describeApproval(entry: PendingApprovalEntry): Promise<PendingApproval> {
    const { approval } = entry;
    const { id, request } = approval;
    if (approval.kind !== "exec" || !request?.loginOperation) {
      return approval;
    }
    if (typeof entry.review === "string") {
      return {
        ...approval,
        request: { allowedDecisions: ["deny"], warningText: LOGIN_DECISION_STATUS[entry.review] },
      };
    }
    let timedOut = false;
    const details = await this.requestGateway<ExecApprovalLookup>("exec.approval.get", {
      id,
    }).catch((error: unknown) => {
      timedOut = error instanceof GatewayClientRequestTimeoutError;
      return null;
    });
    if (
      !details ||
      this.pendingApprovals.get(id) !== entry ||
      !canReviewLogin(details, id) ||
      approval.expiresAtMs !== details.expiresAtMs ||
      !isDeepStrictEqual(request, loginApprovalReference(details.loginOperation, details))
    ) {
      if (!timedOut) {
        entry.review = undefined;
      }
      return {
        ...approval,
        request: {
          allowedDecisions: ["deny"],
          warningText: `${LOGIN_STARTUP_WARNING}\nReview the full request in OpenClaw to approve.`,
        },
      };
    }
    entry.review = { ...details };
    const offersAlways =
      Array.isArray(details.allowedDecisions) && details.allowedDecisions.includes("allow-always");
    return {
      ...approval,
      request: {
        ...details,
        command: details.commandText,
        scope: details.scope ? summarizeApprovalScope(details.scope, offersAlways) : null,
        warningText: displayLoginWarning(details.warningText ?? "", offersAlways),
        reviewedOperation: "dynamic-login",
      },
    };
  }

  async respondToApproval(params: {
    kind: ChannelApprovalKind;
    id: string;
    decision: ApprovalDecision;
    reviewedOperation?: "dynamic-login";
  }): Promise<Record<string, unknown>> {
    await this.awaitReadyForToolCall();
    const { id, kind, decision, reviewedOperation } = params;
    const entry = this.pendingApprovals.get(id);
    if (
      reviewedOperation ||
      (entry?.approval.kind === "exec" &&
        entry.approval.request?.loginOperation &&
        decision !== "deny")
    ) {
      const review = entry?.review;
      if (typeof review === "string") {
        throw new Error(LOGIN_DECISION_STATUS[review]);
      }
      if (
        kind !== "exec" ||
        entry?.approval.kind !== kind ||
        decision === "deny" ||
        reviewedOperation !== "dynamic-login" ||
        !review ||
        !Array.isArray(review.allowedDecisions) ||
        !review.allowedDecisions.includes(decision)
      ) {
        throw new Error(
          "Review the full request with permissions_list_open before approving login startup.",
        );
      }
      const pending: PendingApprovalEntry = { ...entry, review: "checking" };
      this.pendingApprovals.set(id, pending);
      const current = await this.requestGateway<ExecApprovalLookup>("exec.approval.get", {
        id,
      }).catch((error: unknown) => {
        pending.review = error instanceof GatewayClientRequestTimeoutError ? review : undefined;
        throw error;
      });
      if (
        this.pendingApprovals.get(id) !== pending ||
        !isDeepStrictEqual(current, review) ||
        !canReviewLogin(current, id)
      ) {
        pending.review = undefined;
        throw new Error(
          "Login approval changed or expired. Review the current request in OpenClaw.",
        );
      }
      pending.review = "submitted";
      try {
        return await this.requestGateway("exec.approval.resolve", {
          id,
          decision,
          reviewedOperation,
        });
      } catch (error) {
        if (
          error instanceof GatewayClientRequestError ||
          (error instanceof GatewayClientRequestTimeoutError && !error.requestSent)
        ) {
          pending.review = undefined;
        }
        throw error;
      }
    }
    return await this.requestGateway(
      kind === "exec" ? "exec.approval.resolve" : "plugin.approval.resolve",
      {
        id,
        decision,
      },
    );
  }

  pollEvents(filter: WaitFilter, limit = 20): EventPollResult {
    const events = this.queue.filter((event) => matchEventFilter(event, filter)).slice(0, limit);
    const gap = this.resolveCursorGap(filter.afterCursor);
    const nextCursor =
      events.at(-1)?.cursor ?? (gap ? gap.oldest_available_cursor - 1 : filter.afterCursor);
    return { events, nextCursor, ...(gap ? { gap } : {}) };
  }

  async waitForEvent(
    filter: WaitFilter,
    timeoutMs = 30_000,
    signal?: AbortSignal,
  ): Promise<EventWaitResult> {
    signal?.throwIfAborted();
    const existing = this.queue.find((event) => matchEventFilter(event, filter));
    const gap = this.resolveCursorGap(filter.afterCursor);
    if (existing || gap) {
      return { event: existing ?? null, ...(gap ? { gap } : {}) };
    }
    return await new Promise<EventWaitResult>((resolve) => {
      const onAbort = () => waiter.settle(null);
      const waiter: PendingWaiter = {
        filter,
        settle: (event) => {
          this.pendingWaiters.delete(waiter);
          clearTimeout(timeout);
          signal?.removeEventListener("abort", onAbort);
          const currentGap = this.resolveCursorGap(filter.afterCursor);
          resolve({ event, ...(currentGap ? { gap: currentGap } : {}) });
        },
      };
      const timeout = setTimeout(() => {
        waiter.settle(null);
      }, timeoutMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pendingWaiters.add(waiter);
    });
  }

  async handleClaudePermissionRequest(params: {
    requestId: string;
    toolName: string;
    description: string;
    inputPreview: string;
  }): Promise<void> {
    if (this.closed) {
      return;
    }
    this.pendingClaudePermissions.set(params.requestId, Date.now());
    this.ensurePendingSweeper();
    this.enqueue({
      cursor: ++this.cursor,
      type: "claude_permission_request",
      requestId: params.requestId,
      toolName: params.toolName,
      description: params.description,
      inputPreview: params.inputPreview,
    });
    if (this.verbose) {
      process.stderr.write(`openclaw mcp: pending Claude permission ${params.requestId}\n`);
    }
  }

  private async requestGateway<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown>,
  ): Promise<T> {
    if (!this.gateway) {
      throw new Error("Gateway client is not ready");
    }
    return await this.gateway.request<T>(method, params);
  }

  private async sendNotification(
    notification: ServerNotification,
  ): Promise<NotificationDeliveryOutcome> {
    if (!this.server || this.closed) {
      return "unavailable";
    }
    try {
      await this.server.server.notification(notification);
      return "delivered";
    } catch (error) {
      if (this.closed) {
        return "unavailable";
      }
      process.stderr.write(`openclaw mcp: notification ${notification.method} failed\n`);
      if (this.verbose) {
        process.stderr.write(
          `openclaw mcp: notification ${notification.method} error: ${String(error)}\n`,
        );
      }
      return "failed";
    }
  }

  private async handleHelloOk(): Promise<void> {
    try {
      // events_poll forwards every message, including custom-role bodies the roster omits by default.
      await this.requestGateway("sessions.subscribe", { includeMessageBodies: true });
      this.ready = true;
      this.readiness.resolve();
    } catch (error) {
      this.readiness.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private resolveCursorGap(afterCursor: number): EventCursorGap | undefined {
    const oldestAvailableCursor = this.queue[0]?.cursor;
    return oldestAvailableCursor !== undefined && afterCursor < oldestAvailableCursor - 1
      ? {
          requested_after_cursor: afterCursor,
          oldest_available_cursor: oldestAvailableCursor,
        }
      : undefined;
  }

  private enqueue(event: QueueEvent): void {
    this.queue.push(event);
    while (this.queue.length > QUEUE_LIMIT) {
      this.queue.shift();
    }
    for (const waiter of this.pendingWaiters) {
      const matches = matchEventFilter(event, waiter.filter);
      if (matches || this.resolveCursorGap(waiter.filter.afterCursor)) {
        waiter.settle(matches ? event : null);
      }
    }
  }

  private trackApproval(kind: ChannelApprovalKind, payload: Record<string, unknown>): void {
    if (this.closed) {
      return;
    }
    const id = toText(payload.id);
    if (!id) {
      return;
    }
    this.pendingApprovals.set(id, {
      approval: {
        kind,
        id,
        request:
          payload.request && typeof payload.request === "object"
            ? (payload.request as Record<string, unknown>)
            : undefined,
        createdAtMs: typeof payload.createdAtMs === "number" ? payload.createdAtMs : undefined,
        expiresAtMs: typeof payload.expiresAtMs === "number" ? payload.expiresAtMs : undefined,
      },
      trackedAtMs: Date.now(),
    });
    this.ensurePendingSweeper();
  }

  private ensurePendingSweeper(): void {
    if (this.pendingSweepInterval || this.closed) {
      return;
    }
    this.pendingSweepInterval = setInterval(() => {
      this.sweepPendingExpired();
    }, PENDING_SWEEP_INTERVAL_MS);
    this.pendingSweepInterval.unref();
  }

  private sweepPendingExpired(now: number = Date.now()): void {
    for (const [id, createdAtMs] of this.pendingClaudePermissions) {
      if (now - createdAtMs >= PENDING_CLAUDE_PERMISSION_TTL_MS) {
        this.pendingClaudePermissions.delete(id);
      }
    }
    for (const [id, entry] of this.pendingApprovals) {
      const expiry =
        entry.approval.expiresAtMs ?? entry.trackedAtMs + PENDING_APPROVAL_DEFAULT_TTL_MS;
      if (now >= expiry) {
        this.pendingApprovals.delete(id);
      }
    }
    if (
      this.pendingSweepInterval &&
      this.pendingClaudePermissions.size === 0 &&
      this.pendingApprovals.size === 0
    ) {
      clearInterval(this.pendingSweepInterval);
      this.pendingSweepInterval = null;
    }
  }

  private resolveTrackedApproval(payload: Record<string, unknown>): void {
    const id = toText(payload.id);
    if (id) {
      this.pendingApprovals.delete(id);
    }
  }

  private async dispatchGatewayEvent(event: EventFrame): Promise<void> {
    try {
      await this.handleGatewayEvent(event);
    } catch (error) {
      process.stderr.write(`openclaw mcp: gateway event ${event.event} failed\n`);
      if (this.verbose) {
        process.stderr.write(
          `openclaw mcp: gateway event ${event.event} error: ${String(error)}\n`,
        );
      }
    }
  }

  private async handleGatewayEvent(event: EventFrame): Promise<void> {
    switch (event.event) {
      case "session.message":
        await this.handleSessionMessageEvent(event.payload as SessionMessagePayload);
        return;
      case "exec.approval.requested":
      case "plugin.approval.requested": {
        const raw = (event.payload ?? {}) as Record<string, unknown>;
        const kind = event.event === "exec.approval.requested" ? "exec" : "plugin";
        const request = isRecord(raw.request) ? raw.request : undefined;
        const plan = isRecord(request?.systemRunPlan) ? request.systemRunPlan : undefined;
        const loginOperation = request?.loginOperation ?? plan?.loginOperation;
        const payload =
          kind === "exec" && loginOperation
            ? {
                id: raw.id,
                createdAtMs: raw.createdAtMs,
                expiresAtMs: raw.expiresAtMs,
                request: loginApprovalReference(loginOperation, request),
              }
            : raw;
        this.trackApproval(kind, payload);
        this.enqueue({
          cursor: ++this.cursor,
          type: kind === "exec" ? "exec_approval_requested" : "plugin_approval_requested",
          raw: payload,
        });
        return;
      }
      case "exec.approval.resolved":
      case "plugin.approval.resolved": {
        const raw = (event.payload ?? {}) as Record<string, unknown>;
        this.resolveTrackedApproval(raw);
        this.enqueue({
          cursor: ++this.cursor,
          type:
            event.event === "exec.approval.resolved"
              ? "exec_approval_resolved"
              : "plugin_approval_resolved",
          raw,
        });
      }
    }
  }

  private async handleSessionMessageEvent(payload: SessionMessagePayload): Promise<void> {
    const sessionKey = toText(payload.sessionKey);
    if (!sessionKey) {
      return;
    }
    const conversation =
      toConversation({
        key: sessionKey,
        lastChannel: payload.lastChannel,
        lastTo: payload.lastTo,
        lastAccountId: payload.lastAccountId,
        lastThreadId: payload.lastThreadId,
      }) ?? undefined;
    const role = toText(payload.message?.role);
    const text = extractFirstTextBlock(payload.message);
    const permissionMatch = text ? CLAUDE_PERMISSION_REPLY_RE.exec(text) : null;
    if (role === "user" && payload.senderIsOwner === true && permissionMatch) {
      const requestId = normalizeOptionalLowercaseString(permissionMatch[2]);
      if (requestId && this.pendingClaudePermissions.has(requestId)) {
        const delivery = await this.sendNotification({
          method: "notifications/claude/channel/permission",
          params: {
            request_id: requestId,
            behavior: normalizeLowercaseStringOrEmpty(permissionMatch[1]).startsWith("y")
              ? "allow"
              : "deny",
          },
        });
        if (delivery === "delivered") {
          this.pendingClaudePermissions.delete(requestId);
        }
        return;
      }
    }

    this.enqueue({
      cursor: ++this.cursor,
      type: "message",
      sessionKey,
      conversation,
      messageId: toText(payload.messageId),
      messageSeq: typeof payload.messageSeq === "number" ? payload.messageSeq : undefined,
      role,
      text,
      raw: payload,
    });

    if (this.claudeChannelMode === "off" || role !== "user" || !conversation) {
      return;
    }
    await this.sendNotification({
      method: "notifications/claude/channel",
      params: {
        content: text ?? "[non-text message]",
        meta: {
          session_key: sessionKey,
          channel: conversation.channel,
          to: conversation.to,
          account_id: conversation.accountId ?? "",
          thread_id: conversation.threadId == null ? "" : String(conversation.threadId),
          message_id: toText(payload.messageId) ?? "",
        },
      },
    });
  }
}

function shouldRetryInitialMcpGatewayConnect(error: Error): boolean {
  if (
    error.name === "GatewayClientRequestError" &&
    "retryable" in error &&
    typeof error.retryable === "boolean"
  ) {
    return error.retryable;
  }
  const message = error.message.toLowerCase();
  return (
    message.includes("gateway request timeout for connect") ||
    message.includes("gateway connect challenge timeout")
  );
}
