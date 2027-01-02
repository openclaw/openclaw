import type { JSX as SolidJSX } from "@solidjs/web";
import { onSettled } from "solid-js";
import {
  bootComposerElement,
  settleBootComposer,
  snapshotBootComposerScroll,
} from "../../app/boot-composer.ts";
import { beginNativeWindowDrag } from "../../app/native-window-drag.ts";
import { t } from "../../lib/reactive/i18n.ts";

function BootComposer() {
  const textarea = bootComposerElement();
  snapshotBootComposerScroll();
  onSettled(() => {
    settleBootComposer();
    return snapshotBootComposerScroll;
  });
  return (
    <div
      class={["loading-skeleton__composer", { skeleton: !textarea }]}
      aria-hidden={textarea ? undefined : "true"}
    >
      {textarea}
    </div>
  );
}

export function LoadingSkeleton(
  props: {
    messagesOnly?: boolean;
    composer?: boolean;
    header?: boolean;
    renderContent?: () => SolidJSX.Element;
  } = {},
) {
  let skeleton: HTMLDivElement;
  onSettled(() => () => {
    skeleton.style.setProperty("--skeleton-animation", "none");
    skeleton.getAnimations({ subtree: true });
  });
  return (
    <div ref={(element) => (skeleton = element)} class="loading-skeleton">
      {!props.messagesOnly && props.header !== false ? (
        <div class="loading-skeleton__header" aria-hidden="true">
          <div class="skeleton loading-skeleton__avatar" />
          <div class="skeleton skeleton-line loading-skeleton__title" />
        </div>
      ) : null}
      <div
        class={[
          "loading-skeleton__messages",
          { "loading-skeleton__content": Boolean(props.renderContent) },
        ]}
        aria-hidden={props.renderContent ? undefined : "true"}
        onMouseDown={(event) => {
          if (props.renderContent) {
            event.stopPropagation();
          }
        }}
      >
        {props.renderContent ? (
          props.renderContent()
        ) : props.composer ? null : (
          <>
            <div class="loading-skeleton__message loading-skeleton__message--user">
              <div class="skeleton skeleton-line" />
              <div class="skeleton skeleton-line skeleton-line--medium" />
            </div>
            <div class="loading-skeleton__message">
              <div class="skeleton loading-skeleton__avatar" />
              <div class="skeleton skeleton-line" />
              <div class="skeleton skeleton-line skeleton-line--long" />
              <div class="skeleton skeleton-line skeleton-line--medium" />
            </div>
          </>
        )}
      </div>
      {!props.messagesOnly ? (
        props.composer ? (
          <BootComposer />
        ) : (
          <div class="skeleton loading-skeleton__composer" aria-hidden="true" />
        )
      ) : null}
    </div>
  );
}

export function LoadingSidebar() {
  const sidebar = document.getElementById("openclaw-status-sidebar");
  return (
    <aside class="connect-splash__sidebar status-sidebar" aria-hidden="true">
      {sidebar && Array.from(sidebar.children, (node) => node.cloneNode(true))}
    </aside>
  );
}

export function loadingRoute() {
  const basePath = document.documentElement.dataset.openclawControlUiBasePath ?? "";
  const pathname = location.pathname.slice(basePath.length) || "/";
  return /^\/new\/?$/.test(pathname)
    ? "new"
    : /^\/(?:(?:settings\/)?(?:sessions|worktrees)|systems|projects)\/?$/.test(pathname)
      ? "sessions"
      : /^\/activity\/?$/.test(pathname)
        ? "activity"
        : /^\/(?:automations|cron)\/?$/.test(pathname)
          ? "cron"
          : /^\/settings(?:\/|$)/.test(pathname)
            ? "settings"
            : /^\/chat(?:\/|$)/.test(pathname) &&
                !new URLSearchParams(location.search).has("catalog")
              ? "chat"
              : "other";
}

export function ConnectingSplash(props: {
  status?: string;
  action?: SolidJSX.Element;
  renderContent?: () => SolidJSX.Element;
}) {
  const route = loadingRoute();
  return (
    <main
      class="connect-splash connect-splash--skeleton"
      data-route={route}
      data-chat={route === "chat" ? "" : undefined}
      role="status"
      aria-live="polite"
      aria-label={props.status ?? t("common.loading")}
    >
      <div class="connect-splash__layout" onMouseDown={beginNativeWindowDrag}>
        <LoadingSidebar />
        <div class="connect-splash__main">
          <LoadingSkeleton composer={route === "chat"} renderContent={props.renderContent} />
          {props.status && !props.renderContent ? (
            <span class="connect-splash__status" onMouseDown={(event) => event.stopPropagation()}>
              <span aria-hidden="true">{props.status}</span>
              {props.action}
            </span>
          ) : null}
        </div>
      </div>
    </main>
  );
}
