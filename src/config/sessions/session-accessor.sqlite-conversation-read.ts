import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import type { Expression, ExpressionBuilder, InferResult } from "kysely";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  sqliteStringSet,
} from "../../infra/kysely-sync.js";
import type { DB as OpenClawAgentKyselyDatabase } from "../../state/openclaw-agent-db.generated.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import {
  isBindableConversationAddress,
  normalizeStoredConversationRef,
  selectUniqueConversationRows,
  type MappedConversationRow,
} from "./conversation-record-policy.js";
import type { ConversationReadQuery, ConversationRecord } from "./conversation-registry.types.js";
import { parseStoredConversationRouteContext } from "./conversation-route-context.js";
import { parseSessionEntryJson } from "./session-accessor.sqlite-status.js";

export function conversationThreadMetadata<DB, TB extends keyof DB>(
  eb: ExpressionBuilder<DB, TB>,
  metadata: Expression<string | null>,
  field: "threadSource" | "threadOwnerId",
) {
  return eb
    .case()
    .when(eb.fn<number>("json_valid", [metadata]), "=", 1)
    .then(eb.fn<string | null>("json_extract", [metadata, eb.val(`$.${field}`)]))
    .end();
}

export function selectConversationRowsFromDatabase(
  database: Pick<OpenClawAgentDatabase, "db">,
  options: ConversationReadQuery = {},
): ConversationRecord[] {
  const db = getNodeSqliteKysely<
    Pick<
      OpenClawAgentKyselyDatabase,
      "conversations" | "session_conversations" | "session_windows" | "session_nodes"
    >
  >(database.db);
  let catalog = db
    .selectFrom("conversations as c")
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
      "c.created_at as conversation_created_at",
      "c.updated_at as conversation_updated_at",
    ])
    .select((eb) => [
      conversationThreadMetadata(eb, eb.ref("c.metadata_json"), "threadSource").as("thread_source"),
      conversationThreadMetadata(eb, eb.ref("c.metadata_json"), "threadOwnerId").as("thread_owner"),
    ]);
  const channel = normalizeOptionalLowercaseString(options.channel);
  if (channel) {
    catalog = catalog.where("c.channel", "=", channel);
  }
  const address = (row: InferResult<typeof catalog>[number]): ConversationRecord | null => {
    if (!isBindableConversationAddress(row)) {
      return null;
    }
    return {
      conversationRef: row.conversation_id,
      channel: row.channel,
      accountId: row.account_id,
      kind: row.kind,
      peerId: row.peer_id,
      target: row.delivery_target,
      ...(row.parent_conversation_id ? { parentConversationRef: row.parent_conversation_id } : {}),
      ...(row.thread_id ? { threadId: row.thread_id } : {}),
      ...(row.native_channel_id ? { nativeChannelId: row.native_channel_id } : {}),
      ...(row.native_direct_user_id ? { nativeDirectUserId: row.native_direct_user_id } : {}),
      ...(row.label ? { label: row.label } : {}),
      ...(typeof row.thread_owner === "string" ? { threadOwnerId: row.thread_owner } : {}),
      ...(row.thread_source === "imported" ? { importedThread: true as const } : {}),
      firstSeenAt: row.conversation_created_at,
      lastSeenAt: row.conversation_updated_at,
    };
  };
  const threads = options.threadAddresses;
  if (threads) {
    const selection = catalog
      .where("c.account_id", "=", threads.accountId)
      .where((eb) =>
        eb.or([
          eb("c.thread_id", "in", sqliteStringSet(threads.threadIds)),
          eb("c.delivery_target", "in", sqliteStringSet(threads.targets)),
          eb("c.peer_id", "in", sqliteStringSet(threads.targets)),
        ]),
      );
    // The same thread number can appear under many parents. Match the channel's
    // aliases against catalogue addresses before joining any session windows.
    return executeSqliteQuerySync(database.db, selection).rows.flatMap((row) => address(row) ?? []);
  }
  let query = catalog
    .leftJoin("session_conversations as sc", "sc.conversation_id", "c.conversation_id")
    .leftJoin("session_windows as s", "s.session_id", "sc.session_id")
    .leftJoin("session_nodes as sn", "sn.session_key", "s.session_key")
    .select([
      "sc.role",
      "sc.route_context_json",
      "sc.first_seen_at",
      "sc.last_seen_at",
      "s.session_id as associated_session_id",
      "sn.current_session_id as current_session_id",
      "sn.entry_json as current_entry_json",
      "sn.session_key as current_session_key",
    ]);
  if (options.deliveryAddress) {
    query = query
      .where("c.account_id", "=", options.deliveryAddress.accountId)
      .where("c.delivery_target", "in", options.deliveryAddress.targets)
      .where("s.chat_type", "is not", null);
    query = options.deliveryAddress.threadId
      ? query.where("c.thread_id", "=", options.deliveryAddress.threadId)
      : query.where("c.thread_id", "is", null);
  }
  if (options.conversationRef !== undefined) {
    query = query.where(
      "c.conversation_id",
      "=",
      normalizeStoredConversationRef(options.conversationRef),
    );
  }
  if (options.conversationRefs !== undefined) {
    query = query.where(
      "c.conversation_id",
      "in",
      sqliteStringSet(options.conversationRefs.map(normalizeStoredConversationRef)),
    );
  }
  if (options.currentSession) {
    query = query
      .where("sn.session_key", "=", options.currentSession.sessionKey)
      .where("s.session_id", "=", options.currentSession.sessionId);
  }
  if (options.primarySession) {
    query = query
      .where("s.session_id", "=", options.primarySession.sessionId)
      .where("s.session_key", "=", options.primarySession.sessionKey)
      .where("sn.current_session_id", "=", options.primarySession.sessionId)
      .where("sn.entry_valid", "=", 1)
      .whereRef("s.primary_conversation_id", "=", "c.conversation_id")
      .where("sc.role", "=", "primary");
  }
  if (options.currentBindingOnly) {
    query = query
      .whereRef("s.session_id", "=", "sn.current_session_id")
      .where("sn.entry_valid", "=", 1)
      .where((eb) =>
        eb.or([
          eb("sc.role", "=", "participant"),
          eb.and([
            eb("sc.role", "=", "primary"),
            eb("s.primary_conversation_id", "=", eb.ref("c.conversation_id")),
          ]),
        ]),
      );
  }
  const rows = executeSqliteQuerySync(
    database.db,
    query
      .orderBy((eb) => eb.fn.coalesce("sc.last_seen_at", "c.updated_at"), "desc")
      .orderBy("sn.updated_at", "desc"),
  ).rows;
  const mapConversationRow = (row: (typeof rows)[number]): MappedConversationRow | null => {
    const record = address(row);
    if (!record) {
      return null;
    }
    const role =
      row.role === "primary" || row.role === "participant" || row.role === "related"
        ? row.role
        : undefined;
    const currentEntry = row.current_entry_json
      ? parseSessionEntryJson({ entry_json: row.current_entry_json })
      : null;
    const hasCurrentBinding = currentEntry?.sessionId === row.current_session_id;
    const associationIsCurrent =
      hasCurrentBinding && row.associated_session_id === row.current_session_id;
    const routeContext = parseStoredConversationRouteContext(
      row.route_context_json,
      row.last_seen_at,
    );
    return {
      associationIsCurrent,
      record: {
        ...record,
        ...(role && hasCurrentBinding && row.current_session_id && row.current_session_key
          ? {
              sessionId: row.current_session_id,
              sessionKey: row.current_session_key,
              role,
            }
          : {}),
        ...(role ? { observedFromSession: true as const } : {}),
        ...(routeContext?.context !== undefined ? { routeContextObserved: true as const } : {}),
        ...(associationIsCurrent &&
        (options.deliveryAddress || options.primarySession) &&
        routeContext?.defaultThreadOwner &&
        !record.threadOwnerId
          ? { threadOwnerId: null }
          : {}),
        ...(routeContext?.context ? { routeContext: routeContext.context } : {}),
        firstSeenAt: row.first_seen_at ?? row.conversation_created_at,
        lastSeenAt: row.last_seen_at ?? row.conversation_updated_at,
      },
    };
  };
  if (options.deliveryAddress) {
    return rows.flatMap((row) => {
      const mapped = mapConversationRow(row);
      return mapped?.associationIsCurrent ? [mapped.record] : [];
    });
  }
  return selectUniqueConversationRows(rows, {
    conversationRef: (row) => row.conversation_id,
    map: mapConversationRow,
    limit: options.limit,
  });
}

export function resolveConversationInDatabase(
  database: Pick<OpenClawAgentDatabase, "db">,
  conversationRef: string,
): ConversationRecord | undefined {
  return selectConversationRowsFromDatabase(database, { conversationRef, limit: 1 })[0];
}
