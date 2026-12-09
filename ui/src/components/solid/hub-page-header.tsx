import type { JSX } from "@solidjs/web";
import { createSignal, onSettled, Show } from "solid-js";
import { subtitleForRoute, titleForRoute, type NavigationRouteId } from "../../app-navigation.ts";
import { ShellLayoutBoundary } from "../../app/shell-layout-traits-solid.tsx";
import { registerRouteSubtitlesEnglish } from "../../i18n/locales/en-route-subtitles.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { createMediaQuerySource } from "../../lib/reactive/platform.ts";
import { HubTabs } from "./hub-tabs.tsx";
import { LearnMoreLink } from "./settings-ui.tsx";

registerRouteSubtitlesEnglish();

const COMPACT_HEADER_QUERY = "(max-width: 640px)";

export type HubPageHeaderTabs<T extends NavigationRouteId> = {
  id: string;
  items: readonly { value: T; label: JSX.Element }[];
  ariaLabel: string;
  panelId: string;
  class?: string;
  tabsFirstOnCompact?: boolean;
  onSelect: (tab: T) => void;
};

/** Shared header for built-in pages: route title, subtitle, docs link, optional route tabs and actions. */
export type HubPageHeaderProps<T extends NavigationRouteId> = {
  active: T;
  /** Replaces the route title or subtitle when page state changes the heading, such as a filter. */
  title?: JSX.Element;
  subtitle?: JSX.Element;
  docsUrl?: string;
  tabs?: HubPageHeaderTabs<T>;
  /** Span the full content column for pages whose body is not width-capped. */
  wide?: boolean;
  class?: string;
  actions?: JSX.Element;
};

export function HubPageHeader<T extends NavigationRouteId>(props: HubPageHeaderProps<T>) {
  const compact = props.tabs?.tabsFirstOnCompact
    ? createMediaQuerySource(COMPACT_HEADER_QUERY)
    : undefined;
  const [tabsFirst, setTabsFirst] = createSignal(compact?.read() ?? false);
  let header!: HTMLElement;
  if (compact) {
    onSettled(() =>
      compact.subscribe((matches) => {
        const doc = header.ownerDocument;
        const focused = doc.activeElement;
        setTabsFirst(matches);
        if (focused instanceof HTMLElement && header.contains(focused)) {
          onSettled(() => {
            if (focused.isConnected && doc.activeElement === doc.body) {
              focused.focus({ preventScroll: true });
            }
          });
        }
      }),
    );
  }
  const title = (
    <div class="hub-page-header__title">
      <h1 class="page-title">{props.title ?? titleForRoute(props.active, t)}</h1>
      <div class="page-subtitle">
        {props.subtitle ?? subtitleForRoute(props.active, t)}
        <Show when={props.docsUrl}>
          {(url) => (
            <>
              {" "}
              <LearnMoreLink url={url()} />
            </>
          )}
        </Show>
      </div>
    </div>
  );
  const tabs = (
    <Show when={props.tabs}>
      {(tabs) => (
        <div class="hub-page-header__tabs">
          <HubTabs<T>
            id={tabs().id}
            active={props.active}
            tabs={tabs().items}
            ariaLabel={tabs().ariaLabel}
            panelId={tabs().panelId}
            class={tabs().class}
            onSelect={(tab) => tabs().onSelect(tab)}
          />
        </div>
      )}
    </Show>
  );
  return (
    <ShellLayoutBoundary traits={{ hubHeader: true }}>
      <section
        ref={header}
        class={[
          "content-header content-header--stacked content-header--settings content-header--page hub-page-header hub-page-header--stacked",
          { "hub-page-header--untabbed": !props.tabs, "hub-page-header--wide": props.wide },
          props.class,
        ]}
      >
        {tabsFirst() ? [tabs, title] : [title, tabs]}
        <div class="hub-page-header__actions">{props.actions}</div>
      </section>
    </ShellLayoutBoundary>
  );
}
