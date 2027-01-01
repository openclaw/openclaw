import { listSessionChildEntriesReadOnly } from "../../config/sessions/session-entry-children-read.js";
import { sideChatParentKey } from "../../config/sessions/session-subagent-archive.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { KeyedAsyncQueue } from "../../plugin-sdk/keyed-async-queue.js";
import { sessionLog } from "./sessions-shared.js";
import type { GatewayRequestContext } from "./types.js";

type MainChat = { agentId: string; sessionKey: string; storePath: string };
type SideChats = Awaited<ReturnType<typeof listSideChats>>;

const queue = new KeyedAsyncQueue();

async function listSideChats(mainChat: MainChat) {
  const children = await listSessionChildEntriesReadOnly({ ...mainChat, projection: "list" });
  return children.filter(({ entry }) => sideChatParentKey(entry) === mainChat.sessionKey);
}

function followMainChat(
  context: GatewayRequestContext,
  mainChat: MainChat,
  action: "archive" | "restore" | "delete",
  run: (sideChats: SideChats) => Promise<string[]>,
): Promise<void> {
  return context.trackExecution(() =>
    queue.enqueue(JSON.stringify([mainChat.storePath, mainChat.sessionKey]), async () => {
      try {
        const errors = await run(await listSideChats(mainChat));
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
  mainChat: MainChat,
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
    targets: sideChats.map(({ sessionKey, entry }) => ({
      key: sessionKey,
      agentId: mainChat.agentId,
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
      mainChat,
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
      mainChat,
      sideChats.filter(({ entry }) => (entry.archivedAt ?? 0) >= mainChatArchivedAt),
      false,
    ),
  );
}

export function deleteSideChats(
  context: GatewayRequestContext,
  mainChat: MainChat,
  history: { purge: true } | { deleteTranscript: boolean },
) {
  return followMainChat(context, mainChat, "delete", async (sideChats) => {
    const { deleteGatewaySession } = await import("./sessions-delete.js");
    const errors: string[] = [];
    for (const { sessionKey, entry } of sideChats) {
      const result = await deleteGatewaySession({
        params: {
          key: sessionKey,
          agentId: mainChat.agentId,
          expectedSessionId: entry.sessionId,
          ...history,
        },
        client: null,
        context,
      });
      if (!result.ok) {
        errors.push(result.error.message);
      }
    }
    return errors;
  });
}
