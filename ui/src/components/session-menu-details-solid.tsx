import { Errored, For, Loading, Show, createMemo, createSignal, latest } from "solid-js";
import { SESSION_COMMUNICATION_MODES } from "../../../packages/gateway-protocol/src/session-communication.js";
import { foldSearchCase } from "../../../src/shared/search-case.js";
import { registerSessionMenuEnglish } from "../i18n/locales/en-session-menu.ts";
import { registerSessionPeopleEnglish } from "../i18n/locales/en-session-people.ts";
import { formatUiError } from "../lib/format-error.ts";
import { t } from "../lib/reactive/i18n.ts";
import { createIntersectionObserver } from "../lib/reactive/observers.ts";
import { sessionOwnerInitials, type SessionOwnerOption } from "../lib/session-owner.ts";
import { nativeListener } from "../lib/solid-native-listener.ts";
import type {
  SessionMenuActions,
  SessionManagementActionKind,
  SessionMenuActionsState as MenuState,
} from "./session-menu-actions.ts";
import { HeaderSearch } from "./solid/header-search.tsx";
import { Icon } from "./solid/icon.tsx";
import { MenuHeading } from "./solid/menu-heading.tsx";
import type { MenuControls, MenuEntry } from "./solid/menu.tsx";
import { SessionOwnerAvatar } from "./solid/session-owner-chip.tsx";

registerSessionMenuEnglish();
registerSessionPeopleEnglish();

function AssignmentAvatar(props: { owner: SessionOwnerOption; revealed?: Set<string> }) {
  let slot!: HTMLSpanElement;
  const ownerKey = () => `${props.owner.type}:${props.owner.id}`;
  const [nearby, setNearby] = createSignal(typeof IntersectionObserver === "undefined");
  const visible = () => nearby() || Boolean(props.revealed?.has(ownerKey()));
  createIntersectionObserver(
    () => (visible() ? [] : [slot]),
    (entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        props.revealed?.add(ownerKey());
        setNearby(true);
      }
    },
    { scrollMargin: "64px 0px" },
  );
  return (
    <span class="session-menu__avatar" aria-hidden="true" ref={(element) => (slot = element)}>
      <Show
        when={visible()}
        fallback={
          <span
            class="viewer-avatar viewer-avatar--session"
            style={{ background: "var(--secondary)", color: "var(--secondary-foreground)" }}
          >
            {sessionOwnerInitials(props.owner)}
          </span>
        }
      >
        <SessionOwnerAvatar owner={props.owner} />
      </Show>
    </span>
  );
}

function isSelfOwner(
  owner: { type: string; id: string },
  self: { type: string; id: string } | undefined | null,
) {
  return self != null && owner.type === self.type && owner.id === self.id;
}

export function useSessionMenuDetails(
  actions: SessionMenuActions,
  readState: () => MenuState,
  disabled: (kind: SessionManagementActionKind) => boolean,
  controls?: MenuControls,
) {
  const ownerSnapshot = actions.ownerMenu.snapshot;
  const ownerStatus = (): MenuEntry[] => {
    const status = ownerSnapshot();
    if (!status.connected) {
      return [];
    }
    if (status.loading) {
      return [{ id: "owners-loading", label: t("common.loading"), disabled: true }];
    }
    return status.error
      ? [
          {
            kind: "content",
            id: "owners-error",
            content: (
              <div class="session-menu__info" role="alert">
                {formatUiError(status.error, t("common.failed"))}
              </div>
            ),
          },
          {
            id: "reload-owners",
            label: t("common.retry"),
            class: "session-menu__item",
            content: <span class="session-menu__text">{t("common.retry")}</span>,
          },
        ]
      : [];
  };
  const searchGeneration = createMemo(() => ownerSnapshot().searchGeneration);
  const [query, setQuery] = createSignal(() => {
    searchGeneration();
    return "";
  });
  const owners = createMemo(() => {
    const state = ownerSnapshot();
    const options = [...state.owners];
    const currentOwner = readState().currentOwner;
    const id = currentOwner?.identity?.id ?? currentOwner?.id;
    if (
      currentOwner?.type === "human" &&
      id &&
      !options.some((owner) => owner.type === "human" && owner.id === id)
    ) {
      options.push({ ...currentOwner, type: "human", id });
    }
    const terms = foldSearchCase(query().trim().toLocaleLowerCase()).normalize("NFC").split(/\s+/u);
    return options.filter((owner) =>
      terms.every((term) =>
        foldSearchCase(
          [
            owner.label,
            owner.id,
            owner.type,
            isSelfOwner(owner, state.self) ? t("sessionsView.assignToMe") : "",
          ]
            .join(" ")
            .toLocaleLowerCase(),
        )
          .normalize("NFC")
          .includes(term),
      ),
    );
  });
  const ownerSearchEntry: MenuEntry = {
    kind: "content",
    id: "owners-search",
    content: (
      <div
        class="people-menu__search"
        ref={nativeListener("click", (event) => event.stopPropagation())}
      >
        <HeaderSearch
          label={t("sessionsView.searchPeople")}
          query={query()}
          controlRef={() => controls?.ref()}
          inputProps={{ "data-search": "", "data-form-control": "" }}
          onQueryChange={setQuery}
        />
      </div>
    ),
  };
  const revealedAvatars = new Set<string>();
  const ownerOptions = createMemo(
    (): MenuEntry[] => {
      const current = readState().currentOwner;
      const options = owners();
      return [
        ownerSearchEntry,
        ...options.map((owner): MenuEntry => {
          const checked =
            owner.type === current?.type && owner.id === (current?.identity?.id ?? current?.id);
          const label = isSelfOwner(owner, ownerSnapshot().self)
            ? t("sessionsView.assignToMe")
            : (owner.label ?? owner.id);
          return {
            id: `assign-owner:${owner.type}:${encodeURIComponent(owner.id)}`,
            label,
            class: "session-menu__item",
            type: "radio",
            checked,
            disabled: actions.actionDisabled("assign-owner") || checked,
            attributes: { title: readState().actionDisabledReasons["assign-owner"] },
            icon: <AssignmentAvatar owner={owner} revealed={revealedAvatars} />,
            content: <span class="session-menu__text">{label}</span>,
            details: checked ? (
              <span class="session-menu__check" aria-hidden="true">
                <Icon name="check" />
              </span>
            ) : undefined,
          };
        }),
        ...(options.length === 0 && !ownerSnapshot().loading && !ownerSnapshot().error
          ? [
              {
                kind: "content" as const,
                id: "owners-empty",
                content: (
                  <div class="people-menu__status" role="status">
                    {t("sessionsView.noPeopleMatch")}
                  </div>
                ),
              },
            ]
          : []),
        ...ownerStatus(),
      ];
    },
    { lazy: true },
  );
  const communicationSnapshot = createMemo(() => actions.advanced.communicationState());
  const policy = () => communicationSnapshot().session.communication;
  const effective = () => communicationSnapshot().session.effectiveCommunication;
  const reason = () => readState().actionDisabledReasons["set-communication"];
  const communicationControls = (
    <div class="session-menu__communication">
      <MenuHeading
        as="h3"
        class="session-menu__communication-heading"
        label={t("sessionsView.communication.title")}
      />
      <For each={["send", "receive"] as const}>
        {(direction) => {
          const label = () =>
            t(
              direction === "send"
                ? "sessionsView.communication.send"
                : "sessionsView.communication.receive",
            );
          return (
            <div class="session-menu__communication-row" title={reason()}>
              <span class="session-menu__text">{label()}</span>
              <div class="session-menu__communication-picker" role="group" aria-label={label()}>
                <For each={SESSION_COMMUNICATION_MODES}>
                  {(mode) => {
                    const click = nativeListener("click", (event) => {
                      event.stopPropagation();
                      actions.handleSelect(`communication:${direction}:${mode}`);
                    });
                    const keydown = nativeListener("keydown", (event) => {
                      if (event.key !== "Escape" && event.key !== "Tab") {
                        event.stopPropagation();
                      }
                    });
                    return (
                      <button
                        type="button"
                        class="session-menu__communication-choice"
                        data-form-control
                        value={`communication:${direction}:${mode}`}
                        aria-pressed={effective()?.[direction] === mode ? "true" : "false"}
                        disabled={!effective() || disabled("set-communication")}
                        title={
                          reason() ??
                          (policy()?.[direction] === undefined && effective()?.[direction] === mode
                            ? t("sessionsView.communication.default")
                            : undefined)
                        }
                        ref={[controls?.ref(), click, keydown]}
                      >
                        {t(
                          mode === "always"
                            ? "sessionsView.communication.always"
                            : mode === "ask"
                              ? "sessionsView.communication.ask"
                              : "sessionsView.communication.never",
                        )}
                      </button>
                    );
                  }}
                </For>
              </div>
            </div>
          );
        }}
      </For>
    </div>
  );
  const communication = (): MenuEntry[] => [
    { kind: "content", id: "communication-controls", content: communicationControls },
    ...(policy()?.send !== undefined || policy()?.receive !== undefined
      ? [
          {
            id: "communication:reset",
            label: t("common.reset"),
            class: "session-menu__item",
            disabled: !effective() || disabled("set-communication"),
            attributes: { title: reason() ?? t("sessionsView.communication.resetDescription") },
            content: <span class="session-menu__text">{t("common.reset")}</span>,
          },
        ]
      : []),
  ];
  const ReadStatus = () => {
    return <>{(latest(actions.advanced.read), null)}</>;
  };
  const readStatus: MenuEntry = {
    id: "reload-settings",
    get label() {
      return t("common.retry");
    },
    render: (attributes) => (
      <Show when={actions.advanced.readKey()} keyed>
        <Errored
          fallback={(error) => (
            <>
              <div class="session-menu__info" role="alert">
                {formatUiError(error())}
              </div>
              <button
                {...attributes}
                class="oc-menu-item session-menu__item"
                type="button"
                value="reload-settings"
              >
                {t("common.retry")}
              </button>
            </>
          )}
        >
          <Loading fallback={null} on={actions.advanced.readKey()}>
            <ReadStatus />
          </Loading>
        </Errored>
      </Show>
    ),
  };
  return { ownerStatus, ownerOptions, communication, readStatus };
}
