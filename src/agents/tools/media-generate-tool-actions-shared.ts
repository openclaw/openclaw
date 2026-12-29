import {
  listMediaGenerationProviderModels,
  synthesizeMediaGenerationCatalogEntries,
  type MediaGenerationCatalogKind,
} from "../../../packages/media-generation-core/src/catalog.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { listLiveGenerationModels } from "../../media-generation/live-models.js";
import { getProviderEnvVarsCore } from "../../secrets/provider-env-vars.js";
import { listProfilesForProvider } from "../auth-profiles/profile-list.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import type { MediaGenerationDuplicateRequest } from "../media-generation-task-status-shared.js";
import { resolveProviderModelAuthPolicy } from "../model-auth-policy.js";
import type { AnyAgentTool } from "./common.js";
import { isCapabilityProviderConfiguredAsync, resolveGenerateAction } from "./media-tool-shared.js";
import { prepareToolAuthProfileStore } from "./model-config.helpers.js";

export const MEDIA_GENERATE_MODEL_CHOICE_GUIDANCE =
  "action=list shows live models or examples. Never infer the newest model from a default or example. Use the requested provider/model even if unlisted. If unavailable, explain the credential requirement or provider error and ask before switching models or providers. Use a website for generation only on explicit request.";

export type MediaGenerateActionResult = {
  content: Array<{ type: "text"; text: string }>;
  details: Record<string, unknown>;
};

type MediaGenerateProviderAuth = {
  workspaceDir?: string;
  agentDir?: string;
  authStore?: AuthProfileStore;
};

export function createMediaGenerateExecute(params: {
  options?: Parameters<typeof prepareToolAuthProfileStore>[0] & {
    workspaceDir?: string;
    agentSessionKey?: string;
    requesterAgentId?: string;
  };
  customAction?: (
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<MediaGenerateActionResult> | undefined;
  list: (
    auth: MediaGenerateProviderAuth,
  ) => MediaGenerateActionResult | Promise<MediaGenerateActionResult>;
  status: (sessionKey?: string, agentId?: string) => Promise<MediaGenerateActionResult>;
  generate: (
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<MediaGenerateActionResult>;
}): AnyAgentTool["execute"] {
  return async (_toolCallId, rawArgs: Record<string, unknown>, signal) => {
    const args = rawArgs;
    const customResult = params.customAction?.(args, signal);
    if (customResult !== undefined) {
      return customResult;
    }
    const action = resolveGenerateAction(args);
    const options = params.options;
    if (action === "list") {
      const authStore = await prepareToolAuthProfileStore(options);
      signal?.throwIfAborted();
      return params.list({
        workspaceDir: options?.workspaceDir,
        agentDir: options?.agentDir,
        authStore,
      });
    }
    return action === "status"
      ? params.status(options?.agentSessionKey, options?.requesterAgentId)
      : params.generate(args, signal);
  };
}

type TaskStatusTextBuilder<Task> = (task: Task, params?: { duplicateGuard?: boolean }) => string;
type MediaGenerateTaskStatusParams<Task> = {
  inactiveText: string;
  findActiveTask: (sessionKey?: string, agentId?: string) => Promise<Task | undefined>;
  buildStatusText: TaskStatusTextBuilder<Task>;
  buildStatusDetails: (task: Task) => Record<string, unknown>;
};
type MediaGenerateProvider = {
  id: string;
  aliases?: string[];
  label?: string;
  defaultModel?: string;
  models?: readonly string[];
  capabilities: unknown;
  capabilitiesByModel?: Readonly<Record<string, unknown>>;
  catalogByModel?: Readonly<Record<string, { capabilities?: unknown; modes?: readonly string[] }>>;
  isConfigured?: (ctx: { cfg?: OpenClawConfig; agentDir?: string }) => boolean;
  isConfiguredAsync?: (ctx: { cfg?: OpenClawConfig; agentDir?: string }) => Promise<boolean>;
};

type MediaGenerateCapabilitySummaryOptions = {
  modes?: readonly string[];
  includeModes?: boolean;
};

export function createMediaGenerateProviderListAction<T extends MediaGenerateProvider>(
  params: Pick<
    Parameters<typeof createMediaGenerateProviderListActionResult<T>>[0],
    "kind" | "emptyText" | "listModes" | "summarizeCapabilities" | "describeInputs"
  > & { listProviders: (params: { config?: OpenClawConfig }) => T[] },
) {
  return (config?: OpenClawConfig, options?: MediaGenerateProviderAuth) =>
    createMediaGenerateProviderListActionResult({
      ...params,
      ...options,
      cfg: config,
      providers: params.listProviders({ config }),
    });
}

function snapshotProviderMetadata<T>(value: T): T {
  // oxlint-disable-next-line unicorn/prefer-structured-clone -- Plugin-bound proxies cannot be materialized by structuredClone; the JSON round-trip is the serialization contract.
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T); // SAFETY: JSON round-trip preserves the JSON-serializable subset of T's shape.
}

function generationSignInRestriction(
  store: AuthProfileStore,
  provider: string,
  kind: MediaGenerationCatalogKind,
): string | undefined {
  for (const id of listProfilesForProvider(store, provider)) {
    const credential = store.profiles[id];
    if (credential?.type !== "oauth") {
      continue;
    }
    const policy = resolveProviderModelAuthPolicy({
      provider,
      mode: credential.type,
      authFlow: credential.authFlow,
      capability: kind.replace("_", "-"),
    });
    if (
      !policy.compatible &&
      policy.authRequirement === "api-key" &&
      policy.incompatibilityReason
    ) {
      return policy.incompatibilityReason.slice(0, 512);
    }
  }
  return undefined;
}

export async function createMediaGenerateProviderListActionResult<
  TProvider extends MediaGenerateProvider,
>(params: {
  kind: MediaGenerationCatalogKind;
  providers: TProvider[];
  emptyText: string;
  cfg?: OpenClawConfig;
  workspaceDir?: string;
  agentDir?: string;
  authStore?: AuthProfileStore;
  listModes: (provider: TProvider) => string[];
  summarizeCapabilities: (
    provider: TProvider,
    options?: MediaGenerateCapabilitySummaryOptions,
  ) => string;
  describeInputs?: (provider: TProvider, modes: readonly string[]) => string | undefined;
  formatAuthHint?: (provider: { id: string; authEnvVars: readonly string[] }) => string | undefined;
}): Promise<MediaGenerateActionResult> {
  if (params.providers.length === 0) {
    return {
      content: [{ type: "text", text: params.emptyText }],
      details: { providers: [] },
    };
  }

  const providerDetails = await Promise.all(
    params.providers.map(async (provider) => {
      const modes = params.listModes(provider);
      const live = await listLiveGenerationModels({
        cfg: params.cfg,
        kind: params.kind,
        provider: provider.id,
        authStore: params.authStore,
        workspaceDir: params.workspaceDir,
        agentDir: params.agentDir,
      });
      return {
        id: provider.id,
        ...(provider.label ? { label: provider.label } : {}),
        ...(provider.defaultModel ? { defaultModel: provider.defaultModel } : {}),
        models: live
          ? [...new Set(live.map((row) => row.model))]
          : listMediaGenerationProviderModels(provider),
        complete: Boolean(live),
        modes,
        configured: await isCapabilityProviderConfiguredAsync({
          providers: params.providers,
          provider,
          cfg: params.cfg,
          workspaceDir: params.workspaceDir,
          agentDir: params.agentDir,
          authStore: params.authStore,
        }),
        authEnvVars: getProviderEnvVarsCore(provider.id),
        capabilities: provider.capabilities,
        ...(provider.capabilitiesByModel
          ? { capabilitiesByModel: provider.capabilitiesByModel }
          : {}),
        catalog:
          live ??
          synthesizeMediaGenerationCatalogEntries({
            kind: params.kind,
            provider,
            modes,
            // Provider modes can include edits supported only by a sibling model.
            modesFromCapabilities: (capabilities) =>
              params.listModes({ ...provider, capabilities, capabilitiesByModel: undefined }),
          }),
      };
    }),
  );

  const lines = providerDetails.flatMap((details, index) => {
    const provider = params.providers[index]!;
    const authHints = details.authEnvVars;
    const capabilities = params.summarizeCapabilities(provider);
    const restriction =
      !details.configured && params.authStore
        ? generationSignInRestriction(params.authStore, details.id, params.kind)
        : undefined;
    const authHint =
      params.formatAuthHint?.({ id: details.id, authEnvVars: authHints }) ??
      (authHints.length > 0 ? `set ${authHints.join(" / ")} to use ${details.id}/*` : undefined);
    const providerModes = new Set(details.modes);
    const providerInputHint = params.describeInputs?.(provider, details.modes);
    const modelCapabilityLines = details.catalog.flatMap((entry) => {
      const hasCatalogOverride = Boolean(
        provider.catalogByModel && Object.hasOwn(provider.catalogByModel, entry.model),
      );
      const hasCapabilitiesOverride = Boolean(
        provider.capabilitiesByModel && Object.hasOwn(provider.capabilitiesByModel, entry.model),
      );
      if (
        !hasCatalogOverride &&
        !hasCapabilitiesOverride &&
        entry.modes === undefined &&
        !entry.capabilities
      ) {
        return [];
      }
      const modelProvider = {
        ...provider,
        capabilities: entry.capabilities ?? provider.capabilities,
        capabilitiesByModel: undefined,
      };
      const modes = entry.modes ?? params.listModes(modelProvider);
      const describedInputs = params.describeInputs?.(modelProvider, modes);
      const inputHint = describedInputs !== providerInputHint ? describedInputs : undefined;
      if (!hasCatalogOverride && !hasCapabilitiesOverride) {
        const modelModes = [...new Set(modes)];
        const sameModes =
          modelModes.length === providerModes.size &&
          modelModes.every((mode) => providerModes.has(mode));
        const summary = [
          sameModes ? undefined : `modes=${modelModes.length > 0 ? modelModes.join("/") : "none"}`,
          inputHint,
        ]
          .filter(Boolean)
          .join(", ");
        return summary ? [`  model ${entry.model}: ${summary}`] : [];
      }
      const modelCapabilities = params.summarizeCapabilities(modelProvider, {
        modes: entry.modes,
        includeModes: false,
      });
      const modelModes = entry.modes?.length ? `modes=${entry.modes.join("/")}` : undefined;
      const modelSummary = [modelModes, modelCapabilities || undefined, inputHint]
        .filter(Boolean)
        .join(", ");
      return [`  model ${entry.model}: ${modelSummary || "no capabilities declared"}`];
    });
    return [
      `${details.id}${details.defaultModel ? ` (default ${details.defaultModel})` : ""}`,
      ...(details.complete
        ? [`  models: ${details.models.join(", ")}`]
        : [
            ...(details.models.length > 0 ? [`  examples: ${details.models.join(", ")}`] : []),
            `  not a full list: any model id ${details.id} serves is accepted as ${details.id}/<model id>`,
          ]),
      `  configured: ${details.configured ? "yes" : "no"}`,
      ...(restriction ? [`  ${details.label ?? details.id} ${restriction}.`] : []),
      ...(authHint ? [`  auth: ${authHint}`] : []),
      ...(capabilities ? [`  capabilities: ${capabilities}`] : []),
      ...(providerInputHint ? [`  inputs: ${providerInputHint}`] : []),
      ...modelCapabilityLines,
    ];
  });

  return {
    content: [{ type: "text", text: lines.join("\n") }],
    details: {
      kind: params.kind,
      providers: providerDetails.map(snapshotProviderMetadata),
    },
  };
}

export function createMediaGenerateTaskStatusResult<Task>(
  params: Omit<MediaGenerateTaskStatusParams<Task>, "findActiveTask"> & { activeTask?: Task },
): MediaGenerateActionResult {
  const { activeTask } = params;
  return activeTask
    ? {
        content: [{ type: "text", text: params.buildStatusText(activeTask) }],
        details: { action: "status", ...params.buildStatusDetails(activeTask) },
      }
    : {
        content: [{ type: "text", text: params.inactiveText }],
        details: { action: "status", active: false },
      };
}

export function createMediaGenerateTaskActions<Task>(
  params: MediaGenerateTaskStatusParams<Task> & {
    findDuplicateTask: (
      sessionKey?: string,
      request?: MediaGenerationDuplicateRequest,
    ) => Promise<Task | undefined>;
  },
) {
  return {
    async createStatusActionResult(this: void, sessionKey?: string, agentId?: string) {
      return createMediaGenerateTaskStatusResult({
        ...params,
        activeTask: await params.findActiveTask(sessionKey, agentId),
      });
    },
    createDuplicateGuardResult(
      this: void,
      sessionKey?: string,
      request?: MediaGenerationDuplicateRequest,
    ) {
      return createMediaGenerateDuplicateGuardResult({ sessionKey, ...request, ...params });
    },
  };
}

export async function createMediaGenerateDuplicateGuardResult<Task>(params: {
  sessionKey?: string;
  prompt?: string;
  requestKey?: string;
  agentId?: string;
  modelOverride?: string;
  findDuplicateTask: (
    sessionKey?: string,
    params?: MediaGenerationDuplicateRequest,
  ) => Promise<Task | undefined>;
  buildStatusText: TaskStatusTextBuilder<Task>;
  buildStatusDetails: (task: Task) => Record<string, unknown>;
}): Promise<MediaGenerateActionResult | undefined> {
  const blockingTask = await params.findDuplicateTask(params.sessionKey, {
    prompt: params.prompt,
    requestKey: params.requestKey,
    modelOverride: params.modelOverride,
    agentId: params.agentId,
  });
  if (!blockingTask) {
    return undefined;
  }
  return {
    content: [
      {
        type: "text",
        text: params.buildStatusText(blockingTask, { duplicateGuard: true }),
      },
    ],
    details: {
      action: "status",
      duplicateGuard: true,
      ...params.buildStatusDetails(blockingTask),
    },
  };
}
