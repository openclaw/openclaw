import type { AgentMessage } from "openclaw/plugin-sdk/agent-core";
import { isSilentReplyText } from "openclaw/plugin-sdk/reply-runtime";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { isCodexDurableCustomMessage } from "./context-engine-projection.js";
import { readMirrorIdentity } from "./upstream-prompt-provenance.js";

/** Native continuity reported to authorized prompt hooks, decided by the thread binding owner. */
export function resolveCodexPromptContinuity(params: {
  initialNativeThreadId?: string;
  nativeThreadAction?: "started" | "resumed" | "forked";
  currentNativeThreadId?: string;
  historyIncluded: boolean;
}) {
  const resumed = params.nativeThreadAction
    ? params.nativeThreadAction !== "started"
    : Boolean(params.currentNativeThreadId);
  return {
    // A started thread replaced the binding this attempt began with: rotation or failed resume.
    state: resumed ? "resumed" : params.initialNativeThreadId ? "invalidated" : "fresh",
    history: params.historyIncluded ? "included" : "none",
  } as const;
}

/** A fresh thread may only have an answer left in the bounded window; tools alone are not continuity. */
export function hasCodexContinuity(messages: readonly AgentMessage[], freshThread: boolean) {
  return messages.some(
    (message) =>
      message.role === "user" ||
      isCodexDurableCustomMessage(message) ||
      (freshThread &&
        (message.role === "compactionSummary" ||
          message.role === "branchSummary" ||
          (message.role === "assistant" &&
            message.content.some((part) => part.type === "text" && part.text.trim())))),
  );
}

/** Fresh threads need the latest routine result, not every settled output tail. */
export function selectFreshHistory(messages: readonly AgentMessage[]): AgentMessage[] {
  let keptSilentSuccess = false;
  const history: AgentMessage[] = [];
  for (let index = messages.length - 1; index >= 0; index--) {
    const reply = messages[index]!;
    const notice = messages[index - 1];
    if (notice && isSilentExecSuccess(notice, reply)) {
      if (keptSilentSuccess) {
        index--;
        continue;
      }
      keptSilentSuccess = true;
    }
    history.push(reply);
  }
  return history.toReversed();
}

function isSilentExecSuccess(notice: AgentMessage, reply: AgentMessage): boolean {
  if (
    notice.role !== "user" ||
    reply.role !== "assistant" ||
    reply.stopReason !== "stop" ||
    reply.content.length !== 1 ||
    reply.content[0]?.type !== "text" ||
    !isSilentReplyText(reply.content[0].text) ||
    "openclawDisplayContent" in reply ||
    typeof notice.content !== "string"
  ) {
    return false;
  }
  const provenance = asOptionalRecord("provenance" in notice ? notice.provenance : undefined);
  const promptId = readMirrorIdentity(notice);
  return (
    provenance?.kind === "internal_system" &&
    provenance.sourceTool === "exec" &&
    !asOptionalRecord(Reflect.get(notice, "__openclaw"))?.media &&
    promptId?.endsWith(":prompt") === true &&
    readMirrorIdentity(reply) === `${promptId.slice(0, -":prompt".length)}:assistant` &&
    /^Exec completed \([^,\n]+, code 0(?:, [^)\n]+)?\)/u.test(notice.content) &&
    // Batched results and output resembling another result are ambiguous; keep them verbatim.
    !/\nExec (?:completed|failed) \(/u.test(notice.content)
  );
}

/** Visible local conversation a resumed native thread has not seen yet. */
export function selectCodexStaleBindingDelta(
  messages: readonly AgentMessage[],
  binding: { threadId: string; historyCoveredThrough?: string },
) {
  const cutoff = Date.parse(binding.historyCoveredThrough ?? "");
  const nativeThreadPrefix = `codex-app-server:${binding.threadId}:`;
  return messages.filter((message) => {
    if (
      message.role !== "user" &&
      message.role !== "assistant" &&
      !isCodexDurableCustomMessage(message)
    ) {
      return false;
    }
    const mirrorIdentity = readMirrorIdentity(message);
    const timestamp =
      typeof message.timestamp === "number"
        ? message.timestamp
        : typeof message.timestamp === "string"
          ? Date.parse(message.timestamp)
          : Number.NaN;
    return (
      !(
        "idempotencyKey" in message &&
        typeof message.idempotencyKey === "string" &&
        message.idempotencyKey.startsWith(nativeThreadPrefix)
      ) &&
      // Origin alone does not imply coverage: temporary threads and host-admitted
      // user rows belong in the unseen delta. Unqualified rows rely on the cutoff.
      !mirrorIdentity?.startsWith(nativeThreadPrefix) &&
      Number.isFinite(timestamp) &&
      timestamp > (Number.isFinite(cutoff) ? cutoff : 0)
    );
  });
}
