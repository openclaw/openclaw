import { isGatewayProtocolResponseError } from "@openclaw/gateway-client/browser";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { AgentsListResult, ConfigSnapshot, GatewayAgentRow } from "../../api/types.ts";
import { i18n, t } from "../../i18n/index.ts";
import { registerAgentCreationEnglish } from "../../i18n/locales/en-agent-creation.ts";
import { buildAgentMainSessionKey } from "../sessions/session-key.ts";
import type {
  AgentCreationAttempt,
  AgentCreationResult,
  AgentCreationRequest,
} from "./creation-recovery.ts";
import type { AgentsState } from "./index.ts";

registerAgentCreationEnglish();

/** Completion is synchronous once this interaction-only runtime has loaded. */
export function completeAgentCreation(
  state: Pick<AgentsState, "agentsList" | "recentlyCreatedAgentId" | "agentsError">,
  pending: { isCurrent: () => boolean; clear: () => void },
  created: GatewayAgentRow,
): void {
  if (!pending.isCurrent()) {
    return;
  }
  const roster = state.agentsList;
  if (roster) {
    const row = roster.agents.find((entry) => entry.id === created.id) ?? created;
    state.agentsList = {
      ...roster,
      agents: [row, ...roster.agents.filter((entry) => entry.id !== created.id)],
    };
  }
  state.recentlyCreatedAgentId = created.id;
  state.agentsError = null;
  pending.clear();
}

export class AgentCreationUncertainError extends Error {
  constructor() {
    super(t("agentChip.creationUncertain"));
    this.name = "AgentCreationUncertainError";
  }
}

/** Loaded after provisional navigation; the eager owner retains attempted identities. */
async function executeAgentCreation(
  client: GatewayBrowserClient,
  attempt: AgentCreationAttempt,
  previous: boolean,
  attempts: Map<string, AgentCreationAttempt>,
  isCurrent: () => boolean,
): Promise<AgentCreationResult | null> {
  if (!isCurrent()) {
    return null;
  }
  const target = client.gatewayUrl;
  let created = attempt.receipt;
  if (!previous) {
    attempts.set(target, attempt);
    try {
      created = await client.request<AgentCreationResult>("agents.create", {
        agentId: attempt.agentId,
        name: attempt.name,
        ...(attempt.avatar ? { avatar: attempt.avatar } : {}),
        ...(attempt.accessPreset ? { accessPreset: attempt.accessPreset } : {}),
        onboarding: true,
        locale: i18n.getRequestedLocale(),
      });
      attempt.receipt = created;
    } catch (error) {
      attempt.rejection = error;
      attempt.responseReceived = isGatewayProtocolResponseError(error);
    }
  }
  if (!isCurrent()) {
    return null;
  }
  // A missing row only proves failure after the original request has settled on the server.
  if (created === undefined || created === null) {
    let snapshot: ConfigSnapshot;
    try {
      snapshot = await client.request<ConfigSnapshot>("config.get", {});
    } catch {
      throw new AgentCreationUncertainError();
    }
    const config = snapshot?.sourceConfig;
    if (!snapshot?.valid || !snapshot.exists || snapshot.writeError || !isRecord(config)) {
      throw new AgentCreationUncertainError();
    }
    const entries = isRecord(config.agents) ? config.agents.entries : undefined;
    const entry = isRecord(entries) ? entries[attempt.agentId] : undefined;
    if (isRecord(entry)) {
      const mainKey = isRecord(config.session) ? config.session.mainKey : undefined;
      created = {
        agentId: attempt.agentId,
        name: typeof entry.name === "string" && entry.name.trim() ? entry.name : attempt.name,
        onboarding: {
          sessionKey: buildAgentMainSessionKey({
            agentId: attempt.agentId,
            mainKey: typeof mainKey === "string" ? mainKey : undefined,
          }),
          status: "error",
          error: t("agentChip.creationRecovered"),
        },
      };
    } else if (!attempt.responseReceived) {
      throw new AgentCreationUncertainError();
    }
  }
  if (!isCurrent()) {
    return null;
  }
  if (attempts.get(target) === attempt) {
    attempts.delete(target);
  }
  if (!created) {
    throw attempt.rejection;
  }
  return created;
}

/** Creation-only roster work stays lazy; the capability owns synchronous provisional navigation. */
export async function createAgentInRoster(
  state: Pick<AgentsState, "agentsError">,
  loadList: () => Promise<AgentsListResult | null>,
  creation: AgentCreationRequest,
  isCurrent: () => boolean,
): Promise<AgentCreationResult | null> {
  if (!isCurrent()) {
    return null;
  }
  const previous = await loadList();
  if (!isCurrent()) {
    return null;
  }
  if (!previous) {
    throw new Error(state.agentsError || t("agentChip.rosterUnavailable"));
  }
  // The creation owner verifies inference with the opening message before
  // persistence, then returns the saved conversation in the same receipt.
  const created = await executeAgentCreation(
    creation.client,
    creation.attempt,
    creation.previous,
    creation.attempts,
    isCurrent,
  );
  if (!created || !isCurrent()) {
    return null;
  }
  return created;
}
