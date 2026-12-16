import { randomUUID } from "node:crypto";
import type { AcpRuntimeTurnInput as AcpxRuntimeTurnInput } from "acpx/runtime";
import { consumeAcpTurnStream } from "openclaw/plugin-sdk/acp-runtime";
import type { AgentHarnessCompactResult } from "openclaw/plugin-sdk/agent-harness-runtime";
import type { AcpRuntimeHandle, AcpRuntimeTurnInput } from "../runtime-api.js";
import type { CompleteAcpRuntime } from "./runtime-proxy.js";

const COMPACT_REQUEST_MARK = ":acp-compact:";
const RETRY_REQUEST_MARK = ":acp-retry";

export const retryRequestId = (requestId: string) => `${requestId}${RETRY_REQUEST_MARK}`;

export const compactedSinceLastRequest = (requestId: string | undefined) =>
  requestId?.includes(COMPACT_REQUEST_MARK) === true;

export function lastRecordedRequestId(requestId: string | undefined): string | undefined {
  const index = requestId?.indexOf(COMPACT_REQUEST_MARK) ?? -1;
  const recorded = index < 0 ? requestId : requestId?.slice(0, index);
  return recorded?.endsWith(RETRY_REQUEST_MARK)
    ? recorded.slice(0, -RETRY_REQUEST_MARK.length)
    : recorded;
}

export async function sendAcpCompact(params: {
  runtime: CompleteAcpRuntime;
  handle: AcpRuntimeHandle;
  sessionId: string;
  tokensBefore?: number;
  label: string;
  focus?: string;
  signal?: AbortSignal;
  assertActive: () => void;
  onCompactDispatched?: () => Promise<void> | void;
}): Promise<AgentHarnessCompactResult> {
  const { label, signal, assertActive } = params;
  const stopped: AgentHarnessCompactResult = {
    ok: false,
    compacted: false,
    reason: `${label} compaction was cancelled or timed out.`,
  };
  let status: Awaited<ReturnType<CompleteAcpRuntime["getStatus"]>>;
  try {
    status = await params.runtime.getStatus({ handle: params.handle, signal });
  } catch (error) {
    if (!signal?.aborted) {
      throw error;
    }
    assertActive();
    return stopped;
  }
  assertActive();
  const previous = lastRecordedRequestId(status.lastRequestId);
  if (!previous) {
    return { ok: true, compacted: false, reason: "No chat history to compact." };
  }
  const command = status.availableCommands?.find((entry) => entry.name === "compact");
  if (!command) {
    return {
      ok: false,
      compacted: false,
      reason: `${label} does not offer a compact command.`,
      failure: { reason: "unsupported_harness_compaction" },
    };
  }
  if (signal?.aborted) {
    assertActive();
    return stopped;
  }
  await params.onCompactDispatched?.();
  let reported: number | undefined;
  let denied = false;
  const turn: AcpRuntimeTurnInput &
    Pick<AcpxRuntimeTurnInput, "onPermissionRequest" | "assertActive"> = {
    handle: params.handle,
    text: params.focus && command.hasInput ? `/compact ${params.focus}` : "/compact",
    mode: "prompt",
    requestId: `${previous}${COMPACT_REQUEST_MARK}${randomUUID()}`,
    ...(signal ? { signal } : {}),
    assertActive,
    onPermissionRequest: async () => {
      denied = true;
      return { outcome: "reject_once" };
    },
  };
  const outcome = await consumeAcpTurnStream({
    runtime: params.runtime,
    turn,
    eventGate: { open: true },
    onBeforePrompt: assertActive,
    onEvent: (event) => {
      if (event.type === "status" && event.tag === "usage_update" && Number.isFinite(event.used)) {
        reported ??= event.used || undefined;
      }
    },
  });
  assertActive();
  if (outcome.terminalStatus === "cancelled") {
    return stopped;
  }
  if (denied) {
    return {
      ok: false,
      compacted: false,
      reason: `${label} asked for a tool permission while compacting; OpenClaw refused it.`,
    };
  }
  return {
    ok: true,
    compacted: false,
    compactionKind: "native-harness",
    reason: `${label} does not confirm compaction; the new size shows after your next message`,
    result: {
      tokensBefore: reported ?? params.tokensBefore ?? 0,
      sessionId: params.sessionId,
      details: { backend: "acpx", pending: true },
    },
  };
}
