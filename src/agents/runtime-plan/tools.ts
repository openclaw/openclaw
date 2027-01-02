import type { TSchema } from "typebox";
import type { ProviderRuntimeModel } from "../../plugins/provider-runtime-model.types.js";
import { copyAgentToolMetadata } from "../agent-tool-metadata.js";
import {
  logProviderToolSchemaDiagnostics,
  normalizeProviderToolSchemas,
} from "../embedded-agent-runner/tool-schema-runtime.js";
import type { AgentTool } from "../runtime/index.js";
import {
  filterProviderNormalizableTools,
  type RuntimeToolSchemaDiagnostic,
} from "../tool-schema-projection.js";
import type { AgentToolWithMeta } from "../tools/common.js";
import type { AgentRuntimePlan } from "./types.js";

type AgentRuntimeToolPolicyParams<TSchemaType extends TSchema = TSchema, TResult = unknown> = Omit<
  Parameters<typeof normalizeProviderToolSchemas<TSchemaType, TResult>>[0],
  "allowRuntimePluginLoad"
> & {
  runtimePlan?: AgentRuntimePlan;
  allowProviderRuntimePluginLoad?: boolean;
  onPreNormalizationSchemaDiagnostics?: (
    diagnostics: readonly RuntimeToolSchemaDiagnostic[],
    tools: readonly AgentTool<TSchemaType, TResult>[],
  ) => void;
};

function runtimePlanToolContext(params: {
  workspaceDir?: string;
  modelApi?: string | null;
  model?: ProviderRuntimeModel;
}) {
  return {
    workspaceDir: params.workspaceDir,
    modelApi: params.modelApi ?? undefined,
    model: params.model,
  };
}

function copyRuntimeToolMetadata<TSchemaType extends TSchema, TResult>(
  source: AgentToolWithMeta<TSchemaType, TResult>,
  target: AgentToolWithMeta<TSchemaType, TResult>,
): void {
  if (source === target) {
    return;
  }
  const { catalogMode, outputSchema, hideFromChannelProgress } = source;
  if (
    catalogMode &&
    Object.getOwnPropertyDescriptor(target, "catalogMode")?.value !== catalogMode
  ) {
    target.catalogMode = catalogMode;
  }
  if (
    outputSchema !== undefined &&
    Object.getOwnPropertyDescriptor(target, "outputSchema")?.value !== outputSchema
  ) {
    target.outputSchema = outputSchema;
  }
  if (
    hideFromChannelProgress === true &&
    Object.getOwnPropertyDescriptor(target, "hideFromChannelProgress")?.value !== true
  ) {
    target.hideFromChannelProgress = true;
  }
  copyAgentToolMetadata(source as never, target as never);
}

function preserveRuntimeToolMetadata<TSchemaType extends TSchema = TSchema, TResult = unknown>(
  sourceTools: AgentTool<TSchemaType, TResult>[],
  normalizedTools: AgentTool<TSchemaType, TResult>[],
): AgentTool<TSchemaType, TResult>[] {
  const sourcesByUniqueName = new Map<string, AgentTool<TSchemaType, TResult>>();
  const duplicateNames = new Set<string>();
  for (const source of sourceTools) {
    const name = source.name;
    if (sourcesByUniqueName.delete(name)) {
      duplicateNames.add(name);
      continue;
    }
    if (!duplicateNames.has(name)) {
      sourcesByUniqueName.set(name, source);
    }
  }
  for (const [index, target] of normalizedTools.entries()) {
    const indexedSource = sourceTools[index];
    const source =
      indexedSource?.name === target.name ? indexedSource : sourcesByUniqueName.get(target.name);
    if (source) {
      copyRuntimeToolMetadata(source, target);
    }
  }
  return normalizedTools;
}

export function normalizeAgentRuntimeTools<
  TSchemaType extends TSchema = TSchema,
  TResult = unknown,
>(
  params: Omit<AgentRuntimeToolPolicyParams<TSchemaType, TResult>, "tools"> & {
    tools: readonly AgentTool<TSchemaType, TResult>[];
  },
): AgentTool<TSchemaType, TResult>[] {
  const planContext = runtimePlanToolContext(params);
  const normalizableToolProjection = filterProviderNormalizableTools(params.tools);
  params.onPreNormalizationSchemaDiagnostics?.(
    normalizableToolProjection.diagnostics,
    params.tools,
  );
  const normalizableTools = normalizableToolProjection.tools;
  // Normalizers adapt admitted schemas. An empty projection must stay empty
  // even when the caller has a prepared provider plan.
  if (!normalizableTools.length) {
    return [];
  }
  const planNormalized = params.runtimePlan?.tools.normalize(normalizableTools, planContext);
  const normalized =
    planNormalized ??
    normalizeProviderToolSchemas({
      tools: normalizableTools,
      provider: params.provider,
      config: params.config,
      workspaceDir: params.workspaceDir,
      env: params.env ?? process.env,
      modelId: params.modelId,
      modelApi: params.modelApi,
      model: params.model,
      runtimeHandle: params.runtimeHandle,
      allowRuntimePluginLoad: params.allowProviderRuntimePluginLoad,
    });
  const normalizedTools = Array.from(normalized);
  return preserveRuntimeToolMetadata(normalizableTools, normalizedTools);
}

export function logAgentRuntimeToolDiagnostics(params: AgentRuntimeToolPolicyParams): void {
  const planContext = runtimePlanToolContext(params);
  if (params.runtimePlan) {
    params.runtimePlan.tools.logDiagnostics(params.tools, planContext);
    return;
  }
  logProviderToolSchemaDiagnostics({
    tools: params.tools,
    provider: params.provider,
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env ?? process.env,
    modelId: params.modelId,
    modelApi: params.modelApi,
    model: params.model,
    runtimeHandle: params.runtimeHandle,
  });
}
