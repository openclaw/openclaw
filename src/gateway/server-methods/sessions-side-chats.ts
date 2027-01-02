import { finishInterruptedSessionPurges } from "../../config/sessions/session-accessor.sqlite-lifecycle.js";
import { wasArchivedWithMainChat } from "../../config/sessions/session-entry-provenance.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { isSideChatOf, listSideChats } from "../../config/sessions/session-subagent-archive.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { KeyedAsyncQueue } from "../../plugin-sdk/keyed-async-queue.js";
import { isIncognitoSessionKey } from "../../routing/session-key.js";
import { restoreArchivedSession } from "../../sessions/session-archive-restore.js";
import { emitSessionsChanged } from "./session-change-event.js";
import { sessionLog } from "./sessions-shared.js";
import type { GatewayRequestContext } from "./types.js";

type MainChat = { agentId: string; sessionKey: string; storePath: string };
type SideChats = Awaited<ReturnType<typeof listSideChats>>;

const queue = new KeyedAsyncQueue();
const unfinishedPurges = new Map<string, Map<string, SideChats[number]["store"]>>();

const queueKey = (mainChat: MainChat) => JSON.stringify([mainChat.storePath, mainChat.sessionKey]);

function followMainChat(
  context: GatewayRequestContext,
  mainChat: MainChat,
  action: "archive" | "restore",
  run: (sideChats: SideChats) => Promise<string[]>,
): Promise<void> {
  return context.trackExecution(() =>
    queue.enqueue(queueKey(mainChat), async () => {
      try {
        const current = await readSessionEntryReadOnlyInWorker(mainChat);
        if (!current || (current.archivedAt !== undefined) !== (action === "archive")) {
          return;
        }
        const errors = await run(await listSideChats(context.getRuntimeConfig(), mainChat));
        if (errors.length > 0) {
          throw new Error(errors.join("; "));
        }
      } catch (error) {
        sessionLog.warn(
          `side chat ${action} did not finish for ${mainChat.sessionKey}: ${formatErrorMessage(error)}`,
        );
      }
    }),
  );
}

export function archiveSideChats(
  context: GatewayRequestContext,
  mainChat: MainChat,
  canManageCron: boolean,
) {
  return followMainChat(context, mainChat, "archive", async (sideChats) => {
    const active = sideChats.filter(({ entry }) => entry.archivedAt === undefined);
    if (active.length === 0) {
      return [];
    }
    const { executeSessionPatchMutations } = await import("./sessions-patch-engine.js");
    const result = await executeSessionPatchMutations({
      client: null,
      canManageCron,
      archivedWithParent: true,
      context,
      patch: { archived: true },
      targets: active.map(({ target }) =>
        Object.assign(
          {
            commitGuard: () => undefined,
            expectedSidebarRoot: false,
            expectedSidebarParentKey: null,
          },
          target,
        ),
      ),
    });
    if (!result.ok) {
      return [result.error.message];
    }
    return result.outcomes.flatMap((outcome) => (outcome.ok ? [] : [outcome.error.message]));
  });
}

export function restoreSideChats(context: GatewayRequestContext, mainChat: MainChat) {
  return followMainChat(context, mainChat, "restore", async (sideChats) => {
    const errors: string[] = [];
    for (const { sessionKey, entry, store } of sideChats) {
      if (!wasArchivedWithMainChat(entry)) {
        continue;
      }
      try {
        await restoreArchivedSession({
          ...store,
          sessionKey,
          entry,
          assertCurrent: () => {},
          placementContext: context,
        });
        emitSessionsChanged(context, { sessionKey, agentId: store.agentId, reason: "patch" });
      } catch (error) {
        errors.push(formatErrorMessage(error));
      }
    }
    return errors;
  });
}

export function deleteSideChats(
  context: GatewayRequestContext,
  mainChat: MainChat,
  constraints: ({ purge: true } | { deleteTranscript: boolean }) & { archivedOnly?: true },
  canManageCron: boolean,
  assertMainChatCurrent: () => void,
): Promise<string[]> {
  return queue.enqueue(queueKey(mainChat), async () => {
    const { deleteGatewaySession } = await import("./sessions-delete.js");
    assertMainChatCurrent();
    const errors: string[] = [];
    const sideChats = await listSideChats(context.getRuntimeConfig(), mainChat);
    const unfinished = unfinishedPurges.get(queueKey(mainChat)) ?? new Map();
    for (const [storePath, store] of unfinished) {
      try {
        await finishInterruptedSessionPurges(store, assertMainChatCurrent);
        unfinished.delete(storePath);
      } catch (error) {
        errors.push(formatErrorMessage(error));
      }
    }
    for (const { sessionKey, target, store } of sideChats) {
      try {
        const current = await readSessionEntryReadOnlyInWorker({ ...store, sessionKey });
        if (current && !isSideChatOf(current, mainChat.sessionKey)) {
          continue;
        }
        const result = await deleteGatewaySession({
          params: { ...target, ...constraints },
          client: null,
          canManageCron,
          canDeleteEntry: (entry) => isSideChatOf(entry, mainChat.sessionKey),
          context,
          assertCurrent: assertMainChatCurrent,
        });
        if (result.ok) {
          continue;
        }
        errors.push(result.error.message);
      } catch (error) {
        errors.push(formatErrorMessage(error));
      }
      if ("purge" in constraints && !isIncognitoSessionKey(sessionKey)) {
        unfinished.set(store.storePath, store);
      }
    }
    if (unfinished.size > 0) {
      unfinishedPurges.set(queueKey(mainChat), unfinished);
    } else {
      unfinishedPurges.delete(queueKey(mainChat));
    }
    assertMainChatCurrent();
    return errors;
  });
}
