import type { UsersMentionableParams, UsersMentionableResult } from "@openclaw/gateway-protocol";
import { createStore } from "solid-js";
import { findMarkdownCodeRegions } from "../../../../../packages/markdown-core/src/markdown-code-regions.js";
import type { GatewayBrowserClient } from "../../../api/gateway.ts";
import { handleComposerMenuKeydown } from "../../../components/composer-menu.ts";
import type { HumanMention } from "../../../lib/chat/chat-types.ts";
import { MAX_HUMAN_MENTIONS } from "../../../lib/chat/human-mentions.ts";
import { composerInputHasFocus } from "../../../lib/composer-input.ts";
import { createIdleImport } from "../../../lib/idle-import.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import { paneDomId } from "./chat-composer-dom.ts";

export type HumanMentionDirectory = {
  client: GatewayBrowserClient;
  ownerKey: string;
  connectionEpoch?: number;
  params: UsersMentionableParams;
  inviteAccessAvailable?: boolean;
  inviteNew?: boolean;
  members?: readonly { identityId: string }[];
};

type MentionScope = Pick<HumanMentionDirectory, "ownerKey" | "params">;

function sameMentionScope(a: MentionScope | undefined, b: MentionScope | undefined) {
  return a?.ownerKey === b?.ownerKey && JSON.stringify(a?.params) === JSON.stringify(b?.params);
}

export type HumanMentionMenuHost = {
  paneId: string;
  getDraft: () => string;
  getMentions: () => readonly HumanMention[];
  getTextarea: () => HTMLTextAreaElement | null;
  commitDraft: (value: string, mentions: readonly HumanMention[]) => void;
};

export type HumanMentionRead = {
  result: UsersMentionableResult;
  insert: (profileId: string) => boolean;
};

export type HumanMentionAccess = {
  read: (query?: string) => HumanMentionRead | null;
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
  const match =
    /(?:^|[\s([{])@(?! )([\p{L}\p{N}\p{M}_. -]{0,128}|[\p{L}\p{N}\p{M}_.-]+@[\p{L}\p{N}\p{M}_.-]*)$/u.exec(
      beforeCaret,
    );
  const query = match?.[1] ?? "";
  if (!match || query.length > 128) {
    return null;
  }
  const start = caret - query.length - 1;
  if (
    findMarkdownCodeRegions(value).some((region) => region.start <= start && start < region.end)
  ) {
    return null;
  }
  const suffix = /^[\p{L}\p{N}\p{M}_.-]+/u.exec(value.slice(caret))?.[0] ?? "";
  return { start, end: caret + suffix.length, query, value };
}

export type MentionPerson = UsersMentionableResult["users"][number];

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
};

export function createHumanMentionMenu(onOpenChange?: (nextOpen: boolean) => void) {
  let directory: HumanMentionDirectory | undefined;
  let offline: (MentionScope & { target?: MentionTarget }) | undefined;
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const [state, setState] = createStore<MentionMenuState>({
    target: null,
    search: null,
    index: 0,
    selectedProfileId: undefined,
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
      directory?.connectionEpoch === next?.connectionEpoch &&
      directory?.inviteAccessAvailable === next?.inviteAccessAvailable &&
      directory?.inviteNew === next?.inviteNew &&
      sameMentionScope(directory, next)
    );
  }

  function syncDirectory(next: HumanMentionDirectory | undefined, connected = true) {
    if (matchesDirectory(next)) {
      if (connected) {
        offline = undefined;
      }
      return;
    }
    const input = latestInput;
    const active = !connected && state.target ? { ...state.target } : undefined;
    const pending = next && offline && sameMentionScope(offline, next) ? offline.target : undefined;
    setState(close);
    offline =
      !connected && directory
        ? { ownerKey: directory.ownerKey, params: directory.params, target: active }
        : undefined;
    if (active) {
      latestInput = input;
    }
    directory = next ? { ...next } : undefined;
    engine?.clear();
    selectedAvatars.clear();
    selectedInviteOptions.clear();
    if (
      pending &&
      input instanceof HTMLTextAreaElement &&
      composerInputHasFocus(input) &&
      input.selectionStart === input.selectionEnd
    ) {
      setState((draft) => update(draft, input, "selection", pending));
    }
  }

  function cancelSearch() {
    generation += 1;
    clearTimeout(timer);
    timer = undefined;
  }

  function cancelPending() {
    if (offline) {
      offline.target = undefined;
    }
  }

  function close(draft: MentionMenuState) {
    cancelPending();
    const wasOpen = draft.target !== null;
    cancelSearch();
    latestInput = undefined;
    Object.assign(draft, { target: null, search: null, index: 0, selectedProfileId: undefined });
    if (wasOpen) {
      onOpenChange?.(false);
    }
  }

  function dispose() {
    cancelSearch();
    directory = undefined;
    offline = undefined;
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
    pending?: MentionTarget,
  ) {
    latestInput = input;
    const { value, selectionStart: caret, selectionEnd } = input;
    const visible = draft.target;
    const previous = pending ?? offline?.target ?? visible;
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
    const target =
      directory || (offline && (previous || intent === "trigger"))
        ? findMentionTarget(value, caret)
        : null;
    const leftTarget =
      intent === "selection" &&
      previous !== null &&
      (value !== previous.value || target?.start !== previous.start || selectionEnd > previous.end);
    const continuesTarget = previous && (!offline || target?.start === previous.start);
    if (!target || leftTarget || (!continuesTarget && intent !== "trigger")) {
      if (previous) {
        close(draft);
      }
      return;
    }
    if (previous?.start === target.start && intent !== "trigger") {
      target.end = Math.max(target.end, previous.end + value.length - previous.value.length);
    }
    if (offline) {
      offline.target = target;
      return;
    }
    if (visible?.start !== target.start) {
      draft.selectedProfileId = undefined;
    }
    draft.target = target;
    if (visible?.start !== target.start || visible.query !== target.query) {
      searchPeople(draft);
    }
    if (!visible) {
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

  function activeId(menu: MentionMenuState, paneId: string) {
    if (menu.search?.kind !== "ready") {
      return null;
    }
    const users = menu.search.result.users;
    return users[menu.index]
      ? paneDomId(paneId, `mention-option-${menu.index}`)
      : directory?.inviteNew && menu.index === users.length
        ? paneDomId(paneId, "mention-option-invite")
        : null;
  }

  function handleKeydown(event: KeyboardEvent, host: HumanMentionMenuHost) {
    if (event.key === "Escape") {
      cancelPending();
    }
    let handled = false;
    setState((draft) => {
      if (!draft.target || event.defaultPrevented || event.isComposing || event.keyCode === 229) {
        return;
      }
      if (draft.search?.kind === "error" && event.key === "Tab") {
        return;
      }
      const users = draft.search?.kind === "ready" ? draft.search.result.users : [];
      const invites = canInviteNew(draft, host);
      handled = handleComposerMenuKeydown(event, {
        count: users.length + (invites ? 1 : 0),
        index: draft.index,
        consumeEmpty: true,
        close: () => close(draft),
        move: (index) => {
          draft.index = index;
          draft.selectedProfileId = users[index]?.profileId;
          return activeId(draft, host.paneId);
        },
        select: () =>
          users[draft.index]
            ? engine?.select(draft, users[draft.index]!, host)
            : engine?.inviteNew(draft, host),
      });
    });
    return handled;
  }

  function canInviteNew(draft: MentionMenuState, host: HumanMentionMenuHost) {
    return (
      directory?.inviteNew === true &&
      draft.search?.kind === "ready" &&
      host.getMentions().length < MAX_HUMAN_MENTIONS
    );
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
    update: (input: MentionInput, intent: MentionIntent = "selection") =>
      setState((draft) => update(draft, input, intent)),
    cancelPending,
    close: () => setState(close),
    dispose,
    handleKeydown,
    canInviteNew: (host: HumanMentionMenuHost) => canInviteNew(state, host),
    activeId: (paneId: string) => activeId(state, paneId),
    activeLabel: () =>
      state.search?.kind !== "ready"
        ? ""
        : (state.search.result.users[state.index]?.displayName ??
          (directory?.inviteNew && state.index === state.search.result.users.length
            ? t("chat.mentions.inviteNew")
            : "")),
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
    retry: () => setState(searchPeople),
  };
}

export type HumanMentionMenu = ReturnType<typeof createHumanMentionMenu>;
