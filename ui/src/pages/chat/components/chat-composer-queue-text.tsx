import { For, createMemo } from "solid-js";
import { COMMAND_GLYPH_STROKE } from "../../../components/command-glyph.ts";
import { AgentReferenceLabel } from "../../../components/solid/agent-reference.tsx";
import { Icon } from "../../../components/solid/icon.tsx";
import { PersonReferenceLabel } from "../../../components/solid/person-reference-label.tsx";
import { PluginReference } from "../../../components/solid/plugin-reference.tsx";
import { createTextOverflow } from "../../../components/solid/text-overflow.ts";
import { readAgentMentionSpans, type AgentReference } from "../../../lib/chat/agent-references.ts";
import type { HumanMention } from "../../../lib/chat/chat-types.ts";
import { SLASH_COMMANDS } from "../../../lib/chat/commands.ts";
import {
  readLeadingPluginMention,
  type LeadingPluginMention,
} from "../../../lib/chat/plugin-mentions.ts";
import {
  readComposerSkillReferences,
  subscribeSlashCommands,
  type ComposerSkillReference,
} from "../../../lib/chat/skill-references.ts";
import { projectSource } from "../../../lib/reactive/projection.ts";
import "../../../styles/chat/person-reference.css";
import "../../../styles/chat/composer-skill-reference.css";

const queueSkillCatalog = projectSource(SLASH_COMMANDS, {
  read: (commands) => commands,
  subscribe: (_commands, notify) => subscribeSlashCommands(notify),
  equality: "revision",
});

export function QueueMessageText(props: {
  raw: string;
  text: string;
  mentions?: readonly HumanMention[];
  /** Spans frozen when the input was admitted; absent for inputs that mention no agent. */
  agentMentions?: readonly AgentReference[];
}) {
  const parts = createMemo(() => {
    const raw = props.raw;
    if (raw.includes("$") || /^\s*\//u.test(raw)) {
      queueSkillCatalog.revision();
    }
    const ranges = [
      ...(props.mentions ?? []),
      ...readComposerSkillReferences(raw),
      ...(readAgentMentionSpans(raw, props.agentMentions) ?? []),
      // Last, so an agent or person already owning the start keeps it (stable sort).
      ...(props.mentions?.some((mention) => mention.start === 0)
        ? []
        : [readLeadingPluginMention(raw)].filter((value) => value !== undefined)),
    ].toSorted((left, right) => left.start - right.start);
    if (!ranges.length) {
      return [props.text];
    }
    const result: (
      | string
      | HumanMention
      | ComposerSkillReference
      | AgentReference
      | LeadingPluginMention
    )[] = [];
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
          ) : "pluginId" in part ? (
            <PluginReference pluginId={part.pluginId} class="chat-queue__mention" />
          ) : "agentId" in part ? (
            <span class="markdown-agent-reference chat-queue__mention">
              <AgentReferenceLabel agentId={part.agentId} />
            </span>
          ) : "profileId" in part ? (
            <span class="markdown-person-reference chat-queue__mention">
              <PersonReferenceLabel
                profileId={part.profileId}
                label={props.raw.slice(part.start, part.end)}
              />
            </span>
          ) : (
            <span class="chat-composer-skill">
              <Icon
                name={part.icon ?? "sparkles"}
                style={{ "stroke-width": String(COMMAND_GLYPH_STROKE) }}
              />
              {part.label}
            </span>
          )
        }
      </For>
    </span>
  );
}
