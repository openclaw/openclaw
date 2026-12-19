import { resolveIntegerOption } from "@openclaw/normalization-core/number-coercion";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";

const MEMORY_MULTIMODAL_SPECS = {
  pdf: { labelPrefix: "PDF file", extensions: [".pdf"] },
  image: {
    labelPrefix: "Image file",
    extensions: [".jpg", ".jpeg", ".png", ".webp", ".gif", ".heic", ".heif"],
  },
  audio: {
    labelPrefix: "Audio file",
    extensions: [".mp3", ".wav", ".ogg", ".opus", ".m4a", ".m2a", ".aac", ".flac"],
  },
} as const;

export type MemoryMultimodalModality = keyof typeof MEMORY_MULTIMODAL_SPECS;

type MemoryMultimodalSelection = MemoryMultimodalModality | "all";

export type MemoryMultimodalSettings = {
  enabled: boolean;
  modalities: MemoryMultimodalModality[];
  maxFileBytes: number;
  skippedModalities?: MemoryMultimodalModality[];
};

const DEFAULT_MEMORY_MULTIMODAL_MAX_FILE_BYTES = 10 * 1024 * 1024;

function normalizeMemoryMultimodalModalities(
  raw: MemoryMultimodalSelection[] | undefined,
): MemoryMultimodalModality[] {
  // Existing configurations must not start sending documents to a provider.
  const selected = new Set<MemoryMultimodalModality>();
  if (raw === undefined || raw.includes("all")) {
    selected.add("image");
    selected.add("audio");
  }
  for (const value of raw ?? []) {
    if (value !== "all" && Object.hasOwn(MEMORY_MULTIMODAL_SPECS, value)) {
      selected.add(value);
    }
  }
  return [...selected];
}

export function normalizeMemoryMultimodalSettings(raw: {
  enabled?: boolean;
  modalities?: MemoryMultimodalSelection[];
  maxFileBytes?: number;
}): MemoryMultimodalSettings {
  const enabled = raw.enabled === true;
  const maxFileBytes = resolveIntegerOption(
    raw.maxFileBytes,
    DEFAULT_MEMORY_MULTIMODAL_MAX_FILE_BYTES,
    {
      min: 1,
    },
  );
  return {
    enabled,
    modalities: enabled ? normalizeMemoryMultimodalModalities(raw.modalities) : [],
    maxFileBytes,
  };
}

export function isMemoryMultimodalEnabled(settings: MemoryMultimodalSettings): boolean {
  return settings.enabled && settings.modalities.length > 0;
}

export function buildMemoryMultimodalLabel(
  modality: MemoryMultimodalModality,
  normalizedPath: string,
): string {
  return `${MEMORY_MULTIMODAL_SPECS[modality].labelPrefix}: ${normalizedPath}`;
}

export function classifyMemoryMultimodalPath(
  filePath: string,
  settings: MemoryMultimodalSettings,
): MemoryMultimodalModality | null {
  if (!isMemoryMultimodalEnabled(settings)) {
    return null;
  }
  const lower = normalizeLowercaseStringOrEmpty(filePath);
  return (
    settings.modalities.find((modality) =>
      MEMORY_MULTIMODAL_SPECS[modality].extensions.some((extension) => lower.endsWith(extension)),
    ) ?? null
  );
}
