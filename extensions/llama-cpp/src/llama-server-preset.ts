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
  // Settings the router already passes to every model: its args and its effective environment.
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

// Native INI uses CR/LF boundaries; Unicode separators stay inside comments and values.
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

// Match native aliases so an old spelling cannot override an updated managed setting.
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
  sm: "split-mode",
  LLAMA_ARG_SPLIT_MODE: "split-mode",
  lm: "load-mode",
  LLAMA_ARG_LOAD_MODE: "load-mode",

  LLAMA_ARG_KV_UNIFIED_PER_SLOT: "kv-unified-per-slot",
};

const LOAD_MODE_KEYS = new Set([
  "load-mode",
  "mlock",
  "LLAMA_ARG_MLOCK",
  "mmap",
  "no-mmap",
  "LLAMA_ARG_MMAP",
  "LLAMA_ARG_NO_MMAP",
  "dio",
  "direct-io",
  "ndio",
  "no-direct-io",
  "LLAMA_ARG_DIO",
  "LLAMA_ARG_NO_DIO",
]);

// The comment marks the line as written by the plugin: llama.cpp's preset parser ends a value
// at the first `#`. A load-mode line without it, `load-mode = dio` included, is the operator's.
const MANAGED_DIRECT_IO_LINE = "load-mode = dio # OpenClaw default";

const loadModeKeyNames = [
  ...LOAD_MODE_KEYS,
  ...Object.keys(PRESET_KEY_ALIASES).filter((key) => LOAD_MODE_KEYS.has(PRESET_KEY_ALIASES[key]!)),
];
const USER_LOAD_SETTING_PATTERN = new RegExp(
  `(?:^|[\\r\\n])(?!${MANAGED_DIRECT_IO_LINE}(?:[\\r\\n]|$))(?:${loadModeKeyNames.join("|")})[ \\t]*=`,
  "u",
);

function isManagedDirectIo(line: string): boolean {
  return line.replace(/(?:\r\n|\n|\r)$/u, "") === MANAGED_DIRECT_IO_LINE;
}

const VALUE_OPTIONS = new Set(
  `--adaptive-decay --adaptive-target --alias --api-key --api-key-file --api-prefix --batch-size
  --cache-ram --cache-reuse --cache-type-k --cache-type-k-draft --cache-type-v --cache-type-v-draft
  --chat-template --chat-template-file --chat-template-kwargs --checkpoint-min-step --connect-code
  --control-vector --control-vector-layer-range --control-vector-scaled --cors-headers
  --cors-methods --cors-origins --cpu-mask --cpu-mask-batch --cpu-mask-batch-draft
  --cpu-mask-draft --cpu-range --cpu-range-batch --cpu-range-draft --cpu-strict
  --cpu-strict-batch --cpu-strict-batch-draft --cpu-strict-draft --ctx-checkpoints --ctx-size
  --defrag-thold --device --device-draft --docker-repo --draft --draft-max --draft-min --draft-n
  --draft-n-min --draft-p-min --draft-p-split --dry-allowed-length --dry-base --dry-multiplier
  --dry-penalty-last-n --dry-sequence-breaker --dynatemp-exp --dynatemp-range --embd-normalize
  --fit --fit-ctx --fit-target --flash-attn --frequency-penalty --gpu-layers --gpu-layers-draft
  --grammar --grammar-file --hf-file --hf-repo --hf-repo-draft --hf-token --host
  --image-max-tokens --image-min-tokens --in-prefix --in-suffix --json-schema --json-schema-file
  --keep --kv-unified-per-slot --lazy-mode --load-mode --log-colors --log-file --log-prompts-dir
  --log-verbosity --logit-bias --lookup-cache-dynamic --lookup-cache-static --lora --lora-scaled
  --main-gpu --mcp-servers-config --mcp-servers-json --media-path --min-p --mirostat
  --mirostat-ent --mirostat-lr --mmproj --mmproj-device --mmproj-url --model --model-draft
  --model-url --models-dir --models-max --models-memory-margin --models-preset
  --moe-cache-cpu-share --moe-cache-mib --mtmd-batch-max-tokens --n-cpu-ffn
  --n-cpu-moe --n-cpu-moe-draft --n-gpu-layers --n-gpu-layers-draft --n-predict --numa
  --override-kv --override-tensor --override-tensor-draft --parallel --path --ple --poll --poll-batch
  --poll-batch-draft --poll-draft --pooling --port --predict --presence-penalty --prio
  --prio-batch --prio-batch-draft --prio-draft --prompt --reasoning --reasoning-budget
  --reasoning-budget-message --reasoning-effort --reasoning-format --repeat-last-n
  --repeat-penalty --reverse-prompt --rope-freq-base --rope-freq-scale --rope-scale
  --rope-scaling --rpc --sampler-seq --samplers --sampling-seq --seed --shard --sleep-idle-seconds
  --slot-prompt-similarity --slot-save-path --spec-draft-cpu-mask --spec-draft-cpu-mask-batch
  --spec-draft-cpu-range --spec-draft-cpu-strict --spec-draft-cpu-strict-batch
  --spec-draft-device --spec-draft-hf --spec-draft-model --spec-draft-n-cpu-moe
  --spec-draft-n-max --spec-draft-n-min --spec-draft-n-ubatch --spec-draft-ncmoe --spec-draft-ngl
  --spec-draft-override-tensor --spec-draft-p-min --spec-draft-p-split --spec-draft-poll
  --spec-draft-poll-batch --spec-draft-prio --spec-draft-prio-batch --spec-draft-sampling
  --spec-draft-threads
  --spec-draft-threads-batch --spec-draft-type-k --spec-draft-type-v --spec-ngram-map-k-min-hits
  --spec-ngram-map-k-size-m --spec-ngram-map-k-size-n --spec-ngram-map-k4v-min-hits
  --spec-ngram-map-k4v-size-m --spec-ngram-map-k4v-size-n --spec-ngram-min-hits
  --spec-ngram-mod-n-match --spec-ngram-mod-n-max --spec-ngram-mod-n-min
  --spec-ngram-simple-min-hits --spec-ngram-simple-size-m --spec-ngram-simple-size-n
  --spec-ngram-size-m --spec-ngram-size-n --spec-synth-len --spec-synth-rates --spec-type
  --split-mode --sse-ping-interval --ssl-cert-file --ssl-key-file --swa-checkpoints
  --system-prompt --tags --temp --temperature --tensor-split --threads --threads-batch
  --threads-batch-draft --threads-draft --threads-http --timeout --tools --tools-runtime --top-k
  --top-n-sigma --top-nsigma --top-p --tts-lang --tts-voice --typical --typical-p --ubatch-size
  --ui-config
  --ui-config-file --verbosity --video-ffmpeg-dir --video-fps --video-timestamp-interval
  --webui-config --webui-config-file --xtc-probability --xtc-threshold --yarn-attn-factor
  --yarn-beta-fast --yarn-beta-slow --yarn-ext-factor --yarn-orig-ctx -C -Cb -Cbd -Cd -Cr -Crb
  -Crd -a -b -c -cms -cram -ctk -ctkd -ctv -ctvd -ctxcp -dev -devd -dr -dt -fa -fit -fitc -fitt
  -hf -hfd -hff -hfr -hfrd -hft -j -jf -l -lcd -lcs -lm -lv -lzm -m -md -mg -mm -mmdev -mmu -mu
  -n -ncffn -ncmoe -ncmoed -ngl -ngld -np -ot -otd -p -r -rea -s -sm -sps -sys -t -tb -tbd -td
  -to -ts -ub`.split(/\s+/u),
);

function withoutOptionValues(args: readonly string[] = []): string[] {
  const options: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    const option = arg.startsWith("--") ? arg.replaceAll("_", "-") : arg;
    options.push(arg.split("=", 1)[0]!);
    if (VALUE_OPTIONS.has(option)) {
      index += option === "--control-vector-layer-range" ? 2 : 1;
    }
  }
  return options;
}

// Router CLI options override model sections in the pinned llama.cpp runtime.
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

// Router children inherit the service env, so those keys count as configured too. A preset
// key becomes a child CLI option, which llama.cpp applies over the inherited env value.
function readServiceSettingKeys(service: LlamaServerPresetOptions["serviceSettings"]): Set<string> {
  const caseInsensitiveEnv = process.platform === "win32";
  const keys = [
    ...Object.entries(service?.env ?? {})
      .filter(([, value]) => value !== undefined)
      // The env aliases are uppercase, so this matches `llama_arg_n_parallel` the way Windows does.
      .map(([key]) => (caseInsensitiveEnv ? key.toUpperCase() : key))
      .filter((key) => key.startsWith("LLAMA_ARG_")),
    ...(service?.args ?? [])
      .filter((arg) => arg.startsWith("-"))
      // Native CLI normalizes underscores only in double-dash options.
      .map((arg) => (arg.startsWith("--") ? arg.slice(2).replaceAll("_", "-") : arg.slice(1))),
  ];
  return new Set(keys.map((key) => PRESET_KEY_ALIASES[key] ?? key));
}

function hasLoadModeChoice(keys: Iterable<string>): boolean {
  return [...keys].some((key) => LOAD_MODE_KEYS.has(key));
}

// llama.cpp applies its own config.ini to every llama-server before the environment and the
// command line: the keys above the first section, then [default] and [*].
export function hasNativeLoadModeChoice(configIni: string): boolean {
  const { header, sections } = readModelSections(configIni);
  return [header, sections.get("default"), sections.get("*")].some((settings) =>
    hasLoadModeChoice(readSettingKeys(settings)),
  );
}

function appendSettings(contents: string, lines: readonly string[], newline: string): string {
  if (lines.length === 0) {
    return contents;
  }
  const ending = /(\r\n|[\r\n])[\r\n]*$/u.exec(contents);
  const first = ending?.[1] ?? newline;
  return (
    contents.slice(0, ending?.index ?? contents.length) +
    first +
    lines.map((line) => line + newline).join("")
  );
}

const SECTION_SEPARATOR_PATTERN = /(?:\r\n|\n|\r)[ \t\r\n]*$/u;

function updateDirectIoDefault(
  section: string,
  wanted: boolean | undefined,
  newline: string,
): string {
  if (!wanted && !section.includes(MANAGED_DIRECT_IO_LINE)) {
    return section;
  }
  const userChoice = USER_LOAD_SETTING_PATTERN.test(section);
  if (wanted === undefined && !userChoice) {
    return section;
  }
  let missing = wanted === true && !userChoice;
  const contents = section.replace(PRESET_SETTING_PATTERN, (line: string) => {
    if (!isManagedDirectIo(line)) {
      return line;
    }
    const kept = missing ? line : "";
    missing = false;
    return kept;
  });
  if (!missing) {
    return contents;
  }
  const separator = SECTION_SEPARATOR_PATTERN.exec(contents);
  return (
    contents.slice(0, separator?.index ?? contents.length) +
    newline +
    MANAGED_DIRECT_IO_LINE +
    (separator?.[0] ?? newline)
  );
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
  // Native presets sort raw names before resolving quantization aliases.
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
  let contents = (sections.get(name) ?? `[${id}]${newline}`).replace(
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
  contents = appendSettings(
    contents,
    [...pending].map((key) => `${key} = ${values[key]}`),
    newline,
  );
  if (draft) {
    contents += [
      `${CATALOG_DRAFT_MARKER}: ${draft["spec-draft-model"]}`,
      ...Object.entries(draft).map(([key, value]) => `${key} = ${value}`),
      CATALOG_DRAFT_END_MARKER,
    ]
      .map((line) => `${/[\r\n]$/u.test(contents) ? "" : newline}${line}${newline}`)
      .join("");
  }
  sections.set(name, contents);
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
  const removed = new Map<string, { id: string; section: string }>();
  for (const [id, section] of sections) {
    if (
      id !== "*" &&
      id !== DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_ID &&
      (params.chatModel.mode === "remove" ||
        (configuredIds && !configuredIds.has(normalizePresetName(id))))
    ) {
      const normalized = normalizePresetName(id);
      const prior = removed.get(normalized);
      if (!prior || Buffer.compare(Buffer.from(id), Buffer.from(prior.id)) > 0) {
        removed.set(normalized, { id, section });
      }
      sections.delete(id);
    }
  }
  const models = [
    ...(params.chatModel.mode === "configure" ? [params.chatModel] : []),
    ...(params.mediaModels ?? []),
  ];
  const serviceKeys = readServiceSettingKeys(params.serviceSettings);
  const globalKeys = readSettingKeys(sections.get("*"));
  const directIo =
    params.defaultDirectIo !== false &&
    (hasLoadModeChoice(globalKeys) ||
      hasLoadModeChoice(
        readServiceSettingKeys({
          ...params.serviceSettings,
          args: withoutOptionValues(params.serviceSettings?.args),
        }),
      ))
      ? false
      : params.defaultDirectIo;
  const retained = directIo && params.routerTracked ? new Set(sections.keys()) : undefined;
  const setDirectIoDefault = (onlyAboveSpaces: boolean) => {
    for (const [name, section] of sections) {
      if (
        name !== "*" &&
        name !== DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_ID &&
        (!onlyAboveSpaces || /[ \t]/u.test(SECTION_SEPARATOR_PATTERN.exec(section)?.[0] ?? ""))
      ) {
        // A request may rebuild a section that the inventory filter above deleted, under the
        // name llama.cpp resolves it to. That section is retained, with its load settings.
        const previous = removed.get(normalizePresetName(name))?.section;
        const wanted = retained && (previous || retained.has(name)) ? undefined : directIo;
        let contents = section;
        if (previous && directIo !== false) {
          // Its other settings are discarded, as before.
          const settings: string[] = [];
          const withoutLoadSettings = previous.replace(
            PRESET_SETTING_PATTERN,
            (line, key: string) => {
              if (!LOAD_MODE_KEYS.has(PRESET_KEY_ALIASES[key] ?? key)) {
                return line;
              }
              settings.push(line.replace(/(?:\r\n|\n|\r)$/u, ""));
              return "";
            },
          );
          if (settings.length > 0) {
            contents =
              withoutLoadSettings.replace(/[\r\n]+$/u, "") === section.replace(/[\r\n]+$/u, "")
                ? previous
                : appendSettings(section, settings, newline);
          }
        }
        sections.set(name, updateDirectIoDefault(contents, wanted, newline));
      }
    }
  };
  if (directIo && !params.routerTracked) {
    setDirectIoDefault(true);
  }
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
    // batch-size/ubatch-size deliberately stay at llama.cpp's defaults. llama.cpp applies a cancel
    // only between logical batches; on a 24-thread CPU run, 1024/512 cut cancel release from ~2.7 s
    // to ~0.6 s but slowed 4k/8k prefill by ~10%. Tune via localService.args if needed.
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
  setDirectIoDefault(false);
  const embeddingPath =
    params.embeddingModelPath ??
    (!sections.has(DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_ID)
      ? params.defaultEmbeddingModelPath
      : undefined);
  if (embeddingPath) {
    const configured = new Set([
      ...readSettingKeys(sections.get(DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_ID)),
      ...globalKeys,
      ...serviceKeys,
    ]);
    // One slot bounds the vocabulary-sized output buffer to one input (ggml-org/llama.cpp#29388).
    const defaults: Record<string, string> = {
      parallel: "1",
      "ctx-size": String(DEFAULT_LLAMA_CPP_EMBEDDING_CONTEXT_SIZE),
      "ubatch-size": String(DEFAULT_LLAMA_CPP_EMBEDDING_CONTEXT_SIZE),
    };
    // Explicit slots can divide total context; a per-slot cap can also auto-size it.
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
