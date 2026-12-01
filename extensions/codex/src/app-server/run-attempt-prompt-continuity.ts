import type { AgentMessage } from "openclaw/plugin-sdk/agent-core";
import { isSilentReplyText } from "openclaw/plugin-sdk/reply-runtime";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  CodexContextAttachmentError,
  isCodexDurableCustomMessage,
  type projectContextEngineAssemblyForCodex,
} from "./context-engine-projection.js";
import type { CodexAttemptContext } from "./run-attempt-context.js";
import { readMirrorIdentity } from "./upstream-prompt-provenance.js";

/** Restore attachments within the history allowance, using the current Telegram turn to select older images. */
export async function prepareCodexHistoryMedia(
  params: CodexAttemptContext["runtime"]["connection"]["params"],
  currentUserTurnIdempotencyKey: string | undefined,
  admittedMessage: AgentMessage | undefined,
  assertCurrent: () => void,
) {
  const isTelegram = (params.messageChannel ?? params.messageProvider) === "telegram";
  const currentMedia =
    isTelegram && currentUserTurnIdempotencyKey && admittedMessage && !params.images?.length
      ? await params.hostCapabilities.prepareContextMedia?.({
          message: (await params.userTurnTranscriptRecorder?.resolveMessage()) ?? admittedMessage,
          maxChars: 0,
        })
      : undefined;
  assertCurrent();
  const imageHistory: "none" | "latest-turn" | undefined = isTelegram
    ? params.images?.length || currentMedia?.hasImageAttachments
      ? "none"
      : "latest-turn"
    : undefined;
  const prepareFileContext: NonNullable<
    Parameters<typeof projectContextEngineAssemblyForCodex>[0]["prepareFileContext"]
  > = async (message, maxChars) => {
    const prepare = params.hostCapabilities.prepareContextMedia;
    if (!prepare) {
      throw new CodexContextAttachmentError(
        "Saved attachments require a newer OpenClaw host. Update the Gateway and Codex plugin together, then retry.",
      );
    }
    try {
      const files = await prepare({ message, maxChars });
      assertCurrent();
      return files;
    } catch (error) {
      assertCurrent();
      throw new CodexContextAttachmentError(
        "Saved attachment preparation failed. Retry the request after checking the attachment source.",
        { cause: error },
      );
    }
  };
  return { imageHistory, prepareFileContext };
}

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

/** Compact silent notifications, not their results: a later report may still need every value. */
export function selectFreshHistory(messages: readonly AgentMessage[]): AgentMessage[] {
  const history: AgentMessage[] = [];
  // Projection retains a bounded suffix. A duplicate must point forward to a retained copy.
  const outputs = new Map<string, number>();
  for (let index = messages.length - 1; index >= 0; index--) {
    const reply = messages[index]!;
    const result = compactSilentExecSuccess(messages[index - 1], reply, index, outputs);
    if (result) {
      history.push(result);
      index--;
    } else {
      history.push(reply);
    }
  }
  return history.toReversed();
}

function compactSilentExecSuccess(
  notice: AgentMessage | undefined,
  reply: AgentMessage,
  number: number,
  outputs: Map<string, number>,
) {
  if (
    notice?.role !== "user" ||
    typeof notice.content !== "string" ||
    reply.role !== "assistant" ||
    reply.stopReason !== "stop" ||
    reply.content.length !== 1 ||
    reply.content[0]?.type !== "text" ||
    !isSilentReplyText(reply.content[0].text) ||
    "openclawDisplayContent" in reply
  ) {
    return undefined;
  }
  const provenance = asOptionalRecord("provenance" in notice ? notice.provenance : undefined);
  const promptId = readMirrorIdentity(notice);
  if (
    provenance?.kind !== "internal_system" ||
    provenance.sourceTool !== "exec" ||
    asOptionalRecord(Reflect.get(notice, "__openclaw"))?.media ||
    asOptionalRecord(Reflect.get(reply, "__openclaw"))?.media ||
    !promptId?.endsWith(":prompt") ||
    readMirrorIdentity(reply) !== `${promptId.slice(0, -":prompt".length)}:assistant` ||
    /\nExec (?:completed|failed) \(/u.test(notice.content)
  ) {
    return undefined;
  }
  const match = /^Exec completed \(([^,()\n]+, code 0(?:, [^()\n]+)?)\)/u.exec(notice.content);
  if (!match) {
    return undefined;
  }
  let output = notice.content.slice(match[0].length);
  const later = outputs.get(output);
  if (later === undefined) {
    outputs.set(output, number);
  } else {
    const reference = `: same output as #${later}`;
    if (reference.length < output.length) {
      output = reference;
    }
  }
  return {
    ...notice,
    content: `Silent exec #${number} (${match[1]})${output}`,
  };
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
