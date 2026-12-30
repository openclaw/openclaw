import {
  ProtocolError,
  SdkHttpError,
  type CallToolResult,
  type StandardSchemaV1,
} from "@modelcontextprotocol/client";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { sleepWithAbort } from "@openclaw/retry";
import { z } from "zod";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import {
  type McpToolTraceOptions,
  withMcpToolResultTrace,
} from "../infra/diagnostic-trace-propagation.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { monotonicNow } from "../shared/monotonic-time.js";
import type { McpFollowedTask } from "./agent-bundle-mcp-types.js";
import { McpSessionInputRefusalError, redactMcpDiagnosticError } from "./mcp-error.js";
import { mcpCallToolResultSchema } from "./mcp-sdk-compatibility.js";

const DEFAULT_POLL_INTERVAL_MS = 2_000;
const MIN_POLL_INTERVAL_MS = 500;
const UNREACHABLE_SERVER_GRACE_MS = 5 * 60_000;
const JSON_RPC_INTERNAL_ERROR = -32603;
const CANCEL_CONFIRMATION_MS = 10_000;

const mcpTaskSchema = z.looseObject({
  taskId: z.string().min(1),
  status: z.enum(["working", "input_required", "completed", "failed", "cancelled"]),
  statusMessage: z.string().optional(),
  pollIntervalMs: z.number().nonnegative().optional(),
  inputRequests: z.record(z.string(), z.looseObject({ method: z.string() })).optional(),
  result: z.unknown().optional(),
  error: z.looseObject({ message: z.string() }).optional(),
});
type McpTask = z.infer<typeof mcpTaskSchema>;

export const mcpTaskRequestSchemas = {
  "tasks/get": mcpTaskSchema,
  "tasks/cancel": z.looseObject({}),
} as const;

export function describeUnconfirmedMcpStop(error: unknown): string {
  return `The MCP server did not confirm that the job stopped, so it may still be running: ${redactMcpDiagnosticError(error)}`;
}

export class McpTaskLostError extends Error {}

export function readMcpTaskHandle(result: CallToolResult): McpTask | undefined {
  return result.resultType === "task" ? mcpTaskSchema.parse(result) : undefined;
}

function taskFailure(task: McpTask): Error {
  return new Error(
    `The MCP task failed: ${task.error?.message ?? task.statusMessage ?? "no reason given"}`,
  );
}

async function readCompletedTask(
  value: unknown,
  validateResult: ((result: CallToolResult) => void) | undefined,
): Promise<CallToolResult> {
  const wire = isRecord(value) ? { ...value } : value;
  if (isRecord(wire)) {
    delete wire.resultType;
  }
  const schema: StandardSchemaV1<unknown, CallToolResult> = mcpCallToolResultSchema;
  const parsed = await schema["~standard"].validate(wire);
  if (parsed.issues) {
    throw new Error("The MCP task completed without a valid tool result");
  }
  validateResult?.(parsed.value);
  return parsed.value;
}

function isRefusal(error: unknown): boolean {
  return error instanceof SdkHttpError
    ? error.status === 401 || error.status === 403
    : error instanceof ProtocolError && error.code !== JSON_RPC_INTERNAL_ERROR;
}

export function createFollowedMcpTask(params: {
  handle: McpTask;
  get: (signal?: AbortSignal, traceOptions?: McpToolTraceOptions) => Promise<McpTask>;
  cancel: (signal?: AbortSignal) => Promise<unknown>;
  retired: AbortSignal;
  assertCurrent?: () => void;
  validateResult?: (result: CallToolResult) => void;
}): McpFollowedTask<CallToolResult> {
  let task: McpTask = { ...params.handle, status: "working" };
  const stop = async (traceOptions: McpToolTraceOptions) => {
    const confirmationMs = resolveTimeoutMs(
      "agents.mcp-task.cancel-confirmation",
      CANCEL_CONFIRMATION_MS,
    );
    const signal = AbortSignal.timeout(confirmationMs);
    try {
      await params.cancel(signal).catch(() => undefined);
      for (;;) {
        task = await params.get(signal, traceOptions).catch(() => task);
        if (!["working", "input_required"].includes(task.status)) {
          return;
        }
        const pace = Math.max(task.pollIntervalMs ?? 0, MIN_POLL_INTERVAL_MS);
        await sleepWithAbort(Math.min(pace, Math.max(1, confirmationMs - 1_000)), signal);
      }
    } catch {
      throw new Error("the server did not report in time that the job ended");
    }
  };
  const cancel = () =>
    withMcpToolResultTrace<CallToolResult | undefined>(async (traceOptions, rejectOutput) => {
      await runInDetachedAsyncContext(() => stop(traceOptions));
      if (task.status === "completed") {
        return readCompletedTask(task.result, params.validateResult).catch(() => {
          rejectOutput();
          return undefined;
        });
      }
      if (task.status === "failed") {
        return {
          isError: true,
          content: [{ type: "text", text: redactMcpDiagnosticError(taskFailure(task)) }],
        };
      }
      return undefined;
    });
  const stopAndFail = async (error: unknown): Promise<never> => {
    try {
      await cancel();
    } catch (cancelError) {
      throw new Error(
        `${redactMcpDiagnosticError(error)} ${describeUnconfirmedMcpStop(cancelError)}`,
        { cause: cancelError },
      );
    }
    throw error;
  };
  const lostAccess = () => {
    try {
      params.assertCurrent?.();
      return undefined;
    } catch (error) {
      return { error };
    }
  };
  return {
    cancel,
    settle: (options) =>
      withMcpToolResultTrace(async (traceOptions) => {
        const { signal, onStatus } = options ?? {};
        const ended = signal ? AbortSignal.any([signal, params.retired]) : params.retired;
        let reported: string | undefined;
        let unreachableSince: number | undefined;
        for (;;) {
          const lost = lostAccess();
          if (lost) {
            return await stopAndFail(lost.error);
          }
          if (task.statusMessage && task.statusMessage !== reported) {
            reported = task.statusMessage;
            onStatus?.(reported, task.status);
          }
          switch (task.status) {
            case "completed":
              return await readCompletedTask(task.result, params.validateResult);
            case "failed":
              throw taskFailure(task);
            case "cancelled":
              throw new Error("The MCP task was cancelled on the server");
            case "input_required":
              return await stopAndFail(
                new McpSessionInputRefusalError(
                  Object.values(task.inputRequests ?? {})[0]?.method ?? "unknown",
                ),
              );
            case "working":
          }
          try {
            await sleepWithAbort(
              Math.max(task.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS, MIN_POLL_INTERVAL_MS),
              ended,
            );
            if (lostAccess()) {
              continue;
            }
            task = await params.get(ended, traceOptions);
            unreachableSince = undefined;
          } catch (error) {
            signal?.throwIfAborted();
            unreachableSince ??= monotonicNow();
            if (
              params.retired.aborted ||
              isRefusal(error) ||
              monotonicNow() - unreachableSince >=
                resolveTimeoutMs("agents.unreachable-server-grace", UNREACHABLE_SERVER_GRACE_MS)
            ) {
              throw new McpTaskLostError(
                `OpenClaw lost track of this MCP job, which may still be running on the server: ${redactMcpDiagnosticError(error)}`,
                { cause: error },
              );
            }
          }
        }
      }),
  };
}
