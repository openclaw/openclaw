import type { EngineConnection } from "../../infra/sql-connection.js";
import {
  withSqliteDatabaseWriteScope,
  sqliteSessionIdWriteScope,
} from "../../infra/sqlite-database-admission.js";
import type { SessionActorStoredState } from "./session-actor-hydration.types.js";
import type { SessionEntryWritePostimage } from "./session-entry-write-postimage.js";
import type { SessionTranscriptAuthority } from "./session-transcript-authority.types.js";

type PublishTranscript = (authority: SessionTranscriptAuthority) => SessionTranscriptAuthority;
let current:
  | {
      database: EngineConnection;
      state: SessionActorStoredState;
      publishTranscript?: PublishTranscript;
      deferredRewrite?: {
        generation: string;
        prefix: NonNullable<SessionTranscriptAuthority["unchangedPrefix"]>;
      };
    }
  | undefined;

/** Lends a private working copy only for the writer's synchronous transaction. */
export function withSessionActorTransactionState<T>(
  database: { db: EngineConnection },
  state: SessionActorStoredState,
  run: () => T,
  publishTranscript?: PublishTranscript,
): T {
  if (!database.db.isTransaction || current) {
    throw new Error("Session actor facts require one owning synchronous transaction");
  }
  current = { database: database.db, state, publishTranscript };
  try {
    return withSqliteDatabaseWriteScope(
      database.db,
      [
        ...state.entryRows.keys(),
        ...(state.hot.entry?.sessionId
          ? [sqliteSessionIdWriteScope(state.hot.entry.sessionId)]
          : []),
      ],
      run,
    );
  } finally {
    current = undefined;
  }
}

/** The actor appends a carrier and publishes its prompt rewrite in the same transaction. */
export function retainSessionActorDeferredRewrite(
  database: { db: EngineConnection },
  generation: string,
  prefix: NonNullable<SessionTranscriptAuthority["unchangedPrefix"]>,
): void {
  if (current?.database === database.db) {
    current.deferredRewrite = { generation, prefix };
  }
}

/** Enrich the mutation owner's one final authority receipt before it is published. */
export function prepareSessionActorTranscriptAuthority(
  database: { db: EngineConnection },
  authority: SessionTranscriptAuthority,
): SessionTranscriptAuthority {
  if (current?.database !== database.db) {
    return authority;
  }
  const rewrite = current.deferredRewrite;
  const postimage =
    rewrite && rewrite.generation === authority.generation
      ? { ...authority, unchangedPrefix: rewrite.prefix }
      : authority;
  return current.publishTranscript?.(postimage) ?? postimage;
}

/** Unbound native and SDK callers keep their existing database readers. */
export function readSessionActorTransactionState(
  database: { db: EngineConnection },
  target?: { sessionKey?: string; sessionId?: string },
): SessionActorStoredState | undefined {
  const scope = current;
  if (!scope || scope.database !== database.db) {
    return undefined;
  }
  if (!database.db.isTransaction) {
    throw new Error("Session actor facts escaped their owning transaction");
  }
  if (
    (target?.sessionKey !== undefined && !scope.state.entryRows.has(target.sessionKey)) ||
    (target?.sessionId !== undefined && scope.state.hot.entry?.sessionId !== target.sessionId)
  ) {
    return undefined;
  }
  return scope.state;
}

const sharedCollections = new WeakSet<object>();

/** Rows and payloads are replaced, never edited; detach their collection on its first write. */
export function writableSessionActorMap<K, V>(rows: Map<K, V>): Map<K, V> {
  return sharedCollections.has(rows) ? new Map(rows) : rows;
}

export function writableSessionActorNavigation(
  navigation: SessionActorStoredState["transcript"]["navigation"],
): SessionActorStoredState["transcript"]["navigation"] {
  return sharedCollections.has(navigation) ? [...navigation] : navigation;
}

export function replaceSessionActorStoredEntry(
  state: SessionActorStoredState,
  sessionKey: string,
  postimage: Pick<SessionEntryWritePostimage, "entry" | "row" | "window">,
): void {
  const entry = structuredClone(postimage.entry);
  const {
    skills_snapshot_json: _skills,
    system_prompt_report_json: _systemPrompt,
    session_diff_baseline_json: _diffBaseline,
    ...row
  } = postimage.row;
  state.entryRows = writableSessionActorMap(state.entryRows);
  state.entryRows.set(sessionKey, { entry, row });
  state.hot.entry = entry;
  state.window = postimage.window;
}

/** Fork only mutable containers; discarded working state cannot change the resident preimage. */
export function forkSessionActorStoredState(
  state: SessionActorStoredState,
): SessionActorStoredState {
  for (const collection of [
    state.entryRows,
    state.pendingInputs,
    state.completions,
    state.transcript.identities,
    state.transcript.active,
    state.transcript.payloads,
    state.transcript.navigation,
  ]) {
    sharedCollections.add(collection);
  }
  return {
    ...state,
    hot: {
      ...state.hot,
      transcript: {
        ...state.hot.transcript,
        version: { ...state.hot.transcript.version },
        watermark: { ...state.hot.transcript.watermark },
      },
    },
    window: state.window && { ...state.window },
    transcript: { ...state.transcript },
  };
}
