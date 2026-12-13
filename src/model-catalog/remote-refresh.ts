import type { OpenClawConfig } from "../config/types.openclaw.js";
import { readResponseWithLimit } from "../infra/http-body.js";
import {
  fetchConfiguredLocalOriginWithSsrFGuard,
  fetchWithSsrFGuard,
} from "../infra/net/fetch-guard.js";
import type { OpenClawStateDatabaseOptions } from "../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { bundledCatalogGeneratedAt } from "./bundled-catalog-stamp.js";
import { isRemoteModelCatalogRefreshEnabled, resolveRemoteCatalogUrl } from "./remote-config.js";
import {
  inspectStoredRemoteModelCatalog,
  prepareDownloadedRemoteModelCatalog,
} from "./remote-refresh-worker.js";
import {
  markRemoteModelCatalogCheckedAsync,
  readRemoteModelCatalogAsync,
  writeRemoteModelCatalogAsync,
} from "./remote-store.js";

export const REMOTE_MODEL_CATALOG_TTL_MS = 6 * 60 * 60_000;
const REMOTE_MODEL_CATALOG_TIMEOUT_MS = 15_000;
const REMOTE_MODEL_CATALOG_MAX_BYTES = 4 * 1024 * 1024;

type RefreshCounts = { providers: number; models: number };
export type RemoteModelCatalogRefreshTimingStage =
  | "storeRead"
  | "fetch"
  | "download"
  | "parse"
  | "persistence";

type RefreshTimingParams = {
  onTiming?: (timing: { stage: RemoteModelCatalogRefreshTimingStage; durationMs: number }) => void;
};

async function timed<T>(
  params: RefreshTimingParams,
  stage: RemoteModelCatalogRefreshTimingStage,
  operation: () => Promise<T>,
): Promise<T> {
  const startedAt = performance.now();
  try {
    return await operation();
  } finally {
    params.onTiming?.({ stage, durationMs: performance.now() - startedAt });
  }
}

type RemoteModelCatalogRefreshResult =
  | ({ status: "updated" | "unchanged"; generatedAt: number } & RefreshCounts)
  | ({ status: "fresh"; generatedAt: number; nextCheckInMs: number } & RefreshCounts)
  | { status: "disabled"; providers: 0; models: 0 }
  | { status: "error"; error: string; providers: 0; models: 0 };

function isExplicitLocalHttpUrl(config: OpenClawConfig, url: string): boolean {
  if (!config.models?.catalogRefresh?.url) {
    return false;
  }
  const parsed = new URL(url);
  return (
    parsed.protocol === "http:" &&
    (parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "[::1]")
  );
}

export async function refreshRemoteModelCatalog(params: {
  config: OpenClawConfig;
  force?: boolean;
  signal?: AbortSignal;
  databaseOptions?: Pick<OpenClawStateDatabaseOptions, "path" | "env" | "initializationAgentPaths">;
  onTiming?: RefreshTimingParams["onTiming"];
}): Promise<RemoteModelCatalogRefreshResult> {
  if (!isRemoteModelCatalogRefreshEnabled(params.config)) {
    return { status: "disabled", providers: 0, models: 0 };
  }
  const databaseOptions = params.databaseOptions ?? {};
  const now = Date.now();
  try {
    const context = captureOpenClawStateWorkerContext(databaseOptions);
    const url = resolveRemoteCatalogUrl(params.config);
    params.signal?.throwIfAborted();
    const stored = await timed(params, "storeRead", () => readRemoteModelCatalogAsync(context));
    params.signal?.throwIfAborted();
    const activeStored = stored?.source_url === url ? stored : undefined;
    if (
      !params.force &&
      activeStored &&
      now - activeStored.checked_at < REMOTE_MODEL_CATALOG_TTL_MS
    ) {
      return {
        status: "fresh",
        nextCheckInMs: Math.max(0, REMOTE_MODEL_CATALOG_TTL_MS - (now - activeStored.checked_at)),
        ...(await timed(params, "parse", () =>
          inspectStoredRemoteModelCatalog(activeStored.bundle_json, params.signal),
        )),
      };
    }
    const headers = new Headers({ Accept: "application/json" });
    if (activeStored?.etag) {
      headers.set("If-None-Match", activeStored.etag);
    }
    if (activeStored?.last_modified) {
      headers.set("If-Modified-Since", activeStored.last_modified);
    }
    const fetchParams = {
      url,
      init: { headers },
      timeoutMs: REMOTE_MODEL_CATALOG_TIMEOUT_MS,
      signal: params.signal,
      auditContext: "remote-model-catalog",
    } as const;
    const explicitOverride = Boolean(params.config.models?.catalogRefresh?.url);
    const localHttp = isExplicitLocalHttpUrl(params.config, url);
    let guarded: Awaited<ReturnType<typeof fetchWithSsrFGuard>>;
    if (explicitOverride) {
      const configuredOrigin = new URL(url).origin;
      guarded = await timed(params, "fetch", () =>
        fetchConfiguredLocalOriginWithSsrFGuard({
          ...fetchParams,
          configuredLocalOriginBaseUrl: configuredOrigin,
          policy: { allowedOrigins: [configuredOrigin] },
          requireHttps: !localHttp,
        }),
      );
    } else {
      guarded = await timed(params, "fetch", () =>
        fetchWithSsrFGuard({ ...fetchParams, requireHttps: true }),
      );
    }
    try {
      if (guarded.response.status === 304) {
        if (!activeStored) {
          throw new Error("remote catalog returned 304 without a stored bundle");
        }
        params.signal?.throwIfAborted();
        const current = await timed(params, "persistence", async () => {
          const marked = await markRemoteModelCatalogCheckedAsync(
            now,
            {
              expected: activeStored,
              etag: guarded.response.headers.get("etag") ?? activeStored.etag,
              lastModified:
                guarded.response.headers.get("last-modified") ?? activeStored.last_modified,
            },
            context,
          );
          return marked ? activeStored : await readRemoteModelCatalogAsync(context);
        });
        return {
          status: "unchanged",
          ...(await timed(params, "parse", () =>
            inspectStoredRemoteModelCatalog(
              current?.bundle_json ?? activeStored.bundle_json,
              params.signal,
            ),
          )),
        };
      }
      if (!guarded.response.ok) {
        throw new Error(`remote catalog request failed: HTTP ${guarded.response.status}`);
      }
      const body = await timed(params, "download", () =>
        readResponseWithLimit(guarded.response, REMOTE_MODEL_CATALOG_MAX_BYTES),
      );
      const prepared = await timed(params, "parse", () =>
        prepareDownloadedRemoteModelCatalog(body, params.signal),
      );
      const bundleJson = prepared.bundleJson;
      const unchanged = activeStored?.bundle_json === bundleJson;
      params.signal?.throwIfAborted();
      // Download cancellation fences new work; accepted persistence settles before lifecycle close.
      const writeResult = await timed(params, "persistence", () =>
        writeRemoteModelCatalogAsync(
          {
            bundle_json: bundleJson,
            generated_at: prepared.generatedAt,
            min_version: prepared.minVersion,
            source_url: url,
            etag: guarded.response.headers.get("etag"),
            last_modified: guarded.response.headers.get("last-modified"),
            checked_at: now,
          },
          context,
        ),
      );
      if (writeResult.status === "retained-newer") {
        return {
          status: "unchanged",
          ...(await timed(params, "parse", () =>
            inspectStoredRemoteModelCatalog(writeResult.row.bundle_json, params.signal),
          )),
        };
      }
      const bundledGeneratedAt = bundledCatalogGeneratedAt();
      return {
        status:
          unchanged ||
          bundledGeneratedAt === undefined ||
          prepared.generatedAt <= bundledGeneratedAt
            ? "unchanged"
            : "updated",
        generatedAt: prepared.generatedAt,
        providers: prepared.providers,
        models: prepared.models,
      };
    } finally {
      await guarded.release();
    }
  } catch (error) {
    return { status: "error", error: String(error), providers: 0, models: 0 };
  }
}
