import type { JSX } from "@solidjs/web";
import type { MentionInboxItem } from "../../../packages/gateway-protocol/src/index.js";
import { redactToolDetail } from "./browser-redact.ts";
import { t } from "./reactive/i18n.ts";

/** The card has one destination. URL text is colored, not a second nested link. */
function plain(text: string) {
  return text
    .split(/(\b(?:https?:\/\/|www\.)[^\s<>]+|\b(?:[a-z0-9-]+\.)+[a-z]{2,}\/[^\s<>]+)/giu)
    .map((part, index) => (index % 2 ? <span class="mention-snippet__url">{part}</span> : part));
}

function snippet(item: MentionInboxItem) {
  const text = item.excerpt ?? "";
  const redacted = redactToolDetail(text);
  if (redacted !== text) {
    return plain(redacted);
  }
  const parts: JSX.Element[] = [];
  let cursor = 0;
  for (const range of item.excerptMentions ?? []) {
    if (range.start < cursor || range.end <= range.start || range.end > text.length) {
      continue;
    }
    parts.push(plain(text.slice(cursor, range.start)));
    const label = text.slice(range.start, range.end);
    parts.push(range.own ? <mark>{label}</mark> : <strong>{label}</strong>);
    cursor = range.end;
  }
  return [...parts, ...plain(text.slice(cursor))];
}

export function MentionToastText(props: { item: MentionInboxItem }) {
  return (
    <>
      <span class="mention-heading">
        <strong>{props.item.senderLabel}</strong>{" "}
        <span>{t("attention.mentions.inSession", { session: props.item.sessionTitle })}</span>
      </span>
      {props.item.excerpt && <span class="mention-snippet">{snippet(props.item)}</span>}
    </>
  );
}
