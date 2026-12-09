import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeStringEntries } from "@openclaw/normalization-core/string-normalization";
import type { FastMode, SkillStatusReport } from "../../api/types.ts";
import { resolveAgentSkillsFilter } from "../../lib/agents/display.ts";
import {
  buildModelChainSetting,
  readKnownAuthProfiles,
  validateModelChain,
  type ModelChainEntry,
} from "../../lib/agents/model-chain.ts";
import {
  currentConfigObject,
  type AgentConfigEntryTarget,
} from "../../lib/config/config-state-model.ts";
import type { RuntimeConfigCapability } from "../../lib/config/runtime-config-capability.ts";
import { isWorkshopSkill } from "../../lib/skills-shared.ts";

export function createAgentConfigActions(params: {
  getRuntimeConfig: () => RuntimeConfigCapability;
  getReport: () => SkillStatusReport | null;
  canUpdate: (agentId: string) => boolean;
  onPrimaryChanged: () => void;
}) {
  function edit(
    agentId: string,
    ensure: boolean,
    apply: (config: RuntimeConfigCapability, target: AgentConfigEntryTarget) => void,
  ) {
    if (!params.canUpdate(agentId)) {
      return false;
    }
    const config = params.getRuntimeConfig();
    const target = config.agentEntry(agentId, { ensure });
    if (target) {
      apply(config, target);
    }
    // Inherited no-op selections still retain their primary-change callback.
    return true;
  }
  function tools(agentId: string, values: Record<string, unknown>, ensure: boolean) {
    edit(agentId, ensure, (config, target) => {
      for (const [field, value] of Object.entries(values)) {
        stage(config, [...target.path, "tools", field], value);
      }
    });
  }
  function setFallbacks(
    agentId: string,
    field: "model" | "utilityModel",
    fallbacks: string[] | null,
  ) {
    return edit(agentId, fallbacks !== null, (config, target) => {
      stage(
        config,
        [...target.path, field],
        modelShape(
          existingModelParts(target.entry[field]).primary,
          fallbacks === null ? null : normalizeStringEntries(fallbacks),
        ),
      );
    });
  }
  return {
    models: {
      onModelChange: (agentId: string, modelId: string | null) => {
        if (
          edit(agentId, Boolean(modelId), (config, target) => {
            stage(
              config,
              [...target.path, "model"],
              modelShape(modelId, existingModelParts(target.entry.model).fallbacks),
            );
          })
        ) {
          params.onPrimaryChanged();
        }
      },
      onDecisionModelChange: (agentId: string, modelId: string | null) =>
        edit(agentId, modelId !== null, (config, target) =>
          stage(config, [...target.path, "decisionModel"], modelId ?? undefined),
        ),
      // null inherits the default primary; "" disables utility for this agent.
      // The agent's own utility fallbacks survive every choice.
      onUtilityModelChange: (agentId: string, modelId: string | null) =>
        edit(agentId, modelId !== null, (config, target) => {
          const { fallbacks } = existingModelParts(target.entry.utilityModel);
          stage(config, [...target.path, "utilityModel"], modelShape(modelId, fallbacks));
        }),
      // null inherits agents.defaults.subagents.model; own fallbacks and sibling settings survive.
      onSubagentModelChange: (agentId: string, modelId: string | null) =>
        edit(agentId, modelId !== null, (config, target) => {
          const subagents = asNullableRecord(target.entry.subagents);
          const { fallbacks } = existingModelParts(subagents?.model);
          const model = modelShape(modelId, fallbacks);
          const siblings = Object.keys(subagents ?? {}).some((key) => key !== "model");
          stage(
            config,
            [...target.path, "subagents", ...(model === undefined && !siblings ? [] : ["model"])],
            model,
          );
        }),
      onThinkingDefaultChange: (agentId: string, level: string | null) =>
        edit(agentId, level !== null, (config, target) =>
          stage(config, [...target.path, "thinkingDefault"], level ?? undefined),
        ),
      onFastModeDefaultChange: (agentId: string, mode: FastMode | null) =>
        edit(agentId, mode !== null, (config, target) =>
          stage(config, [...target.path, "fastModeDefault"], mode ?? undefined),
        ),
      onModelFallbacksChange: (agentId: string, fallbacks: string[] | null) =>
        setFallbacks(agentId, "model", fallbacks),
      onUtilityFallbacksChange: (agentId: string, fallbacks: string[] | null) =>
        setFallbacks(agentId, "utilityModel", fallbacks),
      onModelChainChange: (
        agentId: string,
        chain: { primary: ModelChainEntry; fallbacks: ModelChainEntry[] },
      ) => {
        const config = params.getRuntimeConfig();
        // The write path refuses an invalid chain outright: duplicated model+profile,
        // an unknown account, or an account from another provider never reaches autosave.
        const issues = validateModelChain(
          [chain.primary, ...chain.fallbacks],
          readKnownAuthProfiles(currentConfigObject(config.state)),
        );
        if (issues.some((issue) => issue !== null)) {
          return false;
        }
        const existing = config.agentEntry(agentId, { ensure: false });
        const setting = buildModelChainSetting(
          chain.primary,
          chain.fallbacks,
          existing?.entry.model,
        );
        if (setting === undefined) {
          return false;
        }
        const applied = edit(agentId, true, (cfg, target) => {
          stage(cfg, [...target.path, "model"], setting);
        });
        if (applied) {
          params.onPrimaryChanged();
        }
        return applied;
      },
    },
    tools: {
      onProfileChange: (agentId: string, profile: string | null, clearAllow: boolean) =>
        tools(
          agentId,
          { profile: profile || undefined, ...(clearAllow ? { allow: undefined } : {}) },
          Boolean(profile || clearAllow),
        ),
      onOverridesChange: (agentId: string, alsoAllow: string[] | undefined, deny: string[]) =>
        tools(
          agentId,
          {
            alsoAllow,
            deny: deny.length ? deny : undefined,
          },
          alsoAllow !== undefined || deny.length > 0,
        ),
    },
    skills: {
      onToggle: (agentId: string, skillName: string, enabled: boolean) =>
        edit(agentId, true, (config, target) => {
          if (!skillName.trim()) {
            return;
          }
          const path = [...target.path, "skills"];
          const configured = resolveAgentSkillsFilter(currentConfigObject(config.state), agentId);
          const report = params.getReport();
          const selectedSkillName = skillName.trim();
          // The first toggle snapshots reported skills; learned Workshop skills bypass allowlists.
          const next = new Set(
            configured ??
              report?.agentSkillFilter ??
              report?.skills
                .filter((skill) => skill.name && !isWorkshopSkill(skill))
                .map((skill) => skill.name) ??
              [],
          );
          if (enabled) {
            next.add(selectedSkillName);
          } else {
            next.delete(selectedSkillName);
          }
          stage(config, path, [...next]);
        }),
      onDisableAll: (agentId: string) =>
        edit(agentId, true, (config, target) => stage(config, [...target.path, "skills"], [])),
    },
  };
}

function stage(config: RuntimeConfigCapability, path: Array<string | number>, value: unknown) {
  if (value === undefined) {
    config.removeFormValue(path);
  } else {
    config.patchForm(path, value);
  }
}

// Keep bare strings, fallback-only overrides, and explicit empty fallback chains.
function modelShape(primary: string | null, fallbacks: unknown[] | null) {
  return fallbacks
    ? { ...(primary !== null ? { primary } : {}), fallbacks }
    : (primary ?? undefined);
}

function existingModelParts(existing: unknown): {
  primary: string | null;
  fallbacks: unknown[] | null;
} {
  if (typeof existing === "string") {
    return { primary: existing, fallbacks: null };
  }
  const record = asNullableRecord(existing);
  return {
    primary: typeof record?.primary === "string" ? record.primary : null,
    fallbacks: Array.isArray(record?.fallbacks) ? record.fallbacks : null,
  };
}
