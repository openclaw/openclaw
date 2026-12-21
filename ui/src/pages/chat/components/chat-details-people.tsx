import { createMemo, createUniqueId, For, onSettled, Show } from "solid-js";
import type {
  SessionParticipant,
  SessionParticipantIdentity,
} from "../../../../../packages/gateway-protocol/src/schema/session-participant.js";
import type { PersonActivityRouting } from "../../../components/person-activity-link.ts";
import { Icon } from "../../../components/solid/icon.tsx";
import { Popover, type PopoverHandle } from "../../../components/solid/popover.tsx";
import { ParticipantAvatar } from "../../../components/solid/viewer-facepile.tsx";
import { registerChatDetailsEnglish } from "../../../i18n/locales/en-chat-details.ts";
import { registerChatSessionEnglish } from "../../../i18n/locales/en-chat-session.ts";
import { sessionParticipantIdentityKey } from "../../../lib/chat/sender-label.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import type { ChatSessionToolGrantRow } from "./chat-session-tool-grants-data.ts";
import "./chat-details-people.css";

registerEnglishCatalog(registerChatSessionEnglish);
registerEnglishCatalog(registerChatDetailsEnglish);

type ChatDetailsPeopleFacts = {
  people: readonly SessionParticipant[];
  partial?: boolean;
};

export type ChatDetailsPeopleProps = ChatDetailsPeopleFacts & {
  ownerIdentity?: SessionParticipantIdentity;
  personActivity?: PersonActivityRouting;
  toolGrants?: ReadonlyMap<string, readonly ChatSessionToolGrantRow[]>;
  revokeToolGrantDisabledReason?: string;
  onRevokeToolGrant?: (identityId: string, tool: string) => void;
  onClearToolGrants?: (identityId: string, tools: readonly string[]) => Promise<boolean>;
};

type ChatDetailsPeopleSummaryProps = ChatDetailsPeopleFacts & {
  expanded: boolean;
};

export function uniquePeople(people: readonly SessionParticipant[]): SessionParticipant[] {
  const identities = new Set<string>();
  return people.filter(({ identity }) => {
    const key = sessionParticipantIdentityKey(identity);
    if (identities.has(key)) {
      return false;
    }
    identities.add(key);
    return true;
  });
}

export function PeopleAvatar(props: { person: SessionParticipant }) {
  return (
    <ParticipantAvatar
      user={{
        id: props.person.identity.id,
        identity: props.person.identity,
        name: props.person.label || props.person.identity.id,
        avatarUrl: props.person.avatarUrl,
        watchedSessions: [],
      }}
      markAsViewer={false}
    />
  );
}

export function ChatDetailsPeopleSummary(props: ChatDetailsPeopleSummaryProps) {
  const people = createMemo(() => uniquePeople(props.people));
  const preview = () => people().slice(0, people().length > 3 ? 2 : 3);
  const remaining = () => people().length - preview().length;
  return (
    <span class="chat-details-people__summary">
      <Show when={!props.partial}>
        <span class="sr-only">
          {t("chat.sessionDetails.peopleCount", { count: String(people().length) })}
        </span>
      </Show>
      <Show when={!props.expanded}>
        <span class="chat-details-people__preview" aria-hidden="true">
          <For each={preview()} keyed={(person) => sessionParticipantIdentityKey(person.identity)}>
            {(person) => (
              <span
                class="chat-details-people__preview-avatar"
                title={person().label || person().identity.id}
              >
                <PeopleAvatar person={person()} />
              </span>
            )}
          </For>
          <Show when={remaining() > 0}>
            <span class="chat-details-people__overflow">+{remaining()}</span>
          </Show>
        </span>
      </Show>
    </span>
  );
}

export function ParticipantMessagePreview(props: {
  rows: readonly { person: SessionParticipant; messages: number }[];
}) {
  const id = createUniqueId();
  const total = () => props.rows.reduce((sum, row) => sum + row.messages, 0);
  const label = () => t("chat.sessionDetails.userMessages", { count: String(total()) });
  let anchor!: HTMLButtonElement;
  let card: PopoverHandle | undefined;
  let timer: number | undefined;
  let pinned = false;
  const cancel = () => window.clearTimeout(timer);
  onSettled(() => cancel);
  const leave = () => {
    cancel();
    if (!pinned) {
      timer = window.setTimeout(() => card?.hide(), 180);
    }
  };
  return (
    <>
      <button
        ref={(node) => {
          anchor = node;
        }}
        type="button"
        class="chat-details-people__messages"
        aria-label={label()}
        aria-controls={id}
        aria-expanded="false"
        aria-haspopup="dialog"
        onPointerEnter={(event) => {
          cancel();
          if (event.pointerType === "mouse") {
            timer = window.setTimeout(() => card?.show(), 150);
          }
        }}
        onPointerLeave={leave}
        onBlur={leave}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          cancel();
          if (pinned) {
            card?.hide();
          } else {
            card?.show();
            pinned = true;
          }
        }}
      >
        <Icon name="messageSquare" />
        {total()}
      </button>
      <Popover
        id={id}
        anchor={anchor}
        label={label()}
        placement="bottom-end"
        ref={(handle) => {
          card = handle;
        }}
        lazy="while-open"
        class="participant-message-preview"
        onOpenChange={(open) => {
          if (!open) {
            cancel();
            pinned = false;
          }
        }}
      >
        <div
          onPointerEnter={cancel}
          onPointerLeave={leave}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}
        >
          <strong>{label()}</strong>
          <ul class="chat-details-people">
            <For each={props.rows} keyed={(row) => row.person.identity.id}>
              {(row) => (
                <li class="chat-details-people__row">
                  <span class="chat-details-people__avatar" aria-hidden="true">
                    <PeopleAvatar person={row().person} />
                  </span>
                  <span class="chat-details-people__name">
                    {row().person.label || row().person.identity.id}
                  </span>
                  <span class="chat-details-people__role">
                    {row().messages === 1
                      ? t("chat.sessionDetails.oneMessage")
                      : t("chat.sessionDetails.messageCount", { count: String(row().messages) })}
                  </span>
                </li>
              )}
            </For>
          </ul>
        </div>
      </Popover>
    </>
  );
}
