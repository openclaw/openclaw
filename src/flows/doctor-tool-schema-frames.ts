import {
  listAgentIds,
  resolveAgentConfig,
  resolveAgentDir,
  resolveAgentWorkspaceDir,
} from "../agents/agent-scope.js";
import { resolveConversationCapabilityProfile } from "../agents/conversation-capability-profile.js";
import { hasProviderIdAgentHarnessOwner } from "../agents/harness/runtime-plugin-load-plan.js";
import { findModelInCatalog } from "../agents/model-catalog-lookup.js";
import { resolveModelRuntimePolicy } from "../agents/model-runtime-policy.js";
import { resolveDefaultModelForAgent } from "../agents/model-selection.js";
import { supportsModelTools } from "../agents/model-tool-support.js";
import { readPreparedModelCatalog } from "../agents/prepared-model-catalog.js";
import { isUpdateDoctorLintPass } from "../commands/doctor/shared/update-phase.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import type { PluginMetadataSnapshotScopeRunner } from "../plugins/current-plugin-metadata-snapshot.js";
import { resolvePluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import type { ProviderRuntimeModel } from "../plugins/provider-runtime-model.types.js";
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
          if (
            !resolution.deferred &&
            hasProviderIdAgentHarnessOwner({
              provider: modelRef.provider,
              runtime: resolveModelRuntimePolicy({
                config: cfg,
                agentId,
                provider: modelRef.provider,
                modelId: modelRef.model,
              }).policy?.id,
              config: cfg,
              workspaceDir,
              getMetadataSnapshot: () =>
                resolvePluginMetadataSnapshot({ config: cfg, env, workspaceDir }),
            })
          ) {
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
  return { frames, findings };
}
