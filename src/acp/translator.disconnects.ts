import type { GatewayClient } from "../gateway/client.js";
import {
  activeReplyRunId,
  isTerminalAgentWaitResult,
  type AcpAgentWaitResult,
  type AcpDisconnectContext,
  type AcpPendingPrompt,
} from "./translator.prompt-state.js";

const ACP_GATEWAY_DISCONNECT_GRACE_MS = 5_000;

export function isGatewayCloseError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return message.startsWith("gateway closed (");
}

export class AcpTranslatorDisconnects {
  // An editor prompt can settle before its run-scoped Stop reaches the Gateway.
  private readonly undeliveredAborts = new Map<string, string>();
  private stopped = false;
  private disconnectTimer: NodeJS.Timeout | null = null;
  private activeDisconnectContext: AcpDisconnectContext | null = null;
  private disconnectGeneration = 0;

  constructor(
    private readonly gateway: GatewayClient,
    private readonly pendingPrompts: Map<string, AcpPendingPrompt>,
    private readonly getPendingPrompt: (
      sessionId: string,
      runId: string,
    ) => AcpPendingPrompt | undefined,
    private readonly settleRecoveredPrompt: (
      pending: AcpPendingPrompt,
      result: AcpAgentWaitResult,
      disconnectContext: AcpDisconnectContext,
    ) => Promise<void>,
    private readonly rejectPendingPrompt: (
      pending: AcpPendingPrompt,
      error: Error,
      options?: { recordDisconnectNotice?: boolean },
    ) => Promise<void>,
    private readonly onSteerHandoff: (pending: AcpPendingPrompt, steerTargetRunId: string) => void,
    private readonly log: (msg: string) => void,
  ) {}

  get activeContext(): AcpDisconnectContext | null {
    return this.activeDisconnectContext;
  }

  shutdown(): void {
    this.stopped = true;
    this.undeliveredAborts.clear();
    this.activeDisconnectContext = null;
    this.clearDisconnectTimer();
  }

  async abortGatewayRun(sessionKey: string, runId: string, abortTimeoutMs?: number) {
    const abortParams = { sessionKey, runId };
    try {
      await (abortTimeoutMs === undefined
        ? this.gateway.request("chat.abort", abortParams)
        : this.gateway.request("chat.abort", abortParams, { timeoutMs: abortTimeoutMs }));
    } catch (err) {
      if (
        !this.stopped &&
        (isGatewayCloseError(err) ||
          (err instanceof Error && err.message === "gateway not connected"))
      ) {
        this.undeliveredAborts.set(runId, sessionKey);
      }
      this.log(`cancel error: ${String(err)}`);
    }
  }

  handleGatewayReconnect(): void {
    for (const [runId, sessionKey] of this.undeliveredAborts) {
      this.undeliveredAborts.delete(runId);
      void this.abortGatewayRun(sessionKey, runId);
    }
    this.log("gateway reconnected");
    const disconnectContext = this.activeDisconnectContext;
    this.activeDisconnectContext = null;
    if (!disconnectContext) {
      return;
    }
    void this.reconcilePendingPrompts(disconnectContext, false);
  }

  handleGatewayDisconnect(reason: string): void {
    this.log(`gateway disconnected: ${reason}`);
    const disconnectContext = {
      generation: this.disconnectGeneration + 1,
      reason,
    };
    this.disconnectGeneration = disconnectContext.generation;
    this.activeDisconnectContext = disconnectContext;
    if (this.pendingPrompts.size === 0) {
      return;
    }
    for (const pending of this.pendingPrompts.values()) {
      pending.disconnectContext = disconnectContext;
      pending.subscriptionError = undefined;
    }
    this.armDisconnectTimer(disconnectContext);
  }

  armForActiveContext(): void {
    if (this.activeDisconnectContext && !this.disconnectTimer) {
      this.armDisconnectTimer(this.activeDisconnectContext);
    }
  }

  clearWhenIdle(): void {
    if (this.pendingPrompts.size === 0) {
      this.clearDisconnectTimer();
    }
  }

  private clearDisconnectTimer(): void {
    if (!this.disconnectTimer) {
      return;
    }
    clearTimeout(this.disconnectTimer);
    this.disconnectTimer = null;
  }

  private armDisconnectTimer(disconnectContext: AcpDisconnectContext): void {
    this.clearDisconnectTimer();
    this.disconnectTimer = setTimeout(() => {
      this.disconnectTimer = null;
      void this.reconcilePendingPrompts(disconnectContext, true);
    }, ACP_GATEWAY_DISCONNECT_GRACE_MS);
    this.disconnectTimer.unref?.();
  }

  private async expirePendingPrompt(
    pending: AcpPendingPrompt,
    disconnectContext: AcpDisconnectContext,
  ): Promise<void> {
    if (pending.disconnectContext !== disconnectContext) {
      return;
    }
    if (
      !pending.sendAccepted ||
      this.activeDisconnectContext?.generation === disconnectContext.generation
    ) {
      await this.rejectPendingPrompt(
        pending,
        new Error(`Gateway disconnected: ${disconnectContext.reason}`),
        { recordDisconnectNotice: true },
      );
    } else {
      pending.disconnectContext = undefined;
    }
  }

  private async reconcilePendingPrompts(
    disconnectContext: AcpDisconnectContext,
    deadlineExpired: boolean,
  ): Promise<void> {
    const observedDisconnectGeneration = disconnectContext.generation;
    const pendingEntries = [...this.pendingPrompts].filter(
      ([, pending]) => pending.disconnectContext === disconnectContext,
    );
    let keepDisconnectTimer = false;
    for (const [sessionId, pending] of pendingEntries) {
      if (
        this.disconnectGeneration !== observedDisconnectGeneration ||
        this.pendingPrompts.get(sessionId) !== pending
      ) {
        continue;
      }
      let subscriptionError: Error | undefined;
      if (!deadlineExpired && pending.restoreSubscription) {
        try {
          // Subscribe first: the snapshot then covers any final missed during setup.
          await pending.restoreSubscription();
        } catch (err) {
          if (this.disconnectGeneration !== observedDisconnectGeneration) {
            continue;
          }
          subscriptionError = err instanceof Error ? err : new Error(String(err));
        }
      }
      let result: AcpAgentWaitResult | undefined;
      for (let hop = 0; hop < 2; hop += 1) {
        const waitRunId = activeReplyRunId(pending);
        try {
          result = await this.gateway.request(
            "agent.wait",
            {
              runId: waitRunId,
              timeoutMs: 0,
            },
            { timeoutMs: null },
          );
        } catch (err) {
          this.log(`agent.wait reconcile failed for ${waitRunId}: ${String(err)}`);
          result = undefined;
          break;
        }
        const current = this.getPendingPrompt(sessionId, pending.idempotencyKey);
        if (!current) {
          break;
        }
        const steerTarget =
          result?.status === "ok" &&
          typeof result.steerTargetRunId === "string" &&
          result.steerTargetRunId.trim() &&
          result.steerTargetRunId.trim() !== waitRunId
            ? result.steerTargetRunId.trim()
            : undefined;
        if (steerTarget) {
          this.onSteerHandoff(current, steerTarget);
          continue;
        }
        break;
      }

      const currentPending = this.getPendingPrompt(sessionId, pending.idempotencyKey);
      if (!currentPending) {
        continue;
      }
      if (result?.status === "pending") {
        void currentPending.confirmAcceptance?.();
      }
      // Chat can finish before the same run publishes its reply. Give that reply
      // the existing grace window, then recover from committed history.
      if (isTerminalAgentWaitResult(result, deadlineExpired)) {
        await this.settleRecoveredPrompt(currentPending, result, disconnectContext);
        continue;
      }
      if (this.disconnectGeneration !== observedDisconnectGeneration) {
        continue;
      }
      // Publish the failure only after this probe found no terminal result. If the
      // deadline probe ran first, it already cleared the prompt's disconnect context.
      if (subscriptionError) {
        currentPending.subscriptionError = subscriptionError;
      }
      if (
        currentPending.subscriptionError &&
        (deadlineExpired || !currentPending.disconnectContext)
      ) {
        await this.rejectPendingPrompt(currentPending, currentPending.subscriptionError, {
          recordDisconnectNotice: true,
        });
        continue;
      }
      if (deadlineExpired) {
        await this.expirePendingPrompt(currentPending, disconnectContext);
        continue;
      }
      keepDisconnectTimer = true;
    }

    if (!keepDisconnectTimer && this.disconnectGeneration === observedDisconnectGeneration) {
      this.clearDisconnectTimer();
    }
  }
}
