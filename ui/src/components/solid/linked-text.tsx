import { For } from "solid-js";
import { buildExternalLinkRel, EXTERNAL_LINK_TARGET } from "../../lib/external-link.ts";

/** Plain text whose web addresses open in a new tab. */
export function LinkedText(props: { text: string }) {
  return (
    <For each={props.text.split(/(https:\/\/\S*[^\s.,;:)])/u)}>
      {(part, index) =>
        index() % 2 ? (
          <a href={part} target={EXTERNAL_LINK_TARGET} rel={buildExternalLinkRel()}>
            {part}
          </a>
        ) : (
          part
        )
      }
    </For>
  );
}
