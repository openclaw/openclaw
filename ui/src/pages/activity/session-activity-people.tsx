import { createMemo, For, Show } from "solid-js";
import type { SessionsListResult } from "../../api/types.ts";
import { Icon } from "../../components/solid/icon.tsx";
import { MenuHeading } from "../../components/solid/menu-heading.tsx";
import { Popover, type PopoverHandle } from "../../components/solid/popover.tsx";
import { registerActivityEnglish } from "../../i18n/locales/en-activity.ts";
import {
  presenceActivityLabel,
  presenceViewerActivity,
  presenceViewerLabel,
  presenceUserLabel,
  type PresenceViewer,
} from "../../lib/presence-users.ts";
import { registerEnglishCatalog, getLocale, t } from "../../lib/reactive/i18n.ts";
import { createMediaQuery } from "../../lib/reactive/platform.ts";
import { ACTIVITY_PHONE_QUERY, type SessionActivityFilters } from "./session-activity.ts";

registerEnglishCatalog(registerActivityEnglish);

type ActivityPerson = PresenceViewer & {
  count: number;
};

type PeopleView = {
  filters: Pick<SessionActivityFilters, "personId">;
  presentationRevision?: number;
  result?: Pick<SessionsListResult, "peopleIncomplete">;
};

export function isUnresolvedPerson(person: PresenceViewer): boolean {
  return !presenceUserLabel(person).isSharedOwner && !person.name?.trim();
}

function compactPersonLabel(person: PresenceViewer): string {
  return isUnresolvedPerson(person) && !person.id.includes("@") && person.id.length > 8
    ? `${person.id.slice(0, 8)}…`
    : presenceViewerLabel(person);
}

/** Someone with no name or picture: a raw id's first character would say nothing. */
export function UnknownPersonAvatar() {
  return (
    <span
      class="viewer-avatar viewer-avatar--overflow activity-feed__unknown-avatar"
      aria-hidden="true"
    >
      <Icon name="users" />
    </span>
  );
}

function PersonAvatar(props: {
  person: PresenceViewer | null;
  showPresence?: boolean;
  presentationRevision?: number;
}) {
  const resolvedPerson = () =>
    props.person && !isUnresolvedPerson(props.person) ? props.person : null;
  const activity = createMemo(() => {
    void props.presentationRevision;
    return props.person ? presenceViewerActivity(props.person) : "unknown";
  });
  return (
    <Show when={resolvedPerson()} fallback={<UnknownPersonAvatar />}>
      {(person) => (
        <span class="activity-feed__person-avatar">
          <openclaw-viewer-avatar
            prop:identity={{ type: "profile", id: person().id }}
            prop:user={person()}
            prop:markAsViewer={false}
            variant="footer"
          />
          {props.showPresence && (person().entries?.length ?? 0) > 0 ? (
            <span
              class="activity-feed__presence-dot"
              data-presence-activity={activity()}
              role="img"
              aria-label={(getLocale(), presenceActivityLabel(activity()))}
            />
          ) : undefined}
        </span>
      )}
    </Show>
  );
}

function PersonRow(props: {
  person: ActivityPerson | null;
  qualifier?: string;
  view: PeopleView;
  count?: number;
  onSelect: (personId: string | null) => void;
}) {
  const personId = () => props.person?.id ?? null;
  return (
    <button
      type="button"
      class="session-menu__item activity-feed__people-row"
      data-activity-person={personId() ?? ""}
      aria-pressed={props.view.filters.personId === personId() ? "true" : "false"}
      onClick={() => props.onSelect(personId())}
    >
      <PersonAvatar
        person={props.person}
        showPresence
        presentationRevision={props.view.presentationRevision}
      />
      <span class="activity-feed__people-copy">
        <span class="activity-feed__people-name">
          {props.person ? compactPersonLabel(props.person) : t("activityFeed.everyone")}
        </span>
        {props.qualifier && <span class="activity-feed__person-ref">{props.qualifier}</span>}
      </span>
      <span class="activity-feed__people-count">{props.count ?? props.person?.count}</span>
    </button>
  );
}

export function PeopleControl(props: {
  view: PeopleView;
  onPersonChange: (personId: string | null) => void;
  people: readonly ActivityPerson[];
  selectedPerson: PresenceViewer | null;
  totalSessions: number | undefined;
}) {
  let anchor!: HTMLButtonElement;
  let popover: PopoverHandle | undefined;
  const phone = createMediaQuery(ACTIVITY_PHONE_QUERY);
  const selectPerson = (personId: string | null) => {
    popover?.overlay.request(false, "return");
    props.onPersonChange(personId);
  };
  const visible = () => props.people.slice(0, 3);
  const overflow = () => props.people.length - visible().length;
  const resolved = createMemo(() => props.people.filter((person) => !isUnresolvedPerson(person)));
  const unresolved = createMemo(() => props.people.filter(isUnresolvedPerson));
  const qualifiers = createMemo(() => {
    getLocale();
    const result = new Map<string, string>();
    for (const group of Map.groupBy(props.people, (person) =>
      compactPersonLabel(person).trim().toLowerCase(),
    ).values()) {
      if (group.length < 2) {
        continue;
      }
      const ids = group.map((person) => person.id).toSorted();
      for (const [index, id] of ids.entries()) {
        // Retained IDs can be login addresses. Only show unambiguous opaque references.
        const prefix = id.slice(0, 8);
        const usePrefix =
          /^[a-f0-9]{8}[a-f0-9-]*$/iu.test(id) &&
          !ids[index - 1]?.startsWith(prefix) &&
          !ids[index + 1]?.startsWith(prefix);
        result.set(id, usePrefix ? prefix : `#${index + 1}`);
      }
    }
    return result;
  });
  const selectedQualifier = () => props.selectedPerson && qualifiers().get(props.selectedPerson.id);
  return (
    <div class="activity-feed__people-control">
      <button
        ref={(node) => {
          anchor = node;
        }}
        id="activity-feed-people-trigger"
        type="button"
        class={[
          "btn btn--sm activity-feed__people-trigger",
          { active: phone() && Boolean(props.selectedPerson) },
        ]}
        aria-label={
          props.selectedPerson
            ? [
                t("activityFeed.peopleButtonLabel"),
                compactPersonLabel(props.selectedPerson),
                selectedQualifier(),
              ]
                .filter(Boolean)
                .join(" · ")
            : t("activityFeed.peopleButtonLabel")
        }
        aria-haspopup="dialog"
        aria-controls="activity-feed-people-popover"
        aria-expanded="false"
        onClick={() => popover?.overlay.request(!popover.overlay.open)}
      >
        {phone() ? (
          <Icon name="users" />
        ) : props.selectedPerson ? (
          <>
            <PersonAvatar
              person={props.selectedPerson}
              presentationRevision={props.view.presentationRevision}
            />
            <span class="activity-feed__selected-person">
              {compactPersonLabel(props.selectedPerson)}
            </span>
            {selectedQualifier() && (
              <span class="activity-feed__person-ref">{selectedQualifier()}</span>
            )}
          </>
        ) : (
          <span class="activity-feed__facepile" aria-hidden="true">
            <For
              each={visible()}
              keyed={(person) => person.id}
              fallback={
                <span class="viewer-avatar viewer-avatar--overflow activity-feed__unknown-avatar">
                  <Icon name="users" />
                </span>
              }
            >
              {(person) => (
                <PersonAvatar
                  person={person()}
                  presentationRevision={props.view.presentationRevision}
                />
              )}
            </For>
            {overflow() > 0 ? (
              <span class="viewer-avatar viewer-avatar--overflow">+{overflow()}</span>
            ) : undefined}
          </span>
        )}
      </button>
      {props.selectedPerson && !phone() ? (
        <button
          type="button"
          class="btn btn--sm activity-feed__people-clear"
          aria-label={t("activityFeed.clearPersonFilter")}
          onClick={() => props.onPersonChange(null)}
        >
          <Icon name="x" />
        </button>
      ) : undefined}
      <Popover
        id="activity-feed-people-popover"
        ref={(handle) => {
          popover = handle;
        }}
        anchor={anchor}
        label={t("activityFeed.peopleButtonLabel")}
        class="activity-feed__people-popover"
        placement="bottom-end"
        onOpenChange={(open) => {
          if (open) {
            popover?.overlay.surface.focus({ preventScroll: true });
          }
        }}
      >
        <div class="activity-feed__people-panel">
          <PersonRow
            person={null}
            view={props.view}
            count={props.totalSessions}
            onSelect={selectPerson}
          />
          <For each={resolved()} keyed={(person) => person.id}>
            {(person) => (
              <PersonRow
                person={person()}
                qualifier={qualifiers().get(person().id)}
                view={props.view}
                onSelect={selectPerson}
              />
            )}
          </For>
          {unresolved().length > 0 ? (
            <>
              <div class="session-menu__separator" role="separator" />
              <MenuHeading label={t("activityFeed.unresolvedIdentities")} />
              <div data-activity-unresolved>
                <For each={unresolved()} keyed={(person) => person.id}>
                  {(person) => (
                    <PersonRow
                      person={person()}
                      qualifier={qualifiers().get(person().id)}
                      view={props.view}
                      onSelect={selectPerson}
                    />
                  )}
                </For>
              </div>
            </>
          ) : undefined}
          {props.view.result?.peopleIncomplete ? (
            <p class="activity-feed__footer" role="status">
              {t("activityFeed.partialHistory")}
            </p>
          ) : undefined}
        </div>
      </Popover>
    </div>
  );
}
