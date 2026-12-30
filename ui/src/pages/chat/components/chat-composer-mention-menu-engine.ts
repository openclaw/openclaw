import { ConnectErrorDetailCodes } from "@openclaw/gateway-client/browser";
import type {
  PluginCatalogEntry,
  PluginsListResult,
  UsersMentionableResult,
} from "@openclaw/gateway-protocol";
import type { StoreSetter } from "solid-js";
import {
  GatewayRequestError,
  resolveGatewayErrorDetailCode,
} from "../../../api/gateway-connect-errors.ts";
import { retryControlUiImport } from "../../../app/stale-chunk-reload.ts";
import { MAX_HUMAN_MENTIONS, updateHumanMentions } from "../../../lib/chat/human-mentions.ts";
import { rankPluginMentions } from "../../../lib/chat/plugin-mentions.ts";
import { focusComposerInput, selectComposerInput } from "../../../lib/composer-input.ts";
import {
  findMentionTarget,
  type HumanMentionAccess,
  type HumanMentionDirectory,
  type HumanMentionMenuHost,
  type HumanMentionRead,
  type MentionInput,
  type MentionIntent,
  type MentionMenuState,
  type MentionPerson,
  type MentionPluginSource,
  type MentionTarget,
} from "./chat-composer-mention-menu-state.ts";

export type MentionEngineOwner = {
  notifyInvite?: () => void;
  directory: HumanMentionDirectory | undefined;
  readonly pluginSource: MentionPluginSource | undefined;
  readonly generation: number;
  readonly pluginGeneration: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  setState: StoreSetter<MentionMenuState>;
  selectedAvatars: Map<string, string>;
  selectedInviteOptions: Map<string, NonNullable<MentionPerson["inviteAccessOptions"]>>;
  cancelSearch: () => void;
  update: (draft: MentionMenuState, input: MentionInput, intent?: MentionIntent) => void;
  close: (draft: MentionMenuState) => void;
  syncDirectory: (next: HumanMentionDirectory | undefined) => void;
  matchesDirectory: (next: HumanMentionDirectory | undefined) => boolean;
};

const MENTION_RESULTS_FRESH_MS = 5 * 60_000;
const MENTION_RESULTS_MAX_AGE_MS = 30 * 60_000;
const MENTION_REFRESH_RETRY_MS = 30_000;
const MENTION_REQUEST_TIMEOUT_MS = 15_000;
const MAX_CACHED_MENTION_QUERIES = 16;

type MentionResultSnapshot = {
  result: UsersMentionableResult;
  fetchedAt: number;
  refreshAfter: number;
};

export function createHumanMentionEngine(owner: MentionEngineOwner) {
  const results = new Map<string, MentionResultSnapshot>();
  const requests = new Map<string, Promise<UsersMentionableResult>>();
  let pluginCache: { ownerKey: string; entries: readonly PluginCatalogEntry[] } | undefined;
  let pluginInFlight:
    | { ownerKey: string; promise: Promise<readonly PluginCatalogEntry[] | null> }
    | undefined;

  function reconcileSelection(draft: MentionMenuState) {
    const users = draft.search?.kind === "ready" ? draft.search.result.users : [];
    const inviteOffset =
      owner.directory?.inviteNew === true && draft.search?.kind === "ready" ? 1 : 0;
    const plugins =
      draft.target?.start === 0 && draft.pluginSearch?.kind === "ready"
        ? draft.pluginSearch.plugins
        : [];
    if (draft.selectedPluginId) {
      const pluginIndex = plugins.findIndex((plugin) => plugin.id === draft.selectedPluginId);
      if (pluginIndex >= 0) {
        draft.index = users.length + inviteOffset + pluginIndex;
        draft.selectedProfileId = undefined;
        return;
      }
      draft.selectedPluginId = undefined;
    }
    if (draft.selectedProfileId) {
      const userIndex = users.findIndex((user) => user.profileId === draft.selectedProfileId);
      if (userIndex >= 0) {
        draft.index = userIndex;
        return;
      }
    }
    if (users.length > 0) {
      draft.index = 0;
      draft.selectedProfileId = users[0]?.profileId;
      draft.selectedPluginId = undefined;
      return;
    }
    if (inviteOffset > 0) {
      draft.index = 0;
      draft.selectedProfileId = undefined;
      draft.selectedPluginId = undefined;
      return;
    }
    // Only an explicit choice pins a plugin; the default highlight stays on the first row.
    draft.index = 0;
    draft.selectedProfileId = undefined;
    draft.selectedPluginId = undefined;
  }

  function showResults(draft: MentionMenuState, result: UsersMentionableResult) {
    draft.search = { kind: "ready", result };
    reconcileSelection(draft);
  }

  function showPluginResults(draft: MentionMenuState, entries: readonly PluginCatalogEntry[]) {
    if (!draft.target || draft.target.start !== 0) {
      draft.pluginSearch = null;
      draft.selectedPluginId = undefined;
      return;
    }
    const ranked = rankPluginMentions(entries, draft.target.query);
    draft.pluginSearch = { kind: "ready", plugins: ranked };
    reconcileSelection(draft);
  }

  function requestPlugins(
    source: MentionPluginSource,
  ): Promise<readonly PluginCatalogEntry[] | null> {
    if (pluginCache?.ownerKey === source.ownerKey) {
      return Promise.resolve(pluginCache.entries);
    }
    if (pluginInFlight?.ownerKey === source.ownerKey) {
      return pluginInFlight.promise;
    }
    const ownerKey = source.ownerKey;
    const promise = source.client
      .request<PluginsListResult>("plugins.list", {}, { timeoutMs: MENTION_REQUEST_TIMEOUT_MS })
      .then((result) => {
        if (owner.pluginSource === source && owner.pluginSource.ownerKey === ownerKey) {
          pluginCache = { ownerKey, entries: result.plugins };
        }
        return result.plugins as readonly PluginCatalogEntry[];
      })
      .catch(() => null)
      .finally(() => {
        if (pluginInFlight?.promise === promise) {
          pluginInFlight = undefined;
        }
      });
    pluginInFlight = { ownerKey, promise };
    return promise;
  }

  function searchPlugins(draft: MentionMenuState) {
    const target = draft.target;
    const source = owner.pluginSource;
    if (!target || target.start !== 0 || !source) {
      draft.pluginSearch = null;
      draft.selectedPluginId = undefined;
      return;
    }
    if (pluginCache?.ownerKey === source.ownerKey) {
      showPluginResults(draft, pluginCache.entries);
      return;
    }
    draft.pluginSearch = { kind: "loading" };
    const requestGeneration = owner.pluginGeneration;
    void requestPlugins(source).then((entries) => {
      if (requestGeneration !== owner.pluginGeneration || owner.pluginSource !== source) {
        return;
      }
      owner.setState((next) => showPluginResults(next, entries ?? []));
    });
  }

  function cachedResult(query: string) {
    const cached = results.get(query);
    if (cached && Date.now() - cached.fetchedAt >= MENTION_RESULTS_MAX_AGE_MS) {
      results.delete(query);
      return undefined;
    }
    return cached;
  }

  function requestPeople(query: string, source: HumanMentionDirectory) {
    let request = requests.get(query);
    if (!request) {
      const cached = cachedResult(query);
      if (cached) {
        cached.refreshAfter = Date.now() + MENTION_REFRESH_RETRY_MS;
      }
      request = source.client
        .request<UsersMentionableResult>(
          "users.mentionable",
          { ...source.params, query },
          { timeoutMs: MENTION_REQUEST_TIMEOUT_MS },
        )
        .then((result) => {
          if (owner.directory === source) {
            results.delete(query);
            if (results.size === MAX_CACHED_MENTION_QUERIES) {
              results.delete(results.keys().next().value!);
            }
            const fetchedAt = Date.now();
            results.set(query, {
              result,
              fetchedAt,
              refreshAfter: fetchedAt + MENTION_RESULTS_FRESH_MS,
            });
          }
          return result;
        })
        .catch((error: unknown) => {
          const profileUnavailable =
            error instanceof GatewayRequestError &&
            resolveGatewayErrorDetailCode(error) ===
              ConnectErrorDetailCodes.AUTHENTICATED_PROFILE_UNAVAILABLE;
          const rejected =
            error instanceof GatewayRequestError &&
            (error.gatewayCode !== "UNAVAILABLE" || profileUnavailable);
          if (owner.directory === source && rejected) {
            results.clear();
            requests.clear();
            owner.directory = { ...source };
            owner.cancelSearch();
            owner.setState((next) => {
              if (next.target) {
                next.search = {
                  kind: "error",
                  reason: profileUnavailable
                    ? "profileUnavailable"
                    : error.gatewayCode === "FORBIDDEN"
                      ? "accessDenied"
                      : "rejected",
                };
                reconcileSelection(next);
              }
            });
          }
          throw error;
        })
        .finally(() => {
          if (owner.directory === source) {
            requests.delete(query);
          }
        });
      requests.set(query, request);
    }
    return request;
  }

  function searchPeople(draft: MentionMenuState, delay = 150) {
    const target = draft.target;
    const source = owner.directory;
    if (!target || !source) {
      return;
    }
    owner.cancelSearch();
    const query = target.query;
    const cached = cachedResult(query);
    if (cached) {
      showResults(draft, cached.result);
      if (Date.now() < cached.refreshAfter && !requests.has(query)) {
        return;
      }
    } else {
      draft.search = { kind: "loading" };
    }
    const requestGeneration = owner.generation;
    const run = () => {
      owner.timer = undefined;
      const refreshed = results.get(query);
      if (refreshed && refreshed !== cached && Date.now() < refreshed.refreshAfter) {
        owner.setState((next) => showResults(next, refreshed.result));
        return;
      }
      const request = requestPeople(query, source);
      void request.then(
        (result) => {
          if (requestGeneration === owner.generation) {
            owner.setState((next) => showResults(next, result));
          }
        },
        () => {
          if (requestGeneration === owner.generation && !cached) {
            owner.setState((next) => {
              next.search = { kind: "error", reason: "unavailable" };
              reconcileSelection(next);
            });
          }
        },
      );
    };
    if (delay > 0) {
      owner.timer = setTimeout(run, delay);
    } else {
      run();
    }
  }

  function select(draft: MentionMenuState, person: MentionPerson, host: HumanMentionMenuHost) {
    const textarea = host.getTextarea();
    const current = textarea?.value ?? host.getDraft();
    owner.update(
      draft,
      textarea ?? { value: current, selectionStart: current.length, selectionEnd: current.length },
    );
    if (draft.target) {
      insert(draft, person, host, draft.target);
    }
  }

  function selectPlugin(
    draft: MentionMenuState,
    plugin: PluginCatalogEntry,
    host: HumanMentionMenuHost,
  ) {
    const textarea = host.getTextarea();
    const current = textarea?.value ?? host.getDraft();
    owner.update(
      draft,
      textarea ?? { value: current, selectionStart: current.length, selectionEnd: current.length },
    );
    if (draft.target?.start === 0) {
      insertPlugin(draft, plugin, host, draft.target);
    }
  }

  function insertPlugin(
    draft: MentionMenuState,
    plugin: PluginCatalogEntry,
    host: HumanMentionMenuHost,
    target: MentionTarget,
  ) {
    const textarea = host.getTextarea();
    const current = textarea?.value ?? host.getDraft();
    if (current !== target.value || target.start !== 0) {
      return false;
    }
    const replacement = `@${plugin.id} `;
    const next = `${current.slice(0, target.start)}${replacement}${current.slice(target.end)}`;
    const mentions = updateHumanMentions(current, next, host.getMentions(), {
      value: current,
      start: target.start,
      end: target.end,
      inputType: "insertReplacementText",
    });
    host.commitDraft(next, mentions);
    const caret = target.start + replacement.length;
    owner.close(draft);
    const source = owner.pluginSource;
    queueMicrotask(() => {
      if (owner.pluginSource !== source || host.getTextarea() !== textarea) {
        return;
      }
      const currentTextarea = host.getTextarea();
      focusComposerInput(currentTextarea, { preventScroll: true });
      selectComposerInput(currentTextarea, caret, caret);
    });
    return true;
  }

  function insert(
    draft: MentionMenuState,
    person: MentionPerson,
    host: HumanMentionMenuHost,
    selection: MentionTarget | null,
    access?: NonNullable<MentionPerson["inviteAccessOptions"]>[number],
  ) {
    const textarea = host.getTextarea();
    const current = textarea?.value ?? host.getDraft();
    let target = selection;
    let prefix = "";
    if (!target && textarea) {
      const start = textarea.selectionStart;
      const end = textarea.selectionEnd;
      prefix = start && !/[\s([{]/u.test(current[start - 1]!) ? " " : "";
      const candidate = current.slice(0, start) + prefix + "@" + current.slice(end);
      if (findMentionTarget(candidate, start + prefix.length + 1)) {
        target = { start, end, value: current, query: "" };
      }
    }
    if (!target || current !== target.value || host.getMentions().length >= MAX_HUMAN_MENTIONS) {
      return false;
    }
    const label = `@${person.displayName}`;
    const replacement = `${prefix}${label} `;
    const next = `${current.slice(0, target.start)}${replacement}${current.slice(target.end)}`;
    const mentions = [
      ...updateHumanMentions(current, next, host.getMentions(), {
        value: current,
        start: target.start,
        end: target.end,
        inputType: "insertReplacementText",
      }),
      {
        profileId: person.profileId,
        ...(owner.directory?.inviteAccessAvailable && person.inviteAccessOptions?.length
          ? {
              access:
                access ??
                host
                  .getMentions()
                  .find((mention) => mention.profileId === person.profileId && mention.access)
                  ?.access ??
                ("read" as const),
            }
          : {}),
        start: target.start + prefix.length,
        end: target.start + prefix.length + label.length,
      },
    ].toSorted((a, b) => a.start - b.start);
    for (const profileId of owner.selectedAvatars.keys()) {
      if (!mentions.some((mention) => mention.profileId === profileId)) {
        owner.selectedAvatars.delete(profileId);
      }
    }
    if (person.avatarUrl) {
      owner.selectedAvatars.set(person.profileId, person.avatarUrl);
    } else {
      owner.selectedAvatars.delete(person.profileId);
    }
    if (owner.directory?.inviteAccessAvailable && person.inviteAccessOptions?.length) {
      owner.selectedInviteOptions.set(person.profileId, person.inviteAccessOptions);
    } else {
      owner.selectedInviteOptions.delete(person.profileId);
    }
    host.commitDraft(next, mentions);
    const caret = target.start + replacement.length;
    owner.close(draft);
    const source = owner.directory;
    queueMicrotask(() => {
      if (owner.directory !== source || host.getTextarea() !== textarea) {
        return;
      }
      const currentTextarea = host.getTextarea();
      focusComposerInput(currentTextarea, { preventScroll: true });
      selectComposerInput(currentTextarea, caret, caret);
    });
    return true;
  }

  function inviteNew(draft: MentionMenuState, host: HumanMentionMenuHost) {
    const target = draft.target;
    const source = owner.directory;
    if (!target || !source?.inviteNew) {
      return;
    }
    owner.close(draft);
    void retryControlUiImport(() => import("./chat-composer-mention-invite.ts"))
      .then(({ inviteFromComposer }) =>
        inviteFromComposer({
          owner,
          source,
          target,
          host,
          timeoutMs: MENTION_REQUEST_TIMEOUT_MS,
          invalidate: (email) => results.delete(email),
          insert,
        }),
      )
      .catch((error: unknown) => {
        if (typeof reportError === "function") {
          reportError(error);
        } else {
          throw error;
        }
      });
  }

  function externalAccess(
    getCurrent: () =>
      | { directory: HumanMentionDirectory | undefined; host: HumanMentionMenuHost | undefined }
      | undefined,
  ): HumanMentionAccess {
    const resolveHost = (sync: boolean) => {
      const current = getCurrent();
      if (!current) {
        return undefined;
      }
      if (sync) {
        owner.syncDirectory(current.directory);
      } else if (!owner.matchesDirectory(current.directory)) {
        return undefined;
      }
      return current.host;
    };
    const read = (query = ""): HumanMentionRead | null => {
      if (!resolveHost(false)) {
        return null;
      }
      const source = owner.directory;
      const cached = cachedResult(query);
      if (!source || !cached) {
        return null;
      }
      return {
        result: cached.result,
        insert: (profileId) => {
          const host = resolveHost(true);
          if (!host || owner.directory !== source) {
            return false;
          }
          const person = cachedResult(query)?.result.users.find(
            (user) => user.profileId === profileId,
          );
          const textarea = host.getTextarea();
          if (!person || !textarea || textarea.disabled || textarea.readOnly) {
            return false;
          }
          let inserted = false;
          owner.setState((draft) => {
            owner.update(draft, textarea);
            inserted = insert(draft, person, host, draft.target);
          });
          return inserted;
        },
      };
    };
    return {
      read,
      request: async (query = "") => {
        if (!resolveHost(true) || !owner.directory) {
          return null;
        }
        const source = owner.directory;
        const cached = cachedResult(query);
        if (!cached || Date.now() >= cached.refreshAfter || requests.has(query)) {
          await requestPeople(query, source);
        }
        if (!resolveHost(false) || owner.directory !== source) {
          return null;
        }
        return read(query);
      },
    };
  }

  return {
    searchPeople,
    searchPlugins,
    select,
    selectPlugin,
    inviteNew,
    externalAccess,
    clear() {
      results.clear();
      requests.clear();
      owner.notifyInvite?.();
    },
    clearPlugins() {
      pluginCache = undefined;
      pluginInFlight = undefined;
    },
  };
}
