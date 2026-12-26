import type {
  PluginCatalogEntry,
  UsersMentionableParams,
  UsersMentionableResult,
} from "@openclaw/gateway-protocol";
import { createStore } from "solid-js";
import { findMarkdownCodeRegions } from "../../../../../packages/markdown-core/src/markdown-code-regions.js";
import type { GatewayBrowserClient } from "../../../api/gateway.ts";
import { handleComposerMenuKeydown } from "../../../components/composer-menu.ts";
import type { HumanMention } from "../../../lib/chat/chat-types.ts";
import { MAX_HUMAN_MENTIONS } from "../../../lib/chat/human-mentions.ts";
import { createIdleImport } from "../../../lib/idle-import.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import { paneDomId } from "./chat-composer-dom.ts";

export type HumanMentionDirectory = {
  client: GatewayBrowserClient;
  ownerKey: string;
  connectionEpoch?: number;
  params: UsersMentionableParams;
  inviteAccessAvailable?: boolean;
  /** This owner can invite someone new to the claw from the picker. */
  inviteNew?: boolean;
  members?: readonly { identityId: string }[];
};

export type MentionPluginSource = {
  client: GatewayBrowserClient;
  ownerKey: string;
};

export type HumanMentionMenuHost = {
  paneId: string;
  getDraft: () => string;
  getMentions: () => readonly HumanMention[];
  getTextarea: () => HTMLTextAreaElement | null;
  commitDraft: (value: string, mentions: readonly HumanMention[]) => void;
};

export type HumanMentionRead = {
  result: UsersMentionableResult;
  /** False means the scope/entry/editor is no longer eligible; nothing was inserted. */
  insert: (profileId: string) => boolean;
};

export type HumanMentionAccess = {
  read: (query?: string) => HumanMentionRead | null;
  /** Explicit interaction only. Rejects on lookup failure; null for a retired scope. */
  request: (query?: string) => Promise<HumanMentionRead | null>;
};

export type MentionTarget = { start: number; end: number; query: string; value: string };
type MentionSearch =
  | { kind: "loading" }
  | { kind: "ready"; result: UsersMentionableResult }
  | {
      kind: "error";
      reason: "unavailable" | "accessDenied" | "profileUnavailable" | "rejected";
    };
type MentionPluginSearch =
  | { kind: "loading" }
  | { kind: "ready"; plugins: readonly PluginCatalogEntry[] };

export function findMentionTarget(value: string, caret: number): MentionTarget | null {
  if (value.trimStart().startsWith("/")) {
    return null;
  }
  const beforeCaret = value.slice(0, caret);
  const line = beforeCaret.slice(beforeCaret.lastIndexOf("\n") + 1);
  if (/^\s*>/u.test(line)) {
    return null;
  }
  // Spaces can separate name parts, but a space immediately after @ ends the
  // invocation so literal at-signs cannot turn the rest of a prompt into a query.
  // One more @ inside an unspaced word keeps a typed email address as the query.
  const match =
    /(?:^|[\s([{])@(?! )([\p{L}\p{N}\p{M}_. -]{0,128}|[\p{L}\p{N}\p{M}_.-]+@[\p{L}\p{N}\p{M}_.-]*)$/u.exec(
      beforeCaret,
    );
  const query = match?.[1] ?? "";
  if (!match || query.length > 128) {
    return null;
  }
  const start = caret - query.length - 1;
  // Unmatched inline backticks are prose, not a fence extending through the draft.
  // Parse the full value so a closing delimiter after the caret still protects code.
  if (
    findMarkdownCodeRegions(value).some((region) => region.start <= start && start < region.end)
  ) {
    return null;
  }
  // Replace the rest of the current word, not later words that may be ordinary prose.
  const suffix = /^[\p{L}\p{N}\p{M}_.-]+/u.exec(value.slice(caret))?.[0] ?? "";
  return { start, end: caret + suffix.length, query, value };
}

export type MentionPerson = UsersMentionableResult["users"][number];

/** Invited people have not joined yet, so they are never shown as online. */
export function mentionPersonStatus(person: MentionPerson): string | undefined {
  if (person.invitePending) {
    return t("chat.mentions.invitePending");
  }
  return person.online ? t("chat.mentions.online") : undefined;
}
export type MentionInput = Pick<HTMLTextAreaElement, "value" | "selectionStart" | "selectionEnd">;
export type MentionIntent = "input" | "trigger" | "selection";
export type MentionMenuState = {
  target: MentionTarget | null;
  search: MentionSearch | null;
  pluginSearch: MentionPluginSearch | null;
  index: number;
  selectedProfileId: string | undefined;
  selectedPluginId: string | undefined;
};

/** One bounded suggestion lifecycle shared by existing- and new-session composers. */
export function createHumanMentionMenu(onOpenChange?: (nextOpen: boolean) => void) {
  let directory: HumanMentionDirectory | undefined;
  let pluginSource: MentionPluginSource | undefined;
  let generation = 0;
  let pluginGeneration = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const [state, setState] = createStore<MentionMenuState>({
    target: null,
    search: null,
    pluginSearch: null,
    index: 0,
    selectedProfileId: undefined,
    selectedPluginId: undefined,
  });
  const selectedAvatars = new Map<string, string>();
  const selectedInviteOptions = new Map<
    string,
    NonNullable<MentionPerson["inviteAccessOptions"]>
  >();
  const selectedAvatarUrls: ReadonlyMap<string, string> = selectedAvatars;
  let latestInput: MentionInput | undefined;
  let engine:
    | ReturnType<typeof import("./chat-composer-mention-menu-engine.ts").createHumanMentionEngine>
    | undefined;
  const engineImport = createIdleImport(
    () => import("./chat-composer-mention-menu-engine.ts"),
    (loaded) => {
      engine = loaded.createHumanMentionEngine({
        get directory() {
          return directory;
        },
        set directory(next) {
          directory = next;
        },
        get pluginSource() {
          return pluginSource;
        },
        get generation() {
          return generation;
        },
        get pluginGeneration() {
          return pluginGeneration;
        },
        set timer(next: ReturnType<typeof setTimeout> | undefined) {
          timer = next;
        },
        setState,
        selectedAvatars,
        selectedInviteOptions,
        cancelSearch,
        update,
        close,
        syncDirectory,
        matchesDirectory,
      });
    },
  );

  function matchesDirectory(next: HumanMentionDirectory | undefined) {
    return (
      directory?.client === next?.client &&
      directory?.ownerKey === next?.ownerKey &&
      directory?.connectionEpoch === next?.connectionEpoch &&
      directory?.inviteAccessAvailable === next?.inviteAccessAvailable &&
      directory?.inviteNew === next?.inviteNew &&
      JSON.stringify(directory?.params) === JSON.stringify(next?.params)
    );
  }

  function matchesPluginSource(next: MentionPluginSource | undefined) {
    return pluginSource?.client === next?.client && pluginSource?.ownerKey === next?.ownerKey;
  }

  function syncDirectory(next: HumanMentionDirectory | undefined) {
    // Results are query snapshots: unrelated session/presence traffic must not cancel typing.
    // Owner changes fence them here; admission rechecks current recipient visibility.
    if (matchesDirectory(next)) {
      return;
    }
    setState(close);
    directory = next ? { ...next } : undefined;
    engine?.clear();
    selectedAvatars.clear();
    selectedInviteOptions.clear();
  }

  function syncPluginSource(next: MentionPluginSource | undefined) {
    if (matchesPluginSource(next)) {
      return;
    }
    pluginGeneration += 1;
    engine?.clearPlugins();
    pluginSource = next ? { ...next } : undefined;
    setState((draft) => {
      if (!directory && !pluginSource && draft.target) {
        close(draft);
        return;
      }
      draft.pluginSearch = null;
      draft.selectedPluginId = undefined;
      if (draft.target?.start === 0 && pluginSource) {
        searchPlugins(draft);
      }
    });
  }

  function cancelSearch() {
    generation += 1;
    clearTimeout(timer);
    timer = undefined;
  }

  function close(draft: MentionMenuState) {
    const wasOpen = draft.target !== null;
    cancelSearch();
    pluginGeneration += 1;
    latestInput = undefined;
    Object.assign(draft, {
      target: null,
      search: null,
      pluginSearch: null,
      index: 0,
      selectedProfileId: undefined,
      selectedPluginId: undefined,
    });
    if (wasOpen) {
      onOpenChange?.(false);
    }
  }

  function dispose() {
    cancelSearch();
    pluginGeneration += 1;
    directory = undefined;
    pluginSource = undefined;
    latestInput = undefined;
    engineImport.dispose();
    engine?.clear();
    engine?.clearPlugins();
    selectedAvatars.clear();
    selectedInviteOptions.clear();
  }

  function eligibleTarget(value: string, caret: number): MentionTarget | null {
    if (!directory && !pluginSource) {
      return null;
    }
    const target = findMentionTarget(value, caret);
    if (!target) {
      return null;
    }
    if (!directory && target.start !== 0) {
      return null;
    }
    return target;
  }

  function update(
    draft: MentionMenuState,
    input: MentionInput,
    intent: MentionIntent = "selection",
  ) {
    latestInput = input;
    const { value, selectionStart: caret, selectionEnd } = input;
    const previous = draft.target;
    if (
      intent === "input" &&
      previous &&
      draft.search?.kind === "error" &&
      draft.search.reason === "rejected" &&
      caret === selectionEnd &&
      caret <= previous.start
    ) {
      const deletedEnd = caret + previous.value.length - value.length;
      if (
        previous.start < deletedEnd &&
        value === previous.value.slice(0, caret) + previous.value.slice(deletedEnd)
      ) {
        close(draft);
        return;
      }
    }
    const target = eligibleTarget(value, caret);
    const leftTarget =
      intent === "selection" &&
      previous !== null &&
      (value !== previous.value || target?.start !== previous.start || selectionEnd > previous.end);
    if (!target || leftTarget || (!previous && intent !== "trigger")) {
      if (previous) {
        close(draft);
      }
      return;
    }
    if (previous?.start === target.start && intent !== "trigger") {
      // Keep later name parts in the replacement range when navigating or editing
      // an earlier part. Input shifts that range; selection never changes its extent.
      target.end = Math.max(target.end, previous.end + value.length - previous.value.length);
    }
    if (previous?.start !== target.start) {
      draft.selectedProfileId = undefined;
      draft.selectedPluginId = undefined;
    }
    draft.target = target;
    if (previous?.start !== target.start || previous.query !== target.query) {
      if (directory) {
        searchPeople(draft);
      } else {
        draft.search = null;
      }
      if (target.start === 0 && pluginSource) {
        searchPlugins(draft);
      } else {
        draft.pluginSearch = null;
        draft.selectedPluginId = undefined;
      }
    }
    if (!previous) {
      onOpenChange?.(true);
    }
  }

  function searchPeople(draft: MentionMenuState) {
    if (engine) {
      engine.searchPeople(draft);
      return;
    }
    const target = draft.target;
    const source = directory;
    if (!target || !source) {
      return;
    }
    cancelSearch();
    draft.search = { kind: "loading" };
    const requestGeneration = generation;
    const deadline = Date.now() + 150;
    void engineImport.load().then(
      () => {
        if (requestGeneration !== generation || directory !== source || !latestInput) {
          return;
        }
        const input = latestInput;
        setState((next) => {
          const current = findMentionTarget(input.value, input.selectionStart);
          if (
            !next.target ||
            !current ||
            current.start !== next.target.start ||
            current.query !== next.target.query ||
            input.value !== next.target.value ||
            input.selectionEnd > next.target.end
          ) {
            close(next);
            return;
          }
          // Import time overlaps the original debounce; never start a second 150 ms wait.
          engine!.searchPeople(next, Math.max(0, deadline - Date.now()));
        });
      },
      () => {
        if (requestGeneration === generation && directory === source) {
          setState((next) => {
            next.search = { kind: "error", reason: "unavailable" };
          });
        }
      },
    );
  }

  function searchPlugins(draft: MentionMenuState) {
    if (engine) {
      engine.searchPlugins(draft);
      return;
    }
    const target = draft.target;
    const source = pluginSource;
    if (!target || target.start !== 0 || !source) {
      return;
    }
    pluginGeneration += 1;
    draft.pluginSearch = { kind: "loading" };
    const requestGeneration = pluginGeneration;
    void engineImport.load().then(
      () => {
        if (requestGeneration !== pluginGeneration || pluginSource !== source || !latestInput) {
          return;
        }
        const input = latestInput;
        setState((next) => {
          const current = eligibleTarget(input.value, input.selectionStart);
          if (
            !next.target ||
            !current ||
            current.start !== 0 ||
            current.start !== next.target.start ||
            current.query !== next.target.query ||
            input.value !== next.target.value ||
            input.selectionEnd > next.target.end
          ) {
            return;
          }
          engine!.searchPlugins(next);
        });
      },
      () => {
        if (requestGeneration === pluginGeneration && pluginSource === source) {
          setState((next) => {
            next.pluginSearch = { kind: "ready", plugins: [] };
          });
        }
      },
    );
  }

  function visibleUsers(draft: MentionMenuState, host?: HumanMentionMenuHost) {
    const limited = host ? host.getMentions().length >= MAX_HUMAN_MENTIONS : false;
    return !limited && draft.search?.kind === "ready" ? draft.search.result.users : [];
  }

  function visiblePlugins(draft: MentionMenuState) {
    return draft.target?.start === 0 && draft.pluginSearch?.kind === "ready"
      ? draft.pluginSearch.plugins
      : [];
  }

  // The invite row follows the people once they load, and never past the mention limit.
  function canInviteNew(draft: MentionMenuState, host?: HumanMentionMenuHost) {
    const limited = host ? host.getMentions().length >= MAX_HUMAN_MENTIONS : false;
    return directory?.inviteNew === true && draft.search?.kind === "ready" && !limited;
  }

  function optionIdAt(
    paneId: string,
    draft: MentionMenuState,
    index: number,
    host?: HumanMentionMenuHost,
  ): string | null {
    const users = visibleUsers(draft, host);
    if (index >= 0 && index < users.length) {
      return paneDomId(paneId, `mention-option-${index}`);
    }
    const invites = canInviteNew(draft, host);
    const inviteOffset = invites ? 1 : 0;
    if (invites && index === users.length) {
      return paneDomId(paneId, "mention-option-invite");
    }
    const plugins = visiblePlugins(draft);
    const pluginIndex = index - users.length - inviteOffset;
    if (pluginIndex >= 0 && pluginIndex < plugins.length) {
      return paneDomId(paneId, `mention-option-${index}`);
    }
    return null;
  }

  function handleKeydown(event: KeyboardEvent, host: HumanMentionMenuHost) {
    let handled = false;
    setState((draft) => {
      if (!draft.target || event.defaultPrevented || event.isComposing || event.keyCode === 229) {
        return;
      }
      const users = visibleUsers(draft, host);
      const invites = canInviteNew(draft, host);
      const inviteOffset = invites ? 1 : 0;
      const plugins = visiblePlugins(draft);
      if (draft.search?.kind === "error" && plugins.length === 0 && event.key === "Tab") {
        return;
      }
      const total = users.length + inviteOffset + plugins.length;
      handled = handleComposerMenuKeydown(event, {
        count: total,
        index: draft.index,
        consumeEmpty: true,
        close: () => close(draft),
        move: (index) => {
          draft.index = index;
          const pluginIndex = index - users.length - inviteOffset;
          draft.selectedProfileId = users[index]?.profileId;
          draft.selectedPluginId = pluginIndex >= 0 ? plugins[pluginIndex]?.id : undefined;
          return optionIdAt(host.paneId, draft, index, host);
        },
        select: () => {
          if (users[draft.index]) {
            engine?.select(draft, users[draft.index]!, host);
            return;
          }
          if (invites && draft.index === users.length) {
            engine?.inviteNew(draft, host);
            return;
          }
          const plugin = plugins[draft.index - users.length - inviteOffset];
          if (plugin) {
            engine?.selectPlugin(draft, plugin, host);
          }
        },
      });
    });
    return handled;
  }

  function externalAccess(
    getCurrent: () =>
      | { directory: HumanMentionDirectory | undefined; host: HumanMentionMenuHost | undefined }
      | undefined,
  ): HumanMentionAccess {
    return {
      read: (query) => engine?.externalAccess(getCurrent).read(query) ?? null,
      request: async (query) => {
        if (!engine) {
          const current = getCurrent();
          if (!current?.host) {
            return null;
          }
          syncDirectory(current.directory);
          const source = directory;
          if (!source) {
            return null;
          }
          await engineImport.load();
          if (directory !== source || !matchesDirectory(getCurrent()?.directory)) {
            return null;
          }
        }
        return engine!.externalAccess(getCurrent).request(query);
      },
    };
  }

  return {
    get open() {
      return state.target !== null;
    },
    get hasDirectory() {
      return directory !== undefined;
    },
    get hasPluginSource() {
      return pluginSource !== undefined;
    },
    state,
    selectedAvatarUrls,
    selectedInviteOptions,
    externalAccess,
    syncDirectory,
    syncPluginSource,
    update: (input: MentionInput, intent: MentionIntent = "selection") =>
      setState((draft) => update(draft, input, intent)),
    close: () => setState(close),
    dispose,
    handleKeydown,
    canInviteNew: (host: HumanMentionMenuHost) => canInviteNew(state, host),
    pluginBaseIndex: (host?: HumanMentionMenuHost) =>
      visibleUsers(state, host).length + (canInviteNew(state, host) ? 1 : 0),
    activeId: (paneId: string, host?: HumanMentionMenuHost) =>
      optionIdAt(paneId, state, state.index, host),
    activeLabel: (host?: HumanMentionMenuHost) => {
      const users = visibleUsers(state, host);
      if (users[state.index]) {
        return users[state.index]!.displayName;
      }
      const invites = canInviteNew(state, host);
      const inviteOffset = invites ? 1 : 0;
      if (invites && state.index === users.length) {
        return t("chat.mentions.inviteNew");
      }
      const plugins = visiblePlugins(state);
      return plugins[state.index - users.length - inviteOffset]?.name ?? "";
    },
    inviteNew: (host: HumanMentionMenuHost) => setState((draft) => engine?.inviteNew(draft, host)),
    select: (person: MentionPerson, host: HumanMentionMenuHost) =>
      setState((draft) => engine?.select(draft, person, host)),
    selectPlugin: (plugin: PluginCatalogEntry, host: HumanMentionMenuHost) =>
      setState((draft) => engine?.selectPlugin(draft, plugin, host)),
    hover: (index: number, profileId: string) =>
      setState((draft) =>
        Object.assign(draft, { index, selectedProfileId: profileId, selectedPluginId: undefined }),
      ),
    hoverPlugin: (index: number, pluginId: string) =>
      setState((draft) =>
        Object.assign(draft, { index, selectedProfileId: undefined, selectedPluginId: pluginId }),
      ),
    hoverInvite: (host?: HumanMentionMenuHost) =>
      setState((draft) => {
        if (canInviteNew(draft, host)) {
          Object.assign(draft, {
            index: visibleUsers(draft, host).length,
            selectedProfileId: undefined,
            selectedPluginId: undefined,
          });
        }
      }),
    retry: () => setState(searchPeople),
  };
}

export type HumanMentionMenu = ReturnType<typeof createHumanMentionMenu>;
