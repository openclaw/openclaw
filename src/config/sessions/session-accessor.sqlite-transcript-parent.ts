import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { type Expression, expressionBuilder, sql } from "kysely";
import { readBackgroundResultPlacement } from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import {
  jsonObjectFieldsForScan,
  jsonScannedValue,
} from "../../infra/database-engine/json-values.js";
import {
  executeSqliteQueryTakeFirstSync,
  iterateSqliteQuerySync,
  sqliteStringSet,
} from "../../infra/kysely-sync.js";
import type { UserTurnTranscriptAdmissionReceipt } from "../../sessions/user-turn-transcript.types.js";
import {
  readJsonPredicateScalar,
  scanJsonObjectFields,
} from "../../state/json-predicate-fields.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import type {
  TranscriptEvent,
  TranscriptEventAppendOptions,
  TranscriptMessageAppendOptions,
} from "./session-accessor.sqlite-contract.js";
import { iterateUnindexedTranscriptNavigation } from "./session-accessor.sqlite-history-navigation.js";
import { selectActiveTranscriptEventRows } from "./session-accessor.sqlite-projection-read.js";
import type { CurrentTranscriptProjection } from "./session-accessor.sqlite-projection-read.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope-helpers.js";
import {
  selectTranscriptAppendParentIdentity,
  selectTranscriptNavigationIdentity,
} from "./session-accessor.sqlite-transcript-state.queries.js";
import { readSessionActorTransactionState } from "./session-actor-transaction.js";
import { projectTranscriptNavigationSql } from "./session-model-context-projection.js";
import { sessionTranscriptIndexNeedsReconcile } from "./session-transcript-index.js";
import { transcriptEventReadBytesSql } from "./session-transcript-read-bytes.js";
import {
  PREPARED_ASSISTANT_MAX_NEWER_MESSAGES,
  PREPARED_ASSISTANT_MAX_NEWER_BYTES,
  PREPARED_ASSISTANT_MAX_ANCESTORS,
  preparedAssistantMessagesPreserveTurn,
  resolveTranscriptAppendParent,
} from "./transcript-append-parent.js";
import { transcriptEventNavigationSql } from "./transcript-payload.js";
import { assertTranscriptNavigationValid } from "./transcript-predicate-fields.js";
import {
  isSessionTranscriptLeafControl,
  getTranscriptControlParent,
  parseSessionTranscriptTreeEntry,
  resolveCanonicalParentId,
  resolveSessionTranscriptActiveLeafEntryId,
  scanSessionTranscriptTree,
  selectSessionTranscriptTreePathNodes,
} from "./transcript-tree.js";

export function canRebasePreparedAssistantInTransaction(
  database: Pick<OpenClawAgentDatabase, "db" | "path">,
  sessionId: string,
  preparedParentId: string | null,
  admittedUserId?: string,
  questionAnswers: readonly UserTurnTranscriptAdmissionReceipt[] = [],
): boolean {
  const tailId = readActiveTranscriptAppendParentId(database, sessionId);
  if (tailId !== preparedParentId) {
    if (
      tailId === null ||
      !transcriptEntryIsAncestor(database, sessionId, tailId, preparedParentId)
    ) {
      return false;
    }
  }
  if (
    admittedUserId &&
    tailId !== admittedUserId &&
    (tailId === null || !transcriptEntryIsAncestor(database, sessionId, tailId, admittedUserId))
  ) {
    return false;
  }
  const db = getSessionKysely(database.db);
  const preparedParent =
    preparedParentId === null
      ? undefined
      : readTranscriptIdentityInTransaction(database, sessionId, preparedParentId);
  if (preparedParentId !== null && !preparedParent) {
    return false;
  }
  const admitted = admittedUserId
    ? admittedUserId === preparedParentId
      ? preparedParent
      : readTranscriptIdentityInTransaction(database, sessionId, admittedUserId)
    : undefined;
  if (admittedUserId && !admitted) {
    return false;
  }
  const actor = readSessionActorTransactionState(database, { sessionId });
  const admittedIsNewer = admitted !== undefined && admitted.seq > (preparedParent?.seq ?? -1);
  if (
    actor &&
    (actor.transcript.complete ||
      (preparedParentId !== null && actor.transcript.identities.has(preparedParentId))) &&
    ![...actor.transcript.identities.values()].some(
      (identity) => identity.event_type === "message" && identity.seq > (preparedParent?.seq ?? -1),
    )
  ) {
    return !admittedIsNewer;
  }
  const newerMessageMetadata = Array.from(
    iterateSqliteQuerySync(
      database.db,
      db
        .selectFrom("transcript_event_identities as identity")
        .innerJoin("transcript_events as event", (join) =>
          join
            .onRef("event.session_id", "=", "identity.session_id")
            .onRef("event.seq", "=", "identity.seq"),
        )
        .select([
          "identity.event_id",
          "identity.seq",
          /* kysely-allow-raw: bound newer-message validation before hydrating event JSON. */
          transcriptEventReadBytesSql("event").as("serialized_bytes"),
        ])
        .where("identity.session_id", "=", sessionId)
        .where("identity.event_type", "=", "message")
        .where("identity.seq", ">", preparedParent?.seq ?? -1)
        .orderBy("identity.seq", "asc")
        .limit(PREPARED_ASSISTANT_MAX_NEWER_MESSAGES + 1),
    ),
  );
  if (
    newerMessageMetadata.length > PREPARED_ASSISTANT_MAX_NEWER_MESSAGES ||
    newerMessageMetadata.reduce((sum, row) => sum + row.serialized_bytes, 0) >
      PREPARED_ASSISTANT_MAX_NEWER_BYTES
  ) {
    return false;
  }
  if (admittedIsNewer && !newerMessageMetadata.some((row) => row.event_id === admittedUserId)) {
    return false;
  }
  if (newerMessageMetadata.length === 0) {
    return !admittedIsNewer;
  }
  const newerRoles = Array.from(
    iterateSqliteQuerySync(
      database.db,
      db
        .selectFrom("transcript_event_identities as identity")
        .innerJoin("transcript_events as event", (join) =>
          join
            .onRef("event.session_id", "=", "identity.session_id")
            .onRef("event.seq", "=", "identity.seq"),
        )
        .leftJoin("session_transcript_active_events as active", (join) =>
          join
            .onRef("active.session_id", "=", "identity.session_id")
            .onRef("active.event_seq", "=", "identity.seq"),
        )
        .leftJoin("transcript_rewrite_watermarks as rewrite", (join) =>
          join.onRef("rewrite.session_id", "=", "identity.session_id"),
        )
        .select([
          "identity.event_id",
          "identity.seq",
          "identity.parent_id",
          "active.message_position",
          "rewrite.generation",
          jsonObjectFieldsForScan(database.db, transcriptEventNavigationSql(database.db, "event"), {
            message: {
              role: true,
              excludeFromContext: true,
              __openclaw: { contextFreeCommand: true, humanAddressed: true },
              provenance: { kind: true, sourceChannel: true },
            },
          }).as("message_json"),
        ])
        .where("identity.session_id", "=", sessionId)
        .where("identity.seq", ">=", newerMessageMetadata[0]!.seq)
        .where("identity.seq", "<=", newerMessageMetadata.at(-1)!.seq)
        .where("identity.event_type", "=", "message")
        .orderBy("identity.seq", "asc")
        .limit(PREPARED_ASSISTANT_MAX_NEWER_MESSAGES),
    ),
  );
  const newerFacts = newerRoles.map((row) => {
    const event = scanJsonObjectFields(row.message_json, ["message"]);
    assertTranscriptNavigationValid(event.valid ? 1 : 0);
    const message = event.first.get("message");
    const fields = scanJsonObjectFields(message?.kind === "object" ? message.text : "{}", [
      "role",
      "excludeFromContext",
      "__openclaw",
      "provenance",
    ]).first;
    const internal = fields.get("__openclaw");
    const internalFields = scanJsonObjectFields(
      internal?.kind === "object" ? internal.text : "{}",
      ["contextFreeCommand", "humanAddressed"],
    ).first;
    const command = internalFields.get("contextFreeCommand");
    const provenance = fields.get("provenance");
    const source = scanJsonObjectFields(provenance?.kind === "object" ? provenance.text : "{}", [
      "kind",
      "sourceChannel",
    ]).first;
    return {
      event_id: row.event_id,
      seq: row.seq,
      parent_id: row.parent_id,
      message_position: row.message_position,
      generation: row.generation,
      message_role: jsonScannedValue(fields.get("role")),
      context_free_command:
        readJsonPredicateScalar(fields.get("excludeFromContext")) === true &&
        readJsonPredicateScalar(command) === true
          ? 1
          : 0,
      human_addressed:
        readJsonPredicateScalar(internalFields.get("humanAddressed")) === true ? 1 : 0,
      provenance_kind: jsonScannedValue(source.get("kind")),
      provenance_source_channel: jsonScannedValue(source.get("sourceChannel")),
    };
  });
  return preparedAssistantMessagesPreserveTurn(newerFacts, admittedUserId, (row) => {
    const answer = questionAnswers.find((input) => input.entryId === row.event_id);
    return (
      answer !== undefined &&
      answer.rawSeq === row.seq &&
      answer.effectiveParentId === row.parent_id &&
      answer.activeMessagePosition === row.message_position &&
      answer.generation === row.generation
    );
  });
}

export function resolveTranscriptEventAppendParent(
  database: Pick<OpenClawAgentDatabase, "db" | "path">,
  sessionId: string,
  event: TranscriptEvent,
  options: TranscriptEventAppendOptions,
): TranscriptEvent {
  if (options.appendIntent !== "active-branch" || !isRecord(event) || !("parentId" in event)) {
    return event;
  }
  const parentId = event.parentId;
  if (parentId !== null && typeof parentId !== "string") {
    return event;
  }
  const effectiveParentId = resolveTranscriptMessageAppendParent(database, sessionId, {
    appendIntent: "active-branch",
    parentId,
  });
  const placement = readBackgroundResultPlacement(event);
  if (placement) {
    return {
      ...event,
      parentId: effectiveParentId,
      data: { ...placement, afterEntryId: effectiveParentId },
    };
  }
  return effectiveParentId === parentId ? event : { ...event, parentId: effectiveParentId };
}

export function resolveTranscriptMessageAppendParent<TMessage>(
  database: Pick<OpenClawAgentDatabase, "db" | "path">,
  sessionId: string,
  options: Pick<TranscriptMessageAppendOptions<TMessage>, "appendIntent" | "parentId">,
  prepared?: TranscriptAppendParentPreparation,
): string | null {
  return resolveTranscriptAppendParent({
    readTailId: () => readActiveTranscriptAppendParentId(database, sessionId, prepared),
    parentId: options.parentId,
    appendIntent: options.appendIntent,
    isAncestor: (leafId, candidateId) =>
      transcriptEntryIsAncestor(database, sessionId, leafId, candidateId),
  });
}

export type TranscriptAppendParentPreparation = {
  latest:
    | Awaited<
        ReturnType<ReturnType<typeof selectTranscriptAppendParentIdentity>["execute"]>
      >[number]
    | null;
};

export function isTranscriptEntryOnActivePathInTransaction(
  database: Pick<OpenClawAgentDatabase, "db" | "path">,
  sessionId: string,
  entryId: string,
): boolean {
  return readActiveTranscriptPathInTransaction(database, sessionId).some(
    (node) => node.id === entryId,
  );
}

export function readActiveTranscriptPathInTransaction(
  database: Pick<OpenClawAgentDatabase, "db" | "path">,
  sessionId: string,
) {
  const tree = scanSessionTranscriptTree(readTranscriptNavigationEvents(database, sessionId));
  return selectSessionTranscriptTreePathNodes(tree, tree.leafId);
}

function transcriptEntryIsAncestor(
  database: Pick<OpenClawAgentDatabase, "db" | "path">,
  sessionId: string,
  leafId: string,
  candidateId: string | null,
): boolean {
  const actor = readSessionActorTransactionState(database, { sessionId });
  if (actor) {
    let current = actor.transcript.identities.get(leafId);
    for (let depth = 0; current && depth < PREPARED_ASSISTANT_MAX_ANCESTORS; depth++) {
      if (current.parent_id === candidateId) {
        return true;
      }
      if (current.parent_id === null) {
        return false;
      }
      current = actor.transcript.identities.get(current.parent_id);
    }
    if (current || actor.transcript.complete) {
      return false;
    }
  }
  const db = getSessionKysely(database.db);
  const ancestor = executeSqliteQueryTakeFirstSync(
    database.db,
    db
      .withRecursive("transcript_ancestors", (query) =>
        query
          .selectFrom("transcript_event_identities")
          .select([
            "parent_id",
            /* kysely-allow-raw: seed the bounded recursive ancestry depth. */
            sql<number>`1`.as("depth"),
          ])
          .where("session_id", "=", sessionId)
          .where("event_id", "=", leafId)
          .unionAll(
            query
              .selectFrom("transcript_event_identities as ti")
              .innerJoin("transcript_ancestors as ancestor", "ti.event_id", "ancestor.parent_id")
              .select([
                "ti.parent_id",
                /* kysely-allow-raw: increment the bounded recursive ancestry depth. */
                sql<number>`ancestor.depth + 1`.as("depth"),
              ])
              .where("ti.session_id", "=", sessionId)
              .where("ancestor.depth", "<", PREPARED_ASSISTANT_MAX_ANCESTORS),
          ),
      )
      .selectFrom("transcript_ancestors")
      .select("parent_id")
      .where("parent_id", candidateId === null ? "is" : "=", candidateId)
      .limit(1),
  );
  return ancestor?.parent_id === candidateId;
}

export function readTranscriptVisibleTailEntryIdInTransaction(
  database: Pick<OpenClawAgentDatabase, "db" | "path">,
  sessionId: string,
  messageId: string,
): string | null {
  const actor = readSessionActorTransactionState(database, { sessionId });
  if (actor?.transcript.complete) {
    const tree = scanSessionTranscriptTree(actor.transcript.navigation);
    return selectSessionTranscriptTreePathNodes(tree, tree.leafId).at(-1)?.id ?? null;
  }
  const db = getSessionKysely(database.db);
  const resolveFromNavigation = () => {
    const tree = scanSessionTranscriptTree(readTranscriptNavigationEvents(database, sessionId));
    return selectSessionTranscriptTreePathNodes(tree, tree.leafId).at(-1)?.id ?? null;
  };
  if (!sessionTranscriptIndexNeedsReconcile(database.db, sessionId)) {
    const tail = executeSqliteQueryTakeFirstSync(
      database.db,
      selectActiveTranscriptEventRows(database)
        .select(
          projectTranscriptNavigationSql(
            database.db,
            transcriptEventNavigationSql(database.db, "event"),
          ).as("event_json"),
        )
        .where("active.session_id", "=", sessionId)
        .orderBy("active.active_position", "desc")
        .limit(1),
    );
    return tail
      ? (resolveSessionTranscriptActiveLeafEntryId([JSON.parse(tail.event_json)]) ?? null)
      : null;
  }

  const message = readTranscriptIdentityInTransaction(database, sessionId, messageId);
  if (!message) {
    return resolveFromNavigation();
  }
  let leafId: string | null = null;
  let first = true;
  let needsPrefix = false;
  const navigation = iterateSqliteQuerySync(
    database.db,
    db
      .selectFrom("transcript_events")
      .select(
        projectTranscriptNavigationSql(database.db, transcriptEventNavigationSql(database.db)).as(
          "event_json",
        ),
      )
      .where("session_id", "=", sessionId)
      .where("seq", ">=", message.seq)
      .orderBy("seq", "asc"),
  );
  for (const row of navigation) {
    const event: unknown = JSON.parse(row.event_json);
    if (isSessionTranscriptLeafControl(event)) {
      needsPrefix = true;
      break;
    }
    const selected = resolveSessionTranscriptActiveLeafEntryId([event]);
    if (first && selected !== messageId) {
      needsPrefix = true;
      break;
    }
    first = false;
    if (selected !== undefined) {
      leafId = selected;
    }
  }
  return needsPrefix || first ? resolveFromNavigation() : leafId;
}

export function assertRecordingLeaf(
  database: Pick<OpenClawAgentDatabase, "db" | "path">,
  sessionId: string,
  leaf: string | null,
) {
  if (readTranscriptVisibleTailEntryIdInTransaction(database, sessionId, leaf ?? "") !== leaf) {
    throw new Error("active-leaf-changed");
  }
}

function readNavigationIdentity(
  database: Pick<OpenClawAgentDatabase, "db" | "path">,
  query: ReturnType<typeof selectTranscriptNavigationIdentity>,
  projection?: CurrentTranscriptProjection,
) {
  const selected = query.select("ti.seq").limit(1);
  return executeSqliteQueryTakeFirstSync(
    database.db,
    selected.$if(projection !== undefined, (q) =>
      q.select((eb) =>
        eb
          .case()
          .when("ti.event_type", "=", "leaf")
          .then(typedNavigationCount(projection!, eb.ref("ti.seq")))
          .end()
          .as("typedCount"),
      ),
    ),
  );
}

function readActiveTranscriptAppendParentId(
  database: Pick<OpenClawAgentDatabase, "db" | "path">,
  sessionId: string,
  prepared?: TranscriptAppendParentPreparation,
): string | null {
  const actor = readSessionActorTransactionState(database, { sessionId });
  if (actor?.transcript.complete) {
    return scanSessionTranscriptTree(actor.transcript.navigation).appendParentId;
  }
  const db = getSessionKysely(database.db);
  const retainedIdentity = actor && [...actor.transcript.identities.values()].at(-1);
  const retainedNavigation =
    retainedIdentity &&
    actor?.transcript.navigation.findLast((event) => event.seq === retainedIdentity.seq);
  const latest = retainedNavigation
    ? undefined
    : prepared && !actor
      ? prepared.latest
      : readNavigationIdentity(database, selectTranscriptAppendParentIdentity(database, sessionId));
  const resolveFromNavigation = () =>
    scanSessionTranscriptTree(readTranscriptNavigationEvents(database, sessionId)).appendParentId;
  if (!retainedNavigation && !latest) {
    const current = executeSqliteQueryTakeFirstSync(
      database.db,
      db
        .selectFrom("session_transcript_index_state as state")
        .innerJoin(
          "transcript_rewrite_watermarks as rewrite",
          "rewrite.session_id",
          "state.session_id",
        )
        .select("state.leaf_event_id")
        .where("state.session_id", "=", sessionId)
        .where("state.needs_rebuild", "=", 0)
        .where(
          "state.indexed_seq",
          "=",
          db
            .selectFrom("transcript_events")
            .select("seq")
            .where("session_id", "=", sessionId)
            .orderBy("seq", "desc")
            .limit(1),
        )
        .where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom("session_transcript_active_events")
                .select("session_id")
                .where("session_id", "=", sessionId)
                .where("context_eligible", "is", null),
            ),
          ),
        ),
    );
    return current ? current.leaf_event_id : resolveFromNavigation();
  }
  try {
    const event =
      retainedNavigation ?? (latest ? (JSON.parse(latest.event_json) as unknown) : undefined);
    const treeEntry = parseSessionTranscriptTreeEntry(event);
    if (!treeEntry) {
      return resolveFromNavigation();
    }
    if ((retainedNavigation ? retainedIdentity?.event_type : latest?.event_type) !== "leaf") {
      return treeEntry.appendParentId;
    }
    if (actor) {
      return resolveFromNavigation();
    }
    const leafReferencesKnown =
      treeEntry.leafId !== undefined &&
      transcriptTreeReferenceExists(database, sessionId, treeEntry.leafId) &&
      transcriptTreeReferenceExists(database, sessionId, treeEntry.appendParentId);
    if (isSessionTranscriptLeafControl(event) && leafReferencesKnown) {
      return treeEntry.appendParentId;
    }
  } catch {}
  return resolveFromNavigation();
}

export function resolveSqliteKeptId(
  projection: CurrentTranscriptProjection,
  id: string,
  beforeSeq: number,
) {
  return resolveCanonicalParentId(id, createKeptControlReader(projection, beforeSeq));
}

export function typedNavigationCount(
  projection: CurrentTranscriptProjection,
  throughSeq: number | Expression<number>,
  excludedTypes: readonly string[] = [],
) {
  const eb = expressionBuilder();
  if (projection.hasUnindexedPrefix) {
    return eb.lit(0);
  }
  const {
    database,
    resolved: { sessionId },
  } = projection;
  const db = getSessionKysely(database.db);
  const identities = db
    .selectFrom("transcript_event_identities")
    .where("session_id", "=", sessionId)
    .where("seq", ">=", 0)
    .where("seq", "<=", throughSeq);
  const byType = identities.select("seq");
  const unusable = byType
    .where("event_type", "is", null)
    .unionAll(byType.where("event_type", "in", ["", ...excludedTypes]))
    .limit(1);
  return eb
    .case()
    .when(eb.exists(unusable))
    .then(0)
    .else(identities.select((q) => q.fn.count<number>("seq").distinct().as("known")))
    .end();
}

export function createKeptControlReader(
  projection: CurrentTranscriptProjection,
  beforeSeq?: number,
) {
  const {
    database,
    resolved: { sessionId },
  } = projection;
  const navigation = selectTranscriptNavigationIdentity(database, sessionId);
  const read = (q: typeof navigation) => readNavigationIdentity(database, q);
  let tree: ReturnType<typeof scanSessionTranscriptTree> | undefined;
  const fromNavigation = (id: string, seq: number) => {
    const rows = readTranscriptNavigationEvents(database, sessionId, seq);
    tree = scanSessionTranscriptTree(rows);
    if (tree.hasInvalidLeafControl) {
      throw new Error("Invalid transcript retention selection");
    }
    return getTranscriptControlParent(tree.byId.get(id));
  };
  return (id: string) => {
    const cached = tree?.byId.get(id);
    if (cached) {
      return getTranscriptControlParent(cached);
    }
    const leaf = readNavigationIdentity(
      database,
      navigation
        .where("ti.event_id", "=", id)
        .$if(beforeSeq !== undefined, (q) => q.where("ti.seq", "<", beforeSeq!)),
      projection,
    );
    if (leaf && leaf.event_type !== "leaf") {
      return !leaf.event_type && isSessionTranscriptLeafControl(JSON.parse(leaf.event_json))
        ? fromNavigation(id, leaf.seq)
        : undefined;
    }
    if (!leaf) {
      const row = findUnindexedNavigationEntry(projection, id, beforeSeq);
      return row && isSessionTranscriptLeafControl(row.event)
        ? fromNavigation(id, row.event_seq)
        : undefined;
    }
    const control = parseSessionTranscriptTreeEntry(JSON.parse(leaf.event_json));
    // Import can index the ID of a malformed leaf. Tree replay ignores it entirely.
    if (!control) {
      return undefined;
    }
    if (control.id !== id || control.leafId === undefined) {
      throw new Error("Invalid transcript retention selection");
    }
    if (Number(leaf.typedCount) !== leaf.seq + 1) {
      return fromNavigation(id, leaf.seq);
    }
    const prior = navigation.where("ti.seq", "<", leaf.seq);
    const reset = read(prior.where("ti.event_type", "=", "reset").orderBy("ti.seq", "desc"));
    const readSelfSelectionId = (row: typeof reset | undefined) => {
      const entry = row && parseSessionTranscriptTreeEntry(JSON.parse(row.event_json));
      return entry && entry.leafId === entry.id ? entry.id : undefined;
    };
    const needsReplay = () => {
      const controls = navigation
        .where("ti.seq", reset ? "<" : "<=", leaf.seq)
        .where("ti.event_type", "=", "leaf")
        .orderBy("ti.seq", "desc");
      const firstUse = new Map<string, number>();
      for (const row of iterateSqliteQuerySync(database.db, controls.select("ti.seq"))) {
        if (reset && row.seq >= reset.seq) {
          return true;
        }
        const entry = parseSessionTranscriptTreeEntry(JSON.parse(row.event_json));
        if (!entry || entry.leafId === undefined) {
          return true;
        }
        for (const ref of [entry.leafId, entry.appendParentId]) {
          if (ref !== null) {
            firstUse.set(ref, row.seq);
          }
        }
      }
      if (!firstUse.size) {
        return false;
      }
      const references = prior.where("ti.event_id", "in", sqliteStringSet([...firstUse.keys()]));
      for (const row of iterateSqliteQuerySync(database.db, references.select("ti.seq"))) {
        const entry = parseSessionTranscriptTreeEntry(JSON.parse(row.event_json));
        if (entry && row.seq < (firstUse.get(entry.id) ?? 0)) {
          firstUse.delete(entry.id);
        }
      }
      return firstUse.size !== 0;
    };
    if (!reset) {
      return needsReplay() ? fromNavigation(id, leaf.seq) : control.leafId;
    }
    if (control.appendParentId === control.leafId && readSelfSelectionId(reset) && !needsReplay()) {
      const target =
        control.leafId === null ? undefined : read(prior.where("ti.event_id", "=", control.leafId));
      const selected = readSelfSelectionId(
        target && target.seq >= reset.seq ? target : read(prior.where("ti.seq", "=", leaf.seq - 1)),
      );
      if (selected) {
        return selected;
      }
    }
    return fromNavigation(id, leaf.seq);
  };
}

export function findUnindexedNavigationEntry(
  projection: CurrentTranscriptProjection,
  id: string,
  beforeSeq?: number,
) {
  for (const row of iterateUnindexedTranscriptNavigation(projection, {
    eventIds: [id],
    maxRawSeq: beforeSeq === undefined ? undefined : beforeSeq - 1,
  })) {
    if (row.event.id === id) {
      return row;
    }
  }
  return undefined;
}

export function selectTranscriptNavigationRows(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  throughSeq?: number,
) {
  return getSessionKysely(database.db)
    .selectFrom("transcript_events")
    .select(
      projectTranscriptNavigationSql(database.db, transcriptEventNavigationSql(database.db)).as(
        "event_json",
      ),
    )
    .where("session_id", "=", sessionId)
    .$if(throughSeq !== undefined, (query) => query.where("seq", "<=", throughSeq!))
    .orderBy("seq", "asc");
}

function readTranscriptNavigationEvents(
  database: Pick<OpenClawAgentDatabase, "db" | "path">,
  sessionId: string,
  throughSeq?: number,
): unknown[] {
  const actor = readSessionActorTransactionState(database, { sessionId });
  if (actor?.transcript.complete) {
    const rows = actor.transcript.navigation;
    const end = throughSeq === undefined ? -1 : rows.findIndex((row) => row.seq > throughSeq);
    return structuredClone(end === -1 ? rows : rows.slice(0, end));
  }
  return Array.from(
    iterateSqliteQuerySync(
      database.db,
      selectTranscriptNavigationRows(database, sessionId, throughSeq),
    ),
    (row) => JSON.parse(row.event_json) as unknown,
  );
}

function readTranscriptIdentityInTransaction(
  database: Pick<OpenClawAgentDatabase, "db" | "path">,
  sessionId: string,
  eventId: string,
): { eventId: string; parentId: string | null; seq: number } | undefined {
  const actor = readSessionActorTransactionState(database, { sessionId });
  if (actor) {
    const row = actor.transcript.identities.get(eventId);
    if (row || actor.transcript.complete) {
      return row ? { eventId: row.event_id, parentId: row.parent_id, seq: row.seq } : undefined;
    }
  }
  const db = getSessionKysely(database.db);
  const row = executeSqliteQueryTakeFirstSync(
    database.db,
    db
      .selectFrom("transcript_event_identities")
      .select(["event_id", "parent_id", "seq"])
      .where("session_id", "=", sessionId)
      .where("event_id", "=", eventId)
      .limit(1),
  );
  return row ? { eventId: row.event_id, parentId: row.parent_id, seq: row.seq } : undefined;
}

function transcriptTreeReferenceExists(
  database: Pick<OpenClawAgentDatabase, "db" | "path">,
  sessionId: string,
  eventId: string | null,
): boolean {
  return (
    eventId === null ||
    readTranscriptIdentityInTransaction(database, sessionId, eventId) !== undefined
  );
}
