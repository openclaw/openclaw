import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { imageProviderForListing } from "../../image-generation/provider-list.js";
import type { ImageGenerationProvider } from "../../image-generation/provider-types.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import {
  buildImageGenerationTaskStatusListDetails,
  buildImageGenerationTaskStatusListText,
  buildImageGenerationTaskStatusDetails,
  buildImageGenerationTaskStatusText,
  findDuplicateGuardImageGenerationTaskForSession,
  listActiveImageGenerationTasksForSession,
} from "../media-generation-task-status.js";
import {
  createMediaGenerateDuplicateGuardResult,
  createMediaGenerateProviderListActionResult,
  createMediaGenerateTaskStatusResult,
  type MediaGenerateActionResult,
} from "./media-generate-tool-actions-shared.js";

function listProviderImageCapabilities(provider: ImageGenerationProvider) {
  return [provider.capabilities, ...Object.values(provider.capabilitiesByModel ?? {})];
}

function summarizeImageGenerationCapabilities(provider: ImageGenerationProvider): string {
  const caps: string[] = [];
  const modelCapabilityOverrides = Object.values(provider.capabilitiesByModel ?? {});
  const allCapabilities = [provider.capabilities, ...modelCapabilityOverrides];
  const editCapabilities = allCapabilities.filter((capability) => capability.edit.enabled);
  if (editCapabilities.length > 0) {
    const baseEditMax =
      provider.capabilities.edit.enabled &&
      typeof provider.capabilities.edit.maxInputImages === "number"
        ? provider.capabilities.edit.maxInputImages
        : undefined;
    const nestedModelLimits = editCapabilities.flatMap((capability) =>
      Object.values(capability.edit.maxInputImagesByModel ?? {})
        .concat(Object.values(capability.edit.maxInputImagesByModelPrefix ?? {}))
        .filter((value) => Number.isFinite(value)),
    );
    const overrideEditLimits = modelCapabilityOverrides
      .filter((capability) => capability.edit.enabled)
      .map((capability) => capability.edit.maxInputImages)
      .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
    const declaredLimits = [
      ...(typeof baseEditMax === "number" ? [baseEditMax] : []),
      ...nestedModelLimits,
      ...overrideEditLimits,
    ];
    const maxRefs = declaredLimits.length > 0 ? Math.max(...declaredLimits) : undefined;
    const hasModelSpecificEditLimit =
      nestedModelLimits.length > 0 ||
      overrideEditLimits.some((limit) => limit !== baseEditMax) ||
      modelCapabilityOverrides.some(
        (capability) => capability.edit.enabled !== provider.capabilities.edit.enabled,
      );
    caps.push(
      `editing${typeof maxRefs === "number" ? ` up to ${maxRefs} ref${maxRefs === 1 ? "" : "s"}` : ""}${hasModelSpecificEditLimit ? " depending on model" : ""}`,
    );
  }
  const { generate, edit, geometry, output } = provider.capabilities;
  for (const [label, values, byModel, support, separator] of [
    ["resolutions", geometry?.resolutions, geometry?.resolutionsByModel, "supportsResolution", "/"],
    ["sizes", geometry?.sizes, geometry?.sizesByModel, "supportsSize", ", "],
    [
      "aspect ratios",
      geometry?.aspectRatios,
      geometry?.aspectRatiosByModel,
      "supportsAspectRatio",
      ", ",
    ],
    ["qualities", output?.qualities, output?.qualitiesByModel, undefined, "/"],
    ["formats", output?.formats, output?.formatsByModel, undefined, "/"],
    ["backgrounds", output?.backgrounds, output?.backgroundsByModel, undefined, "/"],
  ] as const) {
    const forGenerate = !support || generate[support];
    const forEdit = edit.enabled && (!support || edit[support]);
    if (!forGenerate && !forEdit) {
      continue;
    }
    const varies = byModel && Object.keys(byModel).length > 0;
    if (values?.length || varies) {
      const scope =
        edit.enabled && !forEdit ? " (generate only)" : !forGenerate ? " (edit only)" : "";
      caps.push(
        `${label}${scope}${values?.length ? " " + values.join(separator) : ""}${varies ? " (varies by model)" : ""}`,
      );
    }
  }
  // A false entry rejects all three overrides before the usual geometry normalization.
  for (const [mode, rules] of [
    ["generate", generate.supportsGeometryByModel],
    ["edit", edit.enabled ? edit.supportsGeometryByModel : undefined],
  ] as const) {
    if (!rules) {
      continue;
    }
    const blocked = Object.keys(rules)
      .filter((model) => rules[model] === false)
      .toSorted()
      .join(", ");
    if (blocked) {
      caps.push(
        `${mode}: no size, aspectRatio or resolution for ${blocked.length <= 256 ? blocked : "some models"}`,
      );
    }
  }
  return caps.join("; ");
}

export async function createImageGenerateListActionResult(params: {
  cfg?: OpenClawConfig;
  providers: ImageGenerationProvider[];
  workspaceDir?: string;
  agentDir?: string;
  authStore?: AuthProfileStore;
}): Promise<MediaGenerateActionResult> {
  return createMediaGenerateProviderListActionResult({
    ...params,
    providers: params.providers.map((provider) => imageProviderForListing(provider, params.cfg)),
    kind: "image_generation",
    emptyText: "No image-generation providers are registered.",
    listModes: (provider) => [
      "generate",
      ...(listProviderImageCapabilities(provider).some((capability) => capability.edit.enabled)
        ? ["edit"]
        : []),
    ],
    summarizeCapabilities: summarizeImageGenerationCapabilities,
    formatAuthHint: (provider) =>
      provider.id === "openai"
        ? "set OPENAI_API_KEY or configure an OpenClaw Codex login OAuth profile (not SIWC) for openai/gpt-image-2"
        : undefined,
  });
}

export async function createImageGenerateStatusActionResult(
  sessionKey?: string,
  agentId?: string,
): Promise<MediaGenerateActionResult> {
  const activeTasks = await listActiveImageGenerationTasksForSession(sessionKey, agentId);
  if (activeTasks.length > 1) {
    return {
      content: [{ type: "text", text: buildImageGenerationTaskStatusListText(activeTasks) }],
      details: {
        action: "status",
        ...buildImageGenerationTaskStatusListDetails(activeTasks),
      },
    };
  }
  return createMediaGenerateTaskStatusResult({
    activeTask: activeTasks[0],
    inactiveText: "No active image generation task is currently running for this session.",
    buildStatusText: buildImageGenerationTaskStatusText,
    buildStatusDetails: buildImageGenerationTaskStatusDetails,
  });
}

export function createImageGenerateDuplicateGuardResult(
  sessionKey?: string,
  params?: { prompt?: string; requestKey?: string; agentId?: string },
): Promise<MediaGenerateActionResult | undefined> {
  return createMediaGenerateDuplicateGuardResult({
    sessionKey,
    prompt: params?.prompt,
    requestKey: params?.requestKey,
    agentId: params?.agentId,
    findDuplicateTask: findDuplicateGuardImageGenerationTaskForSession,
    buildStatusText: buildImageGenerationTaskStatusText,
    buildStatusDetails: buildImageGenerationTaskStatusDetails,
  });
}
