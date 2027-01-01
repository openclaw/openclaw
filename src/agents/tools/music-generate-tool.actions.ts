import { listMusicGenerationProviders } from "../../media-generation/registry.js";
import { listSupportedMusicGenerationModes } from "../../music-generation/capabilities.js";
import type { MusicGenerationProvider } from "../../music-generation/provider-types.js";
import type { MusicGenerationModeCapabilities } from "../../music-generation/types.js";
import {
  buildMusicGenerationTaskStatusDetails,
  buildMusicGenerationTaskStatusText,
  findActiveMusicGenerationTaskForSession,
  findDuplicateGuardMusicGenerationTaskForSession,
} from "../media-generation-task-status.js";
import {
  createMediaGenerateProviderListAction,
  createMediaGenerateTaskActions,
} from "./media-generate-tool-actions-shared.js";

function summarizeOverrides<T>(
  key: string,
  values: Readonly<Record<string, T>> | undefined,
  show: (value: T) => string = String,
) {
  if (!values) {
    return undefined;
  }
  const entries = Object.keys(values)
    .toSorted()
    .map((id) => `${id}:${show(values[id]!)}`);
  // Keep tool text bounded for long catalogs without splitting a model rule.
  const text = entries.join("; ");
  if (text.length > 256) {
    return `${key}=varies by model`;
  }
  return text ? `${key}=${text}` : undefined;
}

function summarizeMusicMode(mode: MusicGenerationModeCapabilities) {
  return [
    mode.maxTracks ? `maxTracks=${mode.maxTracks}` : undefined,
    mode.supportsLyrics && "lyrics",
    summarizeOverrides("supportsLyricsByModel", mode.supportsLyricsByModel),
    mode.supportsInstrumental && "instrumental",
    summarizeOverrides("supportsInstrumentalByModel", mode.supportsInstrumentalByModel),
    mode.supportsDuration && "duration",
    mode.supportsDuration && mode.maxDurationSeconds
      ? `maxDurationSeconds=${mode.maxDurationSeconds}`
      : undefined,
    // Exact model constraints override the mode's normal duration clamping, even when false.
    summarizeOverrides("durationSecondsByModel", mode.durationConstraintsByModel, (rule) =>
      rule === false
        ? "unsupported"
        : `${rule.minSeconds}-${rule.maxSeconds}${rule.integer ? " (integer)" : ""}`,
    ),
    mode.supportsFormat && "format",
    mode.supportsFormat && mode.supportedFormats?.length
      ? `supportedFormats=${mode.supportedFormats.join("/")}`
      : undefined,
    mode.supportsFormat &&
      summarizeOverrides(
        "supportedFormatsByModel",
        mode.supportedFormatsByModel,
        (formats) => formats.join("/") || "any",
      ),
  ]
    .filter(Boolean)
    .join(", ");
}

function summarizeMusicGenerationCapabilities(provider: MusicGenerationProvider): string {
  const { generate, edit } = provider.capabilities;
  const generating = generate && summarizeMusicMode(generate);
  const editing =
    edit?.enabled &&
    [
      edit.maxInputImages ? `maxInputImages=${edit.maxInputImages}` : undefined,
      summarizeMusicMode(edit),
    ]
      .filter(Boolean)
      .join(", ");
  return [
    `modes=${listSupportedMusicGenerationModes(provider).join("/")}`,
    generating && (edit?.enabled ? `generate: ${generating}` : generating),
    editing && `edit: ${editing}`,
  ]
    .filter(Boolean)
    .join(", ");
}

export const createMusicGenerateListActionResult = createMediaGenerateProviderListAction({
  kind: "music_generation",
  listProviders: (params) => listMusicGenerationProviders(params?.config),
  emptyText: "No music-generation providers are registered.",
  listModes: listSupportedMusicGenerationModes,
  summarizeCapabilities: summarizeMusicGenerationCapabilities,
});

export const {
  createStatusActionResult: createMusicGenerateStatusActionResult,
  createDuplicateGuardResult: createMusicGenerateDuplicateGuardResult,
} = createMediaGenerateTaskActions({
  inactiveText: "No active music generation task is currently running for this session.",
  findActiveTask: (sessionKey, agentId) =>
    findActiveMusicGenerationTaskForSession(sessionKey, { agentId }),
  findDuplicateTask: (sessionKey, request) =>
    findDuplicateGuardMusicGenerationTaskForSession(sessionKey, request),
  buildStatusText: buildMusicGenerationTaskStatusText,
  buildStatusDetails: buildMusicGenerationTaskStatusDetails,
});
