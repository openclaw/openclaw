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
import { presentToolError, presentToolErrorResult } from "../tool-error-text.js";
import { formatToolExecutionErrorMessage } from "../tool-execution-error.js";
import { resolveToolResultFailureKind } from "../tool-result-error.js";
import { createAgentHarnessToolExecutionBoundaryRegistry } from "./tool-execution.js";
import { resolveAgentHarnessToolResultPresentation } from "./tool-result-facts.js";

export async function runAgentHarnessToolInvocation<TResult>(params: {
  tool?: AnyAgentTool;
  unavailableToolMessage?: string;
  call: AgentHarnessToolCall;
  runId?: string;
  sessionKey?: string;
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
  const errorSource = {
    toolName: params.call.toolName,
    toolCallId: params.call.toolCallId,
    sessionKey: params.sessionKey,
    spill: params.resultBound?.spill,
  };
  let rawResult: AgentToolResult<unknown> | undefined;
  try {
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
      if (params.validateArguments && classifyAgentToolSource(tool).source === "openclaw") {
        preparedArgs = coerceToolExecutionArguments(tool, tool.parameters, preparedArgs);
      }
      const executionArguments = isRecord(preparedArgs) ? preparedArgs : initialArguments;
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
    const bound = (candidate: AgentToolResult<unknown>) =>
      boundToolResult(
        candidate,
        params.resultBound?.contextWindowTokens,
        params.resultBound?.spill,
        params.resultBound?.reservedChars?.(candidate.content),
      );
    const observed = await bound(middlewareResult);
    const modelResult = await presentToolErrorResult(middlewareResult, {
      ...errorSource,
      bounded: observed,
    });
    const result = modelResult === middlewareResult ? observed : await bound(modelResult);
    const presentation = resolveAgentHarnessToolResultPresentation({
      result: observed,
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
    boundary.capture({ noStart: consumeTrustedToolNoStartError(error) });
    const fullText = formatToolExecutionErrorMessage(error, "Tool execution failed.");
    const bound = (candidate: string) =>
      boundToolResult(
        { content: [{ type: "text", text: candidate }], details: {} },
        params.resultBound?.contextWindowTokens,
        params.resultBound?.spill,
      );
    const joinText = ({ content }: Awaited<ReturnType<typeof bound>>) =>
      content.map((block) => block.text).join("\n");
    const observed = await bound(fullText);
    const observerMessage = joinText(observed);
    const text = await presentToolError({
      ...errorSource,
      bounded: observed,
      text: fullText,
      error,
    });
    const response = params.onError({
      error,
      message: text === fullText ? observerMessage : joinText(await bound(text)),
      observerMessage,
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
  message: string;
  observerMessage: string;
  boundary: AgentHarnessToolExecution["boundary"];
  startedAt: number;
  executedArguments: Readonly<Record<string, unknown>>;
  rawResult: AgentToolResult<unknown> | undefined;
};
