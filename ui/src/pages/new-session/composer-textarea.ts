import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { findInlineSlashCompletion, subscribeSlashCommands } from "../../lib/chat/commands.ts";
import type { HumanMentionInput } from "../../lib/chat/human-mentions.ts";
import {
  matchSlashCommandCatalogOwner,
  refreshSlashCommands,
} from "../../lib/chat/slash-command-catalog.ts";
import {
  disconnectTextareaOverflowObserver,
  observeTextareaOverflow,
  scheduleTextareaHeightAdjustment,
} from "../chat/components/chat-composer-dom.ts";
import { createComposerEmojiMenu } from "../chat/components/chat-composer-emoji-state.ts";
import { createHumanMentionMenu } from "../chat/components/chat-composer-mention-menu-state.ts";
import { createSkillMenu } from "../chat/components/chat-composer-skill-menu-state.ts";
import { createSlashMenu } from "../chat/components/chat-composer-slash-menu-state.ts";
import type { ChatComposerPlusMenuView } from "../chat/composer-capability-types.ts";
import { createDirectDictationTextarea } from "../chat/composer-direct-dictation.ts";

export type NewSessionComposerTextarea = ReturnType<typeof createNewSessionComposerTextarea>;

type SkillCommandScope = { agentId: string; draftOwnerKey: string; commandProjectId?: string };

export function createNewSessionComposerTextarea() {
  let textarea: HTMLTextAreaElement | null = null;
  let skillCommandClient: GatewayBrowserClient | null = null;
  let skillCommandHello: GatewayBrowserClient["hello"] | undefined;
  let unsubscribeSkillCommands: (() => void) | undefined;
  let skillCommandAgentId = "";
  let skillCommandDraftOwnerKey = "";
  let skillCommandProjectId = "";
  const control = {
    ...createDirectDictationTextarea(() => textarea),
    critterVisit: Math.random(),
    skillMenu: createSkillMenu(),
    slashMenu: createSlashMenu(),
    mentionMenu: createHumanMentionMenu(),
    emojiMenu: createComposerEmojiMenu(),
    composing: false,
    // SAFETY: Beforeinput fills this optional selection snapshot.
    mentionInput: undefined as HumanMentionInput | undefined,
    capabilityMenuOpen: false,
    // SAFETY: The closed menu starts at its root; navigation keeps this union.
    capabilityMenuView: "root" as ChatComposerPlusMenuView,
    ref(element?: Element) {
      const nextTextarea = element instanceof HTMLTextAreaElement ? element : null;
      if (textarea && textarea !== nextTextarea) {
        disconnectTextareaOverflowObserver(textarea);
      }
      textarea = nextTextarea;
      if (nextTextarea) {
        observeTextareaOverflow(nextTextarea);
        scheduleTextareaHeightAdjustment(nextTextarea);
      }
    },
    syncDraft(message: string) {
      if (
        !message.startsWith("/") &&
        !findInlineSlashCompletion(message, textarea?.selectionStart)
      ) {
        skillCommandHello = undefined;
      }
      if (textarea?.isConnected && textarea.value !== message) {
        scheduleTextareaHeightAdjustment(textarea);
      }
    },
    getTextarea: () => textarea,
    syncSkillCommandOwner(client: GatewayBrowserClient | null, scope: SkillCommandScope) {
      if (control.ownsSkillCommands(client, scope)) {
        return;
      }
      unsubscribeSkillCommands?.();
      skillCommandClient = client;
      skillCommandHello = undefined;
      skillCommandAgentId = scope.agentId.trim();
      skillCommandDraftOwnerKey = scope.draftOwnerKey;
      skillCommandProjectId = scope.commandProjectId?.trim() ?? "";
      control.emojiMenu.close();
      control.skillMenu.reset();
      control.slashMenu.dispose();
      control.slashMenu.reset();
      unsubscribeSkillCommands = client
        ? subscribeSlashCommands(() => {
            const owner = matchSlashCommandCatalogOwner(client, {
              agentId: skillCommandAgentId,
              projectId: skillCommandProjectId || undefined,
            });
            if (owner === "current") {
              return;
            }
            skillCommandHello = undefined;
            control.skillMenu.reset();
            if (owner === "other") {
              control.slashMenu.dispose();
              control.slashMenu.reset();
            } else {
              control.slashMenu.refresh();
            }
          })
        : undefined;
    },
    ownsSkillCommands(client: GatewayBrowserClient | null, scope: SkillCommandScope): boolean {
      return (
        skillCommandClient === client &&
        skillCommandAgentId === scope.agentId.trim() &&
        skillCommandDraftOwnerKey === scope.draftOwnerKey &&
        skillCommandProjectId === (scope.commandProjectId?.trim() ?? "")
      );
    },
    refreshSkillCommands(client: GatewayBrowserClient) {
      const hello = client.hello;
      const value = textarea?.value ?? "";
      const completion = findInlineSlashCompletion(value, textarea?.selectionStart);
      const menu = control.slashMenu.state;
      if (
        skillCommandHello === hello &&
        ((completion && menu.slashMenuCompletion?.start === completion.start) ||
          (!completion && /^\/\S+\s/u.test(value)))
      ) {
        return undefined;
      }
      skillCommandHello = undefined;
      const scope = {
        agentId: skillCommandAgentId,
        draftOwnerKey: skillCommandDraftOwnerKey,
        commandProjectId: skillCommandProjectId,
      };
      return refreshSlashCommands({
        client,
        agentId: scope.agentId,
        projectId: scope.commandProjectId,
        shouldApply: () => client.hello === hello && control.ownsSkillCommands(client, scope),
        onResolved: (_commands, loaded) => {
          if (loaded) {
            skillCommandHello = hello;
          }
        },
      });
    },
    disconnect() {
      unsubscribeSkillCommands?.();
      unsubscribeSkillCommands = undefined;
      control.skillMenu.dispose();
      control.slashMenu.dispose();
      control.emojiMenu.dispose();
      control.composing = false;
      control.mentionMenu.dispose();
      skillCommandClient = null;
      skillCommandHello = undefined;
      skillCommandAgentId = "";
      skillCommandDraftOwnerKey = "";
      skillCommandProjectId = "";
      control.capabilityMenuOpen = false;
      control.capabilityMenuView = "root";
      control.ref();
    },
  };
  return control;
}
