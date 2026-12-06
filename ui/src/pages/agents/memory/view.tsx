import type { JSX } from "@solidjs/web";
import { Show } from "solid-js";
import { Icon } from "../../../components/solid/icon.tsx";
import {
  type SettingIdentifier,
  SettingsRow,
  SettingsSection,
} from "../../../components/solid/settings-ui.tsx";
import { registerDreamingEnglish } from "../../../i18n/locales/en-dreaming.ts";
import "../../../styles/memory-wiki.css";
import { t } from "../../../lib/reactive/i18n.ts";
import { WikiEmpty, WikiRead } from "./view-shared.tsx";
import type { WikiProps } from "./view-types.ts";
import { ImportedInsightsContent, WikiPreviewOverlay, WikiOverviewContent } from "./view-wiki.tsx";
import type { WikiReviewPanel } from "./wiki.ts";

registerDreamingEnglish();

function ReviewRow(props: {
  setting: SettingIdentifier;
  owner: WikiProps;
  panel: WikiReviewPanel;
  title: string;
  description: string;
  children?: JSX.Element;
}) {
  const open = () => props.owner.viewState.openReviewPanel === props.panel;
  const panelId = () => `dreams-review-${props.panel}`;
  return (
    <>
      <button
        type="button"
        id={props.setting}
        class="settings-row settings-row--nav dreams-review__row"
        aria-expanded={open() ? "true" : "false"}
        aria-controls={panelId()}
        onClick={() => {
          props.owner.onViewStateChange((draft) => {
            draft.openReviewPanel = open() ? null : props.panel;
          });
        }}
      >
        <span class="settings-row__text">
          <span class="settings-row__title">{props.title}</span>
          <span class="settings-row__desc">{props.description}</span>
        </span>
        <span class="settings-row__control">
          <span class="settings-row__chevron">
            <Icon name="chevronRight" />
          </span>
        </span>
      </button>
      <Show when={open()}>
        <div id={panelId()} class="dreams-review__panel">
          {props.children}
        </div>
      </Show>
    </>
  );
}

export function MemoryWiki(props: WikiProps) {
  return (
    <div class="settings-page">
      <SettingsSection title={t("dreaming.wiki.wikiTab")}>
        <Show
          when={props.memoryWikiEnabled}
          fallback={
            <SettingsRow
              info
              title={t("dreaming.wiki.unavailable")}
              description={
                <>
                  {t("dreaming.wiki.unavailablePluginPrefix")} <code>memory-wiki</code>{" "}
                  {t("dreaming.wiki.unavailablePluginSuffix")} {t("dreaming.wiki.enablePrefix")}{" "}
                  <code>plugins.entries.memory-wiki.enabled = true</code>
                  {t("dreaming.wiki.enableSuffix")}
                </>
              }
              control={
                <button
                  class="btn btn--sm"
                  disabled={props.configOpening || !props.canOpenConfig}
                  aria-busy={props.configOpening ? "true" : undefined}
                  onClick={() => void props.onOpenConfig()}
                >
                  {t(props.configOpening ? "common.loading" : "dreaming.wiki.openConfig")}
                </button>
              }
            />
          }
        >
          <ReviewRow
            setting="agentsPage.dreamingInsights"
            owner={props}
            panel="insights"
            title={t("dreaming.wiki.insightsTab")}
            description={t("dreaming.wiki.insightsExplainer")}
          >
            <WikiRead
              on={[
                props.selectedAgentId,
                props.wikiImportInsights === null && props.wikiImportInsightsLoading,
              ]}
              errorClass="dreams-diary__error"
              fallback={<WikiEmpty message={t("dreaming.wiki.loadingInsights")} />}
            >
              <ImportedInsightsContent owner={props} data={props.readImports()} />
            </WikiRead>
          </ReviewRow>
          <ReviewRow
            setting="agentsPage.dreamingWiki"
            owner={props}
            panel="wiki"
            title={t("dreaming.wiki.wikiTab")}
            description={t(
              props.onOpenKnowledge
                ? "dreaming.wiki.knowledgeExplainer"
                : "dreaming.wiki.wikiExplainer",
            )}
          >
            <Show when={props.onOpenKnowledge}>
              {(open) => (
                <form
                  class="row dreams-review__search"
                  role="search"
                  aria-label={t("dreaming.wiki.searchKnowledge")}
                  onSubmit={(event) => {
                    event.preventDefault();
                    const query = new FormData(event.currentTarget).get("query");
                    if (typeof query === "string" && query.trim()) {
                      open()(query.trim());
                    }
                  }}
                >
                  <input
                    class="settings-input"
                    type="search"
                    name="query"
                    required
                    maxlength={200}
                    aria-label={t("dreaming.wiki.searchKnowledge")}
                    placeholder={t("dreaming.wiki.searchKnowledge")}
                  />
                  <button class="btn btn--sm" type="submit">
                    {t("common.search")}
                  </button>
                  <button class="btn btn--subtle btn--sm" type="button" onClick={() => open()()}>
                    {t("dreaming.wiki.browseKnowledge")}
                  </button>
                </form>
              )}
            </Show>
            <WikiRead
              on={[props.selectedAgentId, props.wikiOverview === null && props.wikiOverviewLoading]}
              errorClass="dreams-diary__error"
              fallback={<WikiEmpty message={t("dreaming.wiki.loadingWiki")} />}
            >
              <WikiOverviewContent owner={props} data={props.readOverview()} />
            </WikiRead>
          </ReviewRow>
        </Show>
      </SettingsSection>
      <WikiPreviewOverlay {...props} />
    </div>
  );
}
