import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import {
  readRunFailureNotice,
  type RunFailureNotice,
} from "../../../../src/shared/run-failure-notice.js";
import type { GatewaySessionRow } from "../../api/types.ts";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { isRealUserInput } from "../../lib/chat/message-normalizer.ts";
import {
  chatOutboxDeliveryKey,
  readRetiredOutboxFailureRuns,
  type ChatComposerScope,
} from "../../lib/chat/outbox-store.ts";
import { resolveUiConversationIdentity } from "../../lib/sessions/session-key.ts";
import { chatFailureEvidence, readChatFailureEvidence } from "./chat-failure-evidence.ts";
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

export function readInlineFailuresBeforeSend(host: ChatComposerScope, sessionKey: string) {
  return readChatFailureEvidence(host, sessionKey)?.pending;
}

export function projectChatFailureRetirements(
  props: FailureRetirementInput,
  queue: readonly ChatQueueItem[],
) {
  const state = props.historyState;
  const scope = state && resolveUiConversationIdentity(state, props.sessionKey);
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
        if (candidate && readCapabilityDependentInlineTitle(candidate)) {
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
    const session = chatOutboxDeliveryKey(state, scope);
    let sessions = chatFailureEvidence.get(state);
    let evidence = sessions?.get(session);
    const notice = latestNotice;
    if (notice && props.hasFreeTierFailureRecovery && !retired.has(notice.runId)) {
      const rich = props.hasFreeTierFailureRecovery(notice);
      if (!sessions) {
        sessions = new Map();
        chatFailureEvidence.set(state, sessions);
      }
      if (!evidence) {
        const decision = new Map<string, boolean>();
        evidence = {
          decision,
          pending: [],
          async settle(entries, event) {
            if (
              !this.pending.length ||
              (event.type === "messagePersisted" && !isRealUserInput(event.message))
            ) {
              return;
            }
            try {
              const { settleInlineChatFailures } = await retryControlUiImport(
                () => import("./chat-failure-history-persistence.runtime.ts"),
              );
              if (session === chatOutboxDeliveryKey(state, scope)) {
                settleInlineChatFailures(state, scope, entries, decision);
              }
            } catch {}
          },
        };
        sessions.set(session, evidence);
      }
      evidence.decision.set(notice.runId, !rich && evidence.decision.get(notice.runId) !== false);
    }
    if (evidence) {
      for (const runId of retired) {
        if (evidence.decision.get(runId)) {
          inline.add(runId);
        } else {
          evidence.decision.delete(runId);
        }
      }
      evidence.pending = failures.filter(
        (runId, index) => index >= retireThrough && evidence.decision.get(runId),
      );
      if (evidence.decision.size === 0) {
        sessions?.delete(session);
      }
    }
  }
  return (runId: string) =>
    retired.has(runId) ? (inline.has(runId) ? "inline" : "hidden") : undefined;
}
