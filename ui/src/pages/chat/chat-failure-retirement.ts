import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import {
  readRunFailureNotice,
  type RunFailureNotice,
} from "../../../../src/shared/run-failure-notice.js";
import type { GatewaySessionRow } from "../../api/types.ts";
import type { ChatQueueItem, ChatRunError } from "../../lib/chat/chat-types.ts";
import { isRealUserInput } from "../../lib/chat/message-normalizer.ts";
import { readRetiredOutboxFailureRuns } from "../../lib/chat/outbox-store.ts";
import { resolveStoredUiConversationIdentity } from "../../lib/sessions/session-key.ts";
import {
  chatFailureEvidenceForScope,
  ensureChatFailureEvidence,
  forgetEmptyChatFailureEvidence,
} from "./chat-failure-evidence.ts";
import { chatOutboxHead } from "./chat-outbox-drain.ts";
import type { ChatQueueScopedSessionHost } from "./chat-queue.ts";
import { readCapabilityDependentInlineTitle } from "./components/chat-failure-text.ts";
import { isQueuedMessageBeingEdited } from "./queued-message-edit.ts";
import { chatFailureRunId } from "./run-lifecycle.ts";

type FailureRetirementInput = {
  historyState?: ChatQueueScopedSessionHost;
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
  gatewayFollowUp = false,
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
  let retireThrough = 0;
  let latestNotice: RunFailureNotice | undefined;
  for (const entry of props.messages) {
    const message = asNullableRecord(entry);
    const notice = asNullableRecord(message?.openclawRunError);
    const runId = notice?.runId;
    if (typeof runId === "string") {
      failures.push(runId);
      if (runId === latest && props.connected && !props.runActive) {
        const candidate = readRunFailureNotice(message, { audience: "desktop" });
        if (candidate) {
          latestNotice = candidate;
        }
      }
    }
    if ((typeof runId === "string" && retired.delete(runId)) || isRealUserInput(message)) {
      retireThrough = failures.length;
    }
  }
  for (let index = 0; index < retireThrough; index++) {
    retired.add(failures[index]!);
  }
  if (state && scope) {
    const notice = latestNotice && !retired.has(latestNotice.runId) ? latestNotice : undefined;
    const next = notice && chatOutboxHead(state, queue, () => true, scope);
    const failedRun = props.runError?.runId;
    if (
      gatewayFollowUp &&
      failedRun &&
      props.connected &&
      !retired.has(failedRun) &&
      !props.runError?.failureCause?.rateLimitResetAt &&
      !notice?.cause?.rateLimitResetAt
    ) {
      inline.add(failedRun);
      evidence ??= ensureChatFailureEvidence(state, scope);
      evidence.decision.set(failedRun, true);
    } else if (
      notice &&
      next &&
      failedRun === notice.runId &&
      next.sendRunId !== notice.runId &&
      notice.cause?.rateLimitResetAt === undefined &&
      !next.sendError &&
      !next.localCommandName &&
      !next.queueMode &&
      !next.waitingForInjection &&
      (next.sendState === "waiting-idle" || next.sendState === "sending") &&
      !isQueuedMessageBeingEdited(state, next.id)
    ) {
      inline.add(notice.runId);
      if (next.sendState === "sending") {
        evidence ??= ensureChatFailureEvidence(state, scope);
        evidence.decision.set(notice.runId, true);
      }
    } else if (
      notice &&
      props.hasFreeTierFailureRecovery &&
      readCapabilityDependentInlineTitle(notice)
    ) {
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
      if (props.runActive) {
        for (const runId of evidence.pending) {
          inline.add(runId);
        }
      }
      forgetEmptyChatFailureEvidence(state, scope, evidence);
    }
  }
  return (runId: string) =>
    inline.has(runId) ? "inline" : retired.has(runId) ? "hidden" : undefined;
}
