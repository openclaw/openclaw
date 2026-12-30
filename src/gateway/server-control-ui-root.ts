import fs from "node:fs";
import path from "node:path";
import {
  ensureControlUiAssetsBuilt,
  inspectControlUiRootAssets,
  isPackageProvenControlUiRootSync,
  resolveControlUiRootOverrideSync,
  resolveControlUiRootSync,
} from "../infra/control-ui-assets.js";
import type {
  HttpContentEncoding,
  HttpRepresentationEncoding,
} from "../infra/http-content-encoding.js";
import { LruCache } from "../infra/lru-cache.js";
import { resolveRuntimeProcessEntrypointUrl } from "../infra/runtime-process-url.js";
import { WorkerTaskPool } from "../infra/worker-task-pool.js";
import {
  getGatewayRestartDrainSignal,
  runOutsideGatewayRootWorkAdmission,
} from "../process/gateway-work-admission.js";
import type { RuntimeEnv } from "../runtime.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { getOrCreatePromise } from "../shared/lazy-promise.js";
import { resolveRuntimeServiceBuildId } from "../version.js";
import {
  isControlUiCompressibleAsset,
  type ControlUiFileRead,
  type ControlUiFileSnapshot,
  type ControlUiPreparedFile,
  type ControlUiRootAsset,
} from "./control-ui-file.js";

export type ControlUiRootState =
  | {
      kind: "bundled";
      path: string;
      realPath?: string;
      publicAssetBuildId?: string;
    }
  | { kind: "resolved"; path: string; realPath?: string }
  | { kind: "invalid"; path: string }
  | { kind: "preparing" }
  | { kind: "failed" }
  | { kind: "missing" };

export type ReadyControlUiRoot = Extract<
  ControlUiRootState,
  { path: string; kind: "bundled" | "resolved" }
>;
type PreparedRepresentation = { asset: ControlUiRootAsset; selected: ControlUiPreparedFile };
type RootFiles = {
  controller: AbortController;
  cacheEnabled: boolean;
  pending: Map<string, Promise<ControlUiRootAsset | null>>;
  reading: Map<string, Promise<PreparedRepresentation | null>>;
  cached: LruCache<PreparedRepresentation>;
  requestAssets: Partial<Record<HttpContentEncoding, Promise<Set<string>>>>;
  assetNames?: Promise<Map<string, fs.Dirent> | null>;
};
type FileRuntime = {
  pool?: WorkerTaskPool<ControlUiFileRead, ControlUiFileSnapshot | null>;
  roots: WeakMap<ControlUiRootState, RootFiles>;
};
const REQUEST_ASSET_LISTS = { br: "brotli.list", gzip: "gzip.list" } as const;
const MAX_PREPARED_BYTES = 96 * 1024 * 1024;
const MAX_PREPARED_ENTRIES = 2_048;
const FINGERPRINTED_ASSET_NAME = /^[A-Za-z0-9_.-]+-[A-Za-z0-9_-]{8}\.(?:js|css)$/;

function fileRuntime() {
  return resolveGlobalSingleton<FileRuntime>(
    Symbol.for("openclaw.controlUiRootFiles"),
    () => ({ roots: new WeakMap() }),
    async (runtime) => {
      const pool = runtime.pool;
      runtime.pool = undefined;
      runtime.roots = new WeakMap();
      await pool?.close();
    },
  );
}

function rootFiles(runtime: FileRuntime, root: ControlUiRootState): RootFiles {
  let files = runtime.roots.get(root);
  if (!files) {
    files = {
      controller: new AbortController(),
      cacheEnabled: true,
      pending: new Map(),
      reading: new Map(),
      requestAssets: {},
      cached: new LruCache(MAX_PREPARED_ENTRIES, {
        maxBytes: MAX_PREPARED_BYTES,
        sizeOf: (entry) => entry.selected.body?.byteLength ?? 0,
      }),
    };
    runtime.roots.set(root, files);
  }
  return files;
}

function sameFile(a: ControlUiPreparedFile, b: ControlUiPreparedFile): boolean {
  return a.path === b.path && a.size === b.size && a.mtimeMs === b.mtimeMs;
}

async function requestAssetNames(
  owner: RootFiles,
  root: ReadyControlUiRoot,
  encoding: HttpContentEncoding,
) {
  const files = await (owner.requestAssets[encoding] ??= readControlUiRootAsset(
    root,
    `assets/${REQUEST_ASSET_LISTS[encoding]}`,
    true,
  )
    .then((index) => new Set(index?.file.body?.toString().split("\n")))
    .catch(() => new Set<string>()));
  owner.controller.signal.throwIfAborted();
  return files;
}

export function readControlUiRootAsset(
  root: ReadyControlUiRoot,
  fileRel: string,
  readBody: boolean,
  encodings: readonly HttpRepresentationEncoding[] = ["identity"],
): Promise<ControlUiRootAsset | null> {
  const runtime = fileRuntime();
  const owner = rootFiles(runtime, root);
  owner.controller.signal.throwIfAborted();
  const preferences =
    root.kind === "bundled" &&
    (fileRel === "sw.js" || fileRel.startsWith("assets/")) &&
    isControlUiCompressibleAsset(fileRel)
      ? encodings
      : (["identity"] as const);
  const representationKey = (encoding: HttpRepresentationEncoding) => `${encoding}:${fileRel}`;
  const sourceKey = representationKey("identity");
  const knownSource = owner.cached.peek(sourceKey);
  const preferred = preferences.find(
    (encoding) =>
      encoding === "identity" ||
      knownSource?.asset[encoding] !== null ||
      owner.cached.peek(representationKey(encoding)),
  );
  const cached = owner.cached.get(preferred ? representationKey(preferred) : sourceKey);
  if (cached && (!preferred || !readBody || cached.selected.body)) {
    return Promise.resolve(cached.asset);
  }
  const identity = `${preferences.join(",")}:${fileRel}`;
  const key = `${readBody ? "body" : "metadata"}:${identity}`;
  const pending =
    owner.pending.get(key) ?? (!readBody ? owner.pending.get(`body:${identity}`) : undefined);
  if (pending) {
    return pending;
  }
  const pool = (runtime.pool ??= new WorkerTaskPool({
    workerUrl: resolveRuntimeProcessEntrypointUrl("controlUiFile"),
    workerClass: "file-reader",
    workerOptions: { resourceLimits: { maxYoungGenerationSizeMb: 16 } },
    idleTimeoutMs: 10 * 60_000,
    maxPendingTasks: 2_048,
    maxPendingBytes: 8 * 1024 * 1024,
  }));
  const publish = (
    encoding: HttpRepresentationEncoding,
    selected: ControlUiPreparedFile,
    source: ControlUiPreparedFile,
    retain = true,
  ): PreparedRepresentation => {
    const cacheKey = representationKey(encoding);
    const previous = owner.cached.peek(cacheKey);
    const unchanged =
      previous && sameFile(previous.selected, selected) && sameFile(previous.asset.file, source);
    if (unchanged && (previous.selected === selected || !selected.body)) {
      return previous;
    }
    const { path: sourcePath, size, mtimeMs } = source;
    const asset =
      encoding === "identity"
        ? { ...(unchanged && previous.asset), file: selected }
        : { file: { path: sourcePath, size, mtimeMs }, [encoding]: selected };
    const entry = { asset, selected };
    if (
      retain &&
      root.kind === "bundled" &&
      owner.cacheEnabled &&
      (selected.body?.byteLength ?? 0) <= MAX_PREPARED_BYTES
    ) {
      owner.cached.set(cacheKey, entry);
    }
    return entry;
  };
  const read = (
    input: Omit<ControlUiFileRead, "readBody">,
    encoding: HttpRepresentationEncoding,
    includeBody: boolean,
    source?: ControlUiPreparedFile,
  ): Promise<PreparedRepresentation | null> => {
    const cacheKey = representationKey(encoding);
    const candidate = source && owner.cached.get(cacheKey);
    if (
      source &&
      candidate &&
      sameFile(candidate.asset.file, source) &&
      (!includeBody || candidate.selected.body)
    ) {
      return Promise.resolve(candidate);
    }
    const work = `${cacheKey}:${input.filePath}`;
    const bodyKey = `body:${work}`;
    return (
      (!includeBody && owner.reading.get(bodyKey)) ||
      getOrCreatePromise(
        owner.reading,
        includeBody ? bodyKey : `metadata:${work}`,
        async () => {
          const file = await pool.run(
            { ...input, readBody: includeBody },
            {
              signal: owner.controller.signal,
              inputBytes:
                2 *
                (input.rootPath.length + (input.rootRealPath?.length ?? 0) + input.filePath.length),
            },
          );
          owner.controller.signal.throwIfAborted();
          if (!file) {
            return null;
          }
          const { sourceSize, ...snapshot } = file;
          const selected = {
            ...snapshot,
            body:
              file.body &&
              Buffer.from(file.body.buffer, file.body.byteOffset, file.body.byteLength),
          };
          return publish(
            encoding,
            selected,
            encoding === "identity"
              ? selected
              : (source ?? {
                  path: file.path,
                  size: sourceSize ?? file.size,
                  mtimeMs: file.mtimeMs,
                }),
            encoding !== "identity" || includeBody || preferences[0] === "identity",
          );
        },
        { evictOnSettled: true },
      )
    );
  };
  const preparation = (async (): Promise<ControlUiRootAsset | null> => {
    const location = {
      rootPath: root.path,
      rootRealPath: root.realPath,
      filePath: path.resolve(root.path, fileRel),
      rejectHardlinks: root.kind !== "bundled",
    };
    const assetDirectory =
      root.kind === "bundled" &&
      owner.cacheEnabled &&
      root.realPath &&
      preferences.length > 0 &&
      preferences[0] !== "identity"
        ? path.join(root.realPath, "assets")
        : undefined;
    const listAssetNames = () =>
      assetDirectory
        ? (owner.assetNames ??= fs.promises
            .readdir(assetDirectory, { withFileTypes: true })
            .then((entries) => new Map(entries.map((entry) => [entry.name.toLowerCase(), entry])))
            .catch(() => null))
        : Promise.resolve(null);
    const requestedName = path.basename(fileRel);
    const requestedNames =
      assetDirectory &&
      path.dirname(fileRel) === "assets" &&
      FINGERPRINTED_ASSET_NAME.test(requestedName)
        ? await listAssetNames()
        : null;
    owner.controller.signal.throwIfAborted();
    const requestedEntry = requestedNames?.get(requestedName.toLowerCase());
    const identityIndex = preferences.indexOf("identity");
    const knownFile = requestedEntry?.name === requestedName && requestedEntry.isFile();
    const hasSidecar = (encoding: HttpRepresentationEncoding) =>
      requestedNames?.has(`${requestedName}.${encoding === "br" ? "br" : "gz"}`.toLowerCase());
    const listed = new Set<HttpRepresentationEncoding>();
    for (const encoding of knownFile ? preferences : []) {
      if (
        encoding !== "identity" &&
        requestedNames?.has(REQUEST_ASSET_LISTS[encoding]) &&
        (await requestAssetNames(owner, root, encoding)).has(fileRel)
      ) {
        listed.add(encoding);
      }
    }
    const compress = preferences[0];
    if (
      readBody &&
      compress &&
      compress !== "identity" &&
      listed.has(compress) &&
      !hasSidecar(compress) &&
      !owner.cached.peek(sourceKey)
    ) {
      const generated = await read({ ...location, compress }, compress, true).catch(() => null);
      owner.controller.signal.throwIfAborted();
      if (generated) {
        return generated.asset;
      }
    }
    const knownIdentity =
      knownFile &&
      identityIndex >= 0 &&
      !preferences
        .slice(0, identityIndex)
        .some((encoding) => listed.has(encoding) || hasSidecar(encoding));
    const source = await read(
      location,
      "identity",
      readBody &&
        !owner.cached.peek(sourceKey)?.selected.body &&
        (preferences[0] === "identity" || knownIdentity),
    );
    if (!source) {
      return null;
    }
    const file = source.selected;
    const assetNames =
      assetDirectory &&
      path.dirname(file.path) === assetDirectory &&
      FINGERPRINTED_ASSET_NAME.test(path.basename(file.path))
        ? (requestedNames ?? (await listAssetNames()))
        : null;
    owner.controller.signal.throwIfAborted();
    for (const encoding of preferences) {
      if (encoding === "identity") {
        return readBody && !file.body
          ? ((await read(location, encoding, true, file))?.asset ?? null)
          : source.asset;
      }
      const sidecarPath = `${file.path}${encoding === "br" ? ".br" : ".gz"}`;
      if (!assetNames || assetNames.has(path.basename(sidecarPath).toLowerCase())) {
        try {
          const result = await read(
            { ...location, filePath: sidecarPath },
            encoding,
            readBody,
            file,
          );
          if (result) {
            return result.asset;
          }
        } catch (error) {
          owner.controller.signal.throwIfAborted();
          return { file, [encoding]: error instanceof Error ? error : new Error(String(error)) };
        }
      }
      if (
        owner.cacheEnabled &&
        (fileRel === "sw.js" ||
          (assetNames?.has(REQUEST_ASSET_LISTS[encoding]) !== false &&
            (await requestAssetNames(owner, root, encoding)).has(fileRel)))
      ) {
        owner.controller.signal.throwIfAborted();
        if (!readBody) {
          return { file, [encoding]: "pending" };
        }
        const generated = await read(
          { ...location, compress: encoding },
          encoding,
          true,
          file,
        ).catch(() => null);
        owner.controller.signal.throwIfAborted();
        if (generated) {
          return generated.asset;
        }
        continue;
      }
      publish("identity", file, file).asset[encoding] = null;
    }
    return publish("identity", file, file).asset;
  })().finally(() => owner.pending.delete(key));
  owner.pending.set(key, preparation);
  return preparation;
}

type GatewayControlUiRootParams = {
  controlUiRootOverride?: string;
  controlUiEnabled: boolean;
  gatewayRuntime: RuntimeEnv;
  log: { warn: (message: string) => void };
};

export type GatewayControlUiRootLifecycle = {
  state: ControlUiRootState;
  setEnabled: (enabled: boolean) => void;
  start: () => Promise<void>;
  stop: () => Promise<void>;
};

function resolveAutoRoot(): string | null {
  return resolveControlUiRootSync({
    moduleUrl: import.meta.url,
    argv1: process.argv[1],
    cwd: process.cwd(),
  });
}

function prepareResolvedRootState({
  root,
  configured = false,
  publicAssetBuildId,
  log,
}: {
  root: string;
  configured?: boolean;
  publicAssetBuildId?: string;
  log: GatewayControlUiRootParams["log"];
}): ControlUiRootState {
  try {
    const bundled =
      !configured &&
      isPackageProvenControlUiRootSync(root, {
        moduleUrl: import.meta.url,
        argv1: process.argv[1],
        cwd: process.cwd(),
      });
    const resolvedRoot = { path: root, realPath: fs.realpathSync(root) };
    return bundled
      ? {
          kind: "bundled",
          ...resolvedRoot,
          publicAssetBuildId,
        }
      : { kind: "resolved", ...resolvedRoot };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const message = `Control UI assets are unavailable at ${root}: ${detail}`;
    log.warn(`gateway: ${message}`);
    return configured ? { kind: "invalid", path: path.resolve(root) } : { kind: "failed" };
  }
}

export function createGatewayControlUiRootLifecycle(
  params: GatewayControlUiRootParams,
): GatewayControlUiRootLifecycle {
  const expectedBuildId = resolveRuntimeServiceBuildId();
  let state: ControlUiRootState = { kind: "preparing" };
  if (params.controlUiRootOverride) {
    const resolvedOverride = resolveControlUiRootOverrideSync(params.controlUiRootOverride);
    const resolvedOverridePath = path.resolve(params.controlUiRootOverride);
    if (!resolvedOverride) {
      params.log.warn(`gateway: controlUi.root not found at ${resolvedOverridePath}`);
      state = { kind: "invalid", path: resolvedOverridePath };
    } else {
      state = prepareResolvedRootState({
        root: resolvedOverride,
        configured: true,
        log: params.log,
      });
    }
  } else if (params.controlUiEnabled) {
    const resolvedRoot = resolveAutoRoot();
    const assets = resolvedRoot ? inspectControlUiRootAssets(resolvedRoot, expectedBuildId) : null;
    state =
      resolvedRoot && assets?.kind === "ready"
        ? prepareResolvedRootState({
            root: resolvedRoot,
            publicAssetBuildId: assets.publicAssetBuildId,
            log: params.log,
          })
        : { kind: "preparing" };
  }

  let enabled = params.controlUiEnabled;
  let stopped = false;
  let preparation: { controller: AbortController; promise: Promise<void> } | undefined;
  const prepare = async (signal: AbortSignal): Promise<void> => {
    const isStopped = () => stopped || signal.aborted;
    if (isStopped()) {
      return;
    }
    try {
      if (state.kind === "preparing") {
        const resolvedRoot = resolveAutoRoot();
        let assets = resolvedRoot
          ? inspectControlUiRootAssets(resolvedRoot, expectedBuildId)
          : null;
        if (assets?.kind !== "ready") {
          const result = await ensureControlUiAssetsBuilt(params.gatewayRuntime, {
            assetRoot: resolvedRoot ?? undefined,
            expectedBuildId,
            moduleUrl: import.meta.url,
            signal,
          });
          if (isStopped()) {
            return;
          }
          if (!result.ok) {
            Object.assign(state, { kind: "failed" });
            params.log.warn(`gateway: ${result.message}`);
            return;
          }
          assets = result.assets;
        }
        Object.assign(
          state,
          prepareResolvedRootState({
            root: path.dirname(assets.indexPath),
            publicAssetBuildId: assets.publicAssetBuildId,
            log: params.log,
          }),
        );
      }
    } catch (error) {
      if (!isStopped()) {
        Object.assign(state, { kind: "failed" });
        const detail = error instanceof Error ? error.message : String(error);
        params.log.warn(`gateway: Control UI assets build failed: ${detail}`);
      }
    }
  };
  const start = (): Promise<void> => {
    if (!enabled || stopped) {
      return Promise.resolve();
    }
    if (preparation) {
      return preparation.controller.signal.aborted
        ? preparation.promise.then(start)
        : preparation.promise;
    }
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, getGatewayRestartDrainSignal()]);
    const promise = runOutsideGatewayRootWorkAdmission(() =>
      Promise.resolve().then(() => prepare(signal)),
    ).finally(() => {
      preparation = undefined;
    });
    preparation = { controller, promise };
    return promise;
  };

  return {
    state,
    start,
    setEnabled: (nextEnabled) => {
      if (stopped || enabled === nextEnabled) {
        return;
      }
      enabled = nextEnabled;
      const files = rootFiles(fileRuntime(), state);
      files.cacheEnabled = enabled;
      files.cached.clear();
      files.assetNames = undefined;
      files.requestAssets = {};
      if (enabled) {
        if (state.kind === "failed") {
          Object.assign(state, { kind: "preparing" });
        }
        void start();
      } else {
        preparation?.controller.abort();
      }
    },
    stop: async () => {
      stopped = true;
      preparation?.controller.abort();
      await preparation?.promise;
      const files = rootFiles(fileRuntime(), state);
      files.controller.abort();
      files.assetNames = undefined;
      files.requestAssets = {};
      await Promise.allSettled(files.pending.values());
      files.cached.clear();
    },
  };
}
