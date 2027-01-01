import { getAgentToolExecutionContext } from "../../packages/agent-core/src/tool-execution-context.js";
import { isSteeringWait } from "../../packages/agent-core/src/tool-interruption.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import type { AgentRunApprovalWait } from "./agent-run-approval-wait.js";
import { raceWithAbortSignal } from "./agent-tools.abort.js";
import type { CodeModeCatalogProjection } from "./code-mode-catalog.js";
import type { CodeModeConfig } from "./code-mode-config.types.js";
import { CODE_MODE_RESUME_MARGIN_MS, type CodeModeSettlementMode } from "./code-mode-runtime.js";
import {
  pendingBridgeStatesForSettlement,
  waitForPendingBridgeSettlement,
  type PendingBridgeState,
  type CodeModeRunOwner,
} from "./code-mode-state.js";
import type { ToolSearchToolContext } from "./tool-search-types.js";

export type CodeModeCallBudget = { deadlineMs: number; steeredCommandEndMs?: number };

export function usableResumeBudgetMs(
  deadlineMs: number,
  config: CodeModeConfig,
): number | undefined {
  const minimum = Math.min(
    CODE_MODE_RESUME_MARGIN_MS,
    Math.max(1, Math.floor(config.timeoutMs / 2)),
  );
  const remaining = deadlineMs - performance.now();
  return remaining >= minimum ? remaining : undefined;
}

export function isCodeModePendingReady(
  pending: readonly PendingBridgeState[],
  settlementMode: CodeModeSettlementMode,
): boolean {
  const required = pendingBridgeStatesForSettlement(pending, settlementMode);
  return (
    required.length === 0 ||
    (settlementMode.kind === "awaiting" && required.some((entry) => entry.settled)) ||
    required.every((entry) => entry.settled)
  );
}

export async function waitForRequiredCodeModePending(
  pending: readonly PendingBridgeState[],
  mode: CodeModeSettlementMode,
  params: {
    signal: AbortSignal;
    owner: CodeModeRunOwner;
    budget: CodeModeCallBudget;
    ctx: Pick<ToolSearchToolContext, "config" | "runtimeConfig">;
    catalogProjection: CodeModeCatalogProjection;
  },
  reserveForSteering: () => boolean,
): Promise<boolean> {
  const input = getAgentToolExecutionContext()?.pendingInput;
  const yieldWait = new AbortController();
  let commandGrace: ReturnType<typeof setTimeout> | undefined;
  const onInput = () => {
    if (yieldWait.signal.aborted) {
      return;
    }
    if (!input?.hasPending("wait")) {
      params.budget.steeredCommandEndMs = undefined;
      return;
    }
    const commandEndMs = (params.budget.steeredCommandEndMs ??=
      performance.now() +
      resolveTimeoutMs(
        "code-mode.steered-command",
        3_000,
        params.ctx.runtimeConfig ?? params.ctx.config,
      ));
    const commandGraceMs = input.hasPending() ? 0 : commandEndMs - performance.now();
    const outstanding = pending.filter((entry) => !entry.settled);
    let commandHoldsInput = false;
    if (
      !outstanding.length ||
      !outstanding.every((entry) => {
        if (entry.method !== "callValue" || typeof entry.args[0] !== "string") {
          return false;
        }
        const tool = params.catalogProjection.byCallableName.get(entry.args[0]);
        if (!tool || tool.id !== `openclaw:core:${tool.name}`) {
          return false;
        }
        if (tool.name === "exec") {
          commandHoldsInput ||= commandGraceMs > 0;
          return true;
        }
        return isSteeringWait(tool.name, entry.args[1]);
      })
    ) {
      return;
    }
    if (commandHoldsInput) {
      clearTimeout(commandGrace);
      commandGrace = setTimeout(onInput, Math.ceil(commandGraceMs) + 1);
      return;
    }
    if (reserveForSteering()) {
      yieldWait.abort();
    }
  };
  const unsubscribe = input?.subscribe(onInput);
  try {
    onInput();
    await raceWithAbortSignal(
      waitForPendingBridgeSettlement(
        pending,
        mode,
        AbortSignal.any([params.signal, yieldWait.signal]),
        params.owner.registerAwaiting,
      ),
      params.signal,
    );
    return yieldWait.signal.aborted && !params.signal.aborted;
  } finally {
    clearTimeout(commandGrace);
    unsubscribe?.();
  }
}

export async function waitForCodeModePending(
  pending: readonly PendingBridgeState[],
  settlementMode: CodeModeSettlementMode,
  budget: CodeModeCallBudget,
  approvalWait: AgentRunApprovalWait,
  signal?: AbortSignal,
  registerAwaiting?: CodeModeRunOwner["registerAwaiting"],
): Promise<boolean> {
  if (signal?.aborted) {
    return false;
  }
  if (isCodeModePendingReady(pending, settlementMode)) {
    return true;
  }
  const pausedAtMs = approvalWait.pausedMs;
  const timeoutMs = Math.max(1, budget.deadlineMs - performance.now());
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settlement = new AbortController();
  const waitSignal = signal ? AbortSignal.any([signal, settlement.signal]) : settlement.signal;
  try {
    let remainingMs = timeoutMs;
    let resumedAtMs = performance.now();
    const arm = () => {
      resumedAtMs = performance.now();
      timer = setTimeout(() => settlement.abort(), Math.max(1, remainingMs));
    };
    approvalWait.onChange = (approvalPending) => {
      if (approvalPending) {
        clearTimeout(timer);
        remainingMs = Math.max(1, remainingMs - (performance.now() - resumedAtMs));
      } else {
        arm();
      }
    };
    if (!approvalWait.pending) {
      arm();
    }
    await waitForPendingBridgeSettlement(pending, settlementMode, waitSignal, registerAwaiting);
    return !waitSignal.aborted;
  } finally {
    settlement.abort();
    budget.deadlineMs += Math.max(0, approvalWait.pausedMs - pausedAtMs);
    if (timer) {
      clearTimeout(timer);
    }
    approvalWait.onChange = undefined;
  }
}
