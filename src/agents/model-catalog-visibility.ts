import { performance } from "node:perf_hooks";
import { setImmediate } from "node:timers/promises";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import { canYieldCurrentReadAuthority } from "../shared/current-read-authority.js";
import { dedupeByKey } from "../shared/dedupe-by-key.js";
import type {
  ModelAuthAvailabilityEvaluation,
  ModelAuthAvailabilityRef,
} from "./model-auth-availability.js";
import {
  compareModelCatalogEntries,
  createModelPickerRecommendationRank,
  orderModelCatalogForPicker,
} from "./model-catalog-order.js";
import type { ModelCatalogRouteProjection } from "./model-catalog-route.js";
import { createModelCatalogView, retainedSessionModelKeys } from "./model-catalog-view.js";
import type { ModelCatalogEntry } from "./model-catalog.types.js";
import type { ModelRef } from "./model-ref-shared.js";
import { withModelCatalogConfigCache } from "./model-runtime-policy.js";
import { dedupeModelCatalogEntries } from "./model-selection-shared.js";
import {
  RUNTIME_MODEL_VISIBILITY_NORMALIZATION,
  createModelVisibilityPolicy,
  type ModelVisibilityPolicy,
} from "./model-visibility-policy.js";
import {
  createModelCatalogIdentityKeyResolver,
  openAIModelCatalogRoutePolicy,
  resolveModelCatalogIdentityKey,
} from "./openai-model-routes.js";
import { PreparedModelRuntimePublicationSupersededError } from "./prepared-model-runtime.errors.js";

const CATALOG_SCAN_YIELD_BUDGET_MS = 8;

function assertCatalogCurrent(current: boolean | undefined) {
  if (!current) {
    throw new PreparedModelRuntimePublicationSupersededError("Model catalog superseded");
  }
}

export function mapCatalogCooperatively<TInput, TOutput>(
  entries: readonly TInput[],
  fences: ReadonlyArray<() => boolean>,
  mapEntry: (entry: TInput) => TOutput,
  getEpoch?: () => number,
  onComplete?: (rows: TOutput[]) => void,
  cfg?: OpenClawConfig,
): TOutput[] | Promise<TOutput[]> {
  const cfgCache = {};
  const runEntry = (entry: TInput) =>
    cfg ? withModelCatalogConfigCache(cfg, cfgCache, () => mapEntry(entry)) : mapEntry(entry);
  if (!canYieldCurrentReadAuthority() || entries.length === 0 || fences.some((check) => !check())) {
    const rows = entries.map(runEntry);
    onComplete?.(rows);
    return rows;
  }
  const scan = (
    epoch: number | undefined,
    iterator = entries.values(),
    rows: TOutput[] = [],
  ): TOutput[] | Promise<TOutput[]> => {
    const deadline = performance.now() + CATALOG_SCAN_YIELD_BUDGET_MS;
    for (const entry of iterator) {
      rows.push(runEntry(entry));
      if (performance.now() >= deadline || getEpoch?.() !== epoch) {
        return setImmediate().then(() => {
          assertCatalogCurrent(!fences.some((check) => !check()));
          const nextEpoch = getEpoch?.();
          return nextEpoch === epoch ? scan(epoch, iterator, rows) : scan(nextEpoch);
        });
      }
    }
    assertCatalogCurrent(!fences.some((check) => !check()));
    onComplete?.(rows);
    return rows;
  };
  return scan(getEpoch?.());
}

type ModelCatalogVisibilityView = "default" | "configured" | "all";
export type ModelCatalogAuthChecker = (
  provider: string,
  ref?: ModelAuthAvailabilityRef,
) => boolean | Promise<boolean>;

type LogicalModelCatalogEntryState = ReturnType<typeof resolveLogicalModelCatalogEntryState>;

export function resolveLogicalModelCatalogEntryState(params: {
  evaluation: ModelAuthAvailabilityEvaluation;
  authBacked?: boolean;
}) {
  const routeManaged = params.evaluation.routeResolution !== null;
  const selectedRoute = params.evaluation.selectedRoute;
  const routeProjection: ModelCatalogRouteProjection = !routeManaged
    ? { kind: "unmanaged" }
    : selectedRoute
      ? { kind: "selected", route: selectedRoute }
      : { kind: "unresolved" };
  return {
    authBacked: params.authBacked ?? params.evaluation.availability === true,
    compatible: params.evaluation.routeResolution?.kind !== "incompatible",
    routeManaged,
    routeProjection,
    ...(params.evaluation.runtimeAuth ? { nativeRuntime: params.evaluation.runtimeAuth.id } : {}),
  };
}

type LogicalModelCatalogParams = {
  cfg: OpenClawConfig;
  catalog: ModelCatalogEntry[];
  defaultProvider: string;
  defaultModel?: string | ModelRef;
  agentId?: string;
  workspaceDir?: string;
  view?: ModelCatalogVisibilityView;
  policy?: ModelVisibilityPolicy;
  routeVariants?: readonly ModelCatalogEntry[];
  retainedModel?: ModelRef;
  selectedModel?: ModelRef;
  metadataSnapshot?: PluginMetadataSnapshot;
  isCurrent?: () => boolean;
};

export async function resolveLogicalVisibleModelCatalog(
  params: LogicalModelCatalogParams & {
    evaluateEntry(
      entry: ModelCatalogEntry,
      routeVariants: readonly ModelCatalogEntry[],
    ): Promise<LogicalModelCatalogEntryState>;
  },
): Promise<ModelCatalogEntry[]> {
  const read = await prepareLogicalVisibleModelCatalog({
    ...params,
    prepareEntry: async (entry, variants) => {
      const state = await params.evaluateEntry(entry, variants);
      return () => state;
    },
  });
  return read();
}

export async function prepareLogicalVisibleModelCatalog(
  params: LogicalModelCatalogParams & {
    projection?: "entry" | "runtimeEntry";
    prepareEntry(
      entry: ModelCatalogEntry,
      routeVariants: readonly ModelCatalogEntry[],
    ): (() => LogicalModelCatalogEntryState) | Promise<() => LogicalModelCatalogEntryState>;
  },
): Promise<() => ModelCatalogEntry[]> {
  const policy =
    params.policy ??
    createModelVisibilityPolicy({
      cfg: params.cfg,
      catalog: params.catalog,
      defaultProvider: params.defaultProvider,
      defaultModel: params.defaultModel,
      agentId: params.agentId,
      ...RUNTIME_MODEL_VISIBILITY_NORMALIZATION,
    });
  const chatCatalog = params.catalog.filter((entry) => entry.inference?.chat !== false);
  const keyOf = createModelCatalogIdentityKeyResolver();
  const catalogView = createModelCatalogView({
    cfg: params.cfg,
    catalog: chatCatalog,
    routeVariants: params.routeVariants?.length ? params.routeVariants : chatCatalog,
    keyOf,
  });
  const { configuredKeys, retainedKeys } = policy;
  const sessionKeys = retainedSessionModelKeys(params, keyOf);
  const retained = chatCatalog.filter(
    (entry) => retainedKeys.has(keyOf(entry)) || sessionKeys?.has(keyOf(entry)),
  );
  const wildcard = policy.allowAny || policy.hasProviderWildcards;
  const configuredCatalog = wildcard
    ? policy.configuredCatalog.toSorted(compareModelCatalogEntries)
    : [];
  const candidates =
    params.view === "all"
      ? chatCatalog
      : [
          ...(wildcard ? chatCatalog : []),
          ...configuredCatalog,
          ...policy.allowedCatalog,
          ...retained,
        ];
  const readers = new Map<string, () => LogicalModelCatalogEntryState>();
  const canYield = params.isCurrent?.() === true && canYieldCurrentReadAuthority();
  const assertVisibleCurrent = () => assertCatalogCurrent(!canYield || params.isCurrent?.());
  let deadline = performance.now() + CATALOG_SCAN_YIELD_BUDGET_MS;
  for (const entry of candidates) {
    const key = resolveModelCatalogIdentityKey(entry);
    if (!readers.has(key)) {
      if (canYield && readers.size > 0 && performance.now() >= deadline) {
        await setImmediate();
        assertVisibleCurrent();
        deadline = performance.now() + CATALOG_SCAN_YIELD_BUDGET_MS;
      }
      const variants = catalogView.variantsOf(entry, key) ?? [entry];
      const prepared = params.prepareEntry(variants[0] ?? entry, variants);
      const synchronous = typeof prepared === "function";
      readers.set(key, synchronous ? prepared : await prepared);
      if (!synchronous) {
        assertVisibleCurrent();
        deadline = performance.now() + CATALOG_SCAN_YIELD_BUDGET_MS;
      }
    }
  }
  const { buildManifestBuiltInModelSuppressionResolver } =
    await import("../plugins/manifest-model-suppression.js");
  assertVisibleCurrent();
  const suppression = buildManifestBuiltInModelSuppressionResolver({
    config: params.cfg,
    workspaceDir: params.workspaceDir,
    metadataSnapshot: params.metadataSnapshot,
  });
  const catalogKeys = new Set(chatCatalog.map(createModelCatalogIdentityKeyResolver()));
  let previousStates: Map<string, LogicalModelCatalogEntryState> | undefined;
  let previousCatalog: ModelCatalogEntry[] | undefined;
  return () => {
    const states = new Map([...readers].map(([key, read]) => [key, read()]));
    const retainedStates = previousStates;
    if (
      params.isCurrent?.() &&
      previousCatalog &&
      retainedStates &&
      [...states].every(([key, state]) => {
        const previous = retainedStates.get(key);
        const route = state.routeProjection;
        const previousRoute = previous?.routeProjection;
        return (
          previous !== undefined &&
          previous.authBacked === state.authBacked &&
          previous.compatible === state.compatible &&
          previous.routeManaged === state.routeManaged &&
          previous.nativeRuntime === state.nativeRuntime &&
          previousRoute?.kind === route.kind &&
          (route.kind !== "selected" ||
            (previousRoute.kind === "selected" && previousRoute.route === route.route))
        );
      })
    ) {
      return [...previousCatalog];
    }
    const publish = (catalog: ModelCatalogEntry[]) => {
      if (!params.isCurrent?.()) {
        previousStates = undefined;
        previousCatalog = undefined;
        return catalog;
      }
      previousStates = states;
      previousCatalog = [...catalog];
      return catalog;
    };
    const publicationKeyOf = createModelCatalogIdentityKeyResolver();
    const getEntryState = (entry: ModelCatalogEntry) => {
      const state = states.get(publicationKeyOf(entry));
      if (!state) {
        throw new Error("Model catalog publication omitted prepared entry state");
      }
      return state;
    };
    const projectEntries = (entries: readonly ModelCatalogEntry[]) => {
      const projected = entries.flatMap((entry) => {
        const state = getEntryState(entry);
        const row = catalogView.readProjection(
          entry,
          state.routeProjection,
          publicationKeyOf(entry),
        )[params.projection ?? "entry"];
        if (
          row.inference?.chat === false ||
          (!state.nativeRuntime &&
            suppression({ provider: row.provider, id: row.id, api: row.api, baseUrl: row.baseUrl })
              ?.retirement)
        ) {
          return [];
        }
        return [row];
      });
      return orderModelCatalogForPicker(
        dedupeByKey(projected, publicationKeyOf),
        params.selectedModel ?? params.retainedModel,
        createModelPickerRecommendationRank(params.cfg),
      );
    };
    if (params.view === "all") {
      return publish(projectEntries(chatCatalog));
    }
    const defaultVisibleCatalog = wildcard
      ? dedupeModelCatalogEntries([
          ...configuredCatalog,
          ...chatCatalog.filter(
            (entry) =>
              configuredKeys.has(publicationKeyOf(entry)) || getEntryState(entry).authBacked,
          ),
        ]).toSorted(compareModelCatalogEntries)
      : [];
    const visible = dedupeModelCatalogEntries(
      policy.visibleCatalog({
        catalog: chatCatalog,
        defaultVisibleCatalog,
        view: params.view,
      }),
    )
      .toSorted(compareModelCatalogEntries)
      .filter(
        (entry) =>
          catalogKeys.has(publicationKeyOf(entry)) || configuredKeys.has(publicationKeyOf(entry)),
      );
    const preferredKeys = new Set([...visible, ...retained].map(publicationKeyOf));
    const preferred: ModelCatalogEntry[] = [];
    const routeBacked = new Set<ModelCatalogEntry>();
    for (const entry of chatCatalog) {
      const key = publicationKeyOf(entry);
      const preferredKey = preferredKeys.has(key);
      const wildcardRoute =
        policy.allowAny ||
        (policy.hasProviderWildcards &&
          policy.allowsByWildcard({ provider: entry.provider, model: entry.id }));
      if (!preferredKey && !wildcardRoute) {
        continue;
      }
      const state = getEntryState(entry);
      if (!state.compatible && !configuredKeys.has(key)) {
        continue;
      }
      if (
        preferredKey &&
        state.routeProjection.kind === "selected" &&
        openAIModelCatalogRoutePolicy.matchesRoute(entry, state.routeProjection.route)
      ) {
        preferred.push(entry);
      }
      if (wildcardRoute && state.routeManaged && state.authBacked) {
        routeBacked.add(entry);
      }
    }
    const kept = visible.filter((entry) => {
      const state = getEntryState(entry);
      const configured = configuredKeys.has(publicationKeyOf(entry));
      return (
        (state.compatible || configured) &&
        (!state.routeManaged || configured || routeBacked.has(entry))
      );
    });
    return publish(
      projectEntries([...preferred, ...kept, ...retained, ...routeBacked]).filter(
        (entry) =>
          (params.view === "configured" ||
            policy.allows({ provider: entry.provider, model: entry.id })) &&
          (sessionKeys?.has(publicationKeyOf(entry)) ||
            (entry.status !== "deprecated" &&
              entry.status !== "disabled" &&
              entry.inference?.chatEvidence !== "unlikely") ||
            configuredKeys.has(publicationKeyOf(entry))),
      ),
    );
  };
}
