import { randomUUID } from "node:crypto";
import type { AcpRuntimeTurnInput as AcpxRuntimeTurnInput } from "acpx/runtime";
import { consumeAcpTurnStream } from "openclaw/plugin-sdk/acp-runtime";
import type { AgentHarnessCompactResult } from "openclaw/plugin-sdk/agent-harness-runtime";
import type { AcpRuntimeHandle, AcpRuntimeTurnInput } from "../runtime-api.js";
import type { CompleteAcpRuntime } from "./runtime-proxy.js";

const COMPACT_REQUEST_MARK = ":acp-compact:";

export function lastRecordedRequestId(requestId: string | undefined): string | undefined {
  const index = requestId?.indexOf(COMPACT_REQUEST_MARK) ?? -1;
  return index < 0 ? requestId : requestId?.slice(0, index);
}

export async function sendAcpCompact(params: {
  runtime: CompleteAcpRuntime;
  handle: AcpRuntimeHandle;
  status: Awaited<ReturnType<CompleteAcpRuntime["getStatus"]>>;
  sessionId: string;
  tokensBefore?: number;
  label: string;
  focus?: string;
  signal?: AbortSignal;
  assertActive: () => void;
}): Promise<AgentHarnessCompactResult> {
  const { status, label, signal, assertActive } = params;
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
  let tokensAfter: number | undefined;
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
        tokensAfter = event.used;
      }
    },
  });
  assertActive();
  if (outcome.terminalStatus === "cancelled") {
    return {
      ok: false,
      compacted: false,
      reason: `${label} compaction was cancelled or timed out.`,
    };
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
    compacted: true,
    compactionKind: "native-harness",
    result: {
      tokensBefore: params.tokensBefore ?? 0,
      ...(tokensAfter !== undefined ? { tokensAfter } : {}),
      sessionId: params.sessionId,
    },
  };
}
