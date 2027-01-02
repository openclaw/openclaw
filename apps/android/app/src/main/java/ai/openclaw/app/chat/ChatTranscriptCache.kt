package ai.openclaw.app.chat

import androidx.room3.Dao
import androidx.room3.Entity
import androidx.room3.Insert
import androidx.room3.OnConflictStrategy
import androidx.room3.Query
import androidx.room3.withWriteTransaction
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import java.util.UUID

/** Upper bound of cached session rows per gateway across every agent owner. */
internal const val MAX_CACHED_SESSIONS = 50

/** Upper bound of cached transcript rows per session; only the newest messages are kept. */
internal const val MAX_CACHED_MESSAGES_PER_SESSION = 200

@Serializable
private data class CachedMessageContent(
  val type: String,
  val text: String? = null,
  val mimeType: String? = null,
  val fileName: String? = null,
  val artifactId: String? = null,
  val url: String? = null,
  val openUrl: String? = null,
  val alt: String? = null,
  val width: Int? = null,
  val height: Int? = null,
  val sizeBytes: Long? = null,
  val durationMs: Long? = null,
  val playback: String? = null,
  // Older cached payloads omit this key and load as untranscribed.
  val transcribed: Boolean = false,
  val toolActivity: ChatToolActivity? = null,
  val pluginRecommendation: ChatPluginRecommendation? = null,
  val pluginInstall: ChatPluginInstallReceipt? = null,
)

@Serializable
private data class CachedMessagePayload(
  val content: List<CachedMessageContent>,
  val provenance: ChatMessageProvenance? = null,
  @SerialName("__openclaw") val transcriptMarker: ChatTranscriptMarker? = null,
  /** The author’s name alone, for app versions that do not read the full record. */
  val senderLabel: String? = null,
  val sender: ChatMessageSender? = null,
  val origin: ChatMessageOrigin? = null,
  val submittedContext: List<ChatSubmittedContext> = emptyList(),
  val completedSubagents: List<ChatSubagentCompletion> = emptyList(),
  val continuation: String? = null,
  val provider: String? = null,
  val model: String? = null,
  val deliveryMirror: ChatDeliveryMirror? = null,
  val asksQuestion: Boolean = false,
  val asyncQuestions: List<ChatAsyncQuestion> = emptyList(),
  val usage: ChatMessageUsage? = null,
  val cost: ChatMessageCost? = null,
  val isSyntheticDisplay: Boolean = false,
  val runId: String? = null,
  val steerTargetRunId: String? = null,
  val turnBoundary: Boolean = false,
  val phase: String? = null,
  val isError: Boolean = false,
  val interrupted: Boolean = false,
  val replyTo: ChatMessageReply? = null,
)

/**
 * Read-only offline cache of chat sessions and transcripts.
 *
 * The cache is disposable: it only speeds up cold open and enables offline browsing.
 * Live responses replace cached data; the active deep session may be retained outside the newest
 * session-list window so its transcript remains available offline.
 */
interface ChatTranscriptCache {
  suspend fun loadLastDefaultAgentId(gatewayId: String): String?

  suspend fun saveLastDefaultAgentId(
    gatewayId: String,
    agentId: String,
  )

  suspend fun loadSessions(
    gatewayId: String,
    agentId: String,
  ): List<ChatSessionEntry>

  suspend fun loadTranscript(
    gatewayId: String,
    agentId: String,
    sessionKey: String,
  ): List<ChatMessage>

  suspend fun saveSessions(
    gatewayId: String,
    agentId: String,
    sessions: List<ChatSessionEntry>,
    retainedSessionKey: String? = null,
  )

  suspend fun saveTranscript(
    gatewayId: String,
    agentId: String,
    sessionKey: String,
    messages: List<ChatMessage>,
    sessionInfo: ChatSessionEntry? = null,
  )

  /** Removes one session and its transcript, so gateway-side deletes also purge offline copies. */
  suspend fun deleteSession(
    gatewayId: String,
    agentId: String,
    sessionKey: String,
  )

  /** Removes every cached transcript row owned by one gateway identity. */
  suspend fun clearGateway(gatewayId: String)
}

@Entity(tableName = "cached_sessions", primaryKeys = ["gatewayId", "agentId", "sessionKey"])
internal data class CachedSessionEntity(
  val gatewayId: String,
  val agentId: String,
  val sessionKey: String,
  val displayName: String?,
  val color: String?,
  val updatedAtMs: Long?,
  val status: String?,
  val startedAt: Long?,
  val endedAt: Long?,
  val runtimeMs: Long?,
  val outputTokens: Long?,
  val hasRunMetadata: Boolean,
  // Preserves gateway list order so offline session rows render in the familiar order.
  val rowOrder: Int,
)

@Entity(tableName = "cached_messages", primaryKeys = ["gatewayId", "agentId", "sessionKey", "rowOrder"])
internal data class CachedMessageEntity(
  val gatewayId: String,
  val agentId: String,
  val sessionKey: String,
  val rowOrder: Int,
  val role: String,
  // JSON array of text and managed-media references; attachment bytes are never persisted.
  val textPartsJson: String,
  val timestampMs: Long?,
  // Kept so live history reconciliation can match cached rows by identity key.
  val idempotencyKey: String?,
)

@Entity(tableName = "cached_gateway_owners", primaryKeys = ["gatewayId"])
internal data class CachedGatewayOwnerEntity(
  val gatewayId: String,
  val agentId: String,
)

@Dao
internal interface ChatCacheDao {
  @Query("SELECT agentId FROM cached_gateway_owners WHERE gatewayId = :gatewayId")
  suspend fun lastDefaultAgentId(gatewayId: String): String?

  @Insert(onConflict = OnConflictStrategy.REPLACE)
  suspend fun upsertGatewayOwner(row: CachedGatewayOwnerEntity)

  @Query("DELETE FROM cached_gateway_owners WHERE gatewayId = :gatewayId")
  suspend fun deleteGatewayOwner(gatewayId: String)

  @Query("SELECT * FROM cached_sessions WHERE gatewayId = :gatewayId AND agentId = :agentId ORDER BY rowOrder ASC")
  suspend fun sessions(
    gatewayId: String,
    agentId: String,
  ): List<CachedSessionEntity>

  @Query("SELECT * FROM cached_sessions WHERE gatewayId = :gatewayId AND agentId = :agentId AND sessionKey = :sessionKey")
  suspend fun session(
    gatewayId: String,
    agentId: String,
    sessionKey: String,
  ): CachedSessionEntity?

  @Query(
    "SELECT * FROM cached_messages WHERE gatewayId = :gatewayId AND agentId = :agentId " +
      "AND sessionKey = :sessionKey ORDER BY rowOrder ASC",
  )
  suspend fun messages(
    gatewayId: String,
    agentId: String,
    sessionKey: String,
  ): List<CachedMessageEntity>

  @Insert(onConflict = OnConflictStrategy.REPLACE)
  suspend fun insertSessions(rows: List<CachedSessionEntity>)

  @Insert(onConflict = OnConflictStrategy.REPLACE)
  suspend fun insertMessages(rows: List<CachedMessageEntity>)

  @Query("DELETE FROM cached_sessions WHERE gatewayId = :gatewayId AND agentId = :agentId")
  suspend fun deleteSessions(
    gatewayId: String,
    agentId: String,
  )

  @Query("DELETE FROM cached_sessions WHERE gatewayId = :gatewayId")
  suspend fun deleteSessionsForGateway(gatewayId: String)

  @Query("DELETE FROM cached_messages WHERE gatewayId = :gatewayId")
  suspend fun deleteMessages(gatewayId: String)

  @Query("DELETE FROM cached_sessions WHERE gatewayId = :gatewayId AND agentId = :agentId AND sessionKey = :sessionKey")
  suspend fun deleteSessionRow(
    gatewayId: String,
    agentId: String,
    sessionKey: String,
  )

  @Query("DELETE FROM cached_messages WHERE gatewayId = :gatewayId AND agentId = :agentId AND sessionKey = :sessionKey")
  suspend fun deleteTranscript(
    gatewayId: String,
    agentId: String,
    sessionKey: String,
  )

  @Query(
    "DELETE FROM cached_messages WHERE gatewayId = :gatewayId AND agentId = :agentId " +
      "AND sessionKey = :sessionKey AND rowOrder >= :firstRowOrder",
  )
  suspend fun deleteTranscriptTail(
    gatewayId: String,
    agentId: String,
    sessionKey: String,
    firstRowOrder: Int,
  )

  @Query("SELECT COALESCE(MAX(rowOrder), -1) + 1 FROM cached_sessions WHERE gatewayId = :gatewayId AND agentId = :agentId")
  suspend fun nextSessionRowOrder(
    gatewayId: String,
    agentId: String,
  ): Int

  // Keeps the just-written session even when the cache is full: without the exclusion, a stub
  // inserted at the highest rowOrder would be evicted immediately and deep-session transcripts
  // could never be cached once MAX_CACHED_SESSIONS rows exist.
  @Query(
    "DELETE FROM cached_sessions WHERE gatewayId = :gatewayId AND agentId = :agentId " +
      "AND sessionKey != :keepSessionKey AND sessionKey NOT IN " +
      "(SELECT sessionKey FROM cached_sessions WHERE gatewayId = :gatewayId AND agentId = :agentId AND sessionKey != :keepSessionKey " +
      "ORDER BY rowOrder ASC LIMIT :keep)",
  )
  suspend fun evictSessionsBeyondKeeping(
    gatewayId: String,
    agentId: String,
    keepSessionKey: String,
    keep: Int,
  )

  // A gateway can expose many agent owners. Cap their aggregate cache by recent writes so
  // switching owners cannot grow the disposable session/transcript tables without bound.
  @Query(
    "DELETE FROM cached_sessions WHERE gatewayId = :gatewayId AND rowid NOT IN " +
      "(SELECT rowid FROM cached_sessions WHERE gatewayId = :gatewayId ORDER BY rowid DESC LIMIT :keep)",
  )
  suspend fun evictGatewaySessionsBeyond(
    gatewayId: String,
    keep: Int,
  )

  @Query(
    "DELETE FROM cached_messages WHERE gatewayId = :gatewayId AND NOT EXISTS " +
      "(SELECT 1 FROM cached_sessions WHERE cached_sessions.gatewayId = cached_messages.gatewayId " +
      "AND cached_sessions.agentId = cached_messages.agentId " +
      "AND cached_sessions.sessionKey = cached_messages.sessionKey)",
  )
  suspend fun evictGatewayOrphanedTranscripts(gatewayId: String)
}

/**
 * Room-backed [ChatTranscriptCache]. Callers bind every operation to the gateway scope captured
 * before their suspend point, so a connection switch cannot re-scope an old response.
 */
class RoomChatTranscriptCache internal constructor(
  private val openDatabase: suspend () -> GatewayCacheDatabase,
) : ChatTranscriptCache {
  internal constructor(database: GatewayCacheDatabase) : this({ database })

  private val json = Json { ignoreUnknownKeys = true }
  private val cachedPayloadSerializer = CachedMessagePayload.serializer()
  private val cachedContentSerializer = ListSerializer(CachedMessageContent.serializer())
  private val legacyTextPartsSerializer = ListSerializer(String.serializer())

  override suspend fun loadLastDefaultAgentId(gatewayId: String): String? {
    val database = openDatabase()
    val gateway = scopedCacheId(gatewayId) ?: return null
    return database
      .dao()
      .lastDefaultAgentId(gateway)
      ?.trim()
      ?.takeIf { it.isNotEmpty() }
  }

  override suspend fun saveLastDefaultAgentId(
    gatewayId: String,
    agentId: String,
  ) {
    val database = openDatabase()
    val gateway = scopedCacheId(gatewayId) ?: return
    val agent = scopedCacheId(agentId) ?: return
    database.dao().upsertGatewayOwner(CachedGatewayOwnerEntity(gatewayId = gateway, agentId = agent))
  }

  override suspend fun loadSessions(
    gatewayId: String,
    agentId: String,
  ): List<ChatSessionEntry> {
    val database = openDatabase()
    val gateway = scopedCacheId(gatewayId) ?: return emptyList()
    val agent = scopedCacheId(agentId) ?: return emptyList()
    return database.dao().sessions(gateway, agent).map { row ->
      ChatSessionEntry(
        key = row.sessionKey,
        updatedAtMs = row.updatedAtMs,
        ownerAgentId = agent,
        displayName = row.displayName,
        color = row.color,
        status = row.status,
        startedAt = row.startedAt,
        endedAt = row.endedAt,
        runtimeMs = row.runtimeMs,
        outputTokens = row.outputTokens,
        hasRunMetadata = row.hasRunMetadata,
      )
    }
  }

  override suspend fun loadTranscript(
    gatewayId: String,
    agentId: String,
    sessionKey: String,
  ): List<ChatMessage> {
    val database = openDatabase()
    val gateway = scopedCacheId(gatewayId) ?: return emptyList()
    val agent = scopedCacheId(agentId) ?: return emptyList()
    val key = sessionKey.trim().takeIf { it.isNotEmpty() } ?: return emptyList()
    return database.dao().messages(gateway, agent, key).mapNotNull { row ->
      val role = normalizeVisibleChatMessageRole(row.role) ?: return@mapNotNull null
      val payload = decodeCachedMessage(row.textPartsJson)
      ChatMessage(
        id = UUID.randomUUID().toString(),
        role = role,
        content =
          payload.content.map { part ->
            ChatMessageContent(
              type = part.type,
              text = part.text,
              mimeType = part.mimeType,
              fileName = part.fileName,
              artifactId = part.artifactId,
              url = part.url,
              openUrl = part.openUrl,
              alt = part.alt,
              width = part.width,
              height = part.height,
              sizeBytes = part.sizeBytes,
              durationMs = part.durationMs,
              playback = part.playback,
              transcribed = part.transcribed,
              toolActivity = part.toolActivity,
              pluginRecommendation = part.pluginRecommendation,
              pluginInstall = part.pluginInstall,
            )
          },
        timestampMs = row.timestampMs,
        idempotencyKey = row.idempotencyKey,
        // Canonical tree ids stay live-only; cached rows regain actions after history refresh.
        entryId = null,
        provenance = payload.provenance,
        transcriptMarker = payload.transcriptMarker,
        sender = payload.sender ?: payload.senderLabel?.let { ChatMessageSender(name = it) },
        origin = payload.origin,
        submittedContext = payload.submittedContext,
        completedSubagents = payload.completedSubagents,
        continuation = payload.continuation,
        provider = payload.provider,
        model = payload.model,
        deliveryMirror = payload.deliveryMirror,
        replyTo = payload.replyTo,
        asksQuestion = payload.asksQuestion,
        asyncQuestions = payload.asyncQuestions,
        usage = payload.usage,
        cost = payload.cost,
        isSyntheticDisplay = payload.isSyntheticDisplay,
        runId = payload.runId,
        steerTargetRunId = payload.steerTargetRunId,
        turnBoundary = payload.turnBoundary,
        phase = payload.phase,
        isError = payload.isError,
        interrupted = payload.interrupted,
      )
    }
  }

  override suspend fun saveSessions(
    gatewayId: String,
    agentId: String,
    sessions: List<ChatSessionEntry>,
    retainedSessionKey: String?,
  ) {
    val database = openDatabase()
    val gateway = scopedCacheId(gatewayId) ?: return
    val agent = scopedCacheId(agentId) ?: return
    val retainedKey = retainedSessionKey?.trim()?.takeIf { it.isNotEmpty() }
    val dao = database.dao()
    database.withWriteTransaction {
      val initialSessions = sessions.take(MAX_CACHED_SESSIONS)
      val needsRetainedRow = retainedKey != null && initialSessions.none { it.key == retainedKey }
      val retainedEntry = if (needsRetainedRow) sessions.firstOrNull { it.key == retainedKey } else null
      val retainedRow =
        if (needsRetainedRow) {
          retainedEntry?.toCachedSession(gateway, agent, rowOrder = 0)
            ?: dao.session(gateway, agent, retainedKey)
        } else {
          null
        }
      val listedSessionLimit = MAX_CACHED_SESSIONS - if (retainedRow == null) 0 else 1
      val rows =
        sessions.take(listedSessionLimit).mapIndexed { index, session ->
          session.toCachedSession(gateway, agent, rowOrder = index)
        }
      dao.deleteSessions(gateway, agent)
      dao.insertSessions(rows)
      retainedRow?.let { dao.insertSessions(listOf(it.copy(rowOrder = rows.size))) }
      dao.evictGatewaySessionsBeyond(gateway, MAX_CACHED_SESSIONS)
      dao.evictGatewayOrphanedTranscripts(gateway)
    }
  }

  override suspend fun saveTranscript(
    gatewayId: String,
    agentId: String,
    sessionKey: String,
    messages: List<ChatMessage>,
    sessionInfo: ChatSessionEntry?,
  ) {
    val database = openDatabase()
    val gateway = scopedCacheId(gatewayId) ?: return
    val agent = scopedCacheId(agentId) ?: return
    val key = sessionKey.trim().takeIf { it.isNotEmpty() } ?: return
    // Persist small managed-media references, never attachment bytes. Cards remain visible offline
    // even though their short-lived download capability must be reacquired after reconnecting.
    val rows =
      messages
        .asReversed()
        .asSequence()
        .mapNotNull { message ->
          val role = normalizeVisibleChatMessageRole(message.role) ?: return@mapNotNull null
          val content =
            (message.privateCommandRedactedContent ?: message.content).mapNotNull { part ->
              val isImage = part.type == "image"
              when {
                part.type == "text" && !part.text.isNullOrBlank() -> {
                  CachedMessageContent(type = "text", text = part.text)
                }

                part.toolActivity != null -> {
                  CachedMessageContent(type = part.type, toolActivity = part.toolActivity)
                }

                part.pluginRecommendation != null || part.pluginInstall != null -> {
                  CachedMessageContent(type = part.type, pluginRecommendation = part.pluginRecommendation, pluginInstall = part.pluginInstall)
                }

                (isImage && part.imageLoadKey() != null && !part.url.isNullOrBlank()) ||
                  part.type == "audio" || part.type == "video" || part.type == "file" -> {
                  CachedMessageContent(
                    type = part.type,
                    mimeType = part.mimeType,
                    fileName = part.fileName,
                    artifactId = part.artifactId,
                    url = part.url,
                    openUrl = part.openUrl,
                    alt = part.alt,
                    width = part.width,
                    height = part.height,
                    sizeBytes = part.sizeBytes,
                    durationMs = part.durationMs.takeUnless { isImage },
                    playback = part.playback.takeUnless { isImage },
                    transcribed = part.transcribed,
                  )
                }

                else -> {
                  null
                }
              }
            }
          val hasPersistedMetadata =
            message.provenance != null || message.transcriptMarker != null || message.deliveryMirror != null ||
              message.usage != null || message.cost != null || message.turnBoundary
          // An empty real call still ends the previous call’s usage snapshot.
          val isRealAssistantBoundary =
            message.role == "assistant" && !message.isSyntheticDisplay && !message.isTranscriptOnlyOpenClawAssistant()
          if (content.isEmpty() && !hasPersistedMetadata && !isRealAssistantBoundary) return@mapNotNull null
          val payload =
            CachedMessagePayload(
              content = content,
              provenance = message.provenance,
              transcriptMarker = message.transcriptMarker,
              senderLabel = message.sender?.name,
              sender = message.sender,
              origin = message.origin,
              submittedContext = message.submittedContext,
              completedSubagents = message.completedSubagents,
              continuation = message.continuation,
              provider = message.provider,
              model = message.model,
              deliveryMirror = message.deliveryMirror,
              replyTo = message.replyTo,
              asksQuestion = message.asksQuestion,
              asyncQuestions = message.asyncQuestions,
              usage = message.usage,
              cost = message.cost,
              isSyntheticDisplay = message.isSyntheticDisplay,
              runId = message.runId,
              steerTargetRunId = message.steerTargetRunId,
              turnBoundary = message.turnBoundary,
              phase = message.phase,
              isError = message.isError,
              interrupted = message.interrupted,
            )
          Triple(message, role, payload)
        }.take(MAX_CACHED_MESSAGES_PER_SESSION)
        .toList()
        .asReversed()
        .mapIndexed { index, (message, role, payload) ->
          CachedMessageEntity(
            gatewayId = gateway,
            agentId = agent,
            sessionKey = key,
            rowOrder = index,
            role = role,
            textPartsJson = json.encodeToString(cachedPayloadSerializer, payload),
            timestampMs = message.timestampMs,
            idempotencyKey = message.idempotencyKey,
          )
        }
    val dao = database.dao()
    database.withWriteTransaction {
      dao.deleteTranscriptTail(gateway, agent, key, rows.size)
      if (rows.isNotEmpty()) {
        usePrepared(
          "INSERT INTO cached_messages (gatewayId, agentId, sessionKey, rowOrder, role, textPartsJson, timestampMs, idempotencyKey) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?) " +
            "ON CONFLICT (gatewayId, agentId, sessionKey, rowOrder) DO UPDATE SET " +
            "role = excluded.role, textPartsJson = excluded.textPartsJson, " +
            "timestampMs = excluded.timestampMs, idempotencyKey = excluded.idempotencyKey " +
            "WHERE role IS NOT excluded.role OR textPartsJson IS NOT excluded.textPartsJson " +
            "OR timestampMs IS NOT excluded.timestampMs OR idempotencyKey IS NOT excluded.idempotencyKey",
        ) { statement ->
          for (row in rows) {
            statement.bindText(1, row.gatewayId)
            statement.bindText(2, row.agentId)
            statement.bindText(3, row.sessionKey)
            statement.bindLong(4, row.rowOrder.toLong())
            statement.bindText(5, row.role)
            statement.bindText(6, row.textPartsJson)
            row.timestampMs?.let { statement.bindLong(7, it) } ?: statement.bindNull(7)
            row.idempotencyKey?.let { statement.bindText(8, it) } ?: statement.bindNull(8)
            statement.step()
            statement.reset()
          }
        }
      }
      // A transcript may arrive for a session missing from the cached list (e.g. deep session
      // switch); keep a stub row so the transcript stays reachable, then re-apply the bounds.
      val currentSession = dao.session(gateway, agent, key)
      // REPLACE refreshes SQLite rowid, making the transcript's session the most recent gateway
      // row while preserving list metadata when that session was already cached.
      // Persist the accepted history row with its transcript, including cleared usage.
      // Otherwise a failed list refresh resurrects the previous run on offline reopen.
      val session = sessionInfo?.copy(key = key) ?: ChatSessionEntry(key = key, updatedAtMs = null)
      dao.insertSessions(
        listOf(
          if (sessionInfo != null || currentSession == null) {
            session.toCachedSession(gateway, agent, rowOrder = currentSession?.rowOrder ?: dao.nextSessionRowOrder(gateway, agent))
          } else {
            currentSession
          },
        ),
      )
      dao.evictSessionsBeyondKeeping(gateway, agent, keepSessionKey = key, keep = MAX_CACHED_SESSIONS - 1)
      dao.evictGatewaySessionsBeyond(gateway, MAX_CACHED_SESSIONS)
      dao.evictGatewayOrphanedTranscripts(gateway)
    }
  }

  override suspend fun clearGateway(gatewayId: String) {
    val database = openDatabase()
    val gateway = scopedCacheId(gatewayId) ?: return
    val dao = database.dao()
    database.withWriteTransaction {
      dao.deleteMessages(gateway)
      dao.deleteSessionsForGateway(gateway)
      dao.deleteGatewayOwner(gateway)
    }
  }

  override suspend fun deleteSession(
    gatewayId: String,
    agentId: String,
    sessionKey: String,
  ) {
    val database = openDatabase()
    val gateway = scopedCacheId(gatewayId) ?: return
    val agent = scopedCacheId(agentId) ?: return
    val key = sessionKey.trim().takeIf { it.isNotEmpty() } ?: return
    val dao = database.dao()
    database.withWriteTransaction {
      dao.deleteSessionRow(gateway, agent, key)
      dao.deleteTranscript(gateway, agent, key)
    }
  }

  private fun scopedCacheId(value: String): String? = value.trim().takeIf { it.isNotEmpty() }

  private fun decodeCachedMessage(encoded: String): CachedMessagePayload =
    runCatching { json.decodeFromString(cachedPayloadSerializer, encoded) }.getOrElse {
      // Offline transcript browsing is shipped behavior. Keep the previous string-array rows
      // readable until a live history refresh naturally rewrites this disposable cache entry.
      // One unreadable detail beside the content must not cost the words either.
      val parts = runCatching { json.parseToJsonElement(encoded).let { (it as? JsonObject)?.get("content") ?: it } }.getOrDefault(JsonNull)
      val content =
        runCatching { json.decodeFromJsonElement(cachedContentSerializer, parts) }.getOrElse {
          runCatching { json.decodeFromJsonElement(legacyTextPartsSerializer, parts) }
            .getOrDefault(emptyList())
            .map { CachedMessageContent(type = "text", text = it) }
        }
      CachedMessagePayload(content = content)
    }
}

private fun ChatSessionEntry.toCachedSession(
  gatewayId: String,
  agentId: String,
  rowOrder: Int,
): CachedSessionEntity =
  CachedSessionEntity(
    gatewayId = gatewayId,
    agentId = agentId,
    sessionKey = key,
    displayName = displayName,
    color = color,
    updatedAtMs = updatedAtMs,
    status = status,
    startedAt = startedAt,
    endedAt = endedAt,
    runtimeMs = runtimeMs,
    outputTokens = outputTokens,
    hasRunMetadata = hasRunMetadata,
    rowOrder = rowOrder,
  )
