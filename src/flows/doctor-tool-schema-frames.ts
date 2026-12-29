import { sanitizeForLog } from "../../packages/terminal-core/src/ansi.js";
import { isDefaultAgentRuntimeId } from "../agents/agent-runtime-id.js";
import {
  listAgentIds,
  resolveAgentConfig,
  resolveAgentDir,
  resolveAgentWorkspaceDir,
} from "../agents/agent-scope.js";
import { resolveConversationCapabilityProfile } from "../agents/conversation-capability-profile.js";
import { resolveAgentHarnessAutoSelectionHint } from "../agents/harness/auto-selection.js";
import { resolveAgentHarnessPolicy } from "../agents/harness/policy.js";
import {
  hasProviderIdAgentHarnessOwner,
  resolveAgentHarnessOwnerPluginIds,
} from "../agents/harness/runtime-plugin-load-plan.js";
import { buildAgentHarnessSupportContext } from "../agents/harness/support.js";
import { findModelInCatalog } from "../agents/model-catalog-lookup.js";
import { resolveDefaultModelForAgent } from "../agents/model-selection.js";
import { supportsModelTools } from "../agents/model-tool-support.js";
import { readPreparedModelCatalog } from "../agents/prepared-model-catalog.js";
import { isUpdateDoctorLintPass } from "../commands/doctor/shared/update-phase.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import type { PluginMetadataSnapshotScopeRunner } from "../plugins/current-plugin-metadata-snapshot.js";
import { withPluginLoadDiagnostics } from "../plugins/load-diagnostics.js";
import type { PluginManifestRecord } from "../plugins/manifest-registry.js";
import { resolvePluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import type { ProviderRuntimeModel } from "../plugins/provider-runtime-model.types.js";
import { samePluginToolSource } from "../plugins/tool-inspection-state.js";
import type { HealthCheckContext, HealthFinding } from "./health-checks.js";

export type DoctorToolSchemaFrame = {
  agentId: string;
  agentDir: string;
  workspaceDir: string;
  modelRef: { provider: string; model: string };
  model: ProviderRuntimeModel;
  capabilityProfile: ReturnType<typeof resolveConversationCapabilityProfile>;
};

export type DoctorToolSchemaOptions = {
  mode?: HealthCheckContext["mode"];
  env?: NodeJS.ProcessEnv;
  runWithPluginMetadataSnapshot?: PluginMetadataSnapshotScopeRunner;
  deferInspectionDisposal?: (dispose: () => Promise<void>) => void;
};

type HarnessInspection = {
  sources: (PluginManifestRecord | undefined)[];
  acquisition: ReturnType<typeof import("../plugins/loader.js").acquirePluginRegistryForInspection>;
};

async function canHarnessServeModel(params: {
  cfg: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  agentId: string;
  workspaceDir: string;
  modelRef: { provider: string; model: string };
  inspections: HarnessInspection[];
  findings: HealthFinding[];
}): Promise<boolean> {
  const { cfg, env, agentId, workspaceDir, modelRef, inspections, findings } = params;
  const { provider, model: modelId } = modelRef;
  const { runtime } = resolveAgentHarnessPolicy({ config: cfg, agentId, provider, modelId });
  const metadataSnapshot = resolvePluginMetadataSnapshot({ config: cfg, env, workspaceDir });
  if (
    !hasProviderIdAgentHarnessOwner({
      provider,
      runtime,
      config: cfg,
      workspaceDir,
      getMetadataSnapshot: () => metadataSnapshot,
    })
  ) {
    return false;
  }
  const { acquirePluginRegistryForInspection } = await import("../plugins/loader.js");
  const onlyPluginIds = resolveAgentHarnessOwnerPluginIds({
    runtime: provider,
    provider,
    config: cfg,
    workspaceDir,
    metadataSnapshot,
  });
  const sources = onlyPluginIds.map((id) => metadataSnapshot.byPluginId.get(id));
  let shared = inspections.find(
    (entry) =>
      entry.sources.length === sources.length &&
      entry.sources.every((source, index) => samePluginToolSource(source, sources[index])),
  );
  const loaded = !shared;
  if (!shared) {
    const ignore = () => {};
    const acquisition = withPluginLoadDiagnostics(() =>
      acquirePluginRegistryForInspection({
        config: cfg,
        env,
        workspaceDir,
        onlyPluginIds,
        logger: { debug: ignore, info: ignore, warn: ignore, error: ignore },
      }),
    );
    shared = { sources, acquisition };
    inspections.push(shared);
  }
  let registry: Awaited<typeof shared.acquisition>["registry"];
  try {
    ({ registry } = await shared.acquisition);
  } catch (error) {
    if (loaded) {
      const summary = `Plugin ${onlyPluginIds.join(", ")} could not be loaded`;
      findings.push(harnessInspectionFinding(summary, error));
    }
    return false;
  }
  if (loaded) {
    for (const id of onlyPluginIds) {
      const reasons = registry.diagnostics
        .filter((entry) => entry.pluginId === id && entry.level === "error")
        .map((entry) => entry.message);
      for (const reason of new Set(reasons)) {
        findings.push(harnessInspectionFinding(`Plugin ${id} was not fully loaded`, reason));
      }
    }
  }
  const harness = registry.agentHarnesses.find((entry) => entry.harness.id === provider)?.harness;
  if (
    !harness ||
    (isDefaultAgentRuntimeId(runtime) &&
      resolveAgentHarnessAutoSelectionHint({ harness, provider }))
  ) {
    return false;
  }
  return harness.supports(
    buildAgentHarnessSupportContext({
      config: cfg,
      agentId,
      provider,
      modelId,
      requestedRuntime: runtime,
    }),
  ).supported;
}

function harnessInspectionFinding(summary: string, error: unknown): HealthFinding {
  const reason = formatErrorMessage(error);
  return {
    checkId: "core/doctor/runtime-tool-schemas",
    severity: "warning",
    message: `${summary}: ${sanitizeForLog(reason)}`,
    requirement: reason,
    fixHint: "Inspect the plugin error, then rerun doctor.",
  };
}

function modelContextFinding(agentId: string, reason: string, deferred = false): HealthFinding {
  return {
    checkId: "core/doctor/runtime-tool-schemas",
    severity: "warning",
    message: deferred
      ? `Agent ${agentId} model-specific tool schema inspection was deferred because its provider needs live model discovery.`
      : `Agent ${agentId} runtime tool schema inspection could not prepare its selected model context.`,
    errorCode: deferred ? "provider-dynamic-model-deferred" : "model-context-unavailable",
    path: `agents.${agentId}.model`,
    requirement: reason,
    fixHint: deferred
      ? "Use the model in an authenticated agent run to validate its tool schemas."
      : "Resolve the provider/model loading problem, then rerun doctor to validate model-specific tool schemas.",
  };
}

export async function prepareDoctorToolSchemaFrames(
  cfg: OpenClawConfig,
  options: DoctorToolSchemaOptions = {},
): Promise<{ frames: DoctorToolSchemaFrame[]; findings: HealthFinding[] }> {
  const env = options.env ?? process.env;
  const standalone =
    options.mode !== undefined && options.mode !== "lint" && !isUpdateDoctorLintPass(env);
  const frames: DoctorToolSchemaFrame[] = [];
  const findings: HealthFinding[] = [];
  const inspections: HarnessInspection[] = [];
  for (const agentId of listAgentIds(cfg)) {
    const agent = resolveAgentConfig(cfg, agentId);
    if (agent?.runtime?.type === "acp") {
      continue;
    }
    const agentDir = resolveAgentDir(cfg, agentId, env);
    const workspaceDir = resolveAgentWorkspaceDir(cfg, agentId, env);
    const prepare = async () => {
      const modelRef = resolveDefaultModelForAgent({
        cfg,
        agentId,
        allowPluginNormalization: !standalone,
      });
      if (!modelRef) {
        return;
      }
      let model: ProviderRuntimeModel;
      if (standalone) {
        const { resolveModelAsync } = await import("../agents/embedded-agent-runner/model.js");
        const resolution = await resolveModelAsync(
          modelRef.provider,
          modelRef.model,
          agentDir,
          cfg,
          {
            modelIdSource: "selected",
            agentId,
            workspaceDir,
            skipAgentDiscovery: true,
            allowBundledStaticCatalogFallback: true,
            deferProviderDynamicModelPreparation: true,
          },
        );
        if (!resolution.model) {
          let harnessServes = false;
          if (!resolution.deferred) {
            try {
              harnessServes = await canHarnessServeModel({
                cfg,
                env,
                agentId,
                workspaceDir,
                modelRef,
                inspections,
                findings,
              });
            } catch (error) {
              findings.push(
                harnessInspectionFinding(
                  `Agent ${agentId} harness plugin could not be inspected`,
                  error,
                ),
              );
            }
          }
          if (harnessServes) {
            findings.push({
              checkId: "core/doctor/runtime-tool-schemas",
              severity: "info",
              message: `Agent ${agentId} model-specific tool schema inspection was deferred because its runtime owns the model catalog.`,
              errorCode: "harness-model-deferred",
              path: `agents.${agentId}.model`,
              fixHint: "Use the model in an authenticated agent run to validate its tool schemas.",
            });
            return;
          }
          findings.push(
            modelContextFinding(agentId, resolution.error, Boolean(resolution.deferred)),
          );
          return;
        }
        model = resolution.model;
      } else {
        const catalog = await readPreparedModelCatalog({
          config: cfg,
          agentId,
          agentDir,
          readOnly: true,
          providerDiscoveryProviderIds: [],
        });
        const entry = findModelInCatalog(catalog, modelRef.provider, modelRef.model);
        const provider = modelRef.provider;
        const id = modelRef.model;
        const api = entry?.api ?? (provider === "openai" ? "openai-responses" : undefined);
        const baseUrl =
          entry?.baseUrl ??
          (api === "openai-chatgpt-responses"
            ? "https://chatgpt.com/backend-api"
            : provider === "openai"
              ? "https://api.openai.com/v1"
              : undefined);
        model = {
          ...entry,
          provider,
          id,
          name: entry?.name ?? id,
          ...(api ? { api } : {}),
          ...(baseUrl ? { baseUrl } : {}),
        } as ProviderRuntimeModel; // SAFETY: Inspection omits inference fields; schema-hook failures become findings.
      }
      if (!supportsModelTools(model)) {
        return;
      }
      const capabilityProfile = resolveConversationCapabilityProfile({
        config: cfg,
        agentId,
        workspaceDir,
        modelProvider: modelRef.provider,
        modelId: modelRef.model,
      });
      frames.push({ agentId, agentDir, workspaceDir, modelRef, model, capabilityProfile });
    };
    try {
      if (options.runWithPluginMetadataSnapshot) {
        await options.runWithPluginMetadataSnapshot({ config: cfg, workspaceDir }, prepare);
      } else {
        await prepare();
      }
    } catch (error) {
      findings.push(modelContextFinding(agentId, formatErrorMessage(error)));
    }
  }
  for (const { acquisition } of inspections) {
    const inspection = await acquisition.catch(() => undefined);
    try {
      await inspection?.release();
    } catch (error) {
      findings.push(
        harnessInspectionFinding(
          "Runtime tool schema inspection could not confirm harness plugin cleanup",
          error,
        ),
      );
    }
  }
  return { frames, findings };
}
