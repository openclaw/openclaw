import { Show } from "solid-js";
import { detectTextDirection, RTL_CHAR_REGEX } from "../../lib/text-direction.ts";

const graphemes = new Intl.Segmenter();

export function MiddleTruncated(props: { head: string; tail: string; class?: string }) {
  const text = () => props.head + props.tail;
  const breakable = () =>
    Array.from(graphemes.segment(text().replace(/\s/gu, "\u00a0")), (part) => part.segment).join(
      "\u00ad",
    );
  return (
    <Show
      when={RTL_CHAR_REGEX.test(text())}
      fallback={
        <span
          class={["plugin-metadata__middle", props.class]}
          dir="ltr"
          title={text()}
          data-text={breakable()}
          style={{ "hyphenate-character": `"${CSS.escape(`…${props.tail}`)}"` }}
        >
          <span class="sr-only">{text()}</span>
        </span>
      }
    >
      <span
        class={["plugin-metadata__middle", props.class]}
        dir="auto"
        role="group"
        aria-label={text()}
        title={text()}
      >
        <span class="text-ellipsis" aria-hidden="true">
          {props.head}
        </span>
        <span aria-hidden="true">{props.tail}</span>
      </span>
    </Show>
  );
}

export function splitTail(value: string, segments = 1): { head: string; tail: string } {
  let cut = value.length - 1;
  for (let index = 0; index < segments && cut > 0; index++) {
    cut = value.lastIndexOf("/", cut - 1);
  }
  return cut > 0
    ? { head: value.slice(0, cut + 1), tail: value.slice(cut + 1) }
    : { head: "", tail: value };
}

export function splitEnd(value: string, length = 12): { head: string; tail: string } {
  const cut = graphemes.segment(value).containing(Math.max(0, value.length - length))?.index ?? 0;
  const tail = value.slice(cut);
  return detectTextDirection(value) === "rtl" || RTL_CHAR_REGEX.test(tail)
    ? { head: value, tail: "" }
    : { head: value.slice(0, cut), tail };
}
