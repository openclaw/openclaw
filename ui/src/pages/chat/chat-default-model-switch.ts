import { splitTrailingAuthProfile } from "../../../../src/agents/model-ref-profile.js";
import type { RunFailureNotice } from "../../../../src/shared/run-failure-notice.js";
import { buildQualifiedChatModelValue } from "../../lib/chat/model-ref.ts";
import { resolveChatModelSelectValues } from "../../lib/chat/model-select-state.ts";
import {
  isSessionRuntimePinned,
  resolveModelRuntimeEntry,
} from "../../lib/model-runtime-choice.ts";
import { readChatSettingsTargetRow, switchChatModel } from "./chat-session.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { readChatModelCatalogState } from "./chat-state-refresh.ts";
import { chatFailureRunId, hasDirectSessionRun } from "./run-lifecycle.ts";

export function createFailedChatModelSwitch(
  host: ChatPageHost,
  failure: RunFailureNotice,
  agentDefaultModel: string | undefined,
  ownsSelection: () => boolean,
): (() => Promise<boolean>) | undefined {
  const sessionKey = host.sessionKey;
  const provider = failure.cause?.provider;
  if (!provider || host.chatModelSwitchPromises[sessionKey]) {
    return undefined;
  }
  const readTarget = () => {
    const row = readChatSettingsTargetRow(host, sessionKey);
    if (
      !ownsSelection() ||
      !row?.sessionId ||
      row.archived ||
      row.providerReview ||
      row.modelOverrideSource !== "user" ||
      row.modelSelectionLocked ||
      row.modelProvider !== provider ||
      chatFailureRunId(host.chatRunError, row) !== failure.runId ||
      host.chatSending ||
      host.chatStream !== null ||
      hasDirectSessionRun(host)
    ) {
      return undefined;
    }
    const catalog = readChatModelCatalogState(host);
    if (catalog.status !== "ready" || !catalog.hasSnapshot) {
      return undefined;
    }
    const { currentOverride, defaultModel } = resolveChatModelSelectValues({
      activeSession: row,
      agentDefaultModel,
      chatModelCatalog: host.chatModelCatalog,
      modelSelectionPolicy: host.chatModelSelectionPolicy,
      modelOverrides: {},
      sessionKey,
      sessionsResult: host.sessionsResult ?? null,
    });
    const current = splitTrailingAuthProfile(currentOverride);
    const entry = host.chatModelCatalog.find(
      (model) =>
        model.provider === provider &&
        buildQualifiedChatModelValue(model.id, provider) === defaultModel,
    );
    const pin = isSessionRuntimePinned(row.agentRuntime) ? row.agentRuntime?.id : undefined;
    const runtime = resolveModelRuntimeEntry(entry, pin);
    if (
      !current.model ||
      current.model === defaultModel ||
      entry?.available !== true ||
      entry.manualSelectionAllowed === false ||
      runtime?.available !== true ||
      runtime.manualSelectionAllowed === false
    ) {
      return undefined;
    }
    return { currentOverride, defaultModel, profile: current.profile, pin };
  };
  const target = readTarget();
  if (!target) {
    return undefined;
  }
  return () => {
    if (host.chatModelSwitchPromises[sessionKey]) {
      return Promise.resolve(false);
    }
    return switchChatModel(
      host,
      target.profile ? `${target.defaultModel}@${target.profile}` : target.defaultModel,
      sessionKey,
      undefined,
      agentDefaultModel,
      () => {
        const next = readTarget();
        return (
          next?.currentOverride === target.currentOverride &&
          next.defaultModel === target.defaultModel &&
          next.pin === target.pin
        );
      },
    );
  };
}
