import type { JSX } from "@solidjs/web";
import { createSignal, createUniqueId, onSettled } from "solid-js";
import { Icon } from "../../components/solid/icon.tsx";
import { registerPluginManagementEnglish } from "../../i18n/locales/en-plugin-management.ts";
import { handleNavigationClick } from "../../lib/navigation-click.ts";
import { t, registerEnglishCatalog } from "../../lib/reactive/i18n.ts";
import { createResizeObserver } from "../../lib/reactive/observers.ts";

registerEnglishCatalog(registerPluginManagementEnglish);

export function renderPluginDetailBreadcrumb(props: {
  name: string;
  backHref: string;
  backLabel: string;
  onBack: () => void;
}): JSX.Element {
  return (
    <nav class="plugins-settings-breadcrumb" aria-label={t("pluginsPage.breadcrumb")}>
      <a
        class="plugins-settings-breadcrumb__parent"
        href={props.backHref}
        onClick={(event: MouseEvent) => handleNavigationClick(event, () => props.onBack())}
      >
        {props.backLabel}
      </a>
      <span class="plugins-settings-breadcrumb__chevron" aria-hidden="true">
        {<Icon name="chevronRight" />}
      </span>
      <span class="plugins-settings-breadcrumb__current" aria-current="page">
        {props.name}
      </span>
    </nav>
  );
}

export function PluginReadmeWell(props: {
  children: JSX.Element;
  expanded?: boolean;
  alwaysExpandable?: boolean;
  onToggle?: (expanded: boolean) => void;
}): JSX.Element {
  let body!: HTMLDivElement;
  let well!: HTMLDivElement;
  const [toggled, setExpanded] = createSignal<boolean>();
  const expanded = () => toggled() ?? Boolean(props.expanded);
  const [overflows, setOverflows] = createSignal(false);
  const bodyId = `plugin-readme-${createUniqueId()}`;
  createResizeObserver(
    () => [body],
    () => {
      const limit = Number.parseFloat(
        getComputedStyle(well).getPropertyValue("--plugin-readme-clamp"),
      );
      setOverflows(body.scrollHeight > limit + 24);
    },
  );
  return (
    <div
      ref={(element) => (well = element)}
      class={["plugin-catalog-detail__readme-well", { "is-clamped": overflows() && !expanded() }]}
    >
      <div
        id={bodyId}
        ref={(element) => (body = element)}
        class="plugin-catalog-detail__readme-body"
      >
        {props.children}
      </div>
      <button
        type="button"
        class="plugin-catalog-detail__readme-toggle"
        hidden={!expanded() && !overflows() && !props.alwaysExpandable}
        aria-expanded={expanded() ? "true" : "false"}
        aria-controls={bodyId}
        onClick={() => {
          const next = !expanded();
          setExpanded(next);
          props.onToggle?.(next);
        }}
      >
        {t(expanded() ? "chat.messages.showLess" : "chat.messages.showMore")}
        <Icon name={expanded() ? "chevronUp" : "chevronDown"} />
      </button>
    </div>
  );
}

export function renderPluginDetailShell(props: {
  registerHeading?: (heading: HTMLHeadingElement) => void | (() => void);
  id: string;
  name: string;
  headingContent?: JSX.Element;
  summary?: string;
  backHref: string;
  backLabel: string;
  onBack: () => void;
  titleAction?: JSX.Element;
  identity: JSX.Element | undefined;
  icon?: JSX.Element;
  readme?: JSX.Element;
  sidebar?: JSX.Element;
  recommendations?: JSX.Element;
  recoveryLayout?: boolean;
  footer?: JSX.Element;
  panel: JSX.Element;
  notices?: JSX.Element;
}): JSX.Element {
  let heading!: HTMLHeadingElement;
  onSettled(() => props.registerHeading?.(heading));
  const titleId = () => `${props.id}-title`;
  const readme = () =>
    props.readme ? (
      <section class="plugin-catalog-detail__readme-section">
        <h2 class="settings-section__heading oc-settings-section-title">
          {t("pluginsPage.detailTabs.readme")}
        </h2>
        <PluginReadmeWell>{props.readme}</PluginReadmeWell>
      </section>
    ) : undefined;
  return (
    <section
      class={[
        "plugin-catalog-detail plugin-catalog-detail--rail",
        {
          // Installed metadata can arrive after the example buttons are already visible.
          "plugin-catalog-detail--no-sidebar": !props.sidebar && !props.recoveryLayout,
        },
      ]}
      aria-labelledby={titleId()}
    >
      {renderPluginDetailBreadcrumb(props)}
      <div class="plugin-catalog-detail__hero">
        {props.icon ? (
          <div class="plugin-catalog-detail__icon" aria-hidden="true">
            {props.icon}
          </div>
        ) : undefined}
        <div
          class="plugin-catalog-detail__heading"
          style={
            props.recoveryLayout ? { "align-self": "start", contain: "inline-size" } : undefined
          }
        >
          <div class="plugin-catalog-detail__name">
            <div class="plugin-catalog-detail__title-row">
              <h1
                id={titleId()}
                title={props.recoveryLayout ? props.name : undefined}
                style={
                  props.recoveryLayout
                    ? { "white-space": "nowrap", overflow: "hidden", "text-overflow": "ellipsis" }
                    : undefined
                }
                ref={(element) => (heading = element)}
                aria-label={props.headingContent ? props.name : undefined}
              >
                {props.headingContent ?? props.name}
              </h1>
            </div>
            {props.identity}
          </div>
        </div>
        <div class="plugin-catalog-detail__actions">{props.titleAction ?? undefined}</div>
      </div>
      <div class="plugin-catalog-detail__content">
        <div class="plugin-catalog-detail__main">
          {props.recoveryLayout ? props.recommendations : undefined}
          {props.notices ? (
            <div class="plugin-catalog-detail__notices">{props.notices}</div>
          ) : undefined}
          {props.summary ? (
            <p class="plugin-catalog-detail__summary">{props.summary}</p>
          ) : undefined}
          {props.recoveryLayout ? undefined : props.recommendations}
          <section class="plugin-catalog-detail__panel">{props.panel}</section>
          {props.recoveryLayout ? undefined : readme()}
        </div>
        {props.sidebar ? (
          <aside
            class="plugin-catalog-detail__sidebar"
            style={
              props.recoveryLayout
                ? { "min-height": "clamp(13rem, 22vw, 18rem)", "align-content": "start" }
                : undefined
            }
          >
            {props.sidebar}
          </aside>
        ) : undefined}
        {props.recoveryLayout ? (
          <div
            style={{ display: "grid", "grid-column": "1", gap: "var(--space-7)", "min-width": "0" }}
          >
            {props.footer}
            {readme()}
          </div>
        ) : undefined}
      </div>
    </section>
  );
}
