import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-shared";
import {
  DEFAULT_LLAMA_CPP_CONTEXT_SIZE,
  DEFAULT_LLAMA_CPP_EMBEDDING_CONTEXT_SIZE,
  DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_ID,
} from "./defaults.js";
import { LLAMA_CPP_MODEL_RECIPES, type LlamaCppDraftRecipe } from "./model-catalog.js";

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

function readModelSections(contents: string) {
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
  LLAMA_ARG_MMPROJ: "mmproj",
  mm: "mmproj",
  mmdev: "mmproj-device",
  MTMD_BACKEND_DEVICE: "mmproj-device",
  LLAMA_ARG_IMAGE_MAX_TOKENS: "image-max-tokens",
  np: "parallel",
  LLAMA_ARG_N_PARALLEL: "parallel",
  dev: "device",
  LLAMA_ARG_DEVICE: "device",
  devd: "spec-draft-device",
  "device-draft": "spec-draft-device",
  ot: "override-tensor",
  LLAMA_ARG_OVERRIDE_TENSOR: "override-tensor",
  otd: "spec-draft-override-tensor",
  "override-tensor-draft": "spec-draft-override-tensor",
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

function assertCpuDevice(setting: string, value: string | undefined): void {
  if (value !== "none") {
    throw new Error(
      `The managed CPU runtime cannot use ${setting}. Remove this setting or set it to none, then retry. Existing configuration is unchanged.`,
    );
  }
}

function modelDeviceSettings(device: string, projectorPath: unknown): Record<string, string> {
  return {
    device: assertIniValue(device, "llama.cpp device"),
    ...(typeof projectorPath === "string" && projectorPath ? { "mmproj-device": device } : {}),
  };
}

export function assertCpuModelDevices(
  provider: ModelProviderConfig | undefined,
  args: readonly string[] | undefined,
  replaced?: ReadonlySet<string>,
): void {
  const overrides = new Set<string>();
  for (const { setting, option, value } of cpuRouterOptions(args)) {
    if (DEVICE_OPTIONS.has(option)) {
      assertCpuDevice(setting, value);
      overrides.add(option);
    }
  }
  for (const { id, baseUrl, params } of provider?.models ?? []) {
    if (replaced?.has(id) || (baseUrl && baseUrl !== provider?.baseUrl)) {
      continue;
    }
    const device = params?.device;
    if (typeof device === "string" && device) {
      for (const option of Object.keys(modelDeviceSettings(device, params?.mmprojPath))) {
        if (!overrides.has(option)) {
          assertCpuDevice(`[${id}] params.device (${option})`, device);
        }
      }
    }
  }
}

const DEVICE_OPTIONS = new Set(["device", "mmproj-device", "spec-draft-device"]);
const TENSOR_OPTIONS = new Set(["override-tensor", "spec-draft-override-tensor"]);

function* cpuRouterOptions(args: readonly string[] = []) {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (!arg.startsWith("-")) {
      continue;
    }
    const key = arg.startsWith("--") ? arg.slice(2).replaceAll("_", "-") : arg.slice(1);
    const option = PRESET_KEY_ALIASES[key] ?? key;
    if (DEVICE_OPTIONS.has(option) || TENSOR_OPTIONS.has(option)) {
      yield { setting: `router ${arg}`, option, value: args[++index] ?? "" };
    }
  }
}

export function resolveCpuTensorChecks(
  preset: string,
  args: readonly string[] = [],
  configuredIds: readonly string[] = [],
) {
  const checks: { setting: string; option: string; value: string }[] = [];
  function check(setting: string, option: string, value: string) {
    if (DEVICE_OPTIONS.has(option)) {
      assertCpuDevice(setting, value);
    } else if (TENSOR_OPTIONS.has(option)) {
      checks.push({ setting, option, value });
    }
  }
  const overrides = new Set<string>();
  for (const { setting, option, value } of cpuRouterOptions(args)) {
    check(setting, option, value);
    overrides.add(option);
  }
  const { header, sections } = readModelSections(preset);
  function settingsFor(id: string, section = "") {
    const settings = new Map<string, { setting: string; value: string }>();
    for (const [, key = "", , value = ""] of section.matchAll(PRESET_SETTING_PATTERN)) {
      const option = PRESET_KEY_ALIASES[key] ?? key;
      if (overrides.has(option) || (!DEVICE_OPTIONS.has(option) && !TENSOR_OPTIONS.has(option))) {
        continue;
      }
      const setting = `preset [${id}] ${key}`;
      if ((settings.get(option)?.setting ?? "") <= setting) {
        settings.set(option, { setting, value });
      }
    }
    return settings;
  }
  const defaults = settingsFor("*", sections.get("*"));
  const namedDefault = sections.get("default") ?? header;
  if ([...namedDefault.matchAll(PRESET_SETTING_PATTERN)].some(([, key]) => key !== "version")) {
    sections.set("default", namedDefault);
  } else {
    sections.delete("default");
  }
  // A retained model without a dedicated section still uses the shared settings.
  for (const id of configuredIds) {
    if (!sections.has(resolveModelSectionName(sections, id))) {
      sections.set(id, "");
    }
  }
  const checked = new Set<{ setting: string; value: string }>();
  for (const [id, section] of sections) {
    if (id === "*") {
      continue;
    }
    for (const [option, entry] of new Map([...defaults, ...settingsFor(id, section)])) {
      if (!checked.has(entry)) {
        check(entry.setting, option, entry.value);
        checked.add(entry);
      }
    }
  }
  return checks;
}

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
              ...modelDeviceSettings(model.device, model.projectorPath),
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
