import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { projectAssistantDisplayContent } from "../../../../src/shared/assistant-display-content.js";
import {
  isSilentAssistantTranscriptMessage,
  readTerminalSourceReplyDeliveryMirror,
} from "../../../../src/shared/chat-message-content.js";
import {
  readRunFailureNotice,
  type RunFailureNotice,
} from "../../../../src/shared/run-failure-notice.js";
import type { GatewaySessionRow } from "../../api/types.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { isRealUserInput, resolveMessageRole } from "../../lib/chat/message-normalizer.ts";
import { isVisibleChatHistoryMessage } from "../../lib/chat/message-visibility.ts";
import {
  readRetiredOutboxFailureRuns,
  type ChatComposerScope,
} from "../../lib/chat/outbox-store.ts";
import { resolveStoredUiConversationIdentity } from "../../lib/sessions/session-key.ts";
import {
  assistantMessageCanOwnTurnActions,
  resolveAssistantReplyPhase,
} from "./chat-assistant-reply.ts";
import {
  chatFailureEvidenceForScope,
  ensureChatFailureEvidence,
  forgetEmptyChatFailureEvidence,
} from "./chat-failure-evidence.ts";
import { transcriptRunId } from "./chat-thread-run-identity.ts";
import { readCapabilityDependentInlineTitle } from "./components/chat-failure-text.ts";
import { chatFailureRunId, type ChatRunError } from "./run-lifecycle.ts";

type FailureRetirementInput = {
  historyState?: ChatComposerScope;
  sessionKey: string;
  messages: readonly unknown[];
  runError?: ChatRunError | null;
  selectedSession: GatewaySessionRow | undefined;
  connected: boolean;
  runActive?: boolean;
  hasFreeTierFailureRecovery?: (notice: RunFailureNotice) => boolean;
};

function isDeliveredTerminalAnswer(message: Record<string, unknown> | null): boolean {
  const provenance = asNullableRecord(message?.provenance);
  const deliveryMirror = asNullableRecord(message?.openclawDeliveryMirror);
  const display = message && projectAssistantDisplayContent(message);
  return Boolean(
    message &&
    resolveMessageRole(message) === "assistant" &&
    message.display !== false &&
    message.endTurn !== false &&
    (deliveryMirror?.kind !== "message-tool-source-reply" || deliveryMirror.final === true) &&
    !message.openclawRunError &&
    provenance?.kind !== "internal_system" &&
    provenance?.kind !== "inter_session" &&
    asNullableRecord(message["__openclaw"])?.silentTurnActivity !== true &&
    (message.channel === undefined || message.channel === "final") &&
    (message.stopReason === "stop" ||
      resolveAssistantReplyPhase(message) === "final_answer" ||
      readTerminalSourceReplyDeliveryMirror(message)) &&
    isVisibleChatHistoryMessage(display) &&
    !isSilentAssistantTranscriptMessage(display) &&
    assistantMessageCanOwnTurnActions(message) &&
    (display === message || assistantMessageCanOwnTurnActions(display)),
  );
}

export function projectChatFailureRetirements(
  props: FailureRetirementInput,
  queue: readonly ChatQueueItem[],
) {
  const state = props.historyState;
  const scope = state && resolveStoredUiConversationIdentity(state, props.sessionKey);
  let evidence = state && scope ? chatFailureEvidenceForScope(state, scope) : undefined;
  const stored = state && scope ? readRetiredOutboxFailureRuns(state, scope) : [];
  const inline = new Set<string>();
  const retired = new Set(
    stored.map((entry) => {
      if (typeof entry === "string") {
        return entry;
      }
      inline.add(entry.runId);
      return entry.runId;
    }),
  );
  for (const runId of evidence?.memoryRetired ?? []) {
    retired.add(runId);
  }
  for (const item of queue) {
    if (item.supersededFailureRunId) {
      retired.add(item.supersededFailureRunId);
    }
  }
  const latest = chatFailureRunId(props.runError, props.selectedSession);
  const failures: string[] = [];
  const resultFailures = new Set<string>();
  const resultRetired = new Set<string>();
  let retireThrough = 0;
  let latestNotice: RunFailureNotice | undefined;
  for (const entry of props.messages) {
    const message = asNullableRecord(entry);
    const notice = asNullableRecord(message?.openclawRunError);
    const runId = notice?.runId;
    if (typeof runId === "string") {
      failures.push(runId);
      const candidate = readRunFailureNotice(message, { audience: "desktop" });
      if (candidate) {
        if (readCapabilityDependentInlineTitle(candidate)) {
          if (runId === latest && props.connected && !props.runActive) {
            latestNotice = candidate;
          }
        } else {
          resultFailures.add(runId);
        }
      }
    }
    if ((typeof runId === "string" && retired.delete(runId)) || isRealUserInput(message)) {
      retireThrough = failures.length;
      resultFailures.clear();
    }
    if (resultFailures.size > 0 && isDeliveredTerminalAnswer(message)) {
      const resultRunId =
        readTerminalSourceReplyDeliveryMirror(message)?.sourceTurnId ?? transcriptRunId(message);
      if (resultRunId && resultFailures.delete(resultRunId)) {
        resultRetired.add(resultRunId);
      }
    }
  }
  for (let index = 0; index < retireThrough; index++) {
    retired.add(failures[index]!);
  }
  if (state && scope) {
    const notice = latestNotice;
    if (notice && props.hasFreeTierFailureRecovery && !retired.has(notice.runId)) {
      evidence ??= ensureChatFailureEvidence(state, scope);
      evidence.decision.set(
        notice.runId,
        !props.hasFreeTierFailureRecovery(notice) && evidence.decision.get(notice.runId) !== false,
      );
    }
    if (evidence) {
      const { decision } = evidence;
      for (const runId of retired) {
        if (decision.get(runId)) {
          inline.add(runId);
        } else {
          decision.delete(runId);
        }
      }
      evidence.pending = failures.filter(
        (runId, index) => index >= retireThrough && decision.get(runId),
      );
      forgetEmptyChatFailureEvidence(state, scope, evidence);
    }
  }
  return (runId: string) =>
    retired.has(runId)
      ? inline.has(runId)
        ? "inline"
        : "hidden"
      : resultRetired.has(runId)
        ? "hidden"
        : undefined;
}
