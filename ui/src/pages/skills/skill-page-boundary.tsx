import type { JSX } from "@solidjs/web";
import { Errored, Loading, onSettled } from "solid-js";
import {
  isStaleChunkImportError,
  retryStaleChunkReloadWhenReachable,
} from "../../app/stale-chunk-reload.ts";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { formatUiError } from "../../lib/format-error.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { PluginDetailLoadingHero } from "../plugins/detail-loading-hero.tsx";

export function SkillLazyBoundary(props: {
  dismissLabel: string;
  onDismiss: () => void;
  dismissDisabled?: boolean;
  loadingFallback: JSX.Element;
  children: JSX.Element;
}) {
  let active = true;
  onSettled(() => () => {
    active = false;
  });
  return (
    <Errored
      fallback={(error, reset) => (
        <InlineAlert tone="danger" role="alert">
          {formatUiError(error())}{" "}
          <button class="btn" disabled={props.dismissDisabled} onClick={() => props.onDismiss()}>
            {props.dismissLabel}
          </button>{" "}
          <button
            class="btn"
            onClick={() =>
              isStaleChunkImportError(error())
                ? void retryStaleChunkReloadWhenReachable({ canReload: () => active })
                : reset()
            }
          >
            {t("common.retry")}
          </button>
        </InlineAlert>
      )}
    >
      <Loading fallback={props.loadingFallback}>{props.children}</Loading>
    </Errored>
  );
}

export function SkillPageBoundary(props: { onBack: () => void; children: JSX.Element }) {
  return (
    <SkillLazyBoundary
      dismissLabel={t("common.back")}
      onDismiss={() => props.onBack()}
      loadingFallback={<SkillPageLoading />}
    >
      {props.children}
    </SkillLazyBoundary>
  );
}

export function SkillPageLoading(props: { breadcrumb?: JSX.Element }) {
  return (
    <section
      class="plugin-catalog-detail plugin-catalog-detail--rail plugin-catalog-detail--loading skill-page"
      aria-busy="true"
    >
      {props.breadcrumb ?? (
        <div class="plugins-settings-breadcrumb skill-page__crumb-reserve" aria-hidden="true" />
      )}
      <PluginDetailLoadingHero />
      <span class="sr-only" role="status">
        {t("common.loading")}
      </span>
    </section>
  );
}
