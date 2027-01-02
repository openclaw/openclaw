package ai.openclaw.app.chat

import ai.openclaw.app.ui.chat.CHAT_COMPOSER_DRAFT_RECORD
import ai.openclaw.app.ui.chat.CHAT_COMPOSER_DRAFT_SNAPSHOT_FIELDS
import ai.openclaw.app.ui.chat.mergeChatComposerDraftCheckpoints
import androidx.room3.PooledConnection
import androidx.room3.executeSQL
import androidx.room3.useReaderConnection
import androidx.room3.withWriteTransaction
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json

internal suspend fun ClientStateDatabase.initializeChatComposerDrafts() {
  RoomChatCommandOutbox(this).initializeStorage()
  withWriteTransaction {
    val columns =
      usePrepared("PRAGMA table_info(outbox_branch_scopes)") { statement ->
        buildSet { while (statement.step()) add(statement.getText(1)) }
      }
    if ("composerDraftCheckpoint" !in columns) executeSQL("ALTER TABLE outbox_branch_scopes ADD COLUMN composerDraftCheckpoint TEXT")
    if ("composerDraftOrder" !in columns) executeSQL("ALTER TABLE outbox_branch_scopes ADD COLUMN composerDraftOrder INTEGER")
    executeSQL("CREATE INDEX IF NOT EXISTS outbox_composer_draft_order ON outbox_branch_scopes(composerDraftOrder) WHERE composerDraftCheckpoint IS NOT NULL")
  }
}

private suspend fun PooledConnection.readChatComposerDrafts(): List<String>? {
  val initialized = usePrepared("SELECT 1 FROM client_state_metadata WHERE key = 'chat-composer-drafts'") { it.step() }
  if (!initialized) return null
  return usePrepared("SELECT composerDraftCheckpoint FROM outbox_branch_scopes WHERE composerDraftCheckpoint IS NOT NULL ORDER BY composerDraftOrder") { statement ->
    buildList {
      while (statement.step()) {
        val checkpoint = Json.decodeFromString<List<String>>(statement.getText(0))
        check(checkpoint.size % CHAT_COMPOSER_DRAFT_SNAPSHOT_FIELDS == 0) { "Invalid saved draft checkpoint" }
        addAll(checkpoint)
      }
    }
  }
}

private suspend fun PooledConnection.writeChatComposerDrafts(snapshot: List<String>) {
  val stored =
    usePrepared("SELECT gatewayId, sessionKey, ownerAgentId, composerDraftCheckpoint, composerDraftOrder FROM outbox_branch_scopes WHERE composerDraftCheckpoint IS NOT NULL") { statement ->
      buildMap {
        while (statement.step()) put(listOf(statement.getText(0), statement.getText(1), statement.getText(2)), statement.getText(3) to statement.getLong(4))
      }
    }
  val grouped = snapshot.chunked(CHAT_COMPOSER_DRAFT_SNAPSHOT_FIELDS).withIndex().groupBy { (_, entry) -> listOf(entry[2], entry[4], entry[3]) }
  for (scope in stored.keys - grouped.keys) {
    usePrepared("UPDATE outbox_branch_scopes SET composerDraftCheckpoint = NULL, composerDraftOrder = NULL WHERE gatewayId = ? AND sessionKey = ? AND ownerAgentId = ?") { statement ->
      scope.forEachIndexed { index, value -> statement.bindText(index + 1, value) }
      statement.step()
    }
  }
  for ((scope, records) in grouped) {
    val checkpoint = Json.encodeToString(records.flatMap { it.value })
    val order = (records.lastOrNull { it.value[0] == CHAT_COMPOSER_DRAFT_RECORD } ?: records.first()).index.toLong()
    if (stored[scope] == (checkpoint to order)) continue
    usePrepared(
      "INSERT INTO outbox_branch_scopes (gatewayId, sessionKey, ownerAgentId, composerDraftCheckpoint, composerDraftOrder) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT(gatewayId, sessionKey, ownerAgentId) DO UPDATE SET composerDraftCheckpoint = excluded.composerDraftCheckpoint, composerDraftOrder = excluded.composerDraftOrder",
    ) { statement ->
      scope.forEachIndexed { index, value -> statement.bindText(index + 1, value) }
      statement.bindText(4, checkpoint)
      statement.bindLong(5, order)
      statement.step()
    }
  }
  executeSQL("INSERT OR IGNORE INTO client_state_metadata (key, value) VALUES ('chat-composer-drafts', 'ready')")
}

internal class PreparedChatComposerDrafts(
  private val persistence: ChatComposerDraftPersistence,
  private val snapshot: List<String>?,
  private val restoreFailed: Boolean,
) {
  fun bind(
    savedState: List<String>?,
    restorePersisted: Boolean = true,
  ): ChatComposerDraftBinding =
    ChatComposerDraftBinding(
      persistence,
      if (restorePersisted) snapshot ?: savedState.orEmpty() else savedState.orEmpty(),
      !restorePersisted || snapshot != null,
      restoreFailed,
    )
}

internal class ChatComposerDraftBinding(
  private val persistence: ChatComposerDraftPersistence,
  val initial: List<String>,
  persisted: Boolean,
  restoreFailed: Boolean,
) {
  private var committed = if (persisted) initial else emptyList()
  private val failedState = MutableStateFlow(restoreFailed)
  val failed = failedState.asStateFlow()
  private var lastWrite: Deferred<Unit>? = null

  init {
    if (!persisted) save(initial)
  }

  fun save(snapshot: List<String>) {
    val next = snapshot.toList()
    lastWrite =
      persistence.enqueue { database ->
        try {
          database.withWriteTransaction {
            writeChatComposerDrafts(mergeChatComposerDraftCheckpoints(committed, next, readChatComposerDrafts().orEmpty()))
          }
          committed = next
          failedState.value = false
        } catch (error: Throwable) {
          failedState.value = true
          throw error
        }
      }
  }

  suspend fun flush() {
    lastWrite?.await()
  }

  suspend fun wasAdmitted(commandId: String): Boolean = persistence.wasAdmitted(commandId)
}

internal class ChatComposerDraftPersistence(
  private val scope: CoroutineScope,
  private val openDatabase: suspend () -> ClientStateDatabase,
  val wasAdmitted: suspend (String) -> Boolean,
) {
  private val lock = Any()
  private var lastWrite: Deferred<Unit>? = null

  suspend fun prepare(): PreparedChatComposerDrafts =
    try {
      flush()
      val snapshot = openDatabase().useReaderConnection { it.readChatComposerDrafts() }
      PreparedChatComposerDrafts(this, snapshot, restoreFailed = false)
    } catch (error: CancellationException) {
      throw error
    } catch (_: Exception) {
      PreparedChatComposerDrafts(this, null, restoreFailed = true)
    }

  fun enqueue(write: suspend (ClientStateDatabase) -> Unit): Deferred<Unit> =
    synchronized(lock) {
      val previous = lastWrite
      scope
        .async {
          previous?.join()
          write(openDatabase())
        }.also { lastWrite = it }
    }

  suspend fun flush() {
    synchronized(lock) { lastWrite }?.await()
  }
}
