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
import {
  A2A_OUTBOUND_TIMEOUT_MS,
  A2aPeerReadError,
  requestA2aPeer,
  resolveA2aOutboundPeer,
} from "./outbound.js";
import { extractA2aMessageText } from "./protocol.js";
import {
  getTaskReceipt,
  holdReceipt,
  isKeptReceipt,
  isSettledReceipt,
  isTaskOwner,
  settlePeerReports,
} from "./task-receipts.js";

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

function readFailure(error: unknown, abortSignal: AbortSignal | undefined): Error {
  abortSignal?.throwIfAborted();
  const retryable =
    error instanceof A2aPeerReadError ? error.retryable : isTransientNetworkError(error);
  const hint = retryable
    ? "Retry the same read; do not resend the task."
    : "Ask an operator to reconcile the task; do not resend it.";
  return new Error(`${error instanceof Error ? error.message : "A2A task read failed"}. ${hint}`, {
    cause: error,
  });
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
  const timeoutMs =
    clampPositiveTimerTimeoutMs(readPositiveIntegerParam(ctx.params, "timeoutMs")) ??
    A2A_OUTBOUND_TIMEOUT_MS;
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = ctx.abortSignal ? AbortSignal.any([ctx.abortSignal, deadline]) : deadline;
  const refusal = () =>
    new Error(
      "A2A task read requires the readId from a send in this session. It ends after a session reset, after 24 hours, when the Gateway restarts, when the peer settings change or when a message to the peer gets no complete answer. Ask an operator to check the task; do not resend it.",
    );
  const settle = () =>
    settlePeerReports(peer.scope, signal).catch((error: unknown) => {
      throw readFailure(error, ctx.abortSignal);
    });
  const ownReceipt = () => {
    const receipt = getTaskReceipt(messageId);
    assertAuthority?.();
    ctx.assertDirectAdapterHandoff?.();
    if (!assertAuthority || receipt?.peerScope !== peer.scope || !isTaskOwner(receipt.owner, ctx)) {
      throw refusal();
    }
    return receipt;
  };
  const admit = async () => {
    ownReceipt();
    await settle();
    return ownReceipt();
  };
  let receipt = await admit();
  if (ctx.dryRun) {
    return jsonResult({ to, taskId: receipt.taskId, dryRun: true });
  }
  let response: Awaited<ReturnType<typeof requestA2aPeer>> | undefined;
  let releaseReceipt: (() => void) | undefined;
  try {
    while (!response) {
      const admitted = receipt;
      let outdated = false;
      releaseReceipt?.();
      releaseReceipt = holdReceipt(admitted);
      try {
        response = await requestA2aPeer({
          peer,
          method: "GetTask",
          rpcParams: { id: admitted.taskId, historyLength: 0 },
          beforeRequest: () => {
            assertAuthority?.();
            ctx.assertDirectAdapterHandoff?.();
            outdated = !isSettledReceipt(messageId, admitted);
            if (outdated) {
              throw new Error("A2A task ownership changed before the read started");
            }
          },
          timeoutMs,
          signal,
        });
      } catch (error) {
        if (!outdated) {
          throw readFailure(error, ctx.abortSignal);
        }
        receipt = await admit();
      }
    }
    await settle();
    if (!isKeptReceipt(messageId, receipt)) {
      throw refusal();
    }
  } finally {
    releaseReceipt?.();
  }
  const task = TaskSchema.safeParse(response.result);
  if (
    !task.success ||
    task.data.id !== receipt.taskId ||
    task.data.contextId !== receipt.contextId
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
