import { Errored, For, Loading, Show, createMemo, createSignal, latest } from "solid-js";
import { SESSION_COMMUNICATION_MODES } from "../../../packages/gateway-protocol/src/session-communication.js";
import { foldSearchCase } from "../../../src/shared/search-case.js";
import { registerSessionMenuEnglish } from "../i18n/locales/en-session-menu.ts";
import { registerSessionPeopleEnglish } from "../i18n/locales/en-session-people.ts";
import { formatUiError } from "../lib/format-error.ts";
import { t } from "../lib/reactive/i18n.ts";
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
  const choices = createMemo(() => {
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
    const rows = options.map((owner) => ({
      owner,
      name: owner === state.self ? t("sessionsView.assignToMe") : (owner.label ?? owner.id),
      detail: "",
    }));
    // Resolve collisions before filtering so searching for one person keeps their qualifier.
    const groups = Map.groupBy(
      rows.filter(({ owner }) => owner.type === "human"),
      ({ name }) => foldSearchCase(name).normalize("NFC"),
    );
    for (const group of groups.values()) {
      if (group.length < 2) {
        continue;
      }
      for (const [login, matches] of Map.groupBy(group, ({ owner }) =>
        owner.githubLogin?.toLowerCase(),
      )) {
        for (const row of matches) {
          row.detail = login && matches.length === 1 ? `@${row.owner.githubLogin}` : row.owner.id;
        }
      }
    }
    return rows;
  });
  const owners = createMemo(() => {
    const terms = foldSearchCase(query().trim().toLocaleLowerCase()).normalize("NFC").split(/\s+/u);
    return choices().filter(({ owner, name, detail }) =>
      terms.every((term) =>
        foldSearchCase(
          [owner.label, owner.id, owner.type, name, detail].join(" ").toLocaleLowerCase(),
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
  const ownerOptions = (): MenuEntry[] => {
    const current = readState().currentOwner;
    const options = owners();
    return [
      ownerSearchEntry,
      ...options.map(({ owner, name, detail }): MenuEntry => {
        const checked =
          owner.type === current?.type && owner.id === (current?.identity?.id ?? current?.id);
        return {
          id: `assign-owner:${owner.type}:${encodeURIComponent(owner.id)}`,
          label: detail ? `${name} · ${detail}` : name,
          class: "session-menu__item",
          type: "radio",
          checked,
          disabled: actions.actionDisabled("assign-owner") || checked,
          attributes: { title: readState().actionDisabledReasons["assign-owner"] },
          icon: (
            <span class="session-menu__avatar" aria-hidden="true">
              <SessionOwnerAvatar owner={owner} />
            </span>
          ),
          content: (
            <span class="session-menu__text">
              {name}
              {detail && <span class="session-menu__description">{detail}</span>}
            </span>
          ),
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
  };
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
