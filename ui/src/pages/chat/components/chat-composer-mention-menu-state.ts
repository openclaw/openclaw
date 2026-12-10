import type { UsersMentionableParams, UsersMentionableResult } from "@openclaw/gateway-protocol";
import { createStore } from "solid-js";
import { findMarkdownCodeRegions } from "../../../../../packages/markdown-core/src/markdown-code-regions.js";
import type { GatewayBrowserClient } from "../../../api/gateway.ts";
import type { GatewayAgentRow } from "../../../api/types.ts";
import { handleComposerMenuKeydown } from "../../../components/composer-menu.ts";
import { rankAgentMentions, type MentionAgentRow } from "../../../lib/chat/agent-mention-menu.ts";
import { AGENT_MENTION_LIMIT, readAgentReferences } from "../../../lib/chat/agent-references.ts";
import type { HumanMention } from "../../../lib/chat/chat-types.ts";
import { MAX_HUMAN_MENTIONS, updateHumanMentions } from "../../../lib/chat/human-mentions.ts";
import { focusComposerInput, selectComposerInput } from "../../../lib/composer-input.ts";
import { createIdleImport } from "../../../lib/idle-import.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import { paneDomId } from "./chat-composer-dom.ts";

export type HumanMentionDirectory = {
  client: GatewayBrowserClient;
  ownerKey: string;
  params: UsersMentionableParams;
  inviteAccessAvailable?: boolean;
  /** This owner can invite someone new to the claw from the picker. */
  inviteNew?: boolean;
  members?: readonly { identityId: string }[];
};

/** Roster-backed agent suggestions are synchronous: no request, just the current `agents.list`. */
export type MentionAgentSource = {
  /** Changes when the roster's owner (connection or session agent) changes, not on every refresh. */
  ownerKey: string;
  agents: readonly GatewayAgentRow[];
  /** The session's own agent is never offered. */
  selfAgentId?: string;
  /** Ids a plugin owns at the start of the draft; those agents are hidden there only. */
  pluginIds?: ReadonlySet<string>;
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
  index: number;
  selectedProfileId: string | undefined;
  agents: readonly MentionAgentRow[];
};

/** One bounded suggestion lifecycle shared by existing- and new-session composers. */
export function createHumanMentionMenu(onOpenChange?: (nextOpen: boolean) => void) {
  let directory: HumanMentionDirectory | undefined;
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const [state, setState] = createStore<MentionMenuState>({
    target: null,
    search: null,
    index: 0,
    selectedProfileId: undefined,
    agents: [],
  });
  let agentSource: MentionAgentSource | undefined;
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
        get generation() {
          return generation;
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
      directory?.inviteAccessAvailable === next?.inviteAccessAvailable &&
      directory?.inviteNew === next?.inviteNew &&
      JSON.stringify(directory?.params) === JSON.stringify(next?.params)
    );
  }

  function syncDirectory(next: HumanMentionDirectory | undefined) {
    // Results are query snapshots: unrelated session/presence traffic must not cancel typing.
    // Owner changes fence them here; admission rechecks current recipient visibility.
    if (matchesDirectory(next)) {
      return;
    }
    setState(close);
    engine?.clear();
    selectedAvatars.clear();
    selectedInviteOptions.clear();
    // Each lifetime owns a fresh descriptor, even if a caller reuses A after A → B → A.
    // Old requests must never become current again or retire a replacement query.
    directory = next ? { ...next } : undefined;
  }

  function syncAgentSource(next: MentionAgentSource | undefined) {
    if (agentSource?.ownerKey !== next?.ownerKey) {
      setState(close);
    }
    // The roster may refresh while the menu is open; suggestions re-rank on the next edit.
    agentSource = next;
  }

  function rankAgents(value: string, target: MentionTarget): readonly MentionAgentRow[] {
    const source = agentSource;
    if (!source) {
      return [];
    }
    const references = readAgentReferences(value, source.agents, {
      selfAgentId: source.selfAgentId,
      pluginIds: source.pluginIds,
    });
    // A full message cannot take another agent; People keeps working.
    if (references.length >= AGENT_MENTION_LIMIT) {
      return [];
    }
    return rankAgentMentions(source.agents, target.query, {
      selfAgentId: source.selfAgentId,
      hiddenIds: target.start === 0 ? source.pluginIds : undefined,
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
    latestInput = undefined;
    Object.assign(draft, {
      target: null,
      search: null,
      index: 0,
      selectedProfileId: undefined,
      agents: [],
    });
    if (wasOpen) {
      onOpenChange?.(false);
    }
  }

  function dispose() {
    cancelSearch();
    directory = undefined;
    latestInput = undefined;
    engineImport.dispose();
    engine?.clear();
    selectedAvatars.clear();
    selectedInviteOptions.clear();
  }

  function update(
    draft: MentionMenuState,
    input: MentionInput,
    intent: MentionIntent = "selection",
  ) {
    latestInput = input;
    const { value, selectionStart: caret, selectionEnd } = input;
    const target = directory || agentSource ? findMentionTarget(value, caret) : null;
    const agents = target ? rankAgents(value, target) : [];
    // Only typing may extend a full-name query. Moving into untouched prose or
    // another @ must retire the current invocation, not start a different search.
    const previous = draft.target;
    const leftTarget =
      intent === "selection" &&
      previous !== null &&
      (value !== previous.value || target?.start !== previous.start || selectionEnd > previous.end);
    // Without a people directory, an @ with no matching agent has nothing to show.
    if (
      !target ||
      leftTarget ||
      (!previous && intent !== "trigger") ||
      (!directory && !agents.length)
    ) {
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
    }
    draft.target = target;
    draft.agents = agents;
    if (directory && (previous?.start !== target.start || previous.query !== target.query)) {
      searchPeople(draft);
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

  function handleKeydown(event: KeyboardEvent, host: HumanMentionMenuHost) {
    let handled = false;
    setState((draft) => {
      if (!draft.target || event.defaultPrevented || event.isComposing || event.keyCode === 229) {
        return;
      }
      if (draft.search?.kind === "error" && event.key === "Tab" && !draft.agents.length) {
        return;
      }
      const users = draft.search?.kind === "ready" ? draft.search.result.users : [];
      const invites = canInviteNew(draft, host);
      // Navigation order matches the groups on screen: people, their invite row, then agents.
      const firstAgent = users.length + (invites ? 1 : 0);
      handled = handleComposerMenuKeydown(event, {
        count: firstAgent + draft.agents.length,
        index: draft.index,
        consumeEmpty: true,
        close: () => close(draft),
        move: (index) => {
          draft.index = index;
          draft.selectedProfileId = users[index]?.profileId;
          if (users[index]) {
            return paneDomId(host.paneId, `mention-option-${index}`);
          }
          if (invites && index === users.length) {
            return paneDomId(host.paneId, "mention-option-invite");
          }
          return draft.agents[index - firstAgent]
            ? paneDomId(host.paneId, `mention-agent-${index - firstAgent}`)
            : null;
        },
        select: () => {
          if (users[draft.index]) {
            return engine?.select(draft, users[draft.index]!, host);
          }
          if (invites && draft.index === users.length) {
            return engine?.inviteNew(draft, host);
          }
          const agent = draft.agents[draft.index - firstAgent];
          return agent ? selectAgent(draft, agent, host) : undefined;
        },
      });
    });
    return handled;
  }

  // The invite row follows the people once they load, and never past the mention limit.
  function canInviteNew(draft: MentionMenuState, host: HumanMentionMenuHost) {
    return (
      directory?.inviteNew === true &&
      draft.search?.kind === "ready" &&
      host.getMentions().length < MAX_HUMAN_MENTIONS
    );
  }

  /** Agents are text: `@<agentId> ` replaces the typed query, and chips re-derive from it. */
  function selectAgent(
    draft: MentionMenuState,
    agent: MentionAgentRow,
    host: HumanMentionMenuHost,
  ) {
    const textarea = host.getTextarea();
    const current = textarea?.value ?? host.getDraft();
    update(
      draft,
      textarea ?? { value: current, selectionStart: current.length, selectionEnd: current.length },
    );
    const target = draft.target;
    if (!target || target.value !== current) {
      return;
    }
    const replacement = `@${agent.id} `;
    const next = `${current.slice(0, target.start)}${replacement}${current.slice(target.end)}`;
    const mentions = updateHumanMentions(current, next, host.getMentions(), {
      value: current,
      start: target.start,
      end: target.end,
      inputType: "insertReplacementText",
    });
    host.commitDraft(next, mentions);
    const caret = target.start + replacement.length;
    close(draft);
    queueMicrotask(() => {
      const currentTextarea = host.getTextarea();
      if (currentTextarea !== textarea) {
        return;
      }
      focusComposerInput(currentTextarea, { preventScroll: true });
      selectComposerInput(currentTextarea, caret, caret);
    });
  }

  function agentBase(host?: HumanMentionMenuHost) {
    const users = state.search?.kind === "ready" ? state.search.result.users.length : 0;
    const invite = host
      ? canInviteNew(state, host)
      : directory?.inviteNew === true && state.search?.kind === "ready";
    return users + (invite ? 1 : 0);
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
    state,
    selectedAvatarUrls,
    selectedInviteOptions,
    externalAccess,
    syncDirectory,
    syncAgentSource,
    update: (input: MentionInput, intent: MentionIntent = "selection") =>
      setState((draft) => update(draft, input, intent)),
    close: () => setState(close),
    dispose,
    handleKeydown,
    canInviteNew: (host: HumanMentionMenuHost) => canInviteNew(state, host),
    agentBase,
    hasPeople: () => directory !== undefined,
    activeId: (paneId: string, host?: HumanMentionMenuHost) => {
      const users = state.search?.kind === "ready" ? state.search.result.users : [];
      const base = agentBase(host);
      return users[state.index]
        ? paneDomId(paneId, `mention-option-${state.index}`)
        : state.index === users.length && base > users.length
          ? paneDomId(paneId, "mention-option-invite")
          : state.agents[state.index - base]
            ? paneDomId(paneId, `mention-agent-${state.index - base}`)
            : null;
    },
    activeLabel: (host?: HumanMentionMenuHost) => {
      const users = state.search?.kind === "ready" ? state.search.result.users : [];
      const base = agentBase(host);
      return (
        users[state.index]?.displayName ??
        (state.index === users.length && base > users.length
          ? t("chat.mentions.inviteNew")
          : (state.agents[state.index - base]?.name ?? ""))
      );
    },
    inviteNew: (host: HumanMentionMenuHost) => setState((draft) => engine?.inviteNew(draft, host)),
    select: (person: MentionPerson, host: HumanMentionMenuHost) =>
      setState((draft) => engine?.select(draft, person, host)),
    hover: (index: number, profileId: string) =>
      setState((draft) => Object.assign(draft, { index, selectedProfileId: profileId })),
    hoverInvite: () =>
      setState((draft) => {
        if (draft.search?.kind === "ready") {
          Object.assign(draft, {
            index: draft.search.result.users.length,
            selectedProfileId: undefined,
          });
        }
      }),
    selectAgent: (agent: MentionAgentRow, host: HumanMentionMenuHost) =>
      setState((draft) => selectAgent(draft, agent, host)),
    hoverAgent: (offset: number, host: HumanMentionMenuHost) =>
      setState((draft) => {
        draft.index = agentBase(host) + offset;
        draft.selectedProfileId = undefined;
      }),
    retry: () => setState(searchPeople),
  };
}

export type HumanMentionMenu = ReturnType<typeof createHumanMentionMenu>;
