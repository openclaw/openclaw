import { createHash } from "node:crypto";
import type { ModelCatalogProvider } from "@openclaw/model-catalog-core/model-catalog-types";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { compareOpenClawVersions } from "../config/version.js";
import { AsyncContext } from "../shared/async-context.js";
import { freezeTrustedJsonSnapshot } from "../shared/immutable-data.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { VERSION } from "../version.js";
import { bundledCatalogGeneratedAt } from "./bundled-catalog-stamp.js";
import {
  parseRemoteModelCatalogWireBundle,
  projectRemoteModelCatalog,
  type RemoteModelCatalogWireBundle,
} from "./remote-bundle.js";
import {
  isRemoteCatalogSourceActive,
  isRemoteModelCatalogRefreshEnabled,
} from "./remote-config.js";
import type { ActiveRemoteModelCatalog } from "./remote-overlay.types.js";
import {
  publishRemoteModelCatalogStartupPublication,
  readRemoteModelCatalogStartupPublication,
} from "./remote-startup-snapshot.js";
import { readRemoteModelCatalogAsync } from "./remote-store.js";

export type RemoteCatalogPublicationResult = "published" | "unchanged" | "superseded";
export type { ActiveRemoteModelCatalog } from "./remote-overlay.types.js";

const remoteCatalogScope = new AsyncContext<{ catalog: ActiveRemoteModelCatalog | null }>(
  Symbol.for("openclaw.remoteModelCatalogScope"),
);

function isCompatible(bundle: RemoteModelCatalogWireBundle): boolean {
  if (!bundle.minVersion) {
    return true;
  }
  const comparison = compareOpenClawVersions(VERSION, bundle.minVersion);
  return comparison !== null && comparison >= 0;
}

function selectCompatibleRemoteModelCatalog(
  stored: Awaited<ReturnType<typeof readRemoteModelCatalogAsync>>,
  bundledGeneratedAt: number,
): ActiveRemoteModelCatalog | null {
  if (!stored) {
    return null;
  }
  const bundle = parseRemoteModelCatalogWireBundle(JSON.parse(stored.bundle_json));
  if (!isCompatible(bundle)) {
    return null;
  }
  const recommendations = Object.fromEntries(
    Object.entries(bundle.providers).map(([provider, catalog]) => [
      provider,
      catalog.recommendedModels ?? [],
    ]),
  );
  const overlay =
    bundle.generatedAt > bundledGeneratedAt
      ? projectRemoteModelCatalog(bundle)
      : { providers: {}, pricing: {}, upstreamPricing: {} };
  return freezeTrustedJsonSnapshot({
    sourceUrl: stored.source_url,
    generatedAt: bundle.generatedAt,
    revision: createHash("sha256").update(stored.bundle_json).digest("hex"),
    recommendations,
    ...overlay,
  });
}

function publishRemoteModelCatalogStartupSnapshot(
  snapshot: ActiveRemoteModelCatalog | null,
): ActiveRemoteModelCatalog | null {
  const inherited = readRemoteModelCatalogStartupPublication();
  if (inherited !== undefined) {
    return inherited;
  }
  publishRemoteModelCatalogStartupPublication(snapshot);
  return snapshot;
}

export function captureRemoteModelCatalogStartupSnapshot(): ActiveRemoteModelCatalog | null {
  return readRemoteModelCatalogStartupPublication() ?? null;
}

export async function prepareRemoteModelCatalogStartupSnapshot(
  options: { env?: NodeJS.ProcessEnv } = {},
): Promise<ActiveRemoteModelCatalog | null> {
  const inherited = readRemoteModelCatalogStartupPublication();
  if (inherited !== undefined) {
    return inherited;
  }
  const bundledGeneratedAt = bundledCatalogGeneratedAt();
  if (bundledGeneratedAt === undefined) {
    return publishRemoteModelCatalogStartupSnapshot(null);
  }
  const context = captureOpenClawStateWorkerContext(options);
  let snapshot: ActiveRemoteModelCatalog | null;
  try {
    snapshot = selectCompatibleRemoteModelCatalog(
      await readRemoteModelCatalogAsync(context),
      bundledGeneratedAt,
    );
  } catch {
    snapshot = null;
  }
  context.admission.assertCurrent();
  return publishRemoteModelCatalogStartupSnapshot(snapshot);
}

export function captureRemoteModelCatalogSnapshot(): ActiveRemoteModelCatalog | null {
  const scoped = remoteCatalogScope.getStore();
  return scoped === undefined ? captureRemoteModelCatalogStartupSnapshot() : scoped.catalog;
}

export function withRemoteModelCatalogSnapshot<T>(
  catalog: ActiveRemoteModelCatalog | null,
  run: () => T,
): T {
  return remoteCatalogScope.run({ catalog }, run);
}

export function runOutsideRemoteModelCatalogSnapshot<T>(run: () => T): T {
  return remoteCatalogScope.exit(run);
}

async function readStoredRemoteModelCatalog(
  config: OpenClawConfig,
): Promise<{ snapshot: ActiveRemoteModelCatalog; bundledGeneratedAt: number } | undefined> {
  if (!isRemoteModelCatalogRefreshEnabled(config)) {
    return undefined;
  }
  const bundledGeneratedAt = bundledCatalogGeneratedAt();
  if (bundledGeneratedAt === undefined) {
    return undefined;
  }
  const context = captureOpenClawStateWorkerContext();
  const snapshot = selectCompatibleRemoteModelCatalog(
    await readRemoteModelCatalogAsync(context),
    bundledGeneratedAt,
  );
  context.admission.assertCurrent();
  return snapshot && isRemoteCatalogSourceActive(config, snapshot.sourceUrl)
    ? { snapshot, bundledGeneratedAt }
    : undefined;
}

export async function readRemoteModelCatalogUpdate(
  config: OpenClawConfig,
): Promise<ActiveRemoteModelCatalog | undefined> {
  const stored = await readStoredRemoteModelCatalog(config);
  return stored && stored.snapshot.generatedAt > stored.bundledGeneratedAt
    ? stored.snapshot
    : undefined;
}

function readOwnProviderEntry<T>(
  record: Readonly<Record<string, T>> | undefined,
  providerId: string,
): T | undefined {
  return record && Object.hasOwn(record, providerId) ? record[providerId] : undefined;
}

export async function readRemoteModelCatalogProviderRecommendations(
  config: OpenClawConfig,
  provider: string,
): Promise<readonly string[] | undefined> {
  const stored = await readStoredRemoteModelCatalog(config);
  return readOwnProviderEntry(stored?.snapshot.recommendations, normalizeProviderId(provider));
}

export function publishRemoteModelCatalogSnapshot(
  catalog: ActiveRemoteModelCatalog,
  previous: ActiveRemoteModelCatalog | null,
): boolean {
  if (captureRemoteModelCatalogStartupSnapshot() !== previous) {
    return false;
  }
  publishRemoteModelCatalogStartupPublication(catalog);
  return true;
}

export function getActiveRemoteModelCatalog(
  config: OpenClawConfig,
): ActiveRemoteModelCatalog | undefined {
  if (!isRemoteModelCatalogRefreshEnabled(config)) {
    return undefined;
  }
  const scoped = remoteCatalogScope.getStore();
  const snapshot =
    scoped !== undefined ? scoped.catalog : captureRemoteModelCatalogStartupSnapshot();
  return snapshot && isRemoteCatalogSourceActive(config, snapshot.sourceUrl) ? snapshot : undefined;
}

export function getRemoteModelCatalogProviderOverlay(
  config: OpenClawConfig,
  provider: string,
): ModelCatalogProvider | undefined {
  const providerId = normalizeProviderId(provider);
  return providerId
    ? readOwnProviderEntry(getActiveRemoteModelCatalog(config)?.providers, providerId)
    : undefined;
}

export function getRemoteModelCatalogProviderRecommendations(
  config: OpenClawConfig,
  provider: string,
): readonly string[] | undefined {
  const providerId = normalizeProviderId(provider);
  return providerId
    ? readOwnProviderEntry(getActiveRemoteModelCatalog(config)?.recommendations, providerId)
    : undefined;
}
