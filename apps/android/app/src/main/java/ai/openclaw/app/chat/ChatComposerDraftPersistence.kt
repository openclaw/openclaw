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
import java.util.WeakHashMap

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

private suspend fun PooledConnection.hasPersistedComposerDrafts(): Boolean = usePrepared("SELECT 1 FROM client_state_metadata WHERE key = 'chat-composer-drafts'") { it.step() }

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

private fun pendingComposerKeys(snapshot: List<String>): Set<Pair<String, String>> = snapshot.chunked(CHAT_COMPOSER_DRAFT_SNAPSHOT_FIELDS).filter(::isPendingComposerCheckpoint).mapTo(linkedSetOf()) { it[2] to it[6] }

private fun omitAdmittedComposerRecords(
  snapshot: List<String>,
  admitted: Set<String>,
): List<String> =
  if (admitted.isEmpty()) {
    snapshot
  } else {
    snapshot
      .chunked(CHAT_COMPOSER_DRAFT_SNAPSHOT_FIELDS)
      .filterNot {
        it.size == CHAT_COMPOSER_DRAFT_SNAPSHOT_FIELDS &&
          (isPendingComposerCheckpoint(it) || it[0] == CHAT_COMPOSER_PENDING_MENTIONS_RECORD) && it[6] in admitted
      }.flatten()
  }

internal class PreparedChatComposerDrafts(
  private val persistence: ChatComposerDraftPersistence,
  private val snapshot: List<String>?,
  private val restoreFailed: Boolean,
) {
  fun bind(
    savedState: List<String>?,
    lifetime: Job? = null,
  ): ChatComposerDraftBinding = persistence.bind(snapshot ?: savedState.orEmpty(), snapshot != null, restoreFailed, lifetime)
}

internal class ChatComposerDraftBinding(
  private val persistence: ChatComposerDraftPersistence,
  val initial: List<String>,
  persisted: Boolean,
  restoreFailed: Boolean,
  private val lifetime: Job?,
) {
  val isActive: Boolean get() = lifetime?.isActive != false
  private val lock = Any()
  private var committed = if (persisted) initial else emptyList()
  private var latest = initial
  private val admitted = mutableSetOf<String>()
  private val failedState = MutableStateFlow(restoreFailed)
  val failed = failedState.asStateFlow()
  private var lastWrite: Deferred<Unit>? = null

  init {
    if (!persisted) save(initial)
  }

  fun save(snapshot: List<String>) = persistence.save(this, snapshot.toList())

  fun capture(snapshot: List<String>) {
    synchronized(lock) { latest = snapshot }
  }

  fun pendingKeys(): Set<Pair<String, String>> = synchronized(lock) { pendingComposerKeys(latest).filterNotTo(linkedSetOf()) { it.second in admitted } }

  fun captureAdmission(commandId: String): List<String>? =
    synchronized(lock) {
      latest.takeIf { commandId !in admitted && pendingComposerKeys(it).any { key -> key.second == commandId } }
    }

  fun plan(
    snapshot: List<String>,
    commandId: String? = null,
  ): Pair<List<String>, List<String>> =
    synchronized(lock) {
      committed to omitAdmittedComposerRecords(snapshot, if (commandId == null) admitted else admitted + commandId)
    }

  fun complete(
    snapshot: List<String>,
    written: List<String>,
    commandId: String? = null,
  ) {
    synchronized(lock) {
      committed = written
      if (commandId == null) admitted.retainAll(pendingComposerKeys(snapshot).map { it.second }.toSet()) else admitted.add(commandId)
    }
  }

  fun setFailed(value: Boolean) {
    failedState.value = value
  }

  fun track(write: Deferred<Unit>) {
    synchronized(lock) { lastWrite = write }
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
  private val bindings = WeakHashMap<ChatComposerDraftBinding, Set<Pair<String, String>>>()

  private fun refreshBinding(binding: ChatComposerDraftBinding) {
    val keys = binding.pendingKeys()
    if (keys.isEmpty() || !binding.isActive) bindings.remove(binding) else bindings[binding] = keys
  }

  fun bind(
    snapshot: List<String>,
    persisted: Boolean,
    restoreFailed: Boolean,
    lifetime: Job?,
  ): ChatComposerDraftBinding =
    synchronized(lock) {
      val live =
        bindings
          .filterKeys { it.isActive }
          .values
          .flatten()
          .toSet()
      val initial =
        snapshot
          .chunked(CHAT_COMPOSER_DRAFT_SNAPSHOT_FIELDS)
          .filterNot { entry ->
            entry.size == CHAT_COMPOSER_DRAFT_SNAPSHOT_FIELDS && entry[0] != CHAT_COMPOSER_DRAFT_RECORD && (entry[2] to entry[6]) in live
          }.flatten()
      ChatComposerDraftBinding(this, initial, persisted, restoreFailed, lifetime).also(::refreshBinding)
    }

  fun save(
    binding: ChatComposerDraftBinding,
    snapshot: List<String>,
  ) {
    synchronized(lock) {
      binding.capture(snapshot)
      refreshBinding(binding)
      binding.track(
        enqueueLocked { database ->
          try {
            val (before, next) = binding.plan(snapshot)
            database.withWriteTransaction { writeChatComposerDrafts(mergeChatComposerDraftCheckpoints(before, next, readChatComposerDrafts().orEmpty())) }
            binding.complete(snapshot, next)
            synchronized(lock) { refreshBinding(binding) }
            binding.setFailed(false)
          } catch (error: Throwable) {
            binding.setFailed(true)
            throw error
          }
        },
      )
    }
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

  suspend fun admit(
    gatewayId: String,
    commandId: String?,
    enqueue: suspend () -> ChatOutboxEnqueueResult,
  ): ChatOutboxEnqueueResult {
    val id = commandId?.trim()?.takeIf(String::isNotEmpty)
    val completion = CompletableDeferred<Unit>(scope.coroutineContext[Job])
    val (previous, checkpoint) =
      synchronized(lock) {
        val key = id?.let { gatewayId.trim() to it }
        val binding = key?.let { requested -> bindings.entries.firstOrNull { it.key.isActive && requested in it.value }?.key }
        val snapshot = if (id != null) binding?.captureAdmission(id) else null
        val prepared = if (binding != null && snapshot != null) binding to snapshot else null
        lastWrite.also { lastWrite = completion } to prepared
      }
    try {
      previous?.join()
      currentCoroutineContext().ensureActive()
      if (checkpoint == null || id == null) return enqueue()
      val (binding, snapshot) = checkpoint
      val (before, next) = binding.plan(snapshot, id)
      val result =
        openDatabase().withWriteTransaction {
          val result = enqueue()
          if (result is ChatOutboxEnqueueResult.Queued) {
            writeChatComposerDrafts(mergeChatComposerDraftCheckpoints(before, next, readChatComposerDrafts().orEmpty()))
          }
          result
        }
      if (result is ChatOutboxEnqueueResult.Queued) {
        binding.complete(snapshot, next, id)
        synchronized(lock) { refreshBinding(binding) }
        binding.setFailed(false)
      }
      return result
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

  private fun <T> enqueueLocked(write: suspend (ClientStateDatabase) -> T): Deferred<T> {
    val previous = lastWrite
    return scope
      .async {
        previous?.join()
        write(openDatabase())
      }.also { lastWrite = it }
  }

  fun <T> enqueue(write: suspend (ClientStateDatabase) -> T): Deferred<T> = synchronized(lock) { enqueueLocked(write) }
}
