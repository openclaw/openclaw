import type { ApplicationContext } from "../../../app/context-types.ts";
import type { HumanMention } from "../../../lib/chat/chat-types.ts";
import { readHumanMentions } from "../../../lib/chat/human-mentions.ts";
import type { MentionAgentSource } from "./chat-composer-mention-menu-state.ts";
import {
  mountMentionComposerEditor,
  type ComposerMentionSnapshot,
} from "./composer-editor-mentions.tsx";
import { composerSessionExtension, sessionLinkDecorations } from "./composer-editor-sessions.ts";
import { composerAgentExtension, hasAgentReferences } from "./composer-editor-agents.tsx";
import { composerSkillExtension, readComposerSkillChips } from "./composer-editor-skills.ts";

export function mountReferenceComposerEditor(
  input: HTMLTextAreaElement,
  mentions: () => readonly HumanMention[],
  application?: ApplicationContext,
  nativeHistory?: ComposerMentionSnapshot,
  avatarUrls?: ReadonlyMap<string, string>,
  reason?: "transfer" | "completion",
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
    !reason &&
    !people.length &&
    !readComposerSkillChips(input.value, editingAt).length &&
    !agentChips &&
    !sessionLinkDecorations(input.value, application?.basePath ?? "")?.size
  ) {
    return undefined;
  }
  return mountMentionComposerEditor(
    input,
    mentions,
    application,
    reason === "transfer"
      ? undefined
      : nativeHistory?.value === input.value && !people.length
        ? previousInput
        : nativeHistory,
    avatarUrls,
    [
      composerSkillExtension(input),
      composerSessionExtension(input, application?.basePath ?? ""),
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
