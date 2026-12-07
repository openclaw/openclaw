import type { ModelDefinitionConfig } from "openclaw/plugin-sdk/provider-model-shared";
import {
  DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_SIZE_BYTES,
  DEFAULT_LLAMA_CPP_MODEL_CACHE_FILE,
  DEFAULT_LLAMA_CPP_MODEL_ID,
  DEFAULT_LLAMA_CPP_MODEL_REVISION,
  DEFAULT_LLAMA_CPP_MODEL_SHA256,
  DEFAULT_LLAMA_CPP_MODEL_SIZE_BYTES,
  DEFAULT_LLAMA_CPP_MODEL_URI,
  buildLlamaCppModel,
  resolveLlamaCppModelSource,
} from "./defaults.js";
import { formatLlamaCppMemory, type LlamaCppHardware } from "./hardware.js";

const GIB = 1024 ** 3;

type CatalogArtifact = {
  fileName: string;
  url: string;
  expectedSize: number;
  expectedSha256: string;
};

export type LlamaCppDraftRecipe = {
  source: string;
  artifact: CatalogArtifact;
  memoryBytes: number;
  platform: NodeJS.Platform;
  arch: string;
  backend: "cuda";
  devices: readonly string[];
  contextSize: number;
  type: "draft-dflash2";
  maxTokens: number;
};

export type LlamaCppModelRecipe = {
  model: ModelDefinitionConfig;
  sizeBytes: number;
  memoryBytes: number;
  minimumSystemMemoryBytes: number;
  requiresAcceleration: boolean;
  artifact: CatalogArtifact;
  draft?: LlamaCppDraftRecipe;
};

function modelRecipe(params: {
  id: string;
  name: string;
  repository: string;
  file: string;
  revision: string;
  sha256: string;
  sizeBytes: number;
  memoryGiB: number;
  minimumSystemGiB: number;
  requiresAcceleration?: boolean;
  reasoning?: boolean;
  maxTokens?: number;
  source?: string;
  cacheFile?: string;
  draft?: LlamaCppDraftRecipe;
}): LlamaCppModelRecipe {
  const source = params.source ?? `hf:${params.repository}/${params.file}#${params.revision}`;
  return {
    model: buildLlamaCppModel({ ...params, source }),
    sizeBytes: params.sizeBytes,
    memoryBytes: params.memoryGiB * GIB,
    minimumSystemMemoryBytes: params.minimumSystemGiB * GIB,
    requiresAcceleration: params.requiresAcceleration ?? false,
    ...(params.draft ? { draft: params.draft } : {}),
    artifact: {
      fileName:
        params.cacheFile ??
        `hf_${params.repository.replaceAll("/", "_")}_${params.revision}_${params.file}`,
      url: `https://huggingface.co/${params.repository}/resolve/${params.revision}/${params.file}?download=true`,
      expectedSize: params.sizeBytes,
      expectedSha256: params.sha256,
    },
  };
}

// Ordered by recommendation tier, not a benchmark score. These text-only recipes use
// native tool templates and 64K context; no unverified vision projector is enabled.
// Budgets include weights, KV cache, compute buffers, and the concurrent embedding model.
export const LLAMA_CPP_MODEL_RECIPES: readonly LlamaCppModelRecipe[] = [
  modelRecipe({
    id: "qwen3.8-27b-ud-q4_k_m",
    name: "Qwen3.8 27B (UD-Q4_K_M)",
    repository: "unsloth/Qwen3.8-27B-GGUF",
    file: "Qwen3.8-27B-UD-Q4_K_M.gguf",
    revision: "4ca720788d1e01f1bff70c033e0d0028fd02e502",
    sha256: "322e194ff79741c7baa497c240f677f54b201b0efab44ca8e50f122b39123482",
    sizeBytes: 16_464_440_224,
    memoryGiB: 22,
    minimumSystemGiB: 32,
    requiresAcceleration: true,
    reasoning: true,
    maxTokens: 16384,
  }),
  modelRecipe({
    id: "muse-glimmer-30b-q4_k_m",
    name: "Muse Glimmer 30B (Q4_K_M)",
    repository: "meta-models/Muse-Glimmer-30B-GGUF",
    file: "Muse-Glimmer-30B-KQuant-17GB-Q4_K_M.gguf",
    revision: "70bf1b61ac09f91b24d39038091b41c582bc5d7a",
    sha256: "4cc57c0f51040a226e5a72cc47b7613f7772950e460a665f7083de89f183f60e",
    sizeBytes: 16_756_683_904,
    memoryGiB: 20,
    minimumSystemGiB: 32,
    requiresAcceleration: true,
    reasoning: true,
    maxTokens: 16384,
    draft: {
      source:
        "hf:z-lab/Muse-Glimmer-30B-DFlash2-GGUF/Muse-Glimmer-30B-DFlash2-Q4_K_M.gguf#880882627431093d99d3b2368efb4a6fcf12d4cb",
      artifact: {
        fileName:
          "hf_z-lab_Muse-Glimmer-30B-DFlash2-GGUF_880882627431093d99d3b2368efb4a6fcf12d4cb_Muse-Glimmer-30B-DFlash2-Q4_K_M.gguf",
        url: "https://huggingface.co/z-lab/Muse-Glimmer-30B-DFlash2-GGUF/resolve/880882627431093d99d3b2368efb4a6fcf12d4cb/Muse-Glimmer-30B-DFlash2-Q4_K_M.gguf?download=true",
        expectedSize: 1_645_657_280,
        expectedSha256: "93dbfb6f88e4645dec1347cf93f9d6fc80b90d413038722385b2a8e53565c949",
      },
      memoryBytes: 3 * GIB,
      platform: "linux",
      arch: "x64",
      backend: "cuda",
      devices: ["NVIDIA L40S"],
      contextSize: 65536,
      type: "draft-dflash2",
      maxTokens: 15,
    },
  }),
  modelRecipe({
    id: "gemma-4-26b-a4b-it-ud-q4_k_m",
    name: "Gemma 4 26B A4B (UD-Q4_K_M)",
    repository: "unsloth/gemma-4-26B-A4B-it-GGUF",
    file: "gemma-4-26B-A4B-it-UD-Q4_K_M.gguf",
    revision: "c099eb48e663fd284577b04978a94ffccb261841",
    sha256: "f2c28b3dc4776931ac6f879e11f203dec637ea0f14267a86ec8f6165f63f293f",
    sizeBytes: 16_947_541_728,
    memoryGiB: 22,
    minimumSystemGiB: 32,
    requiresAcceleration: true,
  }),
  modelRecipe({
    id: "gemma-4-12b-it-q4_k_m",
    name: "Gemma 4 12B (Q4_K_M)",
    repository: "unsloth/gemma-4-12b-it-GGUF",
    file: "gemma-4-12b-it-Q4_K_M.gguf",
    revision: "fc034cfff751157913579611efad8462ac1be606",
    sha256: "0a270ec9fe6b34f4a0d33992b6135117b484ebc4766ab76b51d4ae8c457e4c42",
    sizeBytes: 7_121_861_440,
    memoryGiB: 12,
    minimumSystemGiB: 24,
    requiresAcceleration: true,
    reasoning: true,
    maxTokens: 16384,
  }),
  modelRecipe({
    id: "qwen3.5-9b-q4_k_m",
    name: "Qwen3.5 9B (Q4_K_M)",
    repository: "unsloth/Qwen3.5-9B-GGUF",
    file: "Qwen3.5-9B-Q4_K_M.gguf",
    revision: "3885219b6810b007914f3a7950a8d1b469d598a5",
    sha256: "03b74727a860a56338e042c4420bb3f04b2fec5734175f4cb9fa853daf52b7e8",
    sizeBytes: 5_680_522_464,
    memoryGiB: 10,
    minimumSystemGiB: 16,
    reasoning: true,
    maxTokens: 16384,
  }),
  modelRecipe({
    id: DEFAULT_LLAMA_CPP_MODEL_ID,
    name: "Gemma 4 E4B (Q4_K_M)",
    repository: "unsloth/gemma-4-E4B-it-GGUF",
    file: "gemma-4-E4B-it-Q4_K_M.gguf",
    revision: DEFAULT_LLAMA_CPP_MODEL_REVISION,
    sha256: DEFAULT_LLAMA_CPP_MODEL_SHA256,
    sizeBytes: DEFAULT_LLAMA_CPP_MODEL_SIZE_BYTES,
    memoryGiB: 10,
    minimumSystemGiB: 16,
    source: DEFAULT_LLAMA_CPP_MODEL_URI,
    cacheFile: DEFAULT_LLAMA_CPP_MODEL_CACHE_FILE,
  }),
  modelRecipe({
    id: "qwen3.5-4b-q4_k_m",
    name: "Qwen3.5 4B (Q4_K_M)",
    repository: "unsloth/Qwen3.5-4B-GGUF",
    file: "Qwen3.5-4B-Q4_K_M.gguf",
    revision: "e87f176479d0855a907a41277aca2f8ee7a09523",
    sha256: "00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4",
    sizeBytes: 2_740_937_888,
    memoryGiB: 6,
    minimumSystemGiB: 8,
    reasoning: true,
    maxTokens: 16384,
  }),
  modelRecipe({
    id: "gemma-4-e2b-it-q4_k_m",
    name: "Gemma 4 E2B (Q4_K_M)",
    repository: "unsloth/gemma-4-E2B-it-GGUF",
    file: "gemma-4-E2B-it-Q4_K_M.gguf",
    revision: "0314792d7f1f7e229411f620751375812bb9faf2",
    sha256: "740185b21d22ceb83a11c3aa62ad5842ef32c70f6096d756bbee85a1e4ec34b8",
    sizeBytes: 3_106_738_272,
    memoryGiB: 6,
    minimumSystemGiB: 8,
  }),
];

export function resolveLlamaCppCatalogArtifact(source: string): CatalogArtifact | undefined {
  return (
    findLlamaCppModelRecipe(source)?.artifact ??
    LLAMA_CPP_MODEL_RECIPES.find((recipe) => recipe.draft?.source === source)?.draft?.artifact
  );
}

export function findLlamaCppModelRecipe(source: string): LlamaCppModelRecipe | undefined {
  return LLAMA_CPP_MODEL_RECIPES.find((recipe) => recipe.model.params?.modelPath === source);
}

export function resolveLlamaCppDraftRecipe(
  model: Pick<ModelDefinitionConfig, "id" | "params" | "contextTokens">,
  hardware: LlamaCppHardware,
  backend: "cpu" | "metal" | "cuda",
): LlamaCppDraftRecipe | undefined {
  const recipe = findLlamaCppModelRecipe(resolveLlamaCppModelSource(model));
  const draft = recipe?.draft;
  const contextSize = model.params?.contextSize ?? model.contextTokens;
  if (
    !recipe ||
    !draft ||
    hardware.platform !== draft.platform ||
    hardware.arch !== draft.arch ||
    backend !== draft.backend ||
    hardware.accelerator.kind !== "cuda" ||
    hardware.accelerator.devices.length !== 1 ||
    !draft.devices.includes(hardware.accelerator.devices[0]!.name) ||
    typeof contextSize !== "number" ||
    contextSize > draft.contextSize ||
    hardware.totalMemoryBytes < recipe.minimumSystemMemoryBytes ||
    resolveLlamaCppMemoryBudget(hardware, backend) < recipe.memoryBytes + draft.memoryBytes
  ) {
    return undefined;
  }
  return draft;
}

type LlamaCppRecommendation =
  | { kind: "unavailable"; reason: string }
  | {
      kind: "recommended";
      recipe: LlamaCppModelRecipe;
      reason: string;
    };

export function resolveLlamaCppMemoryBudget(
  hardware: LlamaCppHardware,
  backend: "cpu" | "metal" | "cuda",
): number {
  // Leave host headroom even on an idle machine. Available memory also limits upgrades
  // on busy hosts; unified memory must not be added to system RAM a second time.
  const systemBudget = Math.min(
    hardware.availableMemoryBytes,
    hardware.totalMemoryBytes - Math.max(2 * GIB, hardware.totalMemoryBytes * 0.25),
  );
  const gpuBudget =
    hardware.accelerator.kind === "cuda"
      ? Math.max(
          0,
          ...hardware.accelerator.devices.map((device) =>
            Math.min(
              device.availableMemoryBytes,
              device.totalMemoryBytes - Math.max(GIB, device.totalMemoryBytes * 0.1),
            ),
          ),
        )
      : 0;
  // Require one device to hold the model; summing cards would assume a topology and
  // tensor-split configuration that setup has not measured or configured.
  return Math.max(0, backend === "cuda" ? Math.min(systemBudget, gpuBudget) : systemBudget);
}

export function resolveLlamaCppModelCandidates(
  hardware: LlamaCppHardware,
  backend: "cpu" | "metal" | "cuda",
): { recipes: readonly LlamaCppModelRecipe[]; memoryBudgetBytes: number } {
  const memoryBudgetBytes = resolveLlamaCppMemoryBudget(hardware, backend);
  const candidates = LLAMA_CPP_MODEL_RECIPES.filter(
    (recipe) =>
      (!recipe.requiresAcceleration || backend !== "cpu") &&
      hardware.totalMemoryBytes >= recipe.minimumSystemMemoryBytes &&
      memoryBudgetBytes >= recipe.memoryBytes,
  );
  return { recipes: candidates, memoryBudgetBytes };
}

export function resolveLlamaCppDiskBudget(
  hardware: LlamaCppHardware,
  backend: "cpu" | "metal" | "cuda",
  runtimeCached = false,
):
  | { kind: "available"; modelDiskBudget: number; runtimeDiskBytes: number }
  | { kind: "unavailable"; reason: string } {
  if (
    hardware.availableDiskBytes === undefined ||
    hardware.availableRuntimeDiskBytes === undefined
  ) {
    return {
      kind: "unavailable",
      reason:
        "Cannot measure free space in the model cache or runtime directory. Check their permissions and retry setup.",
    };
  }
  // A custom model cache may be on another volume. Charge each destination only
  // for its own artifacts; shared volumes must fit both allocations together.
  const runtimeDiskBytes = runtimeCached ? 0 : (backend === "cuda" ? 3 : 2) * GIB;
  if (!hardware.sharedDisk && hardware.availableRuntimeDiskBytes < runtimeDiskBytes) {
    return {
      kind: "unavailable",
      reason:
        "There is not enough free disk space in the runtime directory. Free space on that volume and retry setup.",
    };
  }
  const modelDiskBudget = hardware.sharedDisk
    ? Math.min(hardware.availableDiskBytes, hardware.availableRuntimeDiskBytes) - runtimeDiskBytes
    : hardware.availableDiskBytes;
  return { kind: "available", modelDiskBudget, runtimeDiskBytes };
}

// Keep measured values readable without rounding a refusal up to a whole-GiB threshold.
function formatMeasuredMemory(bytes: number): string {
  const gib = bytes / GIB;
  const rounded = Number(gib.toFixed(2));
  if (rounded === 0 && bytes > 0) {
    return "less than 0.01 GiB";
  }
  return `${Number.isInteger(rounded) && rounded > gib ? "just under " : ""}${rounded} GiB`;
}

export function recommendLlamaCppModel(
  hardware: LlamaCppHardware,
  backend: "cpu" | "metal" | "cuda",
  cached: { modelIds?: ReadonlySet<string>; embedding?: boolean; runtime?: boolean } = {},
): LlamaCppRecommendation {
  const disk = resolveLlamaCppDiskBudget(hardware, backend, cached.runtime);
  if (disk.kind === "unavailable") {
    return disk;
  }
  const { modelDiskBudget } = disk;
  const { recipes: candidates, memoryBudgetBytes } = resolveLlamaCppModelCandidates(
    hardware,
    backend,
  );
  for (const recipe of candidates) {
    // The archive, extracted runtime and interrupted downloads need working space too.
    const modelDiskBytes =
      (cached.modelIds?.has(recipe.model.id) ? 0 : recipe.sizeBytes) +
      (cached.embedding ? 0 : DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_SIZE_BYTES);
    if (modelDiskBudget < modelDiskBytes) {
      continue;
    }
    const placement =
      backend === "metal"
        ? "Metal unified memory"
        : backend === "cuda"
          ? "NVIDIA GPU memory"
          : "CPU memory";
    return {
      kind: "recommended",
      recipe,
      reason: `${recipe.model.name} fits the ${formatLlamaCppMemory(memoryBudgetBytes)} ${placement} budget with a 64K context. Runtime verification checks the actual model before activation.`,
    };
  }
  if (candidates.length > 0) {
    return {
      kind: "unavailable",
      reason:
        "There is not enough free disk space for a recommended model, embeddings, and the runtime. Free space in the model cache and retry setup.",
    };
  }
  const smallestRecipe = LLAMA_CPP_MODEL_RECIPES.filter(
    (recipe) => hardware.totalMemoryBytes >= recipe.minimumSystemMemoryBytes,
  ).toSorted((a, b) => a.memoryBytes - b.memoryBytes)[0];
  const minimumSystemMemoryBytes = Math.min(
    ...LLAMA_CPP_MODEL_RECIPES.map((recipe) => recipe.minimumSystemMemoryBytes),
  );
  const explanation = [
    `No recommended model fits the current ${formatMeasuredMemory(memoryBudgetBytes)} memory budget.`,
    `Usable host memory: ${formatMeasuredMemory(hardware.totalMemoryBytes)} total, ${formatMeasuredMemory(hardware.availableMemoryBytes)} available now.`,
  ];
  if (smallestRecipe) {
    explanation.push(
      `The smallest recipe eligible for this host, ${smallestRecipe.model.name}, needs a ${formatLlamaCppMemory(smallestRecipe.memoryBytes)} memory budget.`,
    );
    if (hardware.availableMemoryBytes < smallestRecipe.memoryBytes) {
      explanation.push(
        `It needs about ${formatLlamaCppMemory(smallestRecipe.memoryBytes)} available (${formatMeasuredMemory(smallestRecipe.memoryBytes - hardware.availableMemoryBytes)} more). Close other applications and retry.`,
      );
    }
    if (backend === "cuda") {
      explanation.push(
        "CUDA also requires this budget on a single GPU after GPU headroom; freeing host memory alone may not be enough.",
      );
    }
  } else {
    explanation.push(
      `This host is below every recommended recipe's minimum system memory (at least ${formatLlamaCppMemory(minimumSystemMemoryBytes)} total required). The operating system reports usable memory, which can be less than the installed RAM. Freeing memory cannot make a recommended model fit.`,
    );
  }
  explanation.push(
    'Configure an existing GGUF or external server. For local memory search without a chat model, an embedding-only local server (about 0.3 GB for the default embedding model) can fit instead. Set memory.search.provider to "local" with openclaw config set memory.search.provider local, then re-run openclaw models auth login --provider llama-cpp --method local using the same profile for both commands.',
  );
  return { kind: "unavailable", reason: explanation.join(" ") };
}
