import type { JSX } from "@solidjs/web";
import { createMemo, Errored, isPending, latest, Loading } from "solid-js";
import { pathForRoute } from "../../app-route-paths.ts";
import { Icon } from "../../components/solid/icon.tsx";
import { PanelErrorState } from "../../components/solid/lazy-view-error.tsx";
import { handleNavigationClick } from "../../lib/navigation-click.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { isPendingRouteTarget, isTarget } from "./catalog-target.ts";
import type { NewSessionRouteData } from "./location.ts";

export type CatalogBarProps = {
  data?: NewSessionRouteData;
  retrying: boolean;
  retryRead?: Promise<void>;
  onRetry: () => void;
  groupPending?: boolean;
  agentSelect: JSX.Element;
  placeSelect: JSX.Element;
  ref?: (elements: () => readonly HTMLElement[]) => void;
};

export function CatalogUnavailable(props: { agent: string }) {
  const app = useApplication();
  return (
    <PanelErrorState
      class="session-route-not-found"
      role="status"
      title={t("newSession.catalogAgentUnavailable")}
      subtitle={t("newSession.catalogAgentUnavailableBody", {
        agent: props.agent,
      })}
      actions={
        <a
          class="btn primary"
          href={pathForRoute("new-session", app.basePath)}
          onClick={(event) => handleNavigationClick(event, () => app.navigate("new-session"))}
        >
          {t("newSession.title")}
        </a>
      }
    />
  );
}

function CatalogRetryButton(props: { retrying: boolean; onRetry: () => void }) {
  return (
    <button
      class="btn btn--sm"
      type="button"
      disabled={props.retrying}
      onClick={() => props.onRetry()}
    >
      {props.retrying ? t("common.loading") : t("lazyView.retry")}
    </button>
  );
}

export function CatalogBar(props: CatalogBarProps) {
  const completion = createMemo(() => ({ promise: props.retryRead }), {
    equals: (previous, next) => previous.promise === next.promise,
  });
  const revalidation = createMemo(() => completion().promise?.then(() => null));
  let runtime: HTMLSpanElement | undefined;
  let unavailable: HTMLSpanElement | undefined;
  return (
    <div
      class="new-session-page__triggers"
      ref={() =>
        props.ref?.(() =>
          [runtime, unavailable].filter(
            (element): element is HTMLSpanElement => element?.isConnected === true,
          ),
        )
      }
    >
      {isTarget(props.data) ? (
        <span
          ref={(element) => {
            runtime = element;
          }}
          class="new-session-page__trigger new-session-page__runtime"
          title={
            props.data?.startTerminal && props.data.catalogLabel
              ? t("newSession.nativeTerminalHintTooltip")
              : t("newSession.catalogUnavailable")
          }
        >
          <span class="new-session-page__target-icon" aria-hidden="true">
            <Icon name="terminal" />
          </span>
          <span class="new-session-page__trigger-label">
            {props.data?.catalogLabel || props.data?.catalogId || ""}
          </span>
        </span>
      ) : (
        props.agentSelect
      )}
      {props.placeSelect}
      {isPendingRouteTarget(props.data) || props.groupPending === true ? (
        <span
          class="new-session-page__catalog-unavailable"
          ref={(element) => {
            unavailable = element;
          }}
        >
          {t("newSession.catalogUnavailable")}
          <Errored
            fallback={(_error, reset) => {
              const retry = () => {
                props.onRetry();
                reset();
              };
              return (
                <Loading fallback={<CatalogRetryButton retrying onRetry={retry} />}>
                  <CatalogRetryButton
                    retrying={isPending(revalidation) || props.retrying}
                    onRetry={retry}
                  />
                </Loading>
              );
            }}
          >
            <Loading fallback={<CatalogRetryButton retrying onRetry={props.onRetry} />}>
              {latest(revalidation)}
              <CatalogRetryButton
                retrying={isPending(revalidation) || props.retrying}
                onRetry={props.onRetry}
              />
            </Loading>
          </Errored>
        </span>
      ) : undefined}
    </div>
  );
}
