import { isPromiseLike } from "@openclaw/normalization-core/promise-like";
import { asNonArrayRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import type { AgentToolResult } from "../../../packages/agent-core/src/types.js";
import type { AgentToolResultMiddlewareEvent } from "../../plugins/agent-tool-result-middleware-types.js";
import { classifyAgentToolSource } from "../../plugins/tool-metadata.js";
import { executeAgentToolGate } from "../agent-tool-availability.js";
import {
  coerceToolExecutionArguments,
  runWithToolExecutionValidation,
} from "../agent-tools.execution-validation.js";
import type { AnyAgentTool } from "../agent-tools.types.js";
import { boundToolResult } from "../embedded-agent-runner/tool-result-bound.js";
import type { PrivateTempFileOptions } from "../sessions/tools/private-temp-file.js";
import {
  consumeToolExecutionNotStarted as consumeTrustedToolNoStartError,
  readToolExecutionRefusal,
} from "../tool-effect-receipt.js";
import { formatToolExecutionErrorMessage } from "../tool-execution-error.js";
import { resolveToolResultFailureKind } from "../tool-result-error.js";
import { createAgentHarnessToolExecutionBoundaryRegistry } from "./tool-execution.js";
import { resolveAgentHarnessToolResultPresentation } from "./tool-result-facts.js";

/** Owns host execution and presentation; adapters retain their native terminal owner. */
export async function runAgentHarnessToolInvocation<TResult>(params: {
  tool?: AnyAgentTool;
  unavailableToolMessage?: string;
  call: AgentHarnessToolCall;
  runId?: string;
  startedAt?: number;
  signal: AbortSignal;
  boundaries: ReturnType<typeof createAgentHarnessToolExecutionBoundaryRegistry>;
  retainExecutionSnapshot?: boolean;
  initialArguments?: Record<string, unknown>;
  prepareArguments?: (args: unknown, nativeArgumentsPrepared: boolean) => unknown;
  assertCurrent?: () => void;
  beforeExecute?: () => void | Promise<void>;
  validateArguments?: (args: unknown) => void | Promise<void>;
  shouldValidateArguments?: () => boolean;
  beforeSnapshotResult?: (
    execution: Omit<AgentHarnessToolExecution, "rawResultSnapshot" | "rawFailureKind">,
  ) => void;
  snapshotResult?: (result: AgentToolResult<unknown>) => unknown;
  applyMiddleware: (event: AgentToolResultMiddlewareEvent) => Promise<AgentToolResult<unknown>>;
  /**
   * Inputs of the one tool-result bound applied after middleware; `spill: false` when the reader
   * cannot open a Gateway file; `reservedChars` for the text the route's serialization adds.
   */
  resultBound?: {
    contextWindowTokens?: number;
    spill?: PrivateTempFileOptions | false;
    reservedChars?: (content: unknown[]) => number;
  };
  onExecutionResult?: (execution: AgentHarnessToolExecution) => void;
  onResult: (result: AgentHarnessToolPresentation) => TResult | Promise<TResult>;
  onError: (failure: AgentHarnessToolInvocationFailure) => TResult | Promise<TResult>;
}): Promise<TResult> {
  const startedAt = params.startedAt ?? Date.now();
  const initialArguments = params.initialArguments ?? asNonArrayRecord(params.call.arguments);
  const boundary = params.boundaries.begin({
    toolCallId: params.call.toolCallId,
    runId: params.runId,
    arguments: initialArguments,
    retainAfterCompletion: params.retainExecutionSnapshot,
  });
  let rawResult: AgentToolResult<unknown> | undefined;
  try {
    // Compatibility preparation receives native bytes before record coercion.
    const tool = params.tool;
    if (!tool) {
      throw new Error(
        params.unavailableToolMessage ?? `OpenClaw tool is unavailable: ${params.call.toolName}`,
      );
    }
    if (readToolExecutionRefusal(tool.execute)?.pureGate === true) {
      rawResult = await executeAgentToolGate(
        tool,
        params.call.toolCallId,
        params.call.arguments,
        params.signal,
      );
    } else {
      const prepare = tool.prepareArguments;
      const toolArgs = prepare
        ? Reflect.apply(prepare, tool, [params.call.arguments])
        : params.call.arguments;
      let preparedArgs = toolArgs;
      if (params.prepareArguments) {
        const prepared = params.prepareArguments(toolArgs, Boolean(prepare));
        preparedArgs = isPromiseLike(prepared) ? await prepared : prepared;
      }
      // MCP servers own their schemas; forward their arguments as the model sent them.
      if (params.validateArguments && classifyAgentToolSource(tool).source === "openclaw") {
        preparedArgs = coerceToolExecutionArguments(tool, tool.parameters, preparedArgs);
      }
      const executionArguments = isRecord(preparedArgs) ? preparedArgs : initialArguments;
      // Preparation can mutate in place; otherwise the initial capture is already exact.
      if (prepare || params.prepareArguments || executionArguments !== initialArguments) {
        boundary.setArguments(executionArguments);
      }
      const beforeExecuteResult = params.beforeExecute?.();
      if (beforeExecuteResult) {
        await beforeExecuteResult;
      }
      params.assertCurrent?.();
      boundary.markDispatched();
      const shouldValidateArguments = params.shouldValidateArguments?.() ?? true;
      const invokeTool = () => tool.execute(params.call.toolCallId, preparedArgs, params.signal);
      rawResult = await (params.validateArguments && shouldValidateArguments
        ? runWithToolExecutionValidation(
            params.call.toolCallId,
            params.validateArguments,
            invokeTool,
          )
        : invokeTool());
    }
    const refusal = readToolExecutionRefusal(rawResult);
    boundary.capture({ noStart: refusal !== undefined });
    const resultFacts = {
      boundary,
      startedAt,
      executedArguments: boundary.executedArguments,
      rawResult,
    };
    const rawFailureKind = refusal ? "blocked" : resolveToolResultFailureKind(rawResult);
    const rawIsError = rawFailureKind !== undefined;
    params.beforeSnapshotResult?.({ ...resultFacts, rawIsError });
    const rawResultSnapshot = params.snapshotResult ? params.snapshotResult(rawResult) : rawResult;
    const execution: AgentHarnessToolExecution = {
      ...resultFacts,
      rawResultSnapshot,
      rawIsError,
      rawFailureKind,
    };
    params.onExecutionResult?.(execution);
    const middlewareResult = await params.applyMiddleware({
      threadId: params.call.threadId,
      turnId: params.call.turnId,
      toolCallId: params.call.toolCallId,
      toolName: params.call.toolName,
      args: structuredClone(execution.executedArguments),
      cwd: params.call.cwd,
      isError: execution.rawIsError,
      result: rawResult,
    });
    const result = await boundToolResult(
      middlewareResult,
      params.resultBound?.contextWindowTokens,
      params.resultBound?.spill,
      params.resultBound?.reservedChars?.(middlewareResult.content),
    );
    const presentation = resolveAgentHarnessToolResultPresentation({
      result,
      executionIsError: execution.rawIsError,
      executionFailureKind: execution.rawFailureKind,
    });
    const response = params.onResult({
      ...execution,
      result,
      observerResult: presentation.result,
      isError: presentation.isError,
      failureKind: presentation.failureKind,
    });
    return isPromiseLike(response) ? await response : response;
  } catch (error) {
    // Presentation can fail after dispatch; execution evidence remains monotonic.
    boundary.capture({ noStart: consumeTrustedToolNoStartError(error) });
    // The error text reaches the model like a result does, so it gets the same one bound.
    const failureText = await boundToolResult(
      {
        content: [
          { type: "text", text: formatToolExecutionErrorMessage(error, "Tool execution failed.") },
        ],
      },
      params.resultBound?.contextWindowTokens,
      params.resultBound?.spill,
    );
    const response = params.onError({
      error,
      message: failureText.content.map((block) => block.text).join("\n"),
      boundary,
      startedAt,
      executedArguments: boundary.executedArguments,
      rawResult,
    });
    return isPromiseLike(response) ? await response : response;
  } finally {
    boundary.dispose();
  }
}

type AgentHarnessToolCall = {
  toolCallId: string;
  toolName: string;
  arguments: unknown;
  threadId?: string;
  turnId?: string;
  cwd?: string;
};

type AgentHarnessToolExecution = {
  boundary: ReturnType<ReturnType<typeof createAgentHarnessToolExecutionBoundaryRegistry>["begin"]>;
  startedAt: number;
  executedArguments: Readonly<Record<string, unknown>>;
  rawResult: AgentToolResult<unknown>;
  rawResultSnapshot: unknown;
  rawIsError: boolean;
  rawFailureKind: ReturnType<typeof resolveToolResultFailureKind>;
};

type AgentHarnessToolPresentation = AgentHarnessToolExecution & {
  result: AgentToolResult<unknown>;
  observerResult: AgentToolResult<unknown>;
  isError: boolean;
  failureKind: ReturnType<typeof resolveToolResultFailureKind>;
};

type AgentHarnessToolInvocationFailure = {
  error: unknown;
  /** The error text the model sees, already bounded. */
  message: string;
  boundary: AgentHarnessToolExecution["boundary"];
  startedAt: number;
  executedArguments: Readonly<Record<string, unknown>>;
  rawResult: AgentToolResult<unknown> | undefined;
};
