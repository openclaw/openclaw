import { AsyncLocalStorage } from "node:async_hooks";
import type { BaileysEventMap, GroupMetadata, WASocket } from "baileys";
import type { createGroupMembershipChanges, ResolvedGroupRoster } from "./group-membership.js";
import type { WhatsAppSocketListen } from "./lifecycle.js";

type Groups = Record<string, GroupMetadata>;
export type GroupUpdate = Partial<GroupMetadata> | BaileysEventMap["group-participants.update"];

const startupRequest = new AsyncLocalStorage<Set<string>>();
const groupSettings: readonly (keyof GroupMetadata)[] = [
  "subject",
  "desc",
  "announce",
  "restrict",
  "inviteCode",
  "memberAddMode",
  "joinApprovalMode",
];

export function isRoleOrSettingsUpdate(update: GroupUpdate) {
  if ("action" in update) {
    return update.action === "promote" || update.action === "demote";
  }
  return !update.participants && groupSettings.some((field) => field in update);
}

export function listenForGroupMetadata(
  sock: WASocket,
  listen: WhatsAppSocketListen,
  onUpdate: (id: string, update: GroupUpdate) => boolean,
  onStartup: (groups: Groups) => void,
  onError: (error: unknown) => void,
) {
  let startup: { changed: Set<string>; buffered?: Groups } | undefined = { changed: new Set() };
  const apply = (update: GroupUpdate) => {
    if (update.id && onUpdate(update.id, update)) {
      startup?.changed.add(update.id);
    }
  };
  const detach = [
    listen("groups.upsert", (groups) => groups.forEach(apply)),
    listen("groups.update", (updates) => {
      for (const update of updates) {
        const { id, participants } = update;
        if (id && participants && startup?.changed.has(id)) {
          const immediate = startupRequest.getStore() === startup.changed;
          if (immediate || startup.buffered?.[id]?.participants === participants) {
            continue;
          }
        }
        apply(update);
      }
      if (startup?.buffered) {
        startup = undefined;
      }
    }),
    listen("group-participants.update", apply),
  ];

  const hydrate = async (changed: Set<string>) => {
    const groups = await startupRequest.run(changed, () => sock.groupFetchAllParticipating());
    if (!startup) {
      return;
    }
    if (sock.ev.isBuffering() && Object.keys(groups).length) {
      startup.buffered = groups;
    } else {
      startup = undefined;
    }
    onStartup(groups);
  };
  void hydrate(startup.changed).catch((error: unknown) => {
    startup = undefined;
    onError(error);
  });
  return () => {
    startup = undefined;
    for (const stop of detach) {
      stop();
    }
  };
}

type Publish = (roster: ResolvedGroupRoster) => void;
type RosterCheck = { publish: Publish };

export function createGroupRosterChecks(
  membership: ReturnType<typeof createGroupMembershipChanges>,
  logVerbose: (message: string) => void,
) {
  const pending = new Map<string, { done: Promise<void>; checks: Set<RosterCheck> }>();

  function resolveUpdate(meta: GroupMetadata, publish: Publish) {
    const { id } = meta;
    const queue = pending.get(id) ?? { done: Promise.resolve(), checks: new Set<RosterCheck>() };
    const check = { publish };
    queue.checks.add(check);
    const task = queue.done
      .then(async () => {
        if (pending.get(id) !== queue) {
          return;
        }
        const candidate = await membership.resolve(meta);
        if (pending.get(id) === queue && membership.check(id, candidate) === "valid") {
          check.publish(candidate.roster);
        }
      })
      .catch((error: unknown) =>
        logVerbose(`Failed to resolve group roster for ${id}: ${String(error)}`),
      )
      .finally(() => {
        queue.checks.delete(check);
        if (pending.get(id) === queue && queue.done === task) {
          pending.delete(id);
        }
      });
    queue.done = task;
    pending.set(id, queue);
  }

  function redirect(id: string, publish: Publish) {
    const checks = pending.get(id)?.checks;
    if (checks) {
      for (const check of checks) {
        check.publish = publish;
      }
      checks.clear();
    }
  }

  return {
    resolveUpdate,
    redirect,
    pending: (id: string) => pending.get(id)?.done,
    cancel: (id: string) => pending.delete(id),
    clear: () => pending.clear(),
  };
}
