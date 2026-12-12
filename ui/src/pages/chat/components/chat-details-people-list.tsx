import { createMemo, createSignal, For, Show } from "solid-js";
import { personActivityLink } from "../../../components/person-activity-link.ts";
import { Icon } from "../../../components/solid/icon.tsx";
import { sessionParticipantIdentityKey } from "../../../lib/chat/sender-label.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import { createLayoutMeasurement } from "../../../lib/reactive/layout-measurement.ts";
import { PeopleAvatar, uniquePeople, type ChatDetailsPeopleProps } from "./chat-details-people.tsx";

export function ChatDetailsPeople(props: ChatDetailsPeopleProps) {
  const people = createMemo(() => uniquePeople(props.people));
  const [all, setAll] = createSignal(false);
  const hidden = () => (props.messageCounts ? Math.max(0, people().length - 3) : 0);
  const visible = () => (hidden() && !all() ? people().slice(0, 3) : people());
  const ownerKey = () => props.ownerIdentity && sessionParticipantIdentityKey(props.ownerIdentity);
  return (
    <>
      <ul class="chat-details-people">
        <For each={visible()} keyed={(person) => sessionParticipantIdentityKey(person.identity)}>
          {(person) => {
            const name = () => person().label || person().identity.id;
            const isOwner = () => sessionParticipantIdentityKey(person().identity) === ownerKey();
            const messages = () => {
              const count =
                person().identity.type === "profile"
                  ? props.messageCounts?.get(person().identity.id)
                  : undefined;
              return count === undefined
                ? undefined
                : count === 1
                  ? t("chat.sessionDetails.oneMessage")
                  : t("chat.sessionDetails.messageCount", { count: String(count) });
            };
            const target = () =>
              person().identity.type === "profile"
                ? personActivityLink(person().identity.id, props.personActivity, name())
                : null;
            const content = () => (
              <>
                <span class="chat-details-people__avatar" aria-hidden="true">
                  <PeopleAvatar person={person()} />
                </span>
                <PeopleName name={name()} />
                <Show when={messages()}>
                  {(text) => (
                    <span
                      class="chat-details-people__messages"
                      title={t("chat.sessionDetails.recordedMessages")}
                    >
                      {text()}
                    </span>
                  )}
                </Show>
                <Show when={isOwner() && !messages()}>
                  {" "}
                  <span class="chat-details-people__role">{t("chat.sessionDetails.owner")}</span>
                </Show>
              </>
            );
            return (
              <li class="chat-details-people__person">
                <Show
                  when={target()}
                  fallback={<span class="chat-details-people__row">{content()}</span>}
                >
                  {(link) => (
                    <a
                      class="chat-details-people__row"
                      aria-label={[name(), isOwner() && t("chat.sessionDetails.owner"), messages()]
                        .filter(Boolean)
                        .join(" ")}
                      aria-description={
                        messages() ? t("chat.sessionDetails.recordedMessages") : undefined
                      }
                      href={link().href}
                      onClick={(event) => link().open(event)}
                    >
                      {content()}
                    </a>
                  )}
                </Show>
              </li>
            );
          }}
        </For>
      </ul>
      <Show when={hidden() > 0}>
        <button
          type="button"
          class="chat-details__more chat-details-people__more"
          aria-expanded={all() ? "true" : "false"}
          onClick={() => setAll(!all())}
        >
          <Icon name={all() ? "chevronUp" : "chevronDown"} />
          {all()
            ? t("chat.sessionDetails.showLess")
            : t("chat.sessionDetails.showMore", { count: String(hidden()) })}
        </button>
      </Show>
    </>
  );
}

function PeopleName(props: { name: string }) {
  let viewport!: HTMLSpanElement;
  let text!: HTMLSpanElement;
  const measure = () => {
    const overflowing = viewport.clientWidth > 0 && text.scrollWidth > viewport.clientWidth;
    return () => {
      viewport.toggleAttribute("data-overflow", overflowing);
      // Only clipped names need a tooltip; the full name remains accessible in the row.
      if (overflowing) {
        viewport.title = text.textContent ?? "";
      } else {
        viewport.removeAttribute("title");
      }
    };
  };
  createLayoutMeasurement(() => props.name, measure, { targets: () => [viewport, text] });
  return (
    <span ref={(element) => (viewport = element)} class="chat-details-people__name">
      <span ref={(element) => (text = element)}>{props.name}</span>
    </span>
  );
}
