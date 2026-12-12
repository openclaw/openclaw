import type {
  WorkboardSessionFacts,
  WorkboardSessionsBoardSpec,
} from "@openclaw/workboard-contract";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import type { OpenClawPluginApi } from "../api.js";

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
  const readable: SelectedSessionFacts[] = [];
  for (const row of sessions) {
    if ((options?.includeUnavailable || !row.unavailable) && (!canRead || (await canRead(row)))) {
      readable.push(row);
    }
  }
  return readable;
}

export const SESSION_REFERENCE_FIELDS = ["includeSessionKeys", "hiddenSessionKeys"] as const;
export type SessionReferenceEdits = {
  added: readonly string[];
  removable: Partial<Record<(typeof SESSION_REFERENCE_FIELDS)[number], readonly string[]>>;
};

export function sessionReferenceKeys(board: Board): string[] {
  return SESSION_REFERENCE_FIELDS.flatMap((field) => board.sessions?.scope?.[field] ?? []);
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
    // Boards are still usable without session facts, but raw references are not a fallback.
    return new Set();
  }
}

export async function presentWorkboardBoards<T extends Board>(
  gateway: SessionReferenceGateway | undefined,
  boards: T[],
  canRead?: SessionReferenceReader,
): Promise<T[]> {
  const keys = boards.flatMap(sessionReferenceKeys);
  if (!keys.length) {
    return boards;
  }
  const readable = await readableSessionReferences(gateway, keys, canRead);
  return boards.map((board) => projectBoard(board, readable));
}

export async function requireReadableSessionReferences(
  gateway: SessionReferenceGateway | undefined,
  keys: readonly string[],
  canRead?: SessionReferenceReader,
): Promise<void> {
  if (!keys.length) {
    return;
  }
  const readable = await readableSessionReferences(gateway, keys, canRead);
  if (keys.some((key) => !readable.has(key))) {
    throw new Error("Session is not available in this board's scope.");
  }
}

function projectBoard<T extends Board>(board: T, readable: Set<string>): T {
  const sessions = board.sessions;
  if (!sessions?.scope) {
    return board;
  }
  const { hiddenSessionKeys, includeSessionKeys, ...scope } = sessions.scope;
  const hidden = hiddenSessionKeys?.filter((key) => readable.has(key));
  return {
    ...board,
    sessions: {
      ...sessions,
      scope: {
        ...scope,
        ...(hidden?.length ? { hiddenSessionKeys: hidden } : {}),
        // An explicit empty selection must never look like an unrestricted board.
        ...(includeSessionKeys
          ? { includeSessionKeys: includeSessionKeys.filter((key) => readable.has(key)) }
          : {}),
      },
    },
  };
}

export async function presentWorkboardBoard<T extends Board>(
  gateway: SessionReferenceGateway | undefined,
  board: T,
  canRead?: SessionReferenceReader,
): Promise<T> {
  const keys = sessionReferenceKeys(board);
  return keys.length
    ? projectBoard(board, await readableSessionReferences(gateway, keys, canRead))
    : board;
}
