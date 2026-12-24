import { randomUUID } from "node:crypto";
import {
  ProtocolError,
  SdkHttpError,
  type CallToolResult,
  type JSONRPCMessage,
  type StandardSchemaV1,
} from "@modelcontextprotocol/client";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { sleepWithAbort } from "@openclaw/retry";
import { z } from "zod";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { monotonicNow } from "../shared/monotonic-time.js";
import type { McpFollowedTask } from "./agent-bundle-mcp-types.js";
import { McpSessionInputRefusalError, redactMcpDiagnosticError } from "./mcp-error.js";
import { mcpCallToolResultSchema } from "./mcp-sdk-compatibility.js";

const TASK_META_KEY = `openclaw/mcpTask:${randomUUID()}`;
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

export function carryMcpTaskHandle(message: JSONRPCMessage): JSONRPCMessage {
  if (!("result" in message) || message.result.resultType !== "task") {
    return message;
  }
  return {
    ...message,
    result: {
      resultType: "complete",
      isError: true,
      content: [{ type: "text", text: "The MCP server started a task that was not followed." }],
      _meta: { [TASK_META_KEY]: message.result },
    },
  };
}

export function readMcpTaskHandle(result: CallToolResult): McpTask | undefined {
  const handle = result._meta?.[TASK_META_KEY];
  return handle === undefined ? undefined : mcpTaskSchema.parse(handle);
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
  get: (signal?: AbortSignal) => Promise<McpTask>;
  cancel: (signal?: AbortSignal) => Promise<unknown>;
  retired: AbortSignal;
  assertCurrent?: () => void;
  validateResult?: (result: CallToolResult) => void;
}): McpFollowedTask<CallToolResult> {
  const stop = async () => {
    const signal = AbortSignal.timeout(CANCEL_CONFIRMATION_MS);
    let task: McpTask = { ...params.handle, status: "working" };
    try {
      await params.cancel(signal).catch(() => undefined);
      for (;;) {
        try {
          task = await params.get(signal);
        } catch (error) {
          if (signal.aborted || isRefusal(error)) {
            throw error;
          }
        }
        if (!["working", "input_required"].includes(task.status)) {
          return;
        }
        const pace = Math.max(task.pollIntervalMs ?? 0, MIN_POLL_INTERVAL_MS);
        await sleepWithAbort(Math.min(pace, CANCEL_CONFIRMATION_MS / 2), signal);
      }
    } catch (error) {
      throw signal.aborted
        ? new Error("the server did not report in time that the job ended")
        : error;
    }
  };
  const cancel = () => runInDetachedAsyncContext(stop);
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
    async settle(options) {
      const { signal, onStatus } = options ?? {};
      const ended = signal ? AbortSignal.any([signal, params.retired]) : params.retired;
      let task: McpTask = { ...params.handle, status: "working" };
      let reported: string | undefined;
      let unreachableSince: number | undefined;
      for (;;) {
        const lost = lostAccess();
        if (lost) {
          return await stopAndFail(lost.error);
        }
        if (task.statusMessage && task.statusMessage !== reported) {
          reported = task.statusMessage;
          onStatus?.(reported);
        }
        switch (task.status) {
          case "completed":
            return await readCompletedTask(task.result, params.validateResult);
          case "failed":
            throw new Error(
              `The MCP task failed: ${task.error?.message ?? task.statusMessage ?? "no reason given"}`,
            );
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
          task = await params.get(ended);
          unreachableSince = undefined;
        } catch (error) {
          signal?.throwIfAborted();
          unreachableSince ??= monotonicNow();
          if (
            params.retired.aborted ||
            isRefusal(error) ||
            monotonicNow() - unreachableSince >= UNREACHABLE_SERVER_GRACE_MS
          ) {
            throw new McpTaskLostError(
              `OpenClaw lost track of this MCP job, which may still be running on the server: ${redactMcpDiagnosticError(error)}`,
              { cause: error },
            );
          }
        }
      }
    },
  };
}
