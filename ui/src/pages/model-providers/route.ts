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
  const firstRun = modelProvidersFirstRun(options.location.search);
  const gateway = context.gateway;
  const selection = firstRun ? context.agentSelection : context.settingsAgentSelection;
  const source = {
    gateway,
    gatewaySnapshot: gateway.snapshot,
    selectionIntentRevision: selection.intentRevision,
    agentId: selection.state.selectedId,
    firstRun,
  };
  void import("../model-setup/model-setup-page.tsx").catch(() => undefined);
  const { loadProviderSelection } = await import("./load.ts");
  return loadProviderSelection(context.agents, selection, options, source);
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
