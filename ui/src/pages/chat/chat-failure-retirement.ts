import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import {
  readRunFailureNotice,
  type RunFailureNotice,
} from "../../../../src/shared/run-failure-notice.js";
import type { GatewaySessionRow } from "../../api/types.ts";
import type { ChatQueueItem, ChatRunError } from "../../lib/chat/chat-types.ts";
import { isRealUserInput } from "../../lib/chat/message-normalizer.ts";
import {
  readRetiredOutboxFailureRuns,
  type ChatComposerScope,
} from "../../lib/chat/outbox-store.ts";
import { resolveStoredUiConversationIdentity } from "../../lib/sessions/session-key.ts";
import {
  chatFailureEvidenceForScope,
  ensureChatFailureEvidence,
  forgetEmptyChatFailureEvidence,
} from "./chat-failure-evidence.ts";
import { readCapabilityDependentInlineTitle } from "./components/chat-failure-text.ts";
import { chatFailureRunId } from "./run-lifecycle.ts";

type FailureRetirementInput = {
  historyState?: ChatComposerScope;
  sessionKey: string;
  messages: readonly unknown[];
  runError?: ChatRunError | null;
  selectedSession: GatewaySessionRow | undefined;
  connected: boolean;
  pausedQueueIds?: ReadonlySet<string>;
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
  const next = queue[0];
  const advancing =
    props.connected &&
    next &&
    !next.sendError &&
    !next.localCommandName &&
    !next.queueMode &&
    !next.waitingForInjection &&
    !props.pausedQueueIds?.has(next.id) &&
    (next.sendState === "waiting-idle" || next.sendState === "sending");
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
  const notice = latestNotice && !retired.has(latestNotice.runId) ? latestNotice : undefined;
  if (
    notice &&
    advancing &&
    props.runError?.runId === notice.runId &&
    next.sendRunId !== notice.runId &&
    notice.cause?.rateLimitResetAt === undefined
  ) {
    inline.add(notice.runId);
    if (state && scope && next.sendState === "sending") {
      evidence ??= ensureChatFailureEvidence(state, scope);
      evidence.decision.set(notice.runId, true);
    }
  }
  if (state && scope) {
    if (notice && props.hasFreeTierFailureRecovery && readCapabilityDependentInlineTitle(notice)) {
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
    inline.has(runId) ? "inline" : retired.has(runId) ? "hidden" : undefined;
}
