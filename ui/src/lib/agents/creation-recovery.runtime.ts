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

async function readSavedAgent(
  client: GatewayBrowserClient,
  attempt: AgentCreationAttempt,
): Promise<AgentCreationResult | undefined> {
  const snapshot = await client.request<ConfigSnapshot>("config.get", {});
  const config = snapshot?.sourceConfig;
  if (!snapshot?.valid || !snapshot.exists || snapshot.writeError || !isRecord(config)) {
    throw new Error(t("agentChip.rosterUnavailable"));
  }
  const entries = isRecord(config.agents) ? config.agents.entries : undefined;
  const entry = isRecord(entries) ? entries[attempt.agentId] : undefined;
  if (!isRecord(entry)) {
    return undefined;
  }
  const mainKey = isRecord(config.session) ? config.session.mainKey : undefined;
  const sessionKey = buildAgentMainSessionKey({
    agentId: attempt.agentId,
    mainKey: typeof mainKey === "string" ? mainKey : undefined,
  });
  const history = await client
    .request<{ messages?: unknown[] }>("chat.history", { sessionKey, limit: 1 })
    .catch(() => undefined);
  return {
    agentId: attempt.agentId,
    name: typeof entry.name === "string" && entry.name.trim() ? entry.name : attempt.name,
    onboarding: history?.messages?.length
      ? { sessionKey, status: "completed" }
      : { sessionKey, status: "error", error: t("agentChip.creationRecovered") },
  };
}

async function executeAgentCreation(
  client: GatewayBrowserClient,
  attempt: AgentCreationAttempt,
  previous: boolean,
  attempts: Map<string, AgentCreationAttempt>,
  isCurrent: () => boolean,
): Promise<AgentCreationResult | null> {
  let created = attempt.receipt ?? (previous ? await readSavedAgent(client, attempt) : undefined);
  if (!created && isCurrent()) {
    try {
      created = await client.request<AgentCreationResult>("agents.create", {
        agentId: attempt.agentId,
        name: attempt.name,
        ...(attempt.avatar ? { avatar: attempt.avatar } : {}),
        onboarding: true,
        locale: i18n.getRequestedLocale(),
      });
      attempt.receipt = created;
    } catch (error) {
      created = isCurrent()
        ? await readSavedAgent(client, attempt).catch(() => undefined)
        : undefined;
      if (!created && isCurrent()) {
        throw error;
      }
    }
  }
  if (!created || !isCurrent()) {
    return null;
  }
  if (attempts.get(client.gatewayUrl) === attempt) {
    attempts.delete(client.gatewayUrl);
  }
  return created;
}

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
