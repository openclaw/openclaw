import { terminalText } from "../../../packages/terminal-core/src/safe-text.js";
import { splitTrailingAuthProfile } from "../../agents/model-ref-profile.js";
import { appendAuthProfileSuffix } from "../../agents/model-selection-config.js";
import { formatCliCommand } from "../../cli/command-format.js";
import { captureRuntimeConfigAsyncReader } from "../../config/config.js";
import { logConfigUpdated } from "../../config/logging.js";
import { resolveAgentModelFallbackValues, toAgentModelListLike } from "../../config/model-input.js";
import type { AgentModelEntryConfig } from "../../config/types.agent-defaults.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { type RuntimeEnv, writeRuntimeJson, writeRuntimeStdout } from "../../runtime.js";
import {
  ensureFlagCompatibility,
  mergePrimaryFallbackConfig,
  modelKey,
  requireKnownModelProvider,
  resolveModelTarget,
  resolveModelRefsFromEntries,
  upsertCanonicalModelConfigEntry,
  updateConfig,
} from "./shared.js";

type DefaultsFallbackKey = "model" | "imageModel";

function listCommandForFallbackKey(key: DefaultsFallbackKey): string {
  return key === "imageModel" ? "models image-fallbacks list" : "models fallbacks list";
}

function getFallbacks(cfg: OpenClawConfig, key: DefaultsFallbackKey): string[] {
  return resolveAgentModelFallbackValues(cfg.agents?.defaults?.[key]);
}

function patchDefaultsFallbacks(
  cfg: OpenClawConfig,
  params: {
    key: DefaultsFallbackKey;
    fallbacks: string[];
    models?: Record<string, AgentModelEntryConfig>;
  },
): OpenClawConfig {
  const existing = toAgentModelListLike(cfg.agents?.defaults?.[params.key]);
  return {
    ...cfg,
    agents: {
      ...cfg.agents,
      defaults: {
        ...cfg.agents?.defaults,
        [params.key]: mergePrimaryFallbackConfig(existing, { fallbacks: params.fallbacks }),
        ...(params.models ? { models: params.models } : undefined),
      },
    },
  };
}

export async function listFallbacksCommand(
  params: { label: string; key: DefaultsFallbackKey },
  opts: { json?: boolean; plain?: boolean },
  runtime: RuntimeEnv,
) {
  ensureFlagCompatibility(opts);
  const cfg = await captureRuntimeConfigAsyncReader()();
  const fallbacks = getFallbacks(cfg, params.key);

  if (opts.json) {
    writeRuntimeJson(runtime, { fallbacks });
    return;
  }
  if (opts.plain) {
    for (const entry of fallbacks) {
      writeRuntimeStdout(runtime, terminalText`${entry}`);
    }
    return;
  }

  runtime.log(terminalText`${params.label} (${fallbacks.length}):`);
  if (fallbacks.length === 0) {
    runtime.log("- none");
    return;
  }
  for (const entry of fallbacks) {
    runtime.log(terminalText`- ${entry}`);
  }
}

function fallbackKey(key: string, raw: string, alias?: string) {
  const { model, profile } = splitTrailingAuthProfile(raw);
  const slash = model.indexOf("/");
  const suffix = slash > 0 ? raw.trim().slice(slash + 1) : "";
  return suffix && alias?.trim().toLowerCase() === suffix.trim().toLowerCase()
    ? key
    : appendAuthProfileSuffix(key, profile);
}

export async function changeFallbacksCommand(
  params: {
    label: string;
    key: DefaultsFallbackKey;
  } & ({ action: "add" } | { action: "remove"; notFoundLabel: string }),
  modelRaw: string,
  runtime: RuntimeEnv,
) {
  let warning: string | undefined;
  const updated = await updateConfig(
    (cfg, context) => {
      const { runtimeConfig } = context;
      const resolved = resolveModelTarget({ raw: modelRaw, cfg: runtimeConfig });
      if (params.action === "add") {
        warning = requireKnownModelProvider(
          runtimeConfig,
          resolved,
          context.providerRegistryAvailable,
        ).warning;
      }
      const nextModels = params.action === "add" ? { ...cfg.agents?.defaults?.models } : undefined;
      const canonicalKey = nextModels
        ? upsertCanonicalModelConfigEntry(nextModels, resolved, context)
        : modelKey(resolved.provider, resolved.model);
      const existing = getFallbacks(cfg, params.key);
      const entries = getFallbacks(runtimeConfig, params.key);
      const [target, ...refs] = resolveModelRefsFromEntries({
        cfg: runtimeConfig,
        entries: [modelRaw, ...entries],
      });
      const targetKey = fallbackKey(canonicalKey, modelRaw, target?.alias);
      const existingKeys = refs.map((entry, index) => {
        const key = entry && modelKey(entry.ref.provider, entry.ref.model);
        return key && fallbackKey(key, entries[index] ?? "", entry.alias);
      });
      const fallbacks =
        params.action === "add"
          ? existingKeys.includes(targetKey)
            ? existing
            : [...existing, targetKey]
          : existing.filter((_, index) => existingKeys[index] !== targetKey);
      if (params.action === "remove" && fallbacks.length === existing.length) {
        throw new Error(
          terminalText`${params.notFoundLabel} not found: ${targetKey}. Run ${formatCliCommand(`openclaw ${listCommandForFallbackKey(params.key)}`)} to see configured fallbacks.`,
        );
      }

      return patchDefaultsFallbacks(cfg, { key: params.key, fallbacks, models: nextModels });
    },
    (_, { runtimeConfig }) => [
      resolveModelTarget({ raw: modelRaw, cfg: runtimeConfig }),
      ...resolveModelRefsFromEntries({
        cfg: runtimeConfig,
        entries: getFallbacks(runtimeConfig, params.key),
      }).map((entry) => entry?.ref),
    ],
  );

  if (warning) {
    runtime.error?.(terminalText`${warning}`);
  }
  logConfigUpdated(runtime);
  runtime.log(terminalText`${params.label}: ${getFallbacks(updated, params.key).join(", ")}`);
}

export async function clearFallbacksCommand(
  params: { key: DefaultsFallbackKey; clearedMessage: string },
  runtime: RuntimeEnv,
) {
  await updateConfig((cfg) => {
    return patchDefaultsFallbacks(cfg, { key: params.key, fallbacks: [] });
  });

  logConfigUpdated(runtime);
  runtime.log(terminalText`${params.clearedMessage}`);
}
