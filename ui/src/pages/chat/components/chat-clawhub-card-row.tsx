import type { Element } from "solid-js";

export function ChatClawHubCardRow(props: { id: string; busy: boolean; children: Element }) {
  return (
    <div
      class="card row chat-clawhub-card"
      data-clawhub-id={props.id}
      aria-busy={props.busy ? "true" : "false"}
      onFocusIn={(event) => {
        if (
          event.target instanceof HTMLElement &&
          event.currentTarget.scrollWidth > event.currentTarget.clientWidth
        ) {
          event.target.scrollIntoView({
            block: "nearest",
            inline: "nearest",
            behavior: "instant",
          });
        }
      }}
    >
      {props.children}
    </div>
  );
}
