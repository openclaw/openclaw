import { isDeepStrictEqual } from "node:util";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import {
  jsonFirstStringValue,
  jsonNativeFieldsValid,
} from "../../infra/database-engine/json-values.js";
import {
  encodeSqliteStringSet,
  executeSqliteQuerySync,
  sqliteStringSet,
  sqliteStringSetEntries,
} from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection } from "../../infra/sql-connection.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import {
  conversationIdentityFromSessionEntry,
  prepareSessionConversationIdentity,
  isInheritedGroupAddress,
  resolveLinkedConversationTitle,
  type ConversationIdentity,
} from "./conversation-identity.js";
import { readConversationThreadFields } from "./conversation-record-policy.js";
import {
  parseConversationRouteContext,
  refreshStoredConversationRouteContext,
  serializeStoredConversationRouteContext,
  type ConversationRouteContext,
} from "./conversation-route-context.js";
import {
  conversationPublication,
  type ConversationAssociationRow,
  type ConversationPublication,
} from "./session-accessor.sqlite-conversation-publication.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope.js";
import type { SessionEntryWindowRow } from "./session-entry-window.types.js";
import type { SessionEntry } from "./types.js";

type SessionConversationRole = "participant" | "primary" | "related";

type PreparedSessionConversation = {
  addressOnly?: boolean;
  identity: ConversationIdentity;
  role: SessionConversationRole;
  routeContext?: ConversationRouteContext | null;
};

function preserveSessionConversationIdentity(params: {
  database: OpenClawAgentDatabase;
  identity: ConversationIdentity;
  subject?: string;
  sessionIds: string[];
}): ConversationIdentity {
  if (params.sessionIds.length === 0) {
    return params.identity;
  }
  const db = getSessionKysely(params.database.db);
  const row = executeSqliteQuerySync(
    params.database.db,
    db
      .selectFrom("session_conversations as sc")
      .innerJoin("conversations as c", "c.conversation_id", "sc.conversation_id")
      .select([
        "c.conversation_id",
        "c.channel",
        "c.account_id",
        "c.kind",
        "c.peer_id",
        "c.delivery_target",
        "c.parent_conversation_id",
        "c.thread_id",
        "c.native_channel_id",
        "c.native_direct_user_id",
        "c.label",
        "c.metadata_json",
      ])
      .where("sc.session_id", "in", params.sessionIds)
      .where("c.channel", "=", params.identity.channel)
      .where("c.account_id", "=", params.identity.accountId)
      .where("c.kind", "=", params.identity.kind)
      .where("c.delivery_target", "=", params.identity.deliveryTarget)
      .where("sc.role", "in", ["primary", "participant"])
      .where("c.thread_id", params.identity.threadId ? "=" : "is", params.identity.threadId ?? null)
      .orderBy("sc.last_seen_at", "desc")
      .limit(1),
  ).rows[0];
  const metadata = row?.metadata_json ? safeParseJsonRecord(row.metadata_json) : undefined;
  return row
    ? {
        conversationRef: row.conversation_id,
        channel: row.channel,
        accountId: row.account_id,
        kind: params.identity.kind,
        peerId: row.peer_id,
        deliveryTarget: row.delivery_target,
        ...(row.parent_conversation_id
          ? { parentConversationRef: row.parent_conversation_id }
          : {}),
        ...(row.thread_id ? { threadId: row.thread_id } : {}),
        ...(row.native_channel_id ? { nativeChannelId: row.native_channel_id } : {}),
        ...(row.native_direct_user_id ? { nativeDirectUserId: row.native_direct_user_id } : {}),
        ...resolveLinkedConversationTitle(
          params.identity,
          { label: row.label, metadata },
          params.subject,
        ),
      }
    : params.identity;
}

type SessionConversationWriteInput = {
  database: OpenClawAgentDatabase;
  entry: SessionEntry;
  previousEntry?: SessionEntry | null;
  canonicalPreviousEntry?: SessionEntry;
  previousWindow?: SessionEntryWindowRow | null;
  threadOwnerId?: string | null;
  observeConversation?: boolean;
  routeContext?: ConversationRouteContext | null;
  sessionScope: string;
};

export function prepareRetainedSessionConversationForWrite(
  params: SessionConversationWriteInput,
): { conversation: null; primaryConversationId: string | null } | undefined {
  if (
    !params.observeConversation &&
    params.threadOwnerId === undefined &&
    params.routeContext === undefined &&
    params.canonicalPreviousEntry?.sessionId === params.entry.sessionId &&
    params.canonicalPreviousEntry.lifecycleRevision === params.entry.lifecycleRevision &&
    params.previousWindow?.session_id === params.entry.sessionId &&
    params.previousWindow.session_scope === params.sessionScope &&
    isDeepStrictEqual(
      conversationIdentityFromSessionEntry(params.entry),
      conversationIdentityFromSessionEntry(params.canonicalPreviousEntry),
    )
  ) {
    return {
      conversation: null,
      primaryConversationId: params.previousWindow.primary_conversation_id,
    };
  }
  return undefined;
}

export function prepareSessionConversationForWrite(params: SessionConversationWriteInput): {
  conversation: PreparedSessionConversation | null;
  primaryConversationId: string | null;
} {
  const retained = prepareRetainedSessionConversationForWrite(params);
  if (retained) {
    return retained;
  }
  const routeContext =
    params.routeContext === null
      ? null
      : params.routeContext === undefined
        ? undefined
        : parseConversationRouteContext(params.routeContext);
  if (params.routeContext !== undefined && params.routeContext !== null && !routeContext) {
    throw new Error("Invalid conversation route context");
  }
  const { identity, addressOnly } = prepareSessionConversationIdentity({ ...params, routeContext });
  if (!identity) {
    return { conversation: null, primaryConversationId: null };
  }
  const conversation: PreparedSessionConversation = {
    addressOnly,
    identity:
      routeContext === undefined && params.threadOwnerId === undefined
        ? preserveSessionConversationIdentity({
            database: params.database,
            identity,
            subject: params.entry.subject,
            sessionIds: [params.entry.sessionId, params.previousEntry?.sessionId].filter(
              (sessionId): sessionId is string => Boolean(sessionId),
            ),
          })
        : identity,
    role: isInheritedGroupAddress(params.entry, identity)
      ? "related"
      : params.sessionScope === "shared-main" && identity.kind === "direct"
        ? "participant"
        : "primary",
    ...(routeContext !== undefined ? { routeContext } : {}),
  };
  return {
    conversation,
    primaryConversationId:
      conversation.role === "primary"
        ? conversation.identity.conversationRef
        : conversation.role === "related" &&
            params.previousWindow?.session_id === params.entry.sessionId &&
            params.previousWindow.primary_conversation_id !== conversation.identity.conversationRef
          ? params.previousWindow.primary_conversation_id
          : null,
  };
}

export function prepareConversationIdentities(identities: readonly ConversationIdentity[]) {
  if (!identities.length) {
    return undefined;
  }
  const current = new Map(identities.map((identity) => [identity.conversationRef, identity]));
  const rows = [...current.values()];
  const encoded = encodeSqliteStringSet(
    rows.flatMap((identity) => [
      identity.conversationRef,
      identity.channel,
      identity.accountId,
      identity.kind,
      identity.peerId,
      identity.deliveryTarget,
      identity.parentConversationRef ?? null,
      identity.threadId ?? null,
      identity.nativeChannelId ?? null,
      identity.nativeDirectUserId ?? null,
      identity.label ?? identity.fallbackLabel ?? null,
      identity.metadata ? JSON.stringify(identity.metadata) : null,
    ]),
  );
  // Keep the generated-name hint local to this write. The catalogue stores only
  // the effective label, including on the first insert or after an untitled import.
  const generated = rows.filter((row) => row.fallbackLabel).map((row) => row.conversationRef);
  return { encoded, generated, current };
}

export function upsertConversationIdentities(
  database: OpenClawAgentDatabase,
  prepared: ReturnType<typeof prepareConversationIdentities>,
  updatedAt: number,
  preserveExistingRefs?: readonly string[],
): ConversationPublication | undefined {
  if (!prepared) {
    return undefined;
  }
  const postgres = isPostgresSqlConnection(database.db);
  const db = getSessionKysely(database.db);
  const columns = [
    "conversation_id",
    "channel",
    "account_id",
    "kind",
    "peer_id",
    "delivery_target",
    "parent_conversation_id",
    "thread_id",
    "native_channel_id",
    "native_direct_user_id",
    "label",
    "metadata_json",
  ] as const;
  function write({ encoded, generated }: NonNullable<typeof prepared>, imported?: string[]) {
    const fields = sqliteStringSetEntries(encoded).as("field");
    const insert = db
      .insertInto("conversations")
      .columns([...columns, "created_at", "updated_at"])
      .expression((query) =>
        query
          .selectFrom(fields)
          .select((eb) => [
            ...columns.map((column, index) =>
              eb.fn
                .max<string>(
                  eb
                    .case()
                    .when(eb("field.key", "%", columns.length), "=", index)
                    .then(eb.ref("field.value"))
                    .end(),
                )
                .as(column),
            ),
            eb.val(updatedAt).as("created_at"),
            eb.val(updatedAt).as("updated_at"),
          ])
          .where("field.key", ">=", 0)
          .groupBy((eb) => eb.cast<number>(eb("field.key", "/", eb.lit(columns.length)), "integer"))
          .orderBy((eb) =>
            eb.cast<number>(eb("field.key", "/", eb.lit(columns.length)), "integer"),
          ),
      )
      .onConflict((conflict) => {
        const target = conflict.column("conversation_id");
        if (preserveExistingRefs) {
          return target.doNothing();
        }
        const update = target.doUpdateSet((eb) => {
          // An address-only directory refresh has no evidence to replace
          // an imported title. Keep the label and its source together.
          const incoming = eb.ref("excluded.metadata_json");
          const previous = eb.ref("conversations.metadata_json");
          const previousOwner = jsonFirstStringValue(database.db, previous, ["threadOwnerId"]);
          const owner = jsonFirstStringValue(database.db, incoming, ["threadOwnerId"]);
          const keepImport = imported
            ? eb("excluded.conversation_id", "in", sqliteStringSet(imported))
            : eb.and([
                generated.length
                  ? eb.or([
                      eb("excluded.label", "is", null),
                      eb("excluded.conversation_id", "in", sqliteStringSet(generated)),
                    ])
                  : eb("excluded.label", "is", null),
                eb.or([
                  eb("excluded.metadata_json", "is", null),
                  eb.and([
                    eb(jsonFirstStringValue(database.db, incoming, ["threadSource"]), "is", null),
                    eb(owner, "=", previousOwner),
                  ]),
                ]),
                eb(jsonFirstStringValue(database.db, previous, ["threadSource"]), "=", "imported"),
              ]);
          return {
            channel: eb.ref("excluded.channel"),
            account_id: eb.ref("excluded.account_id"),
            kind: eb.ref("excluded.kind"),
            peer_id: eb.ref("excluded.peer_id"),
            delivery_target: eb.ref("excluded.delivery_target"),
            parent_conversation_id: eb.ref("excluded.parent_conversation_id"),
            thread_id: eb.ref("excluded.thread_id"),
            native_channel_id: eb.ref("excluded.native_channel_id"),
            native_direct_user_id: eb.ref("excluded.native_direct_user_id"),
            label: eb
              .case()
              .when(keepImport)
              .then(eb.fn.coalesce("conversations.label", "excluded.label"))
              .else(eb.ref("excluded.label"))
              .end(),
            metadata_json: eb
              .case()
              .when(keepImport)
              .then(eb.ref("conversations.metadata_json"))
              .else(eb.ref("excluded.metadata_json"))
              .end(),
            updated_at: updatedAt,
          };
        });
        if (!postgres || imported) {
          return update;
        }
        return update.where((eb) =>
          eb.and([
            eb.or([
              eb("conversations.metadata_json", "is", null),
              jsonNativeFieldsValid(database.db, eb.ref("conversations.metadata_json")),
            ]),
            eb.or([
              eb("excluded.metadata_json", "is", null),
              jsonNativeFieldsValid(database.db, eb.ref("excluded.metadata_json")),
            ]),
          ]),
        );
      });
    return executeSqliteQuerySync(database.db, insert.returningAll()).rows;
  }
  const rows = write(prepared);
  if (postgres && !preserveExistingRefs && rows.length !== prepared.current.size) {
    const pending = new Map(prepared.current);
    for (const row of rows) {
      pending.delete(row.conversation_id);
    }
    const locked = executeSqliteQuerySync(
      database.db,
      db
        .selectFrom("conversations")
        .select(["conversation_id", "metadata_json"])
        .where("conversation_id", "in", sqliteStringSet([...pending.keys()])),
    ).rows;
    const imported: string[] = [];
    for (const { conversation_id, metadata_json } of locked) {
      const identity = pending.get(conversation_id);
      const saved = readConversationThreadFields(metadata_json);
      if (
        identity &&
        saved.importedThread &&
        (!identity.label || identity.fallbackLabel) &&
        (!identity.metadata ||
          (typeof identity.metadata.threadSource !== "string" &&
            saved.threadOwnerId !== undefined &&
            identity.metadata.threadOwnerId === saved.threadOwnerId))
      ) {
        imported.push(conversation_id);
      }
    }
    const batch = prepareConversationIdentities([...pending.values()]);
    if (!batch || locked.length !== pending.size) {
      throw new Error("Missing locked conversation during address refresh");
    }
    rows.push(...write(batch, imported));
  }
  return conversationPublication.stageRows(database, {
    catalogues: rows,
    preserveExistingRefs,
  });
}

export function linkSessionConversation(params: {
  database: OpenClawAgentDatabase;
  previousSessionId?: string;
  sessionId: string;
  conversation: PreparedSessionConversation;
  updatedAt: number;
}): void {
  const { database, sessionId, conversation, updatedAt } = params;
  const db = getSessionKysely(database.db);
  const readAssociation = (candidateSessionId: string) =>
    executeSqliteQuerySync(
      database.db,
      db
        .selectFrom("session_conversations")
        .select(["last_seen_at", "route_context_json"])
        .where("session_id", "=", candidateSessionId)
        .where("conversation_id", "=", conversation.identity.conversationRef)
        .orderBy("last_seen_at", "desc")
        .limit(1),
    ).rows[0];
  const existingAssociation =
    conversation.routeContext === undefined
      ? (readAssociation(sessionId) ??
        (params.previousSessionId && params.previousSessionId !== sessionId
          ? readAssociation(params.previousSessionId)
          : undefined))
      : undefined;
  const routeContextJson =
    conversation.routeContext === undefined
      ? existingAssociation
        ? refreshStoredConversationRouteContext(
            existingAssociation.route_context_json,
            existingAssociation.last_seen_at,
            updatedAt,
          )
        : null
      : serializeStoredConversationRouteContext(conversation.routeContext, updatedAt);
  const associations: ConversationAssociationRow[] = [];
  const removedAssociations: ConversationAssociationRow[] = [];
  if (conversation.role === "primary") {
    const stalePrimaryRows = executeSqliteQuerySync(
      database.db,
      db
        .deleteFrom("session_conversations")
        .where("session_id", "=", sessionId)
        .where("role", "=", "primary")
        .where("conversation_id", "!=", conversation.identity.conversationRef)
        .returningAll(),
    ).rows;
    if (stalePrimaryRows.length > 0) {
      const related = executeSqliteQuerySync(
        database.db,
        db
          .insertInto("session_conversations")
          .values(
            stalePrimaryRows.map((row) => ({
              session_id: sessionId,
              conversation_id: row.conversation_id,
              role: "related",
              route_context_json: refreshStoredConversationRouteContext(
                row.route_context_json,
                row.last_seen_at,
                updatedAt,
              ),
              first_seen_at: row.first_seen_at,
              last_seen_at: updatedAt,
            })),
          )
          .onConflict((conflict) =>
            conflict.columns(["session_id", "conversation_id", "role"]).doUpdateSet((eb) => ({
              route_context_json: eb.ref("excluded.route_context_json"),
              last_seen_at: updatedAt,
            })),
          )
          .returningAll(),
      ).rows;
      associations.push(...related);
      removedAssociations.push(...stalePrimaryRows);
    }
  }

  const removed = executeSqliteQuerySync(
    database.db,
    db
      .deleteFrom("session_conversations")
      .where("session_id", "=", sessionId)
      .where("conversation_id", "=", conversation.identity.conversationRef)
      .where("role", "!=", conversation.role)
      .returningAll(),
  ).rows;
  removedAssociations.push(...removed);
  const linked = executeSqliteQuerySync(
    database.db,
    db
      .insertInto("session_conversations")
      .values({
        session_id: sessionId,
        conversation_id: conversation.identity.conversationRef,
        role: conversation.role,
        route_context_json: routeContextJson,
        first_seen_at: updatedAt,
        last_seen_at: updatedAt,
      })
      .onConflict((conflict) =>
        conflict.columns(["session_id", "conversation_id", "role"]).doUpdateSet({
          route_context_json: routeContextJson,
          last_seen_at: updatedAt,
        }),
      )
      .returningAll(),
  ).rows;
  associations.push(...linked);
  conversationPublication.stageRows(database, { associations, removedAssociations });
}
