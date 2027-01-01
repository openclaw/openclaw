import { isDeepStrictEqual } from "node:util";
import type { AcpSession } from "@openclaw/acp-core/types";
import { isValidAgentId } from "@openclaw/normalization-core/agent-id";
import type { AgentsListResult } from "../../packages/gateway-protocol/src/index.js";
import type { ModelsListResult } from "../../packages/gateway-protocol/src/schema/model-catalog.js";
import type { GatewayClient } from "../gateway/client.js";
import type { SessionSnapshot } from "./translator.presentation.js";

function availableModels({ models }: ModelsListResult) {
  const choices = new Map<string, string>();
  for (const model of models) {
    if (
      model.available === false ||
      model.manualSelectionAllowed === false ||
      model.unavailableReason ||
      !model.provider ||
      !model.id
    ) {
      continue;
    }
    const value = `${model.provider}/${model.id}`;
    choices.set(value, model.name ? `${model.name} (${model.provider})` : value);
  }
  return Array.from(choices, ([value, name]) => ({ value, name }));
}

export class SessionSelectors {
  private readonly drafts = new WeakSet<AcpSession>();
  private readonly published = new WeakMap<
    AcpSession,
    Pick<SessionSnapshot, "configOptions" | "modelRef">
  >();
  constructor(private readonly gateway: GatewayClient) {}

  allowAgentSelection(session: AcpSession) {
    this.drafts.add(session);
  }

  pin(session: AcpSession) {
    if (!this.drafts.delete(session)) {
      return undefined;
    }
    const previous = this.published.get(session);
    if (previous?.configOptions.some((o) => o.id === "agent")) {
      previous.configOptions = previous.configOptions.filter((o) => o.id !== "agent");
      return previous.configOptions;
    }
    return undefined;
  }

  private async agents(session: AcpSession) {
    if (!this.drafts.has(session)) {
      return undefined;
    }
    const { agents, defaultId } = await this.gateway.request<AgentsListResult>("agents.list", {});
    const currentValue = /^agent:([^:]+):/u.exec(session.sessionKey)?.[1] ?? defaultId;
    const options = agents
      .filter((a) => isValidAgentId(a.id))
      .map((a) => ({ value: a.id, name: a.name || a.id }));
    if (options.length > 1 && options.some((o) => o.value === currentValue)) {
      return {
        type: "select",
        id: "agent",
        name: "Agent",
        description:
          "Choose an agent before sending the first prompt. Changing agents starts a fresh Gateway session.",
        currentValue,
        options,
      } as const;
    }
    return undefined;
  }

  private async models(session: AcpSession) {
    const result = await this.gateway.request<ModelsListResult>("models.list", {
      sessionKey: session.sessionKey,
    });
    return result.supportsSessionModelSelection === true ? availableModels(result) : [];
  }

  current(session: AcpSession) {
    return this.published.get(session);
  }

  async refresh(session: AcpSession, snapshot: SessionSnapshot) {
    await this.prepare(session, snapshot);
    this.published.set(session, snapshot);
  }

  private async prepare(session: AcpSession, snapshot: SessionSnapshot) {
    const [agent, models] = await Promise.all([
      this.agents(session).catch(() => undefined),
      snapshot.modelRef ? this.models(session).catch(() => []) : [],
    ]);
    const currentValue = snapshot.modelRef;
    if (currentValue && models.length > 0) {
      snapshot.configOptions.unshift({
        type: "select",
        id: "model",
        category: "model",
        name: "Model",
        currentValue,
        ...(!models.some((m) => m.value === currentValue)
          ? { description: `Current automatic model: ${currentValue}` }
          : {}),
        options: models,
      });
    }
    if (agent && this.drafts.has(session)) {
      snapshot.configOptions.unshift(agent);
    }
  }

  async refreshAfterPrompt(
    session: AcpSession,
    snapshot: SessionSnapshot,
    previous: ReturnType<SessionSelectors["current"]>,
  ) {
    if (!previous || !snapshot.modelRef || previous !== this.current(session)) {
      return false;
    }
    const model = previous.configOptions.find((option) => option.id === "model");
    if (model && previous.modelRef === snapshot.modelRef) {
      snapshot.configOptions.unshift(model);
    } else {
      await this.prepare(session, snapshot);
    }
    if (
      previous !== this.current(session) ||
      isDeepStrictEqual(previous.configOptions, snapshot.configOptions)
    ) {
      return false;
    }
    this.published.set(session, snapshot);
    return true;
  }

  async validate(session: AcpSession, id: string, value: string | boolean) {
    const option = this.published.get(session)?.configOptions.find((o) => o.id === id);
    if (
      typeof value !== "string" ||
      option?.type !== "select" ||
      !option.options.some((o) => "value" in o && o.value === value)
    ) {
      throw new Error(`Unavailable ACP ${id} selection`);
    }
    if (id === "agent") {
      const roster = await this.agents(session);
      if (!roster?.options.some((o) => o.value === value)) {
        throw new Error("Agent is not available");
      }
      return roster.currentValue !== value;
    }
    if (id === "model" && !(await this.models(session)).some((o) => o.value === value)) {
      throw new Error("Model is not available");
    }
    return false;
  }
}
