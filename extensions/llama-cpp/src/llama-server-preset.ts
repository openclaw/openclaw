import {
  DEFAULT_LLAMA_CPP_CONTEXT_SIZE,
  DEFAULT_LLAMA_CPP_EMBEDDING_CONTEXT_SIZE,
  DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_ID,
  LLAMA_CPP_EMBEDDING_MEDIA_ID,
} from "./defaults.js";
import { LLAMA_CPP_MODEL_RECIPES, type LlamaCppDraftRecipe } from "./model-catalog.js";

const EMBEDDING_MEDIA_MARKER = "; OpenClaw managed media embeddings";
const CATALOG_DRAFT_MARKER = "; OpenClaw managed draft companion";
const CATALOG_DRAFT_END_MARKER = "; End of OpenClaw managed draft companion";

export type ManagedLlamaModel = {
  id: string;
  path: string;
  contextSize?: number;
  maxTokens?: number;
  projectorPath?: string;
  draft?: { recipe: LlamaCppDraftRecipe; path?: string };
  imageMaxTokens?: number;
  device?: string;
};

export type ManagedLlamaChatModel =
  | { mode: "preserve" }
  | { mode: "remove" }
  | ({ mode: "configure" } & ManagedLlamaModel);

export type LlamaServerPresetOptions = {
  chatModel: ManagedLlamaChatModel;
  configuredChatModelIds?: readonly string[];
  embeddingModelPath?: string;
  embeddingProjectorPath?: string;
  defaultEmbeddingModelPath?: string;
  mediaModels?: readonly ManagedLlamaModel[];
  serviceSettings?: {
    args?: readonly string[];
    env?: Readonly<Record<string, string | undefined>>;
  };
  defaultDirectIo?: boolean;
  routerTracked?: boolean;
};

function assertIniValue(value: string, label: string): string {
  if (/\r|\n/u.test(value)) {
    throw new Error(`${label} cannot contain a newline`);
  }
  return value;
}

function normalizePresetName(name: string): string {
  const colon = name.lastIndexOf(":");
  if (colon < 0) {
    return name;
  }
  const tag = name.slice(colon + 1);
  const quantization = /[-.]([a-zA-Z0-9_]+)$/u.exec(tag)?.[1] ?? tag;
  return name.slice(0, colon + 1) + quantization.replace(/[a-z]/g, (char) => char.toUpperCase());
}

export function readModelSections(contents: string) {
  const headers = [
    ...contents.matchAll(
      /(?<![^\r\n])\[[ \t]*([^\]]+)\][ \t]*(?:[;#][^\r\n]*)?(?:\r\n|\n|\r|(?![\s\S]))/g,
    ),
  ];
  return {
    headers,
    header: contents.slice(0, headers[0]?.index ?? contents.length),
    sections: new Map(
      headers.map((match, index) => [
        // SAFETY: the header expression always captures a nonempty section name.
        match[1]!,
        contents.slice(match.index, headers[index + 1]?.index ?? contents.length),
      ]),
    ),
  };
}

const PRESET_KEY_ALIASES: Record<string, string> = {
  m: "model",
  LLAMA_ARG_MODEL: "model",
  c: "ctx-size",
  LLAMA_ARG_CTX_SIZE: "ctx-size",
  n: "n-predict",
  predict: "n-predict",
  LLAMA_ARG_N_PREDICT: "n-predict",
  "no-jinja": "jinja",
  LLAMA_ARG_JINJA: "jinja",
  ub: "ubatch-size",
  LLAMA_ARG_UBATCH: "ubatch-size",
  embeddings: "embedding",
  LLAMA_ARG_EMBEDDINGS: "embedding",
  LLAMA_ARG_POOLING: "pooling",
  LLAMA_ARG_MMPROJ: "mmproj",
  mm: "mmproj",
  mmdev: "mmproj-device",
  MTMD_BACKEND_DEVICE: "mmproj-device",
  LLAMA_ARG_IMAGE_MAX_TOKENS: "image-max-tokens",
  np: "parallel",
  LLAMA_ARG_N_PARALLEL: "parallel",
  dev: "device",
  LLAMA_ARG_DEVICE: "device",
  sm: "split-mode",
  LLAMA_ARG_SPLIT_MODE: "split-mode",
  lm: "load-mode",
  LLAMA_ARG_LOAD_MODE: "load-mode",

  LLAMA_ARG_KV_UNIFIED_PER_SLOT: "kv-unified-per-slot",
};

// --load-mode and the switches it replaced (b10809 common/arg.cpp), with their environment names.
const LOAD_MODE_KEYS = new Set(
  `load-mode mlock LLAMA_ARG_MLOCK mmap no-mmap LLAMA_ARG_MMAP LLAMA_ARG_NO_MMAP dio direct-io
  ndio no-direct-io LLAMA_ARG_DIO LLAMA_ARG_NO_DIO`.split(/\s+/u),
);

// The comment marks the line as written by the plugin: llama.cpp's preset parser ends a value
// at the first `#`. A load-mode line without it, `load-mode = dio` included, is the operator's.
const MANAGED_DIRECT_IO_LINE = "load-mode = dio # OpenClaw default";
const withoutLineEnding = (line: string) => line.replace(/(?:\r\n|\n|\r)$/u, "");
const isManagedDirectIoLine = (line: string) => withoutLineEnding(line) === MANAGED_DIRECT_IO_LINE;

export function assertMediaPresetLimits(
  args: readonly string[],
  models: readonly { contextSize: number; imageMaxTokens: number }[],
): void {
  const limits: Record<string, number> = {
    "ctx-size": Math.min(...models.map((model) => model.contextSize)),
    "image-max-tokens": Math.min(...models.map((model) => model.imageMaxTokens)),
    parallel: 1,
  };
  for (let index = 0; index < args.length; index++) {
    const [option = "", inlineValue] = args[index]!.split("=", 2);
    const name = option.replace(/^--?/u, "").replaceAll("_", "-");
    const key = PRESET_KEY_ALIASES[name] ?? name;
    const limit = limits[key];
    if (limit === undefined) {
      continue;
    }
    const value = Number(inlineValue ?? args[++index]);
    if (!Number.isInteger(value) || value < 1 || value > limit) {
      throw new Error(
        `Router option ${option} exceeds the local media limit (${limit}). Lower it or move it into the existing model's preset section, then retry local media setup. Existing configuration is unchanged.`,
      );
    }
  }
}

const PRESET_SETTING_PATTERN =
  /(?<![^\r\n])([a-zA-Z_][a-zA-Z0-9_.-]*)([ \t]*=[ \t]*)([^\r\n]*?)([ \t]*(?:[;#][^\r\n]*)?)(\r\n|\n|\r|(?![\s\S]))/g;

function readSettingKeys(section: string | undefined): Set<string> {
  return new Set(
    [...(section ?? "").matchAll(PRESET_SETTING_PATTERN)].map(
      ([, key = ""]) => PRESET_KEY_ALIASES[key] ?? key,
    ),
  );
}

function readServiceSettingKeys(service: LlamaServerPresetOptions["serviceSettings"]): Set<string> {
  const caseInsensitiveEnv = process.platform === "win32";
  const keys = [
    ...Object.entries(service?.env ?? {})
      .filter(([, value]) => value !== undefined)
      .map(([key]) => (caseInsensitiveEnv ? key.toUpperCase() : key))
      .filter((key) => key.startsWith("LLAMA_ARG_")),
    ...(service?.args ?? [])
      .filter((arg) => arg.startsWith("-"))
      .map((arg) => (arg.startsWith("--") ? arg.slice(2).replaceAll("_", "-") : arg.slice(1))),
  ];
  return new Set(keys.map((key) => PRESET_KEY_ALIASES[key] ?? key));
}

function hasLoadModeChoice(keys: Iterable<string>): boolean {
  return [...keys].some((key) => LOAD_MODE_KEYS.has(key));
}

// The load-family setting lines of a section, each with its line ending.
function readLoadSettings(section: string): string[] {
  return [...section.matchAll(PRESET_SETTING_PATTERN)]
    .filter(([, key = ""]) => LOAD_MODE_KEYS.has(PRESET_KEY_ALIASES[key] ?? key))
    .map(([line]) => line);
}

export function withoutDirectIoDefault(preset: string): string {
  return preset.replace(PRESET_SETTING_PATTERN, (line: string) =>
    isManagedDirectIoLine(line) ? "" : line,
  );
}

// llama.cpp applies its own config.ini to every llama-server before the environment and the
// command line: the keys above the first section, then [default] and [*].
export function hasNativeLoadModeChoice(configIni: string): boolean {
  const { header, sections } = readModelSections(configIni);
  return [header, sections.get("default"), sections.get("*")].some((settings) =>
    hasLoadModeChoice(readSettingKeys(settings)),
  );
}

// Adds, keeps or removes the plugin's marked line in one model section. `undefined` keeps it
// as it is, unless the operator chose a load mode there.
function updateDirectIoDefault(
  section: string,
  wanted: boolean | undefined,
  newline: string,
): string {
  if (!wanted && !section.includes(MANAGED_DIRECT_IO_LINE)) {
    return section;
  }
  const settings = readLoadSettings(section);
  if (settings.some((line) => !isManagedDirectIoLine(line)) || wanted === false) {
    return withoutDirectIoDefault(section);
  }
  if (!wanted || settings.length === 1) {
    return section;
  }
  const contents = settings.length ? withoutDirectIoDefault(section) : section;
  return appendSettings(contents, [MANAGED_DIRECT_IO_LINE], newline);
}

function appendSettings(contents: string, lines: readonly string[], newline: string): string {
  let end = contents.length;
  while (end > 0 && (contents[end - 1] === "\n" || contents[end - 1] === "\r")) {
    end -= 1;
  }
  const first =
    end === contents.length ? newline : contents.startsWith("\r\n", end) ? "\r\n" : contents[end];
  return contents.slice(0, end) + first + lines.map((line) => line + newline).join("");
}

function draftSettings(draft: LlamaCppDraftRecipe, draftPath: string): Record<string, string> {
  return {
    "spec-type": draft.type,
    "spec-draft-model": assertIniValue(draftPath, "llama.cpp draft model path"),
    "spec-draft-n-max": String(draft.maxTokens),
    "spec-draft-ngl": "99",
    "n-gpu-layers": "all",
  };
}

function readSetting(section: string, name: string): string | undefined {
  return [...section.matchAll(PRESET_SETTING_PATTERN)]
    .find(([, key]) => (PRESET_KEY_ALIASES[key!] ?? key) === name)?.[3]
    ?.trim();
}

function removeManagedDraft(section: string): string {
  const lines = section.split(/(?<=\n|\r(?!\n))/u);
  const text = (line: string) => line.replace(/\r?\n$|\r$/u, "");
  const marker = lines.findIndex((line) => text(line).startsWith(CATALOG_DRAFT_MARKER));
  if (marker < 0) {
    return section;
  }
  const draftPath = text(lines[marker]!).slice(`${CATALOG_DRAFT_MARKER}: `.length);
  const blocks = LLAMA_CPP_MODEL_RECIPES.flatMap(({ draft }) =>
    draft && draftPath
      ? [Object.entries(draftSettings(draft, draftPath)).map(([key, value]) => `${key} = ${value}`)]
      : [],
  );
  const written = new Set(blocks.flat());
  const removed = new Set<string>();
  const end = lines.findIndex(
    (line, index) => index > marker && text(line) === CATALOG_DRAFT_END_MARKER,
  );
  return lines
    .filter((line, index) => {
      const setting = text(line);
      const key = setting.split(" = ", 1)[0]!;
      if (index === marker || index === end) {
        return false;
      }
      if (
        index < marker ||
        (end >= 0 && index > end) ||
        !written.has(setting) ||
        removed.has(key)
      ) {
        return true;
      }
      removed.add(key);
      return false;
    })
    .join("");
}

export function hasLlamaCppDraftOverride(
  existing: string | undefined,
  modelId: string,
  service?: LlamaServerPresetOptions["serviceSettings"],
): boolean {
  const keys = new Set(readServiceSettingKeys(service));
  for (const [name, section] of readModelSections(existing ?? "").sections) {
    if (name === "*" || normalizePresetName(name) === normalizePresetName(modelId)) {
      for (const key of readSettingKeys(removeManagedDraft(section))) {
        keys.add(key);
      }
    }
  }
  return [...keys].some((key) => {
    const name = key.split("=", 1)[0]!.toLowerCase().replaceAll("_", "-");
    return (
      name.startsWith("spec-") ||
      name.startsWith("llama-arg-spec-") ||
      name.includes("draft") ||
      [
        "md",
        "ngld",
        "hfd",
        "hfrd",
        "ngl",
        "gpu-layers",
        "n-gpu-layers",
        "llama-arg-n-gpu-layers",
        "fit",
        "llama-arg-fit",
      ].includes(name)
    );
  });
}

function resolveModelSectionName(sections: Map<string, string>, id: string): string {
  return (
    [...sections.keys()]
      .filter((candidate) => normalizePresetName(candidate) === normalizePresetName(id))
      .toSorted((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)))
      .at(-1) ?? id
  );
}

export function hasManagedLlamaCppDraft(preset: string | undefined, id: string): boolean {
  const { sections } = readModelSections(preset ?? "");
  return (
    sections
      .get(resolveModelSectionName(sections, id))
      ?.split(/\r\n|\n|\r/u)
      .some((line) => line.startsWith(CATALOG_DRAFT_MARKER)) === true
  );
}

export function removeManagedLlamaCppDraft(preset: string, id: string): string | undefined {
  if (!hasManagedLlamaCppDraft(preset, id)) {
    return undefined;
  }
  const { headers, sections } = readModelSections(preset);
  const name = resolveModelSectionName(sections, id);
  const start = headers.findLast((match) => match[1] === name)!.index;
  const section = sections.get(name)!;
  return (
    preset.slice(0, start) + removeManagedDraft(section) + preset.slice(start + section.length)
  );
}

function updateModelSection(
  sections: Map<string, string>,
  id: string,
  values: Record<string, string>,
  newline: string,
  draft?: Record<string, string>,
): void {
  assertIniValue(id, "llama.cpp model id");
  if (id.includes("]")) {
    throw new Error("llama.cpp model ids cannot contain ]");
  }
  const name = resolveModelSectionName(sections, id);
  const pending = new Set(Object.keys(values));
  const contents = (sections.get(name) ?? `[${id}]${newline}`).replace(
    PRESET_SETTING_PATTERN,
    (line, key: string, separator: string, _value: string, comment: string, ending: string) => {
      const canonical = PRESET_KEY_ALIASES[key] ?? key;
      if (!Object.hasOwn(values, canonical)) {
        return line;
      }
      pending.delete(canonical);
      return `${canonical}${separator}${values[canonical]}${comment}${ending}`;
    },
  );
  const added = [...pending].map((key) => `${key} = ${values[key]}`);
  if (draft) {
    added.push(
      `${CATALOG_DRAFT_MARKER}: ${draft["spec-draft-model"]}`,
      ...Object.entries(draft).map(([key, value]) => `${key} = ${value}`),
      CATALOG_DRAFT_END_MARKER,
    );
  }
  sections.set(name, appendSettings(contents, added, newline));
}

export function readNativeListener(contents: string) {
  const { header, sections } = readModelSections(contents);
  const listener: { host?: string; port?: string } = {};
  for (const scope of [sections.get("*"), sections.get("default") ?? header]) {
    const values = new Map(
      [...(scope ?? "").matchAll(PRESET_SETTING_PATTERN)].map(
        ([, key, , value]) => [key, value?.trim()] as const,
      ),
    );
    const host = values.get("host") ?? values.get("LLAMA_ARG_HOST");
    const port = values.get("port") ?? values.get("LLAMA_ARG_PORT");
    if (host) {
      listener.host = host;
    }
    if (port) {
      listener.port = port;
    }
  }
  return listener;
}

export function isManagedEmbeddingMediaSection(section: string | undefined) {
  return section?.split(/\r?\n/u).includes(EMBEDDING_MEDIA_MARKER) ?? false;
}

export function buildLlamaServerPreset(
  existing: string | undefined,
  params: LlamaServerPresetOptions,
): string {
  const newline = existing?.match(/\r\n|\n|\r/u)?.[0] ?? "\n";
  const { header, sections } = readModelSections(existing ?? "version = 1\n\n");
  const configuredIds = params.configuredChatModelIds
    ? new Set(params.configuredChatModelIds.map(normalizePresetName))
    : undefined;
  const models = [
    ...(params.chatModel.mode === "configure" ? [params.chatModel] : []),
    ...(params.mediaModels ?? []),
  ];
  // A requested model outside the inventory gets its section rebuilt below. The section
  // llama.cpp reads for it keeps its load settings.
  const rebuilt = new Set(models.map((model) => resolveModelSectionName(sections, model.id)));
  const mediaId = LLAMA_CPP_EMBEDDING_MEDIA_ID;
  if (params.embeddingProjectorPath && existing) {
    assertMediaSourceSettings(existing, false);
  }
  const mediaSection = sections.get(mediaId);
  const managedMedia = isManagedEmbeddingMediaSection(mediaSection);
  if (
    params.embeddingProjectorPath &&
    ((mediaSection && !managedMedia) ||
      resolveModelSectionName(sections, mediaId) !== mediaId ||
      configuredIds?.has(normalizePresetName(mediaId)) ||
      rebuilt.has(mediaId))
  ) {
    throw new Error(
      `The managed media embedding model ID "${mediaId}" conflicts with a configured model. Choose a different ID for the existing model or turn off media indexing.`,
    );
  }
  if (managedMedia) {
    sections.delete(mediaId);
  }
  const carried = new Map<string, string>();
  for (const [id, section] of sections) {
    if (
      id !== "*" &&
      id !== DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_ID &&
      (params.chatModel.mode === "remove" ||
        (configuredIds && !configuredIds.has(normalizePresetName(id))))
    ) {
      if (rebuilt.has(id)) {
        carried.set(
          normalizePresetName(id),
          readLoadSettings(section)
            .map((line) => withoutLineEnding(line) + newline)
            .join(""),
        );
      }
      sections.delete(id);
    }
  }
  const retained = new Set(sections.keys());
  const directIo =
    params.defaultDirectIo !== false &&
    (hasLoadModeChoice(readSettingKeys(sections.get("*"))) ||
      hasLoadModeChoice(
        readServiceSettingKeys({
          ...params.serviceSettings,
          args: params.serviceSettings?.args?.map((arg) => arg.split("=", 1)[0]!),
        }),
      ))
      ? false
      : params.defaultDirectIo;
  for (const model of models) {
    const wanted =
      model.draft && !hasLlamaCppDraftOverride(existing, model.id, params.serviceSettings);
    for (const [name, section] of sections) {
      if (
        normalizePresetName(name) === normalizePresetName(model.id) &&
        !(wanted && !model.draft?.path && readSetting(section, "model") === model.path)
      ) {
        sections.set(name, removeManagedDraft(section));
      }
    }
    updateModelSection(
      sections,
      model.id,
      {
        model: assertIniValue(model.path, "llama.cpp model path"),
        "ctx-size": String(model.contextSize ?? DEFAULT_LLAMA_CPP_CONTEXT_SIZE),
        "n-predict": String(model.maxTokens ?? 2048),
        jinja: "true",
        ...(model.projectorPath
          ? {
              mmproj: assertIniValue(model.projectorPath, "llama.cpp projector path"),
              "image-max-tokens": String(model.imageMaxTokens ?? 1024),
              parallel: "1",
              "load-on-startup": "false",
            }
          : {}),
        ...(model.device
          ? {
              device: assertIniValue(model.device, "llama.cpp device"),
              "mmproj-device": assertIniValue(model.device, "llama.cpp projector device"),
              "split-mode": "none",
            }
          : {}),
      },
      newline,
      wanted && model.draft?.path ? draftSettings(model.draft.recipe, model.draft.path) : undefined,
    );
  }
  for (const [name, section] of sections) {
    if (name === "*" || name === DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_ID) {
      continue;
    }
    const id = normalizePresetName(name);
    // Changing a live section reloads the model. A cold start needs positive support.
    const live = params.routerTracked && (carried.has(id) || retained.has(name));
    const wanted = live && directIo !== false ? undefined : directIo === true;
    sections.set(name, updateDirectIoDefault(section + (carried.get(id) ?? ""), wanted, newline));
  }
  const embeddingPath =
    params.embeddingModelPath ??
    (!sections.has(DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_ID)
      ? params.defaultEmbeddingModelPath
      : undefined);
  if (embeddingPath) {
    const configured = new Set([
      ...readSettingKeys(sections.get(DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_ID)),
      ...readSettingKeys(sections.get("*")),
      ...readServiceSettingKeys(params.serviceSettings),
    ]);
    const defaults: Record<string, string> = {
      parallel: "1",
      "ctx-size": String(DEFAULT_LLAMA_CPP_EMBEDDING_CONTEXT_SIZE),
      "ubatch-size": String(DEFAULT_LLAMA_CPP_EMBEDDING_CONTEXT_SIZE),
    };
    if (configured.has("parallel") || configured.has("kv-unified-per-slot")) {
      delete defaults["ctx-size"];
    }
    for (const key of configured) {
      delete defaults[key];
    }
    updateModelSection(
      sections,
      DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_ID,
      {
        model: assertIniValue(embeddingPath, "llama.cpp embedding model path"),
        embedding: "true",
        ...defaults,
      },
      newline,
    );
  }
  if (params.embeddingProjectorPath && embeddingPath) {
    sections.set(
      mediaId,
      mediaSection ?? `[${mediaId}]${newline}${EMBEDDING_MEDIA_MARKER}${newline}`,
    );
    updateModelSection(
      sections,
      mediaId,
      {
        model: assertIniValue(embeddingPath, "llama.cpp embedding model path"),
        mmproj: assertIniValue(params.embeddingProjectorPath, "llama.cpp embedding projector path"),
        device: "none",
        "mmproj-device": "none",
        "split-mode": "none",
        embedding: "true",
        parallel: "1",
        "ctx-size": String(DEFAULT_LLAMA_CPP_EMBEDDING_CONTEXT_SIZE),
        "ubatch-size": String(DEFAULT_LLAMA_CPP_EMBEDDING_CONTEXT_SIZE),
        "load-on-startup": "false",
      },
      newline,
    );
  } else if (
    managedMedia &&
    mediaSection &&
    !sections.has(mediaId) &&
    (!embeddingPath || readSetting(mediaSection, "model") === embeddingPath)
  ) {
    sections.set(mediaId, mediaSection);
  }
  const embeddingSection = sections.get(DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_ID);
  if (!embeddingSection && params.mediaModels === undefined) {
    throw new Error("llama.cpp embedding model path is required for a new managed preset");
  }
  sections.delete(DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_ID);
  const orderedSections = [
    ...[...sections]
      .toSorted(([left], [right]) => Number(left > right) - Number(left < right))
      .map(([, section]) => section),
    ...(embeddingSection ? [embeddingSection] : []),
  ];
  return (
    header +
    (header && !/[\r\n]$/u.test(header) ? newline : "") +
    orderedSections.map((section) => section.replace(/[\r\n]+$/u, "")).join(newline + newline) +
    newline
  );
}

const MEDIA_SOURCE_KEYS = new Set(
  `mmu mmproj-url LLAMA_ARG_MMPROJ_URL mu model-url LLAMA_ARG_MODEL_URL
  dr docker-repo LLAMA_ARG_DOCKER_REPO hf hfr hf-repo LLAMA_ARG_HF_REPO hff hf-file LLAMA_ARG_HF_FILE
  shard ple LLAMA_ARG_SHARD`.split(/\s+/u),
);

const MEDIA_MODEL_SHORTCUTS = new Set(
  `embd-gemma-default fim-qwen-1.5b-default fim-qwen-3b-default
  fim-qwen-7b-default fim-qwen-7b-spec fim-qwen-14b-spec fim-qwen-30b-default
  gpt-oss-20b-default gpt-oss-120b-default vision-gemma-4b-default vision-gemma-12b-default`.split(
    /\s+/u,
  ),
);

export function mediaSourceError(key: string, source: string) {
  return Object.assign(
    new Error(
      `Local media embeddings require the verified model and projector. Remove ${key} from ${source}, move model-specific settings into that model's preset section, and restart the router.`,
    ),
    { code: "UNSUPPORTED_EMBEDDING_MEDIA" },
  );
}

export function assertMediaSource(
  key: string,
  value: string,
  source: string,
  managedPaths = false,
) {
  const pathKey = PRESET_KEY_ALIASES[key] ?? key;
  if (
    MEDIA_MODEL_SHORTCUTS.has(key) ||
    (value &&
      (MEDIA_SOURCE_KEYS.has(key) ||
        (!managedPaths && (pathKey === "model" || pathKey === "mmproj")))) ||
    ((key === "no-mmproj" || key === "no-mmproj-auto") && /^(?:true|1|on|enabled)$/u.test(value)) ||
    ((key === "mmproj-auto" || key === "LLAMA_ARG_MMPROJ_AUTO") &&
      /^(?:false|0|off|disabled)$/u.test(value)) ||
    key === "LLAMA_ARG_NO_MMPROJ_AUTO"
  ) {
    throw mediaSourceError(key, source);
  }
}

const EMBEDDING_WORKER_SETTINGS = new Set([
  ...LOAD_MODE_KEYS,
  ...`model embedding parallel ctx-size ubatch-size batch-size threads threads-batch
  device mmproj-device split-mode main-gpu ngl gpu-layers n-gpu-layers LLAMA_ARG_N_GPU_LAYERS
  load-on-startup kv-unified-per-slot`.split(/\s+/u),
]);

function assertSharedEmbeddingSettings(sections: Map<string, string>) {
  const pooling = (id: string) => {
    let selected: string | undefined;
    for (const [, name = "", , value = ""] of (sections.get(id) ?? "").matchAll(
      PRESET_SETTING_PATTERN,
    )) {
      const key = PRESET_KEY_ALIASES[name] ?? name;
      if (
        EMBEDDING_WORKER_SETTINGS.has(key) ||
        (id === LLAMA_CPP_EMBEDDING_MEDIA_ID && key === "mmproj")
      ) {
        continue;
      }
      if (key !== "pooling") {
        throw Object.assign(
          new Error(
            `Remove ${name} from the [${id}] embedding preset section or use a supported shared setting in [*]. Restart the router. If vector settings changed, run openclaw memory reset --agent <id> followed by openclaw memory index --agent <id> for each affected agent.`,
          ),
          { code: "UNSUPPORTED_EMBEDDING_MEDIA" },
        );
      }
      if (selected !== undefined && selected !== value.trim()) {
        return null;
      }
      selected = value.trim();
    }
    return selected;
  };
  const text = pooling(DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_ID);
  if (text === null || text !== pooling(LLAMA_CPP_EMBEDDING_MEDIA_ID)) {
    throw Object.assign(
      new Error(
        "Use the same pooling setting for text and media embeddings. Preserve the original text pooling and restart the router. If pooling changed, reset and reindex each affected agent.",
      ),
      { code: "UNSUPPORTED_EMBEDDING_MEDIA" },
    );
  }
}

export function assertMediaSourceSettings(contents: string, native: boolean) {
  const { header, sections } = readModelSections(contents);
  const scopes = native
    ? [sections.get("*"), sections.get("default") ?? header]
    : [sections.get("*"), sections.get(LLAMA_CPP_EMBEDDING_MEDIA_ID)];
  for (const scope of scopes) {
    for (const [, key = "", , value = ""] of (scope ?? "").matchAll(PRESET_SETTING_PATTERN)) {
      assertMediaSource(
        key,
        value,
        native ? "llama.cpp config.ini" : "the [*] or managed media preset section",
        !native,
      );
    }
  }
  if (!native) {
    assertSharedEmbeddingSettings(sections);
  }
}
