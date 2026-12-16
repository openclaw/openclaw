import { Show, createMemo, onSettled } from "solid-js";
import { SessionColorDot } from "../../../components/session-color.tsx";
import { GatewayStatus } from "../../../components/solid/gateway-status.tsx";
import { Icon } from "../../../components/solid/icon.tsx";
import { AgentIdentityAvatar } from "../../../components/solid/identity-avatar.tsx";
import { Menu, type MenuItem } from "../../../components/solid/menu.tsx";
import { useScrollState } from "../../../components/solid/scroll-state.ts";
import { SessionTitlePlaceholder } from "../../../components/solid/session-title-placeholder.tsx";
import "../../../components/workspace-icon.tsx";
import { registerChatSessionEnglish } from "../../../i18n/locales/en-chat-session.ts";
import {
  clearCompositionEnd,
  isComposingKeyboardEvent,
  recordCompositionEnd,
} from "../../../lib/ime.ts";
import { connectedElementRef, elementRef } from "../../../lib/reactive/element-ref.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { isSessionTitlePending } from "../../../lib/session-display.ts";
import { nativeListener } from "../../../lib/solid-native-listener.ts";
import { usePanePresentation } from "../chat-pane-presentation.ts";
import type { ChatPaneHeaderProps } from "./chat-pane-header.types.ts";
import { ChatSessionPublicIndicator } from "./chat-session-sharing-shared.tsx";

registerEnglishCatalog(registerChatSessionEnglish);

function revealLabel(platform: string | null): string {
  if (platform === "darwin") {
    return t("chat.sessionHeader.revealFinder");
  }
  if (platform === "win32") {
    return t("chat.sessionHeader.revealFileExplorer");
  }
  return t("chat.sessionHeader.revealFileManager");
}

function CrumbSeparator(props: { merged: boolean; bind?: (element: HTMLSpanElement) => void }) {
  return (
    <span ref={props.bind} class="chat-pane__crumb-sep" aria-hidden="true">
      {props.merged ? (
        "/"
      ) : (
        <svg width="4" height="20" viewBox="0 0 4 20" fill="none">
          <path
            d="M3.3 4.7.7 15.3"
            stroke="currentColor"
            stroke-width="1.4"
            stroke-linecap="round"
          />
        </svg>
      )}
    </span>
  );
}

type IdentityProps = ChatPaneHeaderProps & { mobileHost?: boolean };

export function IdentityCrumbs(props: IdentityProps) {
  const presented = usePanePresentation(() => props.presented);
  const parentButton = connectedElementRef<HTMLButtonElement>();
  const parentSeparator = connectedElementRef<HTMLSpanElement>();
  // Retain only the occupied space for the current presentation, never the old label or action.
  const parentSpace = createMemo<{ key: string; width?: number } | undefined>((previous) => {
    const session = props.session;
    if (props.mobileHost || !session || !presented()) {
      return;
    }
    if (props.parentSession) {
      return session.sidebarRoot ? undefined : { key: session.key };
    }
    if (!session.sidebarRoot || previous?.key !== session.key) {
      return;
    }
    if (previous.width !== undefined) {
      return previous;
    }
    const button = parentButton.read()?.getBoundingClientRect();
    const separator = parentSeparator.read()?.getBoundingClientRect();
    if (!button?.width || !separator?.width) {
      return;
    }
    return {
      key: session.key,
      width: Math.max(button.right, separator.right) - Math.min(button.left, separator.left),
    };
  });
  const hasAgent = () => Boolean(props.agent) && !props.mergedChrome;
  const hasProject = () => !hasAgent() && !props.catalog && Boolean(props.workspaceLabel);
  const status = () =>
    !props.mobileHost &&
    props.mergedChrome &&
    props.gatewayStatus?.kind !== "connected" &&
    props.gatewayStatus?.kind;
  const project = (
    <Show when={hasAgent() || hasProject() || status()}>
      <div class={props.mobileHost ? "mobile-header__project" : "chat-pane__project-row"}>
        <Show
          when={hasAgent()}
          fallback={
            <>
              <Show when={hasProject()}>
                <ProjectCrumb {...props} />
              </Show>
              <Show when={status()}>
                <div class="mobile-connection-status">
                  <GatewayStatus {...props.gatewayStatus!} />
                </div>
              </Show>
            </>
          }
        >
          <AgentCrumb {...props} agent={props.agent!} />
        </Show>
      </div>
    </Show>
  );
  return (
    <div
      class={
        props.mobileHost
          ? ["mobile-header__identity", { "mobile-header__identity--title-only": !hasProject() }]
          : "chat-pane__crumbs"
      }
    >
      {!props.mobileHost && project}
      <div class={props.mobileHost ? "mobile-header__title-row" : "chat-pane__session-trail"}>
        <Show when={!props.mobileHost && (hasAgent() || hasProject())}>
          <CrumbSeparator merged={props.mergedChrome} />
        </Show>
        <Show when={parentSpace()?.width}>
          {(width) => (
            <span
              class="chat-pane__parent-space"
              aria-hidden="true"
              style={{ width: `${width()}px` }}
            />
          )}
        </Show>
        <Show when={!props.mobileHost && props.parentSession}>
          {(parent) => (
            <>
              <button
                ref={elementRef(parentButton.bind)}
                class="chat-pane__parent-session"
                type="button"
                title={parent().title}
                aria-label={t("chat.sessionHeader.openParent", { title: parent().title })}
                onClick={() => props.onOpenParentSession(parent().key)}
              >
                <span class="chat-pane__parent-session-text">{parent().title}</span>
              </button>
              <CrumbSeparator merged={props.mergedChrome} bind={elementRef(parentSeparator.bind)} />
            </>
          )}
        </Show>
        <SessionCrumb {...props} />
        <Show when={props.mobileHost && props.publicAccessIndicator}>
          {(access) => <ChatSessionPublicIndicator {...access()} mobile />}
        </Show>
      </div>
      {props.mobileHost && project}
    </div>
  );
}

export function AgentCrumb(
  props: ChatPaneHeaderProps & { agent: NonNullable<ChatPaneHeaderProps["agent"]> },
) {
  return (
    <button
      class="chat-pane__agent-identity"
      type="button"
      aria-label={t("agentChip.namedSettings", { name: props.agent.name })}
      onClick={() => props.onOpenAgentSettings?.(props.agent.id)}
    >
      <span class="chat-pane__agent-avatar" aria-hidden="true">
        <AgentIdentityAvatar agent={props.agent} />
      </span>
      <Show when={props.mergedChrome}>
        <span class="chat-pane__agent-name">{props.agent.name}</span>
      </Show>
    </button>
  );
}

function SessionTitle(props: IdentityProps) {
  const overflow = useScrollState(true, false);
  return (
    <>
      <Show when={!props.mobileHost}>
        <SessionColorDot
          value={props.catalog ? props.catalogColor : (props.sessionColor ?? props.session?.color)}
        />
      </Show>
      <span
        ref={overflow}
        class={props.mobileHost ? "mobile-header__title-text" : "chat-pane__session-title-text"}
      >
        <Show
          when={
            props.titlePending ??
            (!props.catalog && isSessionTitlePending(props.session?.key ?? "", props.session))
          }
          fallback={props.title}
        >
          <SessionTitlePlaceholder />
        </Show>
      </span>
    </>
  );
}

function SessionCrumb(props: IdentityProps) {
  return (
    <Show
      when={!props.mobileHost && props.editing}
      fallback={
        <Show
          when={
            !props.mobileHost &&
            Boolean(props.catalog || !props.session || props.renameDisabledReason)
          }
          fallback={
            <button
              class={
                props.mobileHost
                  ? "mobile-header__title"
                  : "chat-pane__session-title chat-pane__session-title-button"
              }
              type="button"
              disabled={props.mobileHost && !props.onOpenDetails}
              aria-label={
                props.mobileHost
                  ? `${props.title} — ${t("chat.details")}`
                  : t("chat.sessionHeader.renameAria", { title: props.title })
              }
              onClick={(event) =>
                props.mobileHost
                  ? props.onOpenDetails?.(event.currentTarget)
                  : props.onBeginRename()
              }
            >
              <SessionTitle {...props} />
            </button>
          }
        >
          <span class="chat-pane__session-title" title={props.renameDisabledReason ?? props.title}>
            <SessionTitle {...props} />
          </span>
        </Show>
      }
    >
      <SessionRenameInput {...props} />
    </Show>
  );
}

export function SessionRenameInput(
  props: Pick<
    ChatPaneHeaderProps,
    "renameValue" | "renameDisabledReason" | "onRenameInput" | "onCommitRename" | "onCancelRename"
  > & { class?: string; renameBusy?: boolean },
) {
  let input!: HTMLInputElement;
  onSettled(() => {
    input.focus();
    input.select();
  });
  return (
    <input
      class={["chat-pane__session-title-input", props.class]}
      value={props.renameValue}
      readonly={props.renameBusy}
      aria-busy={props.renameBusy ? "true" : undefined}
      aria-label={t("chat.sessionHeader.renameInputAria")}
      placeholder={t("chat.sessionHeader.renameInputPlaceholder")}
      onInput={(event) => props.onRenameInput(event.currentTarget.value)}
      onCompositionEnd={recordCompositionEnd}
      ref={[(element) => (input = element), nativeListener("keyup", clearCompositionEnd)]}
      onKeyDown={(event) => {
        if (isComposingKeyboardEvent(event)) {
          return;
        }
        if (event.key === "Enter") {
          event.preventDefault();
          if (!props.renameDisabledReason) {
            props.onCommitRename();
          }
        } else if (event.key === "Escape") {
          event.preventDefault();
          props.onCancelRename();
        }
      }}
      onBlur={(event) => {
        clearCompositionEnd(event);
        if (!props.renameDisabledReason) {
          props.onCommitRename();
        }
      }}
    />
  );
}

let nextWorkspaceMenuId = 0;

function ProjectCrumb(props: ChatPaneHeaderProps) {
  const overflow = useScrollState(true, false);
  const id = `chat-workspace-${++nextWorkspaceMenuId}`;
  const copied = () => props.copiedAction === "copy-path" || props.copiedAction === "copy-branch";
  const items = createMemo(() => {
    const copyActions: MenuItem[] = (
      [
        ["copy-path", "listTree", props.workspaceRoot, "chat.sessionHeader.copyPath"],
        ["copy-branch", "gitBranch", props.branch, "chat.sessionHeader.copyBranch"],
      ] as const
    ).flatMap(([action, icon, value, label]) =>
      value
        ? [
            {
              id: action,
              icon: (
                <span class="session-menu__icon" aria-hidden="true">
                  <Icon name={icon} />
                </span>
              ),
              label: t(props.copiedAction === action ? "chat.sessionHeader.copied" : label),
              details: (
                <span class="session-menu__icon" aria-hidden="true">
                  <Icon name="copy" />
                </span>
              ),
            },
          ]
        : [],
    );
    return [
      ...copyActions,
      ...(props.canReveal && props.workspaceRoot
        ? [
            {
              kind: "content" as const,
              id: "reveal-separator",
              content: <div class="session-menu__separator" role="separator" />,
            },
            {
              id: "reveal",
              icon: (
                <span class="session-menu__icon" aria-hidden="true">
                  <Icon name="folder" />
                </span>
              ),
              label: revealLabel(props.platform),
            },
          ]
        : []),
    ];
  });
  return (
    <Menu
      lazy
      id={id}
      class="chat-pane__workspace-menu"
      placement="bottom-start"
      label={t("chat.sessionHeader.workspaceAria", { workspace: props.workspaceLabel ?? "" })}
      triggerClass={`chat-pane__workspace-chip${!copied() && !props.workspaceIcon ? " chat-pane__workspace-chip--fallback-icon" : ""}`}
      items={items()}
      onSelect={(item) => {
        if (item.id === "reveal" || item.id === "copy-path" || item.id === "copy-branch") {
          props.onMenuAction(item.id);
        }
      }}
      onOpenChange={props.onMenuOpenChange}
      trigger={
        <>
          <Show when={!props.mergedChrome}>
            <Show
              when={copied()}
              fallback={
                <Show when={Boolean(props.workspaceIcon)} fallback={<Icon name="folder" />}>
                  <openclaw-workspace-icon
                    prop:routeUrl={props.workspaceIcon!.routeUrl}
                    prop:authTokens={props.workspaceIcon!.authTokens}
                    prop:authReady={props.workspaceIcon!.authReady}
                    prop:connectionId={props.workspaceIcon!.connectionId}
                  />
                </Show>
              }
            >
              <Icon name="check" />
            </Show>
          </Show>
          <span ref={overflow}>
            {copied() ? t("chat.sessionHeader.copied") : props.workspaceLabel}
          </span>
        </>
      }
    />
  );
}

declare module "@solidjs/web" {
  namespace JSX {
    interface IntrinsicElements {
      "openclaw-workspace-icon": HTMLAttributes<HTMLElement> & {
        "prop:routeUrl": string;
        "prop:authTokens": readonly string[];
        "prop:authReady": boolean;
        "prop:connectionId"?: string;
      };
    }
  }
}
