import type { RouteLoaderOptions } from "@openclaw/uirouter";
import { defineSolidPage } from "../../app-route-types.tsx";
import type { ApplicationContext } from "../../app/context.ts";
import type { ModelProvidersData, ModelProvidersCatalogData } from "./load.ts";

export type ModelProvidersRouteData = {
  /** Gateway source that owned the route preload. */
  gateway: ApplicationContext["gateway"];
  /** Exact Gateway snapshot captured before the preload began. */
  gatewaySnapshot: ApplicationContext["gateway"]["snapshot"];
  data: ModelProvidersData;
  /** Catalog discovery can settle after the authoritative credential rows. */
  catalog?: { promise: Promise<ModelProvidersCatalogData>; controller: AbortController };
  /** Client the loader fetched from; null when it ran disconnected. */
  client: ApplicationContext["gateway"]["snapshot"]["client"];
  /** Concrete agent whose credential store populated the auth snapshot. */
  agentId: string | null;
  selectionIntentRevision: number;
  /** An explicit connection entry from a saved setup link. */
  connect?: boolean;
  /** First-run setup scopes credentials to the application's agent, not Settings'. */
  firstRun?: boolean;
  provider?: string;
  pluginId?: string;
};

export function modelProvidersFirstRun(search: string): boolean {
  return ["1", "explicit"].includes(new URLSearchParams(search).get("firstRun") ?? "");
}

async function loadModelProvidersRouteData(
  context: Pick<
    ApplicationContext,
    "gateway" | "agents" | "agentSelection" | "settingsAgentSelection"
  >,
  options: RouteLoaderOptions,
): Promise<ModelProvidersRouteData> {
  const search = new URLSearchParams(options.location.search);
  const connect = search.get("connect") === "1";
  const provider = search.get("provider")?.trim() ?? "";
  const pluginId = connect ? search.get("plugin")?.trim() || undefined : undefined;
  const firstRun = modelProvidersFirstRun(options.location.search);
  // Both Settings and first-run consume local setup. Warm its module alongside the independent
  // credential read; the page’s lazy boundary owns load failures and never holds remote actions.
  void import("../model-setup/model-setup-page.tsx").catch(() => undefined);
  const gateway = context.gateway;
  const gatewaySnapshot = gateway.snapshot;
  const selection = firstRun ? context.agentSelection : context.settingsAgentSelection;
  const selectionIntentRevision = selection.intentRevision;
  const owner = {
    gateway,
    gatewaySnapshot,
    selectionIntentRevision,
    connect,
    firstRun,
    provider,
    ...(pluginId ? { pluginId } : {}),
  };
  let agentId = selection.state.selectedId;
  const { EMPTY_MODEL_PROVIDERS_DATA, startModelProvidersData } = await import("./load.ts");
  const client = gatewaySnapshot.phase === "connected" ? gatewaySnapshot.client : null;
  // Both awaits can outlive the route or its Gateway/agent owner. Metadata-only
  // snapshot publications preserve the client and hello, so remain valid.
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
      await context.agents.ensureList();
      // The selection owner validates pending cold-link intent against the roster.
      agentId = selection.state.selectedId;
    }
    if (agentId && isCurrent()) {
      const controller = new AbortController();
      const read = startModelProvidersData(client, {
        agentId,
        signal: AbortSignal.any([options.signal, controller.signal]),
      });
      return {
        ...owner,
        data: { ...EMPTY_MODEL_PROVIDERS_DATA, ...(await read.auth) },
        catalog: { promise: read.catalog, controller },
        client,
        agentId,
      };
    }
  }
  return {
    ...owner,
    data: EMPTY_MODEL_PROVIDERS_DATA,
    client: null,
    agentId,
  };
}

export const page = defineSolidPage<
  "model-providers",
  Parameters<typeof loadModelProvidersRouteData>[0],
  ModelProvidersRouteData
>(
  "model-providers",
  () => import("./model-providers-page.tsx").then((module) => module.ModelProvidersPage),
  {
    loaderDeps: (_context, location) => location.search,
    loader: loadModelProvidersRouteData,
  },
);
