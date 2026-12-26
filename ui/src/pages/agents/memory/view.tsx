import type { JSX } from "@solidjs/web";
import { createSignal, Show } from "solid-js";
import { Icon } from "../../../components/solid/icon.tsx";
import { SearchField } from "../../../components/solid/search-field.tsx";
import {
  type SettingIdentifier,
  SettingsRow,
  SettingsSection,
} from "../../../components/solid/settings-ui.tsx";
import { registerMemoryWikiPanelEnglish } from "../../../i18n/locales/en-memory-wiki-panel.ts";
import { registerSettingsEnglish } from "../../../i18n/locales/en-settings.ts";
import "../../../styles/memory-wiki-panel.css";
import { t } from "../../../lib/reactive/i18n.ts";
import { WikiEmpty, MemoryWikiPanelRead } from "./view-shared.tsx";
import type { MemoryWikiPanelProps } from "./view-types.ts";
import { ImportedInsightsContent, WikiPreviewOverlay, WikiOverviewContent } from "./view-wiki.tsx";
import type { MemoryWikiPanelReviewPanel } from "./wiki-resources.ts";

function ReviewRow(props: {
  setting: SettingIdentifier;
  owner: MemoryWikiPanelProps;
  panel: MemoryWikiPanelReviewPanel;
  title: string;
  description: string;
  count?: number;
  children?: JSX.Element;
}) {
  const open = () => props.owner.viewState.openReviewPanel === props.panel;
  const panelId = () => `memory-review-${props.panel}`;
  return (
    <>
      <button
        type="button"
        id={props.setting}
        class="settings-row settings-row--nav memory-review__row"
        aria-expanded={open() ? "true" : "false"}
        aria-controls={panelId()}
        onClick={() => {
          const next = open() ? null : props.panel;
          props.owner.onViewStateChange((draft) => {
            draft.openReviewPanel = next;
          });
        }}
      >
        <span class="settings-row__text">
          <span class="settings-row__title">{props.title}</span>
          <span class="settings-row__desc">{props.description}</span>
        </span>
        <span class="settings-row__control">
          <Show when={props.count}>
            <span class="settings-row__value">{props.count}</span>
          </Show>
          <span class="settings-row__chevron">
            <Icon name="chevronRight" />
          </span>
        </span>
      </button>
      <Show when={open()}>
        <div id={panelId()} class="memory-review__panel">
          {props.children}
        </div>
      </Show>
    </>
  );
}

function MemoryWikiPanelReview(props: MemoryWikiPanelProps) {
  return (
    <SettingsSection title={t("memoryWikiPanel.wiki.wikiTab")}>
      <Show
        when={props.memoryWikiEnabled}
        fallback={
          <SettingsRow
            info
            title={t("memoryWikiPanel.wiki.unavailable")}
            description={
              <>
                {t("memoryWikiPanel.wiki.unavailablePluginPrefix")} <code>memory-wiki</code>{" "}
                {t("memoryWikiPanel.wiki.unavailablePluginSuffix")}{" "}
                {t("memoryWikiPanel.wiki.enablePrefix")}{" "}
                <code>plugins.entries.memory-wiki.enabled = true</code>
                {t("memoryWikiPanel.wiki.enableSuffix")}
              </>
            }
            control={
              <button
                class="btn btn--sm"
                disabled={props.configOpening || !props.access.canOpenConfig}
                aria-busy={props.configOpening ? "true" : undefined}
                onClick={() => void props.onOpenConfig()}
              >
                {t(props.configOpening ? "common.loading" : "memoryWikiPanel.wiki.openConfig")}
              </button>
            }
          />
        }
      >
        <ReviewRow
          setting="agentsPage.memoryWikiPanelInsights"
          owner={props}
          panel="insights"
          title={t("memoryWikiPanel.wiki.insightsTab")}
          description={t("memoryWikiPanel.wiki.insightsExplainer")}
        >
          <MemoryWikiPanelRead
            on={[
              props.selectedAgentId,
              props.wikiImportInsights === null && props.wikiImportInsightsLoading,
            ]}
            errorClass="memory-wiki__error"
            onRetry={props.onRefreshImports}
            fallback={<WikiEmpty message={t("memoryWikiPanel.wiki.loadingInsights")} />}
          >
            <ImportedInsightsContent owner={props} data={props.readImports()} />
          </MemoryWikiPanelRead>
        </ReviewRow>
        <ReviewRow
          setting="agentsPage.memoryWikiPanelWiki"
          owner={props}
          panel="wiki"
          title={t("memoryWikiPanel.wiki.wikiTab")}
          description={t(
            props.onOpenKnowledge
              ? "memoryWikiPanel.wiki.knowledgeExplainer"
              : "memoryWikiPanel.wiki.wikiExplainer",
          )}
        >
          <Show when={props.onOpenKnowledge}>
            {(open) => {
              const [query, setQuery] = createSignal("");
              return (
                <form
                  class="row memory-review__search"
                  role="search"
                  aria-label={t("memoryWikiPanel.wiki.searchKnowledge")}
                  onSubmit={(event) => {
                    event.preventDefault();
                    const value = new FormData(event.currentTarget).get("query");
                    if (typeof value === "string" && value.trim()) {
                      open()(value.trim());
                    }
                  }}
                >
                  <SearchField
                    class="memory-review__query"
                    label={t("memoryWikiPanel.wiki.searchKnowledge")}
                    query={query()}
                    inputProps={{ name: "query", required: true, maxlength: 200 }}
                    onQueryChange={setQuery}
                  />
                  <button class="btn btn--sm" type="submit">
                    {t("common.search")}
                  </button>
                  <button class="btn btn--subtle btn--sm" type="button" onClick={() => open()()}>
                    {t("memoryWikiPanel.wiki.browseKnowledge")}
                  </button>
                </form>
              );
            }}
          </Show>
          <MemoryWikiPanelRead
            on={[props.selectedAgentId, props.wikiOverview === null && props.wikiOverviewLoading]}
            errorClass="memory-wiki__error"
            onRetry={props.onRefreshWikiOverview}
            fallback={<WikiEmpty message={t("memoryWikiPanel.wiki.loadingWiki")} />}
          >
            <WikiOverviewContent owner={props} data={props.readOverview()} />
          </MemoryWikiPanelRead>
        </ReviewRow>
      </Show>
    </SettingsSection>
  );
}

registerSettingsEnglish();
registerMemoryWikiPanelEnglish();

export function renderMemoryWikiPanel(props: MemoryWikiPanelProps) {
  return (
    <div class="settings-page memory-wiki-page">
      <MemoryWikiPanelReview {...props} />
      <WikiPreviewOverlay {...props} />
    </div>
  );
}
