import { createMemo, createStore, onSettled, Show } from "solid-js";
import { templateCatalogPackageNameFromPath, pathForRoute } from "../../app-route-paths.ts";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { SettingsPage } from "../../components/solid/settings-ui.tsx";
import { useApplication } from "../../lib/reactive/context.ts";
import { projectRuntimeConfig } from "../../lib/reactive/domain-capabilities.ts";
import { useGatewayPage } from "../../lib/reactive/gateway-page.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { TemplatesCatalogDialog } from "../agents-home/templates-catalog-dialog.tsx";
import {
  TemplateOverviewReturn,
  type TemplateOverviewHandoff,
  type TemplatesExploreSelection,
} from "../agents-home/templates-explore.tsx";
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
  const runtimeConfig = projectRuntimeConfig(context.runtimeConfig);
  const available = createMemo(() => isTemplatesAvailable(runtimeConfig.read().state));
  // The catalog's sole runtime-config input is Templates availability. Retire its handoff
  // on opt-out, not when bootstrap preferences refresh with the same availability.
  const overviewReturn = createMemo<TemplateOverviewHandoff | null>(() =>
    available() ? {} : null,
  );
  // Keep filters while a detail replaces Explore, but never carry them to another Gateway identity.
  const [selection, setSelection] = createStore<TemplatesExploreSelection>({
    query: "",
    category: "",
  });
  const explore = {
    selection,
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
            <TemplateOverviewReturn value={overviewReturn()}>
              <Show when={source()} keyed fallback={<TemplatesCatalogDialog explore={explore} />}>
                {(selectedSource) => (
                  <TemplatesCatalogDialog
                    initialPackageName={selectedSource.packageName}
                    initialVersion={selectedSource.version}
                    onClose={() =>
                      context.navigate("templates", {
                        pathname: pathForRoute("templates", context.basePath),
                      })
                    }
                  />
                )}
              </Show>
            </TemplateOverviewReturn>
          }
        >
          {(target) => <TemplateDraftOpening target={target} />}
        </Show>
      </Show>
    </Show>
  );
}
