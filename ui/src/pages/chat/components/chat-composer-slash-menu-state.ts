import { createStore } from "solid-js";
import type { EnvironmentSummary } from "../../../../../packages/gateway-protocol/src/schema/environments.ts";
import type { ChatSendShortcut } from "../../../app/settings.ts";
import { handleComposerMenuKeydown } from "../../../components/composer-menu.ts";
import { t } from "../../../i18n/index.ts";
import {
  SLASH_COMMANDS,
  executesInlineImmediately,
  findInlineSlashCompletion,
  getSkillDisplayName,
  getSlashCommandCompletions,
  getSlashCommandDescription,
  type InlineSlashCompletion,
  type SlashCommandDef,
} from "../../../lib/chat/commands.ts";
import { prepareComposerInput, readComposerEditor } from "../../../lib/composer-input.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import { paneDomId } from "./chat-composer-dom.ts";
import {
  beginInlineFreeformSlashArguments,
  hasActiveInlineSlashArgumentPrefix,
  removeInlineSlashSelection,
  replaceSlashToken,
} from "./chat-composer-inline-slash.ts";
import type { SkillMenuHost } from "./chat-composer-skill-menu-state.ts";

function slashOptionIdSegment(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/gu, "-")
      .replace(/^-+|-+$/gu, "") || "item"
  );
}

export function getSlashCommandOptionId(paneId: string, cmd: SlashCommandDef): string {
  return paneDomId(paneId, `slash-option-command-${slashOptionIdSegment(cmd.name)}`);
}

export function getSlashArgOptionId(paneId: string, commandName: string, arg: string): string {
  return paneDomId(
    paneId,
    `slash-option-arg-${slashOptionIdSegment(commandName)}-${encodeURIComponent(arg)}`,
  );
}

export type SlashMenuState = {
  slashMenuOpen: boolean;
  slashMenuItems: SlashCommandDef[];
  slashMenuIndex: number;
  slashMenuMode: "command" | "args" | "freeform-args";
  slashMenuCommand: SlashCommandDef | null;
  slashMenuArgItems: string[];
  slashMenuArgDraft: string | null;
  slashMenuCompletion: InlineSlashCompletion | null;
  pendingSkillPick: AbortController | null;
};

export type SlashMenuHost = SkillMenuHost & {
  deviceEnvironments?: () => Promise<readonly EnvironmentSummary[]>;
  resolveArgOptions: (command: SlashCommandDef) => string[];
  runCommand: () => void;
  canRun: (inline: boolean, command?: SlashCommandDef, args?: string) => boolean;
  runInlineCommand?: (command: string) => void;
  commandFilter?: (command: SlashCommandDef) => boolean;
  activateComposerMode?: (command: SlashCommandDef, inline: boolean, args?: string) => boolean;
};

export function isSlashMenuVisible(state: SlashMenuState): boolean {
  return (
    state.slashMenuOpen &&
    (state.slashMenuMode === "args"
      ? Boolean(state.slashMenuCommand && state.slashMenuArgItems.length > 0)
      : state.slashMenuItems.length > 0)
  );
}

export function getActiveSlashMenuOptionId(state: SlashMenuState, paneId: string): string | null {
  if (!isSlashMenuVisible(state)) {
    return null;
  }
  if (state.slashMenuMode === "args") {
    const commandName = state.slashMenuCommand?.name;
    const arg = state.slashMenuArgItems[state.slashMenuIndex];
    return commandName && arg !== undefined ? getSlashArgOptionId(paneId, commandName, arg) : null;
  }
  const cmd = state.slashMenuItems[state.slashMenuIndex];
  return cmd ? getSlashCommandOptionId(paneId, cmd) : null;
}

export function getActiveSlashMenuOptionLabel(state: SlashMenuState): string {
  if (!isSlashMenuVisible(state)) {
    return "";
  }
  if (state.slashMenuMode === "args") {
    const commandName = state.slashMenuCommand?.name;
    const arg = state.slashMenuArgItems[state.slashMenuIndex];
    return commandName && arg !== undefined ? `/${commandName}${arg ? ` ${arg}` : ""}` : "";
  }
  const cmd = state.slashMenuItems[state.slashMenuIndex];
  if (!cmd) {
    return "";
  }
  const command =
    cmd.source === "skill"
      ? getSkillDisplayName(cmd)
      : `/${cmd.name}${cmd.args ? ` ${cmd.args}` : ""}`;
  return `${command} ${getSlashCommandDescription(cmd)}`;
}

export function createSlashMenu() {
  let deviceLookup: Promise<readonly EnvironmentSummary[]> | null | undefined;
  let deviceCommand: SlashCommandDef | undefined;
  let refreshPending = false;
  let refreshGeneration = 0;
  const [presentation, setState] = createStore<SlashMenuState>({
    slashMenuOpen: false,
    slashMenuItems: [],
    slashMenuIndex: 0,
    slashMenuMode: "command",
    slashMenuCommand: null,
    slashMenuArgItems: [],
    slashMenuArgDraft: null,
    slashMenuCompletion: null,
    pendingSkillPick: null,
  });

  function cancelSkillPick(state: SlashMenuState): void {
    state.pendingSkillPick?.abort();
    state.pendingSkillPick = null;
  }

  function resetSlashMenuState(state: SlashMenuState): void {
    cancelSkillPick(state);
    deviceLookup = undefined;
    deviceCommand = undefined;
    state.slashMenuOpen = false;
    state.slashMenuMode = "command";
    state.slashMenuCommand = null;
    state.slashMenuArgItems = [];
    state.slashMenuArgDraft = null;
    state.slashMenuItems = [];
    state.slashMenuCompletion = null;
  }

  function closeSlashMenuIfNeeded(state: SlashMenuState): void {
    if (
      deviceLookup !== undefined ||
      state.slashMenuOpen ||
      state.slashMenuMode !== "command" ||
      state.slashMenuCommand !== null ||
      state.slashMenuArgItems.length > 0 ||
      state.slashMenuItems.length > 0
    ) {
      resetSlashMenuState(state);
    }
  }

  function openSlashArgumentMenu(
    state: SlashMenuState,
    command: SlashCommandDef,
    args: string[],
    draft: string,
  ) {
    cancelSkillPick(state);
    const selectedArg =
      state.slashMenuMode === "args" && state.slashMenuArgDraft === draft
        ? state.slashMenuArgItems[state.slashMenuIndex]
        : undefined;
    state.slashMenuArgDraft = draft;
    state.slashMenuMode = "args";
    state.slashMenuCommand = command;
    state.slashMenuArgItems = args;
    state.slashMenuOpen = true;
    state.slashMenuIndex = Math.max(0, args.indexOf(selectedArg ?? ""));
    state.slashMenuItems = [];
  }

  function requestSlashCommandRefresh(host: SlashMenuHost): void {
    if (!host.refreshCommands || refreshPending) {
      return;
    }
    const refresh = host.refreshCommands();
    if (!refresh) {
      return;
    }
    refreshPending = true;
    const generation = refreshGeneration;
    void refresh
      .catch(() => undefined)
      .finally(() => {
        if (generation !== refreshGeneration) {
          return;
        }
        refreshPending = false;
        setState((draft) => {
          if (
            (!draft.slashMenuOpen && !draft.slashMenuCompletion) ||
            (draft.slashMenuMode === "args" && draft.slashMenuCompletion)
          ) {
            return;
          }
          updateSlashMenu(host.getDraft(), draft, host, { skipSlashIntent: true });
        });
      });
  }

  async function requestDeviceCommand(
    host: SlashMenuHost,
    lookup: Promise<readonly EnvironmentSummary[]>,
  ) {
    deviceLookup = lookup;
    const environments = await lookup.catch(() => []);
    if (deviceLookup !== lookup) {
      return;
    }
    deviceLookup = null;
    const names = environments.flatMap((env) =>
      env.id.startsWith("node:ssh:") &&
      env.label &&
      env.status === "available" &&
      env.capabilities?.includes("system.run")
        ? [env.label]
        : [],
    );
    if (names.length) {
      deviceCommand = {
        key: "sshDevices",
        name: "devices",
        icon: "monitor",
        category: "tools",
        description: t("chat.commands.devicesDescription"),
        argOptions: names,
      };
    }
    setState((draft) => {
      if (draft.slashMenuMode === "command") {
        updateSlashMenu(host.getDraft(), draft, host, { skipSlashIntent: true });
      }
    });
  }

  function updateSlashMenu(
    value: string,
    state: SlashMenuState,
    host: SlashMenuHost,
    opts: { skipSlashIntent?: boolean } = {},
  ): void {
    if (state.pendingSkillPick) {
      return;
    }
    if (
      state.slashMenuMode === "freeform-args" &&
      state.slashMenuCompletion?.inline &&
      state.slashMenuCommand
    ) {
      const caret = host.getTextarea()?.selectionStart ?? value.length;
      const completion = state.slashMenuCompletion;
      if (
        hasActiveInlineSlashArgumentPrefix(value, caret, completion, state.slashMenuCommand.name)
      ) {
        state.slashMenuCompletion.end = caret;
        return;
      }
      resetSlashMenuState(state);
    }

    const textarea = host.getTextarea();
    const caret = textarea?.selectionStart ?? value.length;
    const commands = deviceCommand ? [...SLASH_COMMANDS, deviceCommand] : SLASH_COMMANDS;
    const completion = findInlineSlashCompletion(value, caret, commands);
    const selectionEnd = textarea?.selectionEnd ?? caret;
    const deviceArgs =
      host.deviceEnvironments && (!completion || selectionEnd > caret)
        ? value.slice(0, selectionEnd).match(/(?<!\S)\/(devices) ([^/\n]*)$/iu)
        : null;
    if (
      deviceLookup === undefined &&
      host.deviceEnvironments &&
      (deviceArgs ||
        (completion &&
          !completion.skillOnly &&
          "devices".startsWith(completion.query.toLowerCase())))
    ) {
      void requestDeviceCommand(host, host.deviceEnvironments());
    }
    if (deviceLookup && (deviceArgs || completion?.query.toLowerCase() === "devices")) {
      state.slashMenuOpen = true;
      state.slashMenuMode = "command";
      state.slashMenuItems = [];
      return;
    }
    const argMatch = deviceArgs ?? value.match(/^\/(\S+)\s(.*)$/);
    const selectionIncludesArgs = completion && !completion.inline && selectionEnd > completion.end;
    if (argMatch && (!completion || selectionIncludesArgs)) {
      if (!opts.skipSlashIntent) {
        requestSlashCommandRefresh(host);
      }
      const cmdName = argMatch[1]!.toLowerCase();
      const argFilter = argMatch[2]!.toLowerCase();
      const cmd = deviceArgs
        ? deviceCommand
        : SLASH_COMMANDS.find(
            (entry) => entry.name === cmdName && (host.commandFilter?.(entry) ?? true),
          );
      const argOptions = cmd ? host.resolveArgOptions(cmd) : [];
      if (cmd && argOptions.length > 0) {
        const filtered = argFilter
          ? argOptions.filter((arg) => arg.toLowerCase().startsWith(argFilter))
          : argOptions;
        if (filtered.length > 0) {
          openSlashArgumentMenu(state, cmd, filtered, value);
          state.slashMenuCompletion = null;
          if (deviceArgs) {
            const start = deviceArgs.index!;
            state.slashMenuCompletion = {
              query: cmdName,
              start,
              end: selectionEnd,
              inline: start > 0,
            };
          }
          return;
        }
      }
      closeSlashMenuIfNeeded(state);
      return;
    }

    if (!completion) {
      closeSlashMenuIfNeeded(state);
      return;
    }
    if (!opts.skipSlashIntent) {
      requestSlashCommandRefresh(host);
    }
    const items = getSlashCommandCompletions(completion.query, {
      inlineOnly: completion.inline,
      commands,
      allowImmediateInlineCommands: !completion.skillOnly,
    }).filter(
      (command) =>
        (host.commandFilter?.(command) ?? true) &&
        (!completion.inline ||
          command.key === "sshDevices" ||
          command.source === "skill" ||
          host.canRun(true, command)),
    );
    const previousCompletion = state.slashMenuCompletion;
    const selectedCommand =
      state.slashMenuMode === "command" &&
      completion.query === previousCompletion?.query &&
      completion.start === previousCompletion.start &&
      completion.end === previousCompletion.end &&
      completion.inline === previousCompletion.inline &&
      completion.skillOnly === previousCompletion.skillOnly
        ? state.slashMenuItems[state.slashMenuIndex]?.name
        : undefined;
    state.slashMenuCompletion = completion;
    state.slashMenuItems = [
      ...items.filter((command) => command.source !== "skill"),
      ...items.filter((command) => command.source === "skill"),
    ];
    if (value === "/") {
      state.slashMenuItems = Array.from(
        Map.groupBy(state.slashMenuItems, (command) =>
          command.source === "skill" ? "skills" : (command.category ?? "session"),
        ).values(),
      ).flat();
    }
    state.slashMenuOpen = items.length > 0;
    state.slashMenuIndex = Math.max(
      0,
      state.slashMenuItems.findIndex((item) => item.name === selectedCommand),
    );
    state.slashMenuMode = "command";
    state.slashMenuCommand = null;
    state.slashMenuArgItems = [];
    state.slashMenuArgDraft = null;
  }

  function pickSkill(
    name: string,
    completion: InlineSlashCompletion,
    state: SlashMenuState,
    host: SlashMenuHost,
  ): void {
    const input = host.getTextarea();
    const index = state.slashMenuItems.findIndex((item) => item.name === name);
    if (!input || input.disabled || input.readOnly || index < 0) {
      return;
    }
    const replacement = (completion.inline ? "$" : "/") + name;
    const selected = { ...completion };
    if (readComposerEditor(input)) {
      resetSlashMenuState(state);
      replaceSlashToken(replacement, selected, host);
      return;
    }
    const prepared = prepareComposerInput(input);
    if (!prepared) {
      return;
    }
    const value = input.value;
    const start = input.selectionStart;
    const end = input.selectionEnd;
    const pick = new AbortController();
    state.slashMenuIndex = index;
    state.pendingSkillPick = pick;
    state.slashMenuOpen = false;
    const cancel = () => setState(cancelSkillPick);
    listen(input, "input", cancel, { signal: pick.signal });
    listen(input, "compositionstart", cancel, { signal: pick.signal });
    listen(
      input,
      "selectionchange",
      () => {
        if (input.selectionStart !== start || input.selectionEnd !== end) {
          cancel();
        }
      },
      { signal: pick.signal },
    );
    void prepared
      .then((mount) => {
        if (pick.signal.aborted) {
          return;
        }
        if (
          host.getTextarea() !== input ||
          !input.isConnected ||
          input.disabled ||
          input.readOnly ||
          input.value !== value ||
          input.selectionStart !== start ||
          input.selectionEnd !== end
        ) {
          cancel();
          return;
        }
        cancel();
        if (!mount()) {
          return;
        }
        setState(resetSlashMenuState);
        replaceSlashToken(replacement, selected, host);
      })
      .catch(() => {
        if (!pick.signal.aborted) {
          setState((draft) => {
            draft.slashMenuOpen = true;
          });
        }
      });
  }

  function selectSlashCommand(
    cmd: SlashCommandDef,
    state: SlashMenuState,
    host: SlashMenuHost,
    completeOnly = false,
  ): void {
    const completion = state.slashMenuCompletion;
    cancelSkillPick(state);
    if (cmd.key === "sshDevices" && completion && cmd.argOptions) {
      if (!host.getDraft().startsWith("/devices ", completion.start)) {
        replaceSlashToken("/devices", completion, host);
      }
      const draft = host.getDraft();
      state.slashMenuCompletion = {
        ...completion,
        query: cmd.name,
        end: completion.start + "/devices".length,
      };
      openSlashArgumentMenu(state, cmd, cmd.argOptions, draft);
      return;
    }
    const leadingArgs =
      completion && !completion.inline ? host.getDraft().slice(completion.end).trim() : "";
    if (host.activateComposerMode?.(cmd, completion?.inline === true, leadingArgs || undefined)) {
      return;
    }
    if (
      !completeOnly &&
      cmd.source !== "skill" &&
      !host.canRun(true, cmd) &&
      state.slashMenuCompletion?.inline
    ) {
      return;
    }
    const inlineReplacement = cmd.source === "skill" ? `$${cmd.name}` : `/${cmd.name}`;
    if (
      completion &&
      cmd.source === "skill" &&
      cmd.skillReferenceable === true &&
      /^s_[a-z0-9_]{1,9}_[a-f0-9]{20}$/u.test(cmd.name)
    ) {
      pickSkill(cmd.name, completion, state, host);
      return;
    }
    if (
      state.slashMenuCompletion?.inline &&
      cmd.source !== "skill" &&
      cmd.args &&
      host.canRun(true, cmd) &&
      host.runInlineCommand
    ) {
      state.slashMenuCommand = cmd;
      state.slashMenuIndex = 0;
      state.slashMenuItems = [];
      const argOptions = host.resolveArgOptions(cmd);
      if (argOptions.length > 0) {
        state.slashMenuMode = "args";
        state.slashMenuArgItems = argOptions;
        state.slashMenuOpen = true;
        return;
      }
      state.slashMenuMode = "freeform-args";
      state.slashMenuArgItems = [];
      state.slashMenuOpen = false;
      if (beginInlineFreeformSlashArguments(cmd.name, state, host)) {
        return;
      }
    }
    if (
      !completeOnly &&
      state.slashMenuCompletion?.inline &&
      executesInlineImmediately(cmd) &&
      host.canRun(true, cmd) &&
      host.runInlineCommand
    ) {
      resetSlashMenuState(state);
      removeInlineSlashSelection(completion, host);
      host.runInlineCommand(`/${cmd.name}`);
      return;
    }
    if (completion && (completion.inline || leadingArgs)) {
      resetSlashMenuState(state);
      replaceSlashToken(completion.inline ? inlineReplacement : `/${cmd.name}`, completion, host);
      return;
    }

    const argOptions = host.resolveArgOptions(cmd);
    if (argOptions.length > 0) {
      const draft = `/${cmd.name} `;
      openSlashArgumentMenu(state, cmd, argOptions, draft);
      host.commitDraft(draft);
      return;
    }
    if (completeOnly) {
      resetSlashMenuState(state);
      host.commitDraft(cmd.args ? `/${cmd.name} ` : `/${cmd.name}`);
    } else if (cmd.executeLocal && !cmd.args && (cmd.key !== "btw" || host.canRun(true, cmd))) {
      resetSlashMenuState(state);
      host.commitDraft(`/${cmd.name}`);
      host.runCommand();
    } else {
      closeSlashMenuIfNeeded(state);
      host.commitDraft(`/${cmd.name} `);
    }
  }

  function selectSlashArg(
    arg: string,
    state: SlashMenuState,
    host: SlashMenuHost,
    run: boolean,
  ): void {
    const { slashMenuCommand: command, slashMenuCompletion: completion } = state;
    if (command?.key === "sshDevices") {
      if (completion) {
        const nameStart = completion.start + "/devices ".length;
        const remainder = host.getDraft().slice(nameStart).toLowerCase();
        let end = completion.end;
        for (const option of state.slashMenuArgItems) {
          if (
            nameStart + option.length > end &&
            remainder.startsWith(option.toLowerCase()) &&
            !/^[\p{L}\p{N}_-]/u.test(remainder.slice(option.length))
          ) {
            end = nameStart + option.length;
          }
        }
        replaceSlashToken(
          t("chat.commands.sshMachine", { name: arg }),
          { ...completion, end },
          host,
        );
      }
      resetSlashMenuState(state);
      return;
    }
    if (
      command?.source !== "skill" &&
      !host.canRun(completion?.inline === true, command ?? undefined, arg)
    ) {
      return;
    }
    const cmdName = command?.name ?? "";
    const invocation = `/${cmdName}${arg ? ` ${arg}` : ""}`;
    if (
      run &&
      state.slashMenuCompletion?.inline &&
      command &&
      executesInlineImmediately(command) &&
      host.canRun(true, command, arg) &&
      host.runInlineCommand
    ) {
      resetSlashMenuState(state);
      removeInlineSlashSelection(completion, host);
      host.runInlineCommand(invocation);
      return;
    }
    if (completion?.inline && (!run || !command || !executesInlineImmediately(command))) {
      resetSlashMenuState(state);
      replaceSlashToken(invocation, completion, host);
      return;
    }
    resetSlashMenuState(state);
    host.commitDraft(invocation);
    if (run) {
      host.runCommand();
    }
  }

  function submitInlineSlashArgument(state: SlashMenuState, host: SlashMenuHost): boolean {
    const command = state.slashMenuCommand;
    const completion = state.slashMenuCompletion;
    if (
      state.slashMenuMode !== "freeform-args" ||
      !completion?.inline ||
      !command ||
      !executesInlineImmediately(command) ||
      !host.runInlineCommand
    ) {
      return false;
    }
    const current = host.getTextarea()?.value ?? host.getDraft();
    const argumentStart = completion.argumentStart ?? completion.start + `/${command.name} `.length;
    const args = current.slice(argumentStart, completion.end).trim();
    if (!host.canRun(true, command, args)) {
      return false;
    }
    resetSlashMenuState(state);
    removeInlineSlashSelection(completion, host);
    host.runInlineCommand(`/${command.name}${args ? ` ${args}` : ""}`);
    return true;
  }

  function handleInlineSlashArgKeydown(
    event: KeyboardEvent,
    state: SlashMenuState,
    host: SlashMenuHost,
    sendShortcut: ChatSendShortcut,
  ): boolean {
    if (event.key === "Escape") {
      if (state.slashMenuMode !== "freeform-args" || !state.slashMenuCompletion?.inline) {
        return false;
      }
      event.preventDefault();
      resetSlashMenuState(state);
      return true;
    }
    const sendShortcutMatches = sendShortcut === "enter" || event.metaKey || event.ctrlKey;
    if (event.key !== "Enter" || event.shiftKey || !sendShortcutMatches) {
      return false;
    }
    if (state.slashMenuMode !== "freeform-args" || !state.slashMenuCompletion?.inline) {
      return false;
    }
    if (!state.slashMenuCommand || !executesInlineImmediately(state.slashMenuCommand)) {
      return false;
    }
    event.preventDefault();
    submitInlineSlashArgument(state, host);
    return true;
  }

  return {
    state: presentation,
    update(value: string, host: SlashMenuHost) {
      let open = false;
      setState((draft) => {
        updateSlashMenu(value, draft, host);
        open = draft.slashMenuOpen;
      });
      return open;
    },
    reset: () => setState(resetSlashMenuState),
    dismiss: (reason: "outside" | "escape") =>
      setState((draft) => {
        if (reason === "escape" || !draft.pendingSkillPick) {
          resetSlashMenuState(draft);
        }
      }),
    dispose: () => {
      deviceLookup = undefined;
      deviceCommand = undefined;
      refreshGeneration += 1;
      refreshPending = false;
      presentation.pendingSkillPick?.abort();
    },
    handleKeydown(event: KeyboardEvent, host: SlashMenuHost, sendShortcut?: ChatSendShortcut) {
      let handled = false;
      setState((draft) => {
        if (draft.pendingSkillPick && event.key === "Escape") {
          event.preventDefault();
          resetSlashMenuState(draft);
          handled = true;
          return;
        }
        handled =
          sendShortcut !== undefined &&
          handleInlineSlashArgKeydown(event, draft, host, sendShortcut);
        if (handled || !draft.slashMenuOpen) {
          return;
        }
        const items =
          draft.slashMenuMode === "args" ? draft.slashMenuArgItems : draft.slashMenuItems;
        handled = handleComposerMenuKeydown(event, {
          count: items.length,
          index: draft.slashMenuIndex,
          consumeEmpty: Boolean(deviceLookup),
          close: () => {
            resetSlashMenuState(draft);
          },
          move: (index) => {
            draft.slashMenuIndex = index;
            return getActiveSlashMenuOptionId(draft, host.paneId);
          },
          select: (key) => {
            if (draft.slashMenuMode === "args") {
              const arg = draft.slashMenuArgItems[draft.slashMenuIndex];
              if (arg !== undefined) {
                selectSlashArg(arg, draft, host, key === "Enter");
              }
            } else {
              const command = draft.slashMenuItems[draft.slashMenuIndex];
              if (command) {
                selectSlashCommand(command, draft, host, key === "Tab");
              }
            }
          },
        });
      });
      return handled;
    },
    selectCommand: (command: SlashCommandDef, host: SlashMenuHost) =>
      setState((draft) => selectSlashCommand(command, draft, host)),
    selectArg: (arg: string, host: SlashMenuHost) =>
      setState((draft) => selectSlashArg(arg, draft, host, true)),
    hover: (index: number) =>
      setState((draft) => {
        if (!draft.pendingSkillPick) {
          draft.slashMenuIndex = index;
        }
      }),
  };
}

export type SlashMenu = ReturnType<typeof createSlashMenu>;
