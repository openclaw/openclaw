import type { ApplicationContext } from "../../../app/context-types.ts";
import type { HumanMention } from "../../../lib/chat/chat-types.ts";
import { readHumanMentions } from "../../../lib/chat/human-mentions.ts";
import { readComposerSkillReferences } from "../../../lib/chat/skill-references.ts";
import type { MentionAgentSource } from "./chat-composer-mention-menu-state.ts";
import { composerAgentExtension, hasAgentReferences } from "./composer-editor-agents.tsx";
import {
  mountMentionComposerEditor,
  type ComposerMentionSnapshot,
} from "./composer-editor-mentions.tsx";
import { composerPluginExtension } from "./composer-editor-plugins.tsx";
import { composerSessionExtension, sessionLinkDecorations } from "./composer-editor-sessions.ts";
import { composerSkillExtension } from "./composer-editor-skills.ts";

export function mountReferenceComposerEditor(
  input: HTMLTextAreaElement,
  mentions: () => readonly HumanMention[],
  application?: ApplicationContext,
  nativeHistory?: ComposerMentionSnapshot,
  avatarUrls?: ReadonlyMap<string, string>,
  forTransfer = false,
  editingValue?: string,
  previousInput?: ComposerMentionSnapshot,
  agentSource?: () => MentionAgentSource | undefined,
) {
  const people = readHumanMentions(input.value, mentions()) ?? [];
  const editingAt = editingValue === input.value ? input.selectionStart : undefined;
  const current = agentSource?.();
  const agentChips =
    current !== undefined &&
    hasAgentReferences(
      input.value,
      current.agents,
      current.selfAgentId,
      current.pluginIds,
      editingAt,
    );
  if (
    !forTransfer &&
    !people.length &&
    !readComposerSkillReferences(input.value, editingAt).length &&
    !agentChips &&
    !sessionLinkDecorations(input.value, application?.basePath ?? "")?.size
  ) {
    return undefined;
  }
  // A leading `@id` the agent layer chips (and sends as an agent span) stays the agent's.
  const claimedByAgent = (id: string) => {
    const roster = agentSource?.();
    return Boolean(
      roster && hasAgentReferences(`@${id} `, roster.agents, roster.selfAgentId, roster.pluginIds),
    );
  };
  return mountMentionComposerEditor(
    input,
    mentions,
    application,
    forTransfer
      ? undefined
      : nativeHistory?.value === input.value && !people.length
        ? previousInput
        : nativeHistory,
    avatarUrls,
    [
      composerSkillExtension(input),
      composerSessionExtension(input, application?.basePath ?? ""),
      composerPluginExtension(input, { application, claimedByAgent }),
      ...(agentSource
        ? [
            composerAgentExtension(input, {
              application,
              roster: () => agentSource()?.agents,
              selfAgentId: () => agentSource()?.selfAgentId,
              pluginIds: () => agentSource()?.pluginIds,
              subscribe: application
                ? (listener) => application.agents.subscribe(listener)
                : undefined,
            }),
          ]
        : []),
    ],
  );
}
