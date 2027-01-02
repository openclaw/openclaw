package ai.openclaw.app.chat

import ai.openclaw.app.gateway.GATEWAY_FRAME_ATTACHMENT_BUDGET_BYTES
import androidx.room3.ColumnInfo
import androidx.room3.Dao
import androidx.room3.Entity
import androidx.room3.Index
import androidx.room3.Insert
import androidx.room3.OnConflictStrategy
import androidx.room3.PooledConnection
import androidx.room3.PrimaryKey
import androidx.room3.Query
import androidx.room3.executeSQL
import androidx.room3.withWriteTransaction
import androidx.sqlite.SQLiteStatement
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import java.util.UUID

/** Upper bound of durable outbox rows per gateway; enqueue is refused beyond this. */
internal const val OUTBOX_MAX_QUEUED = 50

/** Crash-left UI receipts retained per Gateway/agent owner after outbox retirement. */
internal const val OUTBOX_ADMISSION_RECEIPTS_PER_ROUTING_OWNER = 16

/** Queued commands older than this are expired instead of sending stale instructions. */
internal const val OUTBOX_EXPIRY_MS = 48L * 60L * 60L * 1000L

/** lastError marker for items expired by [OUTBOX_EXPIRY_MS]; also shown in the UI row. */
internal const val OUTBOX_EXPIRED_ERROR = "expired"

/** Delivery is ambiguous after dispatch without an acknowledgement; retry needs explicit intent. */
internal const val OUTBOX_DELIVERY_UNCONFIRMED_ERROR = "delivery unconfirmed; retry manually"
internal const val OUTBOX_MAX_AUTOMATIC_RESENDS = 5
internal const val OUTBOX_TOO_LARGE_ERROR = "too large to send; delete it and send a smaller file"

/** Legacy persisted reason for commands parked by earlier app versions. */
internal const val OUTBOX_CONNECTION_CHANGED_ERROR = "connection changed before this command was sent; retry manually"

internal const val OUTBOX_RENAME_CHANGED_ERROR = "Session name changed while offline."
internal const val OUTBOX_RENAME_UNVERIFIED_ERROR = "Couldn’t verify the previous session name."

/** Owner-less migrated rows stay parked because their original default agent cannot be proven. */
internal const val OUTBOX_OWNER_CHANGED_ERROR = "chat owner changed before this message was sent; retry from the original chat"

/** User-visible reason for rows parked when their transcript branch loses ownership. */
internal const val OUTBOX_BRANCH_CHANGED_ERROR = "Session branch changed; review and retry this message."

private const val OUTBOX_BRANCH_PARK_MARKER = "\n# branch-park:"
private const val OUTBOX_BRANCH_SWITCH_LEASE_MS = 5L * 60L * 1000L

/**
 * gatedEpoch sentinel for rows migrated from schemas without epochs: it matches no live
 * connection generation until a dispatch claims the row.
 */
internal const val OUTBOX_GATED_EPOCH_NEVER = -1L

/** Chunk size for attachment BLOBs; each chunk row must stay well under Android's CursorWindow cap. */
internal const val OUTBOX_ATTACHMENT_CHUNK_BYTES = 512 * 1024

/** Upper bound of attachment bytes on one queued command (8 images plus a voice note fit). */
internal const val OUTBOX_MAX_COMMAND_ATTACHMENT_BYTES = 8L * 1024L * 1024L

internal const val OUTBOX_MAX_VIDEO_COMMAND_ATTACHMENT_BYTES = GATEWAY_FRAME_ATTACHMENT_BUDGET_BYTES

/** Upper bound of queued attachment bytes per gateway so the outbox database stays bounded. */
internal const val OUTBOX_MAX_GATEWAY_ATTACHMENT_BYTES = 48L * 1024L * 1024L

enum class ChatOutboxStatus(
  internal val dbValue: String,
) {
  Queued("queued"),
  Sending("sending"),

  /**
   * The gateway acknowledged the send, but only canonical chat.history proves the user turn was
   * durably persisted (the started ACK is emitted before the transcript write). Accepted rows are
   * retired exclusively by history confirmation, or parked as failed when confirmation never lands.
   */
  Accepted("accepted"),
  Failed("failed"),
  Stopped("stopped"),
  ;

  internal val isPending: Boolean get() = this != Failed && this != Stopped

  internal fun canRetry(lastError: String?): Boolean = this == Stopped || (this == Failed && chatOutboxDisplayError(lastError) != OUTBOX_TOO_LARGE_ERROR)

  internal companion object {
    // Schema bumps migrate explicitly, so unknown values should not occur; park anything
    // unexpected as Failed so it stays visible instead of silently sending.
    fun fromDb(value: String): ChatOutboxStatus = entries.firstOrNull { it.dbValue == value } ?: Failed
  }
}

/** Metadata for one durable attachment; bytes live in chunked BLOB rows keyed by [id]. */
data class ChatOutboxAttachment(
  val id: String,
  val type: String,
  val mimeType: String,
  val fileName: String,
  val durationMs: Long?,
  val byteLength: Long,
)

/** Largest stored photo a queued row decodes for its thumbnail; owned by the composer's image ceiling. */
internal const val OUTBOX_PREVIEW_IMAGE_MAX_BYTES = CHAT_COMPOSER_MAX_IMAGE_DECODED_BYTES

/** True for a stored photo small enough to preview from its outbox chunks. */
internal fun ChatOutboxAttachment.isOutboxPreviewImage(): Boolean =
  (type == "image" || mimeType.startsWith("image/", ignoreCase = true)) &&
    byteLength in 1..OUTBOX_PREVIEW_IMAGE_MAX_BYTES

/** One durable queued chat command; [id] doubles as the chat.send idempotency key. */
data class ChatOutboxItem(
  val id: String,
  val sessionKey: String,
  val text: String,
  // Normalized thinking level captured at enqueue time, so a later selector change cannot
  // silently alter how an already-queued command is delivered.
  val thinkingLevel: String,
  val createdAtMs: Long,
  val status: ChatOutboxStatus,
  val retryCount: Int,
  val lastError: String?,
  // Slash-command connection generation; the send claim rebinds it for late side answers.
  val gatedEpoch: Long? = null,
  // Captured at admission and sent explicitly on every replay. Unscoped session keys otherwise
  // follow the gateway's mutable default agent and can cross owners after process restart.
  val ownerAgentId: String?,
  val attachments: List<ChatOutboxAttachment> = emptyList(),
  /** Immutable ownership token for the current delivery decision. */
  val attemptVersion: Int = 1,
  /** Transcript branch generation captured atomically at enqueue/retry. */
  val branchEpoch: Int = 0,
  /** Current scope generation observed with this row snapshot. */
  val scopeBranchEpoch: Int = branchEpoch,
  /** True when a parked delivery may already have reached the gateway. */
  val parkedWasAccepted: Boolean = false,
  /** Preserves ambiguous transport evidence across later branch parking. */
  val hadUnacknowledgedSend: Boolean = false,
  val mentions: List<ChatHumanMention> = emptyList(),
  val delivery: ChatSendDelivery = ChatSendDelivery(),
  val sentSessionId: String? = null,
) {
  internal val canRetry: Boolean get() = status.canRetry(lastError)
  internal val canResend: Boolean get() = sentSessionId != null && retryCount < OUTBOX_MAX_AUTOMATIC_RESENDS

  /** The Gateway may already have this message, so it can be checked but not rewritten. */
  internal val deliveryUncertain: Boolean get() = status == ChatOutboxStatus.Failed && chatOutboxDisplayError(lastError) == OUTBOX_DELIVERY_UNCONFIRMED_ERROR
}

// Gateway webchat normalizes the first line of /name, accepting whitespace or a colon before
// the argument. An empty argument is a query; /name-like plugin commands are unrelated.
internal fun queuedRenameTitle(text: String): String? {
  val line = text.trim().substringBefore('\n').trimEnd()
  if (!line.startsWith("/name", ignoreCase = true)) return null
  val rest = line.substring(5)
  if (rest.isEmpty() || (rest.first() != ':' && !rest.first().isWhitespace())) return null
  return rest
    .trimStart()
    .removePrefix(":")
    .trim()
    .ifEmpty { null }
}

/** Durable branch ownership uses the same session+agent scope as outbox delivery. */
data class ChatOutboxScope(
  val sessionKey: String,
  val ownerAgentId: String,
)

/** Snapshot captured before history/bootstrap can advance the active transcript tip. */
data class ChatOutboxBranchState(
  val epoch: Int,
  val lastActiveLeafEntryId: String?,
  val hadPendingCommands: Boolean,
  val hadDeliverableCommands: Boolean = hadPendingCommands,
  val switchPendingSinceMs: Long?,
  val needsReconciliation: Boolean,
  val revision: Int,
)

sealed interface ChatOutboxBranchEvidence {
  val previousState: ChatOutboxBranchState

  data class History(
    override val previousState: ChatOutboxBranchState,
    val persistedAttempts: Map<String, Int> = emptyMap(),
  ) : ChatOutboxBranchEvidence

  data class BranchListing(
    override val previousState: ChatOutboxBranchState,
    val leafEntryIds: Set<String>,
  ) : ChatOutboxBranchEvidence
}

data class ChatOutboxMutationLease(
  val revision: Int,
  val startedAtMs: Long,
)

internal fun chatOutboxDisplayError(lastError: String?): String? = lastError?.substringBefore(OUTBOX_BRANCH_PARK_MARKER)

/** Attachment bytes captured at enqueue time; stored as binary chunks, never base64 at rest. */
class OutboxAttachmentPayload(
  val type: String,
  val mimeType: String,
  val fileName: String,
  val durationMs: Long?,
  val bytes: ByteArray,
)

/** One attachment re-assembled for a flush dispatch or a restored optimistic bubble. */
class LoadedOutboxAttachment(
  val attachment: ChatOutboxAttachment,
  val bytes: ByteArray,
)

private fun OutboxAttachmentPayload.isVideo(): Boolean = type == "video" || mimeType.startsWith("video/", ignoreCase = true)

internal fun outboxCommandAttachmentsWithinByteLimits(attachments: List<OutboxAttachmentPayload>): Boolean {
  val totalBytes = attachments.sumOf { it.bytes.size.toLong() }
  val nonVideoBytes = attachments.sumOf { if (it.isVideo()) 0L else it.bytes.size.toLong() }
  return totalBytes <= OUTBOX_MAX_VIDEO_COMMAND_ATTACHMENT_BYTES && nonVideoBytes <= OUTBOX_MAX_COMMAND_ATTACHMENT_BYTES
}

sealed interface ChatOutboxEnqueueResult {
  data class Queued(
    val item: ChatOutboxItem,
  ) : ChatOutboxEnqueueResult

  data object QueueFull : ChatOutboxEnqueueResult

  /** One command's attachments exceed its media-kind byte ceiling; deleting rows cannot help. */
  data object AttachmentsTooLarge : ChatOutboxEnqueueResult

  /** The per-gateway attachment byte budget is exhausted; deleting queued rows frees space. */
  data object StorageFull : ChatOutboxEnqueueResult

  /** No gateway identity is available (nothing paired/configured), so nothing can be queued. */
  data object Unavailable : ChatOutboxEnqueueResult
}

/**
 * Durable outbox for chat sends. Every send is journaled here before any network attempt so
 * process death always has exactly one recovery owner; rows survive until canonical chat.history
 * proves the user turn persisted, they terminally fail, expire, or the user deletes them.
 *
 * Unlike the disposable transcript cache, queued rows are user input that must survive process
 * restarts and schema migrations. Like the cache, callers bind every gateway-scoped operation to
 * an explicit [ChatCacheScope] gateway id captured before their suspend point, so a connection
 * switch cannot re-scope rows mid-operation.
 */
interface ChatCommandOutbox {
  /** All rows for [gatewayId] with attachment metadata, in dispatch order. */
  suspend fun load(gatewayId: String): List<ChatOutboxItem>

  /** True when the exact UI idempotency key committed, even if history retired its command row. */
  suspend fun wasAdmitted(id: String): Boolean

  suspend fun enqueue(
    gatewayId: String,
    sessionKey: String,
    text: String,
    thinkingLevel: String,
    nowMs: Long,
    attachments: List<OutboxAttachmentPayload> = emptyList(),
    gatedEpoch: Long? = null,
    ownerAgentId: String,
    idempotencyKey: String? = null,
    mentions: List<ChatHumanMention> = emptyList(),
    delivery: ChatSendDelivery = ChatSendDelivery(),
  ): ChatOutboxEnqueueResult

  /** Re-assembles the attachment bytes for one command, in stable position order. */
  suspend fun loadAttachments(id: String): List<LoadedOutboxAttachment>

  /** Re-assembles one stored attachment's bytes (for a queued-row preview), or null when absent. */
  suspend fun loadAttachmentBytes(attachmentId: String): ByteArray?

  /** Attempt-scoped transition; stale delivery callbacks must update nothing. */
  suspend fun updateStatusIfAttempt(
    id: String,
    expectedAttemptVersion: Int,
    status: ChatOutboxStatus,
    retryCount: Int,
    lastError: String?,
    expectedStatus: ChatOutboxStatus? = null,
  ): Int

  /**
   * Atomically claims a queued row for one dispatch (queued -> sending). Returns 0 when the row
   * vanished or another dispatcher already claimed it, so the direct-send path and the flush
   * loop can never both send the same row.
   */
  suspend fun claimForSendingIfAttempt(
    id: String,
    expectedAttemptVersion: Int,
    retryCount: Int,
    lastError: String?,
    dispatchEpoch: Long? = null,
    sentSessionId: String? = null,
  ): Int

  /**
   * Pins a row enqueued under the pre-hello "main" alias to the canonical session key it first
   * resolves to. Replay after that must never re-resolve, so a later default-agent change
   * cannot redirect already-captured input.
   */
  suspend fun pinSessionKey(
    id: String,
    sessionKey: String,
  )

  /**
   * User-driven retry of a failed or stopped row owned by [gatewayId], with [text] replacing the
   * original unless its delivery is uncertain: back to 'queued' with reset attempts
   * and a fresh createdAt, so an expired row is not immediately re-expired by the flush sweep.
   * Retries only the failure version displayed to the user and may mint a fresh client id.
   * Gated rows are re-stamped with the caller's current connection epoch, and queued successors
   * in the same session shift behind the retried row in their original order, so retrying an
   * ambiguous head can never make younger turns of the conversation overtake it.
   */
  suspend fun requeueForRetryIfCurrent(
    gatewayId: String,
    id: String,
    expectedAttemptVersion: Int,
    expectedRetryCount: Int,
    expectedLastError: String?,
    nowMs: Long,
    gatedEpoch: Long?,
    ownerAgentId: String? = null,
    replacementId: String? = null,
    text: String? = null,
  ): Int

  suspend fun delete(id: String)

  /** Deletes only an undispatched row; false means another lane already claimed or retired it. */
  suspend fun deleteIfQueued(id: String): Boolean

  /** Rewrites a message that has not started leaving the phone; false means it already did. */
  suspend fun updateQueuedText(
    id: String,
    text: String,
    gatedEpoch: Long?,
  ): Boolean

  /** Keeps which chat a chat started on this phone came from until the Gateway creates it. */
  suspend fun rememberChatOrigin(
    sessionKey: String,
    parentSessionKey: String,
  )

  suspend fun chatOrigin(sessionKey: String): String?

  fun localChatKeys(candidates: Set<String>): Flow<Set<String>>

  suspend fun forgetChatOrigin(sessionKey: String)

  /** Retires only the delivery attempts proven by canonical history; returns the removal count. */
  suspend fun confirmDeliveredAttempts(ids: Map<String, Int>): Int

  suspend fun branchState(
    gatewayId: String,
    scope: ChatOutboxScope,
  ): ChatOutboxBranchState?

  /** Installs the session-mutation lease only when this scope has no unconfirmed delivery. */
  suspend fun beginSessionMutation(
    gatewayId: String,
    scope: ChatOutboxScope,
    nowMs: Long,
  ): ChatOutboxMutationLease?

  suspend fun cancelSessionMutation(
    gatewayId: String,
    scope: ChatOutboxScope,
    lease: ChatOutboxMutationLease,
  ): Boolean

  /** Demotes and returns the same-transaction baseline used to classify later enqueues. */
  suspend fun demoteSessionMutationToReconciliationState(
    gatewayId: String,
    scope: ChatOutboxScope,
    lease: ChatOutboxMutationLease? = null,
  ): ChatOutboxBranchState?

  /**
   * Returns committed authority. History publication never adopts earlier input; branch listing
   * retains the admission boundary captured before the request or ambiguous local mutation.
   */
  suspend fun reconcileBranchScope(
    gatewayId: String,
    scope: ChatOutboxScope,
    evidence: ChatOutboxBranchEvidence,
    activeLeafEntryId: String?,
    activeTranscriptEntryIds: Set<String>,
    lastError: String,
    gatewayChecksLeaf: Boolean = false,
  ): ChatOutboxBranchState?

  suspend fun confirmBranchChange(
    gatewayId: String,
    scope: ChatOutboxScope,
    activeLeafEntryId: String?,
    lastError: String,
    lease: ChatOutboxMutationLease? = null,
  ): Boolean

  /** Drops queued commands for a deleted session so they cannot send into a dead session. */
  suspend fun deleteForSession(
    gatewayId: String,
    sessionKey: String,
    ownerAgentId: String,
  )

  /** Drops every queued command owned by one gateway identity. */
  suspend fun clearGateway(gatewayId: String)

  /** Crash safety: rows stuck in 'sending' after a killed process become visible failed rows. */
  suspend fun failSendingAfterRestart()

  /**
   * Expires stale rows to 'failed' instead of sending stale commands: queued rows older than
   * [OUTBOX_EXPIRY_MS] expire, and accepted rows never confirmed within the same window park
   * as delivery-unconfirmed so they stay visible for manual review.
   */
  suspend fun expireStale(
    gatewayId: String,
    nowMs: Long,
  )
}

@Entity(tableName = "outbox_commands")
internal data class OutboxCommandEntity(
  @PrimaryKey val id: String,
  val gatewayId: String,
  val sessionKey: String,
  val text: String,
  val thinkingLevel: String,
  val createdAtMs: Long,
  val status: String,
  val retryCount: Int,
  val lastError: String?,
  val gatedEpoch: Long?,
  val ownerAgentId: String?,
)

@Entity(tableName = "composer_send_admissions")
internal data class ComposerSendAdmissionEntity(
  @PrimaryKey val id: String,
  val gatewayId: String,
  val ownerAgentId: String,
  val sessionKey: String,
)

@Entity(
  tableName = "outbox_attachments",
  indices = [Index("commandId")],
)
internal data class OutboxAttachmentEntity(
  @PrimaryKey val id: String,
  val commandId: String,
  val position: Int,
  val type: String,
  val mimeType: String,
  val fileName: String,
  val durationMs: Long?,
  val byteLength: Long,
)

@Entity(
  tableName = "outbox_attachment_chunks",
  primaryKeys = ["attachmentId", "chunkIndex"],
)
internal class OutboxAttachmentChunkEntity(
  val attachmentId: String,
  val chunkIndex: Int,
  @ColumnInfo(typeAffinity = ColumnInfo.BLOB) val bytes: ByteArray,
)

@Dao
internal interface ChatOutboxDao {
  // One-time legacy import reads small metadata sets plus bounded BLOB pages before copying them
  // into client-state. Runtime callers remain gateway-scoped below.
  @Query("SELECT * FROM outbox_commands ORDER BY gatewayId, rowid")
  suspend fun allCommands(): List<OutboxCommandEntity>

  @Query("SELECT * FROM composer_send_admissions ORDER BY gatewayId ASC, ownerAgentId ASC, id ASC")
  suspend fun allAdmissionReceipts(): List<ComposerSendAdmissionEntity>

  @Query("SELECT * FROM outbox_attachments ORDER BY commandId ASC, position ASC")
  suspend fun allAttachments(): List<OutboxAttachmentEntity>

  @Query(
    "SELECT * FROM outbox_attachment_chunks " +
      "WHERE :afterAttachmentId IS NULL OR attachmentId > :afterAttachmentId " +
      "OR (attachmentId = :afterAttachmentId AND chunkIndex > :afterChunkIndex) " +
      "ORDER BY attachmentId ASC, chunkIndex ASC LIMIT :limit",
  )
  suspend fun attachmentChunkPage(
    afterAttachmentId: String?,
    afterChunkIndex: Int,
    limit: Int,
  ): List<OutboxAttachmentChunkEntity>

  @Insert(onConflict = OnConflictStrategy.REPLACE)
  suspend fun upsertImportedCommands(rows: List<OutboxCommandEntity>)

  @Insert(onConflict = OnConflictStrategy.REPLACE)
  suspend fun upsertImportedAdmissionReceipts(rows: List<ComposerSendAdmissionEntity>)

  @Insert(onConflict = OnConflictStrategy.REPLACE)
  suspend fun upsertImportedAttachments(rows: List<OutboxAttachmentEntity>)

  @Insert(onConflict = OnConflictStrategy.REPLACE)
  suspend fun upsertImportedAttachmentChunks(rows: List<OutboxAttachmentChunkEntity>)

  // A queued follower waits behind earlier admissions in its chat, even if Retry renewed one.
  // Already-dispatched rows keep their position; no follower's expiry clock is rewritten.
  @Query(
    "SELECT * FROM outbox_commands WHERE gatewayId = :gatewayId ORDER BY " +
      "CASE WHEN status = 'queued' THEN MAX(createdAtMs) OVER (" +
      "PARTITION BY sessionKey, ownerAgentId ORDER BY rowid ROWS UNBOUNDED PRECEDING) ELSE createdAtMs END, rowid",
  )
  suspend fun commands(gatewayId: String): List<OutboxCommandEntity>

  @Query("SELECT * FROM outbox_commands WHERE id = :id")
  suspend fun command(id: String): OutboxCommandEntity?

  @Query(
    "SELECT id FROM outbox_commands WHERE gatewayId = :gatewayId AND sessionKey = :sessionKey " +
      "AND ownerAgentId = :ownerAgentId",
  )
  suspend fun commandIdsForSession(
    gatewayId: String,
    sessionKey: String,
    ownerAgentId: String,
  ): List<String>

  @Query("SELECT id FROM outbox_commands WHERE gatewayId = :gatewayId")
  suspend fun commandIdsForGateway(gatewayId: String): List<String>

  @Query("SELECT COUNT(*) FROM outbox_commands WHERE gatewayId = :gatewayId")
  suspend fun count(gatewayId: String): Int

  @Query("SELECT MAX(createdAtMs) FROM outbox_commands WHERE gatewayId = :gatewayId")
  suspend fun maxCreatedAt(gatewayId: String): Long?

  @Insert
  suspend fun insert(row: OutboxCommandEntity)

  @Query("UPDATE outbox_commands SET status = :status, retryCount = :retryCount, lastError = :lastError WHERE id = :id")
  suspend fun updateStatus(
    id: String,
    status: String,
    retryCount: Int,
    lastError: String?,
  ): Int

  @Query(
    "UPDATE outbox_commands SET status = 'sending', retryCount = :retryCount, lastError = :lastError, gatedEpoch = :gatedEpoch " +
      "WHERE id = :id AND status = 'queued'",
  )
  suspend fun claimQueuedForSending(
    id: String,
    retryCount: Int,
    lastError: String?,
    gatedEpoch: Long?,
  ): Int

  @Query("UPDATE outbox_commands SET text = :text, gatedEpoch = :gatedEpoch WHERE id = :id AND status = 'queued'")
  suspend fun updateQueuedText(
    id: String,
    text: String,
    gatedEpoch: Long?,
  ): Int

  @Query("UPDATE outbox_commands SET sessionKey = :sessionKey WHERE id = :id")
  suspend fun updateSessionKey(
    id: String,
    sessionKey: String,
  )

  @Query("UPDATE outbox_commands SET status = 'failed', lastError = :error WHERE status = 'sending'")
  suspend fun failAllSending(error: String)

  @Query(
    "UPDATE outbox_commands SET id = :replacementId, status = 'queued', retryCount = 0, lastError = NULL, createdAtMs = :createdAtMs, " +
      "gatedEpoch = :gatedEpoch, ownerAgentId = :ownerAgentId, text = :text " +
      "WHERE id = :id AND gatewayId = :gatewayId AND status IN ('failed', 'stopped')",
  )
  suspend fun requeueForRetry(
    id: String,
    replacementId: String,
    text: String,
    gatewayId: String,
    createdAtMs: Long,
    gatedEpoch: Long?,
    ownerAgentId: String?,
  ): Int

  @Query(
    "UPDATE outbox_commands SET status = 'failed', lastError = :error " +
      "WHERE gatewayId = :gatewayId AND status = :fromStatus AND createdAtMs <= :cutoffMs",
  )
  suspend fun expireStatusAtOrBefore(
    gatewayId: String,
    cutoffMs: Long,
    fromStatus: String,
    error: String,
  )

  @Query("DELETE FROM outbox_commands WHERE id = :id")
  suspend fun delete(id: String): Int

  @Query("SELECT status FROM outbox_commands WHERE id = :id")
  suspend fun status(id: String): String?

  @Query("SELECT EXISTS(SELECT 1 FROM composer_send_admissions WHERE id = :id)")
  suspend fun hasAdmissionReceipt(id: String): Boolean

  @Insert
  suspend fun insertAdmissionReceipt(row: ComposerSendAdmissionEntity)

  @Query("DELETE FROM composer_send_admissions WHERE id = :id")
  suspend fun deleteAdmissionReceipt(id: String): Int

  // Live command rows remain recovery proof even during a send burst. The agent-wide window
  // bounds retired receipts across sessions while a lifecycle save catches up with SavedState.
  @Query(
    "DELETE FROM composer_send_admissions WHERE gatewayId = :gatewayId AND ownerAgentId = :ownerAgentId " +
      "AND id NOT IN (SELECT id FROM outbox_commands) " +
      "AND rowid NOT IN " +
      "(SELECT rowid FROM composer_send_admissions WHERE gatewayId = :gatewayId AND ownerAgentId = :ownerAgentId " +
      "AND id NOT IN (SELECT id FROM outbox_commands) " +
      "ORDER BY rowid DESC LIMIT :keep)",
  )
  suspend fun pruneAdmissionReceipts(
    gatewayId: String,
    ownerAgentId: String,
    keep: Int,
  )

  @Query("DELETE FROM composer_send_admissions WHERE gatewayId = :gatewayId")
  suspend fun deleteAdmissionReceiptsForGateway(gatewayId: String)

  @Query(
    "DELETE FROM composer_send_admissions WHERE gatewayId = :gatewayId AND sessionKey = :sessionKey " +
      "AND ownerAgentId = :ownerAgentId",
  )
  suspend fun deleteAdmissionReceiptsForSession(
    gatewayId: String,
    sessionKey: String,
    ownerAgentId: String,
  )

  @Query("SELECT * FROM outbox_attachments WHERE commandId IN (:commandIds) ORDER BY position ASC")
  suspend fun attachmentsForCommands(commandIds: List<String>): List<OutboxAttachmentEntity>

  @Query("SELECT bytes FROM outbox_attachment_chunks WHERE attachmentId = :attachmentId ORDER BY chunkIndex ASC")
  suspend fun chunksForAttachment(attachmentId: String): List<ByteArray>

  @Insert
  suspend fun insertAttachment(row: OutboxAttachmentEntity)

  @Insert
  suspend fun insertChunk(row: OutboxAttachmentChunkEntity)

  @Query(
    "SELECT COALESCE(SUM(byteLength), 0) FROM outbox_attachments WHERE commandId IN " +
      "(SELECT id FROM outbox_commands WHERE gatewayId = :gatewayId)",
  )
  suspend fun attachmentBytesForGateway(gatewayId: String): Long

  @Query(
    "DELETE FROM outbox_attachment_chunks WHERE attachmentId IN " +
      "(SELECT id FROM outbox_attachments WHERE commandId = :commandId)",
  )
  suspend fun deleteChunksForCommand(commandId: String)

  @Query("DELETE FROM outbox_attachments WHERE commandId = :commandId")
  suspend fun deleteAttachmentsForCommand(commandId: String)

  @Query("UPDATE outbox_attachments SET commandId = :replacementId WHERE commandId = :commandId")
  suspend fun replaceAttachmentCommandId(
    commandId: String,
    replacementId: String,
  )
}

/**
 * Room-backed [ChatCommandOutbox] in the durable client-state database. Callers pass the gateway
 * id captured before their suspend point; a blank identity disables both reads and writes.
 * Command rows and their attachment bytes are admitted and retired in single transactions, so
 * a crash can never orphan bytes or strand a row without its attachments.
 */
class RoomChatCommandOutbox internal constructor(
  private val openDatabase: suspend () -> ClientStateDatabase,
) : ChatCommandOutbox {
  internal constructor(database: ClientStateDatabase) : this({ database })

  private val chatOriginsRevision = MutableStateFlow(0L)

  internal suspend fun initializeStorage() = openDatabase().withOutboxTransaction {}

  internal data class DeliveryState(
    val attemptVersion: Int,
    val branchEpoch: Int,
    val parkedWasAccepted: Boolean,
    val hadUnacknowledgedSend: Boolean,
    val mentions: List<ChatHumanMention> = emptyList(),
    val sentSessionId: String? = null,
  )

  override suspend fun load(gatewayId: String): List<ChatOutboxItem> {
    val database = openDatabase()
    val gateway = scopedGatewayId(gatewayId) ?: return emptyList()
    return database.withOutboxTransaction {
      val dao = database.outboxDao()
      val rows = dao.commands(gateway)
      if (rows.isEmpty()) return@withOutboxTransaction emptyList()
      val attachmentsByCommand = dao.attachmentsForCommands(rows.map { it.id }).groupBy { it.commandId }
      rows.map { row ->
        val scope = row.branchScope()
        ensureBranchScopeLocked(gateway, scope)
        val branch = ensureDeliveryStateLocked(row, scope)
        val (delivery, options) = checkNotNull(readDeliveryLocked(row.id))
        row.toItem(
          attachments = attachmentsByCommand[row.id].orEmpty(),
          deliveryState = delivery,
          scopeBranchEpoch = checkNotNull(branch).epoch,
          delivery = options,
          sentSessionId = delivery.sentSessionId,
        )
      }
    }
  }

  override suspend fun wasAdmitted(id: String): Boolean {
    val database = openDatabase()
    val dao = database.outboxDao()
    return dao.status(id) != null || dao.hasAdmissionReceipt(id)
  }

  override suspend fun enqueue(
    gatewayId: String,
    sessionKey: String,
    text: String,
    thinkingLevel: String,
    nowMs: Long,
    attachments: List<OutboxAttachmentPayload>,
    gatedEpoch: Long?,
    ownerAgentId: String,
    idempotencyKey: String?,
    mentions: List<ChatHumanMention>,
    delivery: ChatSendDelivery,
  ): ChatOutboxEnqueueResult {
    val database = openDatabase()
    val gateway = scopedGatewayId(gatewayId) ?: return ChatOutboxEnqueueResult.Unavailable
    val key = sessionKey.trim().takeIf { it.isNotEmpty() } ?: return ChatOutboxEnqueueResult.Unavailable
    val owner = normalizedOutboxOwnerAgentId(ownerAgentId) ?: return ChatOutboxEnqueueResult.Unavailable
    val attachmentBytes = attachments.sumOf { it.bytes.size.toLong() }
    if (!outboxCommandAttachmentsWithinByteLimits(attachments)) {
      return ChatOutboxEnqueueResult.AttachmentsTooLarge
    }
    val dao = database.outboxDao()
    // Admission is one transaction: capacity checks plus the command, attachment, and chunk
    // rows commit atomically, so durable admission is all-or-nothing across a crash. The row
    // bound counts every row (failed included) so total storage stays capped; failed rows are
    // user-visible and deletable, so a full queue is always recoverable from the UI.
    return database.withOutboxTransaction {
      if (dao.count(gateway) >= OUTBOX_MAX_QUEUED) {
        return@withOutboxTransaction ChatOutboxEnqueueResult.QueueFull
      }
      if (attachmentBytes > 0 &&
        dao.attachmentBytesForGateway(gateway) + attachmentBytes > OUTBOX_MAX_GATEWAY_ATTACHMENT_BYTES
      ) {
        return@withOutboxTransaction ChatOutboxEnqueueResult.StorageFull
      }
      // New admissions follow existing work even if the wall clock moves backward.
      val createdAt = maxOf(nowMs, (dao.maxCreatedAt(gateway) ?: Long.MIN_VALUE) + 1)
      val requestedId = idempotencyKey?.trim()?.takeIf { it.isNotEmpty() }
      val entity =
        OutboxCommandEntity(
          id = requestedId ?: UUID.randomUUID().toString(),
          gatewayId = gateway,
          sessionKey = key,
          text = text,
          thinkingLevel = thinkingLevel,
          createdAtMs = createdAt,
          status = ChatOutboxStatus.Queued.dbValue,
          retryCount = 0,
          lastError = null,
          gatedEpoch = gatedEpoch,
          ownerAgentId = owner,
        )
      if (requestedId != null) {
        // The receipt commits with the row and outlives history retirement. SavedState can then
        // prove this draft was admitted even if reconnect reconciliation already deleted the row.
        dao.insertAdmissionReceipt(
          ComposerSendAdmissionEntity(
            id = requestedId,
            gatewayId = gateway,
            ownerAgentId = owner,
            sessionKey = key,
          ),
        )
        dao.pruneAdmissionReceipts(
          gatewayId = gateway,
          ownerAgentId = owner,
          keep = OUTBOX_ADMISSION_RECEIPTS_PER_ROUTING_OWNER,
        )
      }
      dao.insert(entity)
      val scope = ChatOutboxScope(sessionKey = key, ownerAgentId = owner)
      ensureBranchScopeLocked(gateway, scope)
      val branchEpoch = checkNotNull(readBranchStateLocked(gateway, scope)).epoch
      val deliveryState = DeliveryState(1, branchEpoch, parkedWasAccepted = false, hadUnacknowledgedSend = false, mentions = mentions)
      insertDeliveryStateLocked(entity.id, deliveryState)
      if (delivery != ChatSendDelivery()) insertSendOptionsLocked(entity.id, delivery)
      val storedAttachments =
        attachments.mapIndexed { position, payload ->
          val attachmentEntity =
            OutboxAttachmentEntity(
              id = UUID.randomUUID().toString(),
              commandId = entity.id,
              position = position,
              type = payload.type,
              mimeType = payload.mimeType,
              fileName = payload.fileName,
              durationMs = payload.durationMs,
              byteLength = payload.bytes.size.toLong(),
            )
          dao.insertAttachment(attachmentEntity)
          for (offset in payload.bytes.indices step OUTBOX_ATTACHMENT_CHUNK_BYTES) {
            dao.insertChunk(
              OutboxAttachmentChunkEntity(
                attachmentId = attachmentEntity.id,
                chunkIndex = offset / OUTBOX_ATTACHMENT_CHUNK_BYTES,
                bytes = payload.bytes.copyOfRange(offset, minOf(offset + OUTBOX_ATTACHMENT_CHUNK_BYTES, payload.bytes.size)),
              ),
            )
          }
          attachmentEntity
        }
      ChatOutboxEnqueueResult.Queued(
        entity.toItem(
          attachments = storedAttachments,
          deliveryState = deliveryState,
          scopeBranchEpoch = branchEpoch,
          delivery = delivery,
        ),
      )
    }
  }

  override suspend fun loadAttachments(id: String): List<LoadedOutboxAttachment> {
    val database = openDatabase()
    val dao = database.outboxDao()
    return dao.attachmentsForCommands(listOf(id)).map { row ->
      val bytes = loadAttachmentBytes(row.id) ?: ByteArray(0)
      LoadedOutboxAttachment(attachment = row.toAttachment(), bytes = bytes)
    }
  }

  override suspend fun loadAttachmentBytes(attachmentId: String): ByteArray? {
    val chunks = openDatabase().outboxDao().chunksForAttachment(attachmentId)
    if (chunks.isEmpty()) return null
    val bytes = ByteArray(chunks.sumOf { it.size })
    var offset = 0
    for (chunk in chunks) {
      chunk.copyInto(bytes, offset)
      offset += chunk.size
    }
    return bytes
  }

  override suspend fun updateStatusIfAttempt(
    id: String,
    expectedAttemptVersion: Int,
    status: ChatOutboxStatus,
    retryCount: Int,
    lastError: String?,
    expectedStatus: ChatOutboxStatus?,
  ): Int {
    val database = openDatabase()
    return database.withOutboxTransaction {
      val state = readDeliveryStateLocked(id) ?: return@withOutboxTransaction 0
      if (state.attemptVersion != expectedAttemptVersion) return@withOutboxTransaction 0
      if (expectedStatus != null) {
        val currentStatus = database.outboxDao().status(id) ?: return@withOutboxTransaction 0
        if (currentStatus != expectedStatus.dbValue) return@withOutboxTransaction 0
      }
      val updated = database.outboxDao().updateStatus(id, status.dbValue, retryCount, lastError)
      if (updated > 0) {
        insertDeliveryStateLocked(
          commandId = id,
          state =
            state.copy(
              attemptVersion = expectedAttemptVersion + if (status == ChatOutboxStatus.Queued) 1 else 0,
              hadUnacknowledgedSend = true,
            ),
        )
      }
      updated
    }
  }

  override suspend fun claimForSendingIfAttempt(
    id: String,
    expectedAttemptVersion: Int,
    retryCount: Int,
    lastError: String?,
    dispatchEpoch: Long?,
    sentSessionId: String?,
  ): Int {
    val database = openDatabase()
    return database.withOutboxTransaction {
      val dao = database.outboxDao()
      val row = dao.command(id) ?: return@withOutboxTransaction 0
      val delivery = readDeliveryStateLocked(id) ?: return@withOutboxTransaction 0
      if (delivery.attemptVersion != expectedAttemptVersion) return@withOutboxTransaction 0
      val scope = row.branchScope()
      ensureBranchScopeLocked(row.gatewayId, scope)
      val branch = readBranchStateLocked(row.gatewayId, scope) ?: return@withOutboxTransaction 0
      if (branch.switchPendingSinceMs != null || branch.needsReconciliation || delivery.branchEpoch != branch.epoch) {
        return@withOutboxTransaction 0
      }
      val isResend = retryCount == row.retryCount + 1 && sentSessionId != null && sentSessionId == delivery.sentSessionId
      if (isResend && row.status == ChatOutboxStatus.Accepted.dbValue) {
        dao.updateStatus(id, ChatOutboxStatus.Queued.dbValue, retryCount, null)
      }
      val claimed =
        dao.claimQueuedForSending(
          id = id,
          retryCount = retryCount,
          lastError = lastError,
          gatedEpoch = row.gatedEpoch?.let { dispatchEpoch ?: it },
        )
      if (claimed > 0) writeSentSessionLocked(id, sentSessionId)
      claimed
    }
  }

  override suspend fun pinSessionKey(
    id: String,
    sessionKey: String,
  ) {
    val database = openDatabase()
    val key = sessionKey.trim().takeIf { it.isNotEmpty() } ?: return
    database.withOutboxTransaction {
      val dao = database.outboxDao()
      val row = dao.command(id) ?: return@withOutboxTransaction
      if (row.sessionKey == key) return@withOutboxTransaction
      val owner =
        normalizedOutboxOwnerAgentId(row.ownerAgentId)
          ?: throw IllegalStateException("cannot pin an ownerless outbox row")
      val previousScope = row.branchScope()
      ensureBranchScopeLocked(row.gatewayId, previousScope)
      ensureDeliveryStateLocked(row, previousScope)
      val delivery = checkNotNull(readDeliveryStateLocked(id))
      val nextScope = ChatOutboxScope(key, owner)
      ensureBranchScopeLocked(row.gatewayId, nextScope)
      val nextBranch = checkNotNull(readBranchStateLocked(row.gatewayId, nextScope))
      check(nextBranch.switchPendingSinceMs == null && !nextBranch.needsReconciliation) {
        "cannot pin into an unreconciled branch scope"
      }
      dao.updateSessionKey(id = id, sessionKey = key)
      insertDeliveryStateLocked(id, delivery.copy(branchEpoch = nextBranch.epoch))
    }
  }

  override suspend fun requeueForRetryIfCurrent(
    gatewayId: String,
    id: String,
    expectedAttemptVersion: Int,
    expectedRetryCount: Int,
    expectedLastError: String?,
    nowMs: Long,
    gatedEpoch: Long?,
    ownerAgentId: String?,
    replacementId: String?,
    text: String?,
  ): Int {
    val database = openDatabase()
    val gateway = scopedGatewayId(gatewayId) ?: return 0
    val dao = database.outboxDao()
    return database.withOutboxTransaction {
      val target = dao.command(id) ?: return@withOutboxTransaction 0
      if (
        target.gatewayId != gateway ||
        !ChatOutboxStatus.fromDb(target.status).canRetry(target.lastError) ||
        target.retryCount != expectedRetryCount ||
        target.lastError != expectedLastError
      ) {
        return@withOutboxTransaction 0
      }
      if (text != null && chatOutboxDisplayError(target.lastError) == OUTBOX_DELIVERY_UNCONFIRMED_ERROR) return@withOutboxTransaction 0
      val delivery = readDeliveryStateLocked(id) ?: return@withOutboxTransaction 0
      if (delivery.attemptVersion != expectedAttemptVersion) return@withOutboxTransaction 0
      val owner =
        normalizedOutboxOwnerAgentId(ownerAgentId)
          ?: normalizedOutboxOwnerAgentId(target.ownerAgentId)
          ?: return@withOutboxTransaction 0
      val scope = ChatOutboxScope(target.sessionKey, owner)
      ensureBranchScopeLocked(gateway, scope)
      val branchEpoch = checkNotNull(readBranchStateLocked(gateway, scope)).epoch
      val wasBranchParked = target.lastError?.contains(OUTBOX_BRANCH_PARK_MARKER) == true
      // The Gateway remembers an ID it refused or stopped and would answer the retry the same way.
      val wasRefused = target.lastError == null
      val needsFreshIdentity = wasRefused || (wasBranchParked && (delivery.parkedWasAccepted || delivery.hadUnacknowledgedSend))
      val requestedReplacement = replacementId?.trim()?.takeIf { it.isNotEmpty() }
      val nextId = if (needsFreshIdentity) requestedReplacement ?: UUID.randomUUID().toString() else id
      val createdAt = maxOf(nowMs, (dao.maxCreatedAt(gateway) ?: Long.MIN_VALUE) + 1)
      val changed =
        dao.requeueForRetry(
          id = id,
          replacementId = nextId,
          text = text ?: target.text,
          gatewayId = gateway,
          createdAtMs = createdAt,
          gatedEpoch = gatedEpoch,
          ownerAgentId = owner,
        )
      if (changed == 0) {
        return@withOutboxTransaction 0
      }
      if (nextId != id) dao.replaceAttachmentCommandId(id, nextId)
      // The running reply it was meant for is gone, so a retry takes an ordinary turn. The message it answers stays.
      val answered = readDeliveryLocked(id)?.second?.replyToId
      deleteSendOptionsLocked(id)
      if (answered != null) insertSendOptionsLocked(nextId, ChatSendDelivery(replyToId = answered))
      deleteDeliveryStateLocked(id)
      insertDeliveryStateLocked(
        commandId = nextId,
        state =
          DeliveryState(
            attemptVersion = if (needsFreshIdentity) 1 else expectedAttemptVersion + 1,
            branchEpoch = branchEpoch,
            parkedWasAccepted = false,
            hadUnacknowledgedSend = false,
            mentions = delivery.mentions.afterEdit(target.text, text ?: target.text),
          ),
      )
      1
    }
  }

  override suspend fun delete(id: String) {
    val database = openDatabase()
    database.withOutboxTransaction {
      deleteCommandRowLocked(id, database.outboxDao())
    }
  }

  override suspend fun deleteIfQueued(id: String): Boolean {
    val database = openDatabase()
    return database.withOutboxTransaction {
      val dao = database.outboxDao()
      if (dao.status(id) != ChatOutboxStatus.Queued.dbValue) return@withOutboxTransaction false
      val deleted = deleteCommandRowLocked(id, dao) > 0
      if (deleted) dao.deleteAdmissionReceipt(id)
      deleted
    }
  }

  override suspend fun updateQueuedText(
    id: String,
    text: String,
    gatedEpoch: Long?,
  ): Boolean {
    val database = openDatabase()
    return database.withOutboxTransaction {
      val state = readDeliveryStateLocked(id) ?: return@withOutboxTransaction false
      val dao = database.outboxDao()
      val previous = dao.command(id)?.text ?: return@withOutboxTransaction false
      if (dao.updateQueuedText(id, text, gatedEpoch) == 0) return@withOutboxTransaction false
      // A dispatcher that loaded the old text still holds the old attempt, so its claim fails.
      insertDeliveryStateLocked(id, state.copy(attemptVersion = state.attemptVersion + 1, mentions = state.mentions.afterEdit(previous, text)))
      true
    }
  }

  override suspend fun rememberChatOrigin(
    sessionKey: String,
    parentSessionKey: String,
  ) {
    openDatabase().withOutboxTransaction {
      usePrepared("INSERT OR REPLACE INTO outbox_chat_origins(sessionKey, parentSessionKey) VALUES (?, ?)") { statement ->
        statement.bindText(1, sessionKey)
        statement.bindText(2, parentSessionKey)
        statement.step()
      }
    }
    chatOriginsRevision.update { it + 1 }
  }

  override suspend fun chatOrigin(sessionKey: String): String? =
    openDatabase().withOutboxTransaction {
      usePrepared("SELECT parentSessionKey FROM outbox_chat_origins WHERE sessionKey = ?") { statement ->
        statement.bindText(1, sessionKey)
        if (statement.step()) statement.getText(0) else null
      }
    }

  override fun localChatKeys(candidates: Set<String>): Flow<Set<String>> = chatOriginsRevision.map { candidates.filter { chatOrigin(it) != null }.toSet() }.distinctUntilChanged()

  override suspend fun forgetChatOrigin(sessionKey: String) {
    val removed =
      openDatabase().withOutboxTransaction {
        usePrepared("DELETE FROM outbox_chat_origins WHERE sessionKey = ?") { statement ->
          statement.bindText(1, sessionKey)
          statement.step()
        }
        changedRowsLocked() > 0
      }
    if (removed) chatOriginsRevision.update { it + 1 }
  }

  override suspend fun confirmDeliveredAttempts(ids: Map<String, Int>): Int {
    val database = openDatabase()
    if (ids.isEmpty()) return 0
    return database.withOutboxTransaction {
      var removed = 0
      for ((id, attemptVersion) in ids) {
        if (readDeliveryStateLocked(id)?.attemptVersion == attemptVersion) {
          removed += deleteCommandRowLocked(id, database.outboxDao())
        }
      }
      removed
    }
  }

  override suspend fun branchState(
    gatewayId: String,
    scope: ChatOutboxScope,
  ): ChatOutboxBranchState? =
    withBranchScope(gatewayId, scope) { gateway, normalized ->
      readBranchStateWithPendingCommandsLocked(gateway, normalized)
    }

  override suspend fun beginSessionMutation(
    gatewayId: String,
    scope: ChatOutboxScope,
    nowMs: Long,
  ): ChatOutboxMutationLease? =
    withBranchScope(gatewayId, scope) { gateway, normalized ->
      if (expireBranchSwitchLeaseLocked(gateway, normalized, nowMs)) return@withBranchScope null
      val state = readBranchStateLocked(gateway, normalized) ?: return@withBranchScope null
      if (
        state.needsReconciliation ||
        state.switchPendingSinceMs != null ||
        unresolvedCountLocked(gateway, normalized, includingFailed = false) > 0
      ) {
        return@withBranchScope null
      }
      usePrepared(
        "UPDATE outbox_branch_scopes SET switchPendingSinceMs = ?, revision = revision + 1 " +
          "WHERE gatewayId = ? AND sessionKey = ? AND ownerAgentId = ? AND switchPendingSinceMs IS NULL",
      ) { statement ->
        statement.bindLong(1, nowMs)
        statement.bindScope(gateway, normalized, startIndex = 2)
        statement.step()
      }
      if (changedRowsLocked() > 0) ChatOutboxMutationLease(state.revision + 1, nowMs) else null
    }

  override suspend fun cancelSessionMutation(
    gatewayId: String,
    scope: ChatOutboxScope,
    lease: ChatOutboxMutationLease,
  ): Boolean = updateBranchMutationState(gatewayId, scope, needsReconciliation = false, lease = lease) != null

  override suspend fun demoteSessionMutationToReconciliationState(
    gatewayId: String,
    scope: ChatOutboxScope,
    lease: ChatOutboxMutationLease?,
  ): ChatOutboxBranchState? = updateBranchMutationState(gatewayId, scope, needsReconciliation = true, lease = lease)

  override suspend fun reconcileBranchScope(
    gatewayId: String,
    scope: ChatOutboxScope,
    evidence: ChatOutboxBranchEvidence,
    activeLeafEntryId: String?,
    activeTranscriptEntryIds: Set<String>,
    lastError: String,
    gatewayChecksLeaf: Boolean,
  ): ChatOutboxBranchState? {
    val database = openDatabase()
    val gateway = scopedGatewayId(gatewayId) ?: return null
    val normalized = normalizedScope(scope) ?: return null
    val leaf = activeLeafEntryId?.trim()?.takeIf { it.isNotEmpty() }
    if (activeLeafEntryId != null && leaf == null) return null
    val previousState = evidence.previousState
    val listing = evidence as? ChatOutboxBranchEvidence.BranchListing
    return database.withOutboxTransaction {
      ensureBranchScopeLocked(gateway, normalized)
      var state = readBranchStateLocked(gateway, normalized) ?: return@withOutboxTransaction null
      // Expiry may retire this captured lease, but must never authorize an older response.
      if (state.revision != previousState.revision || state.epoch != previousState.epoch) return@withOutboxTransaction null
      if (listing != null && expireBranchSwitchLeaseLocked(gateway, normalized, System.currentTimeMillis())) {
        state = readBranchStateLocked(gateway, normalized) ?: return@withOutboxTransaction null
      }
      if (state.switchPendingSinceMs != null) return@withOutboxTransaction null
      val pending = unresolvedCountLocked(gateway, normalized, includingFailed = true)
      val previousLeaf = previousState.lastActiveLeafEntryId
      val canAdoptQueuedDuringReconciliation =
        listing != null && previousState.needsReconciliation && !previousState.hadDeliverableCommands
      // An empty root has no ancestor entry. A persisted current-branch send proves its first
      // append; unrelated history or a retired attempt must still park earlier input.
      val advancedOnActivePath =
        when {
          previousLeaf != null -> {
            previousLeaf in activeTranscriptEntryIds
          }

          leaf != null && evidence is ChatOutboxBranchEvidence.History -> {
            evidence.persistedAttempts.any { (id, attempt) ->
              val row = database.outboxDao().command(id)
              row?.gatewayId == gateway &&
                row.branchScope() == normalized &&
                row.lastError?.contains(OUTBOX_BRANCH_PARK_MARKER) != true &&
                readDeliveryStateLocked(id)?.let { it.attemptVersion == attempt && it.branchEpoch == state.epoch } == true
            }
          }

          else -> {
            false
          }
        }
      val knownBranchSwitch =
        leaf != null && previousLeaf != null && previousLeaf != leaf && listing?.leafEntryIds?.contains(previousLeaf) == true
      if (knownBranchSwitch || (previousLeaf != leaf && !advancedOnActivePath && canAdoptQueuedDuringReconciliation)) {
        installConfirmedBranchChangeLocked(
          gateway,
          normalized,
          state.epoch,
          leaf,
          lastError,
          adoptQueuedCommands = canAdoptQueuedDuringReconciliation,
        )
      } else {
        // Before history publication every existing row predates the visible branch, including
        // input admitted while its RPC was in flight. Only explicit branch reconciliation adopts.
        val earlierInput =
          pending > 0 &&
            (evidence is ChatOutboxBranchEvidence.History || previousState.hadPendingCommands || previousState.needsReconciliation)
        val needsProof = previousLeaf != leaf && !advancedOnActivePath && (earlierInput || leaf == null)
        val deferToGateway = needsProof && gatewayChecksLeaf && previousLeaf != null && leaf != null && !previousState.needsReconciliation
        if (needsProof && !deferToGateway) parkPendingCommandsLocked(gateway, normalized, lastError)
        val confirmedLeaf = if (deferToGateway) previousLeaf else leaf
        if (!writeBranchStateLocked(gateway, normalized, state.epoch, confirmedLeaf, expectedRevision = state.revision)) {
          return@withOutboxTransaction null
        }
      }
      readBranchStateWithPendingCommandsLocked(gateway, normalized)
    }
  }

  override suspend fun confirmBranchChange(
    gatewayId: String,
    scope: ChatOutboxScope,
    activeLeafEntryId: String?,
    lastError: String,
    lease: ChatOutboxMutationLease?,
  ): Boolean {
    val database = openDatabase()
    val gateway = scopedGatewayId(gatewayId) ?: return false
    val normalized = normalizedScope(scope) ?: return false
    val leaf = activeLeafEntryId?.trim()?.takeIf { it.isNotEmpty() }
    if (activeLeafEntryId != null && leaf == null) return false
    return database.withOutboxTransaction {
      ensureBranchScopeLocked(gateway, normalized)
      val state = readBranchStateLocked(gateway, normalized) ?: return@withOutboxTransaction false
      if (
        lease != null &&
        (state.revision != lease.revision || state.switchPendingSinceMs != lease.startedAtMs)
      ) {
        return@withOutboxTransaction false
      }
      if (state.lastActiveLeafEntryId == leaf) {
        writeBranchStateLocked(gateway, normalized, state.epoch, leaf)
      } else {
        installConfirmedBranchChangeLocked(gateway, normalized, state.epoch, leaf, lastError)
        true
      }
    }
  }

  override suspend fun deleteForSession(
    gatewayId: String,
    sessionKey: String,
    ownerAgentId: String,
  ) {
    val database = openDatabase()
    val gateway = scopedGatewayId(gatewayId) ?: return
    val key = sessionKey.trim().takeIf { it.isNotEmpty() } ?: return
    val owner = normalizedOutboxOwnerAgentId(ownerAgentId) ?: return
    val dao = database.outboxDao()
    database.withOutboxTransaction {
      for (id in dao.commandIdsForSession(gateway, key, owner)) {
        deleteCommandRowLocked(id, dao)
      }
      dao.deleteAdmissionReceiptsForSession(gateway, key, owner)
      usePrepared(
        "DELETE FROM outbox_branch_scopes WHERE gatewayId = ? AND sessionKey = ? AND ownerAgentId = ?",
      ) { statement ->
        statement.bindScope(gateway, ChatOutboxScope(key, owner))
        statement.step()
      }
    }
  }

  override suspend fun clearGateway(gatewayId: String) {
    val database = openDatabase()
    val gateway = scopedGatewayId(gatewayId) ?: return
    val dao = database.outboxDao()
    database.withOutboxTransaction {
      for (id in dao.commandIdsForGateway(gateway)) {
        deleteCommandRowLocked(id, dao)
      }
      dao.deleteAdmissionReceiptsForGateway(gateway)
      usePrepared("DELETE FROM outbox_branch_scopes WHERE gatewayId = ?") { statement ->
        statement.bindText(1, gateway)
        statement.step()
      }
    }
  }

  override suspend fun failSendingAfterRestart() {
    val database = openDatabase()
    // Deliberately unscoped: recovery happens before a gateway is resolved, but a crash leaves
    // delivery ambiguous and must not silently replay an already accepted command.
    database.withOutboxTransaction {
      val sendingRows =
        database
          .outboxDao()
          .allCommands()
          .filter { ChatOutboxStatus.fromDb(it.status) == ChatOutboxStatus.Sending }
      for (row in sendingRows) {
        val scope = row.branchScope()
        ensureBranchScopeLocked(row.gatewayId, scope)
        ensureDeliveryStateLocked(row, scope)
      }
      usePrepared(
        "UPDATE outbox_delivery_state SET hadUnacknowledgedSend = 1 WHERE commandId IN " +
          "(SELECT id FROM outbox_commands WHERE status = ?)",
      ) { statement ->
        statement.bindText(1, ChatOutboxStatus.Sending.dbValue)
        statement.step()
      }
      usePrepared(
        "UPDATE outbox_commands SET status = ?, lastError = NULL WHERE status = ? AND retryCount < ? AND id IN " +
          "(SELECT commandId FROM outbox_sent_sessions)",
      ) { statement ->
        statement.bindText(1, ChatOutboxStatus.Accepted.dbValue)
        statement.bindText(2, ChatOutboxStatus.Sending.dbValue)
        statement.bindInt(3, OUTBOX_MAX_AUTOMATIC_RESENDS)
        statement.step()
      }
      database.outboxDao().failAllSending(OUTBOX_DELIVERY_UNCONFIRMED_ERROR)
    }
  }

  override suspend fun expireStale(
    gatewayId: String,
    nowMs: Long,
  ) {
    val database = openDatabase()
    val gateway = scopedGatewayId(gatewayId) ?: return
    val dao = database.outboxDao()
    val cutoff = nowMs - OUTBOX_EXPIRY_MS
    database.withOutboxTransaction {
      // Accepted rows need manual review when history never confirms them.
      for ((status, error) in listOf(
        ChatOutboxStatus.Queued to OUTBOX_EXPIRED_ERROR,
        ChatOutboxStatus.Accepted to OUTBOX_DELIVERY_UNCONFIRMED_ERROR,
      )) {
        dao.expireStatusAtOrBefore(
          gatewayId = gateway,
          cutoffMs = cutoff,
          fromStatus = status.dbValue,
          error = error,
        )
      }
    }
  }

  // Attachment chunk and metadata rows must die with their command row in the same
  // transaction; callers wrap this in withOutboxTransaction.
  private suspend fun PooledConnection.deleteCommandRowLocked(
    id: String,
    dao: ChatOutboxDao,
  ): Int {
    ensureBranchStorageLocked()
    dao.deleteChunksForCommand(id)
    dao.deleteAttachmentsForCommand(id)
    deleteSendOptionsLocked(id)
    deleteDeliveryStateLocked(id)
    return dao.delete(id)
  }

  // Branch state and DAO rows share one transaction writer. Reacquiring a connection here could
  // separate their commit boundary or make changes() observe a different statement.
  private suspend fun PooledConnection.ensureBranchStorageLocked() {
    executeSQL(
      "CREATE TABLE IF NOT EXISTS outbox_branch_scopes (" +
        "gatewayId TEXT NOT NULL, sessionKey TEXT NOT NULL, ownerAgentId TEXT NOT NULL, " +
        "branchEpoch INTEGER NOT NULL DEFAULT 0, lastActiveLeafEntryId TEXT, switchPendingSinceMs INTEGER, " +
        "needsReconciliation INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 0, " +
        "PRIMARY KEY(gatewayId, sessionKey, ownerAgentId))",
    )
    executeSQL(
      "CREATE TABLE IF NOT EXISTS outbox_delivery_state (" +
        "commandId TEXT NOT NULL PRIMARY KEY, attemptVersion INTEGER NOT NULL DEFAULT 1, " +
        "branchEpoch INTEGER NOT NULL DEFAULT 0, parkedWasAccepted INTEGER NOT NULL DEFAULT 0, " +
        "hadUnacknowledgedSend INTEGER NOT NULL DEFAULT 0)",
    )
    executeSQL("CREATE TABLE IF NOT EXISTS outbox_mentions (commandId TEXT NOT NULL PRIMARY KEY, mentions TEXT NOT NULL)")
    executeSQL(
      "CREATE TABLE IF NOT EXISTS outbox_send_options (" +
        "commandId TEXT NOT NULL PRIMARY KEY, queueMode TEXT, waitsForReply INTEGER NOT NULL DEFAULT 1, replyToId TEXT)",
    )
    executeSQL("CREATE TABLE IF NOT EXISTS outbox_chat_origins (sessionKey TEXT NOT NULL PRIMARY KEY, parentSessionKey TEXT NOT NULL)")
    executeSQL(
      "CREATE TABLE IF NOT EXISTS outbox_sent_sessions (commandId TEXT NOT NULL PRIMARY KEY, sessionId TEXT NOT NULL)",
    )
  }

  private suspend fun <T> ClientStateDatabase.withOutboxTransaction(
    action: suspend PooledConnection.() -> T,
  ): T =
    withWriteTransaction {
      ensureBranchStorageLocked()
      action()
    }

  private suspend fun <T> withBranchScope(
    gatewayId: String,
    scope: ChatOutboxScope,
    action: suspend PooledConnection.(String, ChatOutboxScope) -> T,
  ): T? {
    val database = openDatabase()
    val gateway = scopedGatewayId(gatewayId) ?: return null
    val normalized = normalizedScope(scope) ?: return null
    return database.withOutboxTransaction {
      ensureBranchScopeLocked(gateway, normalized)
      action(gateway, normalized)
    }
  }

  private fun normalizedScope(scope: ChatOutboxScope): ChatOutboxScope? {
    val key = scope.sessionKey.trim().takeIf { it.isNotEmpty() } ?: return null
    val owner = normalizedOutboxOwnerAgentId(scope.ownerAgentId) ?: return null
    return ChatOutboxScope(key, owner)
  }

  private suspend fun PooledConnection.ensureBranchScopeLocked(
    gatewayId: String,
    scope: ChatOutboxScope,
  ) {
    usePrepared(
      "INSERT OR IGNORE INTO outbox_branch_scopes(" +
        "gatewayId, sessionKey, ownerAgentId, branchEpoch, needsReconciliation, revision" +
        ") VALUES (?, ?, ?, 0, 0, 0)",
    ) { statement ->
      statement.bindScope(gatewayId, scope)
      statement.step()
    }
  }

  private suspend fun PooledConnection.ensureDeliveryStateLocked(
    command: OutboxCommandEntity,
    scope: ChatOutboxScope,
  ): ChatOutboxBranchState? {
    val branch = readBranchStateLocked(command.gatewayId, scope)
    val hadUnacknowledgedSend =
      ChatOutboxStatus.fromDb(command.status) == ChatOutboxStatus.Failed &&
        chatOutboxDisplayError(command.lastError) == OUTBOX_DELIVERY_UNCONFIRMED_ERROR
    usePrepared(
      "INSERT OR IGNORE INTO outbox_delivery_state(" +
        "commandId, attemptVersion, branchEpoch, parkedWasAccepted, hadUnacknowledgedSend" +
        ") VALUES (?, 1, ?, 0, ?)",
    ) { statement ->
      statement.bindText(1, command.id)
      statement.bindInt(2, branch?.epoch ?: 0)
      statement.bindBoolean(3, hadUnacknowledgedSend)
      statement.step()
    }
    return branch
  }

  private suspend fun PooledConnection.insertDeliveryStateLocked(
    commandId: String,
    state: DeliveryState,
  ) {
    usePrepared(
      "INSERT OR REPLACE INTO outbox_delivery_state(" +
        "commandId, attemptVersion, branchEpoch, parkedWasAccepted, hadUnacknowledgedSend" +
        ") VALUES (?, ?, ?, ?, ?)",
    ) { statement ->
      statement.bindText(1, commandId)
      statement.bindInt(2, state.attemptVersion)
      statement.bindInt(3, state.branchEpoch)
      statement.bindBoolean(4, state.parkedWasAccepted)
      statement.bindBoolean(5, state.hadUnacknowledgedSend)
      statement.step()
    }
    if (state.mentions.isEmpty()) {
      usePrepared("DELETE FROM outbox_mentions WHERE commandId = ?") { statement ->
        statement.bindText(1, commandId)
        statement.step()
      }
      return
    }
    usePrepared("INSERT OR REPLACE INTO outbox_mentions(commandId, mentions) VALUES (?, ?)") { statement ->
      statement.bindText(1, commandId)
      statement.bindText(2, encodeChatHumanMentions(state.mentions))
      statement.step()
    }
  }

  private suspend fun PooledConnection.readDeliveryStateLocked(commandId: String): DeliveryState? = readDeliveryLocked(commandId)?.first

  private suspend fun PooledConnection.readDeliveryLocked(commandId: String): Pair<DeliveryState, ChatSendDelivery>? =
    usePrepared(
      "SELECT state.attemptVersion, state.branchEpoch, state.parkedWasAccepted, state.hadUnacknowledgedSend, " +
        "options.queueMode, COALESCE(options.waitsForReply, 1), options.replyToId, mentions.mentions, sent.sessionId " +
        "FROM outbox_delivery_state state LEFT JOIN outbox_send_options options ON options.commandId = state.commandId " +
        "LEFT JOIN outbox_mentions mentions ON mentions.commandId = state.commandId " +
        "LEFT JOIN outbox_sent_sessions sent ON sent.commandId = state.commandId " +
        "WHERE state.commandId = ?",
    ) { statement ->
      statement.bindText(1, commandId)
      if (!statement.step()) return@usePrepared null
      DeliveryState(
        attemptVersion = statement.getInt(0),
        branchEpoch = statement.getInt(1),
        parkedWasAccepted = statement.getBoolean(2),
        hadUnacknowledgedSend = statement.getBoolean(3),
        mentions = if (statement.isNull(7)) emptyList() else decodeChatHumanMentions(statement.getText(7)),
        sentSessionId = if (statement.isNull(8)) null else statement.getText(8),
      ) to
        ChatSendDelivery(
          queueMode = if (statement.isNull(4)) null else statement.getText(4),
          waitsForReply = statement.getBoolean(5),
          replyToId = if (statement.isNull(6)) null else statement.getText(6),
        )
    }

  private suspend fun PooledConnection.insertSendOptionsLocked(
    commandId: String,
    delivery: ChatSendDelivery,
  ) {
    usePrepared("INSERT OR REPLACE INTO outbox_send_options(commandId, queueMode, waitsForReply, replyToId) VALUES (?, ?, ?, ?)") { statement ->
      statement.bindText(1, commandId)
      if (delivery.queueMode == null) statement.bindNull(2) else statement.bindText(2, delivery.queueMode)
      statement.bindBoolean(3, delivery.waitsForReply)
      if (delivery.replyToId == null) statement.bindNull(4) else statement.bindText(4, delivery.replyToId)
      statement.step()
    }
  }

  private suspend fun PooledConnection.deleteSendOptionsLocked(commandId: String) {
    usePrepared("DELETE FROM outbox_send_options WHERE commandId = ?") { statement ->
      statement.bindText(1, commandId)
      statement.step()
    }
  }

  private suspend fun PooledConnection.writeSentSessionLocked(
    commandId: String,
    sessionId: String?,
  ) {
    usePrepared("DELETE FROM outbox_sent_sessions WHERE commandId = ?") { statement ->
      statement.bindText(1, commandId)
      statement.step()
    }
    if (sessionId == null) return
    usePrepared("INSERT INTO outbox_sent_sessions(commandId, sessionId) VALUES (?, ?)") { statement ->
      statement.bindText(1, commandId)
      statement.bindText(2, sessionId)
      statement.step()
    }
  }

  private suspend fun PooledConnection.deleteDeliveryStateLocked(commandId: String) {
    for (table in listOf("outbox_delivery_state", "outbox_mentions", "outbox_sent_sessions")) {
      usePrepared("DELETE FROM $table WHERE commandId = ?") { statement ->
        statement.bindText(1, commandId)
        statement.step()
      }
    }
  }

  private suspend fun PooledConnection.readBranchStateLocked(
    gatewayId: String,
    scope: ChatOutboxScope,
  ): ChatOutboxBranchState? =
    usePrepared(
      "SELECT branchEpoch, lastActiveLeafEntryId, switchPendingSinceMs, needsReconciliation, revision " +
        "FROM outbox_branch_scopes WHERE gatewayId = ? AND sessionKey = ? AND ownerAgentId = ?",
    ) { statement ->
      statement.bindScope(gatewayId, scope)
      if (!statement.step()) return@usePrepared null
      ChatOutboxBranchState(
        epoch = statement.getInt(0),
        lastActiveLeafEntryId = if (statement.isNull(1)) null else statement.getText(1),
        hadPendingCommands = false,
        switchPendingSinceMs = if (statement.isNull(2)) null else statement.getLong(2),
        needsReconciliation = statement.getBoolean(3),
        revision = statement.getInt(4),
      )
    }

  private suspend fun PooledConnection.readBranchStateWithPendingCommandsLocked(
    gatewayId: String,
    scope: ChatOutboxScope,
  ): ChatOutboxBranchState? =
    readBranchStateLocked(gatewayId, scope)?.copy(
      hadPendingCommands = unresolvedCountLocked(gatewayId, scope, includingFailed = true) > 0,
      hadDeliverableCommands = unresolvedCountLocked(gatewayId, scope, includingFailed = false) > 0,
    )

  private suspend fun PooledConnection.unresolvedCountLocked(
    gatewayId: String,
    scope: ChatOutboxScope,
    includingFailed: Boolean,
  ): Int {
    // Statement fragments are implementation data, not native copy. Assignment statements keep
    // them out of the source-string extractor's conditional-expression heuristic.
    val statuses: String
    if (includingFailed) {
      statuses = "'queued', 'sending', 'accepted', 'failed'"
    } else {
      statuses = "'queued', 'sending', 'accepted'"
    }
    return usePrepared(
      "SELECT COUNT(*) FROM outbox_commands WHERE gatewayId = ? AND sessionKey = ? " +
        "AND COALESCE(ownerAgentId, '') = ? AND status IN ($statuses)",
    ) { statement ->
      statement.bindScope(gatewayId, scope)
      if (statement.step()) statement.getInt(0) else 0
    }
  }

  private suspend fun PooledConnection.changedRowsLocked(): Int = usePrepared("SELECT changes()") { statement -> if (statement.step()) statement.getInt(0) else 0 }

  private suspend fun PooledConnection.expireBranchSwitchLeaseLocked(
    gatewayId: String,
    scope: ChatOutboxScope,
    nowMs: Long,
  ): Boolean {
    val cutoff = nowMs - OUTBOX_BRANCH_SWITCH_LEASE_MS
    usePrepared(
      "UPDATE outbox_branch_scopes SET switchPendingSinceMs = NULL, needsReconciliation = 1, revision = revision + 1 " +
        "WHERE gatewayId = ? AND sessionKey = ? AND ownerAgentId = ? AND switchPendingSinceMs <= ?",
    ) { statement ->
      statement.bindScope(gatewayId, scope)
      statement.bindLong(4, cutoff)
      statement.step()
    }
    return changedRowsLocked() > 0
  }

  private suspend fun updateBranchMutationState(
    gatewayId: String,
    scope: ChatOutboxScope,
    needsReconciliation: Boolean,
    lease: ChatOutboxMutationLease?,
  ): ChatOutboxBranchState? =
    withBranchScope(gatewayId, scope) { gateway, normalized ->
      val leaseFilter = lease?.let { " AND revision = ? AND switchPendingSinceMs = ?" }.orEmpty()
      usePrepared(
        "UPDATE outbox_branch_scopes SET switchPendingSinceMs = NULL, needsReconciliation = ?, revision = revision + 1 " +
          "WHERE gatewayId = ? AND sessionKey = ? AND ownerAgentId = ?$leaseFilter",
      ) { statement ->
        statement.bindBoolean(1, needsReconciliation)
        statement.bindScope(gateway, normalized, startIndex = 2)
        if (lease != null) {
          statement.bindInt(5, lease.revision)
          statement.bindLong(6, lease.startedAtMs)
        }
        statement.step()
      }
      if (changedRowsLocked() == 0) return@withBranchScope null
      readBranchStateWithPendingCommandsLocked(gateway, normalized)
    }

  private suspend fun PooledConnection.writeBranchStateLocked(
    gatewayId: String,
    scope: ChatOutboxScope,
    epoch: Int,
    lastActiveLeafEntryId: String?,
    expectedRevision: Int? = null,
  ): Boolean {
    usePrepared(
      "UPDATE outbox_branch_scopes SET branchEpoch = ?, lastActiveLeafEntryId = ?, switchPendingSinceMs = NULL, " +
        "needsReconciliation = 0, revision = revision + 1 WHERE gatewayId = ? AND sessionKey = ? " +
        "AND ownerAgentId = ? AND (? IS NULL OR revision = ?)",
    ) { statement ->
      statement.bindInt(1, epoch)
      if (lastActiveLeafEntryId == null) statement.bindNull(2) else statement.bindText(2, lastActiveLeafEntryId)
      statement.bindScope(gatewayId, scope, startIndex = 3)
      for (index in 6..7) {
        if (expectedRevision == null) statement.bindNull(index) else statement.bindInt(index, expectedRevision)
      }
      statement.step()
    }
    return changedRowsLocked() > 0
  }

  private suspend fun PooledConnection.installConfirmedBranchChangeLocked(
    gatewayId: String,
    scope: ChatOutboxScope,
    previousEpoch: Int,
    activeLeafEntryId: String?,
    lastError: String,
    adoptQueuedCommands: Boolean = false,
  ) {
    val nextEpoch = previousEpoch + 1
    check(writeBranchStateLocked(gatewayId, scope, nextEpoch, activeLeafEntryId))
    if (adoptQueuedCommands) {
      usePrepared(
        "UPDATE outbox_delivery_state SET branchEpoch = ? WHERE commandId IN (" +
          "SELECT id FROM outbox_commands WHERE gatewayId = ? AND sessionKey = ? " +
          "AND COALESCE(ownerAgentId, '') = ? AND status = 'queued')",
      ) { statement ->
        statement.bindInt(1, nextEpoch)
        statement.bindScope(gatewayId, scope, startIndex = 2)
        statement.step()
      }
    }
    parkPendingCommandsLocked(gatewayId, scope, lastError, retainedEpoch = nextEpoch)
  }

  private suspend fun PooledConnection.parkPendingCommandsLocked(
    gatewayId: String,
    scope: ChatOutboxScope,
    lastError: String,
    retainedEpoch: Int? = null,
  ) {
    val epochFilter: String
    if (retainedEpoch == null) {
      epochFilter = ""
    } else {
      epochFilter = " AND branchEpoch <> ?"
    }
    usePrepared(
      "UPDATE outbox_delivery_state SET parkedWasAccepted = CASE WHEN hadUnacknowledgedSend = 1 OR commandId IN (" +
        "SELECT id FROM outbox_commands WHERE gatewayId = ? AND sessionKey = ? AND COALESCE(ownerAgentId, '') = ? " +
        "AND status IN ('sending', 'accepted')) THEN 1 ELSE parkedWasAccepted END WHERE commandId IN (" +
        "SELECT id FROM outbox_commands WHERE gatewayId = ? AND sessionKey = ? AND COALESCE(ownerAgentId, '') = ? " +
        "AND status IN ('queued', 'sending', 'accepted', 'failed'))$epochFilter",
    ) { statement ->
      statement.bindScope(gatewayId, scope)
      statement.bindScope(gatewayId, scope, startIndex = 4)
      if (retainedEpoch != null) statement.bindInt(7, retainedEpoch)
      statement.step()
    }
    usePrepared(
      "UPDATE outbox_commands SET status = ?, lastError = ? WHERE gatewayId = ? AND sessionKey = ? " +
        "AND COALESCE(ownerAgentId, '') = ? AND status IN ('queued', 'sending', 'accepted', 'failed') " +
        "AND lastError IS NOT ? AND id IN (SELECT commandId FROM outbox_delivery_state WHERE 1 = 1$epochFilter)",
    ) { statement ->
      statement.bindText(1, ChatOutboxStatus.Failed.dbValue)
      statement.bindText(2, lastError + OUTBOX_BRANCH_PARK_MARKER + UUID.randomUUID())
      statement.bindScope(gatewayId, scope, startIndex = 3)
      statement.bindText(6, OUTBOX_TOO_LARGE_ERROR)
      if (retainedEpoch != null) statement.bindInt(7, retainedEpoch)
      statement.step()
    }
  }

  private fun scopedGatewayId(gatewayId: String): String? = gatewayId.trim().takeIf { it.isNotEmpty() }
}

private fun normalizedOutboxOwnerAgentId(value: String?): String? =
  value
    ?.trim()
    ?.lowercase()
    ?.takeIf { it.isNotEmpty() }

private fun OutboxCommandEntity.branchScope(): ChatOutboxScope = ChatOutboxScope(sessionKey = sessionKey, ownerAgentId = normalizedOutboxOwnerAgentId(ownerAgentId).orEmpty())

private fun SQLiteStatement.bindScope(
  gatewayId: String,
  scope: ChatOutboxScope,
  startIndex: Int = 1,
) {
  bindText(startIndex, gatewayId)
  bindText(startIndex + 1, scope.sessionKey)
  bindText(startIndex + 2, scope.ownerAgentId)
}

private fun OutboxCommandEntity.toItem(
  attachments: List<OutboxAttachmentEntity>,
  deliveryState: RoomChatCommandOutbox.DeliveryState,
  scopeBranchEpoch: Int,
  delivery: ChatSendDelivery,
  sentSessionId: String? = null,
): ChatOutboxItem =
  ChatOutboxItem(
    id = id,
    sessionKey = sessionKey,
    text = text,
    thinkingLevel = thinkingLevel,
    createdAtMs = createdAtMs,
    status = ChatOutboxStatus.fromDb(status),
    retryCount = retryCount,
    lastError = lastError,
    gatedEpoch = gatedEpoch,
    ownerAgentId = ownerAgentId,
    attachments = attachments.map { it.toAttachment() },
    attemptVersion = deliveryState.attemptVersion,
    branchEpoch = deliveryState.branchEpoch,
    scopeBranchEpoch = scopeBranchEpoch,
    parkedWasAccepted = deliveryState.parkedWasAccepted,
    hadUnacknowledgedSend = deliveryState.hadUnacknowledgedSend,
    mentions = deliveryState.mentions,
    delivery = delivery,
    sentSessionId = sentSessionId,
  )

private fun OutboxAttachmentEntity.toAttachment(): ChatOutboxAttachment =
  ChatOutboxAttachment(
    id = id,
    type = type,
    mimeType = mimeType,
    fileName = fileName,
    durationMs = durationMs,
    byteLength = byteLength,
  )
