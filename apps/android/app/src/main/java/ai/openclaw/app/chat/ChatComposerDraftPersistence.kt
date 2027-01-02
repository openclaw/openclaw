package ai.openclaw.app.chat

import ai.openclaw.app.ui.chat.CHAT_COMPOSER_DRAFT_RECORD
import ai.openclaw.app.ui.chat.CHAT_COMPOSER_DRAFT_SNAPSHOT_FIELDS
import ai.openclaw.app.ui.chat.CHAT_COMPOSER_PENDING_MENTIONS_RECORD
import ai.openclaw.app.ui.chat.CHAT_COMPOSER_PENDING_SEND_RECORD
import ai.openclaw.app.ui.chat.CHAT_COMPOSER_PENDING_SEND_WITHOUT_INPUT_RECORD
import ai.openclaw.app.ui.chat.mergeChatComposerDraftCheckpoints
import androidx.room3.PooledConnection
import androidx.room3.executeSQL
import androidx.room3.useReaderConnection
import androidx.room3.withWriteTransaction
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import java.util.concurrent.ConcurrentHashMap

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

internal suspend fun PooledConnection.hasPersistedComposerDrafts(): Boolean = usePrepared("SELECT 1 FROM client_state_metadata WHERE key = 'chat-composer-drafts'") { it.step() }

private suspend fun PooledConnection.readChatComposerDrafts(): List<String>? {
  if (!hasPersistedComposerDrafts()) return null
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

private fun isPendingComposerCheckpoint(entry: List<String>): Boolean =
  entry.size == CHAT_COMPOSER_DRAFT_SNAPSHOT_FIELDS &&
    (entry[0] == CHAT_COMPOSER_PENDING_SEND_RECORD || entry[0] == CHAT_COMPOSER_PENDING_SEND_WITHOUT_INPUT_RECORD)

internal data class ChatComposerDraftAdmission(
  val ownerKey: List<String>,
  val previousDraft: List<String>?,
)

internal suspend fun PooledConnection.settleComposerDraftAdmission(
  commandId: String,
  admission: ChatComposerDraftAdmission,
) {
  val owner = admission.ownerKey
  val stored =
    usePrepared("SELECT composerDraftCheckpoint FROM outbox_branch_scopes WHERE gatewayId = ? AND sessionKey = ? AND ownerAgentId = ?") { statement ->
      statement.bindText(1, owner[1])
      statement.bindText(2, owner[3])
      statement.bindText(3, owner[2])
      if (!statement.step() || statement.isNull(0)) null else Json.decodeFromString<List<String>>(statement.getText(0))
    } ?: return
  check(stored.size % CHAT_COMPOSER_DRAFT_SNAPSHOT_FIELDS == 0) { "Invalid saved draft checkpoint" }
  val records = stored.chunked(CHAT_COMPOSER_DRAFT_SNAPSHOT_FIELDS)
  val hasPending = records.any { isPendingComposerCheckpoint(it) && it[6] == commandId }
  val retained =
    records.filterNot { entry ->
      ((isPendingComposerCheckpoint(entry) || entry[0] == CHAT_COMPOSER_PENDING_MENTIONS_RECORD) && entry[6] == commandId) ||
        (!hasPending && entry == admission.previousDraft)
    }
  if (retained.size == records.size) return
  usePrepared("UPDATE outbox_branch_scopes SET composerDraftCheckpoint = ?, composerDraftOrder = CASE WHEN ? = 0 THEN NULL ELSE composerDraftOrder END WHERE gatewayId = ? AND sessionKey = ? AND ownerAgentId = ?") { statement ->
    if (retained.isEmpty()) statement.bindNull(1) else statement.bindText(1, Json.encodeToString(retained.flatten()))
    statement.bindLong(2, retained.size.toLong())
    statement.bindText(3, owner[1])
    statement.bindText(4, owner[3])
    statement.bindText(5, owner[2])
    statement.step()
  }
}

internal class PreparedChatComposerDrafts(
  private val persistence: ChatComposerDraftPersistence,
  private val snapshot: List<String>?,
  private val restoreFailed: Boolean,
) {
  fun bind(
    savedState: List<String>?,
    recoverPendingSends: Boolean = true,
  ): ChatComposerDraftBinding {
    val restored = snapshot ?: savedState.orEmpty()
    val initial =
      if (recoverPendingSends) restored else restored.chunked(CHAT_COMPOSER_DRAFT_SNAPSHOT_FIELDS).filter { it.size == CHAT_COMPOSER_DRAFT_SNAPSHOT_FIELDS && it[0] == CHAT_COMPOSER_DRAFT_RECORD }.flatten()
    return ChatComposerDraftBinding(persistence, initial, snapshot != null, restoreFailed)
  }
}

internal class ChatComposerDraftBinding(
  private val persistence: ChatComposerDraftPersistence,
  val initial: List<String>,
  persisted: Boolean,
  restoreFailed: Boolean,
) {
  private val lock = Any()
  private var committed = if (persisted) initial else emptyList()
  private var pending = emptyList<List<String>>()
  private var registered = emptySet<Pair<String, String>>()
  private val failedState = MutableStateFlow(restoreFailed)
  val failed = failedState.asStateFlow()
  private var lastWrite: Deferred<Unit>? = null

  init {
    if (!persisted) save(initial)
  }

  private fun updateAdmissions() {
    if (pending.isEmpty()) {
      persistence.updateAdmissions(registered, emptyMap())
      registered = emptySet()
      return
    }
    val records = committed.chunked(CHAT_COMPOSER_DRAFT_SNAPSHOT_FIELDS).filter { it.size == CHAT_COMPOSER_DRAFT_SNAPSHOT_FIELDS }
    val drafts = records.filter { it[0] == CHAT_COMPOSER_DRAFT_RECORD }.associateBy { it.subList(1, 6) }
    val savedPending = records.filter(::isPendingComposerCheckpoint).associateBy { it[6] }
    val next =
      pending.associate { entry ->
        val key = entry[2] to entry[6]
        val previous = persistence.admission(key.first, key.second)
        val stored = savedPending[entry[6]]
        val currentOwner = entry.subList(1, 6).toList()
        val owner = stored?.subList(1, 6)?.toList() ?: previous?.ownerKey?.takeIf(drafts::containsKey) ?: currentOwner.takeIf(drafts::containsKey) ?: previous?.ownerKey ?: currentOwner
        val before = if (stored != null) null else drafts[owner] ?: previous?.previousDraft?.takeIf { it.subList(1, 6) == owner }
        key to ChatComposerDraftAdmission(owner, before)
      }
    persistence.updateAdmissions(registered, next)
    registered = next.keys
  }

  fun save(snapshot: List<String>) {
    val next = snapshot.toList()
    synchronized(lock) {
      pending = next.chunked(CHAT_COMPOSER_DRAFT_SNAPSHOT_FIELDS).filter(::isPendingComposerCheckpoint)
      updateAdmissions()
      lastWrite =
        persistence.enqueue { database ->
          try {
            val before = synchronized(lock) { committed }
            database.withWriteTransaction {
              writeChatComposerDrafts(mergeChatComposerDraftCheckpoints(before, next, readChatComposerDrafts().orEmpty()))
            }
            synchronized(lock) {
              committed = next
              updateAdmissions()
            }
            failedState.value = false
          } catch (error: Throwable) {
            failedState.value = true
            throw error
          }
        }
    }
  }

  suspend fun flush() {
    synchronized(lock) { lastWrite }?.await()
  }

  suspend fun wasAdmitted(commandId: String): Boolean = persistence.wasAdmitted(commandId)
}

internal class ChatComposerDraftPersistence(
  private val scope: CoroutineScope,
  private val openDatabase: suspend () -> ClientStateDatabase,
  val wasAdmitted: suspend (String) -> Boolean,
) {
  private val lock = Any()
  private var lastWrite: Deferred<*>? = null
  private val admissions = ConcurrentHashMap<Pair<String, String>, ChatComposerDraftAdmission>()

  fun admission(
    gatewayId: String,
    commandId: String,
  ): ChatComposerDraftAdmission? = admissions[gatewayId to commandId]

  fun updateAdmissions(
    previous: Set<Pair<String, String>>,
    next: Map<Pair<String, String>, ChatComposerDraftAdmission>,
  ) {
    (previous - next.keys).forEach(admissions::remove)
    admissions.putAll(next)
  }

  suspend fun prepare(): PreparedChatComposerDrafts =
    try {
      synchronized(lock) { lastWrite }?.join()
      val snapshot = openDatabase().useReaderConnection { it.readChatComposerDrafts() }
      PreparedChatComposerDrafts(this, snapshot, restoreFailed = false)
    } catch (error: CancellationException) {
      throw error
    } catch (_: Exception) {
      PreparedChatComposerDrafts(this, null, restoreFailed = true)
    }

  suspend fun <T> enqueueFromCaller(write: suspend (ClientStateDatabase) -> T): T {
    val completion = CompletableDeferred<Unit>(scope.coroutineContext[Job])
    val previous = synchronized(lock) { lastWrite.also { lastWrite = completion } }
    try {
      previous?.join()
      currentCoroutineContext().ensureActive()
      return write(openDatabase())
    } finally {
      if (previous == null || previous.isCompleted) {
        completion.complete(Unit)
      } else {
        scope.launch {
          previous.join()
          completion.complete(Unit)
        }
      }
    }
  }

  fun <T> enqueue(write: suspend (ClientStateDatabase) -> T): Deferred<T> =
    synchronized(lock) {
      val previous = lastWrite
      scope
        .async {
          previous?.join()
          write(openDatabase())
        }.also { lastWrite = it }
    }
}
