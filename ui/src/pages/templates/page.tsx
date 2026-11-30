import { createMemo, createStore, onSettled, Show } from "solid-js";
import {
  templateCatalogPackageNameFromPath,
  pathForRoute,
  pathForTemplateCatalogEntry,
} from "../../app-route-paths.ts";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { SettingsPage } from "../../components/solid/settings-ui.tsx";
import { projectAgentSelection } from "../../lib/reactive/application.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { projectRuntimeConfig } from "../../lib/reactive/domain-capabilities.ts";
import { useGatewayPage } from "../../lib/reactive/gateway-page.ts";
import { t } from "../../lib/reactive/i18n.ts";
import type { TemplateCatalogEntry } from "../agents-home/templates-catalog-client.ts";
import { TemplatesCatalogDialog } from "../agents-home/templates-catalog-dialog.tsx";
import type { TemplatesExploreSelection } from "../agents-home/templates-explore.tsx";
import { PluginDetailLoadingHero } from "../plugins/detail-loading-hero.tsx";
import { isTemplatesAvailable } from "./availability.ts";
import { templateCreatorFlow } from "./creator-flow.ts";
import { templateDraftTargetFromSearch, type TemplateDraftTarget } from "./draft-navigation.ts";
import type { TemplatesRouteData } from "./route.ts";

function TemplateDraftOpening(props: { target: TemplateDraftTarget }) {
  const context = useApplication();
  onSettled(() => {
    const flow = templateCreatorFlow(context);
    if (props.target.draftId) {
      flow.open(props.target.agentId, props.target.draftId);
    } else {
      void flow.start(props.target.agentId);
    }
  });
  return (
    <SettingsPage wide carapace>
      <p role="status">{t("templatesDraft.openingChat")}</p>
    </SettingsPage>
  );
}

function TemplatesLoading() {
  return (
    <SettingsPage wide carapace>
      <section
        class="plugin-catalog-detail plugin-catalog-detail--rail plugin-catalog-detail--loading"
        role="status"
      >
        <div class="plugin-catalog-detail__back skeleton" />
        <PluginDetailLoadingHero />
      </section>
    </SettingsPage>
  );
}

export function TemplatesPage(props: { routeData: TemplatesRouteData | undefined }) {
  const context = useApplication();
  const agent = projectAgentSelection(context.agentSelection);
  // A card supplies presentation for its next navigation, not a cached release.
  let clickedEntry:
    | ((target: { packageName: string; version?: string }) => TemplateCatalogEntry | undefined)
    | undefined;
  function openDetails(entry: TemplateCatalogEntry) {
    const scope = gateway.capture();
    const selection = context.agentSelection.state;
    clickedEntry = (target) =>
      scope &&
      gateway.epoch === scope.epoch &&
      agent.read().state === selection &&
      entry.packageName === target.packageName &&
      entry.latestVersion === target.version
        ? entry
        : undefined;
    context.navigate("templates", {
      pathname: pathForTemplateCatalogEntry(entry.packageName, context.basePath),
      search: entry.latestVersion
        ? `?${new URLSearchParams({ version: entry.latestVersion })}`
        : "",
    });
  }
  const runtimeConfig = projectRuntimeConfig(context.runtimeConfig);
  const available = () => isTemplatesAvailable(runtimeConfig.read().state);
  // Keep filters while a detail replaces Explore, but never carry them to another Gateway identity.
  const [selection, setSelection] = createStore<TemplatesExploreSelection>({
    query: "",
    category: "",
  });
  const explore = {
    selection,
    onSelect: openDetails,
    onSelectionChange: (change: Partial<TemplatesExploreSelection>) =>
      setSelection((draft) => {
        Object.assign(draft, change);
      }),
  };
  const gateway = useGatewayPage({
    getGateway: () => context.gateway,
    onIdentityChange: () => explore.onSelectionChange({ query: "", category: "" }),
  });
  // Query changes select a different draft; gateway reconnects may only resume the same one.
  const draftSearch = createMemo(() => props.routeData?.location.search ?? "");
  const draftTarget = createMemo(() => templateDraftTargetFromSearch(draftSearch()));
  const connectedDraftTarget = () => (gateway.snapshot?.client ? draftTarget() : null);
  const source = createMemo(
    () => {
      const data = props.routeData;
      const packageName = data
        ? templateCatalogPackageNameFromPath(data.location.pathname, data.basePath)
        : null;
      if (!packageName) {
        return null;
      }
      const version = new URLSearchParams(data?.location.search).get("version");
      return { packageName, ...(version ? { version } : {}) };
    },
    {
      equals: (left, right) =>
        left?.packageName === right?.packageName && left?.version === right?.version,
    },
  );

  return (
    <Show when={props.routeData && available() !== null} fallback={<TemplatesLoading />}>
      <Show
        when={available()}
        fallback={
          <SettingsPage wide carapace>
            <InlineAlert tone="warning" role="status">
              {t("templatesCatalog.disabled")}
            </InlineAlert>
          </SettingsPage>
        }
      >
        <Show
          when={connectedDraftTarget()}
          keyed
          fallback={
            <Show when={source()} keyed fallback={<TemplatesCatalogDialog explore={explore} />}>
              {(selectedSource) => {
                const clicked = clickedEntry;
                clickedEntry = undefined;
                return (
                  <TemplatesCatalogDialog
                    catalogEntry={clicked?.(selectedSource)}
                    initialPackageName={selectedSource.packageName}
                    initialVersion={selectedSource.version}
                    onClose={() =>
                      context.navigate("templates", {
                        pathname: pathForRoute("templates", context.basePath),
                      })
                    }
                  />
                );
              }}
            </Show>
          }
        >
          {(target) => <TemplateDraftOpening target={target} />}
        </Show>
      </Show>
    </Show>
  );
}
