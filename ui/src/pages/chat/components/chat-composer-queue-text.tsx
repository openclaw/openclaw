import { For, createMemo } from "solid-js";
import { Icon } from "../../../components/solid/icon.tsx";
import { PersonReferenceLabel } from "../../../components/solid/person-reference-label.tsx";
import { createTextOverflow } from "../../../components/solid/text-overflow.ts";
import type { HumanMention } from "../../../lib/chat/chat-types.ts";
import type { SlashCommandDef } from "../../../lib/chat/commands.ts";
import {
  readComposerSkillReferences,
  type ComposerSkillReference,
} from "../../../lib/chat/skill-references.ts";
import "../../../styles/chat/person-reference.css";
import "../../../styles/chat/composer-skill-reference.css";

export function QueueMessageText(props: {
  raw: string;
  text: string;
  mentions?: readonly HumanMention[];
  commands: readonly SlashCommandDef[];
}) {
  const parts = createMemo(() => {
    const raw = props.raw;
    const ranges = [
      ...(props.mentions ?? []),
      ...readComposerSkillReferences(raw, undefined, props.commands),
    ].toSorted((left, right) => left.start - right.start);
    if (!ranges.length) {
      return [props.text];
    }
    const result: (string | HumanMention | ComposerSkillReference)[] = [];
    let cursor = raw.length - raw.trimStart().length;
    for (const range of ranges) {
      if (range.start < cursor) {
        continue;
      }
      result.push(raw.slice(cursor, range.start), range);
      cursor = range.end;
    }
    result.push(raw.slice(cursor).trimEnd());
    return result;
  });
  return (
    <span class="chat-queue__text" title={props.text} ref={createTextOverflow(parts)}>
      <For each={parts()}>
        {(part) =>
          typeof part === "string" ? (
            part
          ) : "profileId" in part ? (
            <span class="markdown-person-reference chat-queue__mention">
              <PersonReferenceLabel
                profileId={part.profileId}
                label={props.raw.slice(part.start, part.end)}
              />
            </span>
          ) : (
            <span class="chat-composer-skill">
              <Icon name="sparkles" />
              {part.label}
            </span>
          )
        }
      </For>
    </span>
  );
}
