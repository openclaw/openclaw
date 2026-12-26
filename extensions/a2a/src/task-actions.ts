import { jsonResult, readStringParam } from "openclaw/plugin-sdk/channel-actions";
import type { ChannelMessageActionContext } from "openclaw/plugin-sdk/channel-contract";
import { captureChannelReadAuthority } from "openclaw/plugin-sdk/fetch-runtime";
import { isTransientNetworkError } from "openclaw/plugin-sdk/retry-runtime";
import { z } from "zod";
import { A2aPeerReadError, requestA2aPeer, resolveA2aOutboundPeer } from "./outbound.js";
import { extractA2aMessageText } from "./protocol.js";
import {
  a2aPeerScope,
  getTaskReceipt,
  pruneTaskReceipts,
  taskReceiptSource,
  watchTaskReplacement,
} from "./task-receipts.js";

export { clearA2aTaskReadReceipts } from "./task-receipts.js";

const TaskSchema = z.object({
  id: z.string().min(1),
  contextId: z.string().min(1),
  status: z.object({
    // Conforming peers may report a state this build does not enumerate (for example
    // TASK_STATE_UNSPECIFIED); the reader normalizes any value and treats only the known
    // terminal states as terminal instead of rejecting the whole task.
    state: z.string().min(1),
    message: z.object({ parts: z.array(z.unknown()) }).optional(),
  }),
  artifacts: z.array(z.object({ parts: z.array(z.unknown()) })).optional(),
});

// The inbound decoder stringifies data-only parts. Task reads expose only text.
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

function peerScope(ctx: ChannelMessageActionContext, to: string): string {
  const { accountId, peerName, peer } = resolveA2aOutboundPeer({
    cfg: ctx.cfg,
    accountId: ctx.accountId,
    to,
  });
  return a2aPeerScope({ accountId, peerName, url: peer.url, outboundToken: peer.outboundToken });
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
  const taskId = readStringParam(ctx.params, "messageId", { required: true, trim: false });
  if (!taskId) {
    throw new Error("A2A read requires the remote task ID as messageId");
  }
  const assertAuthority = captureChannelReadAuthority();
  const scope = peerScope(ctx, to);
  const directOperator = ctx.conversationReadOrigin === "direct-operator";
  const assertLive = () => {
    assertAuthority?.();
    ctx.assertDirectAdapterHandoff?.();
  };
  assertLive();
  // Admit this operation once. A slow peer can reply after the TTL, but
  // subsequent reads still require a fresh, matching receipt.
  pruneTaskReceipts();
  const receipt = getTaskReceipt(scope, taskId);
  if (
    !directOperator &&
    (!assertAuthority || !receipt || receipt.source !== taskReceiptSource(ctx))
  ) {
    throw new Error(
      "A2A task read requires a SendMessage receipt from this exact agent/session incarnation and configured peer. Missing, expired or restarted receipts cannot be recovered from a task ID alone; ask an operator to reconcile, do not resend the task.",
    );
  }
  if (ctx.dryRun) {
    return jsonResult({ to, taskId, dryRun: true });
  }
  const pending = directOperator ? undefined : watchTaskReplacement(scope, taskId);
  const assertCurrent = () => {
    assertLive();
    pending?.assertCurrent();
  };
  let response: Awaited<ReturnType<typeof requestA2aPeer>>;
  try {
    response = await requestA2aPeer({
      cfg: ctx.cfg,
      accountId: ctx.accountId,
      to,
      method: "GetTask",
      receiptProtocolVersion: directOperator ? undefined : receipt?.protocolVersion,
      rpcParams: { id: taskId, historyLength: 0 },
      assertCurrent,
    });
  } catch (error) {
    // Preserve an authority failure rather than suggesting a retry without access.
    assertCurrent();
    const retryable =
      error instanceof A2aPeerReadError ? error.retryable : isTransientNetworkError(error);
    const hint = retryable
      ? "Retry reading the same task ID; do not resend the task."
      : "Ask an operator to reconcile the task; do not resend it.";
    throw new Error(`${error instanceof Error ? error.message : "A2A task read failed"}. ${hint}`, {
      cause: error,
    });
  } finally {
    pending?.release();
  }
  assertCurrent();
  const task = TaskSchema.safeParse(response.result);
  if (
    !task.success ||
    task.data.id !== taskId ||
    (!directOperator && receipt && task.data.contextId !== receipt.contextId)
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
