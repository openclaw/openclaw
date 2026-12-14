import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import {
  readRunFailureNotice,
  type RunFailureNotice,
} from "../../../../src/shared/run-failure-notice.js";
import type { GatewayHelloOk } from "../../api/gateway.ts";
import type { GatewaySessionRow } from "../../api/types.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { isRealUserInput } from "../../lib/chat/message-normalizer.ts";
import {
  chatOutboxDeliveryKey,
  readRetiredOutboxFailureRuns,
  type ChatComposerScope,
} from "../../lib/chat/outbox-store.ts";
import { canPresentGatewayMethod, isGatewayMethodAdvertised } from "../../lib/gateway-methods.ts";
import { resolveUiConversationIdentity } from "../../lib/sessions/session-key.ts";
import type { ModelProviderSettingsAction } from "../model-providers/settings-action.ts";
import { readCapabilityDependentInlineTitle } from "./components/chat-failure-text.ts";
import { chatFailureRunId, type ChatRunError } from "./run-lifecycle.ts";

type FailureRetirementInput = {
  historyState?: ChatComposerScope & { hello: GatewayHelloOk | null };
  sessionKey: string;
  messages: readonly unknown[];
  runError?: ChatRunError | null;
  selectedSession: GatewaySessionRow | undefined;
  connected: boolean;
  runActive?: boolean;
  onChooseRunFailureModel?: (runId: string) => void;
  runFailureModelsAction?: (
    runId: string,
    provider: string,
  ) => ModelProviderSettingsAction | undefined;
  providerFailureContinue?: (notice: RunFailureNotice) => (() => void) | undefined;
};

type FailureEvidence = { decision: Map<string, boolean>; pending: readonly string[] };
const paneEvidence = new WeakMap<object, Map<string, FailureEvidence>>();

export function readInlineFailuresBeforeSend(host: ChatComposerScope, sessionKey: string) {
  return paneEvidence
    .get(host)
    ?.get(chatOutboxDeliveryKey(host, resolveUiConversationIdentity(host, sessionKey)))?.pending;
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
  let latestFailure: unknown;
  for (const entry of props.messages) {
    const message = asNullableRecord(entry);
    const notice = asNullableRecord(message?.openclawRunError);
    const runId = notice?.runId;
    if (typeof runId === "string") {
      failures.push(runId);
      if (
        runId === latest &&
        asNullableRecord(notice?.cause)?.code === "free_tier_client_restricted"
      ) {
        latestFailure = message;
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
    let sessions = paneEvidence.get(state);
    let evidence = sessions?.get(session);
    const notice =
      latestFailure && props.connected && !props.runActive
        ? readRunFailureNotice(latestFailure, { audience: "desktop" })
        : undefined;
    if (notice && !retired.has(notice.runId) && readCapabilityDependentInlineTitle(notice)) {
      const rich = Boolean(
        props.onChooseRunFailureModel ||
        (notice.cause && props.runFailureModelsAction?.(notice.runId, notice.cause.provider)) ||
        props.providerFailureContinue?.(notice),
      );
      const provablyInline =
        !rich &&
        props.selectedSession?.modelSelectionLocked === true &&
        isGatewayMethodAdvertised(state, "models.authStatus") !== null &&
        !canPresentGatewayMethod(state, "models.authStatus", "operator.read");
      if (rich || provablyInline) {
        if (!sessions) {
          sessions = new Map();
          paneEvidence.set(state, sessions);
        }
        if (!evidence) {
          evidence = { decision: new Map(), pending: [] };
          sessions.set(session, evidence);
        }
        if (!rich && evidence.decision.get(notice.runId) !== false) {
          evidence.decision.set(notice.runId, true);
        } else {
          evidence.decision.set(notice.runId, false);
        }
      }
    }
    if (evidence) {
      for (const runId of retired) {
        evidence.decision.delete(runId);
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
