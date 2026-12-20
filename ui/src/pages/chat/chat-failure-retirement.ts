import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { readTerminalSourceReplyDeliveryMirror } from "../../../../src/shared/chat-message-content.js";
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
import { assistantMessageCanOwnTurnActions } from "./chat-assistant-reply.ts";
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
  const awaitingAnswer = new Set<string>();
  let retireThrough = 0;
  let latestNotice: RunFailureNotice | undefined;
  for (const entry of props.messages) {
    const message = asNullableRecord(entry);
    const notice = asNullableRecord(message?.openclawRunError);
    const runId = notice?.runId;
    if (typeof runId === "string") {
      failures.push(runId);
      const candidate = readRunFailureNotice(message, { audience: "desktop" });
      const reason = candidate?.cause?.failoverReason;
      if (
        candidate &&
        !candidate.cause?.code &&
        (!reason || reason === "timeout" || reason === "unknown")
      ) {
        awaitingAnswer.add(runId);
      } else if (
        candidate &&
        runId === latest &&
        props.connected &&
        !props.runActive &&
        readCapabilityDependentInlineTitle(candidate)
      ) {
        latestNotice = candidate;
      }
    }
    if ((typeof runId === "string" && retired.delete(runId)) || isRealUserInput(message)) {
      retireThrough = failures.length;
      awaitingAnswer.clear();
    } else if (awaitingAnswer.size && message && resolveMessageRole(message) === "assistant") {
      const mirror = message.openclawDeliveryMirror;
      const answered = mirror
        ? readTerminalSourceReplyDeliveryMirror(message)?.sourceTurnId
        : transcriptRunId(message);
      const provenance = asNullableRecord(message.provenance)?.kind;
      if (
        answered &&
        awaitingAnswer.has(answered) &&
        !notice &&
        message.display !== false &&
        message.endTurn !== false &&
        provenance !== "internal_system" &&
        provenance !== "inter_session" &&
        asNullableRecord(message["__openclaw"])?.silentTurnActivity !== true &&
        (message.channel === undefined || message.channel === "final") &&
        isVisibleChatHistoryMessage(message) &&
        assistantMessageCanOwnTurnActions(message, !mirror)
      ) {
        awaitingAnswer.delete(answered);
        retired.add(answered);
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
    retired.has(runId) ? (inline.has(runId) ? "inline" : "hidden") : undefined;
}
