import { isRestartEnabled } from "../config/commands.flags.js";
import { setRuntimeConfigAppliedHash } from "../config/config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveGatewayRestartDeferralTimeoutMs } from "../infra/restart-budget.js";
import {
  deferGatewayRestartUntilIdle,
  type GatewayRestartEmitter,
  type RestartDeferralHandle,
  setGatewayRestartPolicy,
} from "../infra/restart.js";
import { PluginInstanceUnavailableError } from "../plugins/plugin-instance-error.js";
import type { GatewayReloadPlan } from "./config-reload.js";
import type { createGatewayActiveWorkTracker } from "./server-reload-active-work.js";
import type {
  GatewayReloadHandlerParams,
  GatewayRestartRequestOptions,
  GatewayRestartTransactionResult,
  GatewayRestartTransactionState,
} from "./server-reload-contracts.js";

function hasPluginInstanceUnavailableError(error: unknown): boolean {
  const seen = new Set<unknown>();
  const stack: unknown[] = [error];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || seen.has(current)) {
      continue;
    }
    seen.add(current);
    if (current instanceof PluginInstanceUnavailableError) {
      return true;
    }
    if (current instanceof AggregateError) {
      stack.push(...current.errors);
    }
    if (current instanceof Error && "cause" in current) {
      stack.push(current.cause);
    }
  }
  return false;
}

type GatewayRestartOperation = {
  kind: "lifecycle" | "request";
  state: GatewayRestartTransactionState;
};

type GatewayRestartCoordinatorOptions = {
  params: Pick<
    GatewayReloadHandlerParams,
    "scheduler" | "assertRestartReady" | "logReload" | "requestRecoveryRestart"
  >;
  reloadSignal: AbortSignal;
  restartRecoveryAvailable: boolean;
  hasAcceptedRestart?: () => boolean;
} & Pick<
  ReturnType<typeof createGatewayActiveWorkTracker>,
  "getActiveCounts" | "formatActiveDetails" | "formatDeferredWorkStatus"
>;

class GatewayRestartTransaction {
  private stopped = false;
  private restartDeferral: RestartDeferralHandle | null = null;
  private operation: GatewayRestartOperation | undefined;
  private deferredHash: string | null = null;

  readonly hasOutstandingGatewayRestart = () =>
    !this.stopped &&
    (this.operation?.kind === "request" || this.options.hasAcceptedRestart?.() === true);

  readonly publishAppliedConfigHash = (hash: string) => {
    if (this.hasOutstandingGatewayRestart()) {
      this.deferredHash = hash;
      return;
    }
    this.deferredHash = null;
    setRuntimeConfigAppliedHash(hash);
  };

  readonly publishDeferredAppliedConfigHash = () => {
    if (this.deferredHash !== null) {
      this.publishAppliedConfigHash(this.deferredHash);
    }
  };

  constructor(private readonly options: GatewayRestartCoordinatorOptions) {}

  readonly isStopped = () => this.stopped;
  acceptConfig() {
    if (this.operation?.state !== "rejected") {
      return { retireRejectedRestart: false };
    }
    this.supersedeRequest();
    return { retireRejectedRestart: true };
  }

  beginLifecycle() {
    this.supersedeRequest();
    const transaction: GatewayRestartOperation = { kind: "lifecycle", state: "pending" };
    this.operation = transaction;
    return {
      settle: (state: Exclude<GatewayRestartTransactionState, "pending">) => {
        transaction.state = state;
      },
    };
  }

  pauseForConfigCandidate(): void {
    this.beginLifecycle().settle("rejected");
  }

  request(
    plan: GatewayReloadPlan,
    nextConfig: OpenClawConfig,
    options?: GatewayRestartRequestOptions,
  ): GatewayRestartTransactionResult {
    if (this.isStopped()) {
      return { status: "recovery-pending", settle: () => {} };
    }
    this.supersedeRequest();
    const transaction: GatewayRestartOperation = { kind: "request", state: "pending" };
    this.operation = transaction;
    const accepted = this.requestForOperation(plan, nextConfig, transaction, options);
    return {
      status: accepted ? "accepted" : "recovery-pending",
      settle: (state) => {
        if (transaction.state === "pending") {
          transaction.state = state;
        }
      },
    };
  }

  stop(): void {
    this.stopped = true;
    this.supersedeRequest();
  }

  private isCurrentRequest(operation: GatewayRestartOperation): boolean {
    return (
      !this.isStopped() &&
      !this.options.params.scheduler.signal.aborted &&
      operation === this.operation &&
      !this.options.reloadSignal.aborted
    );
  }

  private supersedeRequest(): void {
    this.restartDeferral?.cancel();
    this.restartDeferral = null;
    this.operation = undefined;
  }

  private requestForOperation(
    plan: GatewayReloadPlan,
    nextConfig: OpenClawConfig,
    operation: GatewayRestartOperation,
    options?: GatewayRestartRequestOptions,
  ): boolean {
    const { params } = this.options;
    const reasons = plan.restartReasons.length
      ? plan.restartReasons.join(", ")
      : plan.changedPaths.join(", ");
    const restartReason = `config reload: ${reasons}`;

    if (!this.options.restartRecoveryAvailable) {
      params.logReload.warn(
        "gateway restart recovery unavailable; restart-required reload rejected",
      );
      return false;
    }
    if (!params.requestRecoveryRestart) {
      params.logReload.warn("gateway restart recovery handler unavailable; restart skipped");
      return false;
    }
    const requestRecoveryRestart = params.requestRecoveryRestart;
    const emitRestart: GatewayRestartEmitter = (...args) => {
      const result = requestRecoveryRestart(...args);
      if (result.status === "failed") {
        params.logReload.warn(
          "gateway restart recovery emission failed; reapply the config or restart the Gateway manually",
        );
      } else if (result.status === "coalesced") {
        params.logReload.info("gateway restart already scheduled; skipping duplicate signal");
      }
      return result;
    };
    let emissionPrepared = true;
    let preparing = false;
    const prepareForEmit = async () => {
      try {
        await params.assertRestartReady?.(nextConfig);
        let preparedConfig = nextConfig;
        if (options?.prepareRuntimeConfig) {
          try {
            preparedConfig = await options.prepareRuntimeConfig();
          } catch (err) {
            if (
              !options.allowUnavailablePluginInstances ||
              !hasPluginInstanceUnavailableError(err)
            ) {
              throw err;
            }
            params.logReload.warn(
              `gateway restart preflight skipped unavailable plugin instance during recovery: ${String(err)}`,
            );
          }
        }
        if (!this.isCurrentRequest(operation)) {
          return false;
        }
        emissionPrepared = true;
        setGatewayRestartPolicy({ allowExternal: isRestartEnabled(preparedConfig) });
        return true;
      } catch (err) {
        emissionPrepared = false;
        params.logReload.warn(`gateway restart preflight failed: ${String(err)}`);
        return false;
      }
    };

    const active = this.options.getActiveCounts();

    if (active.totalActive > 0 || options?.prepareRuntimeConfig || params.assertRestartReady) {
      if (active.totalActive > 0) {
        const initialDetails = this.options.formatActiveDetails(active);
        params.logReload.warn(
          `config change requires gateway restart (${reasons}) — deferring until ${initialDetails.join(", ")} complete`,
        );
      } else {
        params.logReload.warn(`config change requires gateway restart (${reasons}) — preparing`);
      }

      this.restartDeferral = deferGatewayRestartUntilIdle({
        getPendingCount: () => this.options.getActiveCounts().totalActive,
        maxWaitMs: resolveGatewayRestartDeferralTimeoutMs(undefined),
        timeoutIntent: { force: true, reason: "config reload forced restart" },
        reason: restartReason,
        prepareEmission: async () => {
          preparing = true;
          try {
            emissionPrepared = await prepareForEmit();
          } finally {
            preparing = false;
          }
        },
        emitHooks: {
          emitRestart: (reason, intent) => {
            if (!this.isCurrentRequest(operation)) {
              return { status: "coalesced" };
            }
            const resolvedReason = reason ?? restartReason;
            if (!emissionPrepared) {
              operation.state = "rejected";
              params.logReload.warn(
                "gateway restart preparation failed; reapply the config or restart the Gateway manually",
              );
              return { status: "failed" };
            }
            const emitResult = emitRestart(resolvedReason, intent);
            if (emitResult.status === "failed") {
              operation.state = "rejected";
            } else if (emitResult.status === "emitted" && !intent?.force) {
              params.logReload.info("all operations and replies completed; restarting gateway now");
            }
            return emitResult;
          },
        },
        hooks: {
          onReady: () => {
            this.restartDeferral = null;
          },
          onStillPending: (_pending, elapsedMs) => {
            params.logReload.warn(
              `restart still deferred after ${elapsedMs}ms with ${preparing ? "restart preparation pending; " : ""}${this.options.formatDeferredWorkStatus("active")}`,
            );
          },
          onTimeout: (_pending, elapsedMs) => {
            params.logReload.warn(
              `restart timeout after ${elapsedMs}ms with ${this.options.formatDeferredWorkStatus("still active")}; forcing restart`,
            );
          },
          onCheckError: (err) => {
            params.logReload.warn(
              `restart deferral check failed (${String(err)}); pending work is unknown, deferring and retrying`,
            );
          },
        },
      });
      setGatewayRestartPolicy({ allowExternal: isRestartEnabled(nextConfig) });
      return true;
    }
    params.logReload.warn(`config change requires gateway restart (${reasons})`);
    if (emitRestart(restartReason).status === "failed") {
      return false;
    }
    setGatewayRestartPolicy({ allowExternal: isRestartEnabled(nextConfig) });
    return true;
  }
}

export function createGatewayRestartCoordinator(options: GatewayRestartCoordinatorOptions) {
  const transaction = new GatewayRestartTransaction(options);
  return {
    acceptRestartConfig: transaction.acceptConfig.bind(transaction),
    hasOutstandingGatewayRestart: transaction.hasOutstandingGatewayRestart,
    publishAppliedConfigHash: transaction.publishAppliedConfigHash,
    publishDeferredAppliedConfigHash: transaction.publishDeferredAppliedConfigHash,
    beginGatewayRestartLifecycle: transaction.beginLifecycle.bind(transaction),
    pauseGatewayRestartForConfigCandidate: transaction.pauseForConfigCandidate.bind(transaction),
    requestGatewayRestart: transaction.request.bind(transaction),
    stopRestartRetries: transaction.stop.bind(transaction),
    isRestartRetryStopped: transaction.isStopped,
  };
}
