import { lazy, Show } from "solid-js";
import type { ClawHubRecommendation } from "../../../../../src/shared/clawhub-recommendations.js";
import { pathForClawHubSkill, pathForPluginCatalogEntry } from "../../../app-route-paths.ts";
import { Icon } from "../../../components/solid/icon.tsx";
import { useApplication } from "../../../lib/reactive/context.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import { ChatClawHubCardRow } from "./chat-clawhub-card-row.tsx";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";
import "../../../styles/chat/clawhub-card.css";

export type ChatClawHubCardProps = {
  recommendation?: ClawHubRecommendation;
  agentId?: string;
  sessionKey?: string;
};

const CardBody = lazy(() => import("./chat-clawhub-card-body.tsx"), {
  export: "ChatClawHubCardBody",
});
const InstallationGroup = lazy(() => import("../../../components/plugin-dependency-group.tsx"), {
  export: "PluginDependencyGroup",
});

export function ChatClawHubCard(props: ChatClawHubCardProps) {
  const context = useApplication();
  const installations = () => {
    const card = props.recommendation;
    return card?.kind === "plugin" ? card.installations : undefined;
  };
  function openListing(install = false) {
    const card = props.recommendation;
    if (!card) {
      return;
    }
    if (card.kind === "plugin") {
      context.navigate("plugins", {
        pathname: pathForPluginCatalogEntry(card.id, context.basePath),
        search: install ? "?action=install" : "",
      });
    } else {
      const search = props.agentId ? `?${new URLSearchParams({ agent: props.agentId })}` : "";
      context.navigate("skills", {
        pathname: pathForClawHubSkill(card.id, context.basePath),
        search,
      });
    }
  }
  return (
    <openclaw-chat-clawhub-card class="chat-clawhub-install">
      <ChatLazyBoundary
        fallback={
          <Show when={props.recommendation}>
            {(card) => (
              <ChatClawHubCardRow id={card().id} busy>
                <button
                  class="row chat-clawhub-card__listing"
                  type="button"
                  onClick={() => openListing()}
                >
                  <span class="chat-clawhub-card__icon muted skeleton" aria-hidden="true" />
                  <span class="stack chat-clawhub-card__identity">
                    <span class="card-title row chat-clawhub-card__name">
                      <span class="text-ellipsis" title={card().name}>
                        {card().name}
                      </span>
                      <Show when={card().official}>
                        <span
                          class="plugin-official-badge"
                          role="img"
                          aria-label={t("pluginsPage.official")}
                          title={t("pluginsPage.official")}
                        >
                          <Icon name="badgeCheck" />
                        </span>
                      </Show>
                    </span>
                    <span class="chat-clawhub-card__status muted" aria-live="polite">
                      <span class="row chat-clawhub-card__status-skeleton">
                        <span class="btn__spinner" aria-hidden="true" />
                        <span class="text-ellipsis">{t("common.loading")}</span>
                      </span>
                    </span>
                  </span>
                </button>
              </ChatClawHubCardRow>
            )}
          </Show>
        }
      >
        <Show when={installations()} fallback={<CardBody {...props} onOpenListing={openListing} />}>
          {(references) => (
            <InstallationGroup
              group
              references={references()}
              name={props.recommendation?.name ?? ""}
              agentId={props.agentId}
              sessionKey={props.sessionKey}
            />
          )}
        </Show>
      </ChatLazyBoundary>
    </openclaw-chat-clawhub-card>
  );
}
