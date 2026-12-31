import {
  jsonResult,
  readPositiveIntegerParam,
  readStringParam,
} from "openclaw/plugin-sdk/channel-actions";
import type { ChannelMessageActionContext } from "openclaw/plugin-sdk/channel-contract";
import { captureChannelReadAuthority } from "openclaw/plugin-sdk/fetch-runtime";
import { clampPositiveTimerTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { isTransientNetworkError } from "openclaw/plugin-sdk/retry-runtime";
import { z } from "zod";
import { A2aPeerReadError, requestA2aPeer, resolveA2aOutboundPeer } from "./outbound.js";
import { extractA2aMessageText } from "./protocol.js";
import { getTaskReceipt, settlePeerReports } from "./task-receipts.js";

const TaskSchema = z.object({
  id: z.string().min(1),
  contextId: z.string().min(1),
  status: z.object({
    state: z.string().min(1),
    message: z.object({ parts: z.array(z.unknown()) }).optional(),
  }),
  artifacts: z.array(z.object({ parts: z.array(z.unknown()) })).optional(),
});

function taskText(parts: unknown[]): string {
  const textParts = parts.filter(
    (part) =>
      typeof part === "object" &&
      part !== null &&
      "text" in part &&
      typeof part.text === "string" &&
      (!("kind" in part) || part.kind === "text"),
  );
  return extractA2aMessageText(textParts) ?? "";
}

export async function handleA2aTaskAction(ctx: ChannelMessageActionContext) {
  const to =
    readStringParam(ctx.params, "to") ?? readStringParam(ctx.params, "target", { required: true });
  if (!to) {
    throw new Error("A2A peer target is required");
  }
  if (ctx.action !== "read") {
    throw new Error(`Unsupported A2A action: ${ctx.action}`);
  }
  const messageId = readStringParam(ctx.params, "messageId", { required: true, trim: false });
  if (!messageId) {
    throw new Error("A2A read requires the readId of a sent task as messageId");
  }
  const assertAuthority = captureChannelReadAuthority();
  const peer = resolveA2aOutboundPeer({ cfg: ctx.cfg, accountId: ctx.accountId, to });
  const timeoutMs = clampPositiveTimerTimeoutMs(readPositiveIntegerParam(ctx.params, "timeoutMs"));
  const directOperator = ctx.conversationReadOrigin === "direct-operator";
  await settlePeerReports(peer.scope);
  ctx.abortSignal?.throwIfAborted();
  assertAuthority?.();
  ctx.assertDirectAdapterHandoff?.();
  const issued = getTaskReceipt(messageId);
  const receipt =
    issued?.peerScope === peer.scope && issued.agentId === ctx.agentId ? issued : undefined;
  if (!directOperator && (!assertAuthority || !receipt)) {
    throw new Error(
      "A2A task read requires the readId from the result of the send. It ends after 24 hours, when the Gateway restarts or when the peer settings change. Ask an operator to check the task; do not resend it.",
    );
  }
  const taskId = receipt?.taskId ?? messageId;
  if (ctx.dryRun) {
    return jsonResult({ to, taskId, dryRun: true });
  }
  let response: Awaited<ReturnType<typeof requestA2aPeer>>;
  try {
    response = await requestA2aPeer({
      peer,
      method: "GetTask",
      rpcParams: { id: taskId, historyLength: 0 },
      timeoutMs,
      signal: ctx.abortSignal,
    });
  } catch (error) {
    ctx.abortSignal?.throwIfAborted();
    const retryable =
      error instanceof A2aPeerReadError ? error.retryable : isTransientNetworkError(error);
    const hint = retryable
      ? "Retry the same read; do not resend the task."
      : "Ask an operator to reconcile the task; do not resend it.";
    throw new Error(`${error instanceof Error ? error.message : "A2A task read failed"}. ${hint}`, {
      cause: error,
    });
  }
  const task = TaskSchema.safeParse(response.result);
  if (
    !task.success ||
    task.data.id !== taskId ||
    (receipt && task.data.contextId !== receipt.contextId)
  ) {
    throw new Error(
      "A2A peer returned an invalid or mismatched task/context. Do not resend the task; ask an operator to reconcile.",
    );
  }
  const state = task.data.status.state
    .replace(/^TASK_STATE_/, "")
    .replaceAll("-", "_")
    .toLowerCase();
  return jsonResult({
    to,
    taskId: task.data.id,
    contextId: task.data.contextId,
    state,
    terminal: ["completed", "failed", "canceled", "rejected"].includes(state),
    inputRequired: state === "input_required" || state === "auth_required",
    text: taskText(task.data.artifacts?.flatMap((artifact) => artifact.parts) ?? []),
    ...(task.data.status.message ? { statusText: taskText(task.data.status.message.parts) } : {}),
  });
}
