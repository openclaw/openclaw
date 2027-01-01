import { listSideChats } from "../../config/sessions/session-subagent-archive.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { KeyedAsyncQueue } from "../../plugin-sdk/keyed-async-queue.js";
import { sessionLog } from "./sessions-shared.js";
import type { GatewayRequestContext } from "./types.js";

type MainChat = { agentId: string; sessionKey: string; storePath: string };
type SideChats = Awaited<ReturnType<typeof listSideChats>>;

const queue = new KeyedAsyncQueue();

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

async function patchSideChats(
  context: GatewayRequestContext,
  sideChats: SideChats,
  archived: boolean,
): Promise<string[]> {
  if (sideChats.length === 0) {
    return [];
  }
  const { executeSessionPatchMutations } = await import("./sessions-patch-engine.js");
  const result = await executeSessionPatchMutations({
    client: null,
    context,
    patch: { archived },
    targets: sideChats.map(({ sessionKey, entry, store }) => ({
      key: sessionKey,
      agentId: store.agentId,
      expectedSessionId: entry.sessionId,
      commitGuard: () => undefined,
    })),
  });
  if (!result.ok) {
    return [result.error.message];
  }
  return result.outcomes.flatMap((outcome) => (outcome.ok ? [] : [outcome.error.message]));
}

export function archiveSideChats(context: GatewayRequestContext, mainChat: MainChat) {
  return followMainChat(context, mainChat, "archive", (sideChats) =>
    patchSideChats(
      context,
      sideChats.filter(({ entry }) => entry.archivedAt === undefined),
      true,
    ),
  );
}

export function restoreSideChats(
  context: GatewayRequestContext,
  mainChat: MainChat,
  mainChatArchivedAt: number,
) {
  return followMainChat(context, mainChat, "restore", (sideChats) =>
    patchSideChats(
      context,
      sideChats.filter(({ entry }) => (entry.archivedAt ?? 0) >= mainChatArchivedAt),
      false,
    ),
  );
}

export function deleteSideChats(
  context: GatewayRequestContext,
  mainChat: MainChat,
  history: { purge: true } | { deleteTranscript: boolean },
  assertMainChatCurrent: () => void,
): Promise<string[]> {
  return queue.enqueue(queueKey(mainChat), async () => {
    const { deleteGatewaySession } = await import("./sessions-delete.js");
    assertMainChatCurrent();
    const errors: string[] = [];
    for (const { sessionKey, entry, store } of await listSideChats(
      context.getRuntimeConfig(),
      mainChat,
    )) {
      const result = await deleteGatewaySession({
        params: {
          key: sessionKey,
          agentId: store.agentId,
          expectedSessionId: entry.sessionId,
          ...history,
        },
        client: null,
        context,
        assertCurrent: assertMainChatCurrent,
      });
      if (!result.ok) {
        errors.push(result.error.message);
      }
    }
    assertMainChatCurrent();
    return errors;
  });
}
