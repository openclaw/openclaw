import type { JSX } from "@solidjs/web";
import {
  createUniqueId,
  Errored,
  For,
  Loading,
  Show,
  createMemo,
  createSignal,
  onSettled,
} from "solid-js";
import {
  normalizeSessionIconValue,
  SESSION_ICON_SVG_DATA_URL_PREFIX,
} from "../../../packages/gateway-protocol/src/session-agent-status.ts";
import type { ControlUiAction } from "../../../src/plugin-sdk/control-ui.js";
import { isIconName, type IconName } from "../components/icon-data.ts";
import type { SidebarMenus } from "../components/sidebar-menus.tsx";
import { Icon } from "../components/solid/icon.tsx";
import { Menu } from "../components/solid/menu.tsx";
import { PluginSvgIcon } from "../components/solid/plugin-svg-icon.tsx";
import { i18n } from "../i18n/lib/translate.ts";
import { formatUiError } from "../lib/format-error.ts";
import { handleNavigationClick } from "../lib/navigation-click.ts";
import { useApplication } from "../lib/reactive/context.ts";
import { projectSource } from "../lib/reactive/projection.ts";
import { findUiSessionRow } from "../lib/sessions/route-navigation.ts";
import { defineSolidBridge, type SolidBridgeElement } from "../lib/solid-bridge.ts";
import {
  runControlUiPluginAction,
  type BindComposerActionMenu,
  type ControlUiComposerDraft,
} from "./control-ui-actions.ts";
import type { ControlUiRegistration } from "./control-ui-capability.ts";
import { observeSolidBridgeProperties } from "./control-ui-properties.ts";
import { PluginContribution } from "./control-ui-view.solid.tsx";
import { navigationDestination, navigationItemCurrent } from "./navigation-sections.ts";

type ContributionsProps = {
  kind: "navigation" | "session-header" | "composer" | "composer-toolbar" | "header" | "message";
  messageId: string | undefined;
  sessionKey: string;
  agentId: string | undefined;
  navigationKey: string;
  navigationChildren: boolean;
  navigationSection: boolean;
  navigationMenus: SidebarMenus | undefined;
  presented: boolean;
  composer: ControlUiComposerDraft | undefined;
  composerToolbar: boolean;
  bindActionMenu: BindComposerActionMenu | undefined;
};
export type ContributionsElement = SolidBridgeElement<ContributionsProps>;

function PluginContributionsContent(props: ContributionsProps, host: ContributionsElement) {
  const context = useApplication();
  const [actionRead, setActionRead] = createSignal<{ promise: Promise<void> } | null>(null);
  let lifetime = new AbortController();
  const [lifetimeRevision, setLifetimeRevision] = createSignal(0, { ownedWrite: true });
  const actionLifetimes = new Map<
    AbortSignal,
    { entry: ControlUiRegistration<ControlUiAction>; abort: AbortController }
  >();
  const currentSession = () =>
    context ? findUiSessionRow(context, host.sessionKey, host.agentId) : undefined;
  const retireAction = (signal: AbortSignal) => {
    const action = actionLifetimes.get(signal);
    actionLifetimes.delete(signal);
    action?.abort.abort();
  };
  const resolveAction = (entry: ControlUiRegistration<ControlUiAction>) => {
    const session = currentSession();
    try {
      return entry.value.resolve?.({
        sessionKey: host.sessionKey,
        agentId: host.agentId ?? session?.agentId,
        session: session ? structuredClone(session) : undefined,
        ...(host.kind === "message" ? { messageId: host.messageId } : {}),
        draft: host.composer?.draft,
      });
    } catch (error) {
      retireAction(entry.signal);
      context?.plugins.reportError(entry.pluginId, error);
      return { hidden: true };
    }
  };
  const retireHiddenActions = () => {
    for (const [signal, { entry }] of actionLifetimes) {
      if (signal.aborted || resolveAction(entry)?.hidden) {
        retireAction(signal);
      }
    }
  };
  observeSolidBridgeProperties(host, ["sessionKey", "messageId", "agentId", "presented"], () => {
    lifetime.abort();
    actionLifetimes.clear();
    lifetime = new AbortController();
    setLifetimeRevision((value) => value + 1);
  });
  const source = createMemo(() =>
    projectSource(
      { context, kind: props.kind },
      {
        read: (binding) => binding.context?.plugins,
        subscribe: ({ context: current, kind }, notify) => {
          const changed = () => {
            retireHiddenActions();
            notify();
          };
          const sources = [
            current?.plugins,
            ...(kind === "navigation" ? [current?.router] : []),
            ...(kind === "message" ||
            kind === "header" ||
            kind === "composer" ||
            kind === "composer-toolbar"
              ? [current?.sessions]
              : []),
          ];
          const stops = sources.map((owner) => owner?.subscribe(changed));
          return () => stops.forEach((stop) => stop?.());
        },
        equality: "revision",
      },
    ),
  );
  onSettled(() => () => {
    lifetime.abort();
    actionLifetimes.clear();
  });
  const navigation = createMemo(() => {
    const registrations = source().read()?.registrations("navigation") ?? [];
    return registrations.map((entry) => Object.assign(navigationDestination(entry), { entry }));
  });
  type Navigation = ReturnType<typeof navigation>[number];
  const isActive = (item: Navigation) =>
    navigationItemCurrent(
      navigation(),
      item,
      window.location,
      !props.navigationChildren && props.navigationSection,
    );
  const emojiIcon = (entry: Navigation["entry"]) => {
    const icon = entry.value.icon;
    const appearance = icon && !isIconName(icon) ? normalizeSessionIconValue(icon) : null;
    return appearance?.startsWith(SESSION_ICON_SVG_DATA_URL_PREFIX) ? null : appearance;
  };
  const navigationArtwork = (entry: Navigation["entry"], fallback?: string) =>
    isIconName(entry.value.icon) || isIconName(fallback) ? undefined : entry.navigationIcon;
  function NavigationLink(link: { item: Navigation; child?: boolean; fallbackIcon?: string }) {
    const active = createMemo(() => isActive(link.item));
    const iconName = () => {
      const own = link.item.icon;
      return isIconName(own) ? own : actionIcon(link.fallbackIcon);
    };
    const menu: JSX.EventHandler<HTMLAnchorElement, MouseEvent | KeyboardEvent> = (event) => {
      if (!link.item.entry.value.actions?.length) {
        return;
      }
      if (
        event instanceof KeyboardEvent &&
        event.key !== "ContextMenu" &&
        !(event.shiftKey && event.key === "F10")
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      const trigger = event.currentTarget;
      const rect = trigger.getBoundingClientRect();
      props.navigationMenus?.openPluginNavigationMenu(
        link.item.entry,
        event instanceof MouseEvent ? event.clientX : rect.left,
        event instanceof MouseEvent ? event.clientY : rect.bottom,
        trigger,
      );
    };
    return (
      <a
        class={["nav-item", { "nav-item--child": link.child, "nav-item--active": active() }]}
        href={link.item.href}
        aria-current={active() ? "page" : undefined}
        aria-label={link.item.label}
        aria-haspopup={link.item.entry.value.actions?.length ? "menu" : undefined}
        onContextMenu={menu}
        onKeyDown={menu}
        onClick={(event) =>
          handleNavigationClick(event, () => {
            link.item.entry.host.navigation.openPage(link.item.entry.value.page);
          })
        }
      >
        <span class="nav-item__icon" aria-hidden="true">
          <Show
            when={emojiIcon(link.item.entry)}
            fallback={
              <PluginSvgIcon
                icon={iconName()}
                iconSvg={navigationArtwork(link.item.entry, link.fallbackIcon)}
                size={16}
                filled={active()}
              />
            }
          >
            {(icon) => <span class="session-glyph__emoji">{icon()}</span>}
          </Show>
        </span>
        <span class="nav-item__text">{link.item.label}</span>
      </a>
    );
  }
  const placement = () => (props.kind === "composer-toolbar" ? "composer" : props.kind);
  const actions = createMemo(() => {
    const runtime = source().read();
    lifetimeRevision();
    return (
      runtime
        ?.registrations("actions")
        .filter(
          (entry) =>
            entry.value.placement === placement() &&
            (props.kind !== "composer" || !entry.value.icon || !props.composerToolbar) &&
            (props.kind !== "composer-toolbar" || Boolean(entry.value.icon)),
        )
        .flatMap((entry) => {
          const state = resolveAction(entry);
          if (state?.hidden) {
            retireAction(entry.signal);
            return [];
          }
          let action = actionLifetimes.get(entry.signal);
          const attach = !action;
          if (!action) {
            action = { entry, abort: new AbortController() };
            actionLifetimes.set(entry.signal, action);
          }
          const current = {
            entry,
            state,
            signal: AbortSignal.any([lifetime.signal, entry.signal, action.abort.signal]),
          };
          if (attach && entry.value.placement === "composer" && entry.value.attach) {
            queueMicrotask(() => invokeAction(current, "attach"));
          }
          return [current];
        }) ?? []
    );
  });
  type Action = ReturnType<typeof actions>[number];
  const runningTask = (action: Action) => {
    const card = host.composer?.tasks()?.card;
    return card?.kind === "working" && card.actionKey === action.entry.key;
  };
  const actionLabel = (action: Action) => action.state?.label ?? action.entry.value.label;
  function invokeAction(current: Action, phase: "attach"): undefined;
  function invokeAction(current: Action, phase: "run"): Promise<void> | undefined;
  function invokeAction(current: Action, phase: "run" | "attach") {
    const runtime = context?.plugins;
    if (
      !runtime ||
      current.signal.aborted ||
      !host.presented ||
      !host.isConnected ||
      (phase === "attach" && !host.composer)
    ) {
      return undefined;
    }
    const work = runControlUiPluginAction({
      runtime,
      phase,
      messageId: host.messageId,
      id: current.entry.key,
      placement: current.entry.value.placement,
      sessionKey: host.sessionKey,
      agentId: host.agentId,
      session: currentSession(),
      composer: host.composer,
      signal: current.signal,
      isCurrent: () => host.isConnected && host.presented,
      retry: () => {
        const next = actions().find((action) => action.entry.key === current.entry.key);
        if (next) {
          runAction(next);
        }
      },
    });
    if (phase === "attach") {
      void work.catch((error: unknown) => {
        if (!current.signal.aborted) {
          runtime.reportError(current.entry.pluginId, error);
        }
      });
      return undefined;
    }
    return work;
  }
  const runAction = (current: Action) => {
    if (runningTask(current)) {
      host.composer?.tasks()?.cancel();
      return;
    }
    const work = invokeAction(current, "run");
    if (!work) {
      return;
    }
    const promise = work.catch((error: unknown) => {
      if (current.signal.aborted) {
        return;
      }
      if (
        props.kind === "composer-toolbar" &&
        host.composer?.tasks()?.report(actionLabel(current), formatUiError(error))
      ) {
        return;
      }
      throw error;
    });
    void promise.catch(() => setActionRead({ promise }));
    setActionRead({ promise });
  };
  const accessories = (kind: "session-header") => (
    <For
      each={source()
        .read()
        ?.registrations("accessories")
        .filter((entry) => entry.value.placement === kind)}
      keyed={(entry) => entry.signal}
    >
      {(entry) => (
        <PluginContribution
          kind="accessories"
          contributionKey={entry().key}
          props={{ sessionKey: props.sessionKey, agentId: props.agentId }}
          presented={props.presented}
        />
      )}
    </For>
  );
  return (
    <Show
      when={props.kind === "navigation"}
      fallback={
        <Show
          when={props.kind === "session-header"}
          fallback={
            <>
              <For each={actionRead() ? [actionRead()!] : []}>
                {(read) => (
                  <Errored fallback={(error) => <span role="alert">{formatUiError(error())}</span>}>
                    <Loading>
                      <ActionCompletion promise={read.promise} />
                    </Loading>
                  </Errored>
                )}
              </For>
              <Show when={props.kind === "message" && actions().length > 0}>
                <Show
                  when={actions().length === 1}
                  fallback={
                    <Menu
                      id={`message-actions-${createUniqueId()}`}
                      label={i18n.t("pluginUi.messageActions")}
                      triggerClass="chat-footer-btn"
                      triggerAttributes={{ style: { height: "24px", "vertical-align": "top" } }}
                      trigger={<Icon name="moreHorizontal" />}
                      placement="bottom-start"
                      lazy="while-open"
                      items={actions().map((action) => ({
                        id: action.entry.key,
                        label: actionLabel(action),
                        disabled: action.state?.disabled,
                        icon: <Icon name={actionIcon(action.entry.value.icon)} />,
                      }))}
                      onSelect={(item) => {
                        const action = actions().find(
                          (candidate) => candidate.entry.key === item.id,
                        );
                        if (action) {
                          runAction(action);
                        }
                      }}
                    />
                  }
                >
                  <openclaw-tooltip prop:content={actionLabel(actions()[0]!)} prop:describe={false}>
                    <button
                      class="chat-footer-btn"
                      type="button"
                      aria-label={actionLabel(actions()[0]!)}
                      disabled={actions()[0]!.state?.disabled ?? false}
                      onClick={() => runAction(actions()[0]!)}
                    >
                      <Icon name={actionIcon(actions()[0]!.entry.value.icon)} />
                    </button>
                  </openclaw-tooltip>
                </Show>
              </Show>
              <For
                each={props.bindActionMenu || props.kind === "message" ? [] : actions()}
                keyed={(action) => action.entry.signal}
              >
                {(action) => (
                  <Show
                    when={props.kind === "composer-toolbar"}
                    fallback={
                      <button
                        class="btn btn--sm"
                        type="button"
                        disabled={action().state?.disabled ?? false}
                        onClick={() => runAction(action())}
                      >
                        {actionLabel(action())}
                      </button>
                    }
                  >
                    <openclaw-tooltip prop:content={actionLabel(action())}>
                      <button
                        class="agent-chat__input-btn agent-chat__composer-action"
                        type="button"
                        aria-label={actionLabel(action())}
                        aria-pressed={runningTask(action()) ? "true" : "false"}
                        disabled={action().state?.disabled ?? false}
                        onClick={() => runAction(action())}
                      >
                        <Icon
                          name={
                            runningTask(action()) ? "square" : actionIcon(action().entry.value.icon)
                          }
                        />
                      </button>
                    </openclaw-tooltip>
                  </Show>
                )}
              </For>
              <Show when={props.bindActionMenu} keyed>
                {(bind) => {
                  const menuActions = createMemo(() =>
                    actions().map((action) => ({
                      key: action.entry.key,
                      pluginId: action.entry.pluginId,
                      pluginName: action.entry.pluginName ?? action.entry.pluginId,
                      label: actionLabel(action),
                      icon: actionIcon(action.entry.value.icon),
                      disabled: action.state?.disabled ?? false,
                      running: runningTask(action),
                      run: () => runAction(action),
                    })),
                  );
                  onSettled(() => bind(menuActions));
                  return null;
                }}
              </Show>
            </>
          }
        >
          {accessories("session-header")}
        </Show>
      }
    >
      <For
        each={navigation().filter(({ entry }) => entry.key === props.navigationKey)}
        keyed={(item) => item.entry.key}
      >
        {(parent) => {
          const children = () =>
            navigation()
              .filter((item) => item.parentKey === parent().key && item.key !== parent().key)
              .toSorted(
                (a, b) =>
                  (a.entry.value.order ?? 0) - (b.entry.value.order ?? 0) ||
                  a.label.localeCompare(b.label),
              );
          return (
            <Show
              when={
                props.navigationChildren &&
                children().length > 0 &&
                (isActive(parent()) || children().some(isActive))
              }
              fallback={<NavigationLink item={parent()} />}
            >
              <div class="nav-item-group">
                <NavigationLink item={parent()} />
                <ul class="nav-item__children">
                  <For each={children()} keyed={(item) => item.entry.key}>
                    {(child) => (
                      <li>
                        <NavigationLink item={child()} child fallbackIcon={parent().icon} />
                      </li>
                    )}
                  </For>
                </ul>
              </div>
            </Show>
          );
        }}
      </For>
    </Show>
  );
}

function actionIcon(icon: string | undefined): IconName {
  return isIconName(icon) ? icon : "plug";
}

function ActionCompletion(props: { promise: Promise<void> }) {
  const completion = createMemo(() => props.promise.then(() => null));
  return <>{completion()}</>;
}

defineSolidBridge<ContributionsProps>("openclaw-plugin-contributions", PluginContributionsContent, {
  properties: {
    kind: { default: "navigation", attribute: false },
    messageId: { default: undefined, attribute: false },
    sessionKey: { default: "", attribute: false },
    agentId: { default: undefined, attribute: false },
    navigationKey: { default: "", attribute: false },
    navigationChildren: { default: true, type: Boolean },
    navigationSection: { default: false, type: Boolean },
    navigationMenus: { default: undefined, attribute: false },
    presented: { default: true, type: Boolean },
    composer: { default: undefined, attribute: false },
    composerToolbar: { default: true, type: Boolean },
    bindActionMenu: { default: undefined, attribute: false },
  },
});

declare global {
  interface HTMLElementTagNameMap {
    "openclaw-plugin-contributions": ContributionsElement;
  }
}
