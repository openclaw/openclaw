import type { CommandsListResult } from "../../../../packages/gateway-protocol/src/index.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { subscribeChatMetadata } from "../../lib/chat/chat-metadata-store.ts";
import {
  buildFallbackSlashCommands,
  buildSlashCommandsFromEntries,
  findInlineSlashCompletion,
  SLASH_COMMANDS,
  type SlashCommandDef,
} from "../../lib/chat/commands.ts";
import type { HumanMentionInput } from "../../lib/chat/human-mentions.ts";
import { canPresentGatewayMethod } from "../../lib/gateway-methods.ts";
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
  let owner:
    | (SkillCommandScope & {
        client: GatewayBrowserClient | null;
        hello: GatewayBrowserClient["hello"] | undefined;
        request?: Promise<void>;
      })
    | undefined;
  let skillCommandHello: GatewayBrowserClient["hello"] | undefined;
  let commands: readonly SlashCommandDef[] | undefined;
  let unsubscribeSkillCommands: (() => void) | undefined;
  const fallback = buildFallbackSlashCommands();
  const control = {
    ...createDirectDictationTextarea(() => textarea),
    critterVisit: Math.random(),
    skillMenu: createSkillMenu(),
    slashMenu: createSlashMenu((): readonly SlashCommandDef[] => control.getSkillCommands()),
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
        !findInlineSlashCompletion(message, textarea?.selectionStart, control.getSkillCommands())
      ) {
        skillCommandHello = undefined;
      }
      if (textarea?.isConnected && textarea.value !== message) {
        scheduleTextareaHeightAdjustment(textarea);
      }
    },
    getTextarea: () => textarea,
    getSkillCommands: (): readonly SlashCommandDef[] =>
      owner?.client
        ? owner.hello === owner.client.hello
          ? (commands ?? fallback)
          : fallback
        : SLASH_COMMANDS,
    syncSkillCommandOwner(client: GatewayBrowserClient | null, scope: SkillCommandScope) {
      if (control.ownsSkillCommands(client, scope)) {
        return;
      }
      unsubscribeSkillCommands?.();
      if (owner) {
        owner.request = undefined;
      }
      const current: NonNullable<typeof owner> = { ...scope, client, hello: client?.hello };
      owner = current;
      commands = undefined;
      skillCommandHello = undefined;
      control.emojiMenu.close();
      control.skillMenu.reset();
      control.slashMenu.dispose();
      control.slashMenu.reset();
      unsubscribeSkillCommands = client
        ? subscribeChatMetadata(
            client,
            { agentId: scope.agentId.trim() },
            (update) => {
              if (owner !== current || update.type !== "invalidated" || !update.commandsChanged) {
                return;
              }
              current.request = undefined;
              commands = undefined;
              skillCommandHello = undefined;
              control.skillMenu.reset();
              control.slashMenu.refresh();
            },
            () => owner === current,
          )
        : undefined;
    },
    ownsSkillCommands(client: GatewayBrowserClient | null, scope: SkillCommandScope): boolean {
      return Boolean(
        owner &&
        owner.client === client &&
        owner.hello === client?.hello &&
        owner.agentId.trim() === scope.agentId.trim() &&
        owner.draftOwnerKey === scope.draftOwnerKey &&
        (owner.commandProjectId?.trim() ?? "") === (scope.commandProjectId?.trim() ?? ""),
      );
    },
    refreshSkillCommands(client: GatewayBrowserClient) {
      const current = owner;
      if (!current || current.client !== client) {
        return undefined;
      }
      const hello = client.hello;
      if (current.hello !== hello) {
        current.request = undefined;
        current.hello = hello;
        commands = undefined;
        skillCommandHello = undefined;
      }
      if (current.request) {
        return current.request;
      }
      const value = textarea?.value ?? "";
      const completion = findInlineSlashCompletion(
        value,
        textarea?.selectionStart,
        control.getSkillCommands(),
      );
      const menu = control.slashMenu.state;
      if (
        skillCommandHello === hello &&
        ((completion && menu.slashMenuCompletion?.start === completion.start) ||
          (!completion && /^\/\S+\s/u.test(value)))
      ) {
        return undefined;
      }
      commands = undefined;
      skillCommandHello = undefined;
      if (
        !canPresentGatewayMethod(client, "commands.list", "operator.read", {
          requireAdvertisement: false,
        })
      ) {
        return undefined;
      }
      const agentId = current.agentId.trim();
      const projectId = current.commandProjectId?.trim();
      const pending = client
        .request<CommandsListResult>("commands.list", {
          ...(agentId ? { agentId } : {}),
          ...(projectId ? { projectId } : {}),
          includeArgs: true,
          scope: "text",
        })
        .then((result) => {
          if (owner === current && current.request === pending && client.hello === hello) {
            commands = buildSlashCommandsFromEntries(result.commands);
            skillCommandHello = hello;
          }
        })
        .catch(() => undefined)
        .finally(() => {
          if (current.request === pending) {
            current.request = undefined;
          }
        });
      current.request = pending;
      return pending;
    },
    disconnect() {
      unsubscribeSkillCommands?.();
      unsubscribeSkillCommands = undefined;
      control.skillMenu.dispose();
      control.slashMenu.dispose();
      control.emojiMenu.dispose();
      control.composing = false;
      control.mentionMenu.dispose();
      if (owner) {
        owner.request = undefined;
      }
      owner = undefined;
      commands = undefined;
      skillCommandHello = undefined;
      control.capabilityMenuOpen = false;
      control.capabilityMenuView = "root";
      control.ref();
    },
  };
  return control;
}
