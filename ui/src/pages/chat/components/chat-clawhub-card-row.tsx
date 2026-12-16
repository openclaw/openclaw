import type { Element } from "solid-js";

/** Keep the loading and hydrated install cards on the same accessible surface. */
export function ChatClawHubCardRow(props: { id: string; busy: boolean; children: Element }) {
  return (
    <div
      class="card row chat-clawhub-card"
      data-clawhub-id={props.id}
      aria-busy={props.busy ? "true" : "false"}
      onFocusIn={(event) => {
        // Browsers may leave a partly visible button clipped on Tab. Bring the
        // entire focused control into view in the rare locally scrolling row.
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
