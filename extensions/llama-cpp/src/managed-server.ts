import { hash, randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { withFileLock } from "openclaw/plugin-sdk/file-lock";
import { enqueueKeyedTask } from "openclaw/plugin-sdk/keyed-async-queue";
import { createSubsystemLogger } from "openclaw/plugin-sdk/logging-core";
import { parseTcpPort } from "openclaw/plugin-sdk/number-runtime";
import { readProviderJsonResponse } from "openclaw/plugin-sdk/provider-http";
import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-shared";
import {
  fetchWithSsrFGuard,
  ssrfPolicyFromHttpBaseUrlAllowedOrigin,
} from "openclaw/plugin-sdk/ssrf-runtime";
import { fetchConfiguredLocalOriginWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime-internal";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { racePromiseWithAbortSignal } from "openclaw/plugin-sdk/time-runtime";
import {
  DEFAULT_LLAMA_CPP_EMBEDDING_CACHE_FILE,
  DEFAULT_LLAMA_CPP_EMBEDDING_MODEL,
  DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_REVISION,
  DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_SHA256,
  DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_SIZE_BYTES,
  LEGACY_LLAMA_CPP_EMBEDDING_MODEL,
  LLAMA_CPP_DEFAULT_PORT,
  resolveCachedLlamaCppModelPath,
  resolveHomePath,
  resolveLlamaCppModelCacheDir,
  resolveLlamaCppModelSource,
  resolveLlamaCppPresetPath,
} from "./defaults.js";
import {
  findManagedLlamaServerAsset,
  resolveManagedLlamaServerPaths,
  type LlamaServerAsset,
} from "./llama-server-assets.js";
import {
  downloadVerifiedFile,
  ensureLlamaServerInstalled,
  sha256File,
  watchVerifiedLlamaFile,
  type LlamaDownloadProgress,
} from "./llama-server-install.js";
import {
  buildLlamaServerPreset,
  presetNeedsReload,
  type LlamaServerPresetOptions,
  type ManagedLlamaChatModel,
  type ManagedLlamaModel,
} from "./llama-server-preset.js";
import { resolveLlamaCppMediaArtifact } from "./media-catalog.js";
import { resolveLlamaCppCatalogArtifact } from "./model-catalog.js";

export { resolveLlamaCppPresetPath } from "./defaults.js";

type ModelArtifact = {
  fileName: string;
  url: string;
  expectedSize?: number;
  expectedSha256?: string;
};

export type ManagedLlamaServer = {
  command: string;
  baseUrl: string;
  healthUrl: string;
  args: string[];
  embeddingModelId?: string;
  embeddingWeightsChanged?: AbortSignal;
  reconcileEmbedding?: (context: { signal?: AbortSignal }) => Promise<void>;
};

type EmbeddingRoute = Pick<
  ManagedLlamaServer,
  "embeddingModelId" | "embeddingWeightsChanged" | "reconcileEmbedding"
>;

type ModelFile = {
  file: string;
  sha256?: string;
  sourceDirectory?: string;
  replacedEmbeddingFile?: string;
};
const modelPromises = new Map<string, Promise<ModelFile>>();
const log = createSubsystemLogger("llama-cpp");
// A new host process recovers once; in-process restarts retain that host's children.
const recoveries = new Map<string, Promise<"recovered" | "cancelled">>();
const resolvedModelArtifacts = new Map<string, ModelArtifact>(); // Presets remain request-scoped.
type PresetRevision = {
  command: string;
  preset: string;
  applied?: string;
  weights: Map<
    string,
    {
      file: string;
      changed: AbortController;
      digest: string;
      identity: string;
      pending:
        | boolean
        | { worker?: { port: number; argumentsHash: string }; settling?: Promise<void> };
    }
  >;
};
const presetRevisions = new Map<string, PresetRevision>();
const presetTransitions = new Map<string, Promise<void>>();
function runPresetTransition<T>(keys: string[], task: () => Promise<T>) {
  return enqueueKeyedTask({ tails: presetTransitions, keys, task });
}
const MANAGED_FILE_WRITE_LOCK = {
  stale: 30_000,
  retries: { retries: 30, factor: 1.5, minTimeout: 10, maxTimeout: 100 },
};
const LLAMA_CPP_PRESET_RELOAD_TIMEOUT_MS = 15_000; // Allows five seconds beyond model shutdown.

function readUniqueArgument(argv: readonly string[], name: string): string | undefined {
  const values = argv.flatMap((argument, index) => {
    if (argument === name) {
      const value = argv[index + 1];
      return value === undefined ? [] : [value];
    }
    return argument.startsWith(`${name}=`) ? [argument.slice(name.length + 1)] : [];
  });
  return values.length === 1 ? values[0] : undefined;
}

function loadedEmbeddingWorker(
  status: Record<string, unknown> | undefined,
  file: string,
  previousPort?: number,
) {
  const args = status?.args;
  if (
    status?.value !== "loaded" ||
    !Array.isArray(args) ||
    !args.every((arg): arg is string => typeof arg === "string")
  ) {
    return undefined;
  }
  const port = parseTcpPort(readUniqueArgument(args, "--port"));
  if (
    port === null ||
    port === previousPort ||
    !path.isAbsolute(file) ||
    readUniqueArgument(args, "--model") !== file ||
    readUniqueArgument(args, "--host") !== "127.0.0.1"
  ) {
    return undefined;
  }
  const launch = args.filter(
    (arg, index) => arg !== "--port" && !arg.startsWith("--port=") && args[index - 1] !== "--port",
  );
  return { args, port, argumentsHash: hash("sha256", JSON.stringify(launch)) };
}

function parseHuggingFaceSource(source: string) {
  const content = source.replace(/^(?:hf|huggingface):(?:\/\/)?/iu, "");
  const [pathPart, revisionPart] = content.split("#", 2);
  const [user, repositoryWithTag, ...fileParts] = (pathPart ?? "").split("/");
  const [repository, ...tagParts] = (repositoryWithTag ?? "").split(":");
  if (!user || !repository) {
    throw new Error(`Invalid Hugging Face model URI: ${source}`);
  }
  return {
    user,
    repository,
    file: fileParts.length > 0 ? fileParts.join("/") : undefined,
    revision: revisionPart || "main",
    tag: tagParts.length > 0 ? tagParts.join(":") : undefined,
  };
}

async function resolveHuggingFaceArtifact(
  source: string,
  signal?: AbortSignal,
): Promise<ModelArtifact> {
  const parsed = parseHuggingFaceSource(source);
  let file = parsed.file;
  let expectedSize: number | undefined;
  if (!file) {
    const tag = parsed.tag || "latest";
    const manifestUrl = `https://huggingface.co/v2/${encodeURIComponent(parsed.user)}/${encodeURIComponent(parsed.repository)}/manifests/${encodeURIComponent(tag)}`;
    const { response, release } = await fetchWithSsrFGuard({
      url: manifestUrl,
      init: { headers: { "user-agent": "llama-cpp" } },
      signal,
      requireHttps: true,
      policy: ssrfPolicyFromHttpBaseUrlAllowedOrigin(manifestUrl),
      auditContext: "llama-cpp-model-resolve",
    });
    try {
      if (!response.ok) {
        throw new Error(`Cannot resolve ${source}: HTTP ${response.status}`);
      }
      const ggufFile = asOptionalRecord(
        asOptionalRecord(
          await readProviderJsonResponse(response, "llama.cpp Hugging Face manifest"),
        )?.ggufFile,
      );
      file = typeof ggufFile?.rfilename === "string" ? ggufFile.rfilename : undefined;
      expectedSize = typeof ggufFile?.size === "number" ? ggufFile.size : undefined;
      if (!file) {
        throw new Error(`Hugging Face did not return a GGUF file for ${source}`);
      }
    } finally {
      await release();
    }
  }
  const encodedFile = file.split("/").map(encodeURIComponent).join("/");
  const url = `https://huggingface.co/${encodeURIComponent(parsed.user)}/${encodeURIComponent(parsed.repository)}/resolve/${encodeURIComponent(parsed.revision)}/${encodedFile}?download=true`;
  const fileInfoUrl = `https://huggingface.co/api/models/${encodeURIComponent(parsed.user)}/${encodeURIComponent(parsed.repository)}/paths-info/${encodeURIComponent(parsed.revision)}`;
  const { response: fileInfoResponse, release: releaseFileInfo } = await fetchWithSsrFGuard({
    url: fileInfoUrl,
    init: {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "llama-cpp" },
      body: JSON.stringify({ paths: [file], expand: false }),
    },
    signal,
    requireHttps: true,
    policy: ssrfPolicyFromHttpBaseUrlAllowedOrigin(fileInfoUrl),
    auditContext: "llama-cpp-model-resolve",
  });
  let fileInfo: unknown;
  try {
    if (!fileInfoResponse.ok) {
      throw new Error(
        `Cannot read Hugging Face integrity metadata for ${source}: HTTP ${fileInfoResponse.status}`,
      );
    }
    fileInfo = await readProviderJsonResponse(
      fileInfoResponse,
      "llama.cpp Hugging Face file metadata",
    );
  } finally {
    await releaseFileInfo();
  }
  const fileRow = Array.isArray(fileInfo)
    ? fileInfo.map((entry) => asOptionalRecord(entry)).find((entry) => entry?.path === file)
    : undefined;
  const lfs = asOptionalRecord(fileRow?.lfs);
  const expectedSha256 =
    typeof lfs?.oid === "string" && /^[a-f\d]{64}$/iu.test(lfs.oid)
      ? lfs.oid.toLowerCase()
      : undefined;
  expectedSize = expectedSize ?? (typeof fileRow?.size === "number" ? fileRow.size : undefined);
  if (!expectedSha256) {
    throw new Error(`Hugging Face did not publish a SHA-256 LFS identity for ${source}`);
  }
  const safeName = `hf_${[
    parsed.user,
    parsed.repository,
    parsed.revision === "main" ? "" : parsed.revision,
    ...file.split("/"),
  ]
    .filter(Boolean)
    .join("_")
    .replace(/[^a-z\d._-]+/giu, "_")}`;
  return { fileName: safeName, url, expectedSize, expectedSha256 };
}

export function resolveKnownLlamaCppModelArtifact(source: string): ModelArtifact | undefined {
  const recipe = resolveLlamaCppCatalogArtifact(source) ?? resolveLlamaCppMediaArtifact(source);
  if (recipe) {
    return recipe;
  }
  if (source === DEFAULT_LLAMA_CPP_EMBEDDING_MODEL) {
    return {
      fileName: DEFAULT_LLAMA_CPP_EMBEDDING_CACHE_FILE,
      url: `https://huggingface.co/ggml-org/embeddinggemma-2-GGUF/resolve/${DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_REVISION}/embeddinggemma-2-Q8_0.gguf?download=true`,
      expectedSize: DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_SIZE_BYTES,
      expectedSha256: DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_SHA256,
    };
  }
  if (source === LEGACY_LLAMA_CPP_EMBEDDING_MODEL.source) {
    return {
      fileName: LEGACY_LLAMA_CPP_EMBEDDING_MODEL.cacheFile,
      url: `https://huggingface.co/ggml-org/embeddinggemma-300m-qat-q8_0-GGUF/resolve/${LEGACY_LLAMA_CPP_EMBEDDING_MODEL.revision}/embeddinggemma-300m-qat-Q8_0.gguf?download=true`,
      expectedSize: LEGACY_LLAMA_CPP_EMBEDDING_MODEL.sizeBytes,
      expectedSha256: LEGACY_LLAMA_CPP_EMBEDDING_MODEL.sha256,
    };
  }
  return undefined;
}

async function assertGguf(filePath: string): Promise<void> {
  const handle = await fsp.open(filePath, "r").catch((error: unknown) => {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code === "ENOENT") {
      throw new Error(
        `Model file is missing: ${filePath}. Run interactive llama.cpp setup or correct params.modelPath.`,
        { cause: error },
      );
    }
    throw error;
  });
  try {
    const header = Buffer.alloc(4);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    if (bytesRead !== 4 || header.toString("ascii") !== "GGUF") {
      throw new Error(`Model is not a GGUF file: ${filePath}`);
    }
  } finally {
    await handle.close();
  }
}

async function resolveModelArtifact(source: string, signal?: AbortSignal): Promise<ModelArtifact> {
  const known = resolveKnownLlamaCppModelArtifact(source);
  if (known) {
    return known;
  }
  if (/^(?:hf|huggingface):/iu.test(source)) {
    return await resolveHuggingFaceArtifact(source, signal);
  }
  if (/^https:\/\//iu.test(source)) {
    const url = new URL(source);
    const fileName = path.basename(decodeURIComponent(url.pathname));
    if (!fileName.toLowerCase().includes(".gguf")) {
      throw new Error(`Remote model URL must name a GGUF file: ${source}`);
    }
    return { fileName, url: source };
  }
  throw new Error(`Unsupported remote model URI: ${source}`);
}

async function resolveCachedModelArtifact(
  source: string,
  cacheDir: string,
  signal?: AbortSignal,
): Promise<ModelArtifact> {
  const key = `${path.resolve(cacheDir)}\0${source}`;
  const artifact = resolvedModelArtifacts.get(key) ?? (await resolveModelArtifact(source, signal));
  resolvedModelArtifacts.set(key, artifact);
  return artifact;
}

export async function resolveLlamaCppModelDownloadSize(
  source: string,
  cacheDir: string,
  signal?: AbortSignal,
): Promise<number | undefined> {
  const artifact = await resolveCachedModelArtifact(source, cacheDir, signal);
  if (artifact.expectedSize !== undefined) {
    return artifact.expectedSize;
  }
  // HEAD is advisory setup metadata; cached model reuse stays offline-capable.
  const result = await fetchWithSsrFGuard({
    url: artifact.url,
    init: { method: "HEAD" },
    signal,
    requireHttps: true,
    policy: ssrfPolicyFromHttpBaseUrlAllowedOrigin(artifact.url),
    auditContext: "llama-cpp-model-resolve",
  }).catch(() => {
    signal?.throwIfAborted();
    return undefined;
  });
  if (!result) {
    return undefined;
  }
  const { response, release } = result;
  try {
    const size = response.ok ? Number(response.headers.get("content-length")) : 0;
    return Number.isSafeInteger(size) && size > 0 ? size : undefined;
  } finally {
    await release();
  }
}

type ModelFileOptions = {
  source: string;
  cacheDir: string;
  download: boolean;
  purpose?: "embedding";
  indexedSha256?: string;
  signal?: AbortSignal;
  onProgress?: LlamaDownloadProgress;
};

function sharedModelLoad(key: string, run: () => Promise<ModelFile>, signal?: AbortSignal) {
  let load = modelPromises.get(key);
  if (!load) {
    load = run();
    modelPromises.set(key, load);
    const release = () => modelPromises.delete(key);
    void load.then(release, release);
  }
  return racePromiseWithAbortSignal(load, signal);
}

async function loadScopedEmbedding(
  params: ModelFileOptions,
  artifact: ModelArtifact,
  flat: string,
  directory: string,
) {
  const pathFor = (digest: string) => path.join(directory, digest, artifact.fileName);
  const store = artifact.expectedSha256
    ? undefined
    : (
        await import("openclaw/plugin-sdk/plugin-state-store-runtime")
      ).createPluginStateKeyedStore<string>("llama-cpp", {
        namespace: "embedding-gguf-digests",
        retention: "retained",
      });
  const key = hash("sha256", JSON.stringify([flat, artifact.url]));
  const installed = await store?.lookup(key);
  const trusted = artifact.expectedSha256 ?? params.indexedSha256;
  const readDigest = (file: string) => sha256File(file).catch(() => undefined);
  const selection = async (file: string, digest: string) => {
    const previous = installed ?? params.indexedSha256;
    const replaced =
      file !== flat && previous && previous !== digest && (await readDigest(flat)) !== previous;
    return { file, sha256: digest, replacedEmbeddingFile: replaced ? flat : undefined };
  };
  const verifiedFile = async (digest: string, allowFlat: boolean) => {
    const scoped = pathFor(digest);
    for (const file of allowFlat ? [scoped, flat] : [scoped]) {
      if ((await readDigest(file)) === digest) {
        await assertGguf(file);
        return file;
      }
    }
    return undefined;
  };
  for (const digest of new Set([trusted, installed])) {
    if (!digest) {
      continue;
    }
    const file = await verifiedFile(digest, true);
    if (file) {
      if (!installed) {
        await store?.registerIfAbsent(key, digest);
      }
      return selection(file, digest);
    }
  }
  try {
    if (!params.download) {
      throw new Error("Embedding model is not cached with a verified digest");
    }
    params.signal?.throwIfAborted();
    return await sharedModelLoad(directory, async () => {
      const verified = await downloadVerifiedFile({
        url: artifact.url,
        destination: path.join(directory, artifact.fileName),
        expectedSha256: artifact.expectedSha256,
        expectedSize: artifact.expectedSize,
        requireServerDigest: !artifact.expectedSha256,
        onProgress: params.onProgress,
        verifiedCache: {
          reuse: (digest) =>
            verifiedFile(
              digest,
              (!installed || installed === digest) && (!trusted || trusted === digest),
            ),
          publish: async (digest, partial) => {
            await assertGguf(partial);
            return withFileLock(
              path.join(directory, "publication"),
              MANAGED_FILE_WRITE_LOCK,
              async () => {
                const selected = pathFor(digest);
                await fsp.mkdir(path.dirname(selected), { recursive: true });
                if ((await readDigest(selected)) !== digest) {
                  await fsp.rename(partial, selected);
                }
                const old = trusted ?? installed;
                if (old && old !== digest) {
                  const obsolete = pathFor(old);
                  const content = await readDigest(obsolete);
                  if (content && content !== old) {
                    await fsp
                      .unlink(obsolete)
                      .catch((error: unknown) =>
                        log.warn(`Could not remove damaged GGUF: ${String(error)}`),
                      );
                  }
                }
                return selected;
              },
            );
          },
        },
      });
      await store?.register(key, verified.sha256);
      return selection(verified.file, verified.sha256);
    });
  } catch (error) {
    params.signal?.throwIfAborted();
    const expected = trusted ?? installed;
    const repair = expected
      ? `Restore a publisher-verified GGUF at ${pathFor(expected)}.`
      : "Connect to the model publisher once to verify the cached file.";
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\nKeep the model URL to reuse its memory index. ${repair}\nLearn more at https://docs.openclaw.ai/plugins/llama-cpp#download-access-and-offline-hosts`,
      { cause: error },
    );
  }
}

export async function ensureLlamaCppModel(params: ModelFileOptions): Promise<string> {
  return (await resolveLlamaCppModelFile(params)).file;
}

export async function resolveLlamaCppModelFile(params: ModelFileOptions): Promise<ModelFile> {
  params.signal?.throwIfAborted();
  const localSource = resolveHomePath(params.source);
  if (!/^(?:hf|huggingface|https):/iu.test(localSource)) {
    const localPath = path.resolve(params.cacheDir, localSource);
    await assertGguf(localPath);
    return params.purpose === "embedding"
      ? { file: localPath, sha256: await sha256File(localPath, params.signal) }
      : { file: localPath };
  }
  const artifact = await resolveCachedModelArtifact(localSource, params.cacheDir, params.signal);
  const destination = path.resolve(params.cacheDir, artifact.fileName);
  if (params.purpose === "embedding" && !resolveKnownLlamaCppModelArtifact(localSource)) {
    const directory = path.resolve(params.cacheDir, "embeddings", hash("sha256", localSource));
    const model = await racePromiseWithAbortSignal(
      loadScopedEmbedding(params, artifact, destination, directory),
      params.signal,
    );
    return { ...model, sourceDirectory: directory };
  }
  const key = JSON.stringify([destination, localSource, params.download]);
  return sharedModelLoad(
    key,
    async () => {
      const stat = await fsp.stat(destination).catch(() => undefined);
      if (
        stat?.isFile() &&
        (!artifact.expectedSha256 ||
          ((artifact.expectedSize === undefined || stat.size === artifact.expectedSize) &&
            (await sha256File(destination)) === artifact.expectedSha256))
      ) {
        await assertGguf(destination);
        return { file: destination };
      }
      if (!params.download) {
        const repair = resolveLlamaCppMediaArtifact(localSource)
          ? " Run openclaw models auth login --provider llama-cpp --method local-media to download and verify the missing or invalid artifact."
          : " Run openclaw models auth login --provider llama-cpp --method local to download and verify the model.";
        // An existing file reached here only after failing the size/hash checks above.
        const problem = stat?.isFile()
          ? `Model file is damaged or incomplete at ${destination}.`
          : `Model is not cached at ${destination}.`;
        throw new Error(`${problem}${repair}`);
      }
      await downloadVerifiedFile({
        url: artifact.url,
        destination,
        expectedSha256: artifact.expectedSha256,
        expectedSize: artifact.expectedSize,
        requireServerDigest: !artifact.expectedSha256,
        onProgress: params.onProgress,
      });
      await assertGguf(destination);
      return { file: destination };
    },
    params.signal,
  );
}

async function writePreset(presetPath: string, contents: string): Promise<void> {
  const temporary = `${presetPath}.tmp-${randomUUID()}`;
  try {
    await fsp.writeFile(temporary, contents, { mode: 0o600 });
    await fsp.rename(temporary, presetPath);
  } finally {
    await fsp.rm(temporary, { force: true });
  }
}

async function updatePreset(
  presetPath: string,
  params: LlamaServerPresetOptions & {
    reconcileOrigin?: string;
    command: string;
    initialContents?: string;
    embeddingSha256?: string;
  },
): Promise<EmbeddingRoute> {
  const file = params.embeddingModelPath;
  const digest = params.embeddingSha256;
  async function update(locked: boolean): Promise<EmbeddingRoute> {
    const existing = await fsp.readFile(presetPath, "utf8").catch((error: unknown) => {
      if (asOptionalRecord(error)?.code === "ENOENT") {
        return undefined;
      }
      throw error;
    });
    const {
      contents: next,
      embeddingModelId,
      activeEmbeddingRoutes,
    } = buildLlamaServerPreset(existing ?? params.initialContents, params);
    if (next !== existing) {
      if (!locked) {
        await fsp.mkdir(path.dirname(presetPath), { recursive: true });
        return withFileLock(presetPath, MANAGED_FILE_WRITE_LOCK, () => update(true));
      }
      await writePreset(presetPath, next);
    }
    if (params.reconcileOrigin) {
      const revision: PresetRevision = presetRevisions.get(params.reconcileOrigin) ?? {
        command: params.command,
        preset: "",
        weights: new Map(),
      };
      revision.command = params.command;
      revision.preset = `${presetPath}\0${next}`;
      for (const [id, bound] of revision.weights) {
        if (!activeEmbeddingRoutes.has(id)) {
          bound.changed.abort();
          revision.weights.delete(id);
        }
      }
      let weights = revision.weights.get(embeddingModelId);
      if (
        file &&
        (weights?.file !== file ||
          (digest && (weights?.digest !== digest || weights.changed.signal.aborted)))
      ) {
        weights?.changed.abort();
        if (digest) {
          const generation = await watchVerifiedLlamaFile(file, digest);
          weights = { file, digest, ...generation, pending: true };
          revision.weights.set(embeddingModelId, weights);
        } else {
          revision.weights.delete(embeddingModelId);
        }
      }
      presetRevisions.set(params.reconcileOrigin, revision);
      const changed = digest ? weights?.changed.signal : undefined;
      const origin = params.reconcileOrigin;
      return {
        embeddingModelId,
        embeddingWeightsChanged: changed,
        reconcileEmbedding: async (ctx) => {
          changed?.throwIfAborted();
          const active = changed ? revision : presetRevisions.get(origin);
          const selected = changed ? weights : active?.weights.get(embeddingModelId);
          if (
            presetTransitions.has(origin) ||
            (active &&
              (presetNeedsReload(active.applied, active.preset, embeddingModelId) ||
                selected?.pending))
          ) {
            await reconcileManagedLlamaServer(
              { baseUrl: origin, signal: ctx.signal },
              embeddingModelId,
              changed,
            );
          }
        },
      };
    }
    return { embeddingModelId };
  }
  return runPresetTransition(
    params.reconcileOrigin ? [params.reconcileOrigin, presetPath] : [presetPath],
    () => update(false),
  );
}

export async function reconcileManagedLlamaServer(
  params: {
    baseUrl: string;
    signal?: AbortSignal;
  },
  modelId?: string,
  embeddingWeightsChanged?: AbortSignal,
): Promise<void> {
  const origin = new URL(params.baseUrl).origin;
  let settling: Promise<void> | undefined;
  await runPresetTransition([origin], async () => {
    embeddingWeightsChanged?.throwIfAborted();
    const revision = presetRevisions.get(origin);
    const weights = modelId ? revision?.weights.get(modelId) : undefined;
    if (!revision) {
      return;
    }
    const reload = presetNeedsReload(revision.applied, revision.preset, modelId);
    if (!reload && !weights?.pending) {
      return;
    }
    const request = async (action: "reload" | "list" | "unload", signal = params.signal) => {
      const unload = action === "unload";
      const route = unload
        ? "/models/unload"
        : action === "reload"
          ? "/models?reload=1"
          : "/models";
      const { response, release } = await fetchConfiguredLocalOriginWithSsrFGuard({
        url: origin + route,
        configuredLocalOriginBaseUrl: origin,
        policy: ssrfPolicyFromHttpBaseUrlAllowedOrigin(origin),
        signal,
        timeoutMs: LLAMA_CPP_PRESET_RELOAD_TIMEOUT_MS,
        auditContext: unload
          ? "llama-server-refilled-model"
          : action === "reload"
            ? "llama-server-preset-reload"
            : "llama-server-model-inventory",
        init: unload
          ? {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ model: modelId }),
            }
          : undefined,
      });
      try {
        if (!response.ok) {
          if (unload && response.status === 400) {
            const body = asOptionalRecord(
              await readProviderJsonResponse(response, "llama.cpp model unload"),
            );
            if (asOptionalRecord(body?.error)?.message === "model is not running") {
              return { value: "unloaded" };
            }
          }
          throw new Error(
            `llama.cpp ${unload ? "model unload" : action === "reload" ? "preset reload" : "model inventory"} failed: HTTP ${response.status}`,
          );
        }
        if (!unload && weights?.pending) {
          const inventory = await readProviderJsonResponse(
            response,
            "llama.cpp model inventory",
          ).catch(() => undefined);
          signal?.throwIfAborted();
          const rows = asOptionalRecord(inventory)?.data;
          const selected = Array.isArray(rows)
            ? rows.filter((row) => asOptionalRecord(row)?.id === modelId)
            : [];
          return selected.length === 1
            ? asOptionalRecord(asOptionalRecord(selected[0])?.status)
            : undefined;
        }
        return undefined;
      } finally {
        await release();
      }
    };
    let state: Record<string, unknown> | undefined;
    if (reload) {
      state = await request("reload");
      revision.applied = revision.preset;
    } else if (weights?.pending === true) {
      state = await request("list").catch(() => {
        params.signal?.throwIfAborted();
        return undefined;
      });
    }
    if (!weights?.pending) {
      return;
    }
    if (state?.value === "unloaded") {
      weights.changed.signal.throwIfAborted();
      weights.pending = false;
      return;
    }
    if (weights.pending === true) {
      const worker = loadedEmbeddingWorker(state, weights.file);
      if (worker) {
        const { residentCanUseFile } = await import("./resident-model.js");
        if (
          await residentCanUseFile(
            worker,
            weights.file,
            { origin, command: revision.command, identity: weights.identity },
            params.signal,
          )
        ) {
          weights.changed.signal.throwIfAborted();
          weights.pending = false;
          return;
        }
      }
      if ((await request("unload"))?.value === "unloaded") {
        weights.changed.signal.throwIfAborted();
        weights.pending = false;
        return;
      }
      weights.pending = {
        worker: worker && { port: worker.port, argumentsHash: worker.argumentsHash },
      };
    }
    const retiring = weights.pending;
    if (!retiring.settling) {
      const stop = AbortSignal.any([
        weights.changed.signal,
        AbortSignal.timeout(LLAMA_CPP_PRESET_RELOAD_TIMEOUT_MS),
      ]);
      retiring.settling = (async () => {
        for (let intervalMs = 25; ; intervalMs = Math.min(250, intervalMs * 2)) {
          const current = await request("list", stop);
          const now =
            retiring.worker && loadedEmbeddingWorker(current, weights.file, retiring.worker.port);
          if (
            current?.value === "unloaded" ||
            (retiring.worker && now && now.argumentsHash === retiring.worker.argumentsHash)
          ) {
            weights.changed.signal.throwIfAborted();
            weights.pending = false;
            return;
          }
          if (typeof current?.value !== "string") {
            throw new Error("llama.cpp did not report the embedding model's unload status.");
          }
          await delay(intervalMs, undefined, { signal: stop });
        }
      })().finally(() => {
        retiring.settling = undefined;
      });
    }
    settling = retiring.settling;
  });
  if (settling) {
    await racePromiseWithAbortSignal(settling, params.signal);
  }
}

async function findAvailableLlamaServerPort(preferred = LLAMA_CPP_DEFAULT_PORT): Promise<number> {
  const tryPort = async (port: number): Promise<number | undefined> =>
    await new Promise((resolve) => {
      const server = net.createServer();
      server.unref();
      server.once("error", () => resolve(undefined));
      server.listen(port, "127.0.0.1", () => {
        const address = server.address();
        const selected = typeof address === "object" && address ? address.port : undefined;
        server.close(() => resolve(selected));
      });
    });
  return (
    (await tryPort(preferred)) ??
    (await tryPort(0)) ??
    Promise.reject(new Error("No loopback port is available for llama-server"))
  );
}

export async function prepareManagedLlamaServer(params: {
  // Runtime embedding refreshes preserve chat. Explicit embedding-only setup removes it.
  chatModel: ManagedLlamaChatModel;
  configuredChatModelIds?: readonly string[];
  embeddingModelPath?: string;
  embeddingSourceDirectory?: string;
  replacedEmbeddingFile?: string;
  embeddingSha256?: string;
  defaultEmbeddingModelPath?: string;
  port?: number;
  reconcileBaseUrl?: string;
  localService?: ModelProviderConfig["localService"];
  asset?: LlamaServerAsset;
  isolated?: boolean;
  signal?: AbortSignal;
  onProgress?: LlamaDownloadProgress;
  mediaModels?: readonly ManagedLlamaModel[];
  modelsMax?: 1;
}): Promise<ManagedLlamaServer> {
  params.signal?.throwIfAborted();
  let command = params.asset ? undefined : params.localService?.command;
  const asset = command === undefined ? params.asset : findManagedLlamaServerAsset(command);
  if (command !== undefined && asset) {
    try {
      await fsp.stat(command);
    } catch (error) {
      if (asOptionalRecord(error)?.code !== "ENOENT") {
        throw error;
      }
      command = undefined;
    }
  }
  command ??= (
    await ensureLlamaServerInstalled({
      asset,
      signal: params.signal,
      onProgress: params.onProgress,
    })
  ).command;
  params.signal?.throwIfAborted();
  const port = params.port ?? (await findAvailableLlamaServerPort(params.isolated ? 0 : undefined));
  const rootUrl = `http://127.0.0.1:${port}`;
  const reconcileOrigin = params.reconcileBaseUrl
    ? new URL(params.reconcileBaseUrl).origin
    : rootUrl;
  const endpoint = {
    command,
    baseUrl: `${rootUrl}/v1`,
    healthUrl:
      (!params.isolated ? params.localService?.healthUrl : undefined) ?? `${rootUrl}/health`,
  };
  const configuredPreset = resolveLlamaCppPresetPath(params.localService);
  if (params.localService && !params.isolated) {
    const { cwd: configuredCwd, args: configuredArgs } = params.localService;
    const signal = params.signal;
    signal?.throwIfAborted();
    if (findManagedLlamaServerAsset(command)) {
      const args = configuredArgs ?? [];
      const preset = readUniqueArgument(args, "--models-preset");
      const host = readUniqueArgument(args, "--host");
      if (preset && host && readUniqueArgument(args, "--port") === String(port)) {
        const required = new Map([
          ["--port", String(port)],
          ["--models-preset", preset],
          ["--host", host],
        ]);
        const cwd = !path.isAbsolute(preset)
          ? path.resolve(configuredCwd ?? process.cwd())
          : undefined;
        const key = JSON.stringify([command, [...required], cwd]);
        while (true) {
          let recovery = recoveries.get(key);
          if (!recovery) {
            recovery = (async () => {
              const { reapOrphanedProcesses } = await import("openclaw/plugin-sdk/process-runtime");
              await reapOrphanedProcesses({
                command,
                cwd,
                matchesArguments: (argv) =>
                  [...required].every(([name, value]) => readUniqueArgument(argv, name) === value),
                signal,
                onReap: (pid) =>
                  log.info(`reaping orphaned managed llama-server: pid=${pid} port=${port}`),
              });
              return "recovered" as const;
            })().catch((error: unknown) => {
              recoveries.delete(key);
              // A cancelled owner has joined cleanup; live waiters can try under their own signal.
              if (signal?.aborted && error === signal.reason) {
                return "cancelled" as const;
              }
              throw error;
            });
            recoveries.set(key, recovery);
          }
          const outcome = await recovery;
          signal?.throwIfAborted();
          if (outcome === "recovered") {
            break;
          }
        }
      }
    }
  }
  // Existing services may own a direct --model command instead of a router preset.
  // Keep that public localService contract; only setup creates a new router.
  if (params.localService && !configuredPreset && !params.isolated) {
    await runPresetTransition([reconcileOrigin], async () => {
      for (const weights of presetRevisions.get(reconcileOrigin)?.weights.values() ?? []) {
        weights.changed.abort();
      }
      presetRevisions.delete(reconcileOrigin);
    });
    return { ...endpoint, args: params.localService.args ?? [] };
  }
  const activePreset = configuredPreset
    ? path.resolve(params.localService?.cwd ?? process.cwd(), configuredPreset)
    : undefined;
  const defaultPreset =
    (params.isolated && !params.mediaModels ? undefined : activePreset) ??
    resolveManagedLlamaServerPaths(params.asset).presetPath;
  // Setup candidates own their preset. Verification must never rewrite the active
  // server's restart configuration before the candidate is accepted.
  const presetPath = params.isolated
    ? path.join(path.dirname(defaultPreset), `models-${randomUUID()}.ini`)
    : defaultPreset;
  const initialContents =
    params.isolated && (params.mediaModels || (params.embeddingModelPath && configuredPreset))
      ? await fsp.readFile(activePreset ?? defaultPreset, "utf8").catch((error: unknown) => {
          const code = asOptionalRecord(error)?.code;
          if (
            ((!params.mediaModels || !configuredPreset) && code === "ENOENT") ||
            (!params.mediaModels && (code === "EACCES" || code === "EPERM"))
          ) {
            return undefined;
          }
          throw error;
        })
      : undefined;

  params.signal?.throwIfAborted();
  const selectedPath = params.embeddingModelPath && path.resolve(params.embeddingModelPath);
  const embeddingModelPath =
    selectedPath &&
    (await fsp.realpath(selectedPath).catch((error: unknown) => {
      if (asOptionalRecord(error)?.code !== "ENOENT") {
        throw error;
      }
      return selectedPath;
    }));
  let embedding: EmbeddingRoute;
  try {
    embedding = await updatePreset(presetPath, {
      command,
      chatModel: params.chatModel,
      configuredChatModelIds: params.configuredChatModelIds,
      embeddingModelPath,
      replacedEmbeddingFile: params.replacedEmbeddingFile,
      embeddingSourceDirectory: params.embeddingSourceDirectory,
      embeddingSha256: params.embeddingSha256,
      preserveEmbeddingBinding: !params.isolated,
      modelCwd: params.localService?.cwd,
      defaultEmbeddingModelPath: params.defaultEmbeddingModelPath,
      reconcileOrigin: params.isolated ? undefined : reconcileOrigin,
      mediaModels: params.mediaModels,
      serviceSettings:
        params.isolated && !params.mediaModels
          ? { env: process.env }
          : {
              args: params.localService?.args,
              env: { ...process.env, ...params.localService?.env },
            },
      initialContents,
    });
    params.signal?.throwIfAborted();
  } catch (error) {
    if (params.isolated) {
      await fsp.rm(presetPath, { force: true });
    }
    throw error;
  }
  return {
    ...endpoint,
    ...embedding,
    args:
      params.localService && !params.isolated
        ? (params.localService.args ?? [])
        : params.mediaModels && params.localService
          ? buildIsolatedMediaRouterArgs(params.localService.args ?? [], port, presetPath)
          : [
              "--host",
              "127.0.0.1",
              "--port",
              String(port),
              "--models-preset",
              presetPath,
              "--models-max",
              String(
                params.modelsMax ??
                  (configuredPreset
                    ? readUniqueArgument(params.localService?.args ?? [], "--models-max")
                    : undefined) ??
                  params.localService?.env?.LLAMA_ARG_MODELS_MAX ??
                  process.env.LLAMA_ARG_MODELS_MAX ??
                  2,
              ),
              "--metrics",
              "--no-ui",
            ],
  };
}

function buildIsolatedMediaRouterArgs(args: readonly string[], port: number, preset: string) {
  const values = new Map([
    ["--host", "127.0.0.1"],
    ["--port", String(port)],
    ["--models-preset", preset],
    ["--models-max", "1"],
  ]);
  const result: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    const key = arg.split("=", 1)[0]!;
    if (values.has(key)) {
      if (!arg.includes("=")) {
        index++;
      }
    } else {
      result.push(arg);
    }
  }
  return [...result, ...[...values].flat()];
}

export async function ensureManagedLlamaServerForChat(params: {
  provider: ModelProviderConfig;
  model: {
    id: string;
    params?: Record<string, unknown>;
    contextTokens?: number;
    maxTokens?: number;
  };
  signal?: AbortSignal;
}): Promise<void> {
  if (!params.provider.localService || !params.provider.baseUrl) {
    return;
  }
  const cacheDir = resolveLlamaCppModelCacheDir(params.provider);
  let chatModelPath = resolveCachedLlamaCppModelPath({
    model: params.model,
    provider: params.provider,
  });
  chatModelPath = await ensureLlamaCppModel({
    source: chatModelPath ?? resolveLlamaCppModelSource(params.model),
    cacheDir,
    download: false,
    signal: params.signal,
  });
  const projectorSource = params.model.params?.mmprojPath;
  const projectorPath =
    typeof projectorSource === "string"
      ? await ensureLlamaCppModel({
          source: projectorSource,
          cacheDir,
          download: false,
          signal: params.signal,
        })
      : undefined;
  const configuredContext = params.model.params?.contextSize;
  const port = Number(new URL(params.provider.baseUrl).port);
  await prepareManagedLlamaServer({
    chatModel: {
      mode: "configure",
      id: params.model.id,
      path: chatModelPath,
      contextSize:
        typeof configuredContext === "number" && configuredContext > 0
          ? Math.floor(configuredContext)
          : params.model.contextTokens,
      maxTokens: params.model.maxTokens,
      ...(projectorPath ? { projectorPath } : {}),
      ...(typeof params.model.params?.imageMaxTokens === "number"
        ? { imageMaxTokens: params.model.params.imageMaxTokens }
        : {}),
      ...(typeof params.model.params?.device === "string"
        ? { device: params.model.params.device }
        : {}),
    },
    configuredChatModelIds: params.provider.models.map((model) => model.id),
    ...(params.provider.params?.mediaModels
      ? { mediaModels: [] }
      : {
          defaultEmbeddingModelPath: path.join(cacheDir, DEFAULT_LLAMA_CPP_EMBEDDING_CACHE_FILE),
        }),
    port: Number.isInteger(port) && port > 0 ? port : undefined,
    reconcileBaseUrl: params.provider.baseUrl,
    localService: params.provider.localService,
    signal: params.signal,
  });
}
