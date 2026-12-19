import type {
  WorkboardSessionFacts,
  WorkboardSessionsBoardSpec,
} from "@openclaw/workboard-contract";
import { runTasksWithConcurrency } from "openclaw/plugin-sdk/concurrency-runtime";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import type { OpenClawPluginApi } from "../api.js";
import { normalizeWakeSessionKey } from "./store-automation.js";

const log = createSubsystemLogger("workboard");

export type SessionReferenceGateway = Pick<
  OpenClawPluginApi["runtime"]["gateway"],
  "withSessionFacts"
>;
type Board = { sessions?: WorkboardSessionsBoardSpec };
type SelectedSessionFacts = Parameters<
  Parameters<SessionReferenceGateway["withSessionFacts"]>[1]
>[0]["sessions"][number];
export type SessionReferenceReader = (row: WorkboardSessionFacts) => boolean | Promise<boolean>;

export async function filterReadableSessionFacts(
  sessions: readonly SelectedSessionFacts[],
  canRead?: SessionReferenceReader,
  options?: { includeUnavailable?: true },
): Promise<SelectedSessionFacts[]> {
  const candidates = sessions.filter((row) => options?.includeUnavailable || !row.unavailable);
  if (!canRead) {
    return candidates;
  }
  const { results, hasError, firstError } = await runTasksWithConcurrency({
    tasks: candidates.map((row) => async () => canRead(row)),
    limit: 8,
    errorMode: "stop",
  });
  if (hasError) {
    throw firstError;
  }
  return candidates.filter((_row, index) => results[index]);
}

export const SESSION_REFERENCE_FIELDS = ["includeSessionKeys", "hiddenSessionKeys"] as const;
export type SessionReferenceEdits = {
  added: readonly string[];
  removable: Partial<Record<(typeof SESSION_REFERENCE_FIELDS)[number], readonly string[]>>;
};

export function sessionReferenceKeys(board: Board, includeAgentSessionKey = false): string[] {
  const agentSessionKey = board.sessions?.agentSessionKey;
  return [
    ...SESSION_REFERENCE_FIELDS.flatMap((field) => board.sessions?.scope?.[field] ?? []),
    ...(includeAgentSessionKey && agentSessionKey ? [agentSessionKey] : []),
  ];
}

async function readableSessionReferences(
  gateway: SessionReferenceGateway | undefined,
  keys: readonly string[],
  canRead?: SessionReferenceReader,
): Promise<Set<string>> {
  if (!keys.length || !gateway) {
    return new Set();
  }
  try {
    // Readability is independent of the board's saved theme, activity window and exclusions.
    return await gateway.withSessionFacts(
      {
        sessionKeys: [...new Set(keys)],
        archived: "all",
        includeGlobal: true,
        includeUnknown: true,
      },
      async ({ sessions }) => {
        const readable = await filterReadableSessionFacts(sessions, canRead);
        return new Set(readable.map(({ key }) => key));
      },
    );
  } catch (error) {
    log.warn("Sessions board reference acquisition failed: " + String(error));
    return new Set();
  }
}

export async function presentWorkboardBoards<T extends Board>(
  gateway: SessionReferenceGateway | undefined,
  boards: T[],
  canRead?: SessionReferenceReader,
): Promise<T[]> {
  const filterAgentSessionKey = canRead !== undefined;
  const keys = boards.flatMap((board) => sessionReferenceKeys(board, filterAgentSessionKey));
  if (!keys.length) {
    return boards;
  }
  const readable = await readableSessionReferences(gateway, keys, canRead);
  return boards.map((board) => projectBoard(board, readable, filterAgentSessionKey));
}

export async function requireReadableSessionReferences(
  gateway: SessionReferenceGateway | undefined,
  keys: readonly string[],
  canRead?: SessionReferenceReader,
  refusal = "Session is not available in this board's scope.",
): Promise<void> {
  if (!keys.length) {
    return;
  }
  const readable = await readableSessionReferences(gateway, keys, canRead);
  if (keys.some((key) => !readable.has(key))) {
    throw new Error(refusal);
  }
}

export async function requireReadableWakeSession(
  gateway: SessionReferenceGateway | undefined,
  wakeSessionKey: unknown,
  ownSessionKey?: string,
): Promise<string | undefined> {
  const sessionKey = normalizeWakeSessionKey(wakeSessionKey);
  if (sessionKey && sessionKey !== ownSessionKey) {
    await requireReadableSessionReferences(
      gateway,
      [sessionKey],
      undefined,
      "That session isn't available to you. Choose a session you can read.",
    );
  }
  return sessionKey;
}

function projectBoard<T extends Board>(
  board: T,
  readable: Set<string>,
  filterAgentSessionKey: boolean,
): T {
  const sessions = board.sessions;
  if (!sessions) {
    return board;
  }
  const { agentSessionKey, ...spec } = sessions;
  const { hiddenSessionKeys, includeSessionKeys, ...scope } = sessions.scope ?? {};
  const hidden = hiddenSessionKeys?.filter((key) => readable.has(key));
  return {
    ...board,
    sessions: {
      ...spec,
      ...(agentSessionKey && (!filterAgentSessionKey || readable.has(agentSessionKey))
        ? { agentSessionKey }
        : {}),
      ...(sessions.scope
        ? {
            scope: {
              ...scope,
              ...(hidden?.length ? { hiddenSessionKeys: hidden } : {}),
              ...(includeSessionKeys
                ? { includeSessionKeys: includeSessionKeys.filter((key) => readable.has(key)) }
                : {}),
            },
          }
        : {}),
    },
  };
}

export async function presentWorkboardBoard<T extends Board>(
  gateway: SessionReferenceGateway | undefined,
  board: T,
  canRead?: SessionReferenceReader,
): Promise<T> {
  const filterAgentSessionKey = canRead !== undefined;
  const keys = sessionReferenceKeys(board, filterAgentSessionKey);
  return keys.length
    ? projectBoard(
        board,
        await readableSessionReferences(gateway, keys, canRead),
        filterAgentSessionKey,
      )
    : board;
}
