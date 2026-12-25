import type { RouteLoaderOptions } from "@openclaw/uirouter";
import type { UsageSummary } from "../../../../src/infra/provider-usage.types.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type {
  ModelAuthStatusResult,
  ModelCatalogProviderOutcome,
  ModelCatalogResult,
} from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { providerDisplayLabel } from "../../components/provider-icon-data.ts";
import { t } from "../../i18n/index.ts";
import { registerSettingsEnglish } from "../../i18n/locales/en-settings.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { isMissingOperatorReadScopeError } from "../../lib/gateway-errors.ts";
import { loadModelAuthStatus } from "../../lib/model-auth.ts";
import { loadModelCatalog } from "../../lib/model-catalog-store.ts";
import { formatMissingOperatorReadScopeMessage } from "../../lib/permission-error.ts";

registerSettingsEnglish();

export type ModelProvidersRouteData = {
  gateway: ApplicationContext["gateway"];
  gatewaySnapshot: ApplicationContext["gateway"]["snapshot"];
  data: ModelProvidersData;
  catalog?: { promise: Promise<ModelProvidersCatalogData>; controller: AbortController };
  client: ApplicationContext["gateway"]["snapshot"]["client"];
  agentId: string | null;
  selectionIntentRevision: number;
  connect?: boolean;
  connectProfile?: string;
  firstRun?: boolean;
  provider?: string;
  pluginId?: string;
};

export type ModelProvidersData = {
  authStatus: ModelAuthStatusResult | null;
  providerOutcomes: ModelCatalogProviderOutcome[];
  pendingProviders: readonly string[];
  catalogRequestFailed: boolean;
  catalogError: string | null;
  providerUsage: UsageSummary | null;
  providerUsageFailed: boolean;
  updatedAt: number | null;
  error: string | null;
};

type RequestResult<T> = { ok: true; result: T } | { ok: false; error: unknown };

export const EMPTY_MODEL_PROVIDERS_DATA: ModelProvidersData = {
  authStatus: null,
  providerOutcomes: [],
  pendingProviders: [],
  catalogRequestFailed: false,
  catalogError: null,
  providerUsage: null,
  providerUsageFailed: false,
  updatedAt: null,
  error: null,
};

export async function loadProviderSelection(
  agents: ApplicationContext["agents"],
  selection: ApplicationContext["agentSelection"],
  options: RouteLoaderOptions,
  source: Pick<
    ModelProvidersRouteData,
    "gateway" | "gatewaySnapshot" | "selectionIntentRevision" | "agentId" | "firstRun"
  >,
): Promise<ModelProvidersRouteData> {
  const { gateway, gatewaySnapshot, selectionIntentRevision, firstRun } = source;
  void import("../model-setup/model-setup-page.tsx").catch(() => undefined);
  let agentId = source.agentId;
  const search = new URLSearchParams(options.location.search);
  const connect = search.get("connect") === "1";
  const provider = search.get("provider")?.trim() ?? "";
  const pluginId = connect ? search.get("plugin")?.trim() || undefined : undefined;
  const connectProfile = connect ? search.get("connectProfile") : null;
  const owner = () => ({
    gateway,
    gatewaySnapshot,
    selectionIntentRevision,
    connect:
      connect &&
      (connectProfile === null || (agentId !== null && search.get("connectAgent") === agentId)),
    connectProfile: connectProfile ?? undefined,
    firstRun,
    provider,
    ...(pluginId ? { pluginId } : {}),
    agentId,
  });
  const client = gatewaySnapshot.phase === "connected" ? gatewaySnapshot.client : null;
  const isCurrent = () => {
    const current = gateway.snapshot;
    return (
      options.shouldRun() &&
      current.phase === "connected" &&
      current.client === gatewaySnapshot.client &&
      current.hello === gatewaySnapshot.hello &&
      selection.intentRevision === selectionIntentRevision &&
      selection.state.selectedId === agentId
    );
  };
  if (client && isCurrent()) {
    if (!agentId) {
      await agents.ensureList();
      agentId = selection.state.selectedId;
    }
    if (agentId && isCurrent()) {
      const controller = new AbortController();
      const read = startModelProvidersData(client, {
        agentId,
        signal: AbortSignal.any([options.signal, controller.signal]),
      });
      return {
        ...owner(),
        data: { ...EMPTY_MODEL_PROVIDERS_DATA, ...(await read.auth) },
        catalog: { promise: read.catalog, controller },
        client,
      };
    }
  }
  return {
    ...owner(),
    data: EMPTY_MODEL_PROVIDERS_DATA,
    client: null,
  };
}

function errorMessage(error: unknown): string {
  if (isMissingOperatorReadScopeError(error)) {
    return formatMissingOperatorReadScopeMessage("model providers");
  }
  return formatUiError(error, "request failed");
}

function settleRequest<T>(promise: Promise<T>): Promise<RequestResult<T>> {
  return promise.then(
    (result) => ({ ok: true, result }),
    (error: unknown) => ({ ok: false, error }),
  );
}

export function startModelProvidersData(
  client: GatewayBrowserClient,
  opts: { agentId: string; refresh?: boolean; signal?: AbortSignal },
) {
  const loadConfiguredCatalog = (refresh = false) =>
    settleRequest(
      loadModelCatalog(client, {
        agentId: opts.agentId,
        ...(refresh ? { refresh: true } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      }),
    );
  const authStatusLoad = settleRequest(loadModelAuthStatus(client, opts));
  const catalogRefresh = opts.refresh
    ? authStatusLoad.then(() => loadConfiguredCatalog(true))
    : undefined;
  const catalogLoad = catalogRefresh
    ? catalogRefresh.then((refreshResult) =>
        refreshResult.ok ? refreshResult : loadConfiguredCatalog(),
      )
    : loadConfiguredCatalog();
  const auth = authStatusLoad.then((authStatus) => ({
    authStatus: authStatus.ok ? authStatus.result : null,
    updatedAt: Date.now(),
    error: authStatus.ok
      ? (authStatus.result.unavailable?.message ?? null)
      : errorMessage(authStatus.error),
  }));
  const catalog = Promise.all([catalogLoad, catalogRefresh ?? Promise.resolve(undefined)]).then(
    ([result, refreshResult]): ModelProvidersCatalogData => ({
      providerOutcomes: result.ok ? (result.result.providerOutcomes ?? []) : [],
      pendingProviders: result.ok ? (result.result.pendingProviders ?? []) : [],
      catalogRequestFailed: !result.ok || (refreshResult !== undefined && !refreshResult.ok),
      catalogError:
        refreshResult && !refreshResult.ok
          ? errorMessage(refreshResult.error)
          : result.ok
            ? catalogDiscoveryError(result.result)
            : errorMessage(result.error),
    }),
  );
  return { auth, catalog };
}

export type ModelProvidersCatalogData = Pick<
  ModelProvidersData,
  "providerOutcomes" | "pendingProviders" | "catalogRequestFailed" | "catalogError"
>;

export function catalogDiscoveryError(result: ModelCatalogResult): string | null {
  if (!result.refreshFailed) {
    return null;
  }
  const failed = new Set(
    (result.providerOutcomes ?? [])
      .filter((outcome) => outcome.status === "unavailable")
      .map((outcome) => providerDisplayLabel(outcome.provider)),
  );
  return failed.size
    ? t("modelProviders.defaults.discoverFailedFor", { providers: [...failed].join(", ") })
    : t("modelProviders.defaults.discoverFailed");
}
