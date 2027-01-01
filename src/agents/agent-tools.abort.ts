import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import {
  attachInternalToolExecutionPreparer,
  getInternalToolExecutionPreparer,
} from "../../packages/agent-core/src/internal-hooks.js";
import { ToolInterruptedByUser } from "../../packages/agent-core/src/tool-interruption.js";
import { AsyncContext } from "../shared/async-context.js";
import { copyAgentToolMetadata } from "./agent-tool-metadata.js";
import type { AnyAgentTool } from "./agent-tools.types.js";
import { isCodeModeControlTool } from "./code-mode-control-tools.js";
import { createAgentRunToolAbortError } from "./run-termination.js";
import { markToolExecutionNotStarted as registerTrustedToolNoStartError } from "./tool-effect-receipt.js";
import { getGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";

export type ToolTurnHandoff = { readonly code: "sessions_yield"; readonly turnHandoff: true };
type ToolTurnHandoffReceipt = {
  status: "started";
  async: true;
  yielded?: true;
  message: string;
};
export type ToolTurnHandoffRow = { toolCallId?: string };
const acceptedHandoffs = new WeakMap<
  object,
  {
    toolCallId: string | undefined;
    sourceToolCallId: string | undefined;
    receipt: ToolTurnHandoffReceipt;
    row?: ToolTurnHandoffRow;
  }
>();

const toolTurnHandoffContext = new AsyncContext<ToolTurnHandoffRow>(
  Symbol.for("openclaw.toolTurnHandoffContext"),
);

export function runWithToolTurnHandoffContext<T>(row: ToolTurnHandoffRow, run: () => T): T {
  return toolTurnHandoffContext.run(row, run);
}

export function createToolTurnHandoff(
  toolCallId: string | undefined,
  receipt: ToolTurnHandoffReceipt,
): ToolTurnHandoff {
  const reason = { code: "sessions_yield", turnHandoff: true } as const;
  const row = toolTurnHandoffContext.getStore();
  acceptedHandoffs.set(reason, {
    toolCallId: row?.toolCallId ?? toolCallId,
    sourceToolCallId: toolCallId,
    row,
    receipt,
  });
  return reason;
}

export function readToolTurnHandoff(reason: unknown) {
  return typeof reason === "object" && reason !== null ? acceptedHandoffs.get(reason) : undefined;
}

export function isToolTurnHandoffSource(reason: unknown, toolCallId: string): boolean {
  return readToolTurnHandoff(reason)?.sourceToolCallId === toolCallId;
}

function throwAbortError(signal: AbortSignal): never {
  throw registerTrustedToolNoStartError(createAgentRunToolAbortError(signal.reason));
}

export function raceWithAbortSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  yieldRunSignal?: AbortSignal,
  handoffSourceToolCallId?: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      if (signal.reason instanceof ToolInterruptedByUser) {
        return;
      }
      const reason = yieldRunSignal?.reason as
        | { code?: unknown; turnHandoff?: unknown }
        | undefined;
      if (
        yieldRunSignal?.aborted &&
        signal.reason === reason &&
        (handoffSourceToolCallId === undefined
          ? reason?.code === "sessions_yield" && reason.turnHandoff === true
          : isToolTurnHandoffSource(reason, handoffSourceToolCallId))
      ) {
        return;
      }
      reject(createAgentRunToolAbortError(signal.reason));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        // oxlint-disable-next-line typescript/prefer-promise-reject-errors
        reject(error);
      },
    );
    if (signal.aborted) {
      onAbort();
    }
  });
}

function isTurnYieldCall(tool: AnyAgentTool, args: unknown): boolean {
  const input = asOptionalObjectRecord(args);
  return (
    tool.name === "sessions_yield" ||
    (tool.name === "plugins" && input?.action === "reloadAndResume") ||
    (tool.name === "github_publish" &&
      (input?.action === "prepare_pr" ||
        ((input?.action ?? "publish") === "publish" &&
          (typeof input?.workspacePath === "string" ||
            input?.publisher === "personal" ||
            getGatewayToolCallerIdentity()?.operatorAuthority?.participationCeiling !==
              undefined))))
  );
}

export function wrapToolWithAbortSignal(
  tool: AnyAgentTool,
  abortSignal?: AbortSignal,
): AnyAgentTool {
  if (!abortSignal) {
    return tool;
  }
  const execute = tool.execute;
  if (!execute) {
    return tool;
  }
  const ownsCancellationOutcome = isCodeModeControlTool(tool);
  const wrappedTool: AnyAgentTool = {
    ...tool,
    execute: async (toolCallId, params, signal, onUpdate) => {
      const combinedSignal = signal ? AbortSignal.any([signal, abortSignal]) : abortSignal;
      if (combinedSignal.aborted) {
        throwAbortError(combinedSignal);
      }
      const execution = execute(toolCallId, params, combinedSignal, onUpdate);
      return ownsCancellationOutcome
        ? await execution
        : await raceWithAbortSignal(
            execution,
            combinedSignal,
            isTurnYieldCall(tool, params) ? abortSignal : undefined,
          );
    },
  };
  copyAgentToolMetadata(tool, wrappedTool, (source) =>
    wrapToolWithAbortSignal(source, abortSignal),
  );
  const sourcePreparer = getInternalToolExecutionPreparer(tool);
  if (sourcePreparer) {
    attachInternalToolExecutionPreparer(wrappedTool, async (params) => {
      const combinedSignal = params.signal
        ? AbortSignal.any([params.signal, abortSignal])
        : abortSignal;
      if (combinedSignal.aborted) {
        throwAbortError(combinedSignal);
      }
      const yieldRunSignal = tool.name === "sessions_yield" ? abortSignal : undefined;
      const sourcePreparation = sourcePreparer({ ...params, signal: combinedSignal });
      let prepared;
      try {
        prepared = await raceWithAbortSignal(sourcePreparation, combinedSignal, yieldRunSignal);
      } catch (error) {
        void sourcePreparation.then(
          (latePreparation) => latePreparation.dispose(),
          () => undefined,
        );
        throw error;
      }
      if (prepared.kind === "immediate") {
        return prepared;
      }
      return {
        kind: "ready",
        args: prepared.args,
        execute: (onImplementationStart) => {
          if (combinedSignal.aborted) {
            throwAbortError(combinedSignal);
          }
          const execution = prepared.execute(onImplementationStart);
          return ownsCancellationOutcome
            ? execution
            : raceWithAbortSignal(
                execution,
                combinedSignal,
                isTurnYieldCall(tool, prepared.args) ? abortSignal : undefined,
              );
        },
        dispose: prepared.dispose,
      };
    });
  }
  return wrappedTool;
}
