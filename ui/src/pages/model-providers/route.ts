import type { RouteLoaderOptions } from "@openclaw/uirouter";
import { defineSolidPage } from "../../app-route-types.tsx";
import type { ApplicationContext } from "../../app/context.ts";
import type { ModelProvidersData, ModelProvidersCatalogData } from "./load.ts";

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
  if (firstRun) {
    void import("../model-setup/model-setup-page.tsx").catch(() => undefined);
  }
  const coldAgentId = search.get("agent")?.trim() ?? "";
  // A cold link (for example from a chat sign-in handoff) names the agent whose
  // provider connection it targets; apply it to the settings selection before
  // loading so credentials load/save against that agent, not a stale one. The
  // selection owner validates the id against the configured roster. First-run
  // setup keeps the application's agent.
  if (coldAgentId) {
    context.settingsAgentSelection.set(coldAgentId);
  }
  const gateway = context.gateway;
  const gatewaySnapshot = gateway.snapshot;
  const selection = firstRun ? context.agentSelection : context.settingsAgentSelection;
  const selectionIntentRevision = selection.intentRevision;
  const connectProfile = connect ? search.get("connectProfile") : null;
  let agentId = selection.state.selectedId;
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
  const { EMPTY_MODEL_PROVIDERS_DATA, startModelProvidersData } = await import("./load.ts");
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
      await context.agents.ensureList();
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
