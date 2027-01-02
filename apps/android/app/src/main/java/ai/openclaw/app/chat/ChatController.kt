package ai.openclaw.app.chat

import ai.openclaw.app.GatewayModelCatalogResult
import ai.openclaw.app.GatewayModelSummary
import ai.openclaw.app.asArrayOrNull
import ai.openclaw.app.asBooleanOrNull
import ai.openclaw.app.asJsonStringOrNull
import ai.openclaw.app.asLongOrNull
import ai.openclaw.app.asObjectOrNull
import ai.openclaw.app.asStringOrNull
import ai.openclaw.app.boolean
import ai.openclaw.app.gateway.ChatSendAck
import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.gateway.GatewayHelloSummary
import ai.openclaw.app.gateway.GatewayLoadedImage
import ai.openclaw.app.gateway.GatewayLoadedMedia
import ai.openclaw.app.gateway.GatewayMediaKind
import ai.openclaw.app.gateway.GatewayMethod
import ai.openclaw.app.gateway.GatewayRequestDefinitiveFailure
import ai.openclaw.app.gateway.GatewayRequestNotEnqueued
import ai.openclaw.app.gateway.GatewayRequestOutcomeUnknown
import ai.openclaw.app.gateway.GatewayRequestRejected
import ai.openclaw.app.gateway.GatewayRequestTooLarge
import ai.openclaw.app.gateway.GatewaySession
import ai.openclaw.app.gateway.GatewaySessionRouting
import ai.openclaw.app.gateway.QuestionAnswers
import ai.openclaw.app.gateway.QuestionGetResult
import ai.openclaw.app.gateway.QuestionListResult
import ai.openclaw.app.gateway.QuestionRecord
import ai.openclaw.app.gateway.SessionObserverDigest
import ai.openclaw.app.gateway.SessionReactionEvent
import ai.openclaw.app.gateway.SessionReactionsListParams
import ai.openclaw.app.gateway.SessionReactionsListResult
import ai.openclaw.app.gateway.SessionReactionsSetParams
import ai.openclaw.app.gateway.SessionReactionsSetResult
import ai.openclaw.app.gateway.isInboundMediaSource
import ai.openclaw.app.gateway.parseChatSendAck
import ai.openclaw.app.i18n.NativeText
import ai.openclaw.app.i18n.nativeText
import ai.openclaw.app.i18n.resolveOptionalNativeText
import ai.openclaw.app.i18n.verbatimText
import ai.openclaw.app.nonBlankString
import ai.openclaw.app.parseGatewayModelCatalog
import ai.openclaw.app.providerQualifiedRef
import ai.openclaw.app.resolveAgentIdFromMainSessionKey
import ai.openclaw.app.selectedChatModelSendBlockingReason
import ai.openclaw.app.takeUtf16Safe
import android.util.Log
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.async
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.getAndUpdate
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import java.util.Base64
import java.util.Locale
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

// Bounds one-shot search list fetches like the primary session list.
internal const val SESSION_LIST_FETCH_LIMIT = 200
internal const val PERSONAL_SESSION_PINS_CAPABILITY = "personal-session-pins"
internal const val SESSION_UNREAD_ACK_CAPABILITY = "session-unread-ack-contract"
private const val INPUT_CUSTODY_CAPABILITY = "chat-input-custody-v1"
private const val MAX_RECEIPT_RECHECKS = 5
internal const val CHAT_HISTORY_TRUNCATION_SUFFIX = "\n...(truncated)..."

// chat.history defaults to 200 in chat-history-handler.ts and caps limit in chat-history-constants.ts.
private const val WORKSPACE_START_REQUEST_TIMEOUT_MS = 300_000L
private const val PROGRESS_CARD_REFRESH_WAIT_MS = 120_000L
private const val CHAT_HISTORY_DEFAULT_ENTRIES = 200
private const val MESSAGE_SEARCH_LIMIT = 25
private const val CHAT_HISTORY_MAX_ENTRIES = 1000
private const val CHAT_INPUT_RECEIPT_MAX_RUN_IDS = 50
private const val CHAT_INPUT_RUN_ID_MAX_CHARS = 256
private const val MAX_VISIBLE_SIDE_ANSWERS = 32
private const val SESSION_SCOPED_CHAT_METADATA_CAPABILITY = "session-scoped-chat-metadata"
private const val SESSION_SCOPED_MODEL_CATALOG_CAPABILITY = "session-scoped-model-catalog"
private val sessionClassificationFields = arrayOf("classification", "accountId", "peerKind", "isMain", "isBackground")
private val sessionContextUsageFields = arrayOf("totalTokens", "totalTokensFresh", "contextTokens")
private val sessionSessionUsageFields = arrayOf("inputTokens", "outputTokens", "estimatedCostUsd")
private val sessionRunFields = arrayOf("status", "lastRunError", "startedAt", "endedAt", "runtimeMs", "outputTokens")
private val QUESTION_REFRESH_RETRY_DELAYS_MS = longArrayOf(1_000L, 2_000L, 4_000L)
private val SWARM_REFRESH_RETRY_DELAYS_MS = longArrayOf(1_000L, 2_000L, 4_000L)
private const val SUBAGENT_TRANSCRIPT_LIMIT = 40
private const val WEAR_AGENT_PULSE_SWARM_MAX_ROWS = 1_000
private const val WEAR_AGENT_PULSE_SWARM_FETCH_LIMIT = WEAR_AGENT_PULSE_SWARM_MAX_ROWS + 1
private const val WEAR_AGENT_PULSE_DIRECT_CHILDREN_GROUP = "__wear_agent_pulse_direct_children__"
private const val SESSION_EDITOR_MAX_BASE64_CHARS = ((OUTBOX_MAX_COMMAND_ATTACHMENT_BYTES + 2) / 3) * 4
private val MANAGED_MEDIA_PATH_REGEX =
  Regex("^/api/chat/media/outgoing/[^/]+/([0-9a-fA-F-]{36})/full(?:\\?.*)?$")

internal fun chatOutboxQueueFailureText(): NativeText = nativeText("Could not queue message for later delivery.")

internal fun selectChatAgentSessionKey(
  candidates: List<ChatSessionEntry>,
  agentId: String,
  rememberedSessionKey: String?,
  mainSessionKey: String,
): String {
  val normalizedAgentId = agentId.trim()
  val ownerSessions =
    candidates.filter { entry ->
      val owner = resolveAgentIdFromMainSessionKey(entry.key) ?: entry.ownerAgentId
      owner == null || owner == normalizedAgentId
    }
  rememberedSessionKey
    ?.takeIf { remembered -> ownerSessions.any { entry -> entry.key == remembered && entry.archived != true } }
    ?.let { return it }
  return ownerSessions
    .asSequence()
    .filter { entry ->
      entry.archived != true &&
        entry.isMain != true &&
        entry.key != mainSessionKey &&
        entry.key != "main"
    }.maxWithOrNull(
      compareBy<ChatSessionEntry> { entry ->
        entry.lastActivityAt ?: entry.updatedAtMs ?: Long.MIN_VALUE
      }.thenBy { entry -> entry.key },
    )?.key
    ?: mainSessionKey
}

// Capture before suspend points; both fields must still match before gateway data reaches UI state.
internal data class ChatCacheScope(
  val gatewayId: String,
  val connectionGeneration: Long,
)

internal data class ChatAgentSessionSelectionOwner(
  val gatewayStableId: String?,
  val agentId: String,
)

// Reference identity distinguishes a new explicit choice of the same key.
internal class RememberedChatSession(
  val key: String,
  var observedSessionId: String?,
)

internal data class ChatAgentSessionSelection(
  val gatewayScope: ChatCacheScope?,
  val rememberedSession: RememberedChatSession?,
  val rememberedSessionId: String?,
  val targetSessionKey: String?,
)

internal data class MainSessionBinding(
  val key: String,
  val autoLabel: String,
)

internal data class ChatSessionDeletion(
  val gatewayId: String?,
  val agentId: String,
  val sessionKey: String,
  val mainSessionKey: String,
)

private class MainSessionReadiness(
  val gatewayScope: ChatCacheScope,
  val binding: MainSessionBinding,
  val ready: CompletableDeferred<Unit>,
) {
  var job: Job? = null
}

private class BranchListingUnsupportedException : IllegalStateException("sessions.branches.list is not supported by this gateway")

private data class ChatMetadataScope(
  val agentId: String,
  val sessionKey: String,
) {
  fun params(sessionScoped: Boolean): JsonObject =
    buildJsonObject {
      put("agentId", JsonPrimitive(agentId))
      if (sessionScoped) put("sessionKey", JsonPrimitive(sessionKey))
    }
}

private enum class ChatMetadataRefreshReason { Invalidation, Retry, Health, Status }

private class ChatMetadataRefresh(
  val sequence: Long,
  val cacheScope: ChatCacheScope?,
  val metadataScope: ChatMetadataScope,
  val retryModelDiscovery: Boolean,
) {
  var job: Job? = null
  var statusRequested = false
  var invalidated = false
}

class ChatController internal constructor(
  private val scope: CoroutineScope,
  private val json: Json,
  private val requestGateway: suspend (method: String, paramsJson: String?) -> String,
  private val requestGatewayForGateway: suspend (gatewayId: String, method: String, paramsJson: String?) -> String =
    { _, method, paramsJson -> requestGateway(method, paramsJson) },
  private val gatewayAdvertisesMethod: (method: String) -> Boolean? = { null },
  private val gatewayAdvertisesCapability: (capability: String) -> Boolean? = { null },
  private val currentGatewayCatalogRevision: () -> Long = { 0L },
  private val sessionRouting: () -> GatewaySessionRouting? = { null },
  private val captureRequestLease: (gatewayScope: ChatCacheScope?) -> GatewaySession.RequestLease? =
    { gatewayScope ->
      GatewaySession.RequestLease(endpointStableId = gatewayScope?.gatewayId.orEmpty()) { method, paramsJson, _, withEnqueue ->
        withEnqueue {}
        if (gatewayScope == null) {
          requestGateway(method, paramsJson)
        } else {
          requestGatewayForGateway(gatewayScope.gatewayId, method, paramsJson)
        }
      }
    },
  private val transcriptCache: ChatTranscriptCache? = null,
  private val cacheScope: () -> ChatCacheScope? = { null },
  private val currentDefaultAgentId: () -> String? = { "main" },
  private val currentDefaultAgentRevision: () -> Long = { 0L },
  private val loadGatewayImageArtifact: suspend (
    gatewayId: String?,
    sessionKey: String,
    agentId: String?,
    artifactId: String,
  ) -> GatewayLoadedImage? = { _, _, _, _ -> null },
  private val loadGatewayInboundImage: suspend (
    gatewayId: String?,
    sessionKey: String,
    agentId: String?,
    source: String,
  ) -> GatewayLoadedImage? = { _, _, _, _ -> null },
  private val loadGatewayMediaArtifact: suspend (
    gatewayId: String?,
    sessionKey: String,
    agentId: String?,
    artifactId: String,
    kind: GatewayMediaKind,
    playbackRendition: Boolean,
    download: Boolean,
  ) -> GatewayLoadedMedia? = { _, _, _, _, _, _, _ -> null },
  private val commandOutbox: ChatCommandOutbox,
  private val recordModelRecent: (String) -> Unit = {},
  private val onSessionDeleted: (ChatSessionDeletion) -> Unit = {},
  private val onOfflineDefaultAgentRestored: (String) -> Unit = {},
  private val onAssistantReplyFinalized: (owner: ChatComposerOwner, runId: String, text: String) -> Unit = { _, _, _ -> },
) {
  internal constructor(
    scope: CoroutineScope,
    session: GatewaySession,
    json: Json,
    isGatewayReady: () -> Boolean = { true },
    transcriptCache: ChatTranscriptCache? = null,
    cacheScope: () -> ChatCacheScope? = { null },
    currentDefaultAgentId: () -> String? = { "main" },
    currentDefaultAgentRevision: () -> Long = { 0L },
    gatewayAdvertisesMethod: (method: String) -> Boolean? = { null },
    gatewayAdvertisesCapability: (capability: String) -> Boolean? = { null },
    currentGatewayCatalogRevision: () -> Long = { 0L },
    inboundMediaBasePath: () -> String? = { null },
    commandOutbox: ChatCommandOutbox,
    recordModelRecent: (String) -> Unit = {},
    onSessionDeleted: (ChatSessionDeletion) -> Unit = {},
    onOfflineDefaultAgentRestored: (String) -> Unit = {},
    onAssistantReplyFinalized: (owner: ChatComposerOwner, runId: String, text: String) -> Unit = { _, _, _ -> },
  ) : this(
    scope = scope,
    json = json,
    requestGateway = { method, paramsJson ->
      if (!isGatewayReady()) throw GatewayRequestNotEnqueued("Agent discovery is not ready")
      session.request(method, paramsJson)
    },
    requestGatewayForGateway = { gatewayId, method, paramsJson ->
      if (!isGatewayReady()) throw GatewayRequestNotEnqueued("Agent discovery is not ready")
      session.requestForEndpoint(gatewayId, method, paramsJson)
    },
    gatewayAdvertisesMethod = gatewayAdvertisesMethod,
    gatewayAdvertisesCapability = gatewayAdvertisesCapability,
    currentGatewayCatalogRevision = currentGatewayCatalogRevision,
    sessionRouting = { session.sessionRouting },
    captureRequestLease = { gatewayScope ->
      if (isGatewayReady()) session.captureRequestLease(gatewayScope?.gatewayId) else null
    },
    transcriptCache = transcriptCache,
    cacheScope = cacheScope,
    currentDefaultAgentId = currentDefaultAgentId,
    currentDefaultAgentRevision = currentDefaultAgentRevision,
    loadGatewayImageArtifact = session::loadImageArtifact,
    loadGatewayInboundImage = { gatewayId, sessionKey, agentId, source ->
      session.loadInboundImage(gatewayId, inboundMediaBasePath(), sessionKey, agentId, source)
    },
    loadGatewayMediaArtifact = session::loadMediaArtifact,
    commandOutbox = commandOutbox,
    recordModelRecent = recordModelRecent,
    onSessionDeleted = onSessionDeleted,
    onOfflineDefaultAgentRestored = onOfflineDefaultAgentRestored,
    onAssistantReplyFinalized = onAssistantReplyFinalized,
  )

  /** Loads either a managed artifact or a canonical Gateway-owned inbound image. */
  suspend fun loadImageArtifact(imageLoadKey: String): GatewayLoadedImage? {
    val normalizedKey = imageLoadKey.trim().takeIf(String::isNotEmpty) ?: return null
    if (normalizedKey.startsWith("media://", ignoreCase = true) && !isInboundMediaSource(normalizedKey)) return null
    val sessionKey = normalizeRequestedSessionKey(_sessionKey.value)
    val load = if (isInboundMediaSource(normalizedKey)) loadGatewayInboundImage else loadGatewayImageArtifact
    return load(
      currentCacheScope()?.gatewayId,
      sessionKey,
      resolveAgentIdForSessionKey(sessionKey),
      normalizedKey,
    )
  }

  /** Identifies the Gateway, session and agent that attachment references currently resolve against. */
  fun attachmentOwner(): String {
    val sessionKey = normalizeRequestedSessionKey(_sessionKey.value)
    return "${currentCacheScope()?.gatewayId}|$sessionKey|${resolveAgentIdForSessionKey(sessionKey)}"
  }

  suspend fun loadMediaArtifact(
    artifactId: String,
    kind: GatewayMediaKind,
    playbackRendition: Boolean,
    download: Boolean = false,
  ): GatewayLoadedMedia? {
    val normalizedArtifactId = artifactId.trim().takeIf(String::isNotEmpty) ?: return null
    if (kind == GatewayMediaKind.Image) return null
    val sessionKey = normalizeRequestedSessionKey(_sessionKey.value)
    return loadGatewayMediaArtifact(
      currentCacheScope()?.gatewayId,
      sessionKey,
      resolveAgentIdForSessionKey(sessionKey),
      normalizedArtifactId,
      kind,
      playbackRendition,
      download,
    )
  }

  /** Reads a file the conversation mentions, looked up from the folder this session works in. */
  internal suspend fun loadSessionFile(path: String): ChatSessionFile? {
    val sessionKey = normalizeRequestedSessionKey(_sessionKey.value)
    val params =
      buildJsonObject {
        put("sessionKey", JsonPrimitive(sessionKey))
        resolveAgentIdForSessionKey(sessionKey)?.let { put("agentId", JsonPrimitive(it)) }
        put("path", JsonPrimitive(path))
      }.toString()
    val gatewayId = currentCacheScope()?.gatewayId
    val response = if (gatewayId == null) requestGateway("sessions.files.get", params) else requestGatewayForGateway(gatewayId, "sessions.files.get", params)
    return parseChatSessionFile(json.parseToJsonElement(response))
  }

  private var appliedMainSessionKey = "main"

  // Keep durable branch evidence and its visible history ahead of the next admission.
  private val historyPublicationMutex = Mutex()
  private val cacheMutationMutex = Mutex()
  private val defaultAgentPersistenceMutex = Mutex()
  private val defaultAgentPersistenceRevisions = mutableMapOf<String, Long>()

  private data class SessionSettingsKey(
    val gatewayScope: ChatCacheScope?,
    val sessionKey: String,
    val ownerAgentId: String?,
  )

  private data class QueuedSessionSettingsMutation(
    val settingsKey: SessionSettingsKey,
    val requestLease: GatewaySession.RequestLease?,
    val lane: SessionSettingsLane,
    val pending: CompletableDeferred<Boolean>,
    val previous: CompletableDeferred<Boolean>?,
    val thinkingIntent: ThinkingIntent?,
  )

  private class SessionSettingsLane(
    var tail: CompletableDeferred<Boolean>,
    var confirmed: ChatSessionEntry,
    var confirmedThinkingLevel: String,
    var observation: Any = Any(),
    var thinkingIntent: ThinkingIntent? = null,
    var needsRefresh: Boolean = false,
    var reconciliation: SessionSettingsCompletion? = null,
  )

  private data class SessionSettingsCompletion(
    val pending: CompletableDeferred<Boolean>,
    val succeeded: Boolean,
  )

  private data class SessionSettingsSnapshot(
    val entry: ChatSessionEntry,
    val authoritative: Boolean,
  )

  /** Live placement events that arrived while a history or roster read was in flight. */
  private class PlacementEvents {
    private val events = mutableMapOf<String, ChatSessionEntry>()
    private val filedKeys = mutableSetOf<String>()

    fun observe(event: ChatSessionEntry) {
      events[event.key] = event
      if (event.isFiled) filedKeys += event.key
    }

    fun clear() {
      events.clear()
      filedKeys.clear()
    }

    /** Keeps the [live] placement if [read] was sampled before the event, or if either Gateway time is missing. */
    fun reconcile(
      read: ChatSessionEntry,
      live: ChatSessionEntry?,
    ): ChatSessionEntry {
      val event = events[read.key] ?: return read
      if (live?.key != read.key) return read
      val eventAt = event.snapshotAtMs
      val readAt = read.snapshotAtMs
      if (eventAt != null && readAt != null && readAt > eventAt) return read
      return read.copy(
        category = live.category,
        sidebarRoot = live.sidebarRoot,
        sidebarParentKey = live.sidebarParentKey,
        sidebarParentHidden = live.sidebarParentHidden,
        // Guards a move out of a hidden parent, so it must belong to the same row as the placement.
        updatedAtMs = live.updatedAtMs ?: read.updatedAtMs,
        // Leaving a parent asks for a new roster. A read from before or during the stay can still have an old pin.
        pinned =
          if (!live.isFiled && (read.isFiled || read.key in filedKeys)) {
            live.pinned
          } else {
            effectivePin(event.pinned ?: read.pinned, live.sidebarParentKey, live.sidebarParentHidden)
          },
      )
    }
  }

  private class HistoryRead(
    val isCurrent: () -> Boolean,
  ) {
    var list: SessionListSample? = null
    val placementEvents = PlacementEvents()
  }

  private fun ChatSessionEntry.withGatewayClock(offsetMs: Long?): ChatSessionEntry =
    if (offsetMs != null && snoozedUntil != null && snoozeClockOffsetMs != offsetMs) {
      copy(snoozeClockOffsetMs = offsetMs)
    } else {
      this
    }

  private class SessionListSample(
    val row: ChatSessionEntry,
    val historyAtRequest: Long,
  ) {
    fun acceptsHistory(
      entry: ChatSessionEntry,
      sequence: Long,
    ): Boolean {
      if (entry.key != row.key) return false
      val historyAt = entry.snapshotAtMs
      val listAt = row.snapshotAtMs
      if (historyAt != null && listAt != null) return historyAt > listAt || (historyAt == listAt && sequence > historyAtRequest)
      return sequence > historyAtRequest && !replacesSession(row, entry)
    }

    fun replacesSession(
      current: ChatSessionEntry,
      history: ChatSessionEntry,
    ): Boolean = current.sessionId != null && history.sessionId != null && current.sessionId != history.sessionId

    fun fillMissingUsage(
      current: ChatSessionEntry,
      history: ChatSessionEntry,
    ): ChatSessionEntry {
      if (!current.hasSessionUsageMetadata || (history.hasTotalTokensMetadata && (history.totalTokens ?: 0L) == 0L)) return history
      return history.copy(
        inputTokens = history.inputTokens ?: current.inputTokens,
        outputTokens = history.outputTokens ?: current.outputTokens,
        estimatedCostUsd = history.estimatedCostUsd ?: current.estimatedCostUsd,
      )
    }
  }

  private class SessionSettingsRead(
    val gatewayScope: ChatCacheScope?,
    val ownerAgentId: String,
  ) {
    val settingsSnapshots = mutableMapOf<String, SessionSettingsSnapshot>()
    val historyUpdates = mutableListOf<Pair<Long, ChatSessionEntry>>()
    val placementEvents = PlacementEvents()
    var observedSession: Pair<Long, ChatSessionEntry>? = null

    fun reconcileSelected(sample: SessionListSample): ChatSessionEntry {
      var selected = sample.row
      for ((sequence, history) in historyUpdates) {
        if (!sample.acceptsHistory(history, sequence)) continue
        selected =
          if (sample.replacesSession(selected, history)) {
            history
          } else {
            mergeChatSessionEntry(
              selected,
              sample.fillMissingUsage(selected, history),
              preserveExistingContextUsageWithoutTotal = true,
              replaceRunActivity = true,
              preserveSessionSettings = true,
            )
          }
      }
      return selected
    }

    fun observe(snapshot: SessionSettingsSnapshot) {
      val previous = settingsSnapshots[snapshot.entry.key]
      settingsSnapshots[snapshot.entry.key] =
        if (previous == null) {
          snapshot
        } else {
          SessionSettingsSnapshot(
            mergeChatSessionEntry(previous.entry, snapshot.entry, authoritativeSessionSettings = snapshot.authoritative),
            previous.authoritative || snapshot.authoritative,
          )
        }
    }

    fun hasConflictingSettings(sessions: List<ChatSessionEntry>): Boolean =
      sessions.any { entry ->
        val snapshot = settingsSnapshots[entry.key] ?: return@any false
        !sameSessionSettings(
          entry,
          mergeChatSessionEntry(entry, snapshot.entry, authoritativeSessionSettings = snapshot.authoritative),
        )
      }
  }

  private class ThinkingIntent(
    val level: String,
    var dispatched: Boolean = false,
  )

  private sealed interface SessionSettingsChange {
    data class Model(
      val ref: String?,
    ) : SessionSettingsChange

    data class Thinking(
      val level: String,
    ) : SessionSettingsChange

    data class Permission(
      val mode: ChatPermissionMode?,
      val expectedSessionId: String,
      val expectedPermissionMode: ChatPermissionMode?,
    ) : SessionSettingsChange

    data class FastMode(
      val mode: ChatFastMode?,
    ) : SessionSettingsChange

    data class Tools(
      val overrides: JsonObject?,
      val expectedSessionId: String,
      val expectedOverrides: JsonObject?,
    ) : SessionSettingsChange
  }

  private val pendingSettingsMutations = ConcurrentHashMap<SessionSettingsKey, SessionSettingsLane>()
  private val _pendingSessionSettingsKeys = MutableStateFlow<Set<String>>(emptySet())
  val pendingSessionSettingsKeys: StateFlow<Set<String>> =
    _pendingSessionSettingsKeys.asStateFlow()
  private val settingsMutationRevisions = mutableMapOf<ChatCacheScope?, Long>()
  private val activeSessionReads = mutableSetOf<SessionSettingsRead>()
  private val progressCardUpgradeError = nativeText("Update the gateway to load progress cards for this agent.")
  private val sessionSettingsRefreshError = nativeText("Could not refresh session settings. Refresh before sending.")
  private val chatMetadataLoadError = nativeText("Could not refresh chat metadata. Tap Refresh to try again.")
  private val chatMetadataRefreshError = nativeText("Could not refresh models. Tap Refresh to try again.")
  private var chatMetadataCatalogWarning: NativeText? = null

  // Guarded by gatewayScopeApplyLock; stable gateway keys retain choices across reconnects.
  private val lastSelectedChatSessionByOwner = mutableMapOf<ChatAgentSessionSelectionOwner, RememberedChatSession>()

  private val _sessionKey = MutableStateFlow("main")
  val sessionKey: StateFlow<String> = _sessionKey.asStateFlow()

  // Roster frames omit custom-role bodies, so the visible chat subscribes exactly.
  private val sessionMessageSubscription =
    ChatSessionMessageSubscription(
      scope = scope,
      subscriptionId = "android-chat",
      request = { gatewayId, method, params -> requestGatewayBound(gatewayId, method, params) },
      methodAdvertised = { method -> gatewayAdvertisesMethod(method) },
      approvalsAllowed = {
        val access = reactionAccess
        access.role?.trim() == "operator" &&
          (access.viewerId != null || access.scopes.any { it == "operator.approvals" || it == "operator.admin" })
      },
      onApprovalReplay = { onSessionApprovalReplay(it) },
    )

  /** Receives approvals that were already pending when the open chat was subscribed. */
  internal var onSessionApprovalReplay: (JsonObject) -> Unit = {}

  // Session-list keys are not always agent-qualified. Preserve the row's captured owner so
  // later gateway-default changes cannot retarget history, composer state, or sends.
  private val _sessionOwnerAgentId = MutableStateFlow<String?>(null)
  val sessionOwnerAgentId: StateFlow<String?> = _sessionOwnerAgentId.asStateFlow()

  private val _sessionId = MutableStateFlow<String?>(null)
  val sessionId: StateFlow<String?> = _sessionId.asStateFlow()

  private val _messages = MutableStateFlow<List<ChatMessage>>(emptyList())
  val messages: StateFlow<List<ChatMessage>> = _messages.asStateFlow()
  private val sideAnswerState = MutableStateFlow<Map<String, String>>(emptyMap())
  internal val sideAnswers = sideAnswerState.asStateFlow()

  private val reactionState = ChatReactions()
  val messageReactions: StateFlow<Map<String, List<ChatReactionSummary>>> = reactionState.reactions
  private val _canReact = MutableStateFlow(false)
  val canReact: StateFlow<Boolean> = _canReact.asStateFlow()
  private val _reactionViewerId = MutableStateFlow<String?>(null)
  val reactionViewerId: StateFlow<String?> = _reactionViewerId.asStateFlow()
  private var reactionAccess = ChatReactionAccess()
  private var reactionTarget: ReactionTarget? = null

  private data class ReactionTarget(
    val selection: SessionActionSnapshot,
    val sessionId: String,
  )

  // True while the transcript shown came from the offline cache and no live history replaced it yet.
  private val _messagesFromCache = MutableStateFlow(false)
  val messagesFromCache: StateFlow<Boolean> = _messagesFromCache.asStateFlow()

  private data class LiveHistoryMarker(
    val sessionKey: String,
    val sessionId: String?,
    val generation: Long,
  )

  private data class PendingRunProjection(
    val owner: ChatComposerOwner,
    val optimisticMessage: ChatMessage,
    val outboxItem: ChatOutboxItem,
    val sideResultReceived: AtomicBoolean = AtomicBoolean(),
  )

  internal data class ChatRunOwner(
    val owner: ChatComposerOwner,
    val runId: String,
  )

  internal data class ToolActivitySnapshot(
    val owner: ChatComposerOwner? = null,
    val calls: List<ChatPendingToolCall> = emptyList(),
  ) {
    fun forOwner(selectedOwner: ChatComposerOwner): List<ChatPendingToolCall> = if (owner == selectedOwner) calls else emptyList()
  }

  internal data class StreamingAssistant(
    val owner: ChatRunOwner?,
    val text: String,
    /** Retain the live reader when the send acknowledgement replaces the local run ID. */
    val readerKey: String? = owner?.runId,
  )

  internal data class ReplyRefresh(
    val run: ChatRunOwner,
    val readerKey: String,
  )

  private class RunStop(
    val snapshot: SessionActionSnapshot,
    val runId: String?,
  )

  private data class RunLifecycleOwner(
    val identity: ChatRunOwner,
    val awaitingCanonicalTerminal: Boolean = true,
  )

  private enum class HistoryRefreshPurpose {
    RestoreSession,
    ReconcileRun,
    Transcript,
  }

  private data class HistoryRunSnapshot(
    val requestSequence: Long,
    val runId: String?,
    val pendingInputIds: Set<String> = emptySet(),
  )

  private sealed interface HistoryRefreshResult {
    data class Applied(
      val branchState: ChatOutboxBranchState?,
      val purpose: HistoryRefreshPurpose,
      val sessionId: String?,
    ) : HistoryRefreshResult

    data object Superseded : HistoryRefreshResult

    data object OwnerUnavailable : HistoryRefreshResult

    data object Failed : HistoryRefreshResult
  }

  @Volatile
  private var liveHistoryMarker: LiveHistoryMarker? = null
    set(value) {
      field = value
      historyAccessMutable.value = if (value != null) ChatHistoryAccess.Loaded else ChatHistoryAccess.Unknown
    }
  private var lastVerifiedDefaultAgentId = currentDefaultAgentId()?.trim()?.ifEmpty { null }
  private var lastVerifiedDefaultAgentGatewayId = currentCacheScope()?.gatewayId
  private val composerDefaultAgentOwnerMutable =
    MutableStateFlow(
      lastVerifiedDefaultAgentId?.let { agentId ->
        lastVerifiedDefaultAgentGatewayId?.let { gatewayId -> GatewayDefaultAgentOwner(gatewayId, agentId) }
      },
    )
  internal val composerDefaultAgentOwner: StateFlow<GatewayDefaultAgentOwner?> = composerDefaultAgentOwnerMutable.asStateFlow()

  private val _historyLoading = MutableStateFlow(false)
  val historyLoading: StateFlow<Boolean> = _historyLoading.asStateFlow()

  private val historyAccessMutable = MutableStateFlow(ChatHistoryAccess.Unknown)
  internal val historyAccess: StateFlow<ChatHistoryAccess> = historyAccessMutable.asStateFlow()

  private val _isCreatingSession = MutableStateFlow(false)
  val isCreatingSession: StateFlow<Boolean> = _isCreatingSession.asStateFlow()

  private val _errorText = MutableStateFlow<NativeText?>(null)
  val errorText: StateFlow<String?> = _errorText.resolveOptionalNativeText()

  private val _modelFailure = MutableStateFlow<ChatModelFailure?>(null)
  val modelFailure: StateFlow<ChatModelFailure?> = _modelFailure.asStateFlow()
  private val _errorOffersRefresh = MutableStateFlow(false)
  val errorOffersRefresh: StateFlow<Boolean> = _errorOffersRefresh.asStateFlow()

  private val _modelDiscoveryRetrying = MutableStateFlow(false)
  val modelDiscoveryRetrying: StateFlow<Boolean> = _modelDiscoveryRetrying.asStateFlow()

  private val _healthOk = MutableStateFlow(false)
  val healthOk: StateFlow<Boolean> = _healthOk.asStateFlow()

  private val _thinkingLevel = MutableStateFlow("off")
  val thinkingLevel: StateFlow<String> = _thinkingLevel.asStateFlow()

  private val _thinkingLevelSelection = MutableStateFlow(defaultChatThinkingLevelSelection)
  val thinkingLevelSelection: StateFlow<ChatThinkingLevelSelection> = _thinkingLevelSelection.asStateFlow()

  private val _selectedModelRef = MutableStateFlow<String?>(null)
  val selectedModelRef: StateFlow<String?> = _selectedModelRef.asStateFlow()

  private val _defaultModelRef = MutableStateFlow<String?>(null)
  val defaultModelRef: StateFlow<String?> = _defaultModelRef.asStateFlow()

  private val _modelCatalog = MutableStateFlow<List<GatewayModelSummary>>(emptyList())
  val modelCatalog: StateFlow<List<GatewayModelSummary>> = _modelCatalog.asStateFlow()

  private val _pendingRunCount = MutableStateFlow(0)
  val pendingRunCount: StateFlow<Int> = _pendingRunCount.asStateFlow()

  private val selectedActiveRunPresentationState = MutableStateFlow(ChatActiveRunPresentation())

  @Volatile
  private var thinkingRunId: String? = null
  internal val selectedActiveRunPresentation: StateFlow<ChatActiveRunPresentation> =
    selectedActiveRunPresentationState.asStateFlow()

  private val disconnectedReplyState = MutableStateFlow<ChatDisconnectedReply?>(null)
  internal val disconnectedReply: StateFlow<ChatDisconnectedReply?> = disconnectedReplyState.asStateFlow()

  private val streamingAssistantState = MutableStateFlow<StreamingAssistant?>(null)
  internal val streamingAssistant: StateFlow<StreamingAssistant?> = streamingAssistantState.asStateFlow()
  private val refreshingRepliesState = MutableStateFlow<List<ReplyRefresh>>(emptyList())
  internal val refreshingReplies = refreshingRepliesState.asStateFlow()

  private val turnToolCallsById = ConcurrentHashMap<Pair<ChatRunOwner?, String>, ChatPendingToolCall>()
  private val _pendingToolCalls = MutableStateFlow<List<ChatPendingToolCall>>(emptyList())
  val pendingToolCalls: StateFlow<List<ChatPendingToolCall>> = _pendingToolCalls.asStateFlow()
  private val toolActivitiesMutable = MutableStateFlow(ToolActivitySnapshot())
  internal val toolActivities: StateFlow<ToolActivitySnapshot> = toolActivitiesMutable.asStateFlow()

  private val _questions = MutableStateFlow<List<ChatQuestionPrompt>>(emptyList())
  val questions: StateFlow<List<ChatQuestionPrompt>> = _questions.asStateFlow()
  private val questionStateLock = Any()
  private var questionStateRevision = 0L
  private var questionRefreshGeneration = 0L

  private val questionEvictionJobs = mutableMapOf<String, Job>()

  private val _progressCard = MutableStateFlow<ChatProgressCard?>(null)
  val progressCard: StateFlow<ChatProgressCard?> = _progressCard.asStateFlow()

  @Volatile private var progressCardScopeKey: String? = null

  @Volatile private var progressCardNeedsRetry = false

  private data class ProgressCardRefresh(
    val key: String,
    val baseline: Int,
    val accepted: Boolean = false,
  )

  private var progressCardRefresh: ProgressCardRefresh? = null
  private var progressCardRefreshJob: Job? = null
  private val _progressCardRefreshing = MutableStateFlow(false)
  val progressCardRefreshing: StateFlow<Boolean> = _progressCardRefreshing.asStateFlow()

  private val sessionGroupCatalogSequence = AtomicLong(0L)
  private val sessionGroupCatalogMutable = MutableStateFlow(SessionGroupCatalogSnapshot())
  internal val sessionGroupCatalog: StateFlow<SessionGroupCatalogSnapshot> = sessionGroupCatalogMutable.asStateFlow()

  internal fun refreshSessionGroups() {
    val gatewayScope = currentCacheScope() ?: return
    val lease = captureRequestLease(gatewayScope) ?: return
    val sequence = sessionGroupCatalogSequence.incrementAndGet()
    scope.launch {
      val catalog =
        runCatchingCancellable {
          parseSessionGroupCatalog(lease.request("sessions.groups.list", "{}"))
        }.getOrNull() ?: return@launch
      publishGatewayState(lease, { gatewayScope == currentCacheScope() && sequence == sessionGroupCatalogSequence.get() }) {
        sessionGroupCatalogMutable.value = catalog
      }
    }
  }

  private val _sessions = MutableStateFlow<List<ChatSessionEntry>>(emptyList())
  private val presentedSessions = MutableStateFlow<List<ChatSessionEntry>>(emptyList())
  val sessions: StateFlow<List<ChatSessionEntry>> = presentedSessions.asStateFlow()

  private fun projectLocalSessionTitles(
    entries: List<ChatSessionEntry>,
    binding: MainSessionBinding?,
  ): List<ChatSessionEntry> {
    if (binding == null) return entries
    return entries.map { entry ->
      if (entry.key == binding.key) entry.copy(localFallbackTitle = binding.autoLabel) else entry
    }
  }

  private fun ChatOutboxItem.isLocalChat(agent: String): Boolean = ownerAgentId == agent && isLocalChatKey(sessionKey)

  private fun withPendingChats(entries: List<ChatSessionEntry>): List<ChatSessionEntry> {
    if (sessionsListArchived || _outboxItems.value.isEmpty()) return entries
    val agent = resolveAgentIdForSessionKey(_sessionKey.value) ?: return entries
    val pending =
      _outboxItems.value
        .filter { it.isLocalChat(agent) }
        .distinctBy { it.sessionKey }
        .filterNot { row -> entries.any { it.key == row.sessionKey } }
        .map { row ->
          ChatSessionEntry(
            key = row.sessionKey,
            ownerAgentId = agent,
            updatedAtMs = row.createdAtMs,
            localFallbackTitle = row.text.substringBefore('\n').takeUtf16Safe(96),
          )
        }
    return if (pending.isEmpty()) entries else pending + entries
  }

  private fun publishSessions(
    entries: List<ChatSessionEntry>,
    invalidateBrowser: Boolean = true,
  ) {
    synchronized(gatewayScopeApplyLock) {
      // Keep rejected device metadata out of raw entries/cache; all native title consumers
      // share a local fallback bound to this gateway and exact session key.
      _sessions.value = entries
      val binding = currentCacheScope()?.let { desiredMainSessions[it.gatewayId] }
      val presented = withPendingChats(projectLocalSessionTitles(entries, binding))
      val changed = presented != presentedSessions.value
      presentedSessions.value = presented
      if (invalidateBrowser && changed) sessionBrowserRevisionMutable.update { it + 1 }
      publishReactionAccess()
      releaseHeldMessages()
    }
  }

  private val _swarmGroups = MutableStateFlow<List<ChatSwarmGroup>>(emptyList())
  val swarmGroups: StateFlow<List<ChatSwarmGroup>> = _swarmGroups.asStateFlow()

  private val subagentsMutable = MutableStateFlow<ChatSubagentRoster?>(null)
  internal val subagents: StateFlow<ChatSubagentRoster?> = subagentsMutable.asStateFlow()

  private data class SwarmRefreshLease(
    val owner: ChatComposerOwner,
    val cacheScope: ChatCacheScope,
    val requestSequence: Long,
  )

  private data class SwarmProjectionSnapshot(
    val lease: SwarmRefreshLease,
    val sessions: List<ChatSessionEntry>,
  )

  private val swarmActivityTracker = ChatSwarmActivityTracker()
  private val swarmLock = Any()
  private var swarmSessions: List<ChatSessionEntry> = emptyList()
  private val swarmRequestSequence = AtomicLong(0)
  private var swarmRefreshJob: Job? = null
  private var swarmOwner: ChatComposerOwner? = null
  private var swarmEnabled = false

  /** The open chat shows its children, with or without a swarm. */
  private var subagentsTracked = false

  internal fun currentSwarmSnapshot(): ChatSwarmSnapshot =
    synchronized(swarmLock) {
      ChatSwarmSnapshot(
        sessionKey = swarmOwner?.sessionKey,
        enabled = swarmEnabled,
        groups = _swarmGroups.value,
      )
    }

  /** Reads Swarm state for a Wear-selected session without changing the Phone chat selection. */
  internal suspend fun readSwarmSnapshotFor(
    sessionKey: String,
    agentId: String,
  ): ChatSwarmSnapshot? {
    val requestedSessionKey = sessionKey.trim().takeIf(String::isNotEmpty) ?: return null
    val requestedAgentId = agentId.trim().takeIf(String::isNotEmpty) ?: return null
    val scopedSessionKey = normalizeRequestedSessionKey(requestedSessionKey)
    val scopedAgentId = resolveAgentIdFromMainSessionKey(scopedSessionKey)
    val restrictToParentAgent =
      when {
        scopedAgentId == requestedAgentId -> false
        requestedSessionKey == "main" && scopedSessionKey == "main" && scopedAgentId == null -> true
        else -> return null
      }
    val requestCacheScope = currentCacheScope() ?: return null
    val enabled =
      runCatchingCancellable {
        val params =
          buildJsonObject {
            put("agentId", JsonPrimitive(requestedAgentId))
          }
        val root = requestGatewayJson(requestCacheScope.gatewayId, "chat.metadata", params).asObjectOrNull()
        root?.get("swarmEnabled").asBooleanOrNull() == true
      }.getOrNull() ?: return null
    if (!enabled) {
      return ChatSwarmSnapshot(
        sessionKey = requestedSessionKey,
        enabled = false,
        groups = emptyList(),
      )
    }
    val rows =
      runCatchingCancellable {
        val params =
          buildJsonObject {
            put("includeGlobal", JsonPrimitive(false))
            put("includeUnknown", JsonPrimitive(false))
            put("configuredAgentsOnly", JsonPrimitive(true))
            if (restrictToParentAgent) {
              put("agentId", JsonPrimitive(requestedAgentId))
            }
            put("spawnedBy", JsonPrimitive(scopedSessionKey))
            put("limit", JsonPrimitive(WEAR_AGENT_PULSE_SWARM_FETCH_LIMIT))
            put("offset", JsonPrimitive(0))
          }
        val root = requestGatewayJson(requestCacheScope.gatewayId, "sessions.list", params).asObjectOrNull() ?: return null
        val sessionElements = root["sessions"] as? JsonArray ?: return null
        val parsedRows = sessionElements.mapNotNull { parseSessionEntry(it.asObjectOrNull()) }
        val truncated =
          root["hasMore"].asBooleanOrNull() == true ||
            root["totalCount"].asLongOrNull()?.let { total -> total > sessionElements.size.toLong() } == true ||
            sessionElements.size > WEAR_AGENT_PULSE_SWARM_MAX_ROWS
        if (truncated || parsedRows.size != sessionElements.size) {
          return null
        }
        parsedRows
      }.getOrNull() ?: return null
    val projectedRows =
      rows.map { row ->
        val hasExplicitGroup = !row.swarmGroupId.isNullOrBlank()
        val hasSubagentProvenance = row.subagentRunState != null || row.hasActiveSubagentRun != null
        if (!hasExplicitGroup && hasSubagentProvenance) {
          row.copy(swarmGroupId = WEAR_AGENT_PULSE_DIRECT_CHILDREN_GROUP)
        } else {
          row
        }
      }
    if (requestCacheScope != currentCacheScope()) return null
    return ChatSwarmSnapshot(
      sessionKey = requestedSessionKey,
      enabled = true,
      groups = buildChatSwarmGroups(projectedRows) { candidate -> sameOutboxSession(candidate, scopedSessionKey) },
    )
  }

  private val _sessionBranches = MutableStateFlow<List<SessionBranch>>(emptyList())
  val sessionBranches: StateFlow<List<SessionBranch>> = _sessionBranches.asStateFlow()

  private val _sessionBranchesLoading = MutableStateFlow(false)
  val sessionBranchesLoading: StateFlow<Boolean> = _sessionBranchesLoading.asStateFlow()

  private val _sessionBranchSwitching = MutableStateFlow(false)
  val sessionBranchSwitching: StateFlow<Boolean> = _sessionBranchSwitching.asStateFlow()

  private val sessionBranchesRefreshGeneration = AtomicLong(0)
  private val sessionBranchSwitchGeneration = AtomicLong(0)
  private val sessionBranchSwitchClaimed = AtomicBoolean(false)
  private val reconciledOutboxSessionIds = ConcurrentHashMap<ReconciledOutboxBranchScope, String>()
  private val ambiguousMutationReconciliationStates = ConcurrentHashMap<ReconciledOutboxBranchScope, ChatOutboxBranchState>()
  private val outboxSessionMutationEventLock = Any()
  private val activeOutboxSessionMutations = ConcurrentHashMap<ReconciledOutboxBranchScope, ActiveOutboxSessionMutation>()
  private val deferredOutboxSessionMutationEvents = mutableMapOf<ReconciledOutboxBranchScope, MutableSet<ChatOutboxMutationLease>>()

  private val _commands = MutableStateFlow<List<ChatCommandEntry>>(emptyList())
  val commands: StateFlow<List<ChatCommandEntry>> = _commands.asStateFlow()

  private data class LiveRunTelemetryState(
    val highestSequence: Long,
    val outputTokens: Long? = null,
    val terminalAtHistoryRequest: Long? = null,
  ) {
    val terminal: Boolean get() = terminalAtHistoryRequest != null
  }

  private val pendingRuns = mutableSetOf<String>()
  private var requestedStop: RunStop? = null
  private val liveRunTelemetryLock = Any()
  private val liveRunTelemetryByRunId = mutableMapOf<String, LiveRunTelemetryState>()
  private val disconnectedPendingRunIds = mutableSetOf<String>()
  private val timedOutRunIds = ConcurrentHashMap.newKeySet<String>()
  private val resendGrants = ConcurrentHashMap<String, ChatCacheScope>()
  private val terminalWithoutReplyRunIds = ConcurrentHashMap.newKeySet<String>()
  private val unknownOutcomeRunIds = ConcurrentHashMap.newKeySet<String>()
  private val pendingRunTimeoutJobs = ConcurrentHashMap<String, Job>()

  // Preserve sent messages locally until chat.history includes the gateway-confirmed copy.
  private val optimisticMessagesByRunId = ConcurrentHashMap<String, ChatMessage>()

  // Keep reply ownership after the user row persists; the assistant row can land later.
  private val unresolvedRepliesByRunId = ConcurrentHashMap<String, ChatMessage>()

  // Session switches clear visible run state. Keep the owning projection separately so an
  // acknowledged run can be restored when its chat returns instead of leaking into another chat.
  private val pendingRunProjectionsByRunId = ConcurrentHashMap<String, PendingRunProjection>()

  // The single-flight flush has a claimed send before its ACK makes it a visible pending run.
  @Volatile private var dispatchingFlushProjection: PendingRunProjection? = null
  private val pendingRunTimeoutMs = 120_000L
  private val recoveryHistoryRetryDelayMs = 750L
  private val transcriptHistoryRefresh = ChatTranscriptHistoryRefresh(scope, recoveryHistoryRetryDelayMs)
  private var recoveryHistoryReconciliationGeneration = -1L
  private var recoveryHistoryReconciliationJob: Job? = null

  // Drops stale history responses after session switches or refresh races.
  private val historyLoadGeneration = AtomicLong(0)
  private val progressCardFetchGeneration = AtomicLong(0)
  private val legacyProgressCardRevision = AtomicInteger(0)

  // Advances when the visible session changes. Sends use it to detect A -> B -> A switches
  // across durable outbox suspension points; same-owner history reloads keep their projection.
  private val chatSelectionGeneration = MutableStateFlow(0L)
  internal val selectionGeneration: StateFlow<Long> = chatSelectionGeneration.asStateFlow()
  private var newChatFocusGeneration: Long? = null
  private var focusNewChatOnSuccess = false

  // Cursor reads serialize through publication: request order cannot order two
  // deltas read from the same cursor. Existing generations still retire routes.
  private data class HistoryWindow(
    val owner: ChatTranscriptHistoryRefresh.Owner,
    val history: ChatHistory,
    val mutex: Mutex = Mutex(),
    val liveMessages: List<ChatMessage> = emptyList(),
    val needsDefaults: Boolean = false,
    val paging: Boolean = false,
    val disconnectedHello: GatewayHelloSummary? = null,
  )

  private var historyHello: GatewayHelloSummary? = null
  private var historyWindow: HistoryWindow? = null
  private val historyPagingMutable = MutableStateFlow(ChatHistoryPaging())
  internal val historyPaging: StateFlow<ChatHistoryPaging> = historyPagingMutable.asStateFlow()

  private val messageTargetMutable = MutableStateFlow<ChatMessageTarget?>(null)
  internal val messageTarget: StateFlow<ChatMessageTarget?> = messageTargetMutable.asStateFlow()
  private var messageTargetJob: Job? = null

  private val historyRequestSequence = AtomicLong(0)
  private val settingsPublicationGeneration = AtomicLong(0)
  private val sessionsRequestSequence = AtomicLong(0)

  // Events for an agent that is not selected are dropped, so a roster read must not span a switch away and back.
  private val rosterAgentGeneration = AtomicLong(0)

  // Every live history path awaits this gateway/session readiness. Per-gateway locking keeps
  // rapid agent switches from letting an older lookup refresh before the new session is ready.
  private val mainSessionAdoptionLocks = ConcurrentHashMap<String, Mutex>()
  private val desiredMainSessions = ConcurrentHashMap<String, MainSessionBinding>()
  private val mainSessionReadinessLock = Any()
  private var mainSessionReadiness: MainSessionReadiness? = null
  private val gatewayScopeApplyLock = Any()
  private var latestAppliedHistoryRequest = 0L

  // Gateway-lock owned: only live reads issued before completion retain its terminal fact.
  private val activeHistoryReads = mutableMapOf<Long, HistoryRead>()
  private var publishedHistoryBranch: PublishedHistoryBranch? = null
  private var latestAppliedRunSnapshot: HistoryRunSnapshot? = null
  private var lastHandledTerminalRunId: String? = null

  // Keep the current run's terminal evidence through delayed history until its owner changes.
  // Canonical completion closes diagnostic eligibility without discarding that bounded pin.
  private var runLifecycleOwner: RunLifecycleOwner? = null
  private var historyLoadErrorGeneration: Long? = null

  private var lastHealthPollAtMs: Long? = null
  private val chatMetadataRequestSequence = AtomicLong(0)
  private var chatMetadataScope: ChatMetadataScope? = null
  private var chatMetadataLoaded = false
  private var chatMetadataRefresh: ChatMetadataRefresh? = null
  private var chatMetadataNeedsStatusRefresh = false
  private var sessionsListArchived = false

  // Retained selection and event rows must not enlarge the next requested page.
  private var sessionsListLimit: Int? = null
  private var sessionRosterNextOffset: Int? = null
  private var rosterNavigationOnlyKey: String? = null

  // Handset minus Gateway clock from the last accepted roster page, for live rows on the same connection.
  @Volatile private var gatewayClockSample: Pair<ChatCacheScope, Long>? = null

  // The roster read started by the latest personal pin preference push, so a pin acknowledgement can reuse it.
  @Volatile private var personalPinPushRead: Deferred<Boolean>? = null
  private var sessionRosterLoadedLimit: Int? = null
  private val sessionBrowserRevisionMutable = MutableStateFlow(0L)
  internal val sessionBrowserRevision = sessionBrowserRevisionMutable.asStateFlow()
  private val sessionRosterHasMoreMutable = MutableStateFlow(false)
  internal val sessionRosterHasMore: StateFlow<Boolean> = sessionRosterHasMoreMutable.asStateFlow()
  private val sessionRosterLoadingMoreMutable = MutableStateFlow(false)
  internal val sessionRosterLoadingMore: StateFlow<Boolean> = sessionRosterLoadingMoreMutable.asStateFlow()
  private val sessionRosterLoadFailedMutable = MutableStateFlow(false)
  internal val sessionRosterLoadFailed: StateFlow<Boolean> = sessionRosterLoadFailedMutable.asStateFlow()
  private val sessionRosterReadMutable = MutableStateFlow<Boolean?>(null)
  internal val sessionRosterRead: StateFlow<Boolean?> = sessionRosterReadMutable.asStateFlow()
  private val sessionRosterLoadMutex = Mutex()
  private var retainedPinRead: Job? = null
  private val sessionWindowWakeMutable = MutableStateFlow<SessionWakeDeadline?>(null)
  internal val sessionWindowWake = sessionWindowWakeMutable.asStateFlow()
  private var loadedWindowWake: SessionWakeDeadline? = null

  private data class RosterWakeRetry(
    val deadline: SessionWakeDeadline,
    val lease: GatewaySession.RequestLease,
  )

  private var retryWake: RosterWakeRetry? = null
  private var claimedWakeAt: Long? = null
  private var wakeOwner: SessionRosterOwner? = null

  private data class SessionRosterOwner(
    val cacheScope: ChatCacheScope?,
    val agentId: String,
    val defaultAgentRevision: Long?,
    val operatorEpoch: Long,
  )

  private fun currentRosterOwner(): SessionRosterOwner? {
    val key = _sessionKey.value
    return SessionRosterOwner(
      currentCacheScope(),
      resolveAgentIdForSessionKey(key) ?: return null,
      currentDefaultAgentRevision().takeIf { activeSessionTracksDefaultAgent(key) },
      currentGatewayCatalogRevision(),
    )
  }

  private fun publishWindowWake() {
    sessionWindowWakeMutable.value = listOfNotNull(loadedWindowWake, retryWake?.deadline).minByOrNull { it.localMs }
  }

  private fun clearSessionRosterPaging() {
    clearSessionWindowWake()
    sessionRosterNextOffset = null
    rosterNavigationOnlyKey = null
    sessionRosterLoadedLimit = null
    sessionRosterReadMutable.value = null
    sessionRosterHasMoreMutable.value = false
    sessionRosterLoadingMoreMutable.value = false
    sessionRosterLoadFailedMutable.value = false
  }

  // One acknowledgement per unread episode: the pending flag clears when the
  // server-confirmed read (unread=false) arrives, so fresh activity on the open
  // session re-acknowledges without patch loops (lastReadAt is stamped server-side).
  private var unreadPatchSessionKey: String? = null
  private var unreadActivationObserved = false
  private var unreadActivationMarkedUnreadAt: Long? = null
  private var unreadPatchRequested = false

  // Armed on disconnect so the next health event refetches history and re-adopts
  // any run the gateway still reports in flight (chat.history `inFlightRun`).
  private var restoreRunStateOnReconnect = false

  private class HealthRefresh(
    var historyGeneration: Long? = null,
    val force: Boolean = false,
    val refreshSessions: Boolean = false,
  ) {
    // Bootstrap retains ownership across cache reads and branch-history retries.
    var historyOwners = if (historyGeneration == null) 0 else 1
    var claimed = false
  }

  private var pendingHealthRefresh: HealthRefresh? = null

  private fun updateErrorText(
    message: String?,
    historyGeneration: Long? = null,
  ) {
    updateLocalizedErrorText(message?.let(::verbatimText), historyGeneration)
  }

  private fun updateLocalizedErrorText(
    message: NativeText?,
    historyGeneration: Long? = null,
  ) {
    synchronized(gatewayScopeApplyLock) {
      historyLoadErrorGeneration = historyGeneration
      _errorText.value = message
      _errorOffersRefresh.value = isChatMetadataNotice(message)
    }
  }

  // Physical socket ownership precedes logical state authority, as it does at request enqueue.
  private fun <T> publishGatewayState(
    lease: GatewaySession.RequestLease?,
    isCurrent: () -> Boolean = { true },
    action: () -> T,
  ): T? {
    var result: T? = null
    val publish = { synchronized(gatewayScopeApplyLock) { if (isCurrent()) result = action() } }
    if (lease == null) publish() else lease.commitIfCurrent(publish)
    return result
  }

  private data class ManualTitle(
    val owner: ChatComposerOwner,
    val canonicalKey: String,
    val label: String?,
  )

  private data class QueuedRename(
    val gatewayId: String,
    val expected: ManualTitle?,
    val liveIntent: GatewaySession.RequestLease? = null,
    val explicitlyRetried: Boolean = false,
  )

  // Full live session metadata distinguishes an unlabeled session from a cache-only display name.
  private var selectedManualTitle: ManualTitle? = null
  private val queuedRenames = mutableMapOf<String, QueuedRename>()

  private val _outboxItems = MutableStateFlow<List<ChatOutboxItem>>(emptyList())
  val outboxItems: StateFlow<List<ChatOutboxItem>> = _outboxItems.asStateFlow()

  // Flush requests are level-triggered: the owner clears one per pass and rechecks after release.
  private val outboxFlushInFlight = AtomicBoolean(false)
  private val outboxFlushRequested = AtomicBoolean(false)
  private val outboxBranchReconcileInFlight = AtomicBoolean(false)
  private val outboxBranchReconcileRequested = AtomicBoolean(false)
  private val receiptRecheckScheduled = AtomicBoolean(false)
  private val receiptRechecks = AtomicInteger()
  private val outboxBranchReconcileRetryScheduled = AtomicBoolean(false)
  private val queuedOutboxRechecks = ConcurrentHashMap.newKeySet<String>()

  /** Claimed messages with attachments whose request has not been handed to the connection. */
  private val stoppableUploadIdsState = MutableStateFlow<Set<String>>(emptySet())
  internal val stoppableUploadIds: StateFlow<Set<String>> = stoppableUploadIdsState.asStateFlow()

  /** Chats whose next message waits for the reply in progress. */
  private val heldOutboxScopes = mutableSetOf<ChatOutboxScope>()

  // A direct send is journaled as queued for the instant before it is claimed; it never waited.
  private val admittingMessageIdState = MutableStateFlow<String?>(null)
  internal val admittingMessageId: StateFlow<String?> = admittingMessageIdState.asStateFlow()
  private val outboxRecoveryMutex = Mutex()
  private var outboxPublicationRevision = 0L
  private var outboxRecoveryComplete = false
  private val _outboxPresentationRestored = MutableStateFlow(false)
  val outboxPresentationRestored: StateFlow<Boolean> = _outboxPresentationRestored.asStateFlow()

  // Counts idle-history snapshots that lacked proof for an orphaned accepted row; rows park as
  // delivery-unconfirmed on the second sighting so one lagging transcript write is not loss.
  private val unconfirmedSightings = ConcurrentHashMap<String, Int>()

  // Gateway ACKs may return a run id that differs from the row's idempotency key; ownership
  // and in-flight checks must recognize both or reconciliation can park a still-live run.
  // Deliberately in-memory: chat.send uses the client idempotency key as the run id, and
  // after a restart canonical-history proof by "<id>:user" retires rows regardless of the
  // acked id; an ambiguous survivor parks for manual review instead of auto-retrying.
  private val acknowledgedRunIdByRowId = ConcurrentHashMap<String, String>()

  private val outboxRecoveryJob =
    scope.launch {
      // A killed process can lose the local delete after the gateway accepted a command.
      // Keep that delivery ambiguous and user-visible instead of replaying it automatically.
      if (recoverInterruptedOutboxSends()) {
        currentCacheScope()?.let { outboxScope ->
          runCatching { commandOutbox.expireStale(outboxScope.gatewayId, System.currentTimeMillis()) }
        }
      }
      publishOutbox()
    }

  internal fun onOperatorHello(hello: GatewayHelloSummary) {
    synchronized(gatewayScopeApplyLock) {
      historyHello =
        hello.takeIf {
          it.authRole == "operator" && it.authRoleAllowsAdmin == true && "operator.admin" in it.authScopes &&
            !it.recoveryScope.isNullOrBlank() && !it.bootId.isNullOrBlank() && !it.appliedConfigHash.isNullOrBlank()
        }
      if (historyWindow?.disconnectedHello?.let { it != historyHello } == true) clearHistoryWindow()
    }
  }

  /** Clears transient chat state when the operator gateway session disconnects. */
  fun onDisconnected(message: String) {
    sessionMessageSubscription.reset()
    setReactionAccess(ChatReactionAccess())
    retireChatMetadataRefresh()
    retireMainSessionReadiness()
    clearOutboxBranchReconciliation()
    synchronized(gatewayScopeApplyLock) {
      val interrupted = selectedActiveRunPresentationState.value.takeIf { it.count > 0 && !it.stopping }
      val interruptedOwner = currentChatComposerRoutingOwner()
      val interruptedText = streamingAssistantState.value?.text.orEmpty()
      // Each refused reconnect lands here again, after the live reply was cleared. Keep what the first drop saved.
      val alreadySaved = interruptedText.isBlank() && disconnectedReplyState.value?.owner == interruptedOwner
      if (interrupted != null && interruptedOwner != null && !alreadySaved) {
        disconnectedReplyState.value =
          ChatDisconnectedReply(interruptedOwner, interrupted.runId, interruptedText, turnToolCallsById.values.count { it.isComplete })
      }
      clearSessionWindowWake()
      // A reconnect can reach a restarted Gateway with another clock; the next roster page samples it again.
      gatewayClockSample = null
      if (historyWindow?.disconnectedHello == null) {
        val owner = currentHistoryOwner()
        historyWindow =
          historyWindow
            ?.takeIf {
              historyHello != null && it.owner == owner && owner.gatewayScope != null &&
                !owner.sessionKey.contains(":incognito-", ignoreCase = true) && !it.needsDefaults &&
                !it.history.loadedOlder && it.history.newerCursor == null && it.history.deltaCursor != null &&
                it.history.sessionId != null && it.history.sessionId == it.history.sessionInfo?.sessionId &&
                it.liveMessages.isEmpty() && it.history.messages.none { row -> row.privateCommandRedactedContent != null }
            }?.copy(disconnectedHello = historyHello, paging = false, mutex = Mutex())
      }
      historyHello = null
      historyLoadGeneration.incrementAndGet()
      historyPagingMutable.value = ChatHistoryPaging()
      _messages.value = _messages.value.map { it.retiringPrivateCommandDisplay() }
      restoreRunStateOnReconnect = true
      progressCardNeedsRetry = true
      pendingHealthRefresh = null
      _healthOk.value = false
      _defaultModelRef.value = null
    }
    updateErrorText(null)
    clearChatMetadata()
    disableSwarmProgress()
    liveHistoryMarker = null
    synchronized(pendingRuns) {
      disconnectedPendingRunIds.addAll(pendingRuns)
    }
    // History can lag the accepted send. Keep the optimistic echo available for the
    // reconnect snapshot to reconcile instead of dropping the user's message.
    clearPendingRuns(
      clearOptimisticMessages = false,
      preserveDisconnectedOwnership = true,
    )
    clearLiveRunUi()
    _historyLoading.value = false
    _sessionId.value = null
    // Failed connect attempts pass through onGatewayScopeChanging, which empties the published
    // outbox rows; repopulate for the still-selected gateway so queued sends stay visible offline.
    scope.launch { publishOutbox() }
  }

  /** Refreshes the connected gateway while preserving recovery ownership after a disconnect. */
  fun onGatewayConnected() {
    refreshProgressCard()
    refreshQuestions()
    refreshHistoryForRecovery(forceHealth = true)
  }

  /** Creates/adopts the app-owned main session before connected history can load. */
  internal fun onGatewayConnected(mainSession: MainSessionBinding) {
    val requestScope = currentCacheScope()
    if (requestScope == null) {
      onGatewayConnected()
      return
    }
    synchronized(gatewayScopeApplyLock) {
      if (requestScope != currentCacheScope()) return
      desiredMainSessions[requestScope.gatewayId] = mainSession
      publishSessions(_sessions.value)
    }
    val readiness =
      MainSessionReadiness(
        gatewayScope = requestScope,
        binding = mainSession,
        ready = CompletableDeferred(),
      )
    val adoptionJob =
      scope.launch(start = CoroutineStart.LAZY) {
        try {
          val adoptionLock = mainSessionAdoptionLocks.computeIfAbsent(requestScope.gatewayId) { Mutex() }
          adoptionLock.withLock {
            if (desiredMainSessions[requestScope.gatewayId] != mainSession) return@withLock
            try {
              val existingSession = fetchSessionDescription(mainSession.key) { method, params -> requestGatewayForGateway(requestScope.gatewayId, method, params) }
              if (desiredMainSessions[requestScope.gatewayId] != mainSession) return@withLock
              val existingAutoLabel = existingSession.nonBlankString("autoLabel")
              if (existingAutoLabel != mainSession.autoLabel) {
                // Automatic display metadata atomically upserts the operator.write-scoped row,
                // avoiding the concurrent-session identity race in sessions.create.
                val patchParams =
                  buildJsonObject {
                    put("key", JsonPrimitive(mainSession.key))
                    put("autoLabel", JsonPrimitive(mainSession.autoLabel))
                  }
                requestGatewayBound(requestScope.gatewayId, "sessions.patch", patchParams.toString())
              }
            } catch (err: CancellationException) {
              throw err
            } catch (_: Throwable) {
              // History remains usable under the already-bound key when adoption cannot be verified.
              // Older gateways may reject autoLabel; label must remain reserved for manual renames.
            }
          }
        } finally {
          readiness.ready.complete(Unit)
        }
        // A superseded connect owns the next refresh and must not inherit this response.
        if (
          synchronized(mainSessionReadinessLock) { mainSessionReadiness === readiness } &&
          requestScope == currentCacheScope() &&
          desiredMainSessions[requestScope.gatewayId] == mainSession
        ) {
          onGatewayConnected()
        }
      }
    readiness.job = adoptionJob
    val supersededReadiness =
      synchronized(mainSessionReadinessLock) {
        val current = mainSessionReadiness
        mainSessionReadiness = readiness
        current
      }
    supersededReadiness?.job?.cancel()
    supersededReadiness?.ready?.complete(Unit)
    adoptionJob.start()
  }

  /** Invalidates and clears gateway-bound UI state before a target switch can race old responses. */
  fun onGatewayScopeChanging(retireRunState: Boolean = false) {
    sessionMessageSubscription.reset()
    setReactionAccess(ChatReactionAccess())
    val retiredSettings =
      synchronized(gatewayScopeApplyLock) { retireSessionSettingsLanes { _, _ -> true } }
    retiredSettings.forEach { it.complete(false) }
    retireChatMetadataRefresh()
    retireMainSessionReadiness()
    disableSwarmProgress()
    synchronized(gatewayScopeApplyLock) {
      if (retireRunState) {
        restoreRunStateOnReconnect = false
        disconnectedReplyState.value = null
        clearPendingRuns()
        clearLiveRunUi()
      }
      historyHello = null
      outboxPublicationRevision += 1
      _outboxItems.value = emptyList()
      _outboxPresentationRestored.value = false
      appliedMainSessionKey = "main"
      beginHistoryLoad(
        key = "main",
        ownerAgentId = null,
        markLoading = false,
        refreshHealth = false,
      )
      clearProgressCard()
      liveHistoryMarker = null
      publishSessions(emptyList())
      sessionGroupCatalogSequence.incrementAndGet()
      sessionGroupCatalogMutable.value = SessionGroupCatalogSnapshot()
      publishRunPresentation()
      clearQuestions()
      applyThinkingMetadata(null)
      sessionsListArchived = false
      sessionsListLimit = null
      clearSessionRosterPaging()
      unreadPatchSessionKey = null
      unreadActivationObserved = false
      unreadActivationMarkedUnreadAt = null
      unreadPatchRequested = false
      clearChatMetadata()
      lastHealthPollAtMs = null
      clearOutboxBranchReconciliation()
      _sessionBranches.value = emptyList()
      _sessionBranchesLoading.value = false
      sessionBranchesRefreshGeneration.incrementAndGet()
      sessionBranchSwitchGeneration.incrementAndGet()
      sessionBranchSwitchClaimed.set(false)
      _sessionBranchSwitching.value = false
    }
  }

  private fun retireMainSessionReadiness() {
    val staleReadiness =
      synchronized(mainSessionReadinessLock) {
        val current = mainSessionReadiness
        mainSessionReadiness = null
        current
      }
    staleReadiness?.job?.cancel()
    staleReadiness?.ready?.complete(Unit)
  }

  private fun clearOutboxBranchReconciliation() {
    reconciledOutboxSessionIds.clear()
    ambiguousMutationReconciliationStates.clear()
    synchronized(outboxSessionMutationEventLock) {
      activeOutboxSessionMutations.clear()
      deferredOutboxSessionMutationEvents.clear()
    }
  }

  /** Restores the selected gateway's local state without waiting for transport availability. */
  suspend fun restoreSelectedGatewayOfflineState() {
    val cacheReady = CompletableDeferred<Unit>()
    refreshCommands()
    refreshHistoryForRecovery(forceHealth = true, cacheReady = cacheReady)
    // Only local hydration gates the handoff. Never await live history or network health here.
    cacheReady.await()
    publishOutbox()
  }

  /** Serializes an owner-provided cross-store purge with every chat cache/outbox mutation. */
  internal suspend fun clearGatewayCache(
    gatewayId: String,
    clearStores: suspend (String) -> Unit,
  ) {
    val gateway = gatewayId.trim().takeIf { it.isNotEmpty() } ?: return
    synchronized(gatewayScopeApplyLock) {
      lastSelectedChatSessionByOwner.keys.removeAll { it.gatewayStableId == gateway }
      if (selectedManualTitle?.owner?.gatewayStableId == gateway) selectedManualTitle = null
      queuedRenames.entries.removeAll { it.value.gatewayId == gateway }
    }
    synchronized(defaultAgentPersistenceRevisions) {
      defaultAgentPersistenceRevisions[gateway] = (defaultAgentPersistenceRevisions[gateway] ?: 0L) + 1L
    }
    if (lastVerifiedDefaultAgentGatewayId == gateway) {
      lastVerifiedDefaultAgentId = null
      lastVerifiedDefaultAgentGatewayId = null
      composerDefaultAgentOwnerMutable.value = null
    }
    // Serialize after invalidating the revision. An already-running save finishes first and is
    // deleted here; queued old-owner saves then fail their revision check after this unlocks.
    defaultAgentPersistenceMutex.withLock {
      cacheMutationMutex.withLock {
        clearStores(gateway)
      }
    }
  }

  /** Hydrates the live selection; a remounted screen must not reselect its captured previous chat. */
  fun loadCurrent(mainSessionKey: String) {
    synchronized(gatewayScopeApplyLock) {
      val key = _sessionKey.value.takeUnless { it.isBlank() || it == "main" } ?: mainSessionKey
      load(key, _sessionOwnerAgentId.value)
    }
  }

  /** Loads a chat session, normalizing "main" to the current gateway-provided main session key. */
  fun load(
    sessionKey: String,
    ownerAgentId: String? = null,
  ) {
    val key = normalizeRequestedSessionKey(sessionKey)
    val owner = normalizeSessionSelectionOwner(key, ownerAgentId)
    if (key == _sessionKey.value && owner == _sessionOwnerAgentId.value) {
      if (hasCurrentHistorySnapshot(key) && _healthOk.value) return
      refreshHistoryForRecovery(forceHealth = true)
      return
    }
    val generation = beginHistoryLoad(key, ownerAgentId = owner)
    bootstrap(sessionKey = key, generation = generation)
  }

  /** Rebinds chat to a new canonical main session key after gateway hello/agent changes. */
  fun applyMainSessionKey(mainSessionKey: String) {
    bindMainSessionKey(mainSessionKey, loadHistory = true)
  }

  /** Rebinds without loading; the connected lifecycle creates/adopts the session first. */
  internal fun prepareMainSessionKey(mainSessionKey: String) {
    bindMainSessionKey(mainSessionKey, loadHistory = false)
  }

  /** Selects a newly chosen agent's main session without racing history ahead of adoption. */
  internal fun prepareAndSelectMainSessionKey(mainSessionKey: String) {
    val selectedKey = mainSessionKey.trim()
    if (selectedKey.isEmpty()) return
    prepareSessionSelection(selectedKey)
    bindMainSessionKey(mainSessionKey, loadHistory = false)
    val key = normalizeRequestedSessionKey(mainSessionKey)
    if (_sessionKey.value != key || _sessionOwnerAgentId.value != resolveAgentIdFromMainSessionKey(key)) {
      beginHistoryLoad(
        key,
        ownerAgentId = resolveAgentIdFromMainSessionKey(key),
        refreshHealth = false,
      )
    }
  }

  /** Clears and reloads an unscoped chat when the gateway's routing owner changes. */
  internal fun onDefaultAgentChanged(agentId: String?) {
    // A disconnect makes routing temporarily unknown; retain the last verified owner's
    // offline projection until hello proves that ownership actually changed.
    val verifiedAgentId = agentId ?: return
    val previousAgentId = lastVerifiedDefaultAgentId
    lastVerifiedDefaultAgentId = verifiedAgentId
    val verifiedGatewayId = currentCacheScope()?.gatewayId
    lastVerifiedDefaultAgentGatewayId = verifiedGatewayId
    composerDefaultAgentOwnerMutable.value =
      verifiedGatewayId?.let { gatewayId -> GatewayDefaultAgentOwner(gatewayId, verifiedAgentId) }
    if (verifiedGatewayId != null) {
      val persistenceRevision =
        synchronized(defaultAgentPersistenceRevisions) {
          val next = (defaultAgentPersistenceRevisions[verifiedGatewayId] ?: 0L) + 1L
          defaultAgentPersistenceRevisions[verifiedGatewayId] = next
          next
        }
      // The live default is the only authoritative owner for unscoped keys. Persist it so an
      // offline process restart can reopen the same owner's cache without guessing.
      scope.launch {
        defaultAgentPersistenceMutex.withLock {
          val isLatest =
            synchronized(defaultAgentPersistenceRevisions) {
              defaultAgentPersistenceRevisions[verifiedGatewayId] == persistenceRevision
            }
          if (isLatest) {
            runCatching { transcriptCache?.saveLastDefaultAgentId(verifiedGatewayId, verifiedAgentId) }
          }
        }
      }
    }
    val key = normalizeRequestedSessionKey(_sessionKey.value)
    if (resolveAgentIdFromMainSessionKey(key) != null) return
    if (_sessionOwnerAgentId.value != null) return
    if (previousAgentId == verifiedAgentId) return
    // Session titles and model metadata are scoped to the default agent even when the visible
    // session alias stays unchanged. Empty first so offline bootstrap cannot reuse the old owner.
    publishSessions(emptyList())
    sessionsListArchived = false
    sessionsListLimit = null
    clearSessionRosterPaging()
    val generation = beginHistoryLoad(key, ownerAgentId = null)
    bootstrap(sessionKey = key, generation = generation)
  }

  private fun bindMainSessionKey(
    mainSessionKey: String,
    loadHistory: Boolean,
  ) {
    val trimmed = mainSessionKey.trim()
    if (trimmed.isEmpty()) return
    val currentKey = normalizeRequestedSessionKey(_sessionKey.value)
    val nextKey = if (currentKey == appliedMainSessionKey) trimmed else currentKey
    appliedMainSessionKey = trimmed
    if (_sessionKey.value == nextKey) return
    val generation =
      beginHistoryLoad(
        nextKey,
        ownerAgentId = resolveAgentIdFromMainSessionKey(nextKey),
        refreshHealth = loadHistory,
      )
    if (!loadHistory) return
    bootstrap(sessionKey = nextKey, generation = generation)
  }

  /** Refreshes chat history, sessions, and model choices without clearing optimistic messages first. */
  fun refresh(retryModelDiscovery: Boolean = true) {
    syncSessionReactions(force = true)
    synchronized(gatewayScopeApplyLock) {
      if (!isChatMetadataNotice(_errorText.value)) updateErrorText(null)
      clearSideAnswers()
    }
    refreshChatMetadata(if (retryModelDiscovery) ChatMetadataRefreshReason.Retry else ChatMetadataRefreshReason.Invalidation)
    refreshHistoryForRecovery(forceHealth = true)
  }

  fun refreshSessions(
    limit: Int? = null,
    archived: Boolean = false,
  ) {
    scope.launch { fetchSessionsForCurrentWindow(limit, archived) }
  }

  internal suspend fun loadMoreSessions(): Boolean =
    sessionRosterLoadMutex.withLock {
      val offset = sessionRosterNextOffset ?: return false
      if (sessionsListArchived || !sessionRosterHasMoreMutable.value) return false
      val owner = currentCacheScope()
      val ownerAgentId = resolveAgentIdForSessionKey(_sessionKey.value)
      sessionRosterLoadingMoreMutable.value = true
      sessionRosterLoadFailedMutable.value = false
      try {
        val loaded = fetchSessions(sessionsListLimit ?: SIDEBAR_SESSION_ROSTER_LIMIT, offset = offset, append = true)
        if (owner == currentCacheScope() && ownerAgentId == resolveAgentIdForSessionKey(_sessionKey.value)) {
          sessionRosterLoadFailedMutable.value = !loaded
        }
        loaded
      } finally {
        if (owner == currentCacheScope()) sessionRosterLoadingMoreMutable.value = false
      }
    }

  /** Captures the selected Gateway and agent so a late result can't reach the next selection. */
  internal fun captureCurrentAgent(): () -> Boolean {
    val gatewayScope = currentCacheScope()
    val agentId = resolveAgentIdForSessionKey(_sessionKey.value)
    return { gatewayScope == currentCacheScope() && agentId == resolveAgentIdForSessionKey(_sessionKey.value) }
  }

  internal suspend fun patchSession(
    request: ChatSessionPatch,
    onRejected: (ErrorShape) -> Unit = {},
  ): Boolean =
    with(request) {
      val sessionKey = key.trim().takeIf { it.isNotEmpty() } ?: return@with false
      val requestCacheScope = currentCacheScope()
      val ownsCurrentAgent = captureCurrentAgent()
      val capturedOwnerAgentId =
        normalizeSessionSelectionOwner(sessionKey, ownerAgentId)
          ?: if (sessionKey == _sessionKey.value) resolveAgentIdForSessionKey(sessionKey) else null
      val patch =
        buildJsonObject {
          listOf(
            "label" to if (clearLabel) JsonNull else label?.let(::JsonPrimitive),
            "category" to if (clearCategory) JsonNull else category?.let(::JsonPrimitive),
            // The menu chooses handset time; the Gateway compares its own clock.
            "snoozedUntil" to
              if (clearSnooze) {
                JsonNull
              } else {
                snoozedUntil?.let { JsonPrimitive(it - (gatewayClockSample?.takeIf { sample -> sample.first == requestCacheScope }?.second ?: 0L)) }
              },
            "color" to if (clearColor) JsonNull else color?.let(::JsonPrimitive),
          ).forEach { (key, value) ->
            if (value != null) put(key, value)
          }
          if (sidebarRoot != null) put("sidebarRoot", JsonPrimitive(sidebarRoot))
          if (pinned != null) put("pinned", JsonPrimitive(pinned))
          if (archived != null) put("archived", JsonPrimitive(archived))
          if (unread != null) put("unread", JsonPrimitive(unread))
        }
      if (patch.isEmpty()) return@with false
      if (pinned != null && patch.size != 1) {
        updateErrorText("Change personal pins separately from shared session settings.")
        return@with false
      }
      val lifecycleSessionId = expectedSessionId?.trim()?.takeIf { it.isNotEmpty() }
      if ((archived != null || sidebarRoot != null || snoozedUntil != null || clearSnooze) && lifecycleSessionId == null) {
        updateErrorText("Session lifecycle action requires a durable session identity.")
        return@with false
      }
      try {
        val params =
          buildJsonObject {
            put("key", JsonPrimitive(sessionKey))
            capturedOwnerAgentId?.let { put("agentId", JsonPrimitive(it)) }
            lifecycleSessionId?.let { put("expectedSessionId", JsonPrimitive(it)) }
            val expectedSidebarParent =
              expectedSidebarParentKey?.let(::JsonPrimitive)
                ?: expectedSidebarParentHiddenAt?.let { buildJsonObject { put("hiddenAt", JsonPrimitive(it)) } }
            if (expectedSidebarParent != null) put("expectedSidebarParentKey", expectedSidebarParent)
            if (expectedSidebarParent != null || expectedCategory != null) {
              put("expectedCategory", expectedCategory?.let(::JsonPrimitive) ?: JsonNull)
            }
            patch.forEach { (key, value) -> put(key, value) }
            if (unreadExpectation != null) {
              val marker = unreadExpectation.markedUnreadAt
              put("expectedMarkedUnreadAt", marker?.let(::JsonPrimitive) ?: JsonNull)
            }
          }
        if (archived == true) {
          val defaultAgentRevision = currentDefaultAgentRevision().takeIf { activeSessionTracksDefaultAgent(sessionKey) }
          val rememberedOwner = capturedOwnerAgentId?.let { ChatAgentSessionSelectionOwner(requestCacheScope?.gatewayId, it) }
          val (selection, remembered) =
            synchronized(gatewayScopeApplyLock) {
              val active =
                currentSessionActionSnapshot(sessionKey)?.takeIf {
                  it.gatewayScope == requestCacheScope &&
                    it.ownerAgentId == capturedOwnerAgentId?.lowercase() &&
                    _sessionId.value == lifecycleSessionId
                }
              val remembered =
                rememberedOwner
                  ?.let { lastSelectedChatSessionByOwner[it] }
                  ?.takeIf { it.key == sessionKey && (it.observedSessionId == null || it.observedSessionId == lifecycleSessionId) }
              active to remembered
            }
          val lease = captureRequestLease(requestCacheScope) ?: throw GatewayRequestNotEnqueued("not connected")
          lease.request("sessions.patch", params.toString(), 10 * 60_000L)
          publishGatewayState(lease) {
            // ACK retirement belongs to the captured choice, even after an agent switch.
            // A newer explicit choice or a history-observed successor keeps its intent.
            if (
              requestCacheScope == currentCacheScope() &&
              rememberedOwner != null && remembered != null &&
              (remembered.observedSessionId == null || remembered.observedSessionId == lifecycleSessionId)
            ) {
              lastSelectedChatSessionByOwner.remove(rememberedOwner, remembered)
            }
            // Same-key history and default-owner changes need not move selection generation.
            // Only the selection captured at entry may navigate after the archive completes.
            if (
              selection != null &&
              isCurrentSessionAction(selection) &&
              _sessionId.value == lifecycleSessionId &&
              (defaultAgentRevision == null || defaultAgentRevision == currentDefaultAgentRevision())
            ) {
              fallBackFromRetiredActiveSession(sessionKey)
            }
          }
        } else if (pinned != null) {
          val lease = captureRequestLease(requestCacheScope) ?: throw GatewayRequestNotEnqueued("not connected")
          if (!lease.supportsCapability(PERSONAL_SESSION_PINS_CAPABILITY)) {
            updateErrorText("Update the Gateway to change personal session pins.")
            return@with false
          }
          val pushBefore = personalPinPushRead
          lease.request("sessions.patch", params.toString())
          // The Gateway pushes users.prefs.changed before this ack. Reuse that read; read again only if it failed.
          val pushRead = personalPinPushRead
          if (pushRead != null && pushRead !== pushBefore && !pushRead.isCancelled && pushRead.await()) return@with true
        } else {
          try {
            requestGateway("sessions.patch", params.toString())
          } catch (err: GatewayRequestRejected) {
            // Gateways that cannot group a filed chat in place need it moved to the top level; the expected placement still applies.
            val groupsFiledChat = category != null && lifecycleSessionId != null && "expectedSidebarParentKey" in params && expectedCategory == null
            val needsTopLevel = groupsFiledChat && sidebarRoot == null && err.gatewayError.message.startsWith("Chat placement changed.")
            if (!needsTopLevel || requestCacheScope != currentCacheScope()) throw err
            requestGateway("sessions.patch", JsonObject(params + ("sidebarRoot" to JsonPrimitive(true))).toString())
          }
        }
        fetchSessionsForCurrentWindow()
        true
      } catch (err: Throwable) {
        (err as? GatewayRequestRejected)?.let { onRejected(it.gatewayError) }
        synchronized(gatewayScopeApplyLock) { if (ownsCurrentAgent()) updateErrorText(err.message) }
        false
      }
    }

  /** Renames a session group everywhere: every member session moves to the new category. */
  suspend fun renameSessionGroup(
    from: String,
    to: String,
    expectedGatewayId: String?,
  ) {
    val fromName = from.trim().takeIf { it.isNotEmpty() } ?: return
    val toName = to.trim().takeIf { it.isNotEmpty() } ?: return
    patchSessionGroupMembers(group = fromName, category = toName, expectedGatewayId = expectedGatewayId)
  }

  /** Deletes a session group: member sessions are kept and move back to Ungrouped. */
  suspend fun dissolveSessionGroup(
    group: String,
    expectedGatewayId: String?,
  ) {
    val groupName = group.trim().takeIf { it.isNotEmpty() } ?: return
    patchSessionGroupMembers(group = groupName, category = null, expectedGatewayId = expectedGatewayId)
  }

  private suspend fun patchSessionGroupMembers(
    group: String,
    category: String?,
    expectedGatewayId: String?,
  ) {
    val gatewayScope = currentCacheScope()
    if (gatewayScope?.gatewayId != expectedGatewayId) return
    val ownerAgentId = resolveAgentIdForSessionKey(_sessionKey.value) ?: return
    val lease = captureRequestLease(gatewayScope)

    fun ownsCurrentAgent(): Boolean = gatewayScope == currentCacheScope() && ownerAgentId == resolveAgentIdForSessionKey(_sessionKey.value)

    fun reportError(error: Throwable) {
      publishGatewayState(lease, ::ownsCurrentAgent) { updateErrorText(error.message) }
    }

    runCatchingCancellable {
      val connection = lease ?: throw GatewayRequestNotEnqueued("not connected")
      var firstError: Throwable? = null
      for (member in listSessionGroupMembers(group, ownerAgentId, connection)) {
        runCatchingCancellable {
          val params =
            buildJsonObject {
              put("key", JsonPrimitive(member.key))
              put("agentId", JsonPrimitive(ownerAgentId))
              put("category", category?.let(::JsonPrimitive) ?: JsonNull)
            }
          connection.request("sessions.patch", params.toString())
        }.onFailure { err ->
          // Best-effort: one failed member patch must not strand the rest of the group.
          if (firstError == null) firstError = err
        }
      }
      firstError?.let(::reportError)
      if (connection.isCurrent() && synchronized(gatewayScopeApplyLock) { ownsCurrentAgent() }) {
        fetchSessionsForCurrentWindow()
      }
    }.onFailure(::reportError)
  }

  /**
   * Enumerates every session assigned to the group. The UI session list is windowed
   * (limited, archived either-or), so group mutations must not derive membership from
   * it. An absent limit is capped at 100 rows server-side, so both queries send an
   * explicit high bound; sessions.list filters archived rows either-or, hence two calls.
   */
  private suspend fun listSessionGroupMembers(
    group: String,
    ownerAgentId: String,
    lease: GatewaySession.RequestLease,
  ): List<ChatSessionEntry> {
    val members = LinkedHashMap<String, ChatSessionEntry>()
    for (archived in listOf(false, true)) {
      val params = sessionListParams(ownerAgentId, GROUP_MEMBER_FETCH_LIMIT, archived)
      val rows = parseSessions(lease.request("sessions.list", params.toString())).sessions
      for (row in rows) {
        if (row.category?.trim() == group && !members.containsKey(row.key)) members[row.key] = row
      }
    }
    return members.values.toList()
  }

  internal suspend fun deleteSession(
    key: String,
    ownerAgentId: String? = null,
  ): ChatSessionDeletion? {
    val sessionKey = key.trim().takeIf { it.isNotEmpty() } ?: return null
    val capturedOwnerAgentId = normalizeSessionSelectionOwner(sessionKey, ownerAgentId) ?: return null
    val requestCacheScope = currentCacheScope()
    val requestMainSessionKey = appliedMainSessionKey
    val deleted =
      try {
        val params =
          buildJsonObject {
            put("key", JsonPrimitive(sessionKey))
            put("agentId", JsonPrimitive(capturedOwnerAgentId))
            put("deleteTranscript", JsonPrimitive(true))
            // archive-then-delete: the bounded operator session lacks admin, and
            // the gateway grants write-scope deletes only for archived sessions.
            put("archivedOnly", JsonPrimitive(true))
          }
        requestGatewayJson(requestCacheScope?.gatewayId, "sessions.delete", params)
          .asObjectOrNull()
          ?.get("deleted")
          .asBooleanOrNull() == true
      } catch (err: Throwable) {
        updateErrorText(err.message)
        return null
      }
    try {
      if (deleted) {
        removeSessionEntry(sessionKey, ownerAgentId = capturedOwnerAgentId, cacheScope = requestCacheScope)
      }
      fetchSessionsForCurrentWindow()
    } catch (err: Throwable) {
      updateErrorText(err.message)
    }
    return if (deleted) {
      ChatSessionDeletion(
        gatewayId = requestCacheScope?.gatewayId,
        agentId = capturedOwnerAgentId,
        sessionKey = sessionKey,
        mainSessionKey = requestMainSessionKey,
      )
    } else {
      null
    }
  }

  // Archiving or deleting the open chat must not leave the app focused on a
  // retired session; fall back to the gateway main session like web and iOS do.
  private fun fallBackFromRetiredActiveSession(retiredKey: String) {
    if (retiredKey != _sessionKey.value) return
    switchSession("main", rememberSelection = false)
  }

  /** The open chat, once its saved history can start a side chat. */
  internal fun sideChatSource(): SessionActionSnapshot? =
    synchronized(gatewayScopeApplyLock) {
      currentSessionActionSnapshot(_sessionKey.value)?.takeIf {
        it.gatewayScope != null && it.sessionKey != "main" && !_sessionId.value.isNullOrBlank() && _messages.value.isNotEmpty() &&
          hasCurrentHistorySnapshot(it.sessionKey) && !_sessionBranchSwitching.value && !isSessionModelSelectionLocked(sessionSettingsKey(it.sessionKey))
      }
    }

  internal suspend fun forkSideChat(source: SessionActionSnapshot): String? =
    forkSession(
      parentKey = source.sessionKey,
      ownerAgentId = source.ownerAgentId,
      fromLastCompleted = selectedActiveRunPresentationState.value.count > 0 || _pendingRunCount.value > 0,
      sideChat = true,
    )

  suspend fun forkSession(
    parentKey: String,
    ownerAgentId: String? = null,
    fromLastCompleted: Boolean = false,
    sideChat: Boolean = false,
  ): String? {
    val sessionKey = parentKey.trim().takeIf { it.isNotEmpty() } ?: return null
    val requestCacheScope = currentCacheScope()
    val capturedOwnerAgentId =
      normalizeSessionSelectionOwner(sessionKey, ownerAgentId)
        ?: if (sessionKey == _sessionKey.value) resolveAgentIdForSessionKey(sessionKey) else null
    return try {
      val params =
        buildJsonObject {
          put("parentSessionKey", JsonPrimitive(sessionKey))
          put("fork", JsonPrimitive(true))
          if (fromLastCompleted) put("forkFrom", JsonPrimitive("last-completed"))
          if (sideChat) put("surface", JsonPrimitive("side-chat"))
          // Keep the fork under the selected row's captured agent; omitting agentId can
          // create the child under a newer gateway default for unscoped parent keys.
          capturedOwnerAgentId?.let { put("agentId", JsonPrimitive(it)) }
        }
      val lease = captureRequestLease(requestCacheScope) ?: throw GatewayRequestNotEnqueued("not connected")
      val createdKey = parseCreatedSessionKey(json, requestSessionCreate(requestCacheScope, params, lease))
      if (sideChat) refreshSessionsForCurrentWindow() else fetchSessionsForCurrentWindow(archived = false)
      createdKey
    } catch (err: Throwable) {
      updateErrorText(err.message)
      null
    }
  }

  internal data class SessionActionSnapshot(
    val gatewayScope: ChatCacheScope?,
    val sessionKey: String,
    val ownerAgentId: String,
    val selectionGeneration: Long,
  )

  private data class PublishedHistoryBranch(
    val snapshot: SessionActionSnapshot,
    val generation: Long,
    val state: ChatOutboxBranchState,
  )

  private data class ReconciledOutboxBranchScope(
    val gatewayScope: ChatCacheScope,
    val branchScope: ChatOutboxScope,
  )

  private data class ActiveOutboxSessionMutation(
    val lease: ChatOutboxMutationLease,
    val expectedEventReason: String?,
  )

  private enum class BranchRefreshPurpose {
    ReadOnly,
    Reconcile,
    FinalizeMutation,
  }

  suspend fun rewindSessionAtEntryResult(
    sessionKey: String,
    entryId: String,
  ): SessionRewindResult? {
    val entry = entryId.trim().takeIf { it.isNotEmpty() } ?: return null
    val snapshot = currentSessionActionSnapshot(sessionKey) ?: return null
    if (!canPerformMessageSessionAction(snapshot)) return null
    val mutationLease = beginOutboxSessionMutation(snapshot, expectedEventReason = "rewind") ?: return null
    if (!isCurrentSessionAction(snapshot)) {
      cancelOutboxSessionMutation(snapshot, mutationLease)
      return null
    }
    val actionHistoryGeneration = historyLoadGeneration.incrementAndGet()
    return runOutboxSessionMutation(snapshot, mutationLease) {
      val params =
        sessionRequestParams(snapshot.sessionKey, snapshot.ownerAgentId) {
          put("entryId", JsonPrimitive(entry))
        }
      val root = requestGatewayJson(snapshot.gatewayScope?.gatewayId, "sessions.rewind", params).asObjectOrNull()
      if (!isCurrentSessionAction(snapshot)) {
        recoverOutboxAfterSessionMutationRefreshFailure(snapshot, mutationLease)
        return@runOutboxSessionMutation null
      }
      val editorText = root?.get("editorText").asStringOrNull()
      val historyApplied = refreshHistoryForSessionAction(snapshot, actionHistoryGeneration, branchChanged = true)
      val branchApplied =
        historyApplied != null &&
          refreshSessionBranches(
            snapshot,
            previousState = null,
            purpose = BranchRefreshPurpose.FinalizeMutation,
            mutationLease = mutationLease,
          )
      if (!branchApplied) recoverOutboxAfterSessionMutationRefreshFailure(snapshot, mutationLease)
      SessionRewindResult(
        editorText = editorText,
        editorAttachments = parseSessionEditorAttachments(root?.get("editorAttachments")),
      )
    }
  }

  /** Clears the history of the open chat after the Gateway accepts it. The session, workspace and other chats stay. */
  suspend fun resetSessionHistory(
    sessionKey: String,
    expectedSessionId: String,
  ): Boolean {
    val snapshot = currentSessionActionSnapshot(sessionKey) ?: return false
    if (!canPerformMessageSessionAction(snapshot)) return false
    val mutationLease = beginOutboxSessionMutation(snapshot, expectedEventReason = null) ?: return false
    if (!isCurrentSessionAction(snapshot)) {
      cancelOutboxSessionMutation(snapshot, mutationLease)
      return false
    }
    return runOutboxSessionMutation(snapshot, mutationLease) {
      val params =
        buildJsonObject {
          put("key", JsonPrimitive(snapshot.sessionKey))
          put("agentId", JsonPrimitive(snapshot.ownerAgentId))
          put("reason", JsonPrimitive("reset"))
          put("expectedSessionId", JsonPrimitive(expectedSessionId))
        }
      requestGatewayBound(snapshot.gatewayScope?.gatewayId, "sessions.reset", params.toString())
      // The old history must not come back from the offline copy, even if the reload below fails.
      snapshot.gatewayScope?.let { scope ->
        cacheMutationMutex.withLock {
          transcriptCache?.let { cache -> runCatchingCancellable { cache.deleteSession(scope.gatewayId, snapshot.ownerAgentId, snapshot.sessionKey) } }
        }
      }
      synchronized(gatewayScopeApplyLock) {
        if (isCurrentSessionAction(snapshot)) {
          clearHistoryWindow()
          clearSideAnswers()
          clearSessionReactions()
          _messages.value = emptyList()
          _messagesFromCache.value = false
        }
      }
      val historyApplied = refreshHistoryForSessionAction(snapshot, historyLoadGeneration.incrementAndGet(), branchChanged = true)
      val branchApplied =
        historyApplied != null &&
          refreshSessionBranches(
            snapshot,
            previousState = null,
            purpose = BranchRefreshPurpose.FinalizeMutation,
            mutationLease = mutationLease,
          )
      if (!branchApplied) recoverOutboxAfterSessionMutationRefreshFailure(snapshot, mutationLease)
      refreshSessionsForCurrentWindow()
      true
    } == true
  }

  /** Forks the current transcript at one canonical history entry. */
  suspend fun forkSessionAtEntry(
    sessionKey: String,
    entryId: String,
  ): SessionForkResult? {
    val entry = entryId.trim().takeIf { it.isNotEmpty() } ?: return null
    val snapshot = currentSessionActionSnapshot(sessionKey) ?: return null
    if (!canPerformMessageSessionAction(snapshot)) return null
    val mutationLease = beginOutboxSessionMutation(snapshot, expectedEventReason = null) ?: return null
    if (!isCurrentSessionAction(snapshot)) {
      cancelOutboxSessionMutation(snapshot, mutationLease)
      return null
    }
    return runOutboxSessionMutation(snapshot, mutationLease, mutatesBranch = false) {
      val params =
        sessionRequestParams(snapshot.sessionKey, snapshot.ownerAgentId) {
          put("entryId", JsonPrimitive(entry))
        }
      val root = requestGatewayJson(snapshot.gatewayScope?.gatewayId, "sessions.fork", params).asObjectOrNull()
      // Fork leaves the source branch unchanged; its durable lease is only an entry gate.
      cancelOutboxSessionMutation(snapshot, mutationLease)
      val createdKey = root.nonBlankString("sessionKey") ?: return@runOutboxSessionMutation null
      if (snapshot.gatewayScope != currentCacheScope()) return@runOutboxSessionMutation null
      if (!isCurrentSessionAction(snapshot)) refreshSessionsForCurrentWindow()
      SessionForkResult(
        sessionKey = createdKey,
        editorText = root?.get("editorText").asStringOrNull(),
        editorAttachments = parseSessionEditorAttachments(root?.get("editorAttachments")),
      )
    }
  }

  /** Atomically parks superseded outbox ownership before applying a branch switch. */
  suspend fun switchSessionBranch(
    sessionKey: String,
    leafEntryId: String,
  ): Boolean {
    val leaf = leafEntryId.trim().takeIf { it.isNotEmpty() } ?: return false
    val snapshot = currentSessionActionSnapshot(sessionKey) ?: return false
    if (!canPerformMessageSessionAction(snapshot, blockFailedOutbox = true)) return false
    if (_sessionBranches.value.any { it.leafEntryId == leaf && it.active }) return false
    if (!sessionBranchSwitchClaimed.compareAndSet(false, true)) return false
    val switchGeneration = sessionBranchSwitchGeneration.incrementAndGet()
    _sessionBranchSwitching.value = true
    val mutationLease = beginOutboxSessionMutation(snapshot, expectedEventReason = "branch-switch")
    if (mutationLease == null) {
      if (switchGeneration == sessionBranchSwitchGeneration.get()) {
        sessionBranchSwitchClaimed.set(false)
        _sessionBranchSwitching.value = false
      }
      return false
    }
    if (!isCurrentBranchSwitch(snapshot, switchGeneration)) {
      cancelOutboxSessionMutation(snapshot, mutationLease)
      return false
    }
    val actionHistoryGeneration = historyLoadGeneration.incrementAndGet()
    return runOutboxSessionMutation(snapshot, mutationLease, switchGeneration = switchGeneration) {
      val params =
        sessionRequestParams(snapshot.sessionKey, snapshot.ownerAgentId) {
          put("leafEntryId", JsonPrimitive(leaf))
        }
      requestGatewayBound(snapshot.gatewayScope?.gatewayId, "sessions.branches.switch", params.toString())
      val branchConfirmed = confirmOutboxBranchChange(snapshot, leaf, mutationLease)
      if (!isCurrentBranchSwitch(snapshot, switchGeneration)) return@runOutboxSessionMutation false
      val historyApplied = refreshHistoryForSessionAction(snapshot, actionHistoryGeneration, branchChanged = true)
      val branchesApplied =
        historyApplied?.let { refreshSessionBranches(snapshot, it.branchState, BranchRefreshPurpose.ReadOnly) } == true
      if (!branchConfirmed || historyApplied == null) recoverOutboxAfterSessionMutationRefreshFailure(snapshot, mutationLease)
      branchConfirmed && branchesApplied
    } ?: false
  }

  suspend fun refreshSessionBranches(): Boolean {
    val snapshot = currentSessionActionSnapshot(_sessionKey.value) ?: return false
    val previousState = branchState(snapshot)
    val purpose =
      if (previousState?.needsReconciliation == true) {
        BranchRefreshPurpose.Reconcile
      } else {
        BranchRefreshPurpose.ReadOnly
      }
    return refreshSessionBranches(snapshot, previousState = previousState, purpose = purpose)
  }

  private fun currentSessionActionSnapshot(requestedSessionKey: String): SessionActionSnapshot? {
    val key = normalizeRequestedSessionKey(requestedSessionKey)
    if (key != _sessionKey.value) return null
    val owner = resolveAgentIdForSessionKey(key)?.trim()?.lowercase()?.takeIf { it.isNotEmpty() } ?: return null
    return SessionActionSnapshot(
      gatewayScope = currentCacheScope(),
      sessionKey = key,
      ownerAgentId = owner,
      selectionGeneration = chatSelectionGeneration.value,
    )
  }

  internal fun isCurrentSessionAction(snapshot: SessionActionSnapshot): Boolean =
    snapshot.gatewayScope == currentCacheScope() &&
      snapshot.sessionKey == _sessionKey.value &&
      snapshot.ownerAgentId == resolveAgentIdForSessionKey(_sessionKey.value)?.trim()?.lowercase() &&
      snapshot.selectionGeneration == chatSelectionGeneration.value

  internal fun prepareFullMessageRead(
    owner: ChatComposerOwner,
    selectionGeneration: Long,
    catalogRevision: Long,
    message: ChatMessage,
  ): FullMessageRead? {
    val snapshot =
      synchronized(gatewayScopeApplyLock) {
        currentSessionActionSnapshot(owner.sessionKey)?.takeIf {
          it.selectionGeneration == selectionGeneration &&
            isCurrentFullMessage(it, owner, catalogRevision, message)
        }
      } ?: return null
    // Capture outside the logical lock: hello publishes physical -> logical -> catalog.
    val lease = captureRequestLease(snapshot.gatewayScope)
    return synchronized(gatewayScopeApplyLock) {
      if (!isCurrentFullMessage(snapshot, owner, catalogRevision, message)) return@synchronized null
      val unavailable =
        when {
          lease == null -> ChatFullMessageUnavailable.Disconnected
          gatewayAdvertisesMethod("chat.message.get") != true -> ChatFullMessageUnavailable.GatewayUpdate
          else -> null
        }
      FullMessageRead(snapshot, owner, catalogRevision, message, lease, unavailable)
    }
  }

  private fun isCurrentFullMessage(
    snapshot: SessionActionSnapshot,
    owner: ChatComposerOwner,
    catalogRevision: Long,
    message: ChatMessage,
  ): Boolean =
    isCurrentSessionAction(snapshot) &&
      isCurrentComposerOwner(owner) &&
      catalogRevision == currentGatewayCatalogRevision() &&
      _messages.value.any(message::matchesFullRead)

  /** The admitted read owns its outcome; nothing is published through a retained UI callback. */
  internal inner class FullMessageRead internal constructor(
    private val snapshot: SessionActionSnapshot,
    private val owner: ChatComposerOwner,
    private val catalogRevision: Long,
    private val message: ChatMessage,
    private val lease: GatewaySession.RequestLease?,
    unavailable: ChatFullMessageUnavailable?,
  ) {
    private val result = MutableStateFlow<ChatFullMessageState>(unavailable?.let(ChatFullMessageState::Unavailable) ?: ChatFullMessageState.Loading)
    val state: StateFlow<ChatFullMessageState> = result.asStateFlow()

    suspend fun execute() {
      val capturedLease = lease ?: return
      if (result.value != ChatFullMessageState.Loading) return
      val caller = currentCoroutineContext()
      caller.ensureActive()
      val params =
        sessionRequestParams(snapshot.sessionKey, snapshot.ownerAgentId) {
          put("messageId", JsonPrimitive(message.entryId))
          put("maxChars", JsonPrimitive(FULL_MESSAGE_TEXT_MAX_CHARS))
        }.toString()
      val next =
        runCatchingCancellable {
          val response =
            capturedLease.request("chat.message.get", params) { enqueue ->
              // Selection retirement and dispatch are one decision, after any transport wait.
              synchronized(gatewayScopeApplyLock) {
                if (!isCurrentFullMessage(snapshot, owner, catalogRevision, message)) {
                  throw GatewayRequestNotEnqueued("full message read retired")
                }
                caller.ensureActive()
                enqueue()
              }
            }
          parseFullMessage(response, message.entryId)
        }.getOrDefault(ChatFullMessageState.Failed)
      publishGatewayState(capturedLease, { caller.isActive && isCurrentFullMessage(snapshot, owner, catalogRevision, message) }) {
        result.value = next
      }
    }
  }

  private fun parseFullMessage(
    payload: String,
    entryId: String?,
  ): ChatFullMessageState {
    val root =
      runCatching { json.parseToJsonElement(payload).asObjectOrNull() }.getOrNull()
        ?: return ChatFullMessageState.Failed
    if (root["ok"] == JsonPrimitive(false)) {
      // Only protocol-defined reasons are terminal; malformed replies remain retryable.
      val reason =
        when (root["unavailableReason"].asJsonStringOrNull()) {
          "not_found", "not_visible" -> ChatFullMessageUnavailable.NotFound
          "oversized" -> ChatFullMessageUnavailable.TooLarge
          else -> return ChatFullMessageState.Failed
        }
      return ChatFullMessageState.Unavailable(reason)
    }
    val obj = root["message"].asObjectOrNull()
    if (root["ok"] != JsonPrimitive(true) ||
      obj == null ||
      obj["role"].asJsonStringOrNull() != "assistant" ||
      obj["__openclaw"].asObjectOrNull()?.get("id").asJsonStringOrNull() != entryId
    ) {
      return ChatFullMessageState.Failed
    }
    val parsed = parseMessage(obj, FULL_MESSAGE_TEXT_MAX_CHARS) ?: return ChatFullMessageState.Failed
    if (parsed.isSyntheticDisplay) return ChatFullMessageState.Failed
    // The canonical get projection is bounded too; ok:true does not promise complete text.
    if (parsed.truncated) return ChatFullMessageState.Unavailable(ChatFullMessageUnavailable.TooLarge)
    if (parsed.content.none { it.type == "text" && !it.text.isNullOrBlank() }) {
      return ChatFullMessageState.Failed
    }
    return ChatFullMessageState.Loaded(parsed.content)
  }

  private fun isCurrentBranchSwitch(
    snapshot: SessionActionSnapshot,
    switchGeneration: Long,
  ): Boolean =
    isCurrentSessionAction(snapshot) &&
      switchGeneration == sessionBranchSwitchGeneration.get() &&
      _sessionBranchSwitching.value

  private fun SessionActionSnapshot.outboxScope(): ChatOutboxScope = ChatOutboxScope(sessionKey = sessionKey, ownerAgentId = ownerAgentId)

  private fun ChatOutboxItem.outboxScope(): ChatOutboxScope? {
    val owner = ownerAgentId ?: resolveAgentIdFromMainSessionKey(sessionKey) ?: return null
    return ChatOutboxScope(normalizeRequestedSessionKey(sessionKey), owner.trim().lowercase())
  }

  private fun reconciledOutboxBranchScope(
    gatewayScope: ChatCacheScope?,
    branchScope: ChatOutboxScope,
  ): ReconciledOutboxBranchScope? = gatewayScope?.let { ReconciledOutboxBranchScope(it, branchScope) }

  private fun isOutboxBranchReconciled(
    gatewayScope: ChatCacheScope?,
    branchScope: ChatOutboxScope,
  ): Boolean = reconciledOutboxBranchScope(gatewayScope, branchScope)?.let(reconciledOutboxSessionIds::containsKey) == true

  private fun markOutboxBranchReconciled(
    gatewayScope: ChatCacheScope?,
    branchScope: ChatOutboxScope,
    sessionId: String? = null,
  ): Boolean {
    val key = reconciledOutboxBranchScope(gatewayScope, branchScope) ?: return false
    if (gatewayScope != currentCacheScope()) return false
    reconciledOutboxSessionIds[key] = sessionId.orEmpty()
    return true
  }

  private fun markOutboxBranchUnreconciled(
    gatewayScope: ChatCacheScope?,
    branchScope: ChatOutboxScope,
  ) {
    reconciledOutboxBranchScope(gatewayScope, branchScope)?.let(reconciledOutboxSessionIds::remove)
  }

  private fun releaseOutboxSessionMutation(
    snapshot: SessionActionSnapshot,
    lease: ChatOutboxMutationLease,
  ) {
    val key = reconciledOutboxBranchScope(snapshot.gatewayScope, snapshot.outboxScope()) ?: return
    val reconcileDeferredEvent =
      synchronized(outboxSessionMutationEventLock) {
        val active = activeOutboxSessionMutations[key]
        if (active?.lease == lease) {
          activeOutboxSessionMutations.remove(key, active)
        }
        val deferredLeases = deferredOutboxSessionMutationEvents[key]
        val deferred = deferredLeases?.remove(lease) == true
        if (deferredLeases?.isEmpty() == true) deferredOutboxSessionMutationEvents.remove(key)
        deferred
      }
    if (reconcileDeferredEvent) {
      scheduleSessionsChangedBranchReconciliation(
        eventGatewayScope = snapshot.gatewayScope,
        sessionKey = snapshot.sessionKey,
        ownerAgentId = snapshot.ownerAgentId,
        matchingScopes = setOf(snapshot.outboxScope()),
      )
    }
  }

  private fun deferOutboxSessionMutationEventIfActive(
    gatewayScope: ChatCacheScope?,
    branchScope: ChatOutboxScope,
    expectedEventReason: String?,
  ): Boolean {
    val key = reconciledOutboxBranchScope(gatewayScope, branchScope) ?: return false
    synchronized(outboxSessionMutationEventLock) {
      val active = activeOutboxSessionMutations[key] ?: return false
      if (active.expectedEventReason != expectedEventReason) return false
      deferredOutboxSessionMutationEvents.getOrPut(key) { mutableSetOf() }.add(active.lease)
      return true
    }
  }

  private fun canPerformMessageSessionAction(
    snapshot: SessionActionSnapshot,
    blockFailedOutbox: Boolean = false,
  ): Boolean =
    _pendingRunCount.value == 0 &&
      !_sessionBranchSwitching.value &&
      _outboxPresentationRestored.value &&
      _outboxItems.value.none { item ->
        item.outboxScope() == snapshot.outboxScope() && (item.status.isPending || (blockFailedOutbox && item.status == ChatOutboxStatus.Failed))
      }

  internal fun canSwitchSessionBranch(sessionKey: String): Boolean {
    val snapshot = currentSessionActionSnapshot(sessionKey) ?: return false
    return canPerformMessageSessionAction(snapshot, blockFailedOutbox = true)
  }

  private suspend fun beginOutboxSessionMutation(
    snapshot: SessionActionSnapshot,
    expectedEventReason: String?,
  ): ChatOutboxMutationLease? {
    val gatewayId = snapshot.gatewayScope?.gatewayId ?: return null
    var durable = commandOutbox.beginSessionMutation(gatewayId, snapshot.outboxScope(), System.currentTimeMillis())
    if (durable == null) {
      val branchState = commandOutbox.branchState(gatewayId, snapshot.outboxScope())
      if (branchState?.needsReconciliation == true) {
        markOutboxBranchUnreconciled(snapshot.gatewayScope, snapshot.outboxScope())
        if (refreshSessionBranches(snapshot, branchState, BranchRefreshPurpose.Reconcile)) {
          durable = commandOutbox.beginSessionMutation(gatewayId, snapshot.outboxScope(), System.currentTimeMillis())
        }
      }
    }
    durable ?: return null
    val key = ReconciledOutboxBranchScope(snapshot.gatewayScope, snapshot.outboxScope())
    synchronized(outboxSessionMutationEventLock) {
      activeOutboxSessionMutations[key] = ActiveOutboxSessionMutation(durable, expectedEventReason)
    }
    return durable
  }

  private suspend fun <T> runOutboxSessionMutation(
    snapshot: SessionActionSnapshot,
    mutationLease: ChatOutboxMutationLease,
    mutatesBranch: Boolean = true,
    switchGeneration: Long? = null,
    action: suspend () -> T,
  ): T? =
    try {
      action()
    } catch (err: CancellationException) {
      withContext(NonCancellable) {
        if (mutatesBranch) {
          recoverOutboxAfterSessionMutationRefreshFailure(snapshot, mutationLease)
        } else {
          cancelOutboxSessionMutation(snapshot, mutationLease)
        }
      }
      throw err
    } catch (err: Throwable) {
      if (!mutatesBranch) {
        // Fork has no idempotency token. An unknown result may have created a child;
        // release the unchanged source without replay or heuristic session matching.
        cancelOutboxSessionMutation(snapshot, mutationLease)
      } else if (err is GatewayRequestDefinitiveFailure) {
        cancelOutboxSessionMutation(snapshot, mutationLease)
        if (isCurrentSessionAction(snapshot)) {
          refreshHistoryForSessionAction(snapshot, historyLoadGeneration.incrementAndGet())
        }
      } else {
        recoverOutboxAfterAmbiguousSessionMutation(snapshot, mutationLease)
      }
      if (switchGeneration == null || isCurrentSessionAction(snapshot)) updateErrorText(err.message)
      null
    } finally {
      if (mutatesBranch) releaseOutboxSessionMutation(snapshot, mutationLease)
      if (switchGeneration != null && switchGeneration == sessionBranchSwitchGeneration.get()) {
        sessionBranchSwitchClaimed.set(false)
        _sessionBranchSwitching.value = false
      }
    }

  private suspend fun cancelOutboxSessionMutation(
    snapshot: SessionActionSnapshot,
    mutationLease: ChatOutboxMutationLease,
  ) {
    val gatewayId = snapshot.gatewayScope?.gatewayId ?: return
    commandOutbox.cancelSessionMutation(gatewayId, snapshot.outboxScope(), mutationLease)
    releaseOutboxSessionMutation(snapshot, mutationLease)
  }

  private suspend fun recoverOutboxAfterSessionMutationRefreshFailure(
    snapshot: SessionActionSnapshot,
    mutationLease: ChatOutboxMutationLease,
    requestReconciliation: Boolean = true,
    preserveReconciliationState: Boolean = false,
  ): ChatOutboxBranchState? {
    val gatewayId = snapshot.gatewayScope?.gatewayId ?: return null
    markOutboxBranchUnreconciled(snapshot.gatewayScope, snapshot.outboxScope())
    val reconciliationState =
      commandOutbox.demoteSessionMutationToReconciliationState(gatewayId, snapshot.outboxScope(), mutationLease)
    if (preserveReconciliationState && reconciliationState != null) {
      // Publish before lease release so newly admitted turns can follow the authoritative branch.
      // A restart loses this process hint and safely parks them instead.
      reconciledOutboxBranchScope(snapshot.gatewayScope, snapshot.outboxScope())?.let { key ->
        ambiguousMutationReconciliationStates[key] = reconciliationState
      }
    }
    releaseOutboxSessionMutation(snapshot, mutationLease)
    if (requestReconciliation && _healthOk.value) requestOutboxFlush()
    return reconciliationState
  }

  private suspend fun recoverOutboxAfterAmbiguousSessionMutation(
    snapshot: SessionActionSnapshot,
    mutationLease: ChatOutboxMutationLease,
  ) {
    val previousState =
      recoverOutboxAfterSessionMutationRefreshFailure(
        snapshot,
        mutationLease,
        requestReconciliation = false,
        preserveReconciliationState = true,
      )
    val reconciliationKey = reconciledOutboxBranchScope(snapshot.gatewayScope, snapshot.outboxScope())
    val generation = historyLoadGeneration.incrementAndGet()
    val historyApplied = refreshHistoryForSessionAction(snapshot, generation, previousState)
    val branchesApplied =
      historyApplied?.let { refreshSessionBranches(snapshot, it.branchState, BranchRefreshPurpose.Reconcile) } == true
    if (branchesApplied && reconciliationKey != null && previousState != null) {
      ambiguousMutationReconciliationStates.remove(reconciliationKey, previousState)
    }
    if (!branchesApplied && _healthOk.value) requestOutboxFlush()
  }

  private suspend fun confirmOutboxBranchChange(
    snapshot: SessionActionSnapshot,
    activeLeafEntryId: String?,
    mutationLease: ChatOutboxMutationLease,
  ): Boolean {
    val gatewayId = snapshot.gatewayScope?.gatewayId ?: return false
    val scope = snapshot.outboxScope()
    markOutboxBranchUnreconciled(snapshot.gatewayScope, scope)
    val confirmed =
      commandOutbox.confirmBranchChange(
        gatewayId,
        scope,
        activeLeafEntryId,
        OUTBOX_BRANCH_CHANGED_ERROR,
        mutationLease,
      )
    if (confirmed) {
      markOutboxBranchReconciled(snapshot.gatewayScope, scope)
      publishOutbox()
      requestOutboxFlush()
    }
    return confirmed
  }

  private suspend fun branchState(snapshot: SessionActionSnapshot): ChatOutboxBranchState? {
    val gatewayId = snapshot.gatewayScope?.gatewayId ?: return null
    return commandOutbox.branchState(gatewayId, snapshot.outboxScope())
  }

  private suspend fun requestSessionBranches(
    gatewayId: String?,
    sessionKey: String,
    ownerAgentId: String,
  ): List<SessionBranch> {
    if (gatewayAdvertisesMethod("sessions.branches.list") == false) throw BranchListingUnsupportedException()
    val params =
      sessionRequestParams(sessionKey, ownerAgentId)
    val root =
      requestGatewayJson(gatewayId, "sessions.branches.list", params).asObjectOrNull()
        ?: throw IllegalStateException("sessions.branches.list returned an invalid response")
    val entries =
      root["branches"].asArrayOrNull()
        ?: throw IllegalStateException("sessions.branches.list returned invalid branches")
    return entries.map { element ->
      val obj =
        element.asObjectOrNull()
          ?: throw IllegalStateException("sessions.branches.list returned an invalid branch")
      val leaf =
        obj.nonBlankString("leafEntryId")
          ?: throw IllegalStateException("sessions.branches.list returned a branch without a leaf")
      val headline =
        obj["headline"].asStringOrNull()
          ?: throw IllegalStateException("sessions.branches.list returned a branch without a headline")
      val messageCount =
        obj["messageCount"]
          .asLongOrNull()
          ?.takeIf { it >= 0 }
          ?.coerceAtMost(Int.MAX_VALUE.toLong())
          ?.toInt()
          ?: throw IllegalStateException("sessions.branches.list returned an invalid message count")
      val active =
        obj["active"].asBooleanOrNull()
          ?: throw IllegalStateException("sessions.branches.list returned an invalid active flag")
      val updatedAt =
        obj["updatedAt"]?.takeUnless { it is JsonNull }?.let { value ->
          value.asStringOrNull()
            ?: throw IllegalStateException("sessions.branches.list returned an invalid timestamp")
        }
      SessionBranch(
        leafEntryId = leaf,
        headline = headline,
        messageCount = messageCount,
        updatedAt = updatedAt,
        active = active,
      )
    }
  }

  private fun activeBranchLeafEntryId(branches: List<SessionBranch>): String? = branches.singleOrNull { it.active }?.leafEntryId

  private suspend fun refreshSessionBranches(
    snapshot: SessionActionSnapshot,
    previousState: ChatOutboxBranchState?,
    purpose: BranchRefreshPurpose,
    mutationLease: ChatOutboxMutationLease? = null,
    historySequence: Long = synchronized(gatewayScopeApplyLock) { latestAppliedHistoryRequest },
  ): Boolean {
    val generation =
      synchronized(gatewayScopeApplyLock) {
        // Post-history outbox IO can finish after a newer history has started its branch read.
        // The superseded history must not retire that read with stale branch evidence.
        if (historySequence != latestAppliedHistoryRequest) return false
        sessionBranchesRefreshGeneration.incrementAndGet()
      }

    fun isCurrent(): Boolean =
      synchronized(gatewayScopeApplyLock) {
        isCurrentSessionAction(snapshot) &&
          generation == sessionBranchesRefreshGeneration.get() &&
          historySequence == latestAppliedHistoryRequest
      }
    if (isCurrentSessionAction(snapshot)) _sessionBranchesLoading.value = true
    return try {
      val branches = requestSessionBranches(snapshot.gatewayScope?.gatewayId, snapshot.sessionKey, snapshot.ownerAgentId)
      if (!isCurrent()) return false
      val activeLeaf = if (branches.isEmpty()) null else activeBranchLeafEntryId(branches) ?: return false
      val gatewayId = snapshot.gatewayScope?.gatewayId
      val scope = snapshot.outboxScope()
      val stateApplied =
        when {
          gatewayId == null -> {
            false
          }

          purpose == BranchRefreshPurpose.FinalizeMutation -> {
            confirmOutboxBranchChange(snapshot, activeLeaf, mutationLease ?: return false)
          }

          previousState == null || (purpose == BranchRefreshPurpose.ReadOnly && previousState.needsReconciliation) -> {
            false
          }

          else -> {
            commandOutbox.reconcileBranchScope(
              gatewayId = gatewayId,
              scope = scope,
              evidence = ChatOutboxBranchEvidence.BranchListing(previousState, branches.mapTo(mutableSetOf()) { it.leafEntryId }),
              activeLeafEntryId = activeLeaf,
              activeTranscriptEntryIds = _messages.value.mapNotNullTo(mutableSetOf()) { it.entryId },
              lastError = OUTBOX_BRANCH_CHANGED_ERROR,
              gatewayChecksLeaf = supportsInputCustody(),
            ) != null
          }
        }
      if (!stateApplied) return false
      synchronized(gatewayScopeApplyLock) {
        if (!isCurrent()) return false
        if (!markOutboxBranchReconciled(snapshot.gatewayScope, scope, _sessionId.value)) {
          return false
        }
        _sessionBranches.value = branches
      }
      publishOutbox()
      requestOutboxFlush()
      true
    } catch (err: CancellationException) {
      throw err
    } catch (err: Throwable) {
      if (!isCurrent()) return false
      if (branchListingUnsupported(err)) {
        if (
          purpose == BranchRefreshPurpose.FinalizeMutation ||
          previousState?.needsReconciliation == true ||
          previousState?.switchPendingSinceMs != null
        ) {
          return false
        }
        markOutboxBranchReconciled(snapshot.gatewayScope, snapshot.outboxScope())
      } else {
        false
      }
    } finally {
      if (isCurrentSessionAction(snapshot) && generation == sessionBranchesRefreshGeneration.get()) {
        _sessionBranchesLoading.value = false
      }
    }
  }

  private fun supportsInputCustody(): Boolean = gatewayAdvertisesCapability(INPUT_CUSTODY_CAPABILITY) == true

  private fun branchListingUnsupported(error: Throwable): Boolean =
    error is BranchListingUnsupportedException ||
      error.message?.contains("unknown method: sessions.branches.list", ignoreCase = true) == true

  private suspend fun refreshHistoryForSessionAction(
    snapshot: SessionActionSnapshot,
    generation: Long,
    mutationReconciliationState: ChatOutboxBranchState? = null,
    branchChanged: Boolean = false,
  ): HistoryRefreshResult.Applied? {
    synchronized(gatewayScopeApplyLock) {
      if (!isCurrentSessionAction(snapshot)) return null
      if (branchChanged) clearSideAnswers()
    }
    val read =
      runCatchingCancellable {
        fetchAndApplyHistory(
          sessionKey = snapshot.sessionKey,
          generation = generation,
          purpose = HistoryRefreshPurpose.RestoreSession,
          mutationReconciliationState = mutationReconciliationState,
        ) as? HistoryRefreshResult.Applied
      }
    if (_historyLoading.value) endHistoryLoad(snapshot.sessionKey, generation, read.exceptionOrNull())
    return read.getOrNull()
  }

  /**
   * One-shot session list for the search UI; does not touch the live list
   * state. Falls back to locally filtering the cached active list when the
   * gateway is unreachable; archived rows exist only server-side, so archived
   * reads return null on failure (not an authoritative empty page).
   */
  suspend fun fetchSessionList(
    search: String?,
    archived: Boolean,
  ): List<ChatSessionEntry>? {
    val query = search?.trim()?.takeIf { it.isNotEmpty() }
    val requestCacheScope = currentCacheScope()
    val requesterConnection = currentGatewayCatalogRevision()
    val requestSessionKey = _sessionKey.value
    val requestTracksDefaultAgent = activeSessionTracksDefaultAgent(requestSessionKey)
    val requestDefaultAgentRevision = currentDefaultAgentRevision()

    fun cachedMatches(): List<ChatSessionEntry>? =
      when {
        archived -> null
        query == null -> sessions.value
        else -> filterSessionEntries(sessions.value, query)
      }

    val ownerAgentId = resolveAgentIdForSessionKey(requestSessionKey) ?: return cachedMatches()

    fun requestOwnerIsCurrent(): Boolean {
      val currentAgentId = resolveAgentIdForSessionKey(_sessionKey.value)
      return requestCacheScope == currentCacheScope() &&
        currentGatewayCatalogRevision() == requesterConnection && currentAgentId == ownerAgentId &&
        (!requestTracksDefaultAgent || currentDefaultAgentRevision() == requestDefaultAgentRevision)
    }
    val entries =
      runCatchingCancellable {
        val params = sessionListParams(ownerAgentId, SESSION_LIST_FETCH_LIMIT, archived, query)
        val sessions = parseSessions(requestGatewayBound(requestCacheScope?.gatewayId, "sessions.list", params.toString())).sessions
        sessions.map { session ->
          session.copy(ownerAgentId = ownerAgentId)
        }
      }.getOrElse { cachedMatches() }
    return synchronized(gatewayScopeApplyLock) {
      if (entries == null || !requestOwnerIsCurrent()) {
        null
      } else {
        val binding = requestCacheScope?.let { desiredMainSessions[it.gatewayId] }
        projectLocalSessionTitles(entries, binding)
      }
    }
  }

  internal suspend fun searchMessages(query: String): List<ChatMessageHit>? {
    val requestCacheScope = currentCacheScope() ?: return null
    val requesterConnection = currentGatewayCatalogRevision()
    val ownerAgentId = resolveAgentIdForSessionKey(_sessionKey.value) ?: return null
    val hits =
      runCatchingCancellable {
        val params =
          buildJsonObject {
            put("query", JsonPrimitive(query))
            put("limit", JsonPrimitive(MESSAGE_SEARCH_LIMIT))
            put(
              "scope",
              buildJsonObject {
                put("agentId", JsonPrimitive(ownerAgentId))
                put("includeGlobal", JsonPrimitive(true))
                put("includeUnknown", JsonPrimitive(false))
                put("archived", JsonPrimitive("all"))
              },
            )
          }
        val root = checkNotNull(requestGatewayJson(requestCacheScope.gatewayId, "sessions.search", params).asObjectOrNull())
        val rows =
          root["sessions"]
            .asArrayOrNull()
            .orEmpty()
            .mapNotNull { parseSessionEntry(it.asObjectOrNull())?.copy(ownerAgentId = ownerAgentId) }
            .associateBy { it.key }
        checkNotNull(root["results"].asArrayOrNull()).mapNotNull { element ->
          val hit = element.asObjectOrNull() ?: return@mapNotNull null
          val sessionKey = hit["sessionKey"].asStringOrNull() ?: return@mapNotNull null
          ChatMessageHit(
            sessionKey = sessionKey,
            ownerAgentId = ownerAgentId,
            sessionId = hit["sessionId"].asStringOrNull() ?: return@mapNotNull null,
            messageId = hit["messageId"].asStringOrNull() ?: return@mapNotNull null,
            snippet = hit["snippet"].asStringOrNull()?.trim()?.takeIf { it.isNotEmpty() } ?: return@mapNotNull null,
            session = rows[sessionKey],
          )
        }
      }.getOrNull() ?: return null
    return synchronized(gatewayScopeApplyLock) {
      hits.takeIf {
        requestCacheScope == currentCacheScope() && requesterConnection == currentGatewayCatalogRevision() &&
          resolveAgentIdForSessionKey(_sessionKey.value) == ownerAgentId
      }
    }
  }

  internal fun openMessage(hit: ChatMessageHit) {
    clearMessageTarget()
    switchSession(hit.sessionKey, hit.ownerAgentId)
    val selection = chatSelectionGeneration.value
    messageTargetJob =
      scope.launch {
        while (selection == chatSelectionGeneration.value) {
          _historyLoading.first { !it }
          val paging = historyPagingMutable.first { !it.loading }
          val loaded = _messages.value
          if (loaded.any { it.entryId == hit.messageId }) {
            messageTargetMutable.value = ChatMessageTarget(hit.sessionKey, hit.ownerAgentId, hit.messageId)
            return@launch
          }
          if (paging.failed || !paging.hasOlder || _sessionId.value != hit.sessionId) break
          loadHistoryPage(older = true)
          historyPagingMutable.first { !it.loading }
          if (_messages.value.size == loaded.size) break
        }
        if (selection == chatSelectionGeneration.value) {
          updateLocalizedErrorText(nativeText("Couldn’t find that message in this chat."))
        }
      }
  }

  internal fun clearMessageTarget() {
    messageTargetJob?.cancel()
    messageTargetJob = null
    messageTargetMutable.value = null
  }

  /** Loads sessions for another agent without changing the visible chat owner. */
  internal suspend fun fetchSessionSelectionCandidates(agentId: String): List<ChatSessionEntry>? {
    val ownerAgentId = agentId.trim().takeIf(String::isNotEmpty) ?: return emptyList()
    val requestCacheScope = currentCacheScope()
    val cachedSessions =
      runCatchingCancellable {
        requestCacheScope
          ?.let { cacheScope ->
            transcriptCache
              ?.loadSessions(cacheScope.gatewayId, ownerAgentId)
              .orEmpty()
              .map { session -> session.copy(ownerAgentId = ownerAgentId) }
          }.orEmpty()
      }.getOrDefault(emptyList())
    if (requestCacheScope == null) return cachedSessions

    return runCatchingCancellable {
      val params = sessionListParams(ownerAgentId, SESSION_LIST_FETCH_LIMIT)
      parseSessions(
        requestGatewayBound(requestCacheScope.gatewayId, "sessions.list", params.toString()),
      ).sessions
        .map { session -> session.copy(ownerAgentId = ownerAgentId) }
        .takeIf { requestCacheScope == currentCacheScope() }
    }.getOrElse { cachedSessions.takeIf { requestCacheScope == currentCacheScope() } }
  }

  internal fun cancelNewChatFocus() {
    synchronized(gatewayScopeApplyLock) {
      focusNewChatOnSuccess = false
      newChatFocusGeneration = null
    }
  }

  private data class NewChatOrigin(
    val gatewayId: String,
    val agentId: String,
    val sessionKey: String,
  )

  private var newChatOrigin: NewChatOrigin? = null

  internal fun takeNewChatFocus(generation: Long): Boolean =
    synchronized(gatewayScopeApplyLock) {
      if (generation != chatSelectionGeneration.value || generation != newChatFocusGeneration) return@synchronized false
      newChatFocusGeneration = null
      true
    }

  fun startNewChat(worktree: Boolean = false): Boolean {
    if (worktree) {
      scope.launch { startNewChatAwait(worktree = true) }
      return true
    }
    return synchronized(gatewayScopeApplyLock) {
      val gateway = currentCacheScope() ?: return false
      val parent = currentSessionActionSnapshot(_sessionKey.value) ?: return false
      val agent = parent.ownerAgentId
      if (!isUnsentLocalChat()) {
        newChatOrigin =
          NewChatOrigin(gateway.gatewayId, agent, parent.sessionKey)
            .takeUnless { isSessionModelSelectionLocked(sessionSettingsKey(parent.sessionKey, gateway, agent)) }
      }
      openLocalChat(agent)
    }
  }

  internal fun isUnsentLocalChat(): Boolean =
    synchronized(gatewayScopeApplyLock) {
      val key = _sessionKey.value
      isUnsavedLocalChat(key, currentSelectedSession()) && _messages.value.isEmpty() && _outboxItems.value.none { it.sessionKey == key }
    }

  internal fun openLocalChat(agentId: String): Boolean =
    synchronized(gatewayScopeApplyLock) {
      val gateway = currentCacheScope()
      if (gateway == null || _isCreatingSession.value) return false
      val key = newLocalChatKey(agentId)
      newChatOrigin?.takeIf { it.gatewayId == gateway.gatewayId && it.agentId == agentId }?.let { origin ->
        scope.launch { runCatchingCancellable { commandOutbox.rememberChatOrigin(key, commandOutbox.chatOrigin(origin.sessionKey) ?: origin.sessionKey) } }
      }
      val connected = captureRequestLease(gateway) != null
      val generation = beginHistoryLoad(key = key, ownerAgentId = agentId, markLoading = connected, rememberSelection = true, refreshHealth = connected)
      newChatFocusGeneration = chatSelectionGeneration.value
      if (connected) bootstrap(sessionKey = key, generation = generation)
      true
    }

  /**
   * Creates a chat started on this phone with the model, effort and tools of the chat it came from.
   * False means the Gateway could not be asked. After a refusal the first message creates the chat by itself.
   */
  private suspend fun createLocalChat(
    sessionKey: String,
    agentId: String,
    gatewayScope: ChatCacheScope?,
  ): Boolean {
    if (!isLocalChatKey(sessionKey)) return true
    return runCatchingCancellable {
      val parent = commandOutbox.chatOrigin(sessionKey) ?: return true
      val lease = captureRequestLease(gatewayScope) ?: return false
      if (!isSessionModelSelectionLocked(sessionSettingsKey(parent, gatewayScope, agentId))) {
        val params =
          buildJsonObject {
            put("agentId", JsonPrimitive(agentId))
            put("key", JsonPrimitive(sessionKey))
            // A lost answer is asked again under the same identity, so the chat is created once.
            put("idempotencyKey", JsonPrimitive(sessionKey))
            put("parentSessionKey", JsonPrimitive(parent))
            put("emitCommandHooks", JsonPrimitive(true))
            put("succeedsParent", JsonPrimitive(false))
            put("sidebarRoot", JsonPrimitive(true))
          }
        try {
          requestSessionCreate(gatewayScope, params, lease)
        } catch (err: GatewayRequestRejected) {
          if (err.gatewayError.details?.retryable == true) return false
        }
      }
      commandOutbox.forgetChatOrigin(sessionKey)
    }.isSuccess
  }

  /** Starts a fresh chat and returns whether the gateway created the session. */
  suspend fun startNewChatAwait(
    worktree: Boolean = false,
    catalogId: String? = null,
    onSelected: () -> Unit = {},
  ): Boolean {
    val createContext = currentCoroutineContext()
    createContext.ensureActive()
    val selection: SessionActionSnapshot
    val parentSessionId: String?
    val defaultAgentRevision: Long?
    synchronized(gatewayScopeApplyLock) {
      selection = currentSessionActionSnapshot(_sessionKey.value) ?: return false
      parentSessionId = _sessionId.value
      defaultAgentRevision = currentDefaultAgentRevision().takeIf { activeSessionTracksDefaultAgent(selection.sessionKey) }
    }
    val createGatewayScope = selection.gatewayScope
    val parentKey = selection.sessionKey
    val ownerAgentId = selection.ownerAgentId
    // Ordinary New is a parallel chat. An in-progress response stays on the
    // open conversation; only an explicit worktree start still waits for it.
    if (worktree && _pendingRunCount.value > 0) {
      updateLocalizedErrorText(nativeText("Wait for the current response to finish before starting a new chat."))
      return false
    }
    synchronized(gatewayScopeApplyLock) {
      if (!_isCreatingSession.compareAndSet(false, true)) return false
      focusNewChatOnSuccess = true
      newChatFocusGeneration = null
    }
    val lease = captureRequestLease(createGatewayScope)

    // History refreshes do not cancel New. Selection, known parent identity,
    // routing-owner changes, and the captured socket still fence navigation.
    fun ownsSelection(): Boolean =
      isCurrentSessionAction(selection) &&
        (parentSessionId == null || parentSessionId == _sessionId.value) &&
        (defaultAgentRevision == null || defaultAgentRevision == currentDefaultAgentRevision())
    val normalizedCatalogId = catalogId?.trim()?.takeIf(String::isNotEmpty)
    return try {
      publishGatewayState(lease, ::ownsSelection) {
        createContext.ensureActive()
        updateErrorText(null)
      } ?: return false
      if (lease == null) throw GatewayRequestNotEnqueued("not connected")
      val inheritParent =
        synchronized(gatewayScopeApplyLock) {
          // Plain New starts independently of a native thread. Explicit worktree
          // requests retain their parent so the creation guard can reject them.
          !_sessionId.value.isNullOrBlank() &&
            (worktree || !isSessionModelSelectionLocked(sessionSettingsKey(parentKey, createGatewayScope, ownerAgentId)))
        }
      val params =
        buildJsonObject {
          put("agentId", JsonPrimitive(ownerAgentId))
          if (normalizedCatalogId != null) {
            put("catalogId", JsonPrimitive(normalizedCatalogId))
          } else {
            if (inheritParent) {
              put("parentSessionKey", JsonPrimitive(parentKey))
              put("emitCommandHooks", JsonPrimitive(true))
              put("succeedsParent", JsonPrimitive(false))
              if (!worktree) put("sidebarRoot", JsonPrimitive(true))
            }
            if (worktree) put("worktree", JsonPrimitive(true))
          }
        }
      val res = requestSessionCreate(createGatewayScope, params, lease)
      val createdKey = parseCreatedSessionKey(json, res) ?: parentKey
      val generation =
        publishGatewayState(lease, ::ownsSelection) {
          createContext.ensureActive()
          beginHistoryLoad(
            createdKey,
            ownerAgentId = ownerAgentId,
            rememberSelection = true,
          ).also {
            if (focusNewChatOnSuccess && createdKey != parentKey) newChatFocusGeneration = chatSelectionGeneration.value
            if (createdKey != parentKey) onSelected()
          }
        } ?: return false
      bootstrap(sessionKey = createdKey, generation = generation).await()
      true
    } catch (err: CancellationException) {
      throw err
    } catch (err: Throwable) {
      publishGatewayState(lease, ::ownsSelection) { updateErrorText(err.message) }
      false
    } finally {
      _isCreatingSession.value = false
    }
  }

  /** Refreshes the available text slash commands for the current gateway. */
  fun refreshCommands() {
    refreshChatMetadata(ChatMetadataRefreshReason.Invalidation)
  }

  internal fun refreshCommandsFromLegacyHint(): Boolean =
    synchronized(gatewayScopeApplyLock) {
      val active = chatMetadataRefresh
      if (
        active?.sequence == chatMetadataRequestSequence.get() &&
        active.cacheScope == currentCacheScope() && active.metadataScope == currentChatMetadataScope()
      ) {
        // NodeRuntime retains this hint for its next fixed window; do not retire a valid read.
        return@synchronized false
      }
      refreshCommands()
      true
    }

  private fun retireChatMetadataRefresh() {
    synchronized(gatewayScopeApplyLock) {
      chatMetadataRequestSequence.incrementAndGet()
      chatMetadataRefresh = null
      _modelDiscoveryRetrying.value = false
    }
  }

  private fun refreshChatMetadata(reason: ChatMetadataRefreshReason): Job? {
    val refresh =
      synchronized(gatewayScopeApplyLock) {
        val metadataScope = currentChatMetadataScope() ?: return null
        val cacheScope = currentCacheScope()
        val active = chatMetadataRefresh
        if (
          active?.sequence == chatMetadataRequestSequence.get() &&
          active.cacheScope == cacheScope && active.metadataScope == metadataScope &&
          (active.retryModelDiscovery || reason == ChatMetadataRefreshReason.Health || reason == ChatMetadataRefreshReason.Status)
        ) {
          if (reason == ChatMetadataRefreshReason.Invalidation) active.invalidated = true
          if (reason == ChatMetadataRefreshReason.Status) active.statusRequested = true
          return active.job
        }
        if (reason == ChatMetadataRefreshReason.Health && hasCurrentChatMetadata()) return null
        if (reason == ChatMetadataRefreshReason.Status && hasCurrentChatMetadata() && !chatMetadataNeedsStatusRefresh) return null
        ChatMetadataRefresh(
          chatMetadataRequestSequence.incrementAndGet(),
          cacheScope,
          metadataScope,
          retryModelDiscovery = reason == ChatMetadataRefreshReason.Retry,
        ).also { next ->
          next.job = scope.launch(start = CoroutineStart.LAZY) { fetchChatMetadata(next) }
          chatMetadataRefresh = next
          _modelDiscoveryRetrying.value = next.retryModelDiscovery
        }
      }
    refresh.job?.start()
    return refresh.job
  }

  /** Updates or clears the explicit Fast Mode override for future runs in one session. */
  fun setSessionFastMode(
    sessionKey: String,
    enabled: Boolean,
    clearOverride: Boolean = false,
  ) {
    val mode =
      if (clearOverride) {
        null
      } else if (enabled) {
        ChatFastMode.On
      } else {
        ChatFastMode.Off
      }
    val queued = enqueueSessionSettingsMutation(sessionSettingsKey(normalizeRequestedSessionKey(sessionKey)))
    scope.launch(start = CoroutineStart.UNDISPATCHED) {
      runSessionSettingsMutation(queued, SessionSettingsChange.FastMode(mode))
    }
  }

  /** Persists the normalized thinking level used for subsequent chat sends. */
  fun setThinkingLevel(thinkingLevel: String) {
    val normalized = normalizeThinking(thinkingLevel)
    val selection = _thinkingLevelSelection.value
    if (selection.isGatewayProvided && selection.options.none { it.id == normalized }) return
    if (normalized == _thinkingLevel.value) return
    val key = normalizeRequestedSessionKey(_sessionKey.value)
    val queued = enqueueSessionSettingsMutation(sessionSettingsKey(key), ThinkingIntent(normalized))
    scope.launch(start = CoroutineStart.UNDISPATCHED) {
      runSessionSettingsMutation(queued, SessionSettingsChange.Thinking(normalized))
    }
  }

  fun setSessionPermissionMode(
    sessionKey: String,
    permissionMode: ChatPermissionMode?,
  ) {
    scope.launch(start = CoroutineStart.UNDISPATCHED) {
      setSessionPermissionModeAwait(sessionKey, permissionMode)
    }
  }

  internal fun canSetSessionPermissionMode(): Boolean =
    gatewayAdvertisesMethod("sessions.patch") == true &&
      gatewayAdvertisesCapability("session-settings-contract") == true &&
      gatewayAdvertisesCapability("session-settings-cas-v1") == true

  internal suspend fun setSessionPermissionModeAwait(
    sessionKey: String,
    permissionMode: ChatPermissionMode?,
  ): Boolean {
    if (!canSetSessionPermissionMode()) {
      updateLocalizedErrorText(nativeText("Update the Gateway to change session permissions."))
      return false
    }
    // A queued permission change keeps the identity and policy the operator saw,
    // rather than adopting a reset session or another client's later selection.
    val (settingsKey, change) =
      synchronized(gatewayScopeApplyLock) {
        val key = sessionSettingsKey(normalizeRequestedSessionKey(sessionKey))
        val entry = _sessions.value.firstOrNull { it.key == key.sessionKey }
        val sessionId = entry?.sessionId?.takeIf { it.isNotBlank() }
        if (entry == null || sessionId == null) {
          updateLocalizedErrorText(nativeText("Refresh this chat before changing permissions."))
          return false
        }
        key to SessionSettingsChange.Permission(permissionMode, sessionId, entry.permissionMode)
      }
    return runSessionSettingsMutation(enqueueSessionSettingsMutation(settingsKey), change)
  }

  /** Applies one choice to what the chat has now; a concurrent change elsewhere is refused, not overwritten. */
  fun updateSessionToolOverrides(
    sessionKey: String,
    update: (JsonObject?) -> JsonObject?,
  ) {
    scope.launch(start = CoroutineStart.UNDISPATCHED) {
      if (!canSetSessionPermissionMode()) {
        updateLocalizedErrorText(nativeText("Update the Gateway to change this chat’s tools."))
        return@launch
      }
      val (settingsKey, change) =
        synchronized(gatewayScopeApplyLock) {
          val key = sessionSettingsKey(normalizeRequestedSessionKey(sessionKey))
          val entry = _sessions.value.firstOrNull { it.key == key.sessionKey }
          val sessionId = entry?.sessionId?.takeIf { it.isNotBlank() } ?: return@launch
          key to SessionSettingsChange.Tools(update(entry.toolOverrides), sessionId, entry.toolOverrides)
        }
      runSessionSettingsMutation(enqueueSessionSettingsMutation(settingsKey), change)
    }
  }

  /** People already in this chat. Naming someone else would invite them, which belongs to sharing. */
  internal suspend fun loadMentionCandidates(
    sessionKey: String,
    query: String,
  ): List<ChatMentionCandidate> {
    val key = sessionSettingsKey(normalizeRequestedSessionKey(sessionKey))
    val lease = captureRequestLease(key.gatewayScope)?.takeIf { it.supportsMethod("users.mentionable") } ?: return emptyList()
    val params =
      buildJsonObject {
        put("sessionKey", JsonPrimitive(key.sessionKey))
        key.ownerAgentId?.let { put("agentId", JsonPrimitive(it)) }
        if (query.isNotEmpty()) put("query", JsonPrimitive(query))
      }
    val result =
      runCatchingCancellable { json.parseToJsonElement(lease.request("users.mentionable", params.toString())).asObjectOrNull() }.getOrNull()
    return result
      ?.get("users")
      .asArrayOrNull()
      .orEmpty()
      .mapNotNull { it.asObjectOrNull() }
      .filter { "inviteAccessOptions" !in it && it["invitePending"].asBooleanOrNull() != true }
      .mapNotNull { person -> ChatMentionCandidate(person.nonBlankString("profileId") ?: return@mapNotNull null, person.nonBlankString("displayName") ?: return@mapNotNull null) }
  }

  fun resolveModelSignIn(provider: String) {
    _modelFailure.update { failure -> failure?.takeUnless { it.kind == ChatModelFailure.Kind.SignIn && it.provider.equals(provider, ignoreCase = true) } }
  }

  internal suspend fun loadContextReport(session: ChatSessionEntry): JsonObject? {
    val key = sessionSettingsKey(normalizeRequestedSessionKey(session.key))
    val lease = captureRequestLease(key.gatewayScope) ?: return null
    return try {
      readChatContextReport(session.copy(key = key.sessionKey, ownerAgentId = key.ownerAgentId ?: session.ownerAgentId)) { method, params -> lease.request(method, params) }
    } catch (err: CancellationException) {
      throw err
    } catch (_: Exception) {
      null
    }
  }

  private val compactions = mutableMapOf<SessionSettingsKey, Deferred<ChatCompaction>>()

  internal suspend fun compactSession(sessionKey: String): ChatCompaction {
    val selection = currentSessionActionSnapshot(sessionKey) ?: return ChatCompaction.Failed
    val key = sessionSettingsKey(selection.sessionKey, selection.gatewayScope, selection.ownerAgentId)
    val task =
      synchronized(compactions) {
        compactions[key] ?: scope.async(start = CoroutineStart.LAZY) { compactSelectedSession(selection) }.also { pending ->
          compactions[key] = pending
          pending.invokeOnCompletion { synchronized(compactions) { compactions.remove(key, pending) } }
        }
      }
    return task.await()
  }

  private suspend fun compactSelectedSession(key: SessionActionSnapshot): ChatCompaction {
    val lease = captureRequestLease(key.gatewayScope) ?: return ChatCompaction.Failed
    val params =
      buildJsonObject {
        put("key", key.sessionKey)
        put("agentId", key.ownerAgentId)
      }
    return try {
      val response =
        lease.request("sessions.compact", params.toString(), timeoutMs = 0) { enqueue ->
          if (!isCurrentSessionAction(key) || selectedActiveRunPresentationState.value.count > 0 || _pendingRunCount.value > 0) {
            throw GatewayRequestNotEnqueued("Chat is no longer idle or selected")
          }
          enqueue()
        }
      val result = json.parseToJsonElement(response).asObjectOrNull()
      if (isCurrentSessionAction(key)) refreshCurrentHistoryBestEffort(purpose = HistoryRefreshPurpose.Transcript)
      when {
        !result.boolean("ok") -> ChatCompaction.Failed
        result.boolean("compacted") -> ChatCompaction.Done
        else -> ChatCompaction.NothingToCompact
      }
    } catch (err: CancellationException) {
      throw err
    } catch (_: Exception) {
      ChatCompaction.Failed
    }
  }

  internal suspend fun loadSessionConnectors(sessionKey: String): ChatConnectorCatalog {
    val key = sessionSettingsKey(normalizeRequestedSessionKey(sessionKey))
    val lease = captureRequestLease(key.gatewayScope) ?: return ChatConnectorCatalog.Failed
    return readChatConnectors(key.sessionKey, key.ownerAgentId) { method, params -> lease.request(method, params) }
  }

  fun setSessionModel(
    sessionKey: String,
    modelRef: String?,
  ) {
    scope.launch(start = CoroutineStart.UNDISPATCHED) {
      setSessionModelAwait(sessionKey, modelRef)
    }
  }

  internal suspend fun setSessionModelAwait(
    sessionKey: String,
    modelRef: String?,
  ): Boolean =
    runSessionSettingsMutation(
      enqueueSessionSettingsMutation(sessionSettingsKey(normalizeRequestedSessionKey(sessionKey))),
      SessionSettingsChange.Model(modelRef?.trim()?.takeIf(String::isNotEmpty)),
    )

  private fun enqueueSessionSettingsMutation(
    settingsKey: SessionSettingsKey,
    thinkingIntent: ThinkingIntent? = null,
  ): QueuedSessionSettingsMutation {
    // Capture the physical socket before taking the data lock or waiting for a predecessor.
    val requestLease = captureRequestLease(settingsKey.gatewayScope)
    val pending = CompletableDeferred<Boolean>()
    return synchronized(gatewayScopeApplyLock) {
      val previousLane = pendingSettingsMutations[settingsKey]
      val previous = previousLane?.tail
      val existing = _sessions.value.firstOrNull { it.key == settingsKey.sessionKey }
      val lane =
        previousLane ?: SessionSettingsLane(
          tail = pending,
          confirmed =
            existing
              ?: ChatSessionEntry(
                key = settingsKey.sessionKey,
                updatedAtMs = null,
                ownerAgentId = settingsKey.ownerAgentId,
                thinkingLevels =
                  _thinkingLevelSelection.value.options.takeIf {
                    settingsKey.sessionKey == _sessionKey.value && _thinkingLevelSelection.value.isGatewayProvided
                  },
              ),
          confirmedThinkingLevel =
            if (settingsKey.sessionKey == _sessionKey.value) _thinkingLevel.value else existing?.thinkingLevel ?: "off",
        )
      lane.tail = pending
      pendingSettingsMutations[settingsKey] = lane
      if (thinkingIntent != null) {
        lane.thinkingIntent = thinkingIntent
        _thinkingLevel.value = thinkingIntent.level
      }
      // A successor blocked on reconciliation cannot change the server until
      // that read publishes; enqueueing it must not invalidate its own barrier.
      if (lane.reconciliation?.pending?.isCompleted != false) incrementSettingsMutationRevision(settingsKey.gatewayScope)
      publishPendingSessionSettingsKeys()
      QueuedSessionSettingsMutation(settingsKey, requestLease, lane, pending, previous, thinkingIntent)
    }
  }

  private suspend fun runSessionSettingsMutation(
    queued: QueuedSessionSettingsMutation,
    change: SessionSettingsChange,
  ): Boolean {
    val settingsKey = queued.settingsKey
    val lane = queued.lane
    val lease = queued.requestLease
    var dispatchObservation: Any? = null
    var succeeded = false

    fun ownsLane(): Boolean =
      settingsKey == sessionSettingsKey(settingsKey.sessionKey) &&
        pendingSettingsMutations[settingsKey] === lane

    return try {
      queued.previous?.await()
      synchronized(gatewayScopeApplyLock) {
        if (!ownsLane()) return false
        updateErrorText(null)
      }
      val capturedLease = lease ?: throw GatewayRequestNotEnqueued("not connected")
      settingsKey.ownerAgentId?.let { agentId ->
        if (!createLocalChat(settingsKey.sessionKey, agentId, settingsKey.gatewayScope)) throw GatewayRequestNotEnqueued("chat not created")
      }
      val params =
        buildJsonObject {
          put("key", JsonPrimitive(settingsKey.sessionKey))
          settingsKey.ownerAgentId?.let { put("agentId", JsonPrimitive(it)) }
          when (change) {
            is SessionSettingsChange.Model -> {
              put("model", change.ref?.let(::JsonPrimitive) ?: JsonNull)
            }

            is SessionSettingsChange.Thinking -> {
              put("thinkingLevel", JsonPrimitive(change.level))
            }

            is SessionSettingsChange.Permission -> {
              put("permissionMode", change.mode?.wireValue?.let(::JsonPrimitive) ?: JsonNull)
              put("expectedSessionId", JsonPrimitive(change.expectedSessionId))
              put("expectedPermissionMode", change.expectedPermissionMode?.wireValue?.let(::JsonPrimitive) ?: JsonNull)
            }

            is SessionSettingsChange.FastMode -> {
              put("fastMode", change.mode?.toWireJson() ?: JsonNull)
            }

            is SessionSettingsChange.Tools -> {
              put("toolOverrides", change.overrides ?: JsonNull)
              put("expectedSessionId", JsonPrimitive(change.expectedSessionId))
              put("expectedToolOverrides", change.expectedOverrides ?: JsonNull)
            }
          }
        }
      val response =
        capturedLease.request("sessions.patch", params.toString()) { enqueue ->
          // GatewaySession holds its physical-connection lock here. Events during
          // transport waiting precede this write; only successful enqueue records dispatch.
          synchronized(gatewayScopeApplyLock) {
            if (!ownsLane()) throw GatewayRequestNotEnqueued("session settings owner changed")
            if (change is SessionSettingsChange.Model && lane.confirmed.modelSelectionLocked == true) {
              throw GatewayRequestNotEnqueued("Model selection is locked for this session.")
            }
            if (change is SessionSettingsChange.Permission) {
              if (!canSetSessionPermissionMode()) throw GatewayRequestNotEnqueued("Update the Gateway to change session permissions.")
              if (_sessions.value.firstOrNull { it.key == settingsKey.sessionKey }?.sessionId != change.expectedSessionId) {
                throw GatewayRequestNotEnqueued("Refresh this chat before changing permissions.")
              }
            }
            enqueue()
            lane.reconciliation = null
            dispatchObservation = lane.observation
            queued.thinkingIntent?.dispatched = true
          }
        }
      val resolution = parseSessionSettingsPatchResolution(response, settingsKey.sessionKey)
      succeeded = true
      if (change is SessionSettingsChange.Model) change.ref?.let(recordModelRecent)
      var acknowledgedEntry: ChatSessionEntry? = null
      publishGatewayState(capturedLease, { ownsLane() && dispatchObservation === lane.observation }) {
        acknowledgedEntry = applyAcceptedSessionSettings(queued, change, resolution)
        dispatchObservation = null
      }
      acknowledgedEntry?.let { acknowledgeUnreadIfNeeded(it.key, it, requireActive = true) }
      true
    } catch (err: CancellationException) {
      throw err
    } catch (err: Throwable) {
      succeeded = false
      publishGatewayState(lease, ::ownsLane) {
        updateLocalizedErrorText(
          err.message?.let(::verbatimText)
            ?: when (change) {
              is SessionSettingsChange.Model -> nativeText("Could not update model.")
              is SessionSettingsChange.Thinking -> nativeText("Could not update thinking level.")
              is SessionSettingsChange.Permission -> nativeText("Could not update permissions.")
              is SessionSettingsChange.FastMode -> nativeText("Could not update fast mode.")
              is SessionSettingsChange.Tools -> nativeText("Could not update this chat’s tools.")
            },
        )
      }
      false
    } finally {
      synchronized(gatewayScopeApplyLock) {
        // A saved write may still reject, or its reply may lose the physical lease.
        // Keep Send gated until the logical session's exact settings read succeeds.
        if (ownsLane() && dispatchObservation != null) lane.needsRefresh = true
        finishThinkingIntent(queued)
      }
      // Cancellation releases this caller, not its position in the queue. Later
      // mutations and readers must still wait for a surviving predecessor.
      val previous = queued.previous
      if (previous == null) {
        completeSessionSettingsMutation(queued, succeeded)
      } else {
        previous.invokeOnCompletion { completeSessionSettingsMutation(queued, succeeded) }
      }
    }
  }

  private fun completeSessionSettingsMutation(
    queued: QueuedSessionSettingsMutation,
    succeeded: Boolean,
  ) {
    val settingsKey = queued.settingsKey
    val lane = queued.lane
    var drainedLane = false
    var ready = succeeded
    val reconciliation =
      synchronized(gatewayScopeApplyLock) {
        if (pendingSettingsMutations[settingsKey] !== lane) ready = false
        if (
          pendingSettingsMutations[settingsKey] === lane &&
          lane.tail === queued.pending &&
          lane.needsRefresh &&
          settingsKey == sessionSettingsKey(settingsKey.sessionKey) &&
          settingsKey.ownerAgentId != null &&
          settingsKey.ownerAgentId == resolveAgentIdForSessionKey(_sessionKey.value)
        ) {
          incrementSettingsMutationRevision(settingsKey.gatewayScope)
          SessionSettingsCompletion(queued.pending, succeeded).also { lane.reconciliation = it }
        } else {
          drainedLane = removeCompletedSessionSettingsLane(settingsKey, lane, queued.pending)
          null
        }
      }
    if (reconciliation != null) {
      // The exact session read owns readiness; a filtered drawer page cannot
      // establish whether this session exists or supply its model capabilities.
      scope.launch { reconcileSessionSettings(settingsKey, lane, reconciliation) }
    } else {
      queued.pending.complete(ready)
      if (drainedLane && ready && _healthOk.value) requestOutboxFlush()
    }
  }

  private fun removeCompletedSessionSettingsLane(
    settingsKey: SessionSettingsKey,
    lane: SessionSettingsLane,
    pending: CompletableDeferred<Boolean>,
  ): Boolean {
    if (pendingSettingsMutations[settingsKey] !== lane) return false
    incrementSettingsMutationRevision(settingsKey.gatewayScope)
    val drained = lane.tail === pending && pendingSettingsMutations.remove(settingsKey, lane)
    publishPendingSessionSettingsKeys()
    pruneSettingsMutationRevision(settingsKey.gatewayScope)
    return drained
  }

  private fun retryFailedSessionSettingsReconciliations(
    gatewayScope: ChatCacheScope?,
    ownerAgentId: String,
  ) {
    val retries =
      synchronized(gatewayScopeApplyLock) {
        pendingSettingsMutations.mapNotNull { (key, lane) ->
          if (key.gatewayScope != gatewayScope || key.ownerAgentId != ownerAgentId) return@mapNotNull null
          val previous = lane.reconciliation ?: return@mapNotNull null
          if (!previous.pending.isCompleted || lane.tail !== previous.pending) return@mapNotNull null
          // Replace only failed readiness, never a running write or a queued successor.
          val completion = SessionSettingsCompletion(CompletableDeferred(), succeeded = true)
          lane.tail = completion.pending
          lane.reconciliation = completion
          incrementSettingsMutationRevision(gatewayScope)
          Triple(key, lane, completion)
        }
      }
    retries.forEach { (key, lane, completion) ->
      scope.launch { reconcileSessionSettings(key, lane, completion) }
    }
  }

  private suspend fun reconcileSessionSettings(
    settingsKey: SessionSettingsKey,
    lane: SessionSettingsLane,
    completion: SessionSettingsCompletion,
  ) {
    val ownerAgentId = settingsKey.ownerAgentId ?: return
    val refresh = SessionSettingsRead(settingsKey.gatewayScope, ownerAgentId)
    var ready = false

    fun ownsReconciliation(): Boolean = pendingSettingsMutations[settingsKey] === lane && lane.reconciliation === completion

    fun ownerIsCurrent(): Boolean =
      settingsKey == sessionSettingsKey(settingsKey.sessionKey) &&
        ownerAgentId == resolveAgentIdForSessionKey(_sessionKey.value)

    synchronized(gatewayScopeApplyLock) { activeSessionReads.add(refresh) }
    try {
      val lease = captureRequestLease(settingsKey.gatewayScope) ?: throw GatewayRequestNotEnqueued("not connected")
      val params =
        sessionRequestParams(settingsKey.sessionKey, ownerAgentId) {
          put("limit", JsonPrimitive(1))
        }
      while (true) {
        var settingsRevision = 0L
        val response =
          lease.request("chat.history", params.toString()) { enqueue ->
            synchronized(gatewayScopeApplyLock) {
              if (!ownsReconciliation() || !ownerIsCurrent()) throw GatewayRequestNotEnqueued("session settings owner changed")
              refresh.settingsSnapshots.clear()
              settingsRevision = settingsMutationRevision(settingsKey.gatewayScope)
              enqueue()
            }
          }
        val root = json.parseToJsonElement(response).asObjectOrNull() ?: error("invalid chat.history response")
        // Store lookup failures also return defaults without a durable identity.
        // Only explicit deletion events/responses authorize purging local state.
        if (root["sessionId"].asStringOrNull().isNullOrBlank()) error("missing durable session identity")
        val info = parseSessionEntry(root["sessionInfo"].asObjectOrNull(), settingsKey.sessionKey) ?: error("missing session settings")
        val thinkingLevel = root.nonBlankString("thinkingLevel")
        val entry = if (thinkingLevel == null) info else info.copy(thinkingLevel = thinkingLevel)
        val entryOwner = resolveAgentIdFromMainSessionKey(entry.key) ?: entry.ownerAgentId ?: ownerAgentId
        if (entry.key != settingsKey.sessionKey || entryOwner != ownerAgentId) error("session settings owner changed")
        publishGatewayState(lease) {
          if (!ownsReconciliation() || !ownerIsCurrent()) return@publishGatewayState
          if (
            settingsRevision != settingsMutationRevision(settingsKey.gatewayScope) ||
            refresh.hasConflictingSettings(listOf(entry))
          ) {
            return@publishGatewayState
          }
          // This read owns settings, not transcript/run/usage publication.
          val current = _sessions.value.firstOrNull { it.key == settingsKey.sessionKey } ?: lane.confirmed
          val settings = mergeChatSessionSettings(current, entry, authoritativeSessionSettings = true)
          upsertSessionEntry(settings.copy(ownerAgentId = ownerAgentId), replace = true, authoritativeSessionSettings = true)
          lane.needsRefresh = false
          lane.reconciliation = null
          removeCompletedSessionSettingsLane(settingsKey, lane, completion.pending)
          if (_errorText.value == sessionSettingsRefreshError) updateErrorText(null)
          ready = true
        }
        if (ready) return
        if (!lease.isCurrent() || !synchronized(gatewayScopeApplyLock) { ownsReconciliation() && ownerIsCurrent() }) return
      }
    } catch (err: CancellationException) {
      throw err
    } catch (_: Throwable) {
      // Readiness fails independently of the already accepted settings write.
    } finally {
      val retired =
        synchronized(gatewayScopeApplyLock) {
          activeSessionReads.remove(refresh)
          val retired =
            if (ownsReconciliation() && !ownerIsCurrent()) {
              retireSessionSettingsLanes { key, candidate -> key == settingsKey && candidate === lane }
            } else {
              if (ownsReconciliation() && !ready) updateLocalizedErrorText(sessionSettingsRefreshError)
              emptyList()
            }
          pruneSettingsMutationRevision(settingsKey.gatewayScope)
          retired
        }
      // Resume outside the data/physical locks; successors retain their queue position.
      completion.pending.complete(ready && completion.succeeded)
      retired.forEach { it.complete(false) }
      if (ready && completion.succeeded && _healthOk.value) requestOutboxFlush()
    }
  }

  private fun retireSessionSettingsLanes(
    shouldRetire: (SessionSettingsKey, SessionSettingsLane) -> Boolean,
  ): List<CompletableDeferred<Boolean>> {
    val retired = linkedSetOf<CompletableDeferred<Boolean>>()
    for ((key, lane) in pendingSettingsMutations) {
      if (shouldRetire(key, lane) && pendingSettingsMutations.remove(key, lane)) {
        lane.thinkingIntent = null
        incrementSettingsMutationRevision(key.gatewayScope)
        pruneSettingsMutationRevision(key.gatewayScope)
        retired += lane.tail
        lane.reconciliation?.pending?.let(retired::add)
      }
    }
    if (retired.isNotEmpty()) publishPendingSessionSettingsKeys()
    return retired.toList()
  }

  private fun finishThinkingIntent(queued: QueuedSessionSettingsMutation) {
    if (queued.thinkingIntent == null || queued.lane.thinkingIntent !== queued.thinkingIntent) return
    queued.lane.thinkingIntent = null
    if (
      queued.settingsKey == sessionSettingsKey(queued.settingsKey.sessionKey) &&
      queued.settingsKey.sessionKey == _sessionKey.value
    ) {
      publishSelectedSessionSettings(queued.lane.confirmed)
    }
  }

  private fun incrementSettingsMutationRevision(gatewayScope: ChatCacheScope?) {
    settingsMutationRevisions[gatewayScope] = (settingsMutationRevisions[gatewayScope] ?: 0L) + 1L
  }

  private fun settingsMutationRevision(gatewayScope: ChatCacheScope?): Long = settingsMutationRevisions[gatewayScope] ?: 0L

  private fun publishPendingSessionSettingsKeys() {
    _pendingSessionSettingsKeys.value = pendingSettingsMutations.keys.mapTo(linkedSetOf()) { it.sessionKey }
  }

  private fun pruneSettingsMutationRevision(gatewayScope: ChatCacheScope?) {
    // A drained revision only matters while an in-flight session read can
    // compare it. Retired connection generations must not accumulate forever.
    if (
      pendingSettingsMutations.keys.none { it.gatewayScope == gatewayScope } &&
      activeSessionReads.none { it.gatewayScope == gatewayScope }
    ) {
      settingsMutationRevisions.remove(gatewayScope)
    }
  }

  private suspend fun waitForPendingSessionSettings(settingsKey: SessionSettingsKey): Boolean {
    var pending = pendingSettingsMutations[settingsKey]?.tail ?: return true
    while (true) {
      if (!pending.await()) return false
      val next = pendingSettingsMutations[settingsKey]?.tail
      if (next == null || next === pending) return true
      pending = next
    }
  }

  private suspend fun waitForPendingSessionSettings(gatewayScope: ChatCacheScope?) {
    while (true) {
      val pending =
        synchronized(gatewayScopeApplyLock) {
          pendingSettingsMutations
            .filter { (key, lane) -> key.gatewayScope == gatewayScope && !lane.tail.isCompleted }
            .values
            .map { it.tail }
        }
      if (pending.isEmpty()) return
      pending.forEach { it.await() }
    }
  }

  internal suspend fun resolveSessionSelection(
    owner: ChatAgentSessionSelectionOwner,
    mainSessionKey: String,
  ): ChatAgentSessionSelection? {
    val (requestScope, remembered, rememberedSessionId) =
      synchronized(gatewayScopeApplyLock) {
        val choice = lastSelectedChatSessionByOwner[owner]
        // History may update this choice during discovery; compare its entry-time identity.
        Triple(currentCacheScope(), choice, choice?.observedSessionId)
      }
    val rememberedKey = remembered?.key
    val target =
      runCatchingCancellable {
        val candidates = fetchSessionSelectionCandidates(owner.agentId) ?: return null
        val candidate = selectChatAgentSessionKey(candidates, owner.agentId, rememberedKey, mainSessionKey)
        if (rememberedKey == null || candidate == rememberedKey) {
          candidate
        } else {
          // Recent pages cannot prove absence. History accepts the captured agent
          // for unscoped keys, unlike sessions.describe, and must identify a real row.
          check(requestScope != null && requestScope.gatewayId == owner.gatewayStableId)
          val params =
            sessionRequestParams(rememberedKey, owner.agentId) {
              put("limit", JsonPrimitive(1))
            }
          val history = requestGatewayJson(requestScope.gatewayId, "chat.history", params).asObjectOrNull()
          val entry = parseSessionEntry(history?.get("sessionInfo").asObjectOrNull()) ?: error("session description unavailable")
          check(entry.sessionId != null && entry.key == rememberedKey && (entry.ownerAgentId == null || entry.ownerAgentId == owner.agentId))
          when (entry.archived) {
            true -> candidate
            false -> rememberedKey
            null -> error("session description has no archive state")
          }
        }
      }.getOrNull()
    return ChatAgentSessionSelection(requestScope, remembered, rememberedSessionId, target)
  }

  internal fun restoreSessionSelection(
    owner: ChatAgentSessionSelectionOwner,
    selection: ChatAgentSessionSelection,
    mainSessionKey: String,
  ) {
    synchronized(gatewayScopeApplyLock) {
      if (
        selection.gatewayScope != currentCacheScope() ||
        lastSelectedChatSessionByOwner[owner] !== selection.rememberedSession ||
        selection.rememberedSession?.observedSessionId != selection.rememberedSessionId
      ) {
        return
      }
      val target = selection.targetSessionKey
      if (target == null) {
        updateLocalizedErrorText(nativeText("Could not restore the last chat. Select a chat from the sidebar."))
        return
      }
      if (selection.rememberedSession != null && target != selection.rememberedSession.key) {
        lastSelectedChatSessionByOwner.remove(owner, selection.rememberedSession)
      }
      if (target != mainSessionKey) switchSession(target, owner.agentId, rememberSelection = false)
    }
  }

  internal fun homeSessionKey(selectedAgentId: String? = null): String? {
    val routing = sessionRouting()
    if (routing?.mainSessionKey == "global") return "global"
    val agentId = selectedAgentId ?: resolveAgentIdForSessionKey(_sessionKey.value) ?: return routing?.mainSessionKey
    if (routing == null) {
      val home =
        _sessions.value.firstOrNull {
          it.isMain == true && (resolveAgentIdFromMainSessionKey(it.key) ?: it.ownerAgentId) == agentId
        }
      return home?.key
    }
    val mainKey = routing.mainKey?.takeIf { it.isNotBlank() } ?: "main"
    return "agent:$agentId:$mainKey"
  }

  /** Switches to another gateway chat session and starts a fresh history load. */
  fun switchSession(
    sessionKey: String,
    ownerAgentId: String? = null,
    rememberSelection: Boolean = true,
  ) {
    val key = normalizeRequestedSessionKey(sessionKey)
    val owner = normalizeSessionSelectionOwner(key, ownerAgentId)
    prepareSessionSelection(key)
    val generation =
      synchronized(gatewayScopeApplyLock) {
        if (rememberSelection) rememberSelectedChatSession(key, owner)
        if (key == _sessionKey.value && owner == _sessionOwnerAgentId.value) return
        beginHistoryLoad(key, ownerAgentId = owner, refreshSessions = false)
      }
    bootstrap(sessionKey = key, generation = generation)
  }

  private fun rememberSelectedChatSession(
    key: String,
    ownerAgentId: String?,
  ) {
    val agentId = ownerAgentId ?: effectiveDefaultAgentId() ?: return
    val sessionId = _sessionId.value.takeIf { key == _sessionKey.value && agentId == resolveAgentIdForSessionKey(key) }
    lastSelectedChatSessionByOwner[ChatAgentSessionSelectionOwner(currentCacheScope()?.gatewayId, agentId)] = RememberedChatSession(key, sessionId)
  }

  private fun prepareSessionSelection(key: String) {
    if (key != unreadPatchSessionKey) {
      unreadPatchSessionKey = key
      unreadActivationObserved = false
      unreadActivationMarkedUnreadAt = null
      unreadPatchRequested = false
    }
    acknowledgeUnreadIfNeeded(key, _sessions.value.firstOrNull { it.key == key })
  }

  private fun beginHistoryLoad(
    key: String,
    ownerAgentId: String?,
    markLoading: Boolean = true,
    rememberSelection: Boolean = false,
    refreshHealth: Boolean = true,
    refreshSessions: Boolean = true,
  ): Long {
    val owner = normalizeSessionSelectionOwner(key, ownerAgentId)
    // Commit selection and its reset together: a newer IO refresh must not finish
    // between publishing this generation and clearing its readiness or run state.
    val (generation, selectionChanged) =
      synchronized(gatewayScopeApplyLock) {
        val generation = historyLoadGeneration.incrementAndGet()
        clearLiveRunUi()
        clearHistoryWindow()
        clearSideAnswers()
        val changed = _sessionKey.value != key || _sessionOwnerAgentId.value != owner
        if (changed) chatSelectionGeneration.update { it + 1 }
        val previousAgent = resolveAgentIdForSessionKey(_sessionKey.value)
        _sessionKey.value = key
        _sessionOwnerAgentId.value = owner
        if (previousAgent != resolveAgentIdForSessionKey(key)) {
          rosterAgentGeneration.incrementAndGet()
          clearSessionWindowWake()
        }
        pendingHealthRefresh = if (refreshHealth) HealthRefresh(generation, force = true, refreshSessions = refreshSessions) else null
        retireSessionSettingsLanes { settingsKey, lane ->
          lane.reconciliation?.pending?.isCompleted == true &&
            (settingsKey.gatewayScope != currentCacheScope() || settingsKey.ownerAgentId != resolveAgentIdForSessionKey(key))
        }
        _messages.value = emptyList()
        _messagesFromCache.value = false
        clearSessionReactions()
        if (changed) {
          resetSwarmProgress()
          sessionBranchesRefreshGeneration.incrementAndGet()
          sessionBranchSwitchGeneration.incrementAndGet()
          sessionBranchSwitchClaimed.set(false)
          _sessionBranches.value = emptyList()
          _sessionBranchesLoading.value = false
          _sessionBranchSwitching.value = false
          clearProgressCard()
        }
        val activeAgentId = resolveAgentIdForSessionKey(key)
        publishSessions(
          reconcileGlobalObserverDigestOwner(
            // Unscoped keys can name different sessions for each agent. Retire the
            // old owner's rows before history, settings intents, or events can merge.
            _sessions.value.filter { activeAgentId == null || it.ownerAgentId == activeAgentId },
            activeAgentId = activeAgentId,
            adoptOwnerless = false,
          ),
        )
        applyThinkingMetadata(_sessions.value.firstOrNull { it.key == key })
        _selectedModelRef.value = null
        _defaultModelRef.value = null
        lastHandledTerminalRunId = null
        val nextMetadataScope = currentChatMetadataScope()
        if (chatMetadataScope != nextMetadataScope) {
          retireChatMetadataRefresh()
          clearChatMetadata(nextMetadataScope)
          disableSwarmProgress()
        }
        updateErrorText(null)
        _healthOk.value = false
        liveHistoryMarker = null
        clearPendingRuns()
        _sessionId.value = null
        if (rememberSelection) rememberSelectedChatSession(key, owner)
        _historyLoading.value = markLoading
        restorePendingRunProjectionsForCurrentOwner()
        generation to changed
      }
    if (selectionChanged) refreshProgressCard()
    return generation
  }

  private fun currentHistoryOwner(): ChatTranscriptHistoryRefresh.Owner =
    ChatTranscriptHistoryRefresh.Owner(
      _sessionKey.value,
      historyLoadGeneration.get(),
      currentCacheScope(),
      resolveAgentIdForSessionKey(_sessionKey.value),
      currentDefaultAgentRevision().takeIf { activeSessionTracksDefaultAgent(_sessionKey.value) },
    )

  private fun clearSideAnswers() {
    if (sideAnswerState.value.isEmpty()) return
    _messages.value = _messages.value.filterNot { it.id in sideAnswerState.value }
    sideAnswerState.value = emptyMap()
  }

  // Side questions are live display rows, not pending sends or cached transcript entries.
  private fun localDisplayMessages(): Collection<ChatMessage> =
    if (sideAnswerState.value.isEmpty()) {
      optimisticMessagesByRunId.values
    } else {
      optimisticMessagesByRunId.values + _messages.value.filter { it.id in sideAnswerState.value }
    }

  private fun clearHistoryWindow() {
    historyWindow = null
    historyPagingMutable.value = ChatHistoryPaging()
  }

  /** Page reads never reconcile branch/run/outbox state from an older slice. */
  internal fun loadHistoryPage(older: Boolean) = loadHistoryPage(if (older) ChatHistoryPart.Older else ChatHistoryPart.Newer)

  internal fun loadHistoryPage(part: ChatHistoryPart) {
    val window =
      synchronized(gatewayScopeApplyLock) {
        val current = currentHistoryOwner()
        val window = historyWindow?.takeIf { it.owner == current } ?: return
        if (window.needsDefaults) {
          // Retry the authoritative refresh before admitting another paging request.
          if (!_historyLoading.value) refreshHistoryForRecovery(invalidateDefaultModel = true)
          return
        }
        if (window.paging) return
        if (window.history.cursorFor(part) == null) return
        historyWindow = window.copy(paging = true)
        historyPagingMutable.value = historyPagingMutable.value.copy(loading = true, failed = false, part = part)
        window
      }
    val owner = window.owner
    scope.launch {
      try {
        window.mutex.withLock {
          val seen = mutableSetOf<String>()
          while (true) {
            val window =
              synchronized(gatewayScopeApplyLock) {
                historyWindow?.takeIf { it.owner == owner && owner == currentHistoryOwner() }
              } ?: return@withLock
            val cursor = window.history.cursorFor(part) ?: return@withLock
            if (!seen.add(cursor)) error("History returned a repeated page boundary. Refresh chat to retry.")
            val params =
              sessionRequestParams(owner.sessionKey, checkNotNull(owner.agentId)) {
                put("cursor", JsonPrimitive(cursor))
              }.toString()
            val lease = captureRequestLease(owner.gatewayScope) ?: throw GatewayRequestNotEnqueued("not connected")
            val response =
              lease.request("chat.history", params) { enqueue ->
                synchronized(gatewayScopeApplyLock) {
                  if (owner != currentHistoryOwner()) throw GatewayRequestNotEnqueued("history owner changed")
                  enqueue()
                }
              }
            val page = parseHistory(response, owner.sessionKey, window.history.messages, directional = true)
            if (page.sessionId != window.history.sessionId) throw InvalidHistoryCursor()
            val nextCursor = if (part == ChatHistoryPart.Newer) page.newerCursor else page.olderCursor
            if (nextCursor != null && nextCursor in seen) error("History returned a repeated page boundary. Refresh chat to retry.")
            var added = false
            val applied =
              publishGatewayState(lease, { owner == currentHistoryOwner() }) {
                val current = historyWindow?.takeIf { it.owner == owner && it.history === window.history } ?: return@publishGatewayState false
                val older = part == ChatHistoryPart.Older
                val merged =
                  if (part == ChatHistoryPart.Gap) {
                    val filled = current.history.fillGap(page) ?: throw InvalidHistoryCursor()
                    filled.copy(messages = composeChatHistoryActivity(filled.messages))
                  } else {
                    current.history.copy(
                      messages = composeChatHistoryActivity(mergeHistoryMessages(current.history.messages, page.messages, older)),
                      olderCursor = if (older) page.olderCursor else current.history.olderCursor,
                      olderComplete = if (older) page.olderComplete else current.history.olderComplete,
                      loadedOlder = older || current.history.loadedOlder,
                      newerCursor = if (older) current.history.newerCursor else page.newerCursor,
                      // An older page's reverse cursor describes the page, not our tail.
                      deltaCursor = if (older) current.history.deltaCursor else page.deltaCursor ?: current.history.deltaCursor,
                    )
                  }
                val messages = merged.messages
                added = messages.size > current.history.messages.size
                historyWindow = current.copy(history = merged)
                _messages.value = mergeOptimisticMessages(mergeHistoryMessages(messages, current.liveMessages), localDisplayMessages())
                historyPagingMutable.value = merged.paging(loading = true, part = part)
                enqueueTranscriptCacheWrite(owner.gatewayScope, checkNotNull(owner.agentId), owner.sessionKey, merged.belowGap().messages, null)
                true
              }
            if (applied != true || (part != ChatHistoryPart.Newer && added) || nextCursor == null) return@withLock
            // Hidden/duplicate-only pages still advance. Keep walking until visible
            // content or exhaustion; transport awaits remain cancellation points.
          }
        }
      } catch (err: CancellationException) {
        throw err
      } catch (_: InvalidHistoryCursor) {
        synchronized(gatewayScopeApplyLock) {
          if (owner == currentHistoryOwner()) refreshHistoryForRecovery(reopenWindow = true)
        }
      } catch (_: Throwable) {
        synchronized(gatewayScopeApplyLock) {
          if (owner == currentHistoryOwner()) historyPagingMutable.value = historyPagingMutable.value.copy(failed = true)
        }
      } finally {
        synchronized(gatewayScopeApplyLock) {
          if (owner == currentHistoryOwner()) {
            historyWindow = historyWindow?.copy(paging = false)
            historyPagingMutable.value = historyPagingMutable.value.copy(loading = false)
          }
        }
      }
    }
  }

  private fun hasCurrentHistorySnapshot(sessionKey: String): Boolean {
    val marker = liveHistoryMarker ?: return false
    // Same-session load may skip refresh only for the exact live snapshot that
    // applied in the active generation. Cached or stale lifecycle state must refetch.
    return marker.sessionKey == sessionKey &&
      marker.generation == historyLoadGeneration.get() &&
      marker.sessionId == _sessionId.value &&
      !_messagesFromCache.value
  }

  internal fun normalizeRequestedSessionKey(sessionKey: String): String {
    val key = sessionKey.trim()
    if (key.isEmpty()) return appliedMainSessionKey
    if (key == "main" && appliedMainSessionKey != "main") return appliedMainSessionKey
    return key
  }

  internal fun matchesDesktopCommand(
    sessionKey: String,
    agentId: String,
  ): Boolean {
    val currentKey = normalizeRequestedSessionKey(_sessionKey.value)
    return normalizeRequestedSessionKey(sessionKey) == currentKey && agentId == resolveAgentIdForSessionKey(currentKey)
  }

  internal fun selectedTalkTarget(): SelectedTalkTarget =
    synchronized(gatewayScopeApplyLock) {
      SelectedTalkTarget(currentCacheScope()?.gatewayId, selectedTalkSessionKey(), _sessionKey.value)
    }

  internal fun isProvisionalTalkTarget(
    gatewayId: String?,
    sessionKey: String,
  ): Boolean =
    synchronized(gatewayScopeApplyLock) {
      gatewayId != null && gatewayId == currentCacheScope()?.gatewayId &&
        sessionKey == selectedTalkSessionKey() && hasCurrentHistorySnapshot(_sessionKey.value) &&
        _sessionId.value == null && _messages.value.isEmpty()
    }

  private fun selectedTalkSessionKey(): String {
    val key = _sessionKey.value
    val routing = sessionRouting()
    if (key.equals("unknown", true) || (key.equals("global", true) && routing?.mainSessionKey != "global")) return key
    if (resolveAgentIdFromMainSessionKey(key) != null) return key
    val owner = _sessionOwnerAgentId.value ?: effectiveDefaultAgentId() ?: return if (key == "main") routing?.mainSessionKey ?: key else key
    // Bind the owner before Gateway alias resolution, even when the store is global.
    val mainKey = routing?.mainKey?.takeIf { it.isNotBlank() } ?: "main"
    val suffix = if (key == "global" || key == "main") mainKey else key
    return "agent:$owner:$suffix"
  }

  private fun normalizeSessionSelectionOwner(
    sessionKey: String,
    ownerAgentId: String?,
  ): String? =
    resolveAgentIdFromMainSessionKey(sessionKey)
      ?: ownerAgentId?.trim()?.takeIf { it.isNotEmpty() }

  private fun resolveAgentIdForSessionKey(parentKey: String): String? =
    resolveAgentIdFromMainSessionKey(parentKey)
      ?: _sessionOwnerAgentId.value
      ?: effectiveDefaultAgentId()

  private fun activeSessionTracksDefaultAgent(sessionKey: String): Boolean = resolveAgentIdFromMainSessionKey(sessionKey) == null && _sessionOwnerAgentId.value == null

  internal suspend fun wasOutboxCommandAdmitted(id: String): Boolean = commandOutbox.wasAdmitted(id)

  internal fun isCurrentComposerOwner(expectedOwner: ChatComposerOwner): Boolean {
    val cacheScope = currentCacheScope()
    val effectiveSessionKey = normalizeRequestedSessionKey(_sessionKey.value)
    if (effectiveSessionKey == "main" && _sessionOwnerAgentId.value == null) return false
    return expectedOwner.matches(cacheScope, effectiveSessionKey)
  }

  internal suspend fun sendMessageAwaitAcceptance(
    message: String,
    thinkingLevel: String,
    attachments: List<OutgoingAttachment>,
    expectedOwner: ChatComposerOwner? = null,
    idempotencyKey: String? = null,
    mentions: List<ChatHumanMention> = emptyList(),
    canAdmit: () -> Boolean = { true },
    followUpMode: ChatFollowUpMode = ChatFollowUpMode.Automatic,
    replyToId: String? = null,
    onSaved: () -> Unit = {},
  ): Boolean {
    admittingMessageIdState.value = idempotencyKey
    try {
      return admitMessage(message, thinkingLevel, attachments, expectedOwner, idempotencyKey, mentions, canAdmit, followUpMode, replyToId, onSaved)
    } finally {
      admittingMessageIdState.compareAndSet(idempotencyKey, null)
    }
  }

  private suspend fun admitMessage(
    message: String,
    thinkingLevel: String,
    attachments: List<OutgoingAttachment>,
    expectedOwner: ChatComposerOwner?,
    idempotencyKey: String?,
    mentions: List<ChatHumanMention>,
    canAdmit: () -> Boolean,
    followUpMode: ChatFollowUpMode,
    replyToId: String?,
    onSaved: () -> Unit,
  ): Boolean {
    val sendCacheScope = currentCacheScope()
    val sendSelectionGeneration = chatSelectionGeneration.value
    val trimmed = message.trim()
    if (trimmed.isEmpty() && attachments.isEmpty()) return false
    val sessionKey = _sessionKey.value
    val effectiveSessionKey = normalizeRequestedSessionKey(sessionKey)
    // Owner-aware UI sends must wait for Android's device-scoped main key. The legacy `main`
    // alias is resolved by the gateway's mutable default agent and cannot be routed immutably.
    if (expectedOwner != null && !isCurrentComposerOwner(expectedOwner)) return false
    val routingOwner =
      resolveChatComposerRoutingOwner(
        gatewayStableId = sendCacheScope?.gatewayId,
        gatewayDefaultAgentId = _sessionOwnerAgentId.value ?: effectiveDefaultAgentId(),
        sessionKey = effectiveSessionKey,
        mainSessionKey = appliedMainSessionKey,
      )
        ?: return false
    if (expectedOwner != null && expectedOwner != routingOwner) return false
    val capturedOwner = expectedOwner ?: routingOwner
    val rename =
      if (sendCacheScope != null && queuedRenameTitle(trimmed) != null) {
        val expected = synchronized(gatewayScopeApplyLock) { selectedManualTitle?.takeIf { it.owner == capturedOwner } }
        QueuedRename(sendCacheScope.gatewayId, expected, if (_healthOk.value) captureRequestLease(sendCacheScope) else null)
      } else {
        null
      }
    val tracksDefaultAgent = activeSessionTracksDefaultAgent(effectiveSessionKey)
    val sendDefaultAgentRevision = currentDefaultAgentRevision()

    fun isCapturedOwnerCurrent(): Boolean = capturedOwner.matches(currentCacheScope(), _sessionKey.value)

    fun ownsCapturedUi(): Boolean =
      chatSelectionGeneration.value == sendSelectionGeneration &&
        (!tracksDefaultAgent || currentDefaultAgentRevision() == sendDefaultAgentRevision) &&
        isCapturedOwnerCurrent()

    // Session settings and sends share one ordering boundary; the first post-selection turn
    // must not leave with stale model or thinking state while sessions.patch is in flight.
    if (!waitForPendingSessionSettings(sessionSettingsKey(sessionKey))) return false
    if (!canAdmit() || !ownsCapturedUi()) return false
    if (selectedChatModelSendBlockingReason(_healthOk.value, _selectedModelRef.value, _modelCatalog.value) != null) return false
    // agent-command.ts throws for explicit unsupported levels, so hidden controls must send off.
    // Applied at enqueue time too so durable rows never persist a level the selected model
    // rejects; reconnect flushes with a cleared catalog fail open, matching pre-gating behavior.
    val thinking =
      if (shouldSendThinkingLevel()) {
        normalizeThinking(thinkingLevel)
      } else {
        "off"
      }
    val text = if (trimmed.isEmpty() && attachments.isNotEmpty()) CHAT_ATTACHMENT_PLACEHOLDER_TEXT else trimmed

    // Every send is journaled before the composer clears or any network attempt can lose
    // ownership; the durable row is the single recovery owner across process death.
    val journaled =
      enqueueDurableSend(
        outboxScope = sendCacheScope,
        rename = rename,
        sessionKey = normalizeRequestedSessionKey(sessionKey),
        text = text,
        thinkingLevel = thinking,
        attachments = attachments,
        canPublishUi = ::ownsCapturedUi,
        canAdmit = canAdmit,
        ownerAgentId = capturedOwner.agentId,
        idempotencyKey = idempotencyKey,
        mentions = mentions.afterTrim(message),
        delivery = sendDelivery(followUpMode, text, ChatOutboxScope(effectiveSessionKey, capturedOwner.agentId.trim().lowercase())).copy(replyToId = replyToId),
      ) ?: return false
    if (!ownsCapturedUi()) {
      // Restore the draft only when the still-queued row is atomically removed. A reconnect
      // flush may already own it; then the durable row remains the single input owner.
      val deleted =
        runCatchingCancellable {
          commandOutbox.deleteIfQueued(journaled.id)
        }.getOrDefault(false)
      publishOutbox()
      return !deleted
    }
    // The phone owns the message from here on, so the editor is free for the next one.
    onSaved()
    if (!_healthOk.value) {
      // Captured for reconnect: the queued bubble is visible and flush delivers it later.
      return true
    }
    if (
      (rename != null && rename.liveIntent?.isCurrent() != true) ||
      journaled.outboxScope()?.let { isOutboxBranchReconciled(sendCacheScope, it) } != true
    ) {
      // A remote branch mutation invalidates ownership before its async refresh starts.
      // Keep new input durable, but let the reconciled FIFO lane decide its branch.
      requestOutboxFlush()
      return true
    }
    // The startup recovery sweep flips every 'sending' row to delivery-unconfirmed. Claiming
    // only after it completes means the sweep can never hit this live dispatch; a failed
    // sweep leaves the row queued so reconnect flush owns delivery instead.
    outboxRecoveryJob.join()
    if (!recoverInterruptedOutboxSends()) {
      _healthOk.value = false
      publishOutbox()
      return true
    }
    val journaledScope = journaled.outboxScope()
    val waitsHere = journaledScope != null && waitsForReply(journaled) && holdForReply(journaledScope)
    if (waitsHere || sessionHasDurableBacklog(journaled)) {
      // An older row for this session is still queued or unresolved; a direct dispatch
      // would reorder the conversation, so the FIFO flush owns delivery.
      requestOutboxFlush()
      return true
    }
    // Atomically claim the row for this direct dispatch: a vanished row (user delete) or a
    // concurrent flush claim must not lead to a second send of the same idempotency key.
    val sentSessionId = resendableSessionId(journaled)
    val claimed =
      claimOutboxRowOrNull(journaled, currentCacheScope()?.connectionGeneration, retryCount = 0, lastError = null, sentSessionId = sentSessionId)
    publishOutbox()
    if (claimed == null) {
      // The claim could not be made durable, so the admitted row still has no dispatcher.
      // Hand delivery to the flush lane instead of reporting success with no active owner.
      requestOutboxFlush()
      return true
    }
    if (claimed == 0) return true

    val runId = journaled.id
    val projection =
      PendingRunProjection(
        owner = capturedOwner,
        optimisticMessage = optimisticUserMessage(journaled, attachments),
        outboxItem = journaled.copy(status = ChatOutboxStatus.Sending, sentSessionId = sentSessionId),
      )
    pendingRunProjectionsByRunId[runId] = projection
    // Until the request settles, an idle recovery snapshot cannot prove this input ended.
    // Keep the same uncertainty owner used after a lost ACK, including during admission.
    unknownOutcomeRunIds.add(runId)
    // Admission may outlive its UI selection; only that selection projects before the ACK.
    if (ownsCapturedUi()) projectPendingRun(runId)

    // The controller owns a claimed dispatch even if its UI caller stops awaiting it.
    scope
      .async {
        dispatchClaimedSend(
          attachments = attachments,
          projection = projection,
          direct = DirectSendContext(projection, sendCacheScope),
          renameLease = rename?.liveIntent,
        )
      }.await()
    return true
  }

  private fun ChatComposerOwner.matches(
    cacheScope: ChatCacheScope?,
    sessionKey: String,
  ): Boolean =
    this ==
      resolveChatComposerRoutingOwner(
        gatewayStableId = cacheScope?.gatewayId,
        gatewayDefaultAgentId = _sessionOwnerAgentId.value ?: effectiveDefaultAgentId(),
        sessionKey = sessionKey,
        mainSessionKey = appliedMainSessionKey,
      )

  private fun currentChatComposerRoutingOwner(): ChatComposerOwner? =
    resolveChatComposerRoutingOwner(
      gatewayStableId = currentCacheScope()?.gatewayId,
      gatewayDefaultAgentId = _sessionOwnerAgentId.value ?: effectiveDefaultAgentId(),
      sessionKey = _sessionKey.value,
      mainSessionKey = appliedMainSessionKey,
    )

  private fun rememberSelectedManualTitle(
    entry: ChatSessionEntry,
    sessionKey: String,
    agentId: String,
  ) {
    if (entry.ownerAgentId != null && entry.ownerAgentId != agentId) return
    if (entry.key != sessionKey && entry.key != "agent:$agentId:$sessionKey") return
    selectedManualTitle = ManualTitle(ChatComposerOwner(currentCacheScope()?.gatewayId, agentId, sessionKey), entry.key, entry.label)
  }

  private fun currentSelectedSession(): ChatSessionEntry? = _sessions.value.firstOrNull { it.key == _sessionKey.value }

  private fun advertisedRunIds(session: ChatSessionEntry? = currentSelectedSession()): List<String> = session?.activeRunIds.orEmpty().distinct()

  private fun localRunKey(runId: String): String =
    pendingRunProjectionsByRunId[runId]?.optimisticMessage?.id
      ?: optimisticMessagesByRunId[runId]?.id
      ?: unresolvedRepliesByRunId[runId]?.id
      ?: runId

  private fun publishRunPresentation() {
    synchronized(gatewayScopeApplyLock) {
      val localRunIds = synchronized(pendingRuns) { pendingRuns.toSet() }
      val session = currentSelectedSession()
      val rawAdvertisedRunIds = advertisedRunIds(session)
      val telemetry = synchronized(liveRunTelemetryLock) { liveRunTelemetryByRunId.toMap() }
      val liveLocalRunIds = localRunIds.filterTo(mutableSetOf()) { telemetry[it]?.terminal != true }
      val liveAdvertisedRunIds = rawAdvertisedRunIds.filter { telemetry[it]?.terminal != true }
      // An input the Gateway still holds is not the reply that Stop or the clock describes.
      val waitingRunIds = latestAppliedRunSnapshot?.pendingInputIds.orEmpty()
      val foregroundIds = liveAdvertisedRunIds - waitingRunIds
      val ownRunIds = liveLocalRunIds - waitingRunIds
      val selectedRunId =
        foregroundIds.singleOrNull()?.takeIf { it in ownRunIds || ownRunIds.none(telemetry::containsKey) }
          ?: resolvePreferredActiveRunId(ownRunIds, foregroundIds)
      val hasUnknownAdvertisedRun =
        session?.hasActiveRun == true &&
          (rawAdvertisedRunIds.isEmpty() || liveAdvertisedRunIds.isNotEmpty())
      val activeCount =
        resolveSelectedActiveRunCount(
          localRunIds = liveLocalRunIds,
          advertisedRunIds = liveAdvertisedRunIds,
          hasAdvertisedRun = hasUnknownAdvertisedRun,
        )
      val stop = requestedStop
      val stopSelected = stop != null && stop.snapshot.sessionKey == _sessionKey.value && stop.snapshot.ownerAgentId == resolveAgentIdForSessionKey(_sessionKey.value)?.trim()?.lowercase()
      val stopping = stopSelected && activeCount > 0 && stop.runId == selectedRunId
      // Another chat keeps its Stop for the way back. A finished run or a new connection retires it.
      if ((stopSelected && !stopping) || stop?.snapshot?.gatewayScope != currentCacheScope()) requestedStop = null
      val clockKey =
        when {
          selectedRunId != null && selectedRunId in liveLocalRunIds -> {
            localRunKey(selectedRunId)
          }

          selectedRunId != null -> {
            selectedRunId
          }

          activeCount > 0 -> {
            session?.startedAt?.let { "${_sessionKey.value}:active:$it" } ?: "${_sessionKey.value}:active"
          }

          else -> {
            null
          }
        }
      _pendingRunCount.value = localRunIds.size
      selectedActiveRunPresentationState.value =
        ChatActiveRunPresentation(
          count = activeCount,
          runId = selectedRunId,
          clockKey = clockKey,
          outputTokens = selectedRunId?.let { telemetry[it]?.outputTokens },
          thinking = selectedRunId != null && selectedRunId == thinkingRunId,
          stopping = stopping,
        )
      releaseHeldMessages()
    }
  }

  private fun pruneRunTelemetryToAuthoritativeOwnership() {
    activeHistoryReads.entries.removeAll { !it.value.isCurrent() }
    val oldestHistoryRead = activeHistoryReads.keys.minOrNull()
    val session = currentSelectedSession() ?: return
    if (!session.hasActiveRunMetadata) return
    val localRunIds = synchronized(pendingRuns) { pendingRuns + unresolvedRepliesByRunId.keys }
    val authoritativeRunIds = advertisedRunIds(session).toSet()
    val lifecycleRunId = runLifecycleOwner?.identity?.takeIf { it.owner == currentChatComposerRoutingOwner() }?.runId
    synchronized(liveRunTelemetryLock) {
      // An issued read can still present a completed run after its UI/reply owner retires.
      // Newer overlapping reads cannot prolong that fact; idless headers stay unknown.
      liveRunTelemetryByRunId.entries.removeAll { (runId, state) ->
        val readOwnsTerminal = oldestHistoryRead != null && state.terminalAtHistoryRequest?.let { oldestHistoryRead <= it } == true
        runId !in localRunIds && runId !in authoritativeRunIds && runId != lifecycleRunId && !readOwnsTerminal
      }
    }
  }

  private fun hasTerminalRunTelemetry(runId: String): Boolean = synchronized(liveRunTelemetryLock) { liveRunTelemetryByRunId[runId]?.terminal == true }

  private fun clearUnownedNonterminalTelemetry(runId: String) {
    val advertised = runId in advertisedRunIds()
    synchronized(liveRunTelemetryLock) {
      if (!advertised && liveRunTelemetryByRunId[runId]?.terminal != true) {
        liveRunTelemetryByRunId.remove(runId)
      }
    }
  }

  private fun recordLiveRunUsage(
    runId: String,
    sequence: Long,
    outputTokens: Long,
  ): Boolean =
    synchronized(liveRunTelemetryLock) {
      val current = liveRunTelemetryByRunId[runId]
      if (current?.terminal == true || sequence <= (current?.highestSequence ?: 0L)) {
        return@synchronized false
      }
      val nextOutputTokens = maxOf(outputTokens, current?.outputTokens ?: 0L)
      liveRunTelemetryByRunId[runId] =
        LiveRunTelemetryState(
          highestSequence = sequence,
          outputTokens = nextOutputTokens,
        )
      nextOutputTokens != current?.outputTokens
    }

  private fun applyLiveRunLifecycle(
    runId: String,
    sequence: Long,
    terminal: Boolean,
  ): Boolean =
    synchronized(gatewayScopeApplyLock) {
      synchronized(liveRunTelemetryLock) {
        val current = liveRunTelemetryByRunId[runId]
        if (current?.terminal == true || sequence <= (current?.highestSequence ?: 0L)) {
          false
        } else {
          liveRunTelemetryByRunId[runId] =
            LiveRunTelemetryState(
              highestSequence = sequence,
              outputTokens = current?.outputTokens,
              terminalAtHistoryRequest = if (terminal) historyRequestSequence.get() else null,
            )
          true
        }
      }
    }

  private fun retireRunTelemetry(runId: String) {
    synchronized(gatewayScopeApplyLock) {
      synchronized(liveRunTelemetryLock) {
        val current = liveRunTelemetryByRunId[runId]
        val terminalAt = current?.terminalAtHistoryRequest ?: historyRequestSequence.get()
        liveRunTelemetryByRunId[runId] =
          current?.copy(terminalAtHistoryRequest = terminalAt) ?: LiveRunTelemetryState(highestSequence = 0L, terminalAtHistoryRequest = terminalAt)
      }
    }
  }

  private fun invalidateIncompleteRunTelemetry() {
    synchronized(liveRunTelemetryLock) {
      liveRunTelemetryByRunId.toMap().forEach { (runId, state) ->
        if (!state.terminal && state.outputTokens != null) {
          liveRunTelemetryByRunId[runId] = state.copy(outputTokens = null)
        }
      }
    }
  }

  private fun transferRunTelemetry(
    oldRunId: String,
    newRunId: String,
  ) {
    synchronized(liveRunTelemetryLock) {
      val old = liveRunTelemetryByRunId.remove(oldRunId) ?: return@synchronized
      val existing = liveRunTelemetryByRunId[newRunId]
      liveRunTelemetryByRunId[newRunId] =
        if (existing == null) {
          old
        } else {
          LiveRunTelemetryState(
            highestSequence = maxOf(old.highestSequence, existing.highestSequence),
            outputTokens = listOfNotNull(old.outputTokens, existing.outputTokens).maxOrNull(),
            terminalAtHistoryRequest = listOfNotNull(old.terminalAtHistoryRequest, existing.terminalAtHistoryRequest).maxOrNull(),
          )
        }
    }
  }

  private fun projectPendingRun(
    runId: String,
    outcomeUnknown: Boolean = false,
  ) {
    synchronized(gatewayScopeApplyLock) {
      val projection = pendingRunProjectionsByRunId[runId] ?: return
      if (projection.owner != currentChatComposerRoutingOwner()) {
        unprojectPendingRun(runId)
        return
      }
      // A late transport result cannot reclaim a projection already retired by history or a terminal.
      if (outcomeUnknown) unknownOutcomeRunIds.add(runId)
      val optimisticMessage = projection.optimisticMessage
      val stillProjected =
        optimisticMessagesByRunId.containsKey(runId) &&
          synchronized(pendingRuns) { runId in pendingRuns }
      if (stillProjected) return

      optimisticMessagesByRunId[runId] = optimisticMessage
      unresolvedRepliesByRunId[runId] = optimisticMessage
      if (_messages.value.none { it.idempotencyKey == optimisticMessage.idempotencyKey }) {
        _messages.value = _messages.value + optimisticMessage
      }
      armPendingRunTimeout(runId)
      synchronized(pendingRuns) { pendingRuns.add(runId) }
      runLifecycleOwner = RunLifecycleOwner(ChatRunOwner(projection.owner, runId))
      _modelFailure.value = null
      updateErrorText(null)
      publishRunPresentation()
    }
  }

  /** Hides another owner's live run without discarding the ownership needed to restore it. */
  private fun unprojectPendingRun(runId: String) {
    synchronized(gatewayScopeApplyLock) {
      val owner = pendingRunProjectionsByRunId[runId]?.owner
      clearLiveRunUi(runId, owner)
      if (runLifecycleOwner?.identity?.runId == runId) runLifecycleOwner = null
      pendingRunTimeoutJobs.remove(runId)?.cancel()
      removeOptimisticMessage(runId)
      unresolvedRepliesByRunId.remove(runId)
      synchronized(pendingRuns) {
        disconnectedPendingRunIds.remove(runId)
        pendingRuns.remove(runId)
      }
      clearUnownedNonterminalTelemetry(runId)
      clearTransientRunUiIfIdle(owner)
      if (pendingRunProjectionsByRunId.containsKey(runId)) armPendingRunProjectionDeadline(runId)
      publishRunPresentation()
    }
  }

  /** Bounds hidden run ownership when its terminal event is lost before the owner is revisited. */
  private fun armPendingRunProjectionDeadline(runId: String) {
    pendingRunTimeoutJobs[runId]?.cancel()
    pendingRunTimeoutJobs[runId] =
      scope.launch {
        delay(pendingRunTimeoutMs)
        val history = hiddenRunHistory(runId)
        synchronized(gatewayScopeApplyLock) {
          if (synchronized(pendingRuns) { runId in pendingRuns }) return@launch
          if (!pendingRunProjectionsByRunId.containsKey(runId)) return@launch
          if (history?.inFlightRun?.runId == runId || history?.pendingInputIds?.contains(runId) == true) {
            armPendingRunProjectionDeadline(runId)
            return@launch
          }
          // Retire ownership without cancelling this job before its durable parking completes.
          pendingRunTimeoutJobs.remove(runId)
          clearPendingRun(runId)
        }
        if (history?.consumedInputEntries?.containsKey(runId) == true) {
          // Orphan recovery records branch continuity before it retires the delivered row.
          kickFlushForRoutedBacklog()
        } else {
          parkUnconfirmedDurableSend(runId)
        }
      }
  }

  private suspend fun hiddenRunHistory(runId: String): ChatHistory? {
    if (restoreRunStateOnReconnect) return null
    val owner = pendingRunProjectionsByRunId[runId]?.owner ?: return null
    return runCatchingCancellable {
      val historyJson =
        requestInputHistory(sessionRequestParams(owner.sessionKey, owner.agentId), setOf(runId)) { params ->
          requestGatewayBound(owner.gatewayStableId, "chat.history", params)
        }
      parseHistory(historyJson, sessionKey = owner.sessionKey, previousMessages = emptyList())
    }.getOrNull()
  }

  private fun restorePendingRunProjectionsForCurrentOwner() {
    val owner = currentChatComposerRoutingOwner() ?: return
    pendingRunProjectionsByRunId.entries
      .filter { it.value.owner == owner }
      .sortedBy { it.key }
      .forEach { projectPendingRun(it.key) }
  }

  private fun optimisticUserMessage(
    item: ChatOutboxItem,
    attachments: List<OutgoingAttachment>,
  ): ChatMessage {
    val userContent =
      buildList {
        add(ChatMessageContent(type = "text", text = item.text))
        for (att in attachments) {
          add(
            ChatMessageContent(
              type = att.type,
              mimeType = att.mimeType,
              fileName = att.fileName,
              base64 = att.base64,
              durationMs = att.durationMs,
            ),
          )
        }
      }
    return ChatMessage(
      id = UUID.randomUUID().toString(),
      role = "user",
      content = userContent,
      timestampMs = System.currentTimeMillis(),
      idempotencyKey = "${item.id}:user",
      runId = item.id,
      sender = ChatMessageSender(local = true),
      replyTo = item.delivery.replyToId?.let { ChatMessageReply(it) },
    )
  }

  private fun buildChatSendParams(
    sessionKey: String,
    ownerAgentId: String,
    text: String,
    thinking: String?,
    idempotencyKey: String,
    attachments: List<OutgoingAttachment>,
    mentions: List<ChatHumanMention>,
    queueMode: String?,
    replyToId: String?,
    expectedLeafEntryId: String?,
  ): String =
    sessionRequestParams(sessionKey, ownerAgentId) {
      replyToId?.let { put("replyToId", JsonPrimitive(it)) }
      put("message", JsonPrimitive(text))
      if (mentions.isNotEmpty()) put("mentions", json.encodeToJsonElement(mentions))
      queueMode?.let { put("queueMode", JsonPrimitive(it)) }
      thinking?.let { put("thinking", JsonPrimitive(it)) }
      // No timeoutMs override: it becomes the server-side run expiry, and agent
      // turns can legitimately run for many minutes. Omitting it applies the
      // gateway's configured default, same as other channels.
      put("idempotencyKey", JsonPrimitive(idempotencyKey))
      if (expectedLeafEntryId != null) put("expectedLeafEntryId", JsonPrimitive(expectedLeafEntryId))
      if (attachments.isNotEmpty()) {
        put(
          "attachments",
          JsonArray(
            attachments.map { att ->
              buildJsonObject {
                put("type", JsonPrimitive(att.type))
                put("mimeType", JsonPrimitive(att.mimeType))
                put("fileName", JsonPrimitive(att.fileName))
                put("content", JsonPrimitive(att.base64))
              }
            },
          ),
        )
      }
    }.toString()

  /** True when an older durable row for the same session must send before this one. */
  private suspend fun sessionHasDurableBacklog(row: ChatOutboxItem): Boolean {
    val outboxScope = currentCacheScope() ?: return false
    val rows = runCatching { commandOutbox.load(outboxScope.gatewayId) }.getOrDefault(emptyList())
    val replyAhead = row.outboxScope()?.let(::replyAhead) == true
    for (other in rows) {
      if (other.id == row.id) break
      if (other.outboxScope() != row.outboxScope() || !outboxRowUnresolved(other)) continue
      // Input for the running reply passes what waits for that reply, and the message that started it.
      // A message the Gateway may not have started no reply yet, so it keeps its place.
      val startedReply = other.status == ChatOutboxStatus.Accepted && locallyOwnedOutboxRow(other.id) && other.id !in unknownOutcomeRunIds
      if (replyAhead && !waitsForReply(row) && (startedReply || (other.status == ChatOutboxStatus.Queued && waitsForReply(other)))) continue
      return true
    }
    return false
  }

  /** A reply is running in this chat, so an ordinary message waits for its own turn. */
  private fun replyAhead(scope: ChatOutboxScope): Boolean =
    synchronized(gatewayScopeApplyLock) {
      val selected = sameOutboxSession(scope.sessionKey, _sessionKey.value) && scope.ownerAgentId == resolveAgentIdForSessionKey(_sessionKey.value)?.trim()?.lowercase()
      if (selected) return selectedActiveRunPresentationState.value.count > 0
      val gatewayId = currentCacheScope()?.gatewayId
      pendingRunProjectionsByRunId.values.any {
        it.owner.gatewayStableId == gatewayId && it.owner.agentId == scope.ownerAgentId && sameOutboxSession(it.owner.sessionKey, scope.sessionKey)
      } || sessionEntry(scope)?.hasActiveRun == true
    }

  private fun sessionEntry(scope: ChatOutboxScope): ChatSessionEntry? = _sessions.value.firstOrNull { sameOutboxSession(it.key, scope.sessionKey) && (it.ownerAgentId ?: scope.ownerAgentId) == scope.ownerAgentId }

  /**
   * Commands act on the reply itself, whatever the person chose for ordinary messages.
   * A Gateway that cannot confirm receipt gets the message right away and does the waiting itself.
   */
  private fun waitsForReply(row: ChatOutboxItem): Boolean =
    supportsInputCustody() && row.gatedEpoch == null && row.delivery.waitsForReply &&
      (row.delivery.queueMode != null || row.outboxScope()?.let(::sessionEntry)?.effectiveQueueMode !in setOf("collect", "interrupt"))

  private fun sendDelivery(
    mode: ChatFollowUpMode,
    text: String,
    scope: ChatOutboxScope,
  ): ChatSendDelivery {
    if (text.startsWith("/")) return ChatSendDelivery()
    return resolveChatSendDelivery(
      mode = mode,
      replyInProgress = _healthOk.value && replyAhead(scope),
      steersByDefault = chatSteersByDefault(sessionEntry(scope)?.effectiveQueueMode),
      hasWaitingMessages = _outboxItems.value.any { it.status == ChatOutboxStatus.Queued && it.outboxScope() == scope },
    )
  }

  private fun releaseHeldMessages() {
    synchronized(gatewayScopeApplyLock) {
      if (heldOutboxScopes.removeAll { !replyAhead(it) } && _healthOk.value) requestOutboxFlush()
    }
  }

  private fun ChatOutboxItem.awaitingReceipt(): Boolean = status == ChatOutboxStatus.Failed && lastError == OUTBOX_DELIVERY_UNCONFIRMED_ERROR && supportsInputCustody()

  private fun ChatOutboxItem.needsReceipt(): Boolean = status == ChatOutboxStatus.Accepted || awaitingReceipt()

  private fun outboxRowUnresolved(row: ChatOutboxItem): Boolean {
    if (row.status == ChatOutboxStatus.Accepted) return supportsInputCustody() || !locallyOwnedOutboxRow(row.id)
    return row.status.isPending || row.awaitingReceipt()
  }

  // A row is live-owned when either its idempotency key or the run id the gateway
  // acknowledged it under still has local pending/unknown/unresolved state.
  private fun locallyOwnedOutboxRow(rowId: String): Boolean = locallyOwnedRun(rowId) || acknowledgedRunIdByRowId[rowId]?.let(::locallyOwnedRun) == true

  private fun locallyOwnedRun(runId: String): Boolean =
    synchronized(pendingRuns) { pendingRuns.contains(runId) } ||
      pendingRunProjectionsByRunId.containsKey(runId) ||
      unknownOutcomeRunIds.contains(runId) ||
      unresolvedRepliesByRunId.containsKey(runId)

  private fun locallyOwnedRunIds(): Set<String> =
    buildSet {
      addAll(synchronized(pendingRuns) { pendingRuns.toSet() })
      addAll(pendingRunProjectionsByRunId.keys)
      addAll(unknownOutcomeRunIds)
      addAll(unresolvedRepliesByRunId.keys)
    }

  private fun sameOutboxSession(
    left: String,
    right: String,
  ): Boolean = normalizeRequestedSessionKey(left) == normalizeRequestedSessionKey(right)

  private suspend fun persistJournaledSendState(
    row: ChatOutboxItem,
    status: ChatOutboxStatus,
    lastError: String?,
    direct: Boolean = true,
  ): Int? {
    if (direct && status != ChatOutboxStatus.Accepted) acknowledgedRunIdByRowId.remove(row.id)
    val persisted = updateOutboxStatusOrNull(row, status, lastError)
    if (persisted == null) {
      rearmOutboxRecovery()
      if (direct) _healthOk.value = false
    }
    publishOutbox()
    if (direct) kickFlushForRoutedBacklog()
    return persisted
  }

  // Sends routed to the queue while a direct dispatch held their session wait for that dispatch
  // to resolve; re-kick the single-flight flush so they do not idle until the next health event.
  private fun kickFlushForRoutedBacklog() {
    if (!_healthOk.value) return
    requestOutboxFlush()
  }

  /** Stops only the presented reply. Messages waiting behind it keep their place. */
  fun abort() {
    val (snapshot, stop, stopQueuedWorker) =
      synchronized(gatewayScopeApplyLock) {
        val snapshot = currentSessionActionSnapshot(_sessionKey.value) ?: return
        val active = selectedActiveRunPresentationState.value
        if (active.count == 0 || active.stopping) return
        if (active.runId == null && !latestAppliedRunSnapshot?.pendingInputIds.isNullOrEmpty()) return
        val session = currentSelectedSession()
        val queuedWorker = session?.swarmGroupId != null && session.subagentRunState == "active" && session.status == "queued"
        val stop = RunStop(snapshot, active.runId)
        requestedStop = stop
        publishRunPresentation()
        Triple(snapshot, stop, queuedWorker && active.runId != null && active.runId == advertisedRunIds(session).singleOrNull())
      }
    scope.launch {
      val params =
        buildJsonObject {
          put(if (stopQueuedWorker) "key" else "sessionKey", JsonPrimitive(snapshot.sessionKey))
          put("agentId", JsonPrimitive(snapshot.ownerAgentId))
          stop.runId?.let { put("runId", JsonPrimitive(it)) }
        }
      runCatchingCancellable {
        val response = requestGatewayBound(snapshot.gatewayScope?.gatewayId, if (stopQueuedWorker) "sessions.abort" else "chat.abort", params.toString())
        // Nothing was left to stop: release the control and let history say how the reply ended.
        if (json.parseToJsonElement(response).asObjectOrNull()?.get("aborted") == JsonPrimitive(false)) {
          releaseStop(stop)
          if (isCurrentSessionAction(snapshot)) refreshCurrentHistoryBestEffort()
        }
      }.onFailure { err ->
        synchronized(gatewayScopeApplyLock) {
          releaseStop(stop)
          if (isCurrentSessionAction(snapshot)) {
            updateLocalizedErrorText(
              err.message?.let(::verbatimText) ?: nativeText("Could not stop the response. Refresh and try again."),
            )
          }
        }
      }
    }
  }

  private fun releaseStop(stop: RunStop) {
    synchronized(gatewayScopeApplyLock) {
      if (requestedStop !== stop) return
      requestedStop = null
      publishRunPresentation()
    }
  }

  private fun retryDisconnectedHistory() {
    if (synchronized(gatewayScopeApplyLock) { historyWindow?.disconnectedHello != null }) return
    refreshHistoryForRecovery(forceHealth = true)
  }

  fun handleGatewayEvent(
    event: String,
    payloadJson: String?,
  ) {
    when (event) {
      "tick" -> {
        if (restoreRunStateOnReconnect) {
          retryDisconnectedHistory()
        } else {
          scope.launch { pollHealthIfNeeded() }
        }
      }

      "health" -> {
        refreshQuestions()
        if (progressCardNeedsRetry) refreshProgressCard()
        if (restoreRunStateOnReconnect) {
          retryDisconnectedHistory()
        } else {
          markHealthOk()
          refreshChatMetadata(ChatMetadataRefreshReason.Health)
        }
      }

      "seqGap" -> {
        syncSessionReactions(force = true)
        // Metadata notifications can be dropped too, even when history and health remain current.
        refreshCommands()
        // Missed events can hide terminal state or usage for any active run.
        // Keep ownership, discard incomplete telemetry, and recover from snapshots.
        resetSwarmProgress()
        if (isSwarmEnabled()) refreshSwarmSessions()
        invalidateIncompleteRunTelemetry()
        publishRunPresentation()
        clearLiveRunUi()
        refreshQuestions()
        refreshProgressCard()
        showSuggestions()
        refreshHistoryForRecovery()
      }

      "chat.metadata.changed" -> {
        val change = payloadJson?.let { runCatching { json.parseToJsonElement(it).asObjectOrNull() }.getOrNull() }
        val changedAgentId = change.nonBlankString("agentId")
        val selectedAgentId = resolveAgentIdForSessionKey(_sessionKey.value)
        val affectsSelectedAgent = changedAgentId == null || selectedAgentId == null || changedAgentId.equals(selectedAgentId, ignoreCase = true)
        // Usage publications leave commands and model choices unchanged. Missing
        // flags retain the full refresh used by older Gateways.
        if (
          change?.get("modelSelectionChanged").asBooleanOrNull() == true ||
          (
            affectsSelectedAgent &&
              (
                change?.get("modelCatalogChanged").asBooleanOrNull() != false ||
                  change?.get("commandsChanged").asBooleanOrNull() != false ||
                  change?.get("authChanged").asBooleanOrNull() == true
              )
          )
        ) {
          refreshCommands()
        } else if (affectsSelectedAgent && change?.get("modelCatalogStatusChanged").asBooleanOrNull() == true) {
          // Pending-provider settlement does not invalidate the rows already being read.
          refreshChatMetadata(ChatMetadataRefreshReason.Status)
        }
      }

      "config.changed" -> {
        synchronized(gatewayScopeApplyLock) {
          historyHello = null
          if (historyWindow?.disconnectedHello != null) clearHistoryWindow()
        }
        refreshHistoryForRecovery(invalidateDefaultModel = true)
      }

      "users.prefs.changed" -> {
        val keys =
          payloadJson?.let {
            runCatching {
              json
                .parseToJsonElement(it)
                .asObjectOrNull()
                ?.get("keys")
                .asArrayOrNull()
            }.getOrNull()
          }
        if (keys?.any { it.asStringOrNull() == "ui.railShortcuts" } == true) {
          personalPinPushRead = scope.async { fetchSessionsForCurrentWindow() }
        }
      }

      "sessions.changed" -> {
        if (payloadJson.isNullOrBlank()) {
          refreshSessionsForCurrentWindow()
        } else {
          handleSessionsChangedEvent(payloadJson)
        }
      }

      "session.narration" -> {
        // Native foreground subscriptions use full streams; bounded narration
        // tails cannot replace transcript messages.
        return
      }

      else -> {
        if (payloadJson.isNullOrBlank()) return
        when (event) {
          "session.reaction" -> {
            handleSessionReactionEvent(payloadJson)
          }

          "progressCard.changed" -> {
            handleProgressCardChanged(payloadJson)
          }

          "session.suggestion" -> {
            handleSuggestionEvent(payloadJson)
          }

          "chat" -> {
            handleChatEvent(payloadJson)
          }

          "chat.side_result" -> {
            handleSideResult(payloadJson)
          }

          "session.observer" -> {
            handleSessionObserverEvent(payloadJson)
          }

          "agent" -> {
            handleAgentEvent(payloadJson)
          }

          "question.requested" -> {
            handleQuestionRequested(payloadJson)
          }

          "question.resolved" -> {
            handleQuestionResolved(payloadJson)
          }

          "session.message" -> {
            val payload = json.parseToJsonElement(payloadJson).asObjectOrNull() ?: return
            applySessionEvent(payload = payload, refreshWhenMissing = false)
          }
        }
      }
    }
  }

  fun updateQuestionDraft(
    expected: ChatQuestionPrompt,
    update: (ChatQuestionDraft) -> ChatQuestionDraft,
  ) {
    synchronized(questionStateLock) {
      // Draft edits use the current value, but only the same live question may receive them.
      // They do not invalidate an in-flight question.list reconciliation.
      _questions.value =
        _questions.value.map { prompt ->
          if (prompt.promptOwner === expected.promptOwner && prompt.record == expected.record && prompt.status() == ChatQuestionStatus.Pending) {
            prompt.copy(draft = update(prompt.draft))
          } else {
            prompt
          }
        }
    }
  }

  fun resolveQuestion(
    expected: ChatQuestionPrompt,
    answers: Map<String, List<String>>,
  ) = resolveQuestion(expected = expected, answers = answers, cancel = false)

  fun skipQuestion(expected: ChatQuestionPrompt) = resolveQuestion(expected = expected, answers = null, cancel = true)

  private fun resolveQuestion(
    expected: ChatQuestionPrompt,
    answers: Map<String, List<String>>?,
    cancel: Boolean,
  ) {
    val gatewayId = currentCacheScope()?.gatewayId
    var claimedOwner: Any? = null
    var allowedHosts: List<String>? = null
    updateMatchingQuestions({ it.promptOwner === expected.promptOwner }) { prompt ->
      if (prompt.status() != ChatQuestionStatus.Pending) return@updateMatchingQuestions prompt
      claimedOwner = prompt.promptOwner
      allowedHosts = prompt.draft.secretStoreAllowedHosts(prompt.record.questions)
      prompt.copy(submitting = true, skipping = cancel, errorText = null)
    }
    // updateQuestions owns the question-state lock, so competing answer/skip callbacks
    // observe the first claim as Submitting and cannot launch a second mutation.
    // Terminal fanout preserves this owner; replacement or gateway retirement does not.
    val owner = claimedOwner ?: return
    scope.launch {
      try {
        val params =
          buildJsonObject {
            put("id", JsonPrimitive(expected.record.id))
            if (cancel) {
              put("cancel", JsonPrimitive(true))
            } else {
              allowedHosts?.let { put("secretStoreAllowedHosts", JsonArray(it.map(::JsonPrimitive))) }
              put(
                "answers",
                buildJsonObject {
                  put(
                    "answers",
                    buildJsonObject {
                      answers.orEmpty().forEach { (questionId, values) ->
                        put(questionId, JsonArray(values.map(::JsonPrimitive)))
                      }
                    },
                  )
                },
              )
            }
          }
        val result = requestGatewayJson(gatewayId, "question.resolve", params).jsonObject
        val status = if (cancel) "cancelled" else "answered"
        check(result["status"].asStringOrNull() == status) { "Invalid question.resolve response" }
        // The Gateway owns normalized answers, including secret-store markers; never retain submitted values as the outcome.
        val resolvedAnswers = if (cancel) null else json.decodeFromJsonElement<QuestionAnswers>(result.getValue("answers"))
        updateMatchingQuestions({ it.promptOwner === owner }) { prompt ->
          prompt.copy(
            record = prompt.record.copy(status = status, answers = resolvedAnswers),
            submitting = false,
            skipping = false,
            answeredLocally = !cancel,
            recoveryUnavailable = false,
            terminalObservedAtMs = prompt.terminalObservedAtMs ?: System.currentTimeMillis(),
          )
        }
      } catch (error: Throwable) {
        updateMatchingQuestions({ it.promptOwner === owner }) { prompt ->
          prompt.copy(submitting = false, skipping = false, errorText = error.message ?: "Question failed")
        }
      }
    }
  }

  private fun refreshQuestions() {
    val gatewayScope = currentCacheScope()
    val refreshGeneration =
      synchronized(questionStateLock) {
        questionRefreshGeneration += 1
        questionRefreshGeneration
      }
    scope.launch {
      var retryIndex = 0
      var retryStateRevision: Long? = null
      while (true) {
        val expectedStateRevision = questionRefreshCurrentRevision(refreshGeneration, gatewayScope) ?: return@launch
        if (retryStateRevision != expectedStateRevision) {
          retryStateRevision = expectedStateRevision
          retryIndex = 0
        }
        val complete =
          runCatching {
            refreshQuestions(refreshGeneration, expectedStateRevision, gatewayScope)
          }.getOrDefault(false)
        if (complete) return@launch
        val currentStateRevision = questionRefreshCurrentRevision(refreshGeneration, gatewayScope) ?: return@launch
        if (currentStateRevision != expectedStateRevision) {
          // A local mutation invalidates the whole lookup snapshot, not one transport attempt.
          // Restart the bounded budget so the last attempt cannot strand another question.
          retryStateRevision = currentStateRevision
          retryIndex = 0
        }
        val retryDelayMs = QUESTION_REFRESH_RETRY_DELAYS_MS.getOrNull(retryIndex) ?: return@launch
        retryIndex += 1
        delay(retryDelayMs)
      }
    }
  }

  private suspend fun refreshQuestions(
    refreshGeneration: Long,
    stateRevision: Long,
    gatewayScope: ChatCacheScope?,
  ): Boolean {
    val response =
      if (gatewayAdvertisesMethod("question.list") == false) {
        null
      } else {
        try {
          requestGatewayBound(gatewayScope?.gatewayId, "question.list", "{}")
        } catch (err: GatewayRequestRejected) {
          val unavailable =
            err.gatewayError.missingScope() == "operator.questions" ||
              (
                err.gatewayError.code == "INVALID_REQUEST" &&
                  err.gatewayError.message == "unknown method: question.list"
              )
          if (!unavailable) throw err
          null
        }
      }
    if (response == null) {
      if (!questionRefreshIsCurrent(refreshGeneration, stateRevision, gatewayScope)) return false
      return synchronized(questionStateLock) {
        if (!questionRefreshIsCurrentLocked(refreshGeneration, stateRevision)) return@synchronized false
        publishQuestionsLocked(emptyList())
        true
      }
    }
    if (!questionRefreshIsCurrent(refreshGeneration, stateRevision, gatewayScope)) return false
    val listedRecords = json.decodeFromString<QuestionListResult>(response).questions
    val listedIds = listedRecords.mapTo(mutableSetOf()) { it.id }
    val missingPendingRecords =
      synchronized(questionStateLock) {
        if (!questionRefreshIsCurrentLocked(refreshGeneration, stateRevision)) return false
        _questions.value
          .filter { prompt ->
            prompt.record.id !in listedIds &&
              prompt.record.status == "pending" &&
              !prompt.recoveryUnavailable
          }.map { it.record }
      }
    val fallbackRecords = mutableListOf<QuestionRecord>()
    val unresolvedIds = mutableSetOf<String>()
    val unavailableIds = mutableSetOf<String>()
    for (record in missingPendingRecords) {
      val params = buildJsonObject { put("id", JsonPrimitive(record.id)) }
      try {
        val fallback = requestGatewayBound(gatewayScope?.gatewayId, "question.get", params.toString())
        fallbackRecords += json.decodeFromString<QuestionGetResult>(fallback).question
      } catch (err: CancellationException) {
        throw err
      } catch (err: GatewayRequestRejected) {
        if (err.gatewayError.details?.reason == "QUESTION_NOT_FOUND") {
          // The terminal tombstone has aged out, so the question is no longer actionable,
          // but its answered/cancelled/expired outcome cannot be reconstructed.
          unavailableIds += record.id
        } else {
          unresolvedIds += record.id
        }
      } catch (_: Throwable) {
        unresolvedIds += record.id
      }
    }
    if (!questionRefreshIsCurrent(refreshGeneration, stateRevision, gatewayScope)) return false
    val records = listedRecords + fallbackRecords.filter { it.id !in listedIds }
    return synchronized(questionStateLock) {
      if (!questionRefreshIsCurrentLocked(refreshGeneration, stateRevision)) return@synchronized false
      val current = _questions.value
      val existing = current.associateBy { it.record.id }
      val nowMs = System.currentTimeMillis()
      val refreshedIds = records.mapTo(mutableSetOf()) { it.id }
      val retainedCandidates =
        current
          .filter { prompt ->
            val status = prompt.status(nowMs)
            prompt.record.id !in refreshedIds &&
              (
                prompt.record.id in unresolvedIds ||
                  prompt.record.id in unavailableIds ||
                  (
                    status != ChatQuestionStatus.Pending &&
                      status != ChatQuestionStatus.Submitting
                  )
              )
          }
      val retainedPrompts =
        retainedCandidates.map { prompt ->
          if (prompt.record.id in unavailableIds) {
            prompt.copy(
              submitting = false,
              skipping = false,
              terminalObservedAtMs = prompt.terminalObservedAtMs ?: nowMs,
              recoveryUnavailable = true,
            )
          } else {
            prompt
          }
        }
      val next =
        records.map { record ->
          existing[record.id]?.let { prompt ->
            mergeQuestionPrompt(prompt, record, nowMs)
          } ?: ChatQuestionPrompt(
            record = record,
            terminalObservedAtMs = nowMs.takeIf { record.status != "pending" || nowMs >= record.expiresAtMs },
          )
        } + retainedPrompts
      publishQuestionsLocked(next)
      unresolvedIds.isEmpty()
    }
  }

  private fun questionRefreshCurrentRevision(
    refreshGeneration: Long,
    gatewayScope: ChatCacheScope?,
  ): Long? {
    if (gatewayScope != currentCacheScope()) return null
    return synchronized(questionStateLock) {
      questionStateRevision.takeIf { refreshGeneration == questionRefreshGeneration }
    }
  }

  private fun questionRefreshIsCurrent(
    refreshGeneration: Long,
    stateRevision: Long,
    gatewayScope: ChatCacheScope?,
  ): Boolean =
    gatewayScope == currentCacheScope() &&
      synchronized(questionStateLock) { questionRefreshIsCurrentLocked(refreshGeneration, stateRevision) }

  private fun questionRefreshIsCurrentLocked(
    refreshGeneration: Long,
    stateRevision: Long,
  ): Boolean = refreshGeneration == questionRefreshGeneration && stateRevision == questionStateRevision

  private fun handleQuestionRequested(payloadJson: String) {
    val record = runCatching { json.decodeFromString<QuestionRecord>(payloadJson) }.getOrNull() ?: return
    updateQuestions { prompts ->
      if (prompts.any { it.record.id == record.id }) {
        prompts.map { prompt ->
          if (prompt.record.id == record.id) {
            mergeQuestionPrompt(prompt, record, System.currentTimeMillis())
          } else {
            prompt
          }
        }
      } else {
        prompts + ChatQuestionPrompt(record)
      }
    }
    refreshQuestions()
  }

  private fun mergeQuestionPrompt(
    prompt: ChatQuestionPrompt,
    record: QuestionRecord,
    nowMs: Long,
  ): ChatQuestionPrompt {
    // Gateway terminal state is monotonic. A delayed requested/list replay must not
    // make an already resolved question actionable again.
    if ((prompt.record.status != "pending" || prompt.recoveryUnavailable) && record.status == "pending") return prompt
    // Outcome fields can change within one request; a replaced definition or lifetime owns new input.
    val sameQuestion = record.copy(status = prompt.record.status, answers = prompt.record.answers, resolvedBy = prompt.record.resolvedBy) == prompt.record
    if (!sameQuestion) {
      return ChatQuestionPrompt(record = record, terminalObservedAtMs = nowMs.takeIf { record.status != "pending" || nowMs >= record.expiresAtMs })
    }
    return prompt.copy(
      record = record.copy(answers = record.answers ?: prompt.record.answers),
      submitting = prompt.submitting && record.status == "pending",
      skipping = prompt.skipping && record.status == "pending",
      answeredLocally = prompt.answeredLocally && record.status == "answered",
      recoveryUnavailable = false,
      terminalObservedAtMs =
        if (record.status == "pending" && nowMs < record.expiresAtMs) {
          null
        } else {
          prompt.terminalObservedAtMs ?: nowMs
        },
    )
  }

  private fun handleQuestionResolved(payloadJson: String) {
    val payload = runCatching { json.parseToJsonElement(payloadJson).jsonObject }.getOrNull() ?: return
    val id = payload["id"].asStringOrNull() ?: return
    val status = payload["status"].asStringOrNull() ?: return
    val answers = payload["answers"]?.let { runCatching { json.decodeFromJsonElement<QuestionAnswers>(it) }.getOrNull() }
    val nowMs = System.currentTimeMillis()
    updateMatchingQuestions({ it.record.id == id }) { prompt ->
      prompt.copy(
        record = prompt.record.copy(status = status, answers = answers ?: prompt.record.answers),
        submitting = false,
        skipping = false,
        recoveryUnavailable = false,
        terminalObservedAtMs = prompt.terminalObservedAtMs ?: nowMs,
      )
    }
    refreshQuestions()
  }

  private fun updateMatchingQuestions(
    matches: (ChatQuestionPrompt) -> Boolean,
    transform: (ChatQuestionPrompt) -> ChatQuestionPrompt,
  ): Boolean =
    updateQuestions { prompts ->
      prompts.map { if (matches(it)) transform(it) else it }
    }

  private fun updateQuestions(transform: (List<ChatQuestionPrompt>) -> List<ChatQuestionPrompt>): Boolean =
    synchronized(questionStateLock) {
      publishQuestionsLocked(transform(_questions.value))
    }

  private fun publishQuestionsLocked(prompts: List<ChatQuestionPrompt>): Boolean {
    // Terminal cards remain in history, but must not retain unsent (possibly secret) input.
    val next =
      prompts.map { prompt ->
        when (prompt.status()) {
          ChatQuestionStatus.Pending, ChatQuestionStatus.Submitting -> prompt
          else -> prompt.copy(draft = ChatQuestionDraft())
        }
      }
    val changed = next != _questions.value
    if (changed) {
      _questions.value = next
      questionStateRevision += 1
    }
    syncQuestionEvictionsLocked()
    return changed
  }

  private fun syncQuestionEvictionsLocked(nowMs: Long = System.currentTimeMillis()) {
    val currentById = _questions.value.associateBy { it.record.id }
    questionEvictionJobs.entries.removeAll { (id, scheduled) ->
      val prompt = currentById[id]
      if (prompt == null || prompt.terminalObservedAtMs != null) {
        scheduled.cancel()
        true
      } else {
        false
      }
    }
    for (prompt in _questions.value) {
      if (questionEvictionJobs.containsKey(prompt.record.id)) continue
      val id = prompt.record.id
      val observedAt = prompt.terminalObservedAtMs
      if (observedAt != null || prompt.record.status != "pending" || prompt.record.expiresAtMs == Long.MAX_VALUE) continue
      val remainingMs = (prompt.record.expiresAtMs - nowMs).coerceAtLeast(0)
      val job =
        scope.launch(start = CoroutineStart.LAZY) {
          delay(remainingMs)
          val shouldRefresh =
            synchronized(questionStateLock) {
              questionEvictionJobs.remove(id)
              updateMatchingQuestions({ it.record.id == id && it.record.status == "pending" && it.terminalObservedAtMs == null }) {
                it.copy(terminalObservedAtMs = System.currentTimeMillis())
              }
            }
          // The local deadline is only a presentation fallback. Reconcile outside
          // the state lock in case another surface supplied the terminal outcome.
          if (shouldRefresh) refreshQuestions()
        }
      questionEvictionJobs[id] = job
      job.start()
    }
  }

  private fun clearQuestions() {
    synchronized(questionStateLock) {
      questionRefreshGeneration += 1
      publishQuestionsLocked(emptyList())
    }
  }

  /**
   * Reconnect/seq-gap recovery: refetch history for the current session without the
   * beginHistoryLoad transient-state reset. Runs pending when the request begins stay
   * owned until that authoritative snapshot resolves them; resetting healthOk here
   * would block sends after reconnect.
   */
  private fun refreshHistoryForRecovery(
    forceHealth: Boolean = false,
    cacheReady: CompletableDeferred<Unit>? = null,
    invalidateDefaultModel: Boolean = false,
    reopenWindow: Boolean = false,
  ) {
    val (key, generation) =
      synchronized(gatewayScopeApplyLock) {
        // Automatic hydration retries history failures without dismissing unrelated action errors.
        if (historyLoadErrorGeneration != null) updateErrorText(null)
        val key = normalizeRequestedSessionKey(_sessionKey.value)
        val previousGeneration = historyLoadGeneration.get()
        val generation = historyLoadGeneration.incrementAndGet()
        if (reopenWindow) {
          clearHistoryWindow()
        } else {
          historyWindow?.takeIf { it.owner.generation == previousGeneration }?.let {
            historyWindow =
              it.copy(
                owner = it.owner.copy(generation = generation),
                mutex = Mutex(),
                needsDefaults = it.needsDefaults || invalidateDefaultModel,
                paging = false,
              )
          }
          val paging = historyPagingMutable.value
          val updatingDefaults = historyWindow?.needsDefaults == true
          historyPagingMutable.value = paging.copy(loading = updatingDefaults, failed = paging.failed && !updatingDefaults)
        }
        if (invalidateDefaultModel) _defaultModelRef.value = null
        _sessionKey.value = key
        _historyLoading.value = true
        // A newer history request replaces transcript ownership, not an outstanding forced poll.
        pendingHealthRefresh = HealthRefresh(generation, forceHealth || pendingHealthRefresh?.force == true, refreshSessions = true)
        key to generation
      }
    val restoredRunIds =
      synchronized(pendingRuns) {
        val restored = disconnectedPendingRunIds.toSet()
        pendingRuns.addAll(restored)
        disconnectedPendingRunIds.clear()
        restored
      }
    restoredRunIds.forEach(::armPendingRunTimeout)
    publishRunPresentation()
    val runIdsToReconcile =
      synchronized(pendingRuns) {
        pendingRuns + optimisticMessagesByRunId.keys + unresolvedRepliesByRunId.keys
      }
    bootstrap(sessionKey = key, generation = generation, runIdsToReconcile = runIdsToReconcile, cacheReady = cacheReady)
  }

  // Once a chat is selected, cancelling its UI caller must not abandon hydration.
  private fun bootstrap(
    sessionKey: String,
    generation: Long,
    runIdsToReconcile: Set<String> = emptySet(),
    cacheReady: CompletableDeferred<Unit>? = null,
  ) = scope
    .async {
      val healthRefresh = synchronized(gatewayScopeApplyLock) { pendingHealthRefresh?.takeIf { it.historyGeneration == generation } }
      try {
        // Cache-first cold open: live history always replaces cached rows wholesale.
        try {
          primeFromCache(sessionKey, generation)
        } finally {
          cacheReady?.complete(Unit)
        }
        val historyResult =
          fetchAndApplyHistory(
            sessionKey,
            generation,
            purpose = HistoryRefreshPurpose.RestoreSession,
            runIdsToReconcile = runIdsToReconcile,
            refreshBranches = true,
            openRetries = HistoryOpenRetries(),
          )
        if (historyResult !is HistoryRefreshResult.Applied) return@async
        if (isSwarmEnabled()) refreshSwarmSessions()
      } catch (err: CancellationException) {
        throw err
      } catch (err: Throwable) {
        endHistoryLoad(sessionKey, generation, err)
      } finally {
        finishHistoryHealth(healthRefresh, generation)
        synchronized(gatewayScopeApplyLock) {
          if (endHistoryLoad(sessionKey, generation)) scheduleRecoveryHistoryReconciliation(sessionKey, generation, runIdsToReconcile)
        }
      }
    }.also { hydration ->
      // A disposed controller may cancel a queued bootstrap before its body starts.
      hydration.invokeOnCompletion { cacheReady?.complete(Unit) }
    }

  private fun endHistoryLoad(
    sessionKey: String,
    generation: Long,
    failure: Throwable? = null,
  ): Boolean =
    synchronized(gatewayScopeApplyLock) {
      if (!isCurrentHistoryLoad(sessionKey, _sessionKey.value, generation, historyLoadGeneration.get())) return false
      if (historyWindow?.disconnectedHello != null) clearHistoryWindow()
      if (failure != null) {
        if (historyWindow?.needsDefaults == true) {
          historyPagingMutable.value = historyPagingMutable.value.copy(loading = false, failed = true)
        }
        if (liveHistoryMarker?.generation != generation) historyAccessMutable.value = if (failure is GatewayRequestRejected) ChatHistoryAccess.Refused else ChatHistoryAccess.Unknown
        updateErrorText(failure.message, historyGeneration = generation)
      }
      _historyLoading.value = false
      true
    }

  private fun finishHistoryHealth(
    refresh: HealthRefresh?,
    generation: Long,
  ) {
    synchronized(gatewayScopeApplyLock) {
      if (refresh == null || pendingHealthRefresh !== refresh || refresh.historyGeneration != generation) return
      refresh.historyOwners -= 1
    }
  }

  /**
   * Requests live history and applies it to controller state, replacing any cached transcript.
   * Reports when a newer load superseded this request (stale responses are dropped).
   */
  private suspend fun fetchAndApplyHistory(
    sessionKey: String,
    generation: Long,
    purpose: HistoryRefreshPurpose,
    runIdsToReconcile: Set<String> = emptySet(),
    refreshBranches: Boolean = false,
    mutationReconciliationState: ChatOutboxBranchState? = null,
    transcriptOwner: ChatTranscriptHistoryRefresh.Owner? = null,
    openRetries: HistoryOpenRetries? = null,
  ): HistoryRefreshResult {
    // Snapshot-only Gateways retain their existing independent read semantics.
    // A cursor-backed window has one read/publication lane; route retirement does
    // not wait for an obsolete network request to release another owner's lock.
    var windowMutex =
      synchronized(gatewayScopeApplyLock) {
        historyWindow?.takeIf { it.owner == currentHistoryOwner() && (it.history.deltaCursor != null || it.history.newerCursor != null || it.history.olderCursor != null) }?.mutex
      }
    windowMutex?.lock()
    var healthRefresh: HealthRefresh? = null
    try {
      var requestSequence = historyRequestSequence.incrementAndGet()
      healthRefresh =
        synchronized(gatewayScopeApplyLock) {
          if (!isCurrentHistoryLoad(sessionKey, _sessionKey.value, generation, historyLoadGeneration.get())) return HistoryRefreshResult.Superseded
          pendingHealthRefresh?.takeIf { it.historyGeneration?.let { owner -> owner <= generation } == true }?.also {
            // Only current-generation history can finish the obligation; an older request
            // must not release it while a same-generation sibling can still apply.
            if (it.historyGeneration != generation) {
              it.historyGeneration = generation
              it.historyOwners = 0
            }
            it.historyOwners += 1
          }
        }
      while (true) {
        currentCoroutineContext().ensureActive()
        val runIdsOwnedAtRequest = synchronized(pendingRuns) { pendingRuns.toSet() }
        val reconciliationRunIds =
          if (purpose == HistoryRefreshPurpose.Transcript) {
            runIdsOwnedAtRequest + optimisticMessagesByRunId.keys + unresolvedRepliesByRunId.keys
          } else {
            runIdsToReconcile
          }
        val requestCacheScope = if (transcriptOwner != null) transcriptOwner.gatewayScope else currentCacheScope()
        val requestTracksDefaultAgent =
          if (transcriptOwner != null) transcriptOwner.defaultAgentRevision != null else activeSessionTracksDefaultAgent(sessionKey)
        awaitMainSessionReadiness(sessionKey, requestCacheScope)
        val requestSettingsGeneration = settingsPublicationGeneration.get()
        val requestDefaultAgentRevision = transcriptOwner?.defaultAgentRevision ?: currentDefaultAgentRevision()
        val requestAgentId =
          (if (transcriptOwner != null) transcriptOwner.agentId else resolveAgentIdForSessionKey(sessionKey))
            ?: return HistoryRefreshResult.OwnerUnavailable

        fun requestOwnerIsCurrent(): Boolean =
          resolveAgentIdForSessionKey(_sessionKey.value) == requestAgentId &&
            (
              !requestTracksDefaultAgent ||
                (currentDefaultAgentRevision() == requestDefaultAgentRevision && effectiveDefaultAgentId() == requestAgentId)
            )

        fun isCurrent(): Boolean =
          isCurrentHistoryLoad(sessionKey, _sessionKey.value, generation, historyLoadGeneration.get()) &&
            requestCacheScope == currentCacheScope() &&
            requestOwnerIsCurrent() &&
            requestSequence >= latestAppliedHistoryRequest

        if (!synchronized(gatewayScopeApplyLock) { isCurrent() }) return HistoryRefreshResult.Superseded
        // Subscribe before reading so no live custom row falls between the snapshot and delivery.
        sessionMessageSubscription.ensure(requestCacheScope?.gatewayId, sessionKey, requestAgentId)
        if (!synchronized(gatewayScopeApplyLock) { isCurrent() }) return HistoryRefreshResult.Superseded
        val branchSnapshot = currentSessionActionSnapshot(sessionKey)
        // Publishing a transcript establishes enqueue intent, not dispatch readiness. A requested
        // listing must still settle the active branch before health can release this scope.
        if (refreshBranches) branchSnapshot?.let { markOutboxBranchUnreconciled(it.gatewayScope, it.outboxScope()) }
        // Only a locally ambiguous mutation carries an earlier adoption boundary. Ordinary history
        // (including remote branch events) must settle earlier input before becoming visible.
        var historyBranchState = mutationReconciliationState ?: branchSnapshot?.let { branchState(it) }
        val activeRequestSequence = requestSequence
        synchronized(gatewayScopeApplyLock) { activeHistoryReads[activeRequestSequence] = HistoryRead(::isCurrent) }
        val windowOwner =
          ChatTranscriptHistoryRefresh.Owner(
            sessionKey,
            generation,
            requestCacheScope,
            requestAgentId,
            requestDefaultAgentRevision.takeIf { requestTracksDefaultAgent },
          )
        val window =
          synchronized(gatewayScopeApplyLock) {
            val current = historyWindow
            if (current?.disconnectedHello != null && openRetries != null && isCurrent()) {
              current.takeIf { it.disconnectedHello == historyHello && it.owner.copy(generation = generation) == windowOwner }
            } else {
              current?.takeIf { it.owner == windowOwner }
            }
          }
        val history: ChatHistory
        val publicationBeforeRead = synchronized(gatewayScopeApplyLock) { latestAppliedHistoryRequest }
        var appliedHistoryEntry: ChatSessionEntry? = null

        suspend fun reconcileAndPublishOutbox(snapshot: ChatHistory): Boolean {
          val changed = requestCacheScope != null && reconcileDurableSendsAgainstHistory(requestCacheScope.gatewayId, snapshot, requestAgentId)
          publishOutbox()
          return changed
        }

        var outboxChangedDuringPublication: Boolean? = null
        val applied =
          try {
            history =
              try {
                suspend fun readHistory(
                  cursor: String?,
                  limit: Int? = null,
                  directional: Boolean = false,
                  messageId: String? = null,
                ): ChatHistory {
                  val historyParams =
                    sessionRequestParams(sessionKey, requestAgentId) {
                      cursor?.let { put("cursor", JsonPrimitive(it)) }
                      limit?.let { put("limit", JsonPrimitive(it)) }
                      messageId?.let {
                        put("messageId", JsonPrimitive(it))
                        put("sessionId", JsonPrimitive(checkNotNull(window?.history?.sessionId)))
                      }
                    }
                  val inputRunIds =
                    if (directional) {
                      emptySet()
                    } else {
                      receiptInputRunIds(ChatOutboxScope(sessionKey, requestAgentId), _outboxItems.value) +
                        unresolvedRepliesByRunId.keys + runIdsOwnedAtRequest
                    }
                  val historyJson =
                    requestInputHistory(historyParams, inputRunIds) { params ->
                      val read: suspend () -> String = { requestGatewayBound(requestCacheScope?.gatewayId, "chat.history", params) }
                      val readAsOwner: suspend () -> String = {
                        val lease = captureRequestLease(requestCacheScope) ?: throw GatewayRequestNotEnqueued("not connected")
                        lease.request("chat.history", params) { enqueue ->
                          synchronized(gatewayScopeApplyLock) {
                            if (!isCurrent()) throw GatewayRequestNotEnqueued("history owner changed")
                            enqueue()
                          }
                        }
                      }
                      when {
                        transcriptOwner != null -> readAsOwner()
                        openRetries != null -> openRetries.read(read, readAsOwner)
                        else -> read()
                      }
                    }
                  val parsed =
                    parseHistory(
                      historyJson,
                      sessionKey,
                      if (directional) emptyList() else _messages.value,
                      window?.history.takeIf { cursor != null && !directional },
                      directional = directional,
                    )
                  if (window?.disconnectedHello != null && parsed.isDelta) {
                    val info = parsed.sessionInfo ?: throw InvalidHistoryCursor()
                    if (
                      info.sessionId != window.history.sessionId || info.sharingRole != window.history.sessionInfo?.sharingRole ||
                      info.visibility != window.history.sessionInfo?.visibility
                    ) {
                      throw InvalidHistoryCursor()
                    }
                    if (parsed.thinkingLevel == null) {
                      return parsed.copy(thinkingLevel = info.thinkingDefault ?: throw InvalidHistoryCursor())
                    }
                  }
                  return parsed
                }
                // Only advertised cursors opt into incremental reads. Invalid
                // replies never publish or advance the last accepted cursor.
                val cursor = window?.takeUnless { it.needsDefaults || it.history.newerCursor != null }?.history?.deltaCursor
                val previous = window?.takeIf { it.needsDefaults || (it.history.loadedOlder && cursor == null) }?.history

                suspend fun restoreRange(
                  page: ChatHistory,
                  restore: ChatHistory?,
                ): ChatHistory {
                  if (restore == null) return page
                  return refreshLoadedHistory(restore, page) { pageCursor, count, messageId ->
                    readHistory(pageCursor, count, directional = true, messageId = messageId)
                  }
                }
                val count = previous?.messages?.size ?: 0
                val limit = count.coerceAtMost(CHAT_HISTORY_MAX_ENTRIES).takeIf { it > CHAT_HISTORY_DEFAULT_ENTRIES }
                try {
                  if (cursor == null) restoreRange(readHistory(null, limit), previous) else readHistory(cursor)
                } catch (err: InvalidHistoryCursor) {
                  if (cursor == null && previous == null) throw err
                  if (!synchronized(gatewayScopeApplyLock) { isCurrent() }) return HistoryRefreshResult.Superseded
                  val tail = readHistory(null, limit)
                  if (cursor != null && err.deltaReset && window.history.loadedOlder) {
                    // Restoring the reader's position is optional; the fresh tail already owns the audio and cursor.
                    try {
                      restoreRange(tail, window.history)
                    } catch (cancelled: CancellationException) {
                      throw cancelled
                    } catch (_: InvalidHistoryCursor) {
                      synchronized(gatewayScopeApplyLock) {
                        if (!isCurrent()) return HistoryRefreshResult.Superseded
                        clearHistoryWindow()
                      }
                      readHistory(null)
                    } catch (_: Exception) {
                      currentCoroutineContext().ensureActive()
                      tail
                    }
                  } else {
                    // Rows already on screen stay readable even when the reader never asked for older pages.
                    window.history.takeIf { cursor != null && err.deltaReset }?.let { joinAcrossGap(it, tail) } ?: restoreRange(tail, previous)
                  }
                }
              } catch (err: CancellationException) {
                throw err
              } catch (err: Throwable) {
                if (!synchronized(gatewayScopeApplyLock) { isCurrent() }) return HistoryRefreshResult.Superseded
                throw err
              }
            historyPublicationMutex.withLock {
              synchronized(gatewayScopeApplyLock) {
                if (!isCurrent()) return@withLock HistoryRefreshResult.Superseded
                if (history.isDelta && latestAppliedHistoryRequest != publicationBeforeRead) return@withLock null
                val list = activeHistoryReads[activeRequestSequence]?.list
                val listedId = list?.row?.sessionId
                if (
                  listedId != null && history.sessionId != null && listedId != history.sessionId &&
                  history.sessionInfo?.let { list.acceptsHistory(it, requestSequence) } != true
                ) {
                  clearHistoryWindow()
                  return@withLock null
                }
              }
              val previousState =
                historyBranchState?.let { captured ->
                  // Continue only a committed history publication from this load. Never recapture after
                  // enqueue or borrow authority from branch listings or mutation-lease changes.
                  publishedHistoryBranch
                    ?.takeIf {
                      mutationReconciliationState == null &&
                        it.snapshot == branchSnapshot &&
                        it.generation == generation &&
                        it.state.revision > captured.revision
                    }?.state ?: captured
                }
              historyBranchState = previousState
              if (
                mutationReconciliationState == null &&
                branchSnapshot != null &&
                previousState != null
              ) {
                historyBranchState = reconcileOutboxHistory(
                  gatewayId = requestCacheScope?.gatewayId ?: return@withLock HistoryRefreshResult.OwnerUnavailable,
                  branchScope = branchSnapshot.outboxScope(),
                  previousState = previousState,
                  history = history,
                ) ?: return@withLock null
              }
              if (history.stoppedInputIds.isNotEmpty()) {
                if (!synchronized(gatewayScopeApplyLock) { isCurrent() }) return@withLock HistoryRefreshResult.Superseded
                // Store and publish the stop before settling the run cancels its watchdog or Retry replaces its ID.
                outboxChangedDuringPublication = reconcileAndPublishOutbox(history)
              }
              synchronized(gatewayScopeApplyLock) {
                if (!isCurrent()) return@synchronized HistoryRefreshResult.Superseded
                // Transcript events do not own settings or run state. They may finish
                // a pending load only while that exact load still needs its snapshot.
                val appliedPurpose =
                  if (
                    purpose == HistoryRefreshPurpose.Transcript &&
                    !hasCurrentHistorySnapshot(sessionKey)
                  ) {
                    HistoryRefreshPurpose.RestoreSession
                  } else {
                    purpose
                  }
                val reconcileRunState = appliedPurpose != HistoryRefreshPurpose.Transcript
                val list = activeHistoryReads[requestSequence]?.list
                val replacement = list != null && history.sessionInfo?.let { list.replacesSession(list.row, it) } == true
                if ((history.isDelta || replacement) && !reconcileRunState) {
                  appliedHistoryEntry = updateSessionFromHistory(history, requestAgentId, requestSequence, publishRunState = false, preserveSessionSettings = true)
                }
                val runIdsOwnedAfterRequest =
                  synchronized(pendingRuns) {
                    pendingRuns.filterNotTo(mutableSetOf()) { it in runIdsOwnedAtRequest }
                  }
                latestAppliedHistoryRequest = requestSequence
                val paging = historyWindow?.takeIf { it.owner == windowOwner }?.paging == true
                historyWindow =
                  HistoryWindow(
                    windowOwner,
                    history,
                    window?.mutex ?: Mutex(),
                    paging = paging,
                  )
                historyPagingMutable.value = history.paging(loading = paging, part = historyPagingMutable.value.part)
                _defaultModelRef.value = history.defaultModelRef
                if (mutationReconciliationState == null && branchSnapshot != null && historyBranchState != previousState) {
                  historyBranchState?.let { publishedHistoryBranch = PublishedHistoryBranch(branchSnapshot, generation, it) }
                }
                if (reconcileRunState) transferLostAckOwnershipFromHistory(history)
                val reportedRun = history.inFlightRun
                val inFlightRun = reportedRun?.takeUnless { hasTerminalRunTelemetry(it.runId) }
                val snapshotRunId = inFlightRun?.runId
                if (reconcileRunState) {
                  // A newer settings observation invalidates only this projection,
                  // not the useful transcript carried by the same history response.
                  appliedHistoryEntry =
                    updateSessionFromHistory(
                      history,
                      ownerAgentId = requestAgentId,
                      sequence = requestSequence,
                      publishRunState = false,
                      includeSessionInfo = appliedPurpose == HistoryRefreshPurpose.RestoreSession || replacement,
                      preserveSessionSettings =
                        requestSettingsGeneration != settingsPublicationGeneration.get() ||
                          pendingSettingsMutations.containsKey(sessionSettingsKey(sessionKey)),
                    )
                  latestAppliedRunSnapshot =
                    HistoryRunSnapshot(requestSequence, snapshotRunId, history.pendingInputIds)
                }
                history.sessionInfo?.takeIf { it.sessionId != null }?.let { info ->
                  if (list == null || list.acceptsHistory(info, requestSequence)) {
                    rememberSelectedManualTitle(info, sessionKey, requestAgentId)
                    activeSessionReads.forEach { read ->
                      if (read.gatewayScope == requestCacheScope && read.ownerAgentId == requestAgentId) read.observedSession = requestSequence to info
                    }
                  }
                }
                resolvePersistedReplies(history.messages)
                prunePersistedOptimisticMessages(history.messages)
                for (id in history.stoppedInputIds) {
                  if (locallyOwnedRun(id)) settleOutboxRun(id, currentChatComposerRoutingOwner())
                }
                if (reconcileRunState && snapshotRunId != null) {
                  reconciliationRunIds
                    .filterTo(mutableSetOf()) {
                      it != snapshotRunId &&
                        it !in history.pendingInputIds &&
                        !optimisticMessagesByRunId.containsKey(it) &&
                        !unresolvedRepliesByRunId.containsKey(it)
                    }.forEach { clearPendingRun(it, publishRunState = false) }
                }
                val confirmedIds = history.messages.mapNotNullTo(mutableSetOf()) { it.entryId }
                val pendingLive =
                  window
                    ?.liveMessages
                    .orEmpty()
                    .filter { it.entryId !in confirmedIds }
                    .takeIf { history.isDelta }
                    .orEmpty()
                historyWindow = historyWindow?.copy(liveMessages = pendingLive)
                val nextMessages = mergeOptimisticMessages(incoming = mergeHistoryMessages(history.messages, pendingLive), optimistic = localDisplayMessages())
                _messagesFromCache.value = false
                _messages.value = nextMessages
                _sessionId.value = history.sessionId
                history.sessionId?.let { sessionId ->
                  lastSelectedChatSessionByOwner[ChatAgentSessionSelectionOwner(requestCacheScope?.gatewayId, requestAgentId)]
                    ?.takeIf { it.key == sessionKey }
                    ?.observedSessionId = sessionId
                }
                liveHistoryMarker = LiveHistoryMarker(sessionKey = sessionKey, sessionId = history.sessionId, generation = generation)
                if (historyLoadErrorGeneration != null) {
                  updateErrorText(null)
                }
                if (reconcileRunState && reportedRun == null) {
                  // Only raw absence settles other acknowledged runs; rejecting an ended run does not.
                  // Queued pending inputs and unknown-outcome sends stay owned until started, settled, or expired.
                  reconciliationRunIds
                    .filterNot { runId ->
                      runId in history.pendingInputIds ||
                        (unknownOutcomeRunIds.contains(runId) && unresolvedRepliesByRunId.containsKey(runId))
                    }.forEach { clearPendingRun(it, publishRunState = false) }
                }
                if (reconcileRunState) {
                  clearTransientRunUiIfIdle()
                  inFlightRun?.let { adoptInFlightRun(it, runIdsOwnedAfterRequest) }
                }
                publishRunPresentation()
                _historyLoading.value = false
                enqueueTranscriptCacheWrite(
                  requestCacheScope,
                  requestAgentId,
                  sessionKey,
                  history.belowGap().messages,
                  appliedHistoryEntry.takeIf { appliedPurpose == HistoryRefreshPurpose.RestoreSession && history.sessionInfo != null },
                )
                HistoryRefreshResult.Applied(historyBranchState, appliedPurpose, history.sessionId)
              }
            }
          } finally {
            synchronized(gatewayScopeApplyLock) {
              activeHistoryReads.remove(activeRequestSequence)
              pruneRunTelemetryToAuthoritativeOwnership()
            }
          }
        if (applied == null) {
          // A branch write can reject current history without replacing its owner.
          // Keep the health obligation and refetch; never adopt the rejected response.
          synchronized(gatewayScopeApplyLock) {
            if (!isCurrent()) return HistoryRefreshResult.Superseded
            requestSequence = historyRequestSequence.incrementAndGet()
          }
          continue
        }
        if (applied !is HistoryRefreshResult.Applied) return applied
        syncSessionReactions()
        // Canonical history retires delivered rows before further RPCs can delay that proof.
        // Resuming their queued successors still waits for branch reconciliation and health.
        val outboxChanged = outboxChangedDuringPublication ?: reconcileAndPublishOutbox(history)
        appliedHistoryEntry?.let { acknowledgeUnreadIfNeeded(it.key, it, requireActive = true) }
        if (refreshBranches && branchSnapshot != null) {
          refreshSessionBranches(branchSnapshot, historyBranchState, BranchRefreshPurpose.Reconcile, historySequence = requestSequence)
        }
        windowMutex?.unlock()
        windowMutex = null
        pollHealthIfNeeded(sessionKey, generation)
        if (outboxChanged && synchronized(gatewayScopeApplyLock) { pendingHealthRefresh == null }) kickFlushForRoutedBacklog()
        if (history.newerCursor != null && synchronized(gatewayScopeApplyLock) { isCurrent() }) loadHistoryPage(older = false)
        return applied
      }
    } finally {
      windowMutex?.unlock()
      finishHistoryHealth(healthRefresh, generation)
    }
  }

  private suspend fun awaitMainSessionReadiness(
    sessionKey: String,
    requestScope: ChatCacheScope?,
  ) {
    val readiness =
      synchronized(mainSessionReadinessLock) {
        mainSessionReadiness
          ?.takeIf { state ->
            state.gatewayScope == requestScope && state.binding.key == sessionKey
          }?.ready
      }
    readiness?.await()
  }

  private suspend fun reconcileOutboxHistory(
    gatewayId: String,
    branchScope: ChatOutboxScope,
    previousState: ChatOutboxBranchState,
    history: ChatHistory,
  ): ChatOutboxBranchState? {
    val tip = if (history.hasActiveLeafEntryId) history.activeLeafEntryId else history.messages.asReversed().firstNotNullOfOrNull { it.entryId }
    if (previousState.switchPendingSinceMs != null || (tip == null && history.messages.isNotEmpty())) return previousState
    if (previousState.lastActiveLeafEntryId != null && previousState.hadPendingCommands && tip != null && tip in history.consumedInputEntries.values) {
      val delivered =
        commandOutbox.load(gatewayId).filter {
          it.outboxScope() == branchScope && it.branchEpoch == previousState.epoch && history.consumedEntry(it) == tip
        }
      if (delivered.isNotEmpty()) confirmDeliveredOutboxAttempts(delivered.associate { it.id to it.attemptVersion })
    }
    val firstRows =
      if (previousState.lastActiveLeafEntryId == null) {
        commandOutbox.load(gatewayId).filter { it.outboxScope() == branchScope && it.branchEpoch == previousState.epoch }
      } else {
        emptyList()
      }
    val persistedAttempts = history.persistedOutboxAttempts(firstRows)
    val receiptAnchor =
      if (tip != null && firstRows.isNotEmpty() && supportsInputCustody()) {
        firstRows.firstNotNullOfOrNull { row -> history.consumedEntry(row) }
      } else {
        null
      }
    // Room validates the captured revision and each attempt before publishing branch ownership.
    return commandOutbox.reconcileBranchScope(
      gatewayId = gatewayId,
      scope = branchScope,
      evidence = ChatOutboxBranchEvidence.History(previousState, persistedAttempts),
      activeLeafEntryId = receiptAnchor ?: tip,
      activeTranscriptEntryIds = history.messages.mapNotNullTo(mutableSetOf()) { it.entryId },
      lastError = OUTBOX_BRANCH_CHANGED_ERROR,
      gatewayChecksLeaf = supportsInputCustody(),
    )
  }

  /** Emits cached transcript/session rows for instant cold open; live data replaces them wholesale. */
  private suspend fun primeFromCache(
    sessionKey: String,
    generation: Long,
  ) {
    val cache = transcriptCache ?: return
    val requestCacheScope = currentCacheScope() ?: return
    val explicitAgentId = resolveAgentIdFromMainSessionKey(sessionKey)
    val selectedOwnerAgentId = _sessionOwnerAgentId.value
    val requestTracksDefaultAgent = explicitAgentId == null && selectedOwnerAgentId == null
    val requestDefaultAgentRevision = currentDefaultAgentRevision()
    val liveDefaultAgentId = effectiveDefaultAgentId()
    val requestAgentId =
      explicitAgentId
        ?: selectedOwnerAgentId
        ?: liveDefaultAgentId
        ?: runCatching { cache.loadLastDefaultAgentId(requestCacheScope.gatewayId) }.getOrNull()
        ?: return

    if (requestTracksDefaultAgent && liveDefaultAgentId == null) {
      // Cache I/O suspends. A newer hello/default-owner event must win before this persisted
      // fallback reaches composer state, or an offline owner can overwrite live routing proof.
      val persistedOwnerIsStillCurrent =
        requestCacheScope == currentCacheScope() &&
          currentDefaultAgentRevision() == requestDefaultAgentRevision &&
          currentDefaultAgentId()?.trim().isNullOrEmpty() &&
          effectiveDefaultAgentId() == null
      if (!persistedOwnerIsStillCurrent) return
      // The persisted owner is the routing proof for an offline process restart. Publish it to
      // composer consumers too; otherwise cached history and editable drafts disagree on owner.
      lastVerifiedDefaultAgentId = requestAgentId
      lastVerifiedDefaultAgentGatewayId = requestCacheScope.gatewayId
      composerDefaultAgentOwnerMutable.value = GatewayDefaultAgentOwner(requestCacheScope.gatewayId, requestAgentId)
      // NodeRuntime owns the device-scoped key shape. Rebuild it from persisted routing proof so
      // offline sends target the same immutable session instead of the mutable `main` alias.
      onOfflineDefaultAgentRestored(requestAgentId)
    }

    fun requestOwnerIsCurrent(): Boolean =
      resolveAgentIdForSessionKey(_sessionKey.value) == requestAgentId &&
        (
          !requestTracksDefaultAgent ||
            (
              currentDefaultAgentRevision() == requestDefaultAgentRevision &&
                (effectiveDefaultAgentId() == requestAgentId || (liveDefaultAgentId == null && effectiveDefaultAgentId() == null))
            )
        )
    val cached =
      runCatching { cache.loadTranscript(requestCacheScope.gatewayId, requestAgentId, sessionKey) }
        .getOrDefault(emptyList())
    synchronized(gatewayScopeApplyLock) {
      val projectedMessages = localDisplayMessages().toList()
      val visibleRowsAreOnlyProjected = _messages.value.all { message -> message in projectedMessages }
      if (
        cached.isNotEmpty() &&
        visibleRowsAreOnlyProjected &&
        requestCacheScope == currentCacheScope() &&
        requestOwnerIsCurrent() &&
        isCurrentHistoryLoad(sessionKey, _sessionKey.value, generation, historyLoadGeneration.get())
      ) {
        _messagesFromCache.value = true
        _messages.value = mergeOptimisticMessages(incoming = cached, optimistic = projectedMessages)
      }
    }
    if (_sessions.value.isEmpty()) {
      val cachedSessions = runCatching { cache.loadSessions(requestCacheScope.gatewayId, requestAgentId) }.getOrDefault(emptyList())
      synchronized(gatewayScopeApplyLock) {
        if (
          cachedSessions.isNotEmpty() &&
          _sessions.value.isEmpty() &&
          requestCacheScope == currentCacheScope() &&
          requestOwnerIsCurrent()
        ) {
          publishSessions(
            reconcileGlobalObserverDigestOwner(
              cachedSessions.map { session -> session.copy(ownerAgentId = requestAgentId) },
              activeAgentId = requestAgentId,
            ),
          )
        }
      }
    }
  }

  // Write-through uses the scope captured before the live request. Re-resolving here could put
  // an old response under a newly selected gateway. Failures are ignored: the cache is disposable.
  private fun enqueueTranscriptCacheWrite(
    requestCacheScope: ChatCacheScope?,
    agentId: String,
    sessionKey: String,
    messages: List<ChatMessage>,
    sessionInfo: ChatSessionEntry?,
  ) {
    val cache = transcriptCache ?: return
    val capturedScope = requestCacheScope ?: return
    // Enter the cache queue before releasing the publication lock: neither another IO thread
    // nor a reconnect health wait may let a newer snapshot persist ahead of this one.
    scope.launch(start = CoroutineStart.UNDISPATCHED) {
      cacheMutationMutex.withLock {
        if (capturedScope != currentCacheScope()) return@withLock
        runCatching { cache.saveTranscript(capturedScope.gatewayId, agentId, sessionKey, messages.map { it.retiringPrivateCommandDisplay() }, sessionInfo) }
      }
    }
  }

  private suspend fun persistSessions(
    requestCacheScope: ChatCacheScope?,
    agentId: String,
    sessions: List<ChatSessionEntry>,
    retainedSessionKey: String?,
  ) {
    val cache = transcriptCache ?: return
    val capturedScope = requestCacheScope ?: return
    cacheMutationMutex.withLock {
      if (capturedScope != currentCacheScope()) return@withLock
      runCatching { cache.saveSessions(capturedScope.gatewayId, agentId, sessions, retainedSessionKey) }
    }
  }

  // A missing selected row could be unpinned or just below earlier pins. Its optional exact
  // read owns only that live pin, never the roster mutex, window, browser invalidation or cache.
  private fun reconcileRetainedPin(
    selected: ChatSessionEntry,
    lease: GatewaySession.RequestLease,
    rosterIsCurrent: () -> Boolean,
  ): Job? {
    val id = selected.sessionId ?: return null
    val selection = currentSessionActionSnapshot(selected.key) ?: return null
    return scope.launch {
      fun ownsRead() = isActive && rosterIsCurrent() && isCurrentSessionAction(selection)
      val row =
        runCatchingCancellable {
          fetchSessionDescription(selection.sessionKey, selection.ownerAgentId) { method, params ->
            lease.request(method, params) { enqueue ->
              synchronized(gatewayScopeApplyLock) {
                if (!ownsRead()) throw GatewayRequestNotEnqueued("retained pin owner changed")
                enqueue()
              }
            }
          }
        }.getOrNull() ?: return@launch
      if (row.nonBlankString("key") != selected.key || row.nonBlankString("sessionId") != id ||
        (row.nonBlankString("agentId") ?: selection.ownerAgentId) != selection.ownerAgentId
      ) {
        return@launch
      }
      val pin = row["pinned"].asBooleanOrNull() ?: return@launch
      publishGatewayState(lease, ::ownsRead) {
        val current = currentSelectedSession() ?: return@publishGatewayState
        if (current.ownerAgentId != selection.ownerAgentId || current.sessionId != id ||
          (_sessionId.value != null && _sessionId.value != id) || current.pinned == pin
        ) {
          return@publishGatewayState
        }
        val shownPin = effectivePin(pin, current.sidebarParentKey, current.sidebarParentHidden)
        publishSessions(_sessions.value.map { if (it === current) current.copy(pinned = shownPin) else it }, invalidateBrowser = false)
      }
    }
  }

  private suspend fun fetchSessions(
    limit: Int?,
    archived: Boolean = false,
    offset: Int? = null,
    append: Boolean = false,
    preserveWindow: Boolean = false,
    wake: SessionWakeDeadline? = null,
    wakeLease: GatewaySession.RequestLease? = null,
    owner: SessionRosterOwner? = currentRosterOwner(),
  ): Boolean {
    val requestCacheScope = owner?.cacheScope
    val requestLimit = limit?.takeIf { it > 0 }
    val requestAgentId = owner?.agentId ?: return false

    fun requestOwnerIsCurrent(): Boolean = owner == currentRosterOwner() && (wake == null || wakeOwner == owner)
    val requestSequence = sessionsRequestSequence.incrementAndGet()
    val refresh = SessionSettingsRead(requestCacheScope, requestAgentId)
    synchronized(gatewayScopeApplyLock) {
      if (!append) retainedPinRead?.cancel()
      activeSessionReads.add(refresh)
    }
    try {
      retryFailedSessionSettingsReconciliations(requestCacheScope, requestAgentId)
      while (true) {
        // A sessions list must not straddle local settings transactions or newer
        // authoritative session events and restore stale picker state.
        waitForPendingSessionSettings(requestCacheScope)
        if (!requestOwnerIsCurrent() || requestSequence != sessionsRequestSequence.get()) return false
        val agentGeneration = rosterAgentGeneration.get()
        val (settingsRevision, historyAtRequest) =
          synchronized(gatewayScopeApplyLock) {
            refresh.settingsSnapshots.clear()
            refresh.historyUpdates.clear()
            refresh.placementEvents.clear()
            refresh.observedSession = null
            settingsMutationRevision(requestCacheScope) to historyRequestSequence.get()
          }
        val params = sessionListParams(requestAgentId, requestLimit, archived, offset = offset)
        val pinLease =
          if (!append && gatewayAdvertisesCapability(PERSONAL_SESSION_PINS_CAPABILITY) == true) wakeLease ?: captureRequestLease(requestCacheScope) else null
        val res =
          if (wakeLease == null) {
            requestGateway("sessions.list", params.toString())
          } else {
            wakeLease.request("sessions.list", params.toString()) { enqueue ->
              synchronized(gatewayScopeApplyLock) {
                if (!requestOwnerIsCurrent()) throw GatewayRequestNotEnqueued("roster owner changed")
                enqueue()
              }
            }
          }
        val parsed = parseSessions(res, offset ?: 0)
        val result = parsed.sessions.mapTo(mutableListOf()) { session -> session.copy(ownerAgentId = requestAgentId) }
        var retainedSessionKey: String? = null
        var readAgain = false

        fun publishRoster(): List<ChatSessionEntry>? =
          publishGatewayState(wakeLease, { requestOwnerIsCurrent() && requestSequence == sessionsRequestSequence.get() }) {
            if (
              agentGeneration != rosterAgentGeneration.get() ||
              settingsRevision != settingsMutationRevision(requestCacheScope) ||
              pendingSettingsMutations.any { (key, lane) -> key.gatewayScope == requestCacheScope && !lane.tail.isCompleted } ||
              refresh.hasConflictingSettings(result)
            ) {
              readAgain = true
              null
            } else {
              val activeSessionKey = _sessionKey.value
              val activeIndex = result.indexOfFirst { it.key == activeSessionKey }
              if (activeIndex >= 0) {
                val sample = SessionListSample(result[activeIndex], historyAtRequest)
                val winner =
                  refresh.observedSession
                    ?.takeIf { (sequence, info) -> sample.acceptsHistory(info, sequence) }
                    ?.let { (sequence, info) -> SessionListSample(info, sequence) }
                    ?: sample
                val selected = refresh.reconcileSelected(sample)
                val accepted =
                  if (sample.replacesSession(selected, winner.row)) {
                    winner.row.copy(ownerAgentId = requestAgentId)
                  } else {
                    selected
                  }
                activeHistoryReads.values.forEach { if (it.isCurrent()) it.list = winner }
                result[activeIndex] = accepted.withGatewayClock(parsed.clockOffsetMs)
                val window = historyWindow?.takeIf { it.owner.agentId == requestAgentId && it.owner == currentHistoryOwner() }
                val previousId = window?.history?.sessionId
                if (!archived && previousId != null && accepted.sessionId != null && previousId != accepted.sessionId) {
                  refreshHistoryForRecovery(reopenWindow = true)
                }
                rememberSelectedManualTitle(winner.row, activeSessionKey, requestAgentId)
              }
              // After the history merge above, which may carry an older placement than the event.
              val liveSessions = _sessions.value.associateBy { it.key }
              result.replaceAll { refresh.placementEvents.reconcile(it, liveSessions[it.key]) }
              val page = if (append) mergeSessionRosterPages(_sessions.value, result, rosterNavigationOnlyKey) else result
              // Keep an off-page selection for navigation, not as part of the Gateway-ranked prefix.
              val selected =
                if (page.none { it.key == activeSessionKey }) {
                  _sessions.value.firstOrNull { it.key == activeSessionKey && it.ownerAgentId == requestAgentId }
                } else {
                  null
                }
              rosterNavigationOnlyKey = selected?.key
              val sessions = if (selected == null) page else page + selected
              // A wake refresh invalidates mounted queries at recovery; a cursor append never does.
              sessionsListArchived = archived
              publishSessions(sessions, invalidateBrowser = false)
              if (requestCacheScope != null) parsed.clockOffsetMs?.let { gatewayClockSample = requestCacheScope to it }
              if (wake != null) sessionBrowserRevisionMutable.update { it + 1 }
              result.forEach { observeSessionSettings(it) }
              if (!append && !preserveWindow) sessionsListLimit = requestLimit
              if (archived) {
                clearSessionRosterPaging()
              } else {
                sessionRosterLoadedLimit = requestLimit?.plus(offset ?: 0)
                sessionRosterNextOffset = parsed.nextOffset
                sessionRosterHasMoreMutable.value = parsed.hasMore
              }
              // A cursor can introduce an earlier expiry but cannot retire the loaded prefix's.
              if (!archived) {
                val nextWake = parsed.wake?.takeUnless { it.serverMs == claimedWakeAt && wakeOwner == owner }
                if (!append || (nextWake != null && nextWake.serverMs < (loadedWindowWake?.serverMs ?: Long.MAX_VALUE))) {
                  loadedWindowWake = nextWake
                }
                if (!append) retryWake = null // A full accepted page also satisfies a pending retry.
                publishWindowWake()
              }
              val activeOutsideLocalWindow =
                sessions
                  .drop(MAX_CACHED_SESSIONS)
                  .any { session -> session.key == activeSessionKey }
              retainedSessionKey = activeSessionKey.takeIf { selected != null || parsed.isTruncated || activeOutsideLocalWindow }
              pruneRunTelemetryToAuthoritativeOwnership()
              publishRunPresentation()
              if (append && result.any { it.key == activeSessionKey }) retainedPinRead?.cancel()
              if (pinLease != null && selected != null) retainedPinRead = reconcileRetainedPin(selected, pinLease, ::requestOwnerIsCurrent)
              sessions
            }
          }

        val appliedSessions = historyPublicationMutex.withLock { publishRoster() }
        if (readAgain) continue
        if (appliedSessions == null) return false
        unreadPatchSessionKey?.let { trackedKey ->
          acknowledgeUnreadIfNeeded(
            key = trackedKey,
            entry = result.firstOrNull { it.key == trackedKey },
            requireActive = true,
          )
        }
        if (!archived) {
          sessionRosterReadMutable.value = true
          persistSessions(requestCacheScope, requestAgentId, appliedSessions, retainedSessionKey)
        }
        return true
      }
    } catch (err: CancellationException) {
      throw err
    } catch (err: Throwable) {
      if (!archived && requestCacheScope == currentCacheScope()) sessionRosterReadMutable.compareAndSet(null, false)
      if (wake != null && wakeLease != null) {
        publishGatewayState(wakeLease, ::requestOwnerIsCurrent) {
          val rejection = (err as? GatewayRequestRejected)?.gatewayError
          if (!wake.isRetry && (err is GatewayRequestOutcomeUnknown || rejection?.code == "UNAVAILABLE")) {
            // A failed read keeps one opportunity for a mounted view, on the same physical socket.
            val delayMs = maxOf(recoveryHistoryRetryDelayMs, rejection?.retryAfterMs?.toLong() ?: 0L)
            val retryAt = System.currentTimeMillis() + delayMs
            if (retryAt > (retryWake?.deadline?.localMs ?: Long.MIN_VALUE)) {
              retryWake = RosterWakeRetry(wake.copy(localMs = retryAt, isRetry = true), wakeLease)
            }
            publishWindowWake()
          } else if (retryWake == null) {
            // Even if this roster cannot recover, other scopes may be readable.
            sessionBrowserRevisionMutable.update { it + 1 }
          }
        }
      }
      return false
    } finally {
      synchronized(gatewayScopeApplyLock) {
        activeSessionReads.remove(refresh)
        pruneSettingsMutationRevision(requestCacheScope)
      }
    }
  }

  private fun currentChatMetadataScope(): ChatMetadataScope? {
    val sessionKey = _sessionKey.value
    val agentId = resolveAgentIdForSessionKey(sessionKey) ?: return null
    // Stable v2026.7.1-2 accepts only agentId. Retire this negotiation only when the
    // minimum supported Gateway contract guarantees session-scoped chat.metadata.
    return ChatMetadataScope(agentId, sessionKey)
  }

  private fun clearChatMetadata(nextScope: ChatMetadataScope? = null) {
    _commands.value = emptyList()
    _modelCatalog.value = emptyList()
    chatMetadataScope = nextScope
    chatMetadataLoaded = false
    chatMetadataNeedsStatusRefresh = false
  }

  private fun isChatMetadataNotice(text: NativeText?): Boolean =
    text == chatMetadataLoadError || text == chatMetadataRefreshError ||
      (text != null && text == chatMetadataCatalogWarning)

  private fun catalogRefreshWarning(catalog: GatewayModelCatalogResult): NativeText {
    val providers = catalog.failedProviders.take(3).joinToString(", ") + if (catalog.failedProviders.size > 3) ", …" else ""
    return when {
      providers.isNotEmpty() && catalog.models.isNotEmpty() -> {
        nativeText("Some models could not be refreshed (\$providers). Available models can still be selected. Tap Refresh to retry.", providers)
      }

      providers.isNotEmpty() -> {
        nativeText("Could not refresh models from \$providers. Tap Refresh to retry.", providers)
      }

      catalog.nativeRefreshFailed && catalog.models.isNotEmpty() -> {
        nativeText("Native model discovery failed. Available models can still be selected. Tap Refresh to retry.")
      }

      catalog.nativeRefreshFailed -> {
        nativeText("Native model discovery failed. Tap Refresh to retry.")
      }

      catalog.models.isNotEmpty() -> {
        nativeText("Some models could not be refreshed. Available models can still be selected. Tap Refresh to retry.")
      }

      else -> {
        chatMetadataRefreshError
      }
    }
  }

  private suspend fun fetchChatMetadata(refresh: ChatMetadataRefresh) {
    val requestSequence = refresh.sequence
    val requestCacheScope = refresh.cacheScope
    val metadataScope = refresh.metadataScope

    fun ownsScope(): Boolean =
      requestSequence == chatMetadataRequestSequence.get() &&
        requestCacheScope == currentCacheScope() &&
        metadataScope == currentChatMetadataScope()

    fun isCurrent(): Boolean = ownsScope() && !refresh.invalidated

    var metadataLoaded = false
    try {
      val requestSelection =
        synchronized(gatewayScopeApplyLock) {
          if (!isCurrent()) return
          if (chatMetadataScope != metadataScope) {
            clearChatMetadata(metadataScope)
            disableSwarmProgress()
          }
          currentSessionActionSnapshot(_sessionKey.value)
        }
      var requestedSwarmState: Boolean? = null
      runCatchingCancellable {
        val root =
          requestGatewayJson(
            requestCacheScope?.gatewayId,
            "chat.metadata",
            metadataScope.params(gatewayAdvertisesCapability(SESSION_SCOPED_CHAT_METADATA_CAPABILITY) == true),
          ).asObjectOrNull()
        val metadataSwarmEnabled = root?.get("swarmEnabled").asBooleanOrNull() == true
        synchronized(gatewayScopeApplyLock) {
          if (!isCurrent()) return
          _commands.value = parseChatCommands(root)
          synchronized(swarmLock) { swarmEnabled = metadataSwarmEnabled }
          requestedSwarmState = metadataSwarmEnabled
        }
        metadataLoaded = true
        val catalogParams =
          buildJsonObject {
            put("agentId", JsonPrimitive(metadataScope.agentId))
            put("sessionKey", JsonPrimitive(metadataScope.sessionKey))
            put("view", JsonPrimitive("configured"))
            put("includeDetails", JsonPrimitive(true))
            if (refresh.retryModelDiscovery) put("refresh", JsonPrimitive(true))
          }
        val catalogSupported = gatewayAdvertisesCapability(SESSION_SCOPED_MODEL_CATALOG_CAPABILITY) == true
        val catalogResult =
          if (catalogSupported) {
            requestGatewayJson(requestCacheScope?.gatewayId, GatewayMethod.ModelsList.rawValue, catalogParams).jsonObject
          } else {
            null
          }
        synchronized(gatewayScopeApplyLock) {
          if (isCurrent()) {
            val catalog = parseGatewayModelCatalog(catalogResult)
            _modelCatalog.value = catalog.models
            val refreshFailed = catalog.refreshFailed
            chatMetadataLoaded = true
            chatMetadataNeedsStatusRefresh = refreshFailed || catalog.hasPendingProviders
            _sessions.value.firstOrNull { it.key == _sessionKey.value }?.let(::publishSelectedSessionSettings)
            if (requestSelection != null && isCurrentSessionAction(requestSelection)) {
              if (!catalogSupported && _errorText.value == null) {
                updateLocalizedErrorText(nativeText("Update your Gateway to use session model choices."))
              } else if (refreshFailed && (_errorText.value == null || isChatMetadataNotice(_errorText.value))) {
                val warning = catalogRefreshWarning(catalog)
                chatMetadataCatalogWarning = warning
                updateLocalizedErrorText(warning)
              } else if (!refreshFailed && isChatMetadataNotice(_errorText.value)) {
                updateErrorText(null)
                chatMetadataCatalogWarning = null
              }
            }
          }
        }
      }.onFailure {
        synchronized(gatewayScopeApplyLock) {
          if (isCurrent()) chatMetadataNeedsStatusRefresh = true
          if (
            isCurrent() &&
            requestSelection != null &&
            isCurrentSessionAction(requestSelection) &&
            (_errorText.value == null || isChatMetadataNotice(_errorText.value))
          ) {
            updateLocalizedErrorText(if (metadataLoaded) chatMetadataRefreshError else chatMetadataLoadError)
          }
        }
      }
      if (!isCurrent()) return
      when (requestedSwarmState) {
        true -> refreshSwarmSessions()
        false -> resetSwarmProgress()
        null -> Unit
      }
    } finally {
      synchronized(gatewayScopeApplyLock) {
        if (chatMetadataRefresh === refresh) {
          chatMetadataRefresh = null
          if (refresh.invalidated && ownsScope()) {
            refreshChatMetadata(if (metadataLoaded) ChatMetadataRefreshReason.Invalidation else ChatMetadataRefreshReason.Retry)
          } else {
            _modelDiscoveryRetrying.value = false
            if (isCurrent() && refresh.statusRequested && (!chatMetadataLoaded || chatMetadataNeedsStatusRefresh)) {
              refreshChatMetadata(ChatMetadataRefreshReason.Status)
            }
          }
        }
      }
    }
  }

  private fun disableSwarmProgress() {
    synchronized(swarmLock) {
      swarmEnabled = false
      subagentsMutable.value = subagentsMutable.value?.copy(current = false)
    }
    resetSwarmProgress()
  }

  private fun resetSwarmProgress() {
    synchronized(swarmLock) {
      swarmRefreshJob?.cancel()
      swarmRefreshJob = null
      swarmRequestSequence.incrementAndGet()
      val owner = currentChatComposerRoutingOwner()
      if (swarmOwner != owner) {
        subagentsTracked = false
        subagentsMutable.value = null
      }
      swarmOwner = owner
      swarmActivityTracker.clear()
      swarmSessions = emptyList()
      _swarmGroups.value = emptyList()
      // Swarm support is resolved after the chat opens and must not stop following its children.
      if (subagentsTracked) scheduleSwarmRefresh(delayMs = 0)
    }
  }

  private fun isSwarmEnabled(): Boolean = synchronized(swarmLock) { swarmEnabled }

  /** Follows the children of the open chat until another chat is selected. */
  internal fun trackSubagents() {
    synchronized(swarmLock) { subagentsTracked = true }
    refreshSwarmSessions()
  }

  /** Reads what one child was asked and answered so far, without selecting its chat. */
  internal suspend fun readSubagentTranscript(
    owner: ChatComposerOwner,
    sessionKey: String,
  ): ChatHistory {
    if (owner != currentChatComposerRoutingOwner()) throw CancellationException()
    val params =
      buildJsonObject {
        put("sessionKey", JsonPrimitive(sessionKey))
        put("limit", JsonPrimitive(SUBAGENT_TRANSCRIPT_LIMIT))
      }
    val history = requestGatewayForGateway(checkNotNull(owner.gatewayStableId), "chat.history", params.toString())
    if (owner != currentChatComposerRoutingOwner()) throw CancellationException()
    return parseHistory(history, sessionKey, previousMessages = emptyList())
  }

  /** Stops only this child. The row changes when the Gateway confirms it. */
  internal suspend fun stopSubagent(
    owner: ChatComposerOwner,
    child: ChatSubagent,
  ) {
    if (child.state.finished || child.runId.isNullOrBlank() || owner != currentChatComposerRoutingOwner()) return
    val params =
      buildJsonObject {
        put("key", JsonPrimitive(child.key))
        put("runId", JsonPrimitive(child.runId))
      }
    requestGatewayForGateway(owner.gatewayStableId ?: return, "sessions.abort", params.toString())
    refreshSwarmSessions()
  }

  private fun observeSwarmEvent(payload: JsonObject): Boolean {
    if (synchronized(swarmLock) { !swarmEnabled && !subagentsTracked }) return false
    val parentKey = _sessionKey.value
    if (!chatSwarmEventBelongsToParent(payload) { candidate -> sameOutboxSession(candidate, parentKey) }) return false
    val observed = synchronized(swarmLock) { swarmActivityTracker.observe(payload) }
    if (!observed) {
      scheduleSwarmRefresh()
      return false
    }
    val source = payload["session"].asObjectOrNull() ?: payload
    val kind = (if ("kind" in payload) payload["kind"] else source["kind"]).asStringOrNull()?.trim()
    if (kind == "phase" || kind == "log") {
      publishSwarmGroups()
    } else {
      scheduleSwarmRefresh()
    }
    return true
  }

  private fun publishSwarmGroups(expectedLease: SwarmRefreshLease? = null) {
    val snapshot =
      synchronized(swarmLock) {
        if (expectedLease != null && !isSwarmRefreshLeaseCurrentLocked(expectedLease)) return
        val owner = swarmOwner ?: return
        SwarmProjectionSnapshot(
          lease = expectedLease ?: SwarmRefreshLease(owner, currentCacheScope() ?: return, swarmRequestSequence.get()),
          sessions = swarmActivityTracker.decorate(swarmSessions),
        )
      }
    val groups =
      buildChatSwarmGroups(snapshot.sessions) { candidate -> sameOutboxSession(candidate, snapshot.lease.owner.sessionKey) }
    synchronized(swarmLock) {
      if (!isSwarmRefreshLeaseCurrentLocked(snapshot.lease)) return
      _swarmGroups.value = if (swarmEnabled) groups else emptyList()
      if (expectedLease != null) subagentsMutable.value = ChatSubagentRoster(snapshot.lease.owner, chatSubagents(snapshot.sessions))
    }
  }

  private fun refreshSwarmSessions() {
    scheduleSwarmRefresh(delayMs = 0)
  }

  private fun scheduleSwarmRefresh(delayMs: Long = 250) {
    synchronized(swarmLock) {
      if (!swarmEnabled && !subagentsTracked) return
      val requestCacheScope = currentCacheScope() ?: return
      val lease =
        SwarmRefreshLease(
          owner = currentChatComposerRoutingOwner() ?: return,
          cacheScope = requestCacheScope,
          requestSequence = swarmRequestSequence.incrementAndGet(),
        )
      swarmRefreshJob?.cancel()
      swarmRefreshJob =
        scope.launch {
          if (delayMs > 0) delay(delayMs)
          fetchSwarmSessions(lease, attempt = 0)
        }
    }
  }

  private fun isSwarmRefreshLeaseCurrent(lease: SwarmRefreshLease): Boolean = synchronized(swarmLock) { isSwarmRefreshLeaseCurrentLocked(lease) }

  private fun isSwarmRefreshLeaseCurrentLocked(lease: SwarmRefreshLease): Boolean =
    (swarmEnabled || subagentsTracked) &&
      lease.requestSequence == swarmRequestSequence.get() &&
      lease.cacheScope == currentCacheScope() &&
      lease.owner == currentChatComposerRoutingOwner()

  private suspend fun fetchSwarmSessions(
    lease: SwarmRefreshLease,
    attempt: Int,
  ) {
    if (!isSwarmRefreshLeaseCurrent(lease)) return

    suspend fun children(view: String? = null): List<ChatSessionEntry> =
      collectChatSwarmChildSessions { offset ->
        if (!isSwarmRefreshLeaseCurrent(lease)) throw CancellationException()
        val params =
          buildJsonObject {
            put("includeGlobal", JsonPrimitive(false))
            put("includeUnknown", JsonPrimitive(false))
            put("configuredAgentsOnly", JsonPrimitive(true))
            put("spawnedBy", JsonPrimitive(lease.owner.sessionKey))
            if (view != null) {
              put("subagentView", JsonPrimitive(view))
              put("subagentRequesterAgentId", JsonPrimitive(lease.owner.agentId))
            }
            put("limit", JsonPrimitive(10_000))
            put("offset", JsonPrimitive(offset))
          }
        val root =
          requestGatewayJson(lease.cacheScope.gatewayId, "sessions.list", params).asObjectOrNull()
            ?: throw IllegalStateException("invalid sessions.list response")
        ChatSwarmSessionPage(
          sessions = root["sessions"].asArrayOrNull().orEmpty().mapNotNull { parseSessionEntry(it.asObjectOrNull()) },
          totalCount = root["totalCount"].asLongOrNull()?.toInt(),
          nextOffset = root["nextOffset"].asLongOrNull()?.toInt(),
          hasMore = root["hasMore"].asBooleanOrNull(),
        )
      }

    val rows =
      runCatchingCancellable {
        if (lease.owner.sessionKey == "global") {
          (children("working") + children("finished")).associateBy { it.key }.values.toList()
        } else {
          children()
        }
      }.getOrElse {
        if (isSwarmRefreshLeaseCurrent(lease)) {
          scheduleSwarmRetry(lease, attempt)
        }
        return
      }
    synchronized(swarmLock) {
      if (!isSwarmRefreshLeaseCurrentLocked(lease)) return
      if (swarmOwner != lease.owner) {
        swarmOwner = lease.owner
        swarmActivityTracker.clear()
      }
      swarmSessions = swarmActivityTracker.decorate(rows)
    }
    publishSwarmGroups(lease)
  }

  private fun scheduleSwarmRetry(
    lease: SwarmRefreshLease,
    attempt: Int,
  ) {
    val delayMs = SWARM_REFRESH_RETRY_DELAYS_MS.getOrNull(attempt) ?: return
    synchronized(swarmLock) {
      if (!isSwarmRefreshLeaseCurrentLocked(lease)) return
      swarmRefreshJob?.cancel()
      swarmRefreshJob =
        scope.launch {
          delay(delayMs)
          fetchSwarmSessions(lease, attempt = attempt + 1)
        }
    }
  }

  private suspend fun fetchSessionsForCurrentWindow(
    limit: Int? = null,
    archived: Boolean? = null,
    wake: SessionWakeDeadline? = null,
    wakeRequestOwner: SessionRosterOwner? = null,
    wakeLease: GatewaySession.RequestLease? = null,
    isCurrent: () -> Boolean = { true },
  ): Boolean =
    sessionRosterLoadMutex.withLock {
      // Owner first: a later switch then fails the owner checks below.
      val owner = currentRosterOwner()
      if (!isCurrent()) return@withLock false
      if (wake != null) {
        synchronized(gatewayScopeApplyLock) {
          if (wake.isRetry && retryWake?.deadline === wake && (wakeOwner != owner || wakeLease?.isCurrent() != true)) clearSessionWindowWake()
          if (owner == null || owner != wakeRequestOwner || wakeLease?.isCurrent() != true) return false
          if (wake.isRetry) {
            if (retryWake?.deadline !== wake) return false
            retryWake = null
          } else {
            // A later deadline's full read covers earlier claimants; don't move this watermark back on retry.
            if (wakeOwner == owner && (claimedWakeAt ?: Long.MIN_VALUE) >= wake.serverMs && loadedWindowWake?.serverMs != wake.serverMs) return false
            if (wakeOwner != owner) retryWake = null
            claimedWakeAt = wake.serverMs
            wakeOwner = owner
          }
          if (loadedWindowWake?.serverMs == wake.serverMs) loadedWindowWake = null
          publishWindowWake()
        }
      }
      // Wake invalidation runs when the read settles, so mounted queries don't spend it during a transient refusal.
      if (wake == null) sessionBrowserRevisionMutable.update { it + 1 }
      val requestArchived = archived ?: sessionsListArchived
      val pageSize = limit?.takeIf { it > 0 } ?: sessionsListLimit ?: SIDEBAR_SESSION_ROSTER_LIMIT.takeUnless { requestArchived }
      val loadedLimit =
        sessionRosterLoadedLimit.takeIf {
          !requestArchived && !sessionsListArchived && (limit == null || limit == sessionsListLimit)
        }
      fetchSessions(
        limit = loadedLimit?.let { maxOf(it, pageSize ?: it) } ?: pageSize,
        archived = requestArchived,
        preserveWindow = loadedLimit != null,
        wake = wake,
        wakeLease = wakeLease,
        owner = owner,
      )
    }

  private fun clearSessionWindowWake() {
    synchronized(gatewayScopeApplyLock) {
      loadedWindowWake = null
      retryWake = null
      claimedWakeAt = null
      wakeOwner = null
      sessionWindowWakeMutable.value = null
    }
  }

  internal fun refreshSessionsAfterWake(wake: SessionWakeDeadline) {
    val owner = currentRosterOwner() ?: return
    val lease =
      if (wake.isRetry) {
        synchronized(gatewayScopeApplyLock) { retryWake?.takeIf { it.deadline === wake }?.lease }
      } else {
        captureRequestLease(owner.cacheScope)
      } ?: return
    scope.launch { fetchSessionsForCurrentWindow(wake = wake, wakeRequestOwner = owner, wakeLease = lease) }
  }

  internal fun refreshSessionsForCurrentWindow(isCurrent: () -> Boolean = { true }) {
    scope.launch { fetchSessionsForCurrentWindow(isCurrent = isCurrent) }
  }

  private suspend fun pollHealthIfNeeded(
    sessionKey: String = _sessionKey.value,
    historyGeneration: Long? = null,
  ) {
    val refresh: HealthRefresh
    val requestCacheScope: ChatCacheScope?
    val selection: SessionActionSnapshot?
    val defaultAgentRevision: Long?
    val shouldPoll: Boolean
    synchronized(gatewayScopeApplyLock) {
      refresh =
        if (historyGeneration == null) {
          val pending = pendingHealthRefresh
          // Failed history releases its hold, not Refresh's forced health check.
          if (pending != null && pending.historyGeneration == historyLoadGeneration.get() && pending.historyOwners > 0) return
          pending ?: HealthRefresh()
        } else {
          if (!isCurrentHistoryLoad(sessionKey, _sessionKey.value, historyGeneration, historyLoadGeneration.get())) return
          pendingHealthRefresh?.takeIf { it.historyGeneration?.let { owner -> owner <= historyGeneration } == true } ?: return
        }
      if (refresh.claimed) return
      val now = System.currentTimeMillis()
      shouldPoll = refresh.force || lastHealthPollAtMs?.let { now - it >= 10_000 } != false
      if (!shouldPoll && historyGeneration == null) return
      if (shouldPoll) lastHealthPollAtMs = now
      refresh.claimed = true
      pendingHealthRefresh = refresh
      requestCacheScope = currentCacheScope()
      selection = currentSessionActionSnapshot(sessionKey)
      defaultAgentRevision = currentDefaultAgentRevision().takeIf { activeSessionTracksDefaultAgent(sessionKey) }
    }
    val lease = captureRequestLease(requestCacheScope)

    fun ownsSelection(): Boolean =
      requestCacheScope == currentCacheScope() && sessionKey == _sessionKey.value &&
        selection == currentSessionActionSnapshot(sessionKey) &&
        (defaultAgentRevision == null || defaultAgentRevision == currentDefaultAgentRevision())

    fun isCurrent(): Boolean = pendingHealthRefresh === refresh && ownsSelection()

    // A session-action caller can stop awaiting history after this controller claimed its refresh.
    scope
      .async(start = CoroutineStart.UNDISPATCHED) {
        try {
          currentCoroutineContext().ensureActive()
          val healthy =
            if (!shouldPoll) {
              null
            } else {
              runCatchingCancellable {
                val connection = lease ?: throw GatewayRequestNotEnqueued("not connected")
                connection.request("health", null) { enqueue ->
                  synchronized(gatewayScopeApplyLock) {
                    if (!isCurrent()) throw GatewayRequestNotEnqueued("chat refresh superseded")
                    enqueue()
                  }
                }
                currentCoroutineContext().ensureActive()
                true
              }.getOrDefault(false)
            }
          var applied = false
          publishGatewayState(lease, ::isCurrent) {
            pendingHealthRefresh = null
            if (healthy == true) {
              if (historyGeneration != null) {
                restoreRunStateOnReconnect = false
                disconnectedReplyState.value = null
              }
              markHealthOk()
            } else if (healthy == false) {
              _healthOk.value = false
            }
            applied = true
          }
          if (!applied || lease?.isCurrent() != true || !synchronized(gatewayScopeApplyLock) { ownsSelection() }) return@async
          if (healthy == true) refreshChatMetadata(ChatMetadataRefreshReason.Health)?.join()
          if (refresh.refreshSessions && lease.isCurrent() && synchronized(gatewayScopeApplyLock) { ownsSelection() }) fetchSessionsForCurrentWindow()
        } finally {
          synchronized(gatewayScopeApplyLock) { refresh.claimed = false }
        }
      }.await()
  }

  // A healthy observation also releases work whose history waiter was cancelled after retirement.
  // The single-flight dispatcher rechecks branch readiness and connection ownership before sending.
  private fun markHealthOk() {
    _healthOk.value = true
    requestOutboxFlush()
  }

  private fun hasCurrentChatMetadata(): Boolean {
    val currentScope = currentChatMetadataScope() ?: return false
    return chatMetadataLoaded && chatMetadataScope == currentScope
  }

  /**
   * Durably admits one send (text plus decoded attachment bytes) before any network attempt.
   * Returns null after surfacing an actionable error; the composer must keep the draft then.
   */
  private suspend fun enqueueDurableSend(
    outboxScope: ChatCacheScope?,
    rename: QueuedRename?,
    sessionKey: String,
    text: String,
    thinkingLevel: String,
    attachments: List<OutgoingAttachment>,
    canPublishUi: () -> Boolean,
    canAdmit: () -> Boolean,
    ownerAgentId: String,
    idempotencyKey: String?,
    mentions: List<ChatHumanMention>,
    delivery: ChatSendDelivery,
  ): ChatOutboxItem? {
    if (outboxScope == null) {
      if (canPublishUi()) updateLocalizedErrorText(nativeText("Gateway health not OK; cannot send"))
      return null
    }
    val payloads =
      try {
        attachments.map { att ->
          OutboxAttachmentPayload(
            type = att.type,
            mimeType = att.mimeType,
            fileName = att.fileName,
            durationMs = att.durationMs,
            bytes = Base64.getDecoder().decode(att.base64),
          )
        }
      } catch (_: IllegalArgumentException) {
        if (canPublishUi()) updateLocalizedErrorText(nativeText("Could not stage an attachment for sending."))
        return null
      }
    val result =
      runCatchingCancellable {
        historyPublicationMutex.withLock {
          // Recheck the caller and selected attempt after the history wait, immediately before enqueue.
          if (!canAdmit()) return null
          commandOutbox
            .enqueue(
              gatewayId = outboxScope.gatewayId,
              sessionKey = sessionKey,
              text = text,
              thinkingLevel = thinkingLevel,
              nowMs = System.currentTimeMillis(),
              attachments = payloads,
              gatedEpoch = if (text.startsWith("/")) outboxScope.connectionGeneration else null,
              ownerAgentId = ownerAgentId,
              idempotencyKey = idempotencyKey,
              mentions = mentions,
              delivery = delivery,
            ).also { queued ->
              if (queued is ChatOutboxEnqueueResult.Queued && rename != null) {
                synchronized(gatewayScopeApplyLock) {
                  queuedRenames[queued.item.id] = rename
                  outboxPublicationRevision++
                }
              }
            }
        }
      }.getOrElse {
        if (canPublishUi()) updateLocalizedErrorText(chatOutboxQueueFailureText())
        return null
      }
    if (canPublishUi()) {
      updateLocalizedErrorText(
        when (result) {
          is ChatOutboxEnqueueResult.Queued -> null
          ChatOutboxEnqueueResult.QueueFull -> nativeText("Offline queue is full (\$OUTBOX_MAX_QUEUED messages); delete queued items first.", OUTBOX_MAX_QUEUED)
          ChatOutboxEnqueueResult.AttachmentsTooLarge -> nativeText("Attachments are too large to queue for one message; remove some and try again.")
          ChatOutboxEnqueueResult.StorageFull -> nativeText("Offline attachment storage is full; delete queued items first.")
          ChatOutboxEnqueueResult.Unavailable -> nativeText("Gateway health not OK; cannot send")
        },
      )
    }
    if (result !is ChatOutboxEnqueueResult.Queued) return null
    publishOutbox()
    return result.item
  }

  /**
   * Bytes for a queued row's photo thumbnail, read straight from the durable outbox chunks.
   * Only image attachments of a row this controller currently shows qualify, and only up to the
   * composer image ceiling, so the preview never pulls audio/video or an unbounded blob.
   */
  suspend fun loadOutboxImagePreview(attachment: ChatOutboxAttachment): ByteArray? {
    if (!attachment.isOutboxPreviewImage()) return null
    if (_outboxItems.value.none { row -> row.attachments.any { it.id == attachment.id } }) return null
    return runCatching { commandOutbox.loadAttachmentBytes(attachment.id) }.getOrNull()?.takeIf { it.isNotEmpty() }
  }

  /** Re-queues a failed or stopped message, optionally with new words, and sends it as soon as its turn comes. */
  fun retryOutboxCommand(
    id: String,
    text: String? = null,
  ) {
    val outboxScope = currentCacheScope() ?: return
    val row = _outboxItems.value.firstOrNull { it.id == id && it.canRetry } ?: return
    val renameRetry = if (queuedRenameTitle(row.text) != null) QueuedRename(outboxScope.gatewayId, expected = null, explicitlyRetried = true) else null
    scope.launch {
      val retryOwnerAgentId =
        row.ownerAgentId ?: resolveAgentIdFromMainSessionKey(row.sessionKey)
      if (retryOwnerAgentId == null) return@launch
      // Retry refreshes createdAt and requires this gateway's Failed state. The
      // compare-and-set keeps stale gateway or double Retry taps from reviving an in-flight row.
      val requeued =
        runCatching {
          historyPublicationMutex.withLock {
            val replacementId = UUID.randomUUID().toString()
            commandOutbox
              .requeueForRetryIfCurrent(
                gatewayId = outboxScope.gatewayId,
                id = id,
                expectedAttemptVersion = row.attemptVersion,
                expectedRetryCount = row.retryCount,
                expectedLastError = row.lastError,
                nowMs = System.currentTimeMillis(),
                gatedEpoch = if ((text ?: row.text).startsWith("/")) outboxScope.connectionGeneration else null,
                ownerAgentId = retryOwnerAgentId,
                replacementId = replacementId,
                text = text?.ifBlank { CHAT_ATTACHMENT_PLACEHOLDER_TEXT },
              ).also { changed ->
                if (changed > 0 && renameRetry != null) {
                  synchronized(gatewayScopeApplyLock) {
                    // Room chooses whether an ambiguous branch retry needs a new ID. Publication drops the unused key.
                    queuedRenames[id] = renameRetry
                    queuedRenames[replacementId] = renameRetry
                    outboxPublicationRevision++
                  }
                }
              }
          }
        }.getOrDefault(0)
      publishOutbox()
      if (requeued > 0) {
        acknowledgedRunIdByRowId.remove(id)
        unconfirmedSightings.remove(id)
        if (_healthOk.value) requestOutboxFlush()
      }
    }
  }

  fun deleteOutboxCommand(id: String) {
    scope.launch {
      runCatching { commandOutbox.delete(id) }
      acknowledgedRunIdByRowId.remove(id)
      publishOutbox()
      // Deleting an unresolved row can release its session's queued successors.
      if (_healthOk.value) requestOutboxFlush()
    }
  }

  /** Asks the Gateway about one unconfirmed message. Only proof changes it; an absent answer never resends it. */
  internal suspend fun checkDelivery(id: String): ChatDeliveryCheck {
    val outboxScope = currentCacheScope() ?: return ChatDeliveryCheck.Unavailable
    val row = _outboxItems.value.firstOrNull { it.id == id } ?: return ChatDeliveryCheck.Delivered
    val target = row.outboxScope() ?: return ChatDeliveryCheck.NotFound
    val runId = acknowledgedRunIdByRowId[id] ?: id
    val history =
      runCatchingCancellable {
        val response =
          requestInputHistory(sessionRequestParams(target.sessionKey, target.ownerAgentId), setOf(runId)) { params ->
            requestGatewayBound(outboxScope.gatewayId, "chat.history", params)
          }
        parseHistory(response, sessionKey = target.sessionKey, previousMessages = emptyList())
      }.getOrNull() ?: return ChatDeliveryCheck.Unavailable
    val inConversation = history.persistedOutboxAttempts(listOf(row)).isNotEmpty() || runId in history.consumedInputEntries
    val heldByGateway = runId in history.pendingInputIds || history.inFlightRun?.runId == runId
    when {
      inConversation -> confirmDeliveredOutboxAttempts(mapOf(row.id to row.attemptVersion))
      heldByGateway -> updateOutboxStatusOrNull(row, ChatOutboxStatus.Accepted, null)
      else -> return ChatDeliveryCheck.NotFound
    }
    publishOutbox()
    refreshCurrentHistoryBestEffort()
    kickFlushForRoutedBacklog()
    return ChatDeliveryCheck.Delivered
  }

  /** Stops photos that are still being prepared. Once the request is out, the Gateway owns the message. */
  internal fun stopUpload(id: String) = stoppableUploadIdsState.update { it - id }

  /** Rewrites one waiting message; false means it already left the queue. */
  internal suspend fun editQueuedMessage(
    id: String,
    text: String,
  ): Boolean {
    val outboxScope = currentCacheScope() ?: return false
    val saved =
      runCatchingCancellable {
        // The caller allows an empty caption only for a message with attachments.
        commandOutbox.updateQueuedText(id, text.ifBlank { CHAT_ATTACHMENT_PLACEHOLDER_TEXT }, gatedEpoch = if (text.startsWith("/")) outboxScope.connectionGeneration else null)
      }.getOrDefault(false)
    publishOutbox()
    // The edit supersedes any dispatch that was about to claim the old text.
    if (saved && _healthOk.value) requestOutboxFlush()
    return saved
  }

  /** Drops one waiting message; false means it already left the queue. */
  internal suspend fun discardQueuedMessage(id: String): Boolean {
    val discarded = runCatchingCancellable { commandOutbox.deleteIfQueued(id) }.getOrDefault(false)
    publishOutbox()
    if (discarded && _healthOk.value) requestOutboxFlush()
    return discarded
  }

  private suspend fun publishOutbox() {
    // Supersede older reads without making a claimed send wait on another refresh's I/O.
    val (outboxScope, revision) =
      synchronized(gatewayScopeApplyLock) {
        currentCacheScope() to ++outboxPublicationRevision
      }
    // A cancelled UI caller can still owe its durable claim to the controller-owned dispatcher.
    val items =
      if (outboxScope == null) emptyList() else runCatching { commandOutbox.load(outboxScope.gatewayId) }.getOrNull()
    synchronized(gatewayScopeApplyLock) {
      if (revision == outboxPublicationRevision && outboxScope == currentCacheScope()) {
        if (items != null) {
          if (queuedRenames.isNotEmpty()) {
            val pending = items.filter { it.status == ChatOutboxStatus.Queued || it.status == ChatOutboxStatus.Sending }.mapTo(mutableSetOf()) { it.id }
            queuedRenames.entries.removeAll { it.value.gatewayId == outboxScope?.gatewayId && it.key !in pending }
          }
          if (_outboxItems.value != items) {
            _outboxItems.value = items
            publishSessions(_sessions.value)
          }
        }
        _outboxPresentationRestored.value = outboxScope != null && items != null
      }
    }
  }

  /**
   * Sends queued outbox rows in dispatch order. Single-flight: health events can fire
   * repeatedly while a flush is already draining the queue.
   */
  private fun requestOutboxFlush() {
    outboxFlushRequested.set(true)
    outboxBranchReconcileRequested.set(true)
    scope.launch { reconcileOutboxBranchesThenDrain() }
  }

  private suspend fun reconcileOutboxBranchesThenDrain() {
    if (!outboxBranchReconcileInFlight.compareAndSet(false, true)) return
    // Reconciliation and delivery have separate single-flight owners. If delivery won the race,
    // leave this request pending so its finally block schedules reconciliation after the drain.
    if (outboxFlushInFlight.get()) {
      outboxBranchReconcileInFlight.set(false)
      // The drain can retire before this owner; recheck its handoff after releasing ours.
      if (!outboxFlushInFlight.get()) scope.launch { reconcileOutboxBranchesThenDrain() }
      return
    }
    try {
      while (outboxBranchReconcileRequested.getAndSet(false)) {
        val gatewayScope = currentCacheScope()
        if (_healthOk.value && gatewayScope != null) {
          reconcilePendingOutboxBranchScopes(gatewayScope)
        }
      }
    } finally {
      outboxBranchReconcileInFlight.set(false)
    }
    if (outboxBranchReconcileRequested.get()) {
      scope.launch { reconcileOutboxBranchesThenDrain() }
      return
    }
    drainOutboxFlushRequests()
  }

  private fun deferFlushForBranchReconciliation(): Boolean {
    if (!outboxBranchReconcileInFlight.get() && !outboxBranchReconcileRequested.get()) return false
    outboxFlushRequested.set(true)
    if (!outboxBranchReconcileInFlight.get()) scope.launch { reconcileOutboxBranchesThenDrain() }
    return true
  }

  private suspend fun drainOutboxFlushRequests() {
    if (!outboxFlushInFlight.compareAndSet(false, true)) return
    try {
      if (deferFlushForBranchReconciliation()) return
      while (outboxFlushRequested.getAndSet(false)) {
        if (deferFlushForBranchReconciliation()) return
        flushOutboxPass()
      }
    } finally {
      outboxFlushInFlight.set(false)
      // A drain can consume the flush bit before its requester publishes reconciliation.
      // Preserve either pending request when handing off the single-flight owner.
      if (outboxFlushRequested.get() || outboxBranchReconcileRequested.get()) requestOutboxFlush()
    }
  }

  /** A few quick looks for an answer about to land. After that the Gateway's ticks and events wake the queue. */
  private fun scheduleReceiptRecheck() {
    val looks = receiptRechecks.get()
    if (looks >= MAX_RECEIPT_RECHECKS || !receiptRecheckScheduled.compareAndSet(false, true)) return
    scope.launch {
      delay(recoveryHistoryRetryDelayMs shl looks)
      receiptRechecks.compareAndSet(looks, looks + 1)
      receiptRecheckScheduled.set(false)
      if (_healthOk.value) requestOutboxFlush()
    }
  }

  private fun scheduleOutboxBranchReconciliationRetry() {
    if (!outboxBranchReconcileRetryScheduled.compareAndSet(false, true)) return
    scope.launch {
      delay(recoveryHistoryRetryDelayMs)
      outboxBranchReconcileRetryScheduled.set(false)
      if (_healthOk.value) requestOutboxFlush()
    }
  }

  private fun scheduleQueuedOutboxRecheck(gatewayId: String) {
    if (!queuedOutboxRechecks.add(gatewayId)) return
    scope.launch {
      delay(pendingRunTimeoutMs)
      queuedOutboxRechecks.remove(gatewayId)
      if (_healthOk.value && currentCacheScope()?.gatewayId == gatewayId &&
        _outboxItems.value.any { it.status == ChatOutboxStatus.Accepted && !locallyOwnedOutboxRow(it.id) }
      ) {
        requestOutboxFlush()
      }
    }
  }

  private suspend fun flushOutboxPass() {
    // The unscoped recovery sweep must succeed before this process claims a row. A transient
    // storage failure stays retryable, but never lets younger queued work bypass an ambiguous send.
    outboxRecoveryJob.join()
    if (!recoverInterruptedOutboxSends()) {
      _healthOk.value = false
      publishOutbox()
      return
    }
    var flushedAny = false
    try {
      // The whole flush is bound to one gateway scope; a connection switch mid-flush stops it
      // and the next health transition flushes under the new scope.
      val flushScope = currentCacheScope() ?: return
      runCatching { commandOutbox.expireStale(flushScope.gatewayId, System.currentTimeMillis()) }
      publishOutbox()
      while (_healthOk.value && currentCacheScope() == flushScope) {
        val rows = runCatching { commandOutbox.load(flushScope.gatewayId) }.getOrDefault(emptyList())
        val next = nextFlushableRow(rows, flushScope) ?: break
        when (sendOutboxItem(next, flushScope)) {
          OutboxSendOutcome.Sent -> {
            flushedAny = true
          }

          OutboxSendOutcome.Continue -> {}

          OutboxSendOutcome.Stop -> {
            break
          }
        }
      }
      // Accepted rows from an earlier process have no live run ownership; prove them against
      // canonical history now so restarts either retire them or surface them for review. The
      // second pass (after a short delay) both confirms turns whose transcript write lagged the
      // ACK and provides the second sighting that parks genuinely lost sends. Confirmations can
      // release queued successors in the same session, so they request a rerun of the drain.
      if (reconcileOrphanAcceptedRows(flushScope) > 0) {
        delay(recoveryHistoryRetryDelayMs)
        if (_healthOk.value && currentCacheScope() == flushScope) {
          reconcileOrphanAcceptedRows(flushScope)
        }
      }
    } finally {
      publishOutbox()
      if (flushedAny) {
        // Durable history replaces the queued bubbles; reconciliation matches by idempotency key.
        refreshCurrentHistoryBestEffort()
      }
    }
  }

  /**
   * First queued row whose session has no earlier unresolved row. Rows are in dispatch order, so
   * an unresolved row (queued behind a dispatch, ambiguous, or awaiting proof) holds only its own
   * session while other sessions keep flushing.
   */
  private fun nextFlushableRow(
    rows: List<ChatOutboxItem>,
    gatewayScope: ChatCacheScope,
  ): ChatOutboxItem? {
    val blockedSessions = mutableSetOf<Any>()
    for (row in rows) {
      val session: Any = row.outboxScope() ?: normalizeRequestedSessionKey(row.sessionKey)
      val outboxScope = row.outboxScope()
      val branchReady = outboxScope != null && isOutboxBranchReconciled(gatewayScope, outboxScope)
      if (outboxScope != null && row.status == ChatOutboxStatus.Queued && waitsForReply(row) && holdForReply(outboxScope)) continue
      val ready = row.status == ChatOutboxStatus.Queued || (row.status == ChatOutboxStatus.Accepted && resendGrants[row.id] == gatewayScope)
      if (ready && session !in blockedSessions && branchReady) return row
      if (outboxRowUnresolved(row)) blockedSessions.add(session)
    }
    return null
  }

  /** Checks and records the wait together, so a reply ending in between still releases it. */
  private fun holdForReply(scope: ChatOutboxScope): Boolean =
    synchronized(gatewayScopeApplyLock) {
      replyAhead(scope).also { held -> if (held) heldOutboxScopes.add(scope) }
    }

  private suspend fun reconcilePendingOutboxBranchScopes(
    flushScope: ChatCacheScope,
  ) {
    val rows = runCatching { commandOutbox.load(flushScope.gatewayId) }.getOrDefault(emptyList())
    val grouped =
      rows
        .filter { row ->
          row.status.isPending ||
            (row.status == ChatOutboxStatus.Failed && (row.lastError == OUTBOX_DELIVERY_UNCONFIRMED_ERROR || row.lastError == OUTBOX_BRANCH_CHANGED_ERROR))
        }.mapNotNull { row -> row.outboxScope()?.let { scope -> scope to row } }
        .groupBy(keySelector = { it.first }, valueTransform = { it.second })
    val branchScopes = grouped.keys.toMutableSet()
    ambiguousMutationReconciliationStates.keys
      .asSequence()
      .filter { it.gatewayScope == flushScope }
      .mapTo(branchScopes) { it.branchScope }
    for (branchScope in branchScopes) {
      val scopedRows = grouped[branchScope].orEmpty()
      if (isOutboxBranchReconciled(flushScope, branchScope)) continue
      val state = commandOutbox.branchState(flushScope.gatewayId, branchScope) ?: continue
      val reconciliationKey = ReconciledOutboxBranchScope(flushScope, branchScope)
      val savedCandidate = ambiguousMutationReconciliationStates[reconciliationKey]
      val mutationReconciliationState = savedCandidate?.takeIf { it.revision == state.revision }
      var savedState =
        mutationReconciliationState ?: state.also {
          if (savedCandidate != null) ambiguousMutationReconciliationStates.remove(reconciliationKey, savedCandidate)
        }
      try {
        val sessionKey = normalizeRequestedSessionKey(scopedRows.firstOrNull()?.sessionKey ?: branchScope.sessionKey)
        val isVisibleScope =
          sameOutboxSession(branchScope.sessionKey, _sessionKey.value) &&
            branchScope.ownerAgentId == resolveAgentIdForSessionKey(_sessionKey.value)?.trim()?.lowercase()
        val sessionId: String?
        val activeTranscriptEntryIds =
          if (isVisibleScope) {
            val snapshot =
              currentSessionActionSnapshot(_sessionKey.value)
                ?.takeIf { it.outboxScope() == branchScope }
                ?: continue
            val generation = historyLoadGeneration.incrementAndGet()
            val history = refreshHistoryForSessionAction(snapshot, generation, mutationReconciliationState) ?: continue
            savedState = history.branchState ?: continue
            sessionId = history.sessionId
            _messages.value.mapNotNullTo(mutableSetOf()) { it.entryId }
          } else {
            val historyJson =
              requestInputHistory(
                sessionRequestParams(sessionKey, branchScope.ownerAgentId),
                receiptInputRunIds(branchScope, scopedRows),
              ) { params -> requestGatewayBound(flushScope.gatewayId, "chat.history", params) }
            val history = parseHistory(historyJson, sessionKey = sessionKey, previousMessages = emptyList())
            sessionId = history.sessionId
            if (mutationReconciliationState == null) {
              savedState = reconcileOutboxHistory(flushScope.gatewayId, branchScope, savedState, history) ?: continue
              reconcileDurableSendsAgainstHistory(flushScope.gatewayId, history, branchScope.ownerAgentId, settleOnly = true)
            }
            history.messages.mapNotNullTo(mutableSetOf()) { it.entryId }
          }
        val branches =
          requestSessionBranches(
            gatewayId = flushScope.gatewayId,
            sessionKey = sessionKey,
            ownerAgentId = branchScope.ownerAgentId,
          )
        val activeLeaf = if (branches.isEmpty()) null else activeBranchLeafEntryId(branches) ?: continue
        if (
          commandOutbox.reconcileBranchScope(
            gatewayId = flushScope.gatewayId,
            scope = branchScope,
            evidence = ChatOutboxBranchEvidence.BranchListing(savedState, branches.mapTo(mutableSetOf()) { it.leafEntryId }),
            activeLeafEntryId = activeLeaf,
            activeTranscriptEntryIds = activeTranscriptEntryIds,
            lastError = OUTBOX_BRANCH_CHANGED_ERROR,
            gatewayChecksLeaf = supportsInputCustody(),
          ) != null
        ) {
          markOutboxBranchReconciled(flushScope, branchScope, sessionId)
          if (savedCandidate != null) ambiguousMutationReconciliationStates.remove(reconciliationKey, savedCandidate)
        }
      } catch (err: Throwable) {
        if (err is CancellationException) throw err
        if (
          branchListingUnsupported(err) &&
          !state.needsReconciliation &&
          state.switchPendingSinceMs == null
        ) {
          markOutboxBranchReconciled(flushScope, branchScope)
        }
      } finally {
        if (!isOutboxBranchReconciled(flushScope, branchScope)) {
          // Keep retries on the existing single-flight reconciliation lane; delivery stays
          // gated until authoritative history and branch metadata both reconcile this scope.
          scheduleOutboxBranchReconciliationRetry()
        }
      }
    }
    publishOutbox()
  }

  /** Reconciles orphaned accepted rows against per-session history; returns how many remain. */
  private suspend fun reconcileOrphanAcceptedRows(
    flushScope: ChatCacheScope,
  ): Int {
    val rows = runCatching { commandOutbox.load(flushScope.gatewayId) }.getOrDefault(emptyList())
    val waiting =
      if (supportsInputCustody()) {
        rows.mapNotNullTo(mutableSetOf()) { if (it.status == ChatOutboxStatus.Queued) it.outboxScope() else null }
      } else {
        emptySet()
      }
    val orphanSessions =
      rows
        .filter { it.needsReceipt() }
        .mapNotNull { row ->
          row.outboxScope()?.takeIf { it in waiting || row.isLocalChat(it.ownerAgentId) || !locallyOwnedOutboxRow(row.id) }
        }.toSet()
    if (orphanSessions.isEmpty()) return 0
    var changed = false
    for (branchScope in orphanSessions) {
      if (!_healthOk.value || currentCacheScope() != flushScope) break
      val history =
        try {
          val previousState = commandOutbox.branchState(flushScope.gatewayId, branchScope) ?: continue
          if (previousState.switchPendingSinceMs != null) continue
          val historyJson =
            requestInputHistory(
              sessionRequestParams(branchScope.sessionKey, branchScope.ownerAgentId),
              receiptInputRunIds(branchScope, rows),
            ) { params -> requestGatewayBound(flushScope.gatewayId, "chat.history", params) }
          val history = parseHistory(historyJson, sessionKey = branchScope.sessionKey, previousMessages = emptyList())
          // Record continuity before retiring the only send that can prove an empty root's
          // first append. Otherwise the next refresh can park its queued successors.
          if (reconcileOutboxHistory(flushScope.gatewayId, branchScope, previousState, history) == null) {
            continue
          }
          history
        } catch (err: CancellationException) {
          throw err
        } catch (_: Throwable) {
          // Keep the rows accepted; the next flush or history apply reconciles them.
          continue
        }
      changed = reconcileDurableSendsAgainstHistory(flushScope.gatewayId, history, branchScope.ownerAgentId) || changed
    }
    if (changed) {
      receiptRechecks.set(0)
      publishOutbox()
      // A confirmed row may have been the head blocking queued successors in its session;
      // the level-triggered request makes the drain run another pass so released rows send.
      outboxFlushRequested.set(true)
    }
    val remaining = runCatching { commandOutbox.load(flushScope.gatewayId) }.getOrDefault(emptyList())
    if (remaining.any { it.status == ChatOutboxStatus.Accepted && it.outboxScope() in waiting && locallyOwnedOutboxRow(it.id) }) {
      scheduleReceiptRecheck()
    }
    return remaining.count { it.status == ChatOutboxStatus.Accepted && !locallyOwnedOutboxRow(it.id) }
  }

  /**
   * Applies canonical history proof to durable rows: any row whose `id:user` idempotency key is
   * persisted retires (regardless of state; proof always wins so a manual retry of an actually
   * delivered row can never double-send). Orphaned accepted rows absent from an idle history are
   * resent or parked only after two independent sightings, so a transcript write
   * that briefly lags the ACK is not misread as loss.
   */
  private suspend fun reconcileDurableSendsAgainstHistory(
    gatewayId: String,
    history: ChatHistory,
    ownerAgentId: String,
    settleOnly: Boolean = false,
  ): Boolean {
    val rows = runCatching { commandOutbox.load(gatewayId) }.getOrDefault(emptyList())
    if (rows.isEmpty()) return false
    val inFlightRunId = history.inFlightRun?.runId
    val sessionRows =
      rows.filter { row ->
        sameOutboxSession(row.sessionKey, history.sessionKey) &&
          (row.ownerAgentId ?: resolveAgentIdFromMainSessionKey(row.sessionKey)) == ownerAgentId
      }
    var changed = false
    val confirmed = history.persistedOutboxAttempts(sessionRows)
    if (confirmed.isNotEmpty()) {
      changed = confirmDeliveredOutboxAttempts(confirmed)
    }
    for (row in sessionRows) {
      if (row.id in confirmed || row.status == ChatOutboxStatus.Stopped) continue
      val receiptId = acknowledgedRunIdByRowId[row.id] ?: row.id
      val stopped = row.id in history.stoppedInputIds || receiptId in history.stoppedInputIds
      if (stopped || (row.needsReceipt() && receiptId in history.cancelledReceiptIds)) {
        val status = if (stopped) ChatOutboxStatus.Stopped else ChatOutboxStatus.Failed
        if ((updateOutboxStatusOrNull(row, status, null) ?: 0) > 0) {
          resendGrants.remove(row.id)
          unconfirmedSightings.remove(row.id)
          acknowledgedRunIdByRowId.remove(row.id)
          changed = true
        }
        continue
      }
      if (settleOnly) continue
      if (row.awaitingReceipt() && (row.id in history.pendingReceiptIds || row.id in history.pendingInputIds || row.id == inFlightRunId)) {
        scheduleReceiptRecheck()
      }
      if (row.status != ChatOutboxStatus.Accepted) continue
      if (locallyOwnedOutboxRow(row.id)) continue
      // inFlightRunId must be non-null before the map compare: a missing in-flight run would
      // otherwise match rows with no acknowledged id (null == null) and block parking forever.
      val acknowledgedId = acknowledgedRunIdByRowId[row.id]
      val queued = row.id in history.pendingInputIds || acknowledgedId?.let { it in history.pendingInputIds } == true
      if (queued || (inFlightRunId != null && (row.id == inFlightRunId || acknowledgedId == inFlightRunId))) {
        scheduleQueuedOutboxRecheck(gatewayId)
        // The run is still alive on the gateway; its user turn persists with the run.
        unconfirmedSightings.remove(row.id)
        resendGrants.remove(row.id)
        continue
      }
      val known = row.id in history.knownInputIds || acknowledgedId?.let { it in history.knownInputIds } == true
      if (known) resendGrants.remove(row.id)
      val sightings = (unconfirmedSightings[row.id] ?: 0) + 1
      if (sightings >= 2) {
        val lost =
          !known && row.canResend && row.sentSessionId == history.sessionId &&
            supportsInputCustody()
        val grantScope = currentCacheScope()
        if (lost && grantScope != null) {
          if (resendGrants.put(row.id, grantScope) != grantScope) changed = true
          unconfirmedSightings.remove(row.id)
          acknowledgedRunIdByRowId.remove(row.id)
          continue
        }
        resendGrants.remove(row.id)
        val persisted = updateOutboxStatusOrNull(row, ChatOutboxStatus.Failed, OUTBOX_DELIVERY_UNCONFIRMED_ERROR)
        if (persisted == null) {
          // The park write failed; reporting a change anyway would spin confirm/park passes
          // against unavailable storage while the row's session stays blocked.
          rearmOutboxRecovery()
          _healthOk.value = false
        } else {
          unconfirmedSightings.remove(row.id)
          acknowledgedRunIdByRowId.remove(row.id)
          changed = true
        }
      } else {
        unconfirmedSightings[row.id] = sightings
      }
    }
    return changed
  }

  private suspend fun confirmDeliveredOutboxAttempts(attempts: Map<String, Int>): Boolean {
    val removed = runCatching { commandOutbox.confirmDeliveredAttempts(attempts) }.getOrDefault(0)
    attempts.keys.forEach(unconfirmedSightings::remove)
    attempts.keys.forEach(acknowledgedRunIdByRowId::remove)
    return removed > 0
  }

  private fun ChatHistory.consumedEntry(row: ChatOutboxItem): String? = if (row.needsReceipt()) consumedInputEntries[acknowledgedRunIdByRowId[row.id] ?: row.id] else null

  private fun ChatHistory.persistedOutboxAttempts(rows: List<ChatOutboxItem>): Map<String, Int> {
    if (rows.isEmpty()) return emptyMap()
    val provenIds =
      messages
        .mapNotNull { message ->
          if (message.role.trim().lowercase() != "user") return@mapNotNull null
          val key = message.idempotencyKey?.trim() ?: return@mapNotNull null
          if (!key.endsWith(":user")) return@mapNotNull null
          key.removeSuffix(":user").takeIf { it.isNotEmpty() }
        }.toSet()
    return rows.filter { it.id in provenIds || consumedEntry(it) != null }.associate { it.id to it.attemptVersion }
  }

  // Sent: acknowledged. Continue: row vanished or failed after a gateway response.
  // Stop: transport or persistence state cannot safely advance to younger work.
  private enum class OutboxSendOutcome { Sent, Continue, Stop }

  private suspend fun updateOutboxStatusOrNull(
    item: ChatOutboxItem,
    status: ChatOutboxStatus,
    lastError: String?,
  ): Int? =
    runCatchingCancellable {
      commandOutbox.updateStatusIfAttempt(
        item.id,
        item.attemptVersion,
        status,
        item.retryCount,
        lastError,
        expectedStatus = item.status,
      )
    }.getOrNull()

  private suspend fun claimOutboxRowOrNull(
    item: ChatOutboxItem,
    dispatchEpoch: Long?,
    retryCount: Int = item.retryCount,
    lastError: String? = item.lastError,
    sentSessionId: String? = null,
  ): Int? =
    runCatchingCancellable {
      receiptRechecks.set(0)
      commandOutbox.claimForSendingIfAttempt(item.id, item.attemptVersion, retryCount, lastError, dispatchEpoch, sentSessionId)
    }.getOrNull()

  private fun resendableSessionId(item: ChatOutboxItem): String? {
    if (!supportsInputCustody() || item.text.trimStart().startsWith("/")) return null
    val visible =
      sameOutboxSession(item.sessionKey, _sessionKey.value) &&
        item.ownerAgentId == resolveAgentIdForSessionKey(_sessionKey.value)
    if (visible) return _sessionId.value
    val key = item.outboxScope()?.let { reconciledOutboxBranchScope(currentCacheScope(), it) } ?: return null
    return reconciledOutboxSessionIds[key]?.takeIf { it.isNotEmpty() }
  }

  private suspend fun queuedRenameConflict(
    item: ChatOutboxItem,
    desired: String,
    scope: ChatCacheScope,
    agentId: String,
    expected: ManualTitle?,
  ): String? {
    if (expected == null) return OUTBOX_RENAME_UNVERIFIED_ERROR
    val key = normalizeRequestedSessionKey(item.sessionKey)
    val params = sessionRequestParams(key, agentId) { put("limit", JsonPrimitive(1)) }
    val info =
      runCatchingCancellable {
        val history = requestGatewayJson(scope.gatewayId, "chat.history", params).asObjectOrNull()
        history?.takeIf { it.nonBlankString("sessionKey")?.let { target -> target != key } != true }?.let { parseSessionEntry(it["sessionInfo"].asObjectOrNull()) }
      }.getOrNull()
    if (info?.sessionId == null || info.key != expected.canonicalKey || (info.ownerAgentId ?: resolveAgentIdFromMainSessionKey(info.key)) != agentId) {
      return OUTBOX_RENAME_UNVERIFIED_ERROR
    }
    return if (info.label == expected.label || info.label == desired) null else OUTBOX_RENAME_CHANGED_ERROR
  }

  private suspend fun sendOutboxItem(
    queuedItem: ChatOutboxItem,
    flushScope: ChatCacheScope,
  ): OutboxSendOutcome {
    val ownerAgentId = queuedItem.ownerAgentId ?: resolveAgentIdFromMainSessionKey(queuedItem.sessionKey)
    if (ownerAgentId != null) {
      // Let earlier settings writes settle before checking the name and claiming this row.
      val settingsKey = sessionSettingsKey(normalizeRequestedSessionKey(queuedItem.sessionKey), flushScope, ownerAgentId)
      if (!waitForPendingSessionSettings(settingsKey)) return OutboxSendOutcome.Stop
    }
    val desired = queuedRenameTitle(queuedItem.text)
    val rename = desired?.let { historyPublicationMutex.withLock { synchronized(gatewayScopeApplyLock) { queuedRenames[queuedItem.id] } } }
    // A live-intent bypass authorizes only this connection, even if the durable claim suspends.
    val renameLease = rename?.liveIntent?.takeIf { it.isCurrent() }
    val currentSessionId = resendableSessionId(queuedItem)
    val resendSessionId = queuedItem.sentSessionId.takeIf { resendGrants.remove(queuedItem.id, flushScope) }
    if (queuedItem.status == ChatOutboxStatus.Accepted && resendSessionId == null) return OutboxSendOutcome.Continue
    val parkReason =
      when {
        ownerAgentId == null -> OUTBOX_OWNER_CHANGED_ERROR
        resendSessionId != null && currentSessionId != null && currentSessionId != resendSessionId -> OUTBOX_DELIVERY_UNCONFIRMED_ERROR
        desired != null && renameLease == null && rename?.explicitlyRetried != true -> queuedRenameConflict(queuedItem, desired, flushScope, ownerAgentId, rename?.expected)
        else -> null
      }
    if (parkReason != null) {
      val parked = updateOutboxStatusOrNull(queuedItem, ChatOutboxStatus.Failed, parkReason)
      if (parked == null) {
        rearmOutboxRecovery()
        _healthOk.value = false
        return OutboxSendOutcome.Stop
      }
      publishOutbox()
      return OutboxSendOutcome.Continue
    }
    checkNotNull(ownerAgentId)
    // Claiming changes Queued to Sending without changing the attempt. Carry both forward so
    // completion's attempt/status check still rejects a later delete, retry, or branch change.
    val expectedLeafEntryId =
      if (supportsInputCustody()) {
        val target = ChatOutboxScope(normalizeRequestedSessionKey(queuedItem.sessionKey), ownerAgentId)
        val branch = commandOutbox.branchState(flushScope.gatewayId, target) ?: return OutboxSendOutcome.Stop
        branch.lastActiveLeafEntryId
      } else {
        null
      }
    val sentSessionId = resendSessionId ?: currentSessionId
    val retryCount = if (resendSessionId == null) queuedItem.retryCount else queuedItem.retryCount + 1
    val claimed = claimOutboxRowOrNull(queuedItem, flushScope.connectionGeneration, retryCount, sentSessionId = sentSessionId)
    publishOutbox()
    if (claimed == null) {
      // Never bypass an older row when its claim could not be made durable.
      _healthOk.value = false
      return OutboxSendOutcome.Stop
    }
    if (claimed == 0) return OutboxSendOutcome.Continue
    val item = queuedItem.copy(status = ChatOutboxStatus.Sending, retryCount = retryCount, sentSessionId = sentSessionId)
    // Bytes are loaded once per item; a storage failure here parks the row instead of sending
    // a message without the attachments the user staged with it.
    val attachments =
      runCatchingCancellable {
        loadOutboxAttachmentsForSend(item)
      }.getOrElse {
        val parked = updateOutboxStatusOrNull(item, ChatOutboxStatus.Failed, "attachments unavailable")
        if (parked == null) rearmOutboxRecovery()
        publishOutbox()
        return if (parked == null) {
          _healthOk.value = false
          OutboxSendOutcome.Stop
        } else {
          OutboxSendOutcome.Continue
        }
      }
    val projection =
      PendingRunProjection(
        owner = ChatComposerOwner(flushScope.gatewayId, ownerAgentId, normalizeRequestedSessionKey(item.sessionKey)),
        optimisticMessage = optimisticUserMessage(item, attachments),
        outboxItem = item,
      )
    dispatchingFlushProjection = projection
    return try {
      dispatchClaimedSend(attachments, projection, gatewayScope = flushScope, renameLease = renameLease, expectedLeafEntryId = expectedLeafEntryId)
    } finally {
      dispatchingFlushProjection = null
    }
  }

  private suspend fun loadOutboxAttachmentsForSend(
    item: ChatOutboxItem,
  ): List<OutgoingAttachment> {
    if (item.attachments.isEmpty()) return emptyList()
    return commandOutbox.loadAttachments(item.id).map { loaded ->
      OutgoingAttachment(
        type = loaded.attachment.type,
        mimeType = loaded.attachment.mimeType,
        fileName = loaded.attachment.fileName,
        base64 = Base64.getEncoder().encodeToString(loaded.bytes),
        durationMs = loaded.attachment.durationMs,
      )
    }
  }

  /**
   * Adopts run ownership for a flush-dispatched row in the visible session so streaming, the
   * pending spinner, and reply reconciliation behave exactly like a direct send. The optimistic
   * bubble replaces the queued row bubble until canonical history carries the turn.
   */
  private fun adoptFlushedSend(
    projection: PendingRunProjection,
    ackRunId: String,
  ) {
    val runId = projection.outboxItem.id
    if (locallyOwnedRun(runId) || locallyOwnedRun(ackRunId)) return
    pendingRunProjectionsByRunId[runId] = projection
    armPendingRunProjectionDeadline(runId)
    projectPendingRun(runId)
    // Chat events for this turn arrive under the acknowledged run id; mirroring the direct
    // path's ownership transfer keeps the live run from looking foreign and timing out.
    if (ackRunId != runId) transferRunOwnership(runId, ackRunId, projection.optimisticMessage)
  }

  private data class DirectSendContext(
    val projection: PendingRunProjection,
    val gatewayScope: ChatCacheScope?,
  )

  private fun settleOutboxRun(
    runId: String,
    owner: ChatComposerOwner?,
    terminalSuccess: Boolean = false,
  ) {
    synchronized(gatewayScopeApplyLock) {
      if (terminalSuccess) retireRunTelemetry(runId)
      clearPendingRun(runId, owner = owner)
      removeOptimisticMessage(runId)
      unresolvedRepliesByRunId.remove(runId)
      runLifecycleOwner?.takeIf { it.identity.runId == runId }?.let {
        runLifecycleOwner =
          when {
            terminalSuccess -> it.copy(awaitingCanonicalTerminal = false)
            hasTerminalRunTelemetry(runId) -> it
            else -> null
          }
      }
    }
  }

  private sealed interface OutboxSendResult {
    data class Acknowledged(
      val ack: ChatSendAck,
    ) : OutboxSendResult

    data class NotDispatched(
      val error: String,
    ) : OutboxSendResult

    data object OwnerChanged : OutboxSendResult

    data object UploadStopped : OutboxSendResult
  }

  /** One network and durable-settlement owner after either lane claims a command. */
  private suspend fun dispatchClaimedSend(
    attachments: List<OutgoingAttachment>,
    projection: PendingRunProjection,
    direct: DirectSendContext? = null,
    gatewayScope: ChatCacheScope? = direct?.gatewayScope,
    renameLease: GatewaySession.RequestLease? = null,
    expectedLeafEntryId: String? = null,
  ): OutboxSendOutcome {
    val item = projection.outboxItem
    val gatewayId = projection.owner.gatewayStableId
    val ownerAgentId = projection.owner.agentId

    fun ownsDirectUi(): Boolean = direct?.projection?.owner?.matches(currentCacheScope(), _sessionKey.value) == true

    suspend fun persist(
      status: ChatOutboxStatus,
      error: String?,
    ): Int? = persistJournaledSendState(item, status, error, direct = direct != null)

    suspend fun persistUndispatched(error: String?): Int? {
      val resend = item.sentSessionId != null && item.retryCount > 0
      return persistJournaledSendState(
        if (resend) item.copy(retryCount = item.retryCount - 1) else item,
        if (resend) ChatOutboxStatus.Accepted else ChatOutboxStatus.Queued,
        error,
        direct = direct != null,
      )
    }

    suspend fun attempt(): OutboxSendResult {
      if (attachments.isNotEmpty()) stoppableUploadIdsState.update { it + item.id }
      val sessionKey = if (direct == null) normalizeRequestedSessionKey(item.sessionKey) else item.sessionKey
      if (direct == null) {
        val canonicalAgentId = resolveAgentIdFromMainSessionKey(sessionKey)
        if (canonicalAgentId != null && canonicalAgentId != ownerAgentId) return OutboxSendResult.OwnerChanged
        if (sessionKey != item.sessionKey) {
          // A pre-hello alias resolves once; a failed durable pin must prevent dispatch.
          runCatchingCancellable {
            commandOutbox.pinSessionKey(item.id, sessionKey)
          }.getOrElse {
            return OutboxSendResult.NotDispatched("could not pin the delivery session")
          }
        }
      }
      // Reconnect rechecks the visible model; other queued owners keep their captured level.
      val invited = _sessions.value.any { it.key == sessionKey && it.invitedAccess != null }
      val thinking =
        when {
          invited -> null
          direct == null && sessionKey == _sessionKey.value && !shouldSendThinkingLevel() -> "off"
          else -> item.thinkingLevel
        }
      // A message for a reply that has already ended starts a turn of its own.
      val queueMode = item.delivery.queueMode?.takeIf { item.delivery.waitsForReply || replyAhead(ChatOutboxScope(sessionKey, ownerAgentId)) }
      val params = buildChatSendParams(sessionKey, ownerAgentId, item.text, thinking, item.id, attachments, item.mentions, queueMode, item.delivery.replyToId, expectedLeafEntryId.takeIf { queueMode != ChatFollowUpMode.SendNow.rawValue })
      if (attachments.isNotEmpty() && item.id !in stoppableUploadIdsState.getAndUpdate { it - item.id }) return OutboxSendResult.UploadStopped
      if (!createLocalChat(sessionKey, ownerAgentId, gatewayScope)) throw GatewayRequestNotEnqueued("Could not create the chat")
      val response =
        when {
          renameLease == null -> requestGatewayBound(gatewayId, "chat.send", params)

          // Like the ordinary chat sender, let audio transcription finish before admission.
          attachments.any { it.mimeType.startsWith("audio/", ignoreCase = true) } -> renameLease.request("chat.send", params, timeoutMs = 0)

          else -> renameLease.request("chat.send", params)
        }
      return OutboxSendResult.Acknowledged(parseChatSendAck(json, response))
    }

    suspend fun settle(result: OutboxSendResult): OutboxSendOutcome {
      stopUpload(item.id)
      when (result) {
        OutboxSendResult.OwnerChanged -> {
          if (persist(ChatOutboxStatus.Failed, OUTBOX_OWNER_CHANGED_ERROR) != null) return OutboxSendOutcome.Continue
          _healthOk.value = false
          return OutboxSendOutcome.Stop
        }

        OutboxSendResult.UploadStopped -> {
          persist(ChatOutboxStatus.Stopped, null)
          direct?.let { settleOutboxRun(item.id, it.projection.owner) }
          return OutboxSendOutcome.Continue
        }

        is OutboxSendResult.NotDispatched -> {
          persistUndispatched(result.error)
          _healthOk.value = false
          return OutboxSendOutcome.Stop
        }

        is OutboxSendResult.Acknowledged -> {}
      }
      val ack = result.ack
      if (direct != null) unknownOutcomeRunIds.remove(item.id)
      // Interactive sends retain their existing permissive ACK policy. Reconnect requires a
      // recognized admission status and run ID before it adopts a previously hidden run.
      val accepted =
        !ack.isTerminalFailure &&
          (direct != null || (ack.normalizedStatus in setOf("ok", "started", "in_flight") && !ack.runId.isNullOrBlank()))
      val ackRunId = ack.runId
      if (direct == null && accepted && ackRunId != item.id) acknowledgedRunIdByRowId[item.id] = checkNotNull(ackRunId)
      val persisted =
        persist(
          if (accepted) ChatOutboxStatus.Accepted else ChatOutboxStatus.Failed,
          if (accepted) null else OUTBOX_DELIVERY_UNCONFIRMED_ERROR,
        )
      synchronized(gatewayScopeApplyLock) {
        // A side result may have finished this very attempt while its ACK was writing to Room.
        if (projection.sideResultReceived.get()) {
          acknowledgedRunIdByRowId.remove(item.id)
          return OutboxSendOutcome.Sent
        }
        if (direct != null) {
          if (accepted && ackRunId != null && ackRunId != item.id) acknowledgedRunIdByRowId[item.id] = ackRunId
          val actualRunId = ackRunId ?: item.id
          if (!ack.isTerminal) projectPendingRun(item.id)
          if (actualRunId != item.id) transferRunOwnership(item.id, actualRunId, direct.projection.optimisticMessage)
          if (ack.isTerminal) {
            settleOutboxRun(actualRunId, direct.projection.owner, terminalSuccess = ack.isTerminalSuccess)
            if (ownsDirectUi()) {
              if (ack.isTerminalSuccess) {
                refreshCurrentHistoryBestEffort(runIdsToReconcile = setOf(actualRunId))
              } else {
                updateLocalizedErrorText(nativeText("OpenClaw request failed."))
              }
            }
          }
          return OutboxSendOutcome.Sent
        }
        if (accepted && ack.isTerminalSuccess) {
          settleOutboxRun(checkNotNull(ackRunId), projection.owner, terminalSuccess = true)
        }
        if (persisted == null) {
          _healthOk.value = false
          return OutboxSendOutcome.Stop
        }
        if (!accepted) return OutboxSendOutcome.Continue
        if (persisted > 0 && !ack.isTerminal) adoptFlushedSend(projection, checkNotNull(ackRunId))
        return OutboxSendOutcome.Sent
      }
    }

    suspend fun fail(err: Throwable): OutboxSendOutcome {
      stopUpload(item.id)
      return when {
        err is CancellationException -> {
          // Process teardown leaves the claim for startup recovery. The direct caller's
          // UI lifetime does not cancel the controller-owned dispatch.
          throw err
        }

        projection.sideResultReceived.get() -> {
          OutboxSendOutcome.Sent
        }

        err is GatewayRequestNotEnqueued ||
          (
            err is GatewayRequestRejected && err.gatewayError.code == "UNAVAILABLE" &&
              err.gatewayError.details?.reason == "gateway-restarting" && err.gatewayError.details.retryable
          ) -> {
          // The restart admission fence rejected before execution; preserve the same ID for reconnect.
          persistUndispatched(if (direct != null) err.message else err.message ?: "send failed")
          direct?.let { settleOutboxRun(item.id, it.projection.owner) }
          if (direct == null || direct.gatewayScope == currentCacheScope()) _healthOk.value = false
          if (direct != null) publishOutbox()
          OutboxSendOutcome.Stop
        }

        err is GatewayRequestDefinitiveFailure -> {
          // A rejection can be a cached result from an admitted run; it never permits replay.
          val stopped =
            err is GatewayRequestRejected && err.gatewayError.code == "INVALID_REQUEST" &&
              err.gatewayError.details?.reason == "chat-input-cancelled" && err.gatewayError.details.endCause == "user-stop"
          val persisted =
            when {
              stopped -> {
                persist(ChatOutboxStatus.Stopped, null)
              }

              err is GatewayRequestTooLarge -> {
                persist(ChatOutboxStatus.Failed, OUTBOX_TOO_LARGE_ERROR)
              }

              gatewayId != null && err is GatewayRequestRejected && err.gatewayError.details?.reason == "active-leaf-changed" -> {
                val target = ChatOutboxScope(projection.owner.sessionKey, ownerAgentId)
                markOutboxBranchUnreconciled(currentCacheScope()?.takeIf { it.gatewayId == gatewayId }, target)
                commandOutbox.demoteSessionMutationToReconciliationState(gatewayId, target)
                val parked = persist(ChatOutboxStatus.Failed, OUTBOX_BRANCH_CHANGED_ERROR)
                requestOutboxFlush()
                parked
              }

              // The Gateway refused the request itself, so the message is certainly not there.
              err is GatewayRequestRejected && err.gatewayError.code == "INVALID_REQUEST" -> {
                persist(ChatOutboxStatus.Failed, null)
              }

              else -> {
                persist(ChatOutboxStatus.Failed, OUTBOX_DELIVERY_UNCONFIRMED_ERROR)
              }
            }
          if (direct != null) {
            settleOutboxRun(item.id, direct.projection.owner)
            if (!stopped && ownsDirectUi()) updateErrorText(err.message)
          } else if (persisted == null) {
            _healthOk.value = false
          }
          if (direct == null && persisted == null) OutboxSendOutcome.Stop else OutboxSendOutcome.Continue
        }

        err is GatewayRequestOutcomeUnknown -> {
          // Interactive ambiguity retains its live owner for history recovery; reconnect
          // has no pre-ACK projection and parks the input for explicit retry instead.
          val awaitsReceipt = direct != null || item.canResend
          persist(
            if (awaitsReceipt) ChatOutboxStatus.Accepted else ChatOutboxStatus.Failed,
            if (awaitsReceipt) null else OUTBOX_DELIVERY_UNCONFIRMED_ERROR,
          )
          if (direct == null) {
            _healthOk.value = false
          } else {
            val projected =
              synchronized(gatewayScopeApplyLock) {
                if (!ownsDirectUi()) {
                  settleOutboxRun(item.id, direct.projection.owner)
                  false
                } else {
                  projectPendingRun(item.id, outcomeUnknown = true)
                  true
                }
              }
            if (projected && _healthOk.value) refreshCurrentHistoryBestEffort(runIdsToReconcile = setOf(item.id))
          }
          OutboxSendOutcome.Stop
        }

        else -> {
          persist(ChatOutboxStatus.Failed, OUTBOX_DELIVERY_UNCONFIRMED_ERROR)
          if (direct == null) {
            _healthOk.value = false
          } else {
            settleOutboxRun(item.id, direct.projection.owner)
            if (ownsDirectUi()) updateErrorText(err.message)
          }
          OutboxSendOutcome.Stop
        }
      }
    }

    if (direct != null) {
      return try {
        settle(attempt())
      } catch (err: Throwable) {
        fail(err)
      }
    }
    val result =
      try {
        attempt()
      } catch (err: Throwable) {
        return fail(err)
      }
    // Reconnect settlement was never transport failure evidence. Keep its exceptions outside
    // request classification; direct dispatch intentionally owns the broader boundary above.
    return settle(result)
  }

  private suspend fun recoverInterruptedOutboxSends(): Boolean =
    outboxRecoveryMutex.withLock {
      if (outboxRecoveryComplete) return@withLock true
      runCatchingCancellable {
        commandOutbox.failSendingAfterRestart()
        outboxRecoveryComplete = true
        true
      }.getOrDefault(false)
    }

  private suspend fun rearmOutboxRecovery() {
    outboxRecoveryMutex.withLock { outboxRecoveryComplete = false }
  }

  private fun parkedSideQuestion(runId: String): PendingRunProjection? {
    val scope = currentCacheScope() ?: return null
    val row = _outboxItems.value.firstOrNull { it.id == runId } ?: return null
    if (row.status != ChatOutboxStatus.Failed || row.lastError != OUTBOX_DELIVERY_UNCONFIRMED_ERROR) return null
    if (row.gatedEpoch != scope.connectionGeneration || row.branchEpoch != row.scopeBranchEpoch) return null
    val owner = ChatComposerOwner(scope.gatewayId, row.ownerAgentId ?: return null, normalizeRequestedSessionKey(row.sessionKey))
    return PendingRunProjection(owner, optimisticUserMessage(row, emptyList()).copy(id = row.id, timestampMs = row.createdAtMs), row)
  }

  private fun handleSideResult(payloadJson: String) {
    val payload = json.parseToJsonElement(payloadJson).asObjectOrNull() ?: return
    if (payload.nonBlankString("kind") != "btw") return
    val runId = payload.nonBlankString("runId") ?: return
    val answer = payload["text"].asJsonStringOrNull()?.takeIf(String::isNotBlank) ?: return
    val item =
      synchronized(gatewayScopeApplyLock) {
        val projection =
          pendingRunProjectionsByRunId[runId]
            ?: acknowledgedRunIdByRowId[runId]?.let(pendingRunProjectionsByRunId::get)
            ?: dispatchingFlushProjection?.takeIf { it.outboxItem.id == runId || acknowledgedRunIdByRowId[it.outboxItem.id] == runId }
            ?: parkedSideQuestion(runId)
            ?: return
        val owner = projection.owner
        if (owner.gatewayStableId != currentCacheScope()?.gatewayId || owner.sessionKey != payload.nonBlankString("sessionKey")) return
        if (payload.nonBlankString("agentId")?.equals(owner.agentId, ignoreCase = true) == false) return
        if (!projection.sideResultReceived.compareAndSet(false, true)) return

        // This is proof of delivery, not a user/assistant pair that history will eventually contain.
        val question = projection.optimisticMessage
        val ownedRunId = question.runId ?: runId
        optimisticMessagesByRunId.remove(ownedRunId)
        unresolvedRepliesByRunId.remove(ownedRunId)
        if (runLifecycleOwner?.identity == ChatRunOwner(owner, ownedRunId)) runLifecycleOwner = null
        clearPendingRun(ownedRunId, owner = owner)
        if (owner == currentChatComposerRoutingOwner()) {
          val previous = sideAnswerState.value
          val evicted = previous.keys.firstOrNull()?.takeIf { previous.size >= MAX_VISIBLE_SIDE_ANSWERS }
          val remaining = if (evicted == null) previous else previous - evicted
          sideAnswerState.value = remaining + (question.id to answer)
          _messages.value = mergeOptimisticMessages(_messages.value.filterNot { it.id == evicted }, listOf(question))
        }
        projection.outboxItem
      }
    scope.launch {
      if (confirmDeliveredOutboxAttempts(mapOf(item.id to item.attemptVersion))) {
        publishOutbox()
        kickFlushForRoutedBacklog()
      }
    }
  }

  private fun handleChatEvent(payloadJson: String) {
    synchronized(gatewayScopeApplyLock) {
      val payload = json.parseToJsonElement(payloadJson).asObjectOrNull() ?: return
      val sessionKey = payload["sessionKey"].asStringOrNull()?.trim()
      val runId = payload["runId"].asStringOrNull()
      val state = payload["state"].asStringOrNull()
      val projection = runId?.let(pendingRunProjectionsByRunId::get)
      if (
        (!sessionKey.isNullOrEmpty() && sessionKey != _sessionKey.value) ||
        (projection != null && projection.owner != currentChatComposerRoutingOwner())
      ) {
        if (state == "final" || state == "aborted" || state == "error") {
          handleInactiveChatTerminal(
            payload = payload,
            runId = runId,
            owner = resolveChatEventRoutingOwner(sessionKey, projection),
          )
        }
        return
      }
      val isPending =
        if (runId != null) synchronized(pendingRuns) { pendingRuns.contains(runId) } else true
      val ownsDiagnostic =
        runLifecycleOwner?.let {
          it.awaitingCanonicalTerminal && it.identity.runId == runId && it.identity.owner == currentChatComposerRoutingOwner()
        } == true
      val isOwned = isPending || ownsDiagnostic || (runId != null && unresolvedRepliesByRunId.containsKey(runId))

      when (state) {
        "delta" -> {
          // Only show streaming text for runs we initiated in this controller.
          if (!isPending) return
          val text = parseAssistantDeltaText(payload)
          if (text != null) {
            updateStreamingAssistantText(runId, text)
          }
        }

        "final", "aborted", "error" -> {
          if (state == "final") {
            val privateMessage =
              payload["message"]
                .asObjectOrNull()
                ?.let { parseMessage(it) }
                ?.takeIf { it.privateCommandRedactedContent != null }
                ?.let { it.copy(runId = it.runId ?: runId) }
            if (privateMessage != null) {
              _messages.value = mergeHistoryMessages(_messages.value, listOf(privateMessage))
              historyWindow?.takeIf { it.owner == currentHistoryOwner() }?.let { window ->
                historyWindow = window.copy(liveMessages = mergeHistoryMessages(window.liveMessages, listOf(privateMessage)))
              }
            }
          }
          val terminalHasAssistantMessage =
            state == "final" && payload["message"].asObjectOrNull()?.get("role").asStringOrNull() == "assistant"
          val resolvesWithoutReply = state != "final" || !terminalHasAssistantMessage
          val wasTimedOut = runId != null && timedOutRunIds.remove(runId)
          if (runId != null && runId == lastHandledTerminalRunId) return
          if (runId != null && !isOwned && !wasTimedOut) {
            val hasLocalRun =
              synchronized(pendingRuns) { pendingRuns.isNotEmpty() } || unresolvedRepliesByRunId.isNotEmpty()
            if (!hasLocalRun) {
              // Another client or chat.inject can finish the open session. Refresh
              // idle history without allowing its terminal state to own local UI.
              lastHandledTerminalRunId = runId
              publishAssistantReplyFinalized(
                payload = payload,
                runId = runId,
                owner = currentChatComposerRoutingOwner(),
              )
              refreshCurrentHistoryBestEffort(purpose = HistoryRefreshPurpose.Transcript)
            }
            return
          }
          if (ownsDiagnostic) runLifecycleOwner = runLifecycleOwner?.copy(awaitingCanonicalTerminal = false)
          if (runId != null) {
            lastHandledTerminalRunId = runId
            retireRunTelemetry(runId)
          }
          publishAssistantReplyFinalized(
            payload = payload,
            runId = runId,
            owner = currentChatComposerRoutingOwner(),
          )
          if (wasTimedOut) {
            val hasNewerRun =
              synchronized(pendingRuns) { pendingRuns.isNotEmpty() } || unresolvedRepliesByRunId.isNotEmpty()
            if (!hasNewerRun) {
              clearLiveRunUi()
              updateLocalizedErrorText(
                if (state == "error") {
                  payload["errorMessage"].asStringOrNull()?.let(::verbatimText) ?: nativeText("Chat failed")
                } else {
                  null
                },
              )
            }
            publishRunPresentation()
            refreshCurrentHistoryBestEffort(purpose = HistoryRefreshPurpose.RestoreSession)
            return
          }
          if (state == "error" && (isPending || ownsDiagnostic)) {
            val modelFailure = parseChatModelFailure(payload["errorDetail"].asObjectOrNull(), _sessionKey.value, _selectedModelRef.value)
            _modelFailure.value = modelFailure
            updateLocalizedErrorText(
              if (modelFailure != null) null else payload["errorMessage"].asStringOrNull()?.let(::verbatimText) ?: nativeText("Chat failed"),
            )
          }
          val finalReply =
            if (terminalHasAssistantMessage && runId != null) {
              liveRunOwner(runId)?.let { ReplyRefresh(it, localRunKey(runId)) }
            } else {
              null
            }
          if (runId != null && !isPending) {
            clearLiveRunUi(runId)
            if (resolvesWithoutReply) terminalWithoutReplyRunIds.add(runId)
            publishRunPresentation()
            refreshCurrentHistoryBestEffort(
              runIdsToReconcile = setOf(runId),
              purpose = HistoryRefreshPurpose.RestoreSession,
              finalReply = finalReply,
            )
            return
          }
          val terminalRunIds =
            runId?.let(::setOf)
              ?: (synchronized(pendingRuns) { pendingRuns.toSet() } + unresolvedRepliesByRunId.keys)
          if (runId != null) {
            clearPendingRun(runId)
            if (resolvesWithoutReply) {
              terminalWithoutReplyRunIds.add(runId)
            }
          } else {
            terminalRunIds.forEach(::retireRunTelemetry)
            clearPendingRuns(clearOptimisticMessages = false, clearRunTelemetry = false)
          }
          if (runId == null) clearLiveRunUi()
          refreshCurrentHistoryBestEffort(
            runIdsToReconcile = terminalRunIds,
            purpose = HistoryRefreshPurpose.RestoreSession,
            finalReply = finalReply,
          )
        }
      }
    }
  }

  private fun handleSessionsChangedEvent(payloadJson: String) {
    val payload = json.parseToJsonElement(payloadJson).asObjectOrNull() ?: return
    val swarmEvent = observeSwarmEvent(payload)
    val swarmSource = payload["session"].asObjectOrNull()
    val swarmKindElement = if ("kind" in payload) payload["kind"] else swarmSource?.get("kind")
    val swarmKind = swarmKindElement.asStringOrNull()?.trim()
    if (swarmEvent && (swarmKind == "phase" || swarmKind == "log")) return
    val reason = payload["reason"].asStringOrNull()
    if (reason == "groups") refreshSessionGroups()
    if (isSessionSettingsMutation(payload)) {
      val session = eventSessionObject(payload)
      val key = payload["sessionKey"].asStringOrNull() ?: session?.get("key").asStringOrNull()
      val agentId =
        key?.let(::resolveAgentIdFromMainSessionKey)
          ?: payload["agentId"].asStringOrNull()
          ?: session?.get("ownerAgentId").asStringOrNull()
      val currentScope = currentChatMetadataScope()
      // Profile-only mutations do not change global credentials or the visible session key.
      if (key != null && currentScope?.sessionKey == key && currentScope.agentId == agentId) refreshCommands()
    }
    if (reason == "rewind" || reason == "branch-switch") {
      // Mutation events do not contain a session preview. Refresh the drawer even for a
      // background session and even when this event is deferred behind a local mutation lease.
      refreshSessionsForCurrentWindow()
      val sessionKey =
        (payload["sessionKey"].asStringOrNull() ?: payload["key"].asStringOrNull())
          ?.trim()
          ?.takeIf { it.isNotEmpty() }
          ?: return
      val ownerAgentId = payload["agentId"].asStringOrNull()?.trim()?.lowercase()
      val eventGatewayScope = currentCacheScope()
      val matchingScopes =
        reconciledOutboxSessionIds.keys
          .filter { candidate ->
            candidate.gatewayScope == eventGatewayScope &&
              sameOutboxSession(candidate.branchScope.sessionKey, sessionKey) &&
              (ownerAgentId == null || candidate.branchScope.ownerAgentId == ownerAgentId)
          }.mapTo(mutableSetOf()) { it.branchScope }
      _outboxItems.value
        .mapNotNull { it.outboxScope() }
        .filterTo(matchingScopes) { candidate ->
          sameOutboxSession(candidate.sessionKey, sessionKey) &&
            (ownerAgentId == null || candidate.ownerAgentId == ownerAgentId)
        }
      if (ownerAgentId != null) {
        matchingScopes += ChatOutboxScope(sessionKey, ownerAgentId)
      }
      matchingScopes.removeAll { candidate ->
        deferOutboxSessionMutationEventIfActive(eventGatewayScope, candidate, reason)
      }
      if (matchingScopes.isEmpty()) return
      scheduleSessionsChangedBranchReconciliation(
        eventGatewayScope = eventGatewayScope,
        sessionKey = sessionKey,
        ownerAgentId = ownerAgentId,
        matchingScopes = matchingScopes,
      )
      return
    }
    if (reason == "delete") {
      val sessionKey = payload["sessionKey"].asStringOrNull() ?: payload["key"].asStringOrNull()
      val ownerAgentId = payload["agentId"].asStringOrNull()
      if (
        !removeSessionEntry(sessionKey, ownerAgentId = ownerAgentId) &&
        sessionKey != null &&
        resolveAgentIdFromMainSessionKey(sessionKey) == null &&
        ownerAgentId == null
      ) {
        // Legacy ownerless hints cannot authorize deleting an agent's local state:
        // absence from a filtered drawer page is not proof that its session was deleted.
        refreshSessionsForCurrentWindow()
      } else {
        // A delete can remove a scoped match without touching any active row.
        sessionBrowserRevisionMutable.update { it + 1 }
      }
      return
    }
    applySessionEvent(
      payload = payload,
      refreshWhenMissing = true,
      authoritativeSessionSettings = true,
    )
  }

  private fun handleSessionObserverEvent(payloadJson: String) {
    val digest = runCatching { json.decodeFromString<SessionObserverDigest>(payloadJson) }.getOrNull() ?: return
    val selectedAgentId = _sessionOwnerAgentId.value ?: resolveAgentIdForSessionKey(_sessionKey.value)
    publishSessions(
      applySessionObserverDigest(
        _sessions.value,
        digest,
        activeAgentId = selectedAgentId,
      ),
    )
  }

  private fun scheduleSessionsChangedBranchReconciliation(
    eventGatewayScope: ChatCacheScope?,
    sessionKey: String,
    ownerAgentId: String?,
    matchingScopes: Set<ChatOutboxScope>,
  ) {
    matchingScopes.forEach { markOutboxBranchUnreconciled(eventGatewayScope, it) }
    val currentSnapshot =
      _sessionKey.value
        .takeIf { sameOutboxSession(it, sessionKey) }
        ?.let(::currentSessionActionSnapshot)
        ?.takeIf { ownerAgentId == null || ownerAgentId == it.ownerAgentId }
    val eventHistoryGeneration = currentSnapshot?.let { historyLoadGeneration.incrementAndGet() }
    scope.launch {
      val gatewayId = eventGatewayScope?.gatewayId
      if (gatewayId != null) {
        for (branchScope in matchingScopes) {
          commandOutbox.demoteSessionMutationToReconciliationState(gatewayId, branchScope)
        }
      }
      val snapshot = currentSnapshot
      if (snapshot == null || eventHistoryGeneration == null) {
        requestOutboxFlush()
        return@launch
      }
      val historyApplied = refreshHistoryForSessionAction(snapshot, eventHistoryGeneration, branchChanged = true)
      val branchesApplied =
        historyApplied?.let { refreshSessionBranches(snapshot, it.branchState, BranchRefreshPurpose.Reconcile) } == true
      if (!branchesApplied) requestOutboxFlush()
    }
  }

  private fun applySessionEvent(
    payload: JsonObject,
    refreshWhenMissing: Boolean,
    authoritativeSessionSettings: Boolean = false,
  ) {
    val eventObject = eventSessionObject(payload)
    val entry = eventObject?.let(::parseSessionEntry)
    val eventKey = entry?.key ?: payload.nonBlankString("sessionKey")
    val eventOwner =
      eventKey?.let(::resolveAgentIdFromMainSessionKey)
        ?: entry?.ownerAgentId
        ?: payload.nonBlankString("agentId")
    val visibleOwner = resolveAgentIdForSessionKey(_sessionKey.value)
    if (eventKey != null && entry?.sessionId != null) {
      val gatewayScope = currentCacheScope()
      reconciledOutboxSessionIds.keys
        .filter {
          it.gatewayScope == gatewayScope && it.branchScope.ownerAgentId == eventOwner &&
            sameOutboxSession(it.branchScope.sessionKey, eventKey)
        }.forEach { reconciledOutboxSessionIds.replace(it, entry.sessionId) }
    }
    // Retire remembered choices for every agent before filtering updates to the visible session.
    if (entry?.archived == true && eventOwner != null) {
      synchronized(gatewayScopeApplyLock) {
        val owner = ChatAgentSessionSelectionOwner(currentCacheScope()?.gatewayId, eventOwner)
        if (lastSelectedChatSessionByOwner[owner]?.key == entry.key) lastSelectedChatSessionByOwner.remove(owner)
      }
    }
    // Session keys can collide across agents. Never merge an ownerless or foreign event into
    // the visible agent-scoped snapshot; an authoritative refresh resolves ambiguous payloads.
    if (eventOwner == null || visibleOwner == null) {
      if (entry != null || refreshWhenMissing) refreshSessionsForCurrentWindow()
      return
    }
    if (eventOwner != visibleOwner) {
      if (entry == null && refreshWhenMissing) refreshSessionsForCurrentWindow()
      return
    }
    val phase = payload["phase"].asStringOrNull()
    val reason = payload["reason"].asStringOrNull()
    if (reason == "compact") {
      // Compaction events omit cleared fields. Read the full owner snapshot rather
      // than treating those omissions as a patch or inferring usage from the transcript.
      if (eventKey == _sessionKey.value) refreshHistoryForRecovery(reopenWindow = true) else refreshSessionsForCurrentWindow()
      return
    }
    if (eventKey == _sessionKey.value && (reason == "reset" || phase == "reset")) {
      synchronized(gatewayScopeApplyLock) {
        val history = historyWindow?.takeIf { it.owner == currentHistoryOwner() }?.history
        if (history != null && (history.deltaCursor != null || history.olderCursor != null || history.newerCursor != null)) {
          refreshHistoryForRecovery(reopenWindow = true)
        }
      }
      // Reset metadata must still reach the session settings owner below so queued
      // writes observe the new session identity. Snapshot-only reads stay unchanged.
    }
    // Durable transcript invalidations need no session snapshot or chat terminal event.
    if (eventKey == _sessionKey.value && (payload["message"] is JsonObject || phase == "message")) {
      val liveWindow = synchronized(gatewayScopeApplyLock) { historyWindow?.takeIf { it.owner == currentHistoryOwner() } }
      val owner = liveWindow?.owner
      scope.launch {
        liveWindow?.mutex?.withLock {
          synchronized(gatewayScopeApplyLock) {
            val window = historyWindow?.takeIf { it.owner == owner && owner == currentHistoryOwner() && it.history.deltaCursor != null }
            if (window != null) {
              val live = runCatching { reduceSessionMessage(window.liveMessages, payload, eventKey) }.getOrNull()
              if (live != null) {
                historyWindow = window.copy(liveMessages = live)
                _messages.value = mergeOptimisticMessages(mergeHistoryMessages(window.history.messages, live), localDisplayMessages())
              }
            }
          }
        }
      }
      refreshCurrentHistoryBestEffort(purpose = HistoryRefreshPurpose.Transcript)
    }
    val metadataMutation = isSessionSettingsMutation(payload)
    if (entry == null) {
      if (refreshWhenMissing) {
        var refreshOwnedByLane = false
        if (metadataMutation && eventKey != null) {
          val reconciliation =
            synchronized(gatewayScopeApplyLock) {
              val settingsKey = sessionSettingsKey(normalizeRequestedSessionKey(eventKey), ownerAgentId = eventOwner)
              val existingLane = pendingSettingsMutations[settingsKey]
              // An idle selected row may be outside the drawer window. Its invalidation
              // needs the same exact-read readiness barrier as a local settings write.
              val started =
                currentSelectedSession()
                  ?.takeIf { existingLane == null && it.key == settingsKey.sessionKey && it.ownerAgentId == eventOwner }
                  ?.let { confirmed ->
                    val completion = SessionSettingsCompletion(CompletableDeferred(), succeeded = true)
                    val lane =
                      SessionSettingsLane(
                        tail = completion.pending,
                        confirmed = confirmed,
                        confirmedThinkingLevel = _thinkingLevel.value,
                        reconciliation = completion,
                      )
                    pendingSettingsMutations[settingsKey] = lane
                    publishPendingSessionSettingsKeys()
                    Triple(settingsKey, lane, completion)
                  }
              (existingLane ?: started?.second)?.let { lane ->
                lane.observation = Any()
                lane.needsRefresh = true
                // In-flight writes drain first; failed reads retain the existing retry path.
                refreshOwnedByLane = lane.reconciliation?.pending?.isCompleted != true
              }
              if (started != null || activeSessionReads.any { it.gatewayScope == settingsKey.gatewayScope }) {
                incrementSettingsMutationRevision(settingsKey.gatewayScope)
              }
              if (settingsKey.sessionKey == _sessionKey.value) settingsPublicationGeneration.incrementAndGet()
              started
            }
          reconciliation?.let { (settingsKey, lane, completion) ->
            scope.launch { reconcileSessionSettings(settingsKey, lane, completion) }
          }
        }
        if (!refreshOwnedByLane) refreshSessionsForCurrentWindow()
      }
      return
    }
    val ownedEntry = reconcileSessionObserverProjectionOwner(entry, eventOwner)
    val terminalRunId =
      payload
        .nonBlankString("runId")
        ?.takeIf { phase == "end" || phase == "error" }
    val terminalWasLocal = terminalRunId?.let(::isLocallyOwnedRun) == true
    val terminalWasAdvertised = terminalRunId?.let { it in advertisedRunIds() } == true
    val settlesSelectedRun = terminalRunId != null && (terminalWasLocal || terminalWasAdvertised)
    val applied =
      synchronized(gatewayScopeApplyLock) {
        if (eventKey == _sessionKey.value && "label" in eventObject) rememberSelectedManualTitle(entry, entry.key, eventOwner)
        if ("sidebarRoot" in eventObject || "category" in eventObject || "sidebarParentKey" in eventObject) {
          val gatewayScope = currentCacheScope()
          activeHistoryReads.values.forEach { it.placementEvents.observe(entry) }
          activeSessionReads.forEach { read ->
            if (read.gatewayScope == gatewayScope && read.ownerAgentId == eventOwner) read.placementEvents.observe(entry)
          }
        }
        upsertSessionEntry(
          entry = if (ownedEntry.ownerAgentId == eventOwner) ownedEntry else ownedEntry.copy(ownerAgentId = eventOwner),
          replaceRunActivity = authoritativeSessionSettings && (isFullSessionSnapshot(payload) || isFullSessionSnapshot(eventObject)),
          clearedFields = parseExplicitSessionClears(eventObject),
          authoritativeSessionSettings = authoritativeSessionSettings,
          publishRunState = !settlesSelectedRun,
        )
      }
    acknowledgeUnreadIfNeeded(applied.key, applied, requireActive = true)
    if (!settlesSelectedRun) return
    val settledRunId = terminalRunId
    if (!entry.hasActiveRunMetadata) retireRunTelemetry(settledRunId)
    if (terminalWasLocal) {
      clearPendingRun(settledRunId)
    } else {
      publishRunPresentation()
    }
  }

  private fun isSessionSettingsMutation(payload: JsonObject): Boolean =
    payload["phase"].asStringOrNull() == "reset" ||
      when (payload["reason"].asStringOrNull()) {
        "patch", "command-metadata", "reset" -> true
        else -> false
      }

  private fun isFullSessionSnapshot(value: JsonObject): Boolean = "permissionMode" in value && "permissionModePending" in value

  private fun eventSessionObject(payload: JsonObject): JsonObject? =
    payload["session"].asObjectOrNull()?.let { session ->
      JsonObject(session + payload.filterKeys { it == "category" || it == "sidebarParentKey" })
    }
      ?: payload.takeIf {
        it["key"].asStringOrNull() != null ||
          // Full flattened snapshots carry both fields; identity-only invalidations
          // must still refresh instead of clearing omitted settings.
          (it["sessionKey"].asStringOrNull() != null && isFullSessionSnapshot(it))
      }

  // The gateway sends explicit JSON null for cleared display metadata on session
  // events; the merge must apply those clears instead of preserving stale values.
  private fun parseExplicitSessionClears(obj: JsonObject): Set<String> =
    listOf("label", "autoLabel", "displayName", "subject", "category", "sidebarParentKey")
      .filterTo(mutableSetOf()) { obj[it] is JsonNull }

  private fun isLocallyOwnedRun(runId: String): Boolean = synchronized(pendingRuns) { runId in pendingRuns } || unresolvedRepliesByRunId.containsKey(runId)

  private fun ownsLiveRunTelemetry(runId: String): Boolean = isLocallyOwnedRun(runId) || runId in advertisedRunIds()

  private fun handleAgentEvent(payloadJson: String) {
    val payload = json.parseToJsonElement(payloadJson).asObjectOrNull() ?: return
    synchronized(gatewayScopeApplyLock) {
      applyAgentEvent(payload)
    }
  }

  private fun applyAgentEvent(payload: JsonObject) {
    val sessionKey = payload["sessionKey"].asStringOrNull()?.trim()
    if (!sessionKey.isNullOrEmpty() && sessionKey != _sessionKey.value) return
    val runId = payload.nonBlankString("runId")
    val projection = runId?.let(pendingRunProjectionsByRunId::get)
    val routingOwner = currentChatComposerRoutingOwner()
    if (projection != null && projection.owner != routingOwner) return

    val stream = payload["stream"].asStringOrNull()
    val data = payload["data"].asObjectOrNull()
    if (stream == "usage") {
      val usageRunId = runId?.takeIf(::ownsLiveRunTelemetry) ?: return
      val sequence = payload["seq"].asPositiveJsonLongOrNull() ?: return
      val outputTokens = data?.get("outputTokens").asPositiveJsonLongOrNull() ?: return
      if (recordLiveRunUsage(usageRunId, sequence, outputTokens)) publishRunPresentation()
      return
    }
    if (stream == "lifecycle") {
      val phase = data?.get("phase").asStringOrNull()
      val isTerminal = phase == "end" || phase == "error"
      if (runId != null && !ownsLiveRunTelemetry(runId)) return
      if (runId == null && !isTerminal) return
      val lifecycleRunId = runId ?: locallyOwnedRunIds().singleOrNull() ?: return
      val sequence = payload["seq"].asPositiveJsonLongOrNull()
      when (phase) {
        "start" -> {
          val orderedSequence = sequence ?: return
          if (applyLiveRunLifecycle(lifecycleRunId, orderedSequence, terminal = false)) publishRunPresentation()
        }

        "end", "error" -> {
          val accepted =
            if (sequence == null) {
              retireRunTelemetry(lifecycleRunId)
              true
            } else {
              applyLiveRunLifecycle(lifecycleRunId, sequence, terminal = true)
            }
          if (!accepted) return
          if (isLocallyOwnedRun(lifecycleRunId)) {
            clearPendingRun(lifecycleRunId)
          } else {
            publishRunPresentation()
          }
        }
      }
      return
    }

    if (runId != null && !isLocallyOwnedRun(runId)) return
    if (stream == "thinking" || stream == "assistant" || stream == "tool") {
      val thinking = runId.takeIf { stream == "thinking" }
      if (thinkingRunId != thinking) {
        thinkingRunId = thinking
        publishRunPresentation()
      }
    }
    when (stream) {
      "assistant" -> {
        val text = data?.get("text")?.asStringOrNull()
        if (text != null) {
          updateStreamingAssistantText(runId, text) { routingOwner }
        }
      }

      "item" -> {
        val activity = data?.let { runCatching { json.decodeFromJsonElement<ChatAgentActivity>(it) }.getOrNull() } ?: return
        if (activity.kind == "preamble" || activity.suppressChannelProgress) return
        val toolCallId = activity.toolCallId ?: activity.itemId
        val ts = payload["ts"].asLongOrNull() ?: System.currentTimeMillis()
        synchronized(gatewayScopeApplyLock) {
          val owner = liveRunOwner(runId) { routingOwner }
          val existing = turnToolCallsById[owner to toolCallId]
          turnToolCallsById[owner to toolCallId] =
            (existing ?: ChatPendingToolCall(toolCallId, activity.name ?: activity.title, startedAtMs = ts, presentationId = "${owner?.runId.orEmpty()}:$toolCallId")).copy(activity = activity, isComplete = activity.phase == "end")
          publishPendingToolCalls()
        }
      }

      "tool" -> {
        val phase = data?.get("phase")?.asStringOrNull()
        val name = data?.get("name")?.asStringOrNull()
        val toolCallId = data?.get("toolCallId")?.asStringOrNull()
        if (phase.isNullOrEmpty() || name.isNullOrEmpty() || toolCallId.isNullOrEmpty()) return

        val ts = payload["ts"].asLongOrNull() ?: System.currentTimeMillis()
        synchronized(gatewayScopeApplyLock) {
          val owner = liveRunOwner(runId) { routingOwner }
          val key = owner to toolCallId
          val existing = turnToolCallsById[key]
          val updated =
            when (phase) {
              "start" -> {
                ChatPendingToolCall(
                  toolCallId = toolCallId,
                  name = name,
                  args = data.get("args").asObjectOrNull(),
                  startedAtMs = existing?.startedAtMs ?: ts,
                  isError = null,
                  liveDiff = existing?.liveDiff,
                  activity = existing?.activity,
                  reviews = existing?.reviews.orEmpty(),
                  presentationId = existing?.presentationId ?: "${owner?.runId.orEmpty()}:$toolCallId",
                )
              }

              "result" -> {
                existing?.copy(isComplete = true, isError = data["isError"].asBooleanOrNull() ?: existing.isError)
              }

              "review" -> {
                val review = parseChatCommandReview(data["review"]) ?: return
                existing?.copy(reviews = existing.reviews.withReview(review)) ?: return
              }

              "input_delta" -> {
                val diff = parseChatDiffStat(data["diff"]) ?: return
                existing?.copy(name = name, liveDiff = diff)
                  ?: ChatPendingToolCall(
                    toolCallId = toolCallId,
                    name = name,
                    startedAtMs = ts,
                    liveDiff = diff,
                    presentationId = "${owner?.runId.orEmpty()}:$toolCallId",
                  )
              }

              else -> {
                return
              }
            }
          if (updated != null) turnToolCallsById[key] = updated
          publishPendingToolCalls()
        }
      }

      "plan" -> {
        // Released Gateways through v2026.8.x only emit stream:"plan" and lack progressCard.get.
        // SUNSET 2026-10-18: this fallback is a fixed cutover window, not a permanent contract.
        // On that date delete it together with the Gateway's legacy stream:"plan" dual-emit and
        // the Apple twin in ChatViewModel+TransportEvents.swift. Tracked: #125639.
        if (gatewayAdvertisesMethod("progressCard.get") != false) return
        val planData = data ?: return
        if (planData["phase"].asStringOrNull() != "update") return
        val steps = parseChatPlanSteps(planData["steps"])
        if (steps.isEmpty()) {
          clearProgressCard(clearScopeKey = false)
          return
        }
        _progressCard.value =
          ChatProgressCard(
            revision = legacyProgressCardRevision.incrementAndGet(),
            updatedAt = payload["ts"].asLongOrNull() ?: 0L,
            markdown = planData.nonBlankString("explanation"),
            steps = steps,
          )
      }

      "error" -> {
        updateLocalizedErrorText(nativeText("Event stream interrupted; try refreshing."))
        if (runId == null) {
          clearPendingRuns()
          clearLiveRunUi()
        } else {
          clearPendingRun(runId)
        }
      }
    }
  }

  private fun handleInactiveChatTerminal(
    payload: JsonObject,
    runId: String?,
    owner: ChatComposerOwner?,
  ) {
    val normalizedRunId = runId?.trim()?.takeIf(String::isNotEmpty)
    if (normalizedRunId != null && normalizedRunId != lastHandledTerminalRunId) {
      lastHandledTerminalRunId = normalizedRunId
      retireRunTelemetry(normalizedRunId)
      publishAssistantReplyFinalized(
        payload = payload,
        runId = normalizedRunId,
        owner = owner,
      )
    }
    normalizedRunId?.let { clearPendingRun(it, owner = owner) }
  }

  private fun resolveChatEventRoutingOwner(
    sessionKey: String?,
    projection: PendingRunProjection?,
  ): ChatComposerOwner? {
    val gatewayStableId = currentCacheScope()?.gatewayId
    val normalizedSessionKey = sessionKey?.trim()?.takeIf(String::isNotEmpty)
    if (projection != null) {
      return projection.owner.takeIf { owner ->
        owner.gatewayStableId == gatewayStableId &&
          (normalizedSessionKey == null || owner.sessionKey == normalizedSessionKey)
      }
    }

    val eventSessionKey =
      when (normalizedSessionKey) {
        null -> return null
        "main" -> appliedMainSessionKey
        else -> normalizedSessionKey
      }
    return resolveChatComposerRoutingOwner(
      gatewayStableId = gatewayStableId,
      gatewayDefaultAgentId = effectiveDefaultAgentId(),
      sessionKey = eventSessionKey,
      mainSessionKey = appliedMainSessionKey,
    )
  }

  private fun publishAssistantReplyFinalized(
    payload: JsonObject,
    runId: String?,
    owner: ChatComposerOwner?,
  ) {
    if (payload["state"].asStringOrNull() != "final") return
    val normalizedRunId = runId?.trim()?.takeIf(String::isNotEmpty) ?: return
    val verifiedOwner = owner?.takeIf { it.routingVerified } ?: return
    val message = payload["message"].asObjectOrNull()
    val canonical = message?.get("openclawPrivateCommand").asObjectOrNull()
    val text =
      (canonical?.get("text").asStringOrNull() ?: parseAssistantDeltaText(payload))
        ?.trim()
        ?.takeIf(String::isNotEmpty) ?: return
    runCatching { onAssistantReplyFinalized(verifiedOwner, normalizedRunId, text) }
  }

  private fun parseAssistantDeltaText(payload: JsonObject): String? {
    val message = payload["message"].asObjectOrNull() ?: return null
    if (message["role"].asStringOrNull() != "assistant") return null
    val content = message["content"].asArrayOrNull() ?: return null
    return content.firstNotNullOfOrNull { item ->
      val obj = item.asObjectOrNull()?.takeIf { it["type"].asStringOrNull() == "text" }
      obj?.get("text").asStringOrNull()
    }
  }

  private fun publishPendingToolCalls() {
    synchronized(gatewayScopeApplyLock) {
      val activities =
        turnToolCallsById
          .map { (key, call) -> call.copy(runId = key.first?.runId) }
          .sortedBy { it.startedAtMs }

      val owner =
        if (activities.isEmpty()) {
          null
        } else {
          toolActivitiesMutable.value.owner
            ?: turnToolCallsById.keys.firstNotNullOfOrNull { it.first?.owner }
            ?: resolveChatComposerOwner(
              gatewayStableId = currentCacheScope()?.gatewayId,
              gatewayDefaultAgentId = _sessionOwnerAgentId.value ?: effectiveDefaultAgentId(),
              sessionKey = _sessionKey.value,
              mainSessionKey = appliedMainSessionKey,
            )
        }

      toolActivitiesMutable.value = ToolActivitySnapshot(owner, activities)
      _pendingToolCalls.value = activities.filterNot { it.isComplete }
    }
  }

  private fun liveRunOwner(
    runId: String?,
    resolveRoutingOwner: () -> ChatComposerOwner? = ::currentChatComposerRoutingOwner,
  ): ChatRunOwner? {
    // Older events may omit a run id. A sole pending run is attributable; a
    // multi-run event remains unowned until the existing whole-scope/idle reset.
    val id = runId ?: synchronized(pendingRuns) { pendingRuns.singleOrNull() } ?: return null
    return resolveRoutingOwner()?.let { ChatRunOwner(it, id) }
  }

  private fun updateStreamingAssistantText(
    runId: String?,
    text: String,
    resolveRoutingOwner: () -> ChatComposerOwner? = ::currentChatComposerRoutingOwner,
  ) {
    synchronized(gatewayScopeApplyLock) {
      val owner = liveRunOwner(runId, resolveRoutingOwner)
      val previous = streamingAssistantState.value
      val key = if (previous != null && previous.owner == owner) previous.readerKey else owner?.let { localRunKey(it.runId) }
      streamingAssistantState.value = StreamingAssistant(owner, text, key)
    }
  }

  private fun clearLiveRunUi(
    runId: String? = null,
    owner: ChatComposerOwner? = currentChatComposerRoutingOwner(),
  ) {
    synchronized(gatewayScopeApplyLock) {
      val retiringOwner = if (runId != null && owner != null) ChatRunOwner(owner, runId) else null
      if (runId != null && retiringOwner == null) return
      if (runId == null || streamingAssistantState.value?.owner == retiringOwner) {
        streamingAssistantState.value = null
      }
      if (runId == null) {
        turnToolCallsById.clear()
      } else {
        turnToolCallsById.keys.removeAll { it.first == retiringOwner }
      }
      publishPendingToolCalls()
    }
  }

  fun setReactionAccess(access: ChatReactionAccess) {
    synchronized(gatewayScopeApplyLock) {
      if (reactionAccess.copy(viewerId = access.viewerId) != access) clearSessionReactions()
      reactionAccess = access
      _reactionViewerId.value = access.viewerId
      publishReactionAccess()
    }
    syncSessionReactions()
  }

  fun setReactionViewerId(viewerId: String?) {
    synchronized(gatewayScopeApplyLock) {
      reactionAccess = reactionAccess.copy(viewerId = viewerId)
      _reactionViewerId.value = viewerId
    }
    if (viewerId != null) scope.launch { sessionMessageSubscription.refreshApprovals() }
  }

  private fun publishReactionAccess() {
    _canReact.value =
      canReactToSession(
        access = reactionAccess,
        session = _sessions.value.firstOrNull { it.key == _sessionKey.value },
        connected = reactionAccess.role != null,
        methodAdvertised = gatewayAdvertisesMethod("session.reactions.set") == true,
        catalog = isReactionCatalogSession(_sessionKey.value),
      )
  }

  private fun clearSessionReactions() {
    reactionTarget = null
    reactionState.reset()
    _canReact.value = false
  }

  private fun isCurrentReactionTarget(target: ReactionTarget): Boolean = target == reactionTarget && isCurrentSessionAction(target.selection) && target.sessionId == _sessionId.value

  private fun syncSessionReactions(force: Boolean = false) {
    val (target, generation) =
      synchronized(gatewayScopeApplyLock) {
        publishReactionAccess()
        val selection = currentSessionActionSnapshot(_sessionKey.value)
        val sessionId = _sessionId.value
        val target =
          if (
            reactionAccess.role != null && selection != null && !sessionId.isNullOrBlank() &&
            !isReactionCatalogSession(selection.sessionKey) && gatewayAdvertisesMethod("session.reactions.list") == true
          ) {
            ReactionTarget(selection, sessionId)
          } else {
            null
          }
        if (target == reactionTarget && !force) return
        if (target != reactionTarget) clearSessionReactions()
        reactionTarget = target
        publishReactionAccess()
        if (target == null) return
        target to reactionState.beginRead()
      }
    scope.launch {
      val lease = captureRequestLease(target.selection.gatewayScope) ?: return@launch

      fun isCurrent(): Boolean = isCurrentReactionTarget(target) && reactionState.isCurrentRead(generation)
      try {
        val params = SessionReactionsListParams(sessionKey = target.selection.sessionKey, agentId = target.selection.ownerAgentId)
        val response =
          lease.request("session.reactions.list", json.encodeToString(params)) { enqueue ->
            synchronized(gatewayScopeApplyLock) {
              if (!isCurrent()) throw CancellationException("Reaction reader changed")
              enqueue()
            }
          }
        val result = json.decodeFromString<SessionReactionsListResult>(response)
        if (result.sessionId != target.sessionId) return@launch
        val reactions = result.reactions.mapValues { (_, values) -> values.map { it.toChatReactionSummary() } }
        publishGatewayState(lease, ::isCurrent) { reactionState.applyRead(generation, reactions) }
      } catch (err: CancellationException) {
        throw err
      } catch (err: Throwable) {
        publishGatewayState(lease, ::isCurrent) { updateErrorText(err.message) }
      } finally {
        publishGatewayState(lease, ::isCurrent) { reactionState.finishRead(generation) }
      }
    }
  }

  /** Each person has one reaction. The others are taken back only after the new one is saved. */
  fun setMessageReaction(
    messageId: String,
    emoji: String,
    remove: Boolean,
  ) {
    if (!isReactionEmoji(emoji)) return
    syncSessionReactions()
    val (target, write) =
      synchronized(gatewayScopeApplyLock) {
        if (!_canReact.value || _messages.value.none { it.entryId == messageId && it.role in setOf("user", "assistant") }) return
        val target = reactionTarget ?: return
        target to reactionState.beginWrite(messageId, emoji)
      }
    scope
      .launch {
        write.awaitTurn()
        val lease = captureRequestLease(target.selection.gatewayScope) ?: return@launch

        fun isCurrent(): Boolean = isCurrentReactionTarget(target) && reactionState.isCurrent(write)

        suspend fun save(
          emoji: String,
          remove: Boolean,
        ): List<ChatReactionSummary> {
          val params =
            SessionReactionsSetParams(
              sessionKey = target.selection.sessionKey,
              agentId = target.selection.ownerAgentId,
              messageId = messageId,
              emoji = emoji,
              remove = remove,
            )
          val response =
            lease.request("session.reactions.set", json.encodeToString(params)) { enqueue ->
              synchronized(gatewayScopeApplyLock) {
                publishReactionAccess()
                if (!isCurrentReactionTarget(target) || !_canReact.value || !reactionState.prepareWrite(write)) throw CancellationException("Reaction authority changed")
                enqueue()
              }
            }
          val result = json.decodeFromString<SessionReactionsSetResult>(response)
          check(result.messageId == messageId) { "Reaction response belongs to another message" }
          val reactions = result.reactions.map { it.toChatReactionSummary() }
          publishGatewayState(lease, ::isCurrent) { reactionState.applyWrite(write, reactions) }
          return reactions
        }

        runCatchingCancellable {
          val saved = save(emoji, remove)
          val viewerId = _reactionViewerId.value
          if (!remove && viewerId != null) {
            saved.filter { it.emoji != emoji && it.identities.any { person -> person.id == viewerId } }.forEach { save(it.emoji, remove = true) }
          }
        }.onFailure { err ->
          publishGatewayState(lease, ::isCurrent) { updateErrorText(err.message) }
        }
      }.invokeOnCompletion {
        synchronized(gatewayScopeApplyLock) { reactionState.finishWrite(write) }
      }
  }

  private fun handleSessionReactionEvent(payloadJson: String) {
    val event = runCatching { json.decodeFromString<SessionReactionEvent>(payloadJson) }.getOrNull() ?: return
    synchronized(gatewayScopeApplyLock) {
      val owner = resolveAgentIdForSessionKey(_sessionKey.value) ?: return
      if (
        reactionAccess.role == null || event.sessionId != _sessionId.value ||
        !reactionEventMatchesSession(_sessionKey.value, owner, event.sessionKey, event.agentId, sessionRouting())
      ) {
        return
      }
      reactionState.applyEvent(event.messageId, event.reactions.map { it.toChatReactionSummary() })
    }
  }

  private fun clearProgressCard(clearScopeKey: Boolean = true) {
    progressCardFetchGeneration.incrementAndGet()
    progressCardNeedsRetry = false
    if (clearScopeKey) progressCardScopeKey = null
    finishProgressCardRefresh()
    _progressCard.value = null
  }

  private data class ProgressCardTarget(
    val sessionKey: String,
    val agentId: String?,
    val gatewayScope: ChatCacheScope?,
    val requestKey: String,
    val expectedKey: String?,
  ) {
    val params =
      buildMap {
        put("sessionKey", JsonPrimitive(requestKey))
        if (requestKey == "global") put("agentId", JsonPrimitive(agentId))
      }
  }

  private fun currentProgressCardTarget(): ProgressCardTarget {
    val sessionKey = normalizeRequestedSessionKey(_sessionKey.value)
    val agentId = resolveAgentIdForSessionKey(sessionKey)
    val routing = sessionRouting()
    val keyAgent = resolveAgentIdFromMainSessionKey(sessionKey)
    val rest = if (keyAgent == null) sessionKey else sessionKey.split(":", limit = 3).last()
    val isMain = rest == "main" || rest == routing?.mainKey
    val requestKey =
      when {
        sessionKey == "global" || (routing?.mainSessionKey == "global" && isMain) -> "global"
        agentId != null && !routing?.mainKey.isNullOrBlank() && isMain -> "agent:$agentId:${routing.mainKey}"
        agentId != null && keyAgent == null -> "agent:$agentId:$sessionKey"
        else -> sessionKey
      }
    val expectedKey = if (requestKey == "global") "agent:$agentId:global" else requestKey.takeIf { routing != null }
    return ProgressCardTarget(sessionKey, agentId, currentCacheScope(), requestKey, expectedKey)
  }

  private fun ProgressCardTarget.isSelected(): Boolean =
    sameOutboxSession(sessionKey, _sessionKey.value) &&
      agentId == resolveAgentIdForSessionKey(_sessionKey.value) &&
      gatewayScope == currentCacheScope()

  private fun ProgressCardTarget.isSupported(): Boolean = requestKey != "global" || (agentId != null && gatewayAdvertisesCapability("progress-card-agent-scope-v1") == true)

  private fun refreshProgressCard() {
    val generation = progressCardFetchGeneration.incrementAndGet()
    progressCardNeedsRetry = false
    if (gatewayAdvertisesMethod("progressCard.get") == false) return
    val selected = currentProgressCardTarget()

    fun isCurrent(): Boolean = generation == progressCardFetchGeneration.get() && selected.isSelected()
    scope.launch {
      if (!isCurrent()) return@launch
      // Hello may arrive while queued. Capability and dispatch must belong to the same socket.
      val lease = captureRequestLease(selected.gatewayScope) ?: return@launch

      try {
        val target = currentProgressCardTarget()
        if (!target.isSupported()) {
          publishGatewayState(lease, ::isCurrent) {
            if (_errorText.value == null) updateLocalizedErrorText(progressCardUpgradeError)
          }
          return@launch
        }
        val response = lease.request("progressCard.get", JsonObject(target.params).toString())
        val parsed = parseChatProgressCardGetResult(json.parseToJsonElement(response))
        if (!isCurrent()) return@launch
        parsed.sessionKey?.let { key ->
          check(target.agentId == null || resolveAgentIdFromMainSessionKey(key) == target.agentId) { "Progress card response belongs to another agent" }
          check(target.expectedKey == null || key == target.expectedKey) { "Progress card response belongs to another session" }
        }
        publishGatewayState(lease, ::isCurrent) {
          parsed.sessionKey?.let { progressCardScopeKey = it }
          _progressCard.value = parsed.card
          settleProgressCardRefresh()
          if (_errorText.value == progressCardUpgradeError) updateErrorText(null)
        }
      } catch (err: CancellationException) {
        throw err
      } catch (err: Throwable) {
        publishGatewayState(lease, ::isCurrent) {
          progressCardNeedsRetry = true
          if (err is GatewayRequestRejected && err.gatewayError.details?.code == "SESSION_PARTICIPATION_REQUIRED") {
            _progressCard.value = null
          }
        }
        // Failed reads retry on health; successful snapshots wait for a change event.
        Log.w("OpenClawChat", "Progress card refresh failed: ${err.message}")
      }
    }
  }

  private val _workspaceStarts = MutableStateFlow(emptyMap<String, ChatWorkspaceStart>())
  val workspaceStarts: StateFlow<Map<String, ChatWorkspaceStart>> = _workspaceStarts.asStateFlow()

  fun canRestartWorkspace(): Boolean = gatewayAdvertisesMethod("sessions.dispatch") == true

  /** Prepares the failed workspace again. It never sends the draft. */
  fun restartWorkspace() {
    val session = _sessions.value.firstOrNull { sameOutboxSession(it.key, _sessionKey.value) } ?: return
    val sessionId = session.sessionId ?: return
    val placement = session.placement ?: return
    val gatewayScope = currentCacheScope()
    if (chatPlacementNotice(placement, _workspaceStarts.value[sessionId]) != ChatPlacementNotice.FailedWithRetry) return
    _workspaceStarts.update { it + (sessionId to ChatWorkspaceStart(placement.generation)) }
    scope.launch {
      try {
        val lease = captureRequestLease(gatewayScope) ?: throw GatewayRequestNotEnqueued("gateway unavailable")
        val params =
          buildJsonObject {
            put("key", JsonPrimitive(session.key))
            resolveAgentIdForSessionKey(session.key)?.let { put("agentId", JsonPrimitive(it)) }
            placement.profileId?.let { put("profileId", JsonPrimitive(it)) }
          }
        lease.request("sessions.dispatch", params.toString(), WORKSPACE_START_REQUEST_TIMEOUT_MS)
      } catch (err: CancellationException) {
        dismissWorkspaceStart(sessionId)
        throw err
      } catch (_: Throwable) {
        // The row reports a start that outlived its reply. Without one, the failure and its retry return.
        dismissWorkspaceStart(sessionId)
      }
      refreshSessions()
    }
  }

  fun dismissWorkspaceStart(sessionId: String) = _workspaceStarts.update { it - sessionId }

  private suspend fun requestProgressCardChange(
    target: ProgressCardTarget,
    method: String,
    extra: Pair<String, JsonPrimitive>,
  ): JsonObject {
    val lease = captureRequestLease(target.gatewayScope) ?: throw GatewayRequestNotEnqueued("gateway unavailable")
    if (!target.isSupported()) throw GatewayRequestNotEnqueued("progress card scope unavailable")
    val response =
      lease.request(method, JsonObject(target.params + extra).toString()) { enqueue ->
        synchronized(gatewayScopeApplyLock) {
          if (!target.isSelected()) throw GatewayRequestNotEnqueued("chat changed")
          enqueue()
        }
      }
    return json.parseToJsonElement(response).jsonObject
  }

  /** Sends only while the chat the person acted in is still the one on screen. */
  private suspend fun requestSelectedSession(
    target: ChatSessionTarget,
    method: String,
    params: JsonObject,
  ): JsonObject {
    val lease = captureRequestLease(target.gatewayScope) ?: throw GatewayRequestNotEnqueued("gateway unavailable")
    val response =
      lease.request(method, params.toString()) { enqueue ->
        synchronized(gatewayScopeApplyLock) {
          if (selectedSessionTarget() != target) throw GatewayRequestNotEnqueued("chat changed")
          enqueue()
        }
      }
    return json.parseToJsonElement(response).jsonObject
  }

  internal val suggestions = ChatSuggestions(scope, ::requestSelectedSession)

  fun showSuggestions() = suggestions.show(selectedSessionTarget()?.takeIf { advertises("session.suggestions.list") })

  private fun handleSuggestionEvent(payloadJson: String) {
    val payload =
      runCatching {
        json
          .parseToJsonElement(payloadJson)
          .asObjectOrNull()
          ?.get("suggestion")
          .asObjectOrNull()
      }.getOrNull() ?: return
    val suggestion = parseChatSuggestion(payload) ?: return
    val selected = selectedSessionTarget() ?: return
    if (!sameOutboxSession(payload.nonBlankString("sessionKey") ?: return, selected.sessionKey)) return
    if (selected.agentId != null && !suggestion.agentId.equals(selected.agentId, ignoreCase = true)) return
    suggestions.apply(suggestion)
  }

  fun resolveSuggestion(
    suggestion: ChatSuggestion,
    resolution: ChatSuggestionResolution,
    onAccepted: (ChatSuggestion) -> Unit,
  ) {
    selectedSessionTarget()?.let { suggestions.resolve(it, suggestion, resolution, onAccepted) }
  }

  /** Returns true once the owner can see the suggestion. */
  suspend fun addSuggestion(text: String): Boolean = selectedSessionTarget()?.let { suggestions.add(it, text) } == true

  internal val goalChanges =
    ChatGoalChanges(
      scope = scope,
      request = ::requestSelectedSession,
      readGoal = { target ->
        val lease = captureRequestLease(target.gatewayScope) ?: throw GatewayRequestNotEnqueued("gateway unavailable")
        val session = fetchSessionDescription(target.sessionKey, target.agentId) { method, params -> lease.request(method, params) }
        check(session.nonBlankString("sessionId") == target.sessionId) { "Goal belongs to another session" }
        parseChatGoal(session?.get("goal"))
      },
      publish = { target, goal, goalId ->
        synchronized(gatewayScopeApplyLock) {
          val row = _sessions.value.firstOrNull { it.key == target.sessionKey && it.sessionId == target.sessionId }
          val current = row?.goal
          val stale = if (goal == null) current?.id != goalId else current?.id == goal.id && current.updatedAtMs > goal.updatedAtMs
          if (row != null && target.gatewayScope == currentCacheScope() && !stale) upsertSessionEntry(row.copy(goal = goal, hasGoalMetadata = true))
        }
      },
    )

  private fun selectedSessionTarget(): ChatSessionTarget? {
    val row = _sessions.value.firstOrNull { sameOutboxSession(it.key, _sessionKey.value) } ?: return null
    return ChatSessionTarget(row.key, row.sessionId ?: return null, resolveAgentIdForSessionKey(row.key), currentCacheScope())
  }

  fun changeGoal(
    goalId: String,
    action: ChatGoalAction,
  ) {
    selectedSessionTarget()?.let { goalChanges.submit(it, goalId, action) }
  }

  fun checkGoalChange() {
    selectedSessionTarget()?.let(goalChanges::check)
  }

  fun advertises(method: String): Boolean = gatewayAdvertisesMethod(method) == true

  /** Asks the agent to update the plan. The new card arrives as a change event. */
  fun requestProgressCardRefresh() {
    val card = _progressCard.value ?: return
    val target = currentProgressCardTarget()
    val (attempt, retry) =
      synchronized(gatewayScopeApplyLock) {
        if (_progressCardRefreshing.value) return
        val previous = progressCardRefresh
        val next = previous?.copy(accepted = false) ?: ProgressCardRefresh(UUID.randomUUID().toString(), card.revision)
        progressCardRefresh = next
        _progressCardRefreshing.value = true
        next to (previous != null)
      }
    // Repeating the key never starts the work twice, and never replays a missed change event.
    if (retry) refreshProgressCard()
    progressCardRefreshJob =
      scope.launch {
        try {
          val receipt = requestProgressCardChange(target, "progressCard.refresh", "idempotencyKey" to JsonPrimitive(attempt.key))
          synchronized(gatewayScopeApplyLock) {
            if (progressCardRefresh?.key != attempt.key) return@launch
            progressCardRefresh = attempt.copy(baseline = maxOf(attempt.baseline, receipt["revision"].asLongOrNull()?.toInt() ?: 0), accepted = true)
            settleProgressCardRefresh()
          }
          delay(PROGRESS_CARD_REFRESH_WAIT_MS)
        } catch (err: CancellationException) {
          throw err
        } catch (err: Throwable) {
          synchronized(gatewayScopeApplyLock) {
            if (progressCardRefresh?.key != attempt.key) return@launch
            if (err is GatewayRequestRejected && err.gatewayError.details?.code == "PROGRESS_CARD_REFRESH_TERMINAL") progressCardRefresh = null
            updateLocalizedErrorText(nativeText("Couldn’t refresh the plan."))
          }
        }
        synchronized(gatewayScopeApplyLock) {
          if (progressCardRefresh == null || progressCardRefresh?.key == attempt.key) _progressCardRefreshing.value = false
        }
      }
  }

  private fun settleProgressCardRefresh() {
    val refresh = progressCardRefresh?.takeIf { it.accepted } ?: return
    if ((_progressCard.value?.revision ?: 0) > refresh.baseline) finishProgressCardRefresh()
  }

  private fun finishProgressCardRefresh() {
    progressCardRefresh = null
    progressCardRefreshJob?.cancel()
    progressCardRefreshJob = null
    _progressCardRefreshing.value = false
  }

  /** Clears the saved plan for everyone in this chat, only if it is still the one on screen. */
  fun clearSavedProgressCard(card: ChatProgressCard) {
    val target = currentProgressCardTarget()
    if (_progressCard.value !== card) return
    scope.launch {
      try {
        requestProgressCardChange(target, "progressCard.put", "expectedRevision" to JsonPrimitive(card.revision))
        if (target.isSelected()) refreshProgressCard()
      } catch (err: CancellationException) {
        throw err
      } catch (_: Throwable) {
        synchronized(gatewayScopeApplyLock) {
          if (target.isSelected()) updateLocalizedErrorText(nativeText("Couldn’t clear the plan."))
        }
      }
    }
  }

  private fun handleProgressCardChanged(payloadJson: String) {
    val payload = json.parseToJsonElement(payloadJson).asObjectOrNull() ?: return
    val eventSessionKey = payload["sessionKey"].asJsonStringOrNull()?.trim()?.takeIf { it.isNotEmpty() } ?: return
    if (
      !sameOutboxSession(eventSessionKey, _sessionKey.value) &&
      eventSessionKey != progressCardScopeKey
    ) {
      // Pokes carry the server-derived observer scope key (e.g. agent:<id>:global), which the
      // client only learns from a get response carrying a card. Until then attribution is
      // unknown, so refetch — the get is authoritative and self-corrects — instead of
      // silently dropping the session's first poke.
      if (progressCardScopeKey == null) refreshProgressCard()
      return
    }
    // A global and ordinary row can share this wire key; only get may clear the captured target.
    refreshProgressCard()
  }

  /**
   * Adopts the run the gateway reports still streaming for this session so reconnect,
   * cold start, and seq-gap recovery restore pending/streaming UI state.
   */
  private fun adoptInFlightRun(
    run: ChatInFlightRun,
    runIdsOwnedAfterRequest: Set<String>,
  ) {
    val runId = run.runId
    if (runIdsOwnedAfterRequest.isNotEmpty() && runId !in runIdsOwnedAfterRequest) return
    synchronized(pendingRuns) {
      // A different locally-owned run means this snapshot predates it; ignore.
      if (pendingRuns.isNotEmpty() && runId !in pendingRuns) return
      if (pendingRuns.isEmpty() && unresolvedRepliesByRunId.isNotEmpty() && !unresolvedRepliesByRunId.containsKey(runId)) return
      pendingRuns.add(runId)
    }
    runLifecycleOwner = currentChatComposerRoutingOwner()?.let { RunLifecycleOwner(ChatRunOwner(it, runId)) }
    armPendingRunTimeout(runId)
    if (run.text.isNotEmpty()) {
      updateStreamingAssistantText(runId, run.text)
    }
  }

  private fun armPendingRunTimeout(runId: String) {
    pendingRunTimeoutJobs[runId]?.cancel()
    pendingRunTimeoutJobs[runId] =
      scope.launch {
        delay(pendingRunTimeoutMs)
        val watchdogSessionKey = _sessionKey.value
        val latestAppliedBeforeRefresh =
          synchronized(gatewayScopeApplyLock) {
            latestAppliedRunSnapshot?.requestSequence ?: 0L
          }
        val historyResult =
          refreshHistorySnapshotBestEffort(
            sessionKey = watchdogSessionKey,
            generation = historyLoadGeneration.get(),
            runIdsToReconcile = emptySet(),
          )
        val refreshState =
          synchronized(gatewayScopeApplyLock) {
            // A newer run snapshot can confirm this watchdog; a transcript-only
            // refresh cannot prove that the run ended or is still executing.
            val currentSession = watchdogSessionKey == _sessionKey.value
            val freshSnapshotApplied =
              (latestAppliedRunSnapshot?.requestSequence ?: 0L) > latestAppliedBeforeRefresh
            val runStillAlive =
              latestAppliedRunSnapshot?.let { it.runId == runId || runId in it.pendingInputIds } == true
            Triple(currentSession, freshSnapshotApplied, runStillAlive)
          }
        val (currentSession, freshSnapshotApplied, latestRunMatches) = refreshState
        if (currentSession && freshSnapshotApplied && latestRunMatches) {
          // The refreshed snapshot confirms the run is still executing; long agent
          // turns can outlast one timeout window, so keep waiting instead of
          // surfacing a false timeout and dropping the optimistic bubble. Terminal
          // events and the server-side expiry remain the liveness backstop.
          armPendingRunTimeout(runId)
          return@launch
        }
        if (currentSession && !freshSnapshotApplied && historyResult == HistoryRefreshResult.Superseded) {
          // A newer load or applied history fenced this snapshot. Defer expiry;
          // fresh history or the next watchdog must decide the run.
          armPendingRunTimeout(runId)
          return@launch
        }
        if (unresolvedRepliesByRunId.containsKey(runId)) {
          // Clearing this run cancels its watchdog. Persist recovery ownership before that
          // cancellation can interrupt Room and leave an invisible Accepted row behind.
          val awaitsResend = parkUnconfirmedDurableSend(runId)
          removeOptimisticMessage(runId)
          unresolvedRepliesByRunId.remove(runId)
          terminalWithoutReplyRunIds.remove(runId)
          timedOutRunIds.add(runId)
          if (!awaitsResend) updateLocalizedErrorText(nativeText("Timed out waiting for a reply; try again or refresh."))
        }
        clearPendingRun(runId)
      }
  }

  /** Parks a still-accepted journaled row once local ownership expires. */
  private suspend fun parkUnconfirmedDurableSend(runId: String): Boolean {
    val row =
      _outboxItems.value.firstOrNull {
        it.status == ChatOutboxStatus.Accepted &&
          (it.id == runId || acknowledgedRunIdByRowId[it.id] == runId)
      } ?: return false
    if (row.canResend) {
      requestOutboxFlush()
      return true
    }
    val persisted = updateOutboxStatusOrNull(row, ChatOutboxStatus.Failed, OUTBOX_DELIVERY_UNCONFIRMED_ERROR)
    if (persisted == null) {
      rearmOutboxRecovery()
      _healthOk.value = false
    } else {
      acknowledgedRunIdByRowId.remove(row.id)
    }
    publishOutbox()
    return false
  }

  private fun clearPendingRun(
    runId: String,
    publishRunState: Boolean = true,
    owner: ChatComposerOwner? = pendingRunProjectionsByRunId[runId]?.owner ?: currentChatComposerRoutingOwner(),
  ) {
    synchronized(gatewayScopeApplyLock) {
      pendingRunProjectionsByRunId.remove(runId)
      pendingRunTimeoutJobs.remove(runId)?.cancel()
      unknownOutcomeRunIds.remove(runId)
      synchronized(pendingRuns) {
        disconnectedPendingRunIds.remove(runId)
        pendingRuns.remove(runId)
      }
      clearLiveRunUi(runId, owner)
      clearTransientRunUiIfIdle(owner)
      clearUnownedNonterminalTelemetry(runId)
      if (publishRunState) publishRunPresentation()
    }
  }

  private fun clearTransientRunUiIfIdle(owner: ChatComposerOwner? = currentChatComposerRoutingOwner()) {
    // An inactive run becoming idle cannot retire the new session's unattributed
    // legacy output after navigation or a delayed acknowledgement.
    if (owner == null || owner != currentChatComposerRoutingOwner()) return
    if (synchronized(pendingRuns) { pendingRuns.isNotEmpty() }) return
    clearLiveRunUi()
  }

  private fun clearPendingRuns(
    clearOptimisticMessages: Boolean = true,
    preserveDisconnectedOwnership: Boolean = false,
    clearRunTelemetry: Boolean = true,
  ) {
    synchronized(gatewayScopeApplyLock) {
      for ((_, job) in pendingRunTimeoutJobs) {
        job.cancel()
      }
      pendingRunTimeoutJobs.clear()
      if (clearOptimisticMessages) {
        runLifecycleOwner = null
        recoveryHistoryReconciliationJob?.cancel()
        recoveryHistoryReconciliationGeneration = -1L
        recoveryHistoryReconciliationJob = null
        optimisticMessagesByRunId.clear()
        unresolvedRepliesByRunId.clear()
        timedOutRunIds.clear()
        terminalWithoutReplyRunIds.clear()
        unknownOutcomeRunIds.clear()
      }
      synchronized(pendingRuns) {
        if (!preserveDisconnectedOwnership) {
          disconnectedPendingRunIds.clear()
        }
        pendingRuns.clear()
      }
      if (clearRunTelemetry) synchronized(liveRunTelemetryLock) { liveRunTelemetryByRunId.clear() }
      pendingRunProjectionsByRunId.keys
        .filterNot { runId -> synchronized(pendingRuns) { runId in pendingRuns } }
        .forEach(::armPendingRunProjectionDeadline)
      publishRunPresentation()
    }
  }

  private fun removeOptimisticMessage(runId: String) {
    val message = optimisticMessagesByRunId.remove(runId) ?: return
    synchronized(gatewayScopeApplyLock) {
      _messages.value = _messages.value.filterNot { it.id == message.id }
    }
  }

  private fun transferRunOwnership(
    oldRunId: String,
    newRunId: String,
    fallbackMessage: ChatMessage,
    messageIdempotencyKey: String? = fallbackMessage.idempotencyKey,
    publishRunState: Boolean = true,
  ) {
    synchronized(gatewayScopeApplyLock) {
      if (oldRunId == newRunId) return
      runLifecycleOwner?.takeIf { it.identity.runId == oldRunId }?.let {
        runLifecycleOwner = it.copy(identity = it.identity.copy(runId = newRunId))
      }
      val pendingProjection = pendingRunProjectionsByRunId.remove(oldRunId)
      val owner = pendingProjection?.owner ?: currentChatComposerRoutingOwner()
      val previousOwner = owner?.let { ChatRunOwner(it, oldRunId) }
      if (previousOwner != null) {
        val nextOwner = previousOwner.copy(runId = newRunId)
        val stream = streamingAssistantState.value
        if (stream?.owner == previousOwner) streamingAssistantState.value = stream.copy(owner = nextOwner)
        turnToolCallsById.entries.filter { it.key.first == previousOwner }.forEach { (key, tool) ->
          turnToolCallsById.remove(key)
          turnToolCallsById.putIfAbsent(nextOwner to tool.toolCallId, tool)
        }
      }
      val optimistic = optimisticMessagesByRunId.remove(oldRunId)
      val unresolved = unresolvedRepliesByRunId.remove(oldRunId)
      val wasPending = synchronized(pendingRuns) { oldRunId in pendingRuns }
      val terminalWithoutReply = terminalWithoutReplyRunIds.remove(oldRunId)
      val original = optimistic ?: unresolved ?: fallbackMessage
      // Run ownership can change independently of the client key persisted on the
      // user row. Only history proof may replace that transcript identity.
      val rekeyed = original.copy(idempotencyKey = messageIdempotencyKey, runId = newRunId)
      if (optimistic != null) optimisticMessagesByRunId[newRunId] = rekeyed
      if (unresolved != null) unresolvedRepliesByRunId[newRunId] = rekeyed
      if (terminalWithoutReply) terminalWithoutReplyRunIds.add(newRunId)
      _messages.value = _messages.value.map { if (it.id == original.id) rekeyed else it }
      transferRunTelemetry(oldRunId, newRunId)
      val terminal = hasTerminalRunTelemetry(newRunId)
      val wasProjected = optimistic != null || unresolved != null || wasPending
      // Replace pending membership before retirement can mistake the live rekey for an idle chat.
      synchronized(pendingRuns) {
        disconnectedPendingRunIds.remove(oldRunId)
        pendingRuns.remove(oldRunId)
        if (!terminal && wasProjected) pendingRuns.add(newRunId)
      }
      clearPendingRun(oldRunId, publishRunState = false, owner = owner)
      // Rekey reply identity even after a terminal, without restarting its UI or watchdog.
      if (terminal) {
        clearPendingRun(newRunId, publishRunState = false, owner = owner)
      } else {
        if (pendingProjection != null) {
          pendingRunProjectionsByRunId[newRunId] =
            pendingProjection.copy(optimisticMessage = rekeyed)
        }
        if (wasProjected) {
          armPendingRunTimeout(newRunId)
        } else if (pendingProjection != null) {
          armPendingRunProjectionDeadline(newRunId)
        }
      }
      if (publishRunState) publishRunPresentation()
    }
  }

  private fun transferLostAckOwnershipFromHistory(history: ChatHistory) {
    val snapshotRunId = history.inFlightRun?.runId ?: return
    if (unresolvedRepliesByRunId.containsKey(snapshotRunId)) return
    val localRunId =
      synchronized(pendingRuns) {
        (pendingRuns + disconnectedPendingRunIds).singleOrNull()
      } ?: return
    if (!unknownOutcomeRunIds.contains(localRunId)) return
    val optimistic = unresolvedRepliesByRunId[localRunId] ?: return
    val canonicalUserKey = "$snapshotRunId:user"
    val optimisticUserKey = optimistic.idempotencyKey?.trim()
    val optimisticContentKey = messageContentIdentityKey(optimistic)
    val persistedUser =
      history.messages.firstOrNull { message ->
        val persistedUserKey = message.idempotencyKey?.trim()
        (persistedUserKey == optimisticUserKey || persistedUserKey == canonicalUserKey) &&
          messageContentIdentityKey(message) == optimisticContentKey
      }
    if (persistedUser != null) {
      transferRunOwnership(
        oldRunId = localRunId,
        newRunId = snapshotRunId,
        fallbackMessage = optimistic,
        messageIdempotencyKey = persistedUser.idempotencyKey,
        publishRunState = false,
      )
    }
  }

  private fun prunePersistedOptimisticMessages(incoming: List<ChatMessage>) {
    val retained =
      retainUnmatchedOptimisticMessages(
        incoming = incoming,
        optimistic = optimisticMessagesByRunId.values,
      ).toSet()
    optimisticMessagesByRunId.entries.removeAll { entry -> entry.value !in retained }
  }

  private fun resolvePersistedReplies(incoming: List<ChatMessage>) {
    val resolvedRunIds =
      unresolvedRepliesByRunId
        .filter { (runId, optimistic) ->
          val userIndex = incoming.indexOfFirst { message -> incomingMessageConsumesOptimistic(message, optimistic) }
          if (userIndex < 0) return@filter false
          terminalWithoutReplyRunIds.contains(runId) ||
            incoming
              .drop(userIndex + 1)
              .takeWhile { it.role.trim().lowercase() != "user" }
              .any { it.role.trim().lowercase() == "assistant" }
        }.keys
        .toList()
    resolvedRunIds.forEach(unresolvedRepliesByRunId::remove)
    resolvedRunIds.forEach(terminalWithoutReplyRunIds::remove)
  }

  private fun scheduleRecoveryHistoryReconciliation(
    sessionKey: String,
    generation: Long,
    runIds: Set<String>,
  ) {
    val reconciliationRunIds = runIds + unresolvedRepliesByRunId.keys
    if (reconciliationRunIds.isEmpty()) return
    val hasPendingRun = synchronized(pendingRuns) { reconciliationRunIds.any { it in pendingRuns } }
    if (!hasPendingRun && reconciliationRunIds.none(unresolvedRepliesByRunId::containsKey)) return
    if (generation < recoveryHistoryReconciliationGeneration) return
    recoveryHistoryReconciliationJob?.cancel()
    recoveryHistoryReconciliationGeneration = generation
    recoveryHistoryReconciliationJob =
      scope.launch {
        suspend fun refreshAfter(delayMs: Long): Boolean {
          delay(delayMs)
          if (!isCurrentHistoryLoad(sessionKey, _sessionKey.value, generation, historyLoadGeneration.get())) return false
          if (!_healthOk.value) return false
          refreshHistorySnapshotBestEffort(sessionKey, generation, reconciliationRunIds)
          return synchronized(pendingRuns) { reconciliationRunIds.none { it in pendingRuns } }
        }
        if (!refreshAfter(recoveryHistoryRetryDelayMs)) return@launch
        if (reconciliationRunIds.none(unresolvedRepliesByRunId::containsKey)) return@launch

        // A persisted user row is not terminal proof: the assistant row can lag
        // behind it even after the run disappears from the history snapshot.
        if (!refreshAfter(pendingRunTimeoutMs - recoveryHistoryRetryDelayMs)) return@launch
        val unresolvedRunIds =
          reconciliationRunIds.filter { runId ->
            unresolvedRepliesByRunId.containsKey(runId) &&
              latestAppliedRunSnapshot?.pendingInputIds?.contains(runId) != true
          }
        if (unresolvedRunIds.isEmpty()) return@launch
        unresolvedRunIds.forEach(::removeOptimisticMessage)
        unresolvedRunIds.forEach(unresolvedRepliesByRunId::remove)
        unresolvedRunIds.forEach(terminalWithoutReplyRunIds::remove)
        updateLocalizedErrorText(nativeText("Timed out confirming the sent message; refresh to check delivery."))
        // Ownership expired without proof; keep the journaled copies visible for manual review.
        for (unresolvedRunId in unresolvedRunIds) {
          parkUnconfirmedDurableSend(unresolvedRunId)
        }
      }
  }

  private suspend fun refreshHistorySnapshotBestEffort(
    sessionKey: String,
    generation: Long,
    runIdsToReconcile: Set<String>,
  ): HistoryRefreshResult =
    runCatchingCancellable {
      fetchAndApplyHistory(
        sessionKey,
        generation,
        purpose = HistoryRefreshPurpose.RestoreSession,
        runIdsToReconcile = runIdsToReconcile,
      )
    }.getOrDefault(HistoryRefreshResult.Failed)

  private fun refreshCurrentHistoryBestEffort(
    runIdsToReconcile: Set<String> = emptySet(),
    purpose: HistoryRefreshPurpose = HistoryRefreshPurpose.ReconcileRun,
    finalReply: ReplyRefresh? = null,
  ) {
    val sessionKey = _sessionKey.value
    val generation = historyLoadGeneration.get()

    suspend fun refresh(transcriptOwner: ChatTranscriptHistoryRefresh.Owner? = null) {
      val result =
        try {
          fetchAndApplyHistory(
            sessionKey = sessionKey,
            generation = generation,
            purpose = purpose,
            runIdsToReconcile = runIdsToReconcile,
            transcriptOwner = transcriptOwner,
          )
        } catch (err: Throwable) {
          if (purpose == HistoryRefreshPurpose.Transcript) throw err
          HistoryRefreshResult.Failed
        }
      val appliedPurpose = (result as? HistoryRefreshResult.Applied)?.purpose ?: purpose
      if (
        appliedPurpose != HistoryRefreshPurpose.Transcript &&
        isCurrentHistoryLoad(sessionKey, _sessionKey.value, generation, historyLoadGeneration.get())
      ) {
        scheduleRecoveryHistoryReconciliation(sessionKey, generation, runIdsToReconcile)
      }
    }
    if (purpose == HistoryRefreshPurpose.Transcript) {
      val owner =
        synchronized(gatewayScopeApplyLock) {
          if (!isCurrentHistoryLoad(sessionKey, _sessionKey.value, generation, historyLoadGeneration.get())) return
          ChatTranscriptHistoryRefresh.Owner(
            sessionKey,
            generation,
            currentCacheScope(),
            resolveAgentIdForSessionKey(sessionKey),
            currentDefaultAgentRevision().takeIf { activeSessionTracksDefaultAgent(sessionKey) },
          )
        }
      transcriptHistoryRefresh.request(
        owner,
        isCurrent = {
          synchronized(gatewayScopeApplyLock) {
            isCurrentHistoryLoad(sessionKey, _sessionKey.value, generation, historyLoadGeneration.get()) &&
              owner.gatewayScope == currentCacheScope() && owner.agentId == resolveAgentIdForSessionKey(_sessionKey.value)
          }
        },
        refresh = { refresh(owner) },
      )
      return
    }
    if (finalReply != null) refreshingRepliesState.update { it + finalReply }
    val job = scope.launch { refresh() }
    if (finalReply != null) job.invokeOnCompletion { refreshingRepliesState.update { it - finalReply } }
  }

  private class InvalidHistoryCursor(
    val deltaReset: Boolean = false,
  ) : IllegalStateException("History changed; reload the conversation.")

  private suspend fun refreshLoadedHistory(
    previous: ChatHistory,
    tail: ChatHistory,
    readPage: suspend (cursor: String?, count: Int, messageId: String?) -> ChatHistory,
  ): ChatHistory {
    if (tail.sessionId == null || tail.sessionId != previous.sessionId || (tail.olderCursor == null && !previous.loadedOlder)) return tail
    if (previous.gap != null) {
      return joinAcrossGap(previous, tail) ?: refreshLoadedHistory(previous.belowGap(), tail, readPage).withRangeAboveGap(previous)
    }
    val oldest = previous.oldestPagingRow() ?: return tail
    val target = oldest.displayPosition
    val boundary = tail.oldestPagingRow()?.displayPosition
    val throughBeginning = previous.olderComplete
    if (target != null && boundary != null && boundary.source != target.source) return tail
    val tailIds = tail.messages.mapNotNullTo(mutableSetOf()) { it.entryId }
    // Do not traverse an unbounded unseen backlog after a disjoint tail. The reader can load the gap.
    val firstOverlap = previous.messages.indexOfFirst { it.entryId in tailIds }
    if (firstOverlap < 0) return joinAcrossGap(previous, tail) ?: tail

    val positioned = target != null && boundary != null
    val oldestId = oldest.entryId

    // A mixed page can reach or cross the old boundary even when its first row is imported.
    fun reachesBoundary(page: ChatHistory): Boolean =
      page.messages.any { row ->
        val position = row.displayPosition
        (oldestId != null && row.entryId == oldestId) ||
          (target != null && position != null && position.source == target.source && position.rawSeq <= target.rawSeq)
      }

    val coversBoundary = reachesBoundary(tail)
    if (tail.olderCursor == null || (!throughBeginning && coversBoundary)) {
      return tail.copy(loadedOlder = previous.loadedOlder && coversBoundary)
    }

    fun restored(
      prefix: List<ChatMessage>,
      oldest: ChatHistory,
    ): ChatHistory {
      val joined = mergeHistoryMessages(tail.messages, prefix, older = true)
      return tail.copy(
        messages = reconcileMessageIds(previous.messages, composeChatHistoryActivity(joined)),
        olderCursor = oldest.olderCursor,
        olderComplete = oldest.olderComplete,
        loadedOlder = previous.loadedOlder && (coversBoundary || joined.size > tail.messages.size),
      )
    }

    if (!positioned && !throughBeginning && oldestId != null) {
      // CLI imports can land anywhere in the loaded range. Start at the old row's current ID,
      // not its old ordinal, and join forward only when the fresh pages meet the new tail.
      val anchor = readPage(null, 1, oldestId)
      if (anchor.sessionId != tail.sessionId || anchor.isDelta) throw InvalidHistoryCursor()
      if (anchor.messages.singleOrNull()?.entryId == oldestId) {
        val prefix = mutableListOf<ChatMessage>()
        val seen = mutableSetOf<String>()
        var page = anchor
        while (true) {
          if (page.messages.any { it.entryId in tailIds }) {
            page.messages.filterNotTo(prefix) { it.entryId in tailIds }
            return restored(prefix, anchor)
          }
          prefix.addAll(page.messages)
          val cursor = page.newerCursor ?: break
          if (!seen.add(cursor)) throw InvalidHistoryCursor()
          page = readPage(cursor, CHAT_HISTORY_DEFAULT_ENTRIES, null)
          if (page.sessionId != tail.sessionId || page.isDelta) throw InvalidHistoryCursor()
        }
      }
      // A removed or hidden anchor cannot supply a boundary. Keep the usual bounded backfill.
    }

    // Byte limits can split even a small window. Follow the fresh paging cursors
    // only as far as the previous physical boundary; a placed activity may display earlier.
    val seen = mutableSetOf<String>()
    var visibleRemaining = firstOverlap.toLong()
    var remaining = if (positioned) boundary.rawSeq - target.rawSeq else visibleRemaining
    var batchVisiblePrefix = false
    val pages = mutableListOf<List<ChatMessage>>()
    var page = tail
    while (throughBeginning || remaining > 0) {
      val cursor = page.olderCursor ?: break
      // Hidden rows and placeholders can advance a cursor without exposing its physical offset.
      if (!seen.add(cursor)) throw InvalidHistoryCursor()
      val pageSize =
        when {
          // The beginning was loaded: only the fresh cursor, not an estimated row count, tells us when to stop.
          throughBeginning -> CHAT_HISTORY_MAX_ENTRIES.toLong()

          batchVisiblePrefix -> visibleRemaining

          else -> remaining
        }
      val count = pageSize.coerceIn(1L, CHAT_HISTORY_MAX_ENTRIES.toLong()).toInt()

      suspend fun readOlder(limit: Int): ChatHistory =
        readPage(cursor, limit, null).also {
          if (it.sessionId != tail.sessionId || it.isDelta || it.olderCursor in seen) throw InvalidHistoryCursor()
        }
      page = readOlder(count)
      if (batchVisiblePrefix && !throughBeginning && oldestId != null && count > remaining) {
        val boundaryIndex = page.messages.indexOfFirst { it.entryId == oldestId }
        if (boundaryIndex > 0) {
          // A rewrite shortened the batch. Re-read the ordinary page to keep its matching older cursor.
          page = readOlder(remaining.toInt())
        }
      }
      visibleRemaining -= page.messages.size
      val next = page.oldestPagingRow()?.displayPosition
      if (positioned && next != null) {
        if (next.source != target.source) throw InvalidHistoryCursor()
        remaining = next.rawSeq - target.rawSeq
      } else if (!positioned) {
        remaining = visibleRemaining
      } else if (visibleRemaining.coerceAtMost(CHAT_HISTORY_MAX_ENTRIES.toLong()) > remaining) {
        // Once batching mixed rows, size the rest of this walk in visible rows, not local offsets.
        // Backdated inserts can exhaust the estimate early; probe one row until the boundary is found.
        batchVisiblePrefix = true
      }
      pages.add(page.messages)
      if (!throughBeginning && reachesBoundary(page)) break
    }
    // Keep the complete last page: its cursor can be anchored at a hidden row. Trimming it would leave a gap.
    return restored(pages.asReversed().flatten(), page)
  }

  private fun receiptInputRunIds(
    scope: ChatOutboxScope,
    rows: List<ChatOutboxItem>,
  ): Set<String> =
    rows.mapNotNullTo(mutableSetOf()) { row ->
      if (row.needsReceipt() && row.outboxScope() == scope) acknowledgedRunIdByRowId[row.id] ?: row.id else null
    }

  private suspend fun requestInputHistory(
    params: JsonObject,
    inputRunIds: Set<String>,
    request: suspend (String) -> String,
  ): String {
    val ids = inputRunIds.filter { it.length in 1..CHAT_INPUT_RUN_ID_MAX_CHARS }.take(CHAT_INPUT_RECEIPT_MAX_RUN_IDS)
    if (ids.isEmpty()) return request(params.toString())
    val withReceipts = JsonObject(params + ("inputRunIds" to JsonArray(ids.map(::JsonPrimitive))))
    return try {
      request(withReceipts.toString())
    } catch (err: GatewayRequestRejected) {
      if (
        err.gatewayError.code != "INVALID_REQUEST" ||
        err.gatewayError.message != "invalid chat.history params: at root: unexpected property 'inputRunIds'"
      ) {
        throw err
      }
      request(params.toString())
    }
  }

  private fun parseHistory(
    historyJson: String,
    sessionKey: String,
    previousMessages: List<ChatMessage>,
    previousHistory: ChatHistory? = null,
    directional: Boolean = false,
  ): ChatHistory {
    val root =
      runCatching { json.parseToJsonElement(historyJson).asObjectOrNull() }.getOrNull()
        ?: throw InvalidHistoryCursor()
    val kind = root["kind"].asJsonStringOrNull()
    if (root["windowReset"] == JsonPrimitive(true)) throw InvalidHistoryCursor()
    if (kind == "reset") throw InvalidHistoryCursor(deltaReset = true)
    val delta = kind == "delta"
    if (kind != null && !delta) throw InvalidHistoryCursor()
    if (delta && (previousHistory == null || directional || root.nonBlankString("deltaCursor") == null)) throw InvalidHistoryCursor()
    val infoObject = root["sessionInfo"].asObjectOrNull()
    val sessionInfo = infoObject?.let { parseSessionEntry(it, fallbackKey = sessionKey) }
    if (root.nonBlankString("sessionKey")?.let { !sameOutboxSession(it, sessionKey) } == true) throw InvalidHistoryCursor()
    val sid = root.nonBlankString("sessionId") ?: sessionInfo?.sessionId ?: previousHistory?.sessionId.takeIf { delta }
    if (delta && sid != previousHistory?.sessionId) throw InvalidHistoryCursor()
    val array =
      root["messages"].asArrayOrNull()
        ?: if (delta || directional || root.nonBlankString("deltaCursor") != null) throw InvalidHistoryCursor() else JsonArray(emptyList())
    val activity =
      try {
        root["activity"]?.let { json.decodeFromJsonElement<List<ChatHistoryActivity>>(it) }?.associate { it.messageId to it.items }
      } catch (_: IllegalArgumentException) {
        throw InvalidHistoryCursor()
      }
    val messages =
      if (delta) {
        array.fold(checkNotNull(previousHistory).messages) { rows, element ->
          reduceSessionMessage(rows, element.asObjectOrNull() ?: throw InvalidHistoryCursor(), sessionKey)
        }
      } else {
        array.mapNotNull { element ->
          val obj = element.asObjectOrNull() ?: throw InvalidHistoryCursor()
          if (obj["role"].asJsonStringOrNull() == null) throw InvalidHistoryCursor()
          parseMessage(obj)
        }
      }.map { message ->
        if (activity?.containsKey(message.entryId) == true) message.copy(activity = activity[message.entryId]) else message
      }
    val defaults = root["defaults"].asObjectOrNull()
    val pendingInputItems =
      root["pendingInputs"]
        .asObjectOrNull()
        ?.get("items")
        .asArrayOrNull()
        .orEmpty()
        .mapNotNull { it.asObjectOrNull() }
    val queuedInputIds =
      pendingInputItems.mapNotNullTo(mutableSetOf()) { item ->
        if (item["state"].asJsonStringOrNull() == "queued") item["runId"].asJsonStringOrNull() else null
      }
    val stoppedInputIds =
      pendingInputItems.mapNotNullTo(mutableSetOf()) { item ->
        if (item["state"].asJsonStringOrNull() == "cancelled" && item["endCause"].asJsonStringOrNull() == "user-stop") item["runId"].asJsonStringOrNull() else null
      }
    val pendingReceiptIds = mutableSetOf<String>()
    val cancelledReceiptIds = mutableSetOf<String>()
    val consumedInputEntries = mutableMapOf<String, String>()
    for (element in root["inputReceipts"].asArrayOrNull().orEmpty()) {
      val receipt = element.asObjectOrNull() ?: continue
      val runId = receipt["runId"].asJsonStringOrNull() ?: continue
      when (receipt["state"].asJsonStringOrNull()) {
        "pending" -> {
          if (receipt["cancelled"] == JsonPrimitive(true)) {
            cancelledReceiptIds.add(runId)
            continue
          }
          pendingReceiptIds.add(runId)
          if (receipt["queued"] == JsonPrimitive(true)) queuedInputIds.add(runId)
        }

        "consumed" -> {
          receipt.nonBlankString("consumedByEventId")?.let { consumedInputEntries[runId] = it }
        }
      }
    }
    return ChatHistory(
      sessionKey = sessionKey,
      sessionId = sid,
      // A cursor window can predate confirmed settings changes; only use current response metadata.
      thinkingLevel = root["thinkingLevel"].asStringOrNull() ?: sessionInfo?.thinkingLevel,
      messages = reconcileMessageIds(previousMessages, messages).distinctBy { it.id },
      sessionInfo = sessionInfo,
      stoppedInputIds = stoppedInputIds,
      inFlightRun = parseInFlightRun(root),
      defaultModelRef = if (delta) previousHistory?.defaultModelRef else providerQualifiedModelRef(defaults?.get("model").asStringOrNull(), defaults?.get("modelProvider").asStringOrNull()),
      deltaCursor = root.nonBlankString("deltaCursor"),
      olderCursor = if (delta) previousHistory?.olderCursor else root.nonBlankString("olderCursor"),
      newerCursor = if (delta) previousHistory?.newerCursor else root.nonBlankString("newerCursor"),
      activeLeafEntryId = infoObject.nonBlankString("activeLeafEntryId"),
      hasActiveLeafEntryId = infoObject?.containsKey("activeLeafEntryId") == true,
      isDelta = delta,
      loadedOlder = delta && previousHistory?.loadedOlder == true,
      gap = previousHistory?.gap.takeIf { delta },
      pendingInputIds = queuedInputIds,
      pendingReceiptIds = pendingReceiptIds,
      cancelledReceiptIds = cancelledReceiptIds,
      consumedInputEntries = consumedInputEntries,
      knownInputIds =
        (pendingInputItems + root["inputReceipts"].asArrayOrNull().orEmpty().mapNotNull { it.asObjectOrNull() })
          .mapNotNullTo(mutableSetOf()) { it["runId"].asJsonStringOrNull() },
      olderComplete =
        if (delta) {
          previousHistory?.olderComplete == true
        } else {
          // Directional pages omit hasMore; their older cursor supplies the boundary evidence.
          root.nonBlankString("olderCursor") == null && (directional || root["hasMore"] == JsonPrimitive(false))
        },
    )
  }

  /** Canonical upsert shared by live session.message and cursor replay. */
  private fun reduceSessionMessage(
    messages: List<ChatMessage>,
    payload: JsonObject,
    sessionKey: String,
  ): List<ChatMessage> {
    if (payload.nonBlankString("sessionKey")?.let { !sameOutboxSession(it, sessionKey) } == true) throw InvalidHistoryCursor()
    val agentId = resolveAgentIdForSessionKey(sessionKey)
    if (payload.nonBlankString("agentId")?.let { it != agentId } == true) throw InvalidHistoryCursor()
    val obj = payload["message"].asObjectOrNull() ?: throw InvalidHistoryCursor()
    // Anchored activity can precede the cursor. A full page owns its composed
    // position; never append it at the tail and commit past it (Apple parity).
    if (obj["__openclaw"]
        .asObjectOrNull()
        ?.get("transcriptPosition")
        .asObjectOrNull()
        ?.get("activity") is JsonObject
    ) {
      throw InvalidHistoryCursor()
    }
    val content = obj["content"]
    if (content !is JsonArray && content.asJsonStringOrNull() == null && obj["text"].asJsonStringOrNull() == null) throw InvalidHistoryCursor()
    val parsed = parseMessage(obj) ?: throw InvalidHistoryCursor()
    val message = parsed.copy(entryId = parsed.entryId ?: payload.nonBlankString("messageId"))
    if (message.entryId == null) throw InvalidHistoryCursor()
    return mergeHistoryMessages(messages, listOf(message))
  }

  private fun mergeHistoryMessages(
    previous: List<ChatMessage>,
    incoming: List<ChatMessage>,
    older: Boolean = false,
  ): List<ChatMessage> {
    val canonical = previous.filter { it.entryId != null }.associateBy { it.entryId }
    val reconciled =
      incoming.map { message ->
        val old =
          canonical[message.entryId] ?: previous.firstOrNull {
            (it.privateCommandRedactedContent != null || message.privateCommandRedactedContent != null) &&
              it.role == "assistant" && message.role == "assistant" &&
              it.phase != "commentary" && message.phase != "commentary" &&
              !it.isSyntheticDisplay && !message.isSyntheticDisplay &&
              message.runId != null && it.runId == message.runId
          }
        if (old == null) message else adoptCanonicalChatMessage(old, message)
      }
    val replacements = reconciled.associateBy { it.id }
    val existingIds = previous.mapTo(mutableSetOf()) { it.id }
    val added = reconciled.filter { it.id !in existingIds }.distinctBy { it.id }
    val retained = previous.map { replacements[it.id] ?: it }
    return if (older) added + retained else retained + added
  }

  private fun parseMessage(
    obj: JsonObject,
    maxChars: Int = 8_000,
  ): ChatMessage? {
    val role = normalizeVisibleChatMessageRole(obj["role"].asStringOrNull()) ?: return null
    val metadata = obj["__openclaw"].asObjectOrNull()
    val catalogTruncated = metadata?.get("catalogSource") == JsonPrimitive(true) && metadata["catalogTruncated"] == JsonPrimitive(true)
    val content =
      if (role == "toolresult") {
        listOfNotNull(parseToolActivityContent(obj, resultBlock = true, topLevel = true))
      } else {
        parseChatMessageContents(obj)
      }.map { part ->
        if (catalogTruncated && part.toolActivity != null) part.copy(toolActivity = part.toolActivity.copy(catalogTruncated = true)) else part
      }
    // v2026.7.1-2 retains entry IDs but signals display caps with an exact terminal suffix.
    // Native clients can outlive their Gateway; normalize here until the minimum supported
    // Gateway guarantees the structural marker. The retrieval cap differs from history's.
    val truncated = metadata?.get("truncated")
    return ChatMessage(
      id = UUID.randomUUID().toString(),
      role = role,
      content = content,
      privateCommandRedactedContent = obj["openclawPrivateCommand"].asObjectOrNull()?.let(::parseChatMessageContents),
      timestampMs = obj["timestamp"].asLongOrNull(),
      idempotencyKey = obj["idempotencyKey"].asStringOrNull(),
      runId =
        normalizeChatRunId(metadata?.get("runId"))
          ?: if (role == "user") {
            normalizeChatRunId(metadata?.get("idempotencyKey")) ?: normalizeChatRunId(obj["idempotencyKey"])
          } else {
            normalizeChatRunId(obj["runId"]) ?: normalizeChatRunId(obj["openclawStreamFallback"].asObjectOrNull()?.get("runId"))
          },
      replyTo =
        metadata?.nonBlankString("replyToId")?.let { id ->
          val preview = metadata["replyToPreview"].asObjectOrNull()
          ChatMessageReply(id, preview?.nonBlankString("senderLabel"), preview?.nonBlankString("text"))
        },
      steerTargetRunId =
        metadata
          ?.get("steerTargetRunId")
          .asJsonStringOrNull()
          ?.trim()
          ?.takeIf(String::isNotEmpty),
      entryId = metadata?.get("id").asJsonStringOrNull()?.takeIf { it.isNotBlank() },
      displayPosition =
        metadata?.get("transcriptPosition").asObjectOrNull()?.let { position ->
          runCatching { json.decodeFromJsonElement<ChatHistoryPosition>(position) }.getOrNull()?.takeIf { it.source.isNotBlank() && it.rawSeq >= 0 }
        },
      turnBoundary = metadata?.get("turnBoundary") == JsonPrimitive(true),
      phase = if (role == "assistant") parseChatAssistantPhase(obj) else null,
      isError = isChatToolError(obj) || obj["stopReason"].asStringOrNull() in setOf("error", "aborted"),
      catalogTruncated = catalogTruncated,
      interrupted = role == "assistant" && obj["openclawAbort"].asObjectOrNull()?.get("aborted") == JsonPrimitive(true),
      isSyntheticDisplay = obj["openclawMessageToolMirror"].asObjectOrNull() != null || obj["openclawStreamFallback"].asObjectOrNull() != null,
      truncated =
        truncated == JsonPrimitive(true) ||
          (truncated == null && content.any { it.type == "text" && it.text?.length == maxChars + CHAT_HISTORY_TRUNCATION_SUFFIX.length && it.text.endsWith(CHAT_HISTORY_TRUNCATION_SUFFIX) }),
      provenance = parseChatMessageProvenance(obj["provenance"]),
      transcriptMarker = parseChatTranscriptMarker(obj, role),
      sender = parseChatMessageSender(obj, role),
      origin = parseChatMessageOrigin(obj, role),
      submittedContext = if (role == "user") parseSubmittedContext(metadata) else emptyList(),
      completedSubagents = if (role == "assistant") parseChatSubagentCompletions(obj) else emptyList(),
      continuation = metadata?.get("continuation").asObjectOrNull().nonBlankString("source"),
      provider = obj["provider"].asJsonStringOrNull()?.trim()?.takeIf(String::isNotEmpty),
      model = obj["model"].asJsonStringOrNull()?.trim()?.takeIf(String::isNotEmpty),
      deliveryMirror = parseChatDeliveryMirror(obj["openclawDeliveryMirror"]),
      asksQuestion = role == "assistant" && obj["openclawAsyncDelivery"].asObjectOrNull()?.get("questions") is JsonArray,
      usage = parseChatMessageUsage(obj),
      cost = parseChatMessageCost(obj),
    )
  }

  private fun parseChatDeliveryMirror(element: JsonElement?): ChatDeliveryMirror? {
    val obj = element.asObjectOrNull() ?: return null
    val kind = obj["kind"].asJsonStringOrNull()?.trim()?.takeIf { it.isNotEmpty() } ?: return null
    return ChatDeliveryMirror(
      kind = kind,
      phase = obj["phase"].asJsonStringOrNull(),
      fromModel = obj.nonBlankString("fromModel"),
      toModel = obj.nonBlankString("toModel"),
    )
  }

  private fun parseChatMessageProvenance(element: JsonElement?): ChatMessageProvenance? {
    val obj = element.asObjectOrNull() ?: return null
    return ChatMessageProvenance(
      kind = obj["kind"].asJsonStringOrNull() ?: return null,
      sourceTool = obj["sourceTool"].asJsonStringOrNull(),
    )
  }

  private fun parseChatTranscriptMarker(
    message: JsonObject,
    role: String,
  ): ChatTranscriptMarker? {
    val obj = message["__openclaw"].asObjectOrNull()
    if (role == "custom" && message["customType"].asStringOrNull() == "openclaw.project-move") {
      val projectName = message["details"].asObjectOrNull()?.get("projectName").asStringOrNull() ?: return null
      return ChatTranscriptMarker(kind = "project-move", id = obj?.get("id").asJsonStringOrNull(), projectName = projectName)
    }
    if (role == "custom" && message["customType"].asStringOrNull() == "cloud-workspace-conflict") {
      val conflict = parseChatWorkspaceConflict(message["details"]) ?: return null
      return ChatTranscriptMarker(kind = "workspace-conflict", id = obj?.get("id").asJsonStringOrNull(), conflict = conflict)
    }
    if (obj == null) return null
    return ChatTranscriptMarker(
      kind = obj["kind"].asJsonStringOrNull() ?: return null,
      id = obj["id"].asJsonStringOrNull(),
      tokensBefore = obj["tokensBefore"].asJsonNumberOrNull(),
      tokensAfter = obj["tokensAfter"].asJsonNumberOrNull(),
    )
  }

  private fun parseInFlightRun(root: JsonObject): ChatInFlightRun? {
    val obj = root["inFlightRun"].asObjectOrNull() ?: return null
    val runId = obj.nonBlankString("runId") ?: return null
    return ChatInFlightRun(
      runId = runId,
      text = obj["text"].asStringOrNull().orEmpty(),
    )
  }

  private data class SessionListResult(
    val sessions: List<ChatSessionEntry>,
    val isTruncated: Boolean,
    val hasMore: Boolean = false,
    val nextOffset: Int? = null,
    val wake: SessionWakeDeadline? = null,
    val clockOffsetMs: Long? = null,
  )

  private data class SessionSettingsPatchResolution(
    val modelProvider: String?,
    val model: String?,
    val agentRuntimeId: String?,
    val thinkingLevel: String?,
    val thinkingLevels: List<ChatThinkingLevelOption>?,
    val entry: ChatSessionEntry?,
  )

  private fun parseSessions(
    jsonString: String,
    requestedOffset: Int = 0,
  ): SessionListResult {
    val root = requireNotNull(json.parseToJsonElement(jsonString).asObjectOrNull())
    // Selection and pinned:false used the Gateway's clock. Refresh only after that
    // same clock reaches the deadline, even on a handset whose wall clock is fast.
    val serverNow = root["ts"].asLongOrNull()
    val clockOffset = serverNow?.let { System.currentTimeMillis() - it }
    val snoozeClockOffset = clockOffset ?: 0L
    val sessions = requireNotNull(root["sessions"].asArrayOrNull()).mapNotNull { parseSessionEntry(it.asObjectOrNull(), snoozeClockOffset = snoozeClockOffset) }
    // activityExpiresAt is the last valid server millisecond, not the first invalid one.
    val wake =
      root["activityExpiresAt"]
        .asLongOrNull()
        ?.takeIf { serverNow != null && it >= serverNow && it < Long.MAX_VALUE }
        ?.let { SessionWakeDeadline(serverMs = it + 1, localMs = it + 1 + snoozeClockOffset) }
    val totalCount = root["totalCount"].asLongOrNull()
    val loadedEnd = requestedOffset + sessions.size
    val more = root["hasMore"].asBooleanOrNull() ?: (totalCount != null && totalCount > loadedEnd.toLong())
    val nextOffset =
      (root["nextOffset"].asLongOrNull()?.toInt() ?: loadedEnd)
        .takeIf { more && sessions.isNotEmpty() && it > requestedOffset }
    val isTruncated = more || (totalCount != null && totalCount > loadedEnd.toLong())
    return SessionListResult(sessions, isTruncated, nextOffset != null, nextOffset, wake, clockOffset)
  }

  private fun parseSessionEntry(
    obj: JsonObject?,
    fallbackKey: String? = null,
    snoozeClockOffset: Long = gatewayClockSample?.takeIf { it.first == currentCacheScope() }?.second ?: 0L,
  ): ChatSessionEntry? {
    if (obj == null) return null
    val key =
      obj.nonBlankString("key")
        ?: obj.nonBlankString("sessionKey")
        ?: fallbackKey?.trim()?.takeIf(String::isNotEmpty)
        ?: return null
    return ChatSessionEntry(
      key = key,
      sessionId = obj.nonBlankString("sessionId"),
      snapshotAtMs = obj["snapshotAt"].asLongOrNull(),
      updatedAtMs = obj["updatedAt"].asLongOrNull(),
      ownerAgentId = obj.nonBlankString("agentId"),
      createdActorType = obj["createdActor"].asObjectOrNull()?.nonBlankString("type"),
      createdVia = obj.nonBlankString("createdVia"),
      subject = obj["subject"].asStringOrNull()?.trim(),
      classification = obj.nonBlankString("classification"),
      accountId = obj.nonBlankString("accountId"),
      peerKind = obj.nonBlankString("peerKind"),
      isMain = obj["isMain"].asBooleanOrNull(),
      isBackground = obj["isBackground"].asBooleanOrNull(),
      hasClassificationMetadata = sessionClassificationFields.any(obj::containsKey),
      displayName = obj["displayName"].asStringOrNull()?.trim(),
      derivedTitle = obj["derivedTitle"].asStringOrNull()?.trim(),
      label = obj["label"].asStringOrNull()?.trim(),
      autoLabel = obj["autoLabel"].asStringOrNull()?.trim(),
      kind = obj["kind"].asStringOrNull()?.trim(),
      category = obj["category"].asStringOrNull()?.trim(),
      color =
        obj["color"]
          .asJsonStringOrNull()
          ?.trim()
          ?.lowercase()
          ?.takeIf { it.isNotEmpty() },
      hasColorMetadata = "color" in obj,
      pinned = obj["pinned"].asBooleanOrNull(),
      archived = obj["archived"].asBooleanOrNull(),
      worktreeState = obj.nonBlankString("worktreeState"),
      sharingRole = obj.nonBlankString("sharingRole"),
      placement = parseChatPlacement(obj["placement"]),
      hasPlacementMetadata = "placement" in obj,
      goal = parseChatGoal(obj["goal"]),
      hasGoalMetadata = "goal" in obj,
      visibility = obj.nonBlankString("visibility"),
      invitedAccess = obj.nonBlankString("invitedAccess"),
      ownerName = (obj["owner"].asObjectOrNull()?.get("actor") ?: obj["createdActor"]).asObjectOrNull()?.nonBlankString("label"),
      hasSharingRoleMetadata = "sharingRole" in obj,
      hasVisibilityMetadata = "visibility" in obj,
      unread = obj["unread"].asBooleanOrNull(),
      createdAt = obj["createdAt"].asLongOrNull(),
      lastReadAt = obj["lastReadAt"].asLongOrNull(),
      markedUnreadAt = obj["markedUnreadAt"].asLongOrNull(),
      hasMarkedUnreadMetadata = "markedUnreadAt" in obj,
      snoozedUntil = obj["snoozedUntil"].asLongOrNull(),
      snoozeClockOffsetMs = if (obj["snoozedUntil"].asLongOrNull() != null) snoozeClockOffset else 0L,
      snoozedAt = obj["snoozedAt"].asLongOrNull(),
      hasSnoozedUntilMetadata = "snoozedUntil" in obj,
      hasSnoozedAtMetadata = "snoozedAt" in obj,
      agentStatus = parseSessionAgentStatus(obj["agentStatus"]),
      hasAgentStatusMetadata = "agentStatus" in obj,
      observerDigest =
        obj["observerDigest"]
          ?.takeUnless { it is JsonNull }
          ?.let { runCatching { json.decodeFromJsonElement<SessionObserverDigest>(it) }.getOrNull() },
      hasObserverDigestMetadata = "observerDigest" in obj,
      lastActivityAt = obj["lastActivityAt"].asLongOrNull(),
      lastMessagePreview = obj.nonBlankString("lastMessagePreview"),
      inputTokens = obj["inputTokens"].asLongOrNull(),
      totalTokens = obj["totalTokens"].asLongOrNull(),
      hasTotalTokensMetadata = "totalTokens" in obj,
      totalTokensFresh = obj["totalTokensFresh"].asBooleanOrNull(),
      modelProvider = obj["modelProvider"].asStringOrNull()?.trim(),
      model = obj["model"].asStringOrNull()?.trim(),
      modelSelectionLocked = obj["modelSelectionLocked"].asBooleanOrNull(),
      agentRuntimeId = obj["agentRuntime"].asObjectOrNull().nonBlankString("id"),
      thinkingLevel = obj["thinkingLevel"].asStringOrNull()?.trim(),
      thinkingLevels = parseThinkingLevels(obj["thinkingLevels"]),
      thinkingDefault = obj["thinkingDefault"].asStringOrNull()?.trim(),
      permissionMode = ChatPermissionMode.fromWireValue(obj["permissionMode"].asStringOrNull()),
      hasPermissionModeMetadata = "permissionMode" in obj,
      permissionModePending = obj["permissionModePending"].asBooleanOrNull(),
      toolOverrides = obj["toolOverrides"].asObjectOrNull(),
      hasToolOverridesMetadata = "toolOverrides" in obj,
      fastMode = ChatFastMode.fromWireValue(obj["fastMode"].asStringOrNull()),
      effectiveFastMode = ChatFastMode.fromWireValue(obj["effectiveFastMode"].asStringOrNull()),
      effectiveQueueMode = obj.nonBlankString("effectiveQueueMode"),
      hasFastModeMetadata = "fastMode" in obj,
      hasEffectiveFastModeMetadata = "effectiveFastMode" in obj,
      contextTokens = obj["contextTokens"].asLongOrNull(),
      estimatedCostUsd = obj["estimatedCostUsd"].asJsonNumberOrNull()?.takeIf { it.isFinite() && it >= 0.0 },
      hasContextUsageMetadata = sessionContextUsageFields.any(obj::containsKey),
      hasActiveRun = obj["hasActiveRun"].asBooleanOrNull(),
      activeRunIds =
        obj["activeRunIds"]
          .asArrayOrNull()
          ?.mapNotNull { it.asStringOrNull()?.trim()?.takeIf(String::isNotEmpty) },
      hasActiveRunMetadata = "hasActiveRun" in obj || "activeRunIds" in obj,
      hasActiveRunIdsMetadata = "activeRunIds" in obj,
      parentSessionKey = obj["parentSessionKey"].asStringOrNull()?.trim(),
      sidebarRoot = if (obj["sidebarParentHidden"].asBooleanOrNull() == true) true else obj["sidebarRoot"].asBooleanOrNull(),
      sidebarParentKey = obj.nonBlankString("sidebarParentKey"),
      // Only sent when true, so a row that carries its placement without it clears the flag.
      sidebarParentHidden = obj["sidebarParentHidden"].asBooleanOrNull() ?: false.takeIf { "sidebarRoot" in obj },
      worktreeId = obj["worktree"].asObjectOrNull()?.nonBlankString("id"),
      hasWorktreeMetadata = "worktree" in obj,
      device = parseChatSessionDevice(obj["placement"].asObjectOrNull()),
      hasDeviceMetadata = "placement" in obj,
      spawnDepth = obj["spawnDepth"].asLongOrNull()?.toInt(),
      forkedFromParent = obj["forkedFromParent"].asBooleanOrNull(),
      spawnedBy = obj["spawnedBy"].asStringOrNull()?.trim(),
      hasActiveSubagentRun = obj["hasActiveSubagentRun"].asBooleanOrNull(),
      subagentRunState = obj["subagentRunState"].asStringOrNull()?.trim(),
      swarmGroupId = obj["swarmGroupId"].asStringOrNull()?.trim(),
      swarmPhase = obj["swarmPhase"].asStringOrNull()?.trim(),
      swarmPhaseRank = obj["swarmPhaseRank"].asLongOrNull()?.toInt(),
      swarmLog = obj["swarmLog"].asStringOrNull()?.trim(),
      status = obj["status"].asStringOrNull()?.trim(),
      lastRunId = obj.nonBlankString("lastRunId"),
      lastRunError = obj["lastRunError"].asStringOrNull()?.trim(),
      startedAt = obj["startedAt"].asLongOrNull(),
      endedAt = obj["endedAt"].asLongOrNull(),
      runtimeMs = obj["runtimeMs"].asLongOrNull(),
      outputTokens = obj["outputTokens"].asLongOrNull(),
      hasSessionUsageMetadata = sessionSessionUsageFields.any(obj::containsKey),
      hasRunMetadata = sessionRunFields.any(obj::containsKey),
    )
  }

  private fun parseSessionAgentStatus(element: JsonElement?): ChatSessionAgentStatus? {
    val obj = element.asObjectOrNull() ?: return null
    return ChatSessionAgentStatus(
      note = obj.nonBlankString("note") ?: return null,
      expiresAt = obj["expiresAt"].asLongOrNull() ?: return null,
      attention = obj.nonBlankString("attention"),
    )
  }

  private fun parseSessionSettingsPatchResolution(
    jsonString: String,
    key: String,
  ): SessionSettingsPatchResolution? {
    val root = json.parseToJsonElement(jsonString).asObjectOrNull() ?: return null
    val resolved = root["resolved"].asObjectOrNull()
    val entry = root["entry"].asObjectOrNull()
    if (resolved == null && entry == null) return null
    return SessionSettingsPatchResolution(
      modelProvider = resolved?.get("modelProvider").asStringOrNull()?.trim(),
      model = resolved?.get("model").asStringOrNull()?.trim(),
      // The entry is stored state; the ACK's resolved runtime is the current owner.
      agentRuntimeId = resolved?.get("agentRuntime").asObjectOrNull().nonBlankString("id"),
      thinkingLevel = resolved?.get("thinkingLevel").asStringOrNull()?.trim(),
      thinkingLevels = parseThinkingLevels(resolved?.get("thinkingLevels")),
      entry = parseSessionEntry(entry, fallbackKey = key),
    )
  }

  private fun parseThinkingLevels(element: JsonElement?): List<ChatThinkingLevelOption>? {
    val array = element.asArrayOrNull() ?: return null
    return array
      .mapNotNull { item ->
        val obj = item.asObjectOrNull() ?: return@mapNotNull null
        val rawId = obj.nonBlankString("id") ?: return@mapNotNull null
        val id = normalizeThinking(rawId)
        val label = obj.nonBlankString("label") ?: id
        ChatThinkingLevelOption(id = id, label = label)
      }.distinctBy { it.id }
  }

  private fun applyAcceptedSessionSettings(
    queued: QueuedSessionSettingsMutation,
    change: SessionSettingsChange,
    resolution: SessionSettingsPatchResolution?,
  ): ChatSessionEntry {
    val key = queued.settingsKey.sessionKey
    val base = _sessions.value.firstOrNull { it.key == key } ?: queued.lane.confirmed
    val resolvedEntry = resolution?.entry
    var applied =
      base.copy(
        modelProvider = resolution?.modelProvider ?: base.modelProvider,
        model = resolution?.model ?: base.model,
        modelSelectionLocked = resolvedEntry?.modelSelectionLocked ?: base.modelSelectionLocked,
        agentRuntimeId = resolution?.agentRuntimeId ?: base.agentRuntimeId,
        thinkingLevel = resolution?.thinkingLevel?.let(::normalizeThinking) ?: base.thinkingLevel,
        thinkingLevels = resolution?.thinkingLevels ?: base.thinkingLevels,
      )
    applied =
      when (change) {
        is SessionSettingsChange.Model -> {
          val provider = change.ref?.substringBefore('/', missingDelimiterValue = "")?.takeIf(String::isNotEmpty)
          val model = change.ref?.let { it.substringAfter('/', missingDelimiterValue = it) }
          val nextProvider = resolution?.modelProvider ?: provider ?: base.modelProvider.takeIf { change.ref != null }
          val nextModel = resolution?.model ?: model
          val nextRuntime = resolution?.agentRuntimeId ?: resolvedEntry?.agentRuntimeId
          val sameModel =
            base.modelProvider != null && base.model != null &&
              nextProvider == base.modelProvider && nextModel == base.model &&
              (nextRuntime == null || nextRuntime == base.agentRuntimeId)
          applied.copy(
            modelProvider = nextProvider,
            model = nextModel,
            agentRuntimeId = nextRuntime ?: base.agentRuntimeId.takeIf { sameModel },
            thinkingLevels = resolution?.thinkingLevels ?: resolvedEntry?.thinkingLevels ?: base.thinkingLevels.takeIf { sameModel },
            thinkingDefault = resolvedEntry?.thinkingDefault ?: base.thinkingDefault.takeIf { sameModel },
          )
        }

        is SessionSettingsChange.Thinking -> {
          applied.copy(thinkingLevel = resolution?.thinkingLevel?.let(::normalizeThinking) ?: change.level)
        }

        is SessionSettingsChange.Permission -> {
          applied.copy(
            permissionMode = if (resolvedEntry?.hasPermissionModeMetadata == true) resolvedEntry.permissionMode else change.mode,
            hasPermissionModeMetadata = true,
            permissionModePending = resolvedEntry?.permissionModePending ?: base.permissionModePending,
          )
        }

        is SessionSettingsChange.Tools -> {
          applied.copy(
            toolOverrides = if (resolvedEntry?.hasToolOverridesMetadata == true) resolvedEntry.toolOverrides else change.overrides,
            hasToolOverridesMetadata = true,
          )
        }

        is SessionSettingsChange.FastMode -> {
          val mode = if (resolvedEntry?.hasFastModeMetadata == true) resolvedEntry.fastMode else change.mode
          val effective =
            if (resolvedEntry?.hasEffectiveFastModeMetadata == true) resolvedEntry.effectiveFastMode else mode ?: base.effectiveFastMode
          if (mode == null && resolvedEntry?.hasEffectiveFastModeMetadata != true) queued.lane.needsRefresh = true
          applied.copy(
            fastMode = mode,
            effectiveFastMode = effective,
            hasFastModeMetadata = true,
            hasEffectiveFastModeMetadata = resolvedEntry?.hasEffectiveFastModeMetadata == true || effective != null || base.hasEffectiveFastModeMetadata,
          )
        }
      }
    return upsertSessionEntry(applied, replace = true, authoritativeSessionSettings = true)
  }

  private fun observeSessionSettings(
    entry: ChatSessionEntry,
    snapshot: SessionSettingsSnapshot? = null,
  ) {
    val key =
      sessionSettingsKey(
        normalizeRequestedSessionKey(entry.key),
        ownerAgentId = entry.ownerAgentId ?: resolveAgentIdForSessionKey(entry.key),
      )
    if (snapshot != null) {
      // Keep the received fields, not the richer cached row. A repeated value is
      // still newer evidence, while omitted catalog metadata must not force retries.
      activeSessionReads
        .filter { it.gatewayScope == key.gatewayScope && it.ownerAgentId == key.ownerAgentId }
        .forEach { it.observe(snapshot) }
    }
    pendingSettingsMutations[key]?.let { lane ->
      lane.confirmed = entry
      lane.observation = Any()
    }
    if (entry.key == _sessionKey.value) {
      settingsPublicationGeneration.incrementAndGet()
      publishSelectedSessionSettings(entry)
    }
  }

  private fun publishSelectedSessionSettings(entry: ChatSessionEntry?) {
    val lane = pendingSettingsMutations[sessionSettingsKey(_sessionKey.value)]
    _selectedModelRef.value = providerQualifiedModelRef(entry?.model, entry?.modelProvider)
    applyThinkingMetadata(entry, lane?.confirmedThinkingLevel ?: _thinkingLevel.value)
    lane?.confirmedThinkingLevel = _thinkingLevel.value
    // An unsent successor is still the latest local choice. Once dispatched,
    // canonical observations may supersede it, including before its ACK arrives.
    lane
      ?.thinkingIntent
      ?.takeUnless { it.dispatched }
      ?.let { _thinkingLevel.value = it.level }
  }

  private fun applyThinkingMetadata(
    entry: ChatSessionEntry?,
    fallbackLevel: String = _thinkingLevel.value,
  ) {
    val model =
      _modelCatalog.value.firstOrNull {
        val runtimeId = it.agentRuntime?.get("id").asStringOrNull()
        it.providerQualifiedRef() == providerQualifiedModelRef(entry?.model, entry?.modelProvider) &&
          (entry?.agentRuntimeId == null || runtimeId == null || entry.agentRuntimeId == runtimeId)
      }
    val sessionProfile = entry?.thinkingLevels != null || entry?.thinkingDefault != null
    val advertised = if (sessionProfile) entry.thinkingLevels else model?.thinkingLevels
    val advertisedDefault = if (sessionProfile) entry.thinkingDefault else model?.thinkingDefault
    if (advertised == null) {
      _thinkingLevelSelection.value = defaultChatThinkingLevelSelection
      _thinkingLevel.value = normalizeThinking(entry?.thinkingLevel ?: advertisedDefault ?: fallbackLevel)
      return
    }
    val options =
      advertised
        .map { option ->
          val id = normalizeThinking(option.id)
          ChatThinkingLevelOption(
            id = id,
            label = option.label.trim().takeIf { it.isNotEmpty() } ?: id,
          )
        }.distinctBy { it.id }
    _thinkingLevelSelection.value =
      ChatThinkingLevelSelection(
        options = options,
        isGatewayProvided = true,
      )
    val selected = entry?.thinkingLevel?.let(::normalizeThinking)
    val currentLevel = normalizeThinking(fallbackLevel)
    val defaultLevel = advertisedDefault?.let(::normalizeThinking)
    // Lightweight picker metadata can omit a Gateway-validated effective level.
    // Preserve that send state; only local/default fallbacks require picker membership.
    _thinkingLevel.value =
      selected
        ?: listOf(defaultLevel, currentLevel).firstOrNull { candidate -> options.any { it.id == candidate } }
        ?: options.firstOrNull()?.id
        ?: "off"
  }

  private fun shouldSendThinkingLevel(): Boolean {
    val selection = _thinkingLevelSelection.value
    // Missing picker metadata must not overwrite a saved request level with Off.
    return !selection.isGatewayProvided || selection.options.any { it.id != "off" }
  }

  private fun updateSessionFromHistory(
    history: ChatHistory,
    ownerAgentId: String,
    sequence: Long,
    publishRunState: Boolean = true,
    includeSessionInfo: Boolean = true,
    preserveSessionSettings: Boolean = false,
  ): ChatSessionEntry? {
    val thinkingLevel = history.thinkingLevel?.trim()?.takeIf(String::isNotEmpty)
    // Full sessionInfo is authoritative even when usage is absent after compaction.
    // Thinking-only refreshes and partial events must retain their existing usage.
    val info =
      history.sessionInfo.takeIf { includeSessionInfo }?.copy(hasSessionUsageMetadata = true)
        ?: thinkingLevel?.let { ChatSessionEntry(key = history.sessionKey, updatedAtMs = null, thinkingLevel = it) }
        ?: return null
    val read = activeHistoryReads[sequence]
    val placed = read?.placementEvents?.reconcile(info, currentSelectedSession()) ?: info
    val entry = placed.copy(ownerAgentId = ownerAgentId, thinkingLevel = thinkingLevel ?: info.thinkingLevel)
    val hasSessionInfo = includeSessionInfo && history.sessionInfo != null
    val list = read?.list?.takeIf { hasSessionInfo && it.row.key == entry.key }
    if (list != null && !list.acceptsHistory(entry, sequence)) return currentSelectedSession()
    if (hasSessionInfo) {
      val gatewayScope = currentCacheScope()
      activeSessionReads.forEach { read ->
        if (read.gatewayScope == gatewayScope && read.ownerAgentId == ownerAgentId) read.historyUpdates.add(sequence to entry)
      }
    }
    val current = list?.let { currentSelectedSession() ?: it.row }
    val replace = list != null && current != null && list.replacesSession(current, entry)
    val accepted = if (list == null || current == null || replace) entry else list.fillMissingUsage(current, entry)
    return upsertSessionEntry(
      accepted.withGatewayClock(gatewayClockSample?.takeIf { it.first == currentCacheScope() }?.second),
      replace = replace,
      preserveExistingContextUsageWithoutTotal = true,
      replaceRunActivity = hasSessionInfo,
      publishRunState = publishRunState,
      preserveSessionSettings = preserveSessionSettings,
    )
  }

  private fun upsertSessionEntry(
    entry: ChatSessionEntry,
    preserveExistingContextUsageWithoutTotal: Boolean = false,
    replaceRunActivity: Boolean = false,
    clearedFields: Set<String> = emptySet(),
    authoritativeSessionSettings: Boolean = false,
    publishRunState: Boolean = true,
    replace: Boolean = false,
    preserveSessionSettings: Boolean = false,
  ): ChatSessionEntry {
    // Settings-only replacements carry forward the existing pin; a fresh wire pin wins.
    if (!replace && entry.key == _sessionKey.value && entry.pinned != null) retainedPinRead?.cancel()
    val current = _sessions.value
    val index = current.indexOfFirst { it.key == entry.key }
    val existing = current.getOrNull(index)
    var applied =
      if (replace || (existing == null && !preserveSessionSettings)) {
        entry
      } else {
        mergeChatSessionEntry(
          existing = existing ?: ChatSessionEntry(key = entry.key, updatedAtMs = null),
          next = entry,
          preserveExistingContextUsageWithoutTotal = preserveExistingContextUsageWithoutTotal,
          replaceRunActivity = replaceRunActivity,
          authoritativeSessionSettings = authoritativeSessionSettings,
          preserveSessionSettings = preserveSessionSettings,
        )
      }
    if (clearedFields.isNotEmpty()) {
      applied =
        applied.copy(
          label = if ("label" in clearedFields) null else applied.label,
          autoLabel = if ("autoLabel" in clearedFields) null else applied.autoLabel,
          displayName = if ("displayName" in clearedFields) null else applied.displayName,
          subject = if ("subject" in clearedFields) null else applied.subject,
          category = if ("category" in clearedFields) null else applied.category,
          sidebarParentKey = if ("sidebarParentKey" in clearedFields) null else applied.sidebarParentKey,
        )
    }
    if (entry.pinned == null && existing?.isFiled == true && !applied.isFiled &&
      gatewayAdvertisesCapability(PERSONAL_SESSION_PINS_CAPABILITY) == true
    ) {
      // The event leaves out the personal pin. The chat stays unpinned until the roster has the current pin and the order.
      if (applied.key == _sessionKey.value) retainedPinRead?.cancel()
      refreshSessionsForCurrentWindow(captureCurrentAgent())
    }
    publishSessions(
      if (index >= 0) current.toMutableList().also { it[index] = applied } else listOf(applied) + current,
    )
    if (!preserveSessionSettings && (authoritativeSessionSettings || replace || entry.carriesSessionSettings())) {
      observeSessionSettings(applied, SessionSettingsSnapshot(entry, authoritativeSessionSettings || replace))
    }
    if (applied.key == _sessionKey.value) {
      pruneRunTelemetryToAuthoritativeOwnership()
      if (publishRunState) publishRunPresentation()
    }
    return applied
  }

  /**
   * Acknowledges unread state for the visited session at most once per unread episode: the
   * pending flag resets when the server-confirmed read (unread=false) is observed, so a run
   * finishing while the session stays open re-acknowledges without patch loops (the gateway
   * stamps lastReadAt server-side, which makes the exchange convergent).
   */
  private fun acknowledgeUnreadIfNeeded(
    key: String,
    entry: ChatSessionEntry?,
    requireActive: Boolean = false,
  ) {
    if (key.isEmpty() || key != unreadPatchSessionKey) return
    if (entry == null) return
    if (!unreadActivationObserved) {
      unreadActivationObserved = true
      unreadActivationMarkedUnreadAt = entry.markedUnreadAt
    }
    val neverRead =
      entry.lastActivityAt != null && entry.createdAt == null && entry.lastReadAt == null &&
        reactionAccess.canWrite && entry.sharingRole != "viewer"
    if (entry.unread == false && !neverRead) {
      unreadActivationMarkedUnreadAt = null
      unreadPatchRequested = false
      return
    }
    val markedUnreadAt = entry.markedUnreadAt
    if (markedUnreadAt != null && markedUnreadAt != unreadActivationMarkedUnreadAt) {
      return
    }
    if ((entry.unread != true && !neverRead) || unreadPatchRequested) return
    // The Gateway refuses the read state from people who were invited and from viewers who cannot send.
    val viewerCannotSend =
      entry.sharingRole == "viewer" &&
        ((entry.visibility ?: "shared") != "shared" || reactionAccess.sessionCap in setOf("view", "suggest"))
    if (entry.invitedAccess != null || viewerCannotSend) return
    // switchSession acknowledges before _sessionKey updates; background upserts only
    // re-acknowledge the session that is currently open.
    if (requireActive && key != _sessionKey.value) return
    unreadPatchRequested = true
    // Native app and Gateway releases can skew. Only current Gateways accept
    // the closed-schema conditional acknowledgement field.
    val unreadExpectation =
      if (gatewayAdvertisesCapability(SESSION_UNREAD_ACK_CAPABILITY) == true) {
        ChatSessionUnreadExpectation(entry.markedUnreadAt)
      } else {
        null
      }
    scope.launch {
      // A failed read patch must unlatch the episode so later snapshots retry.
      if (
        !patchSession(
          ChatSessionPatch(
            key = key,
            ownerAgentId = entry.ownerAgentId,
            unread = false,
            unreadExpectation = unreadExpectation,
          ),
        ) &&
        unreadPatchSessionKey == key
      ) {
        unreadPatchRequested = false
      }
    }
  }

  private fun removeSessionEntry(
    sessionKey: String?,
    ownerAgentId: String? = null,
    cacheScope: ChatCacheScope? = currentCacheScope(),
  ): Boolean {
    val key = sessionKey?.trim()?.takeIf { it.isNotEmpty() } ?: return false
    val owner = resolveAgentIdFromMainSessionKey(key) ?: ownerAgentId?.trim()?.takeIf { it.isNotEmpty() }
    val (removesVisibleEntry, retiredSettings) =
      synchronized(gatewayScopeApplyLock) {
        val retired =
          retireSessionSettingsLanes { settingsKey, _ ->
            owner != null && settingsKey == SessionSettingsKey(cacheScope, key, owner)
          }
        val visibleOwner = resolveAgentIdForSessionKey(_sessionKey.value)
        val removesVisibleEntry = cacheScope == currentCacheScope() && owner != null && owner == visibleOwner
        if (removesVisibleEntry) publishSessions(_sessions.value.filterNot { it.key == key }, invalidateBrowser = false)
        removesVisibleEntry to retired
      }
    retiredSettings.forEach { it.complete(false) }
    // Gateway-side deletes must also purge the offline copy, or the deleted transcript would
    // reappear on the next offline cold open. Queued commands for the session die with it too.
    if (owner != null) purgeSessionOwnedState(key, owner, cacheScope)
    if (removesVisibleEntry) fallBackFromRetiredActiveSession(key)
    return removesVisibleEntry
  }

  private fun purgeSessionOwnedState(
    sessionKey: String,
    ownerAgentId: String,
    cacheScope: ChatCacheScope?,
  ) {
    synchronized(gatewayScopeApplyLock) {
      val owner = ChatAgentSessionSelectionOwner(cacheScope?.gatewayId, ownerAgentId)
      if (lastSelectedChatSessionByOwner[owner]?.key == sessionKey) lastSelectedChatSessionByOwner.remove(owner)
    }
    if (cacheScope == null) return
    onSessionDeleted(
      ChatSessionDeletion(
        gatewayId = cacheScope.gatewayId,
        agentId = ownerAgentId,
        sessionKey = sessionKey,
        mainSessionKey = appliedMainSessionKey,
      ),
    )
    scope.launch {
      cacheMutationMutex.withLock {
        transcriptCache?.let { runCatching { it.deleteSession(cacheScope.gatewayId, ownerAgentId, sessionKey) } }
        runCatching { commandOutbox.deleteForSession(cacheScope.gatewayId, sessionKey, ownerAgentId) }
      }
      publishOutbox()
    }
  }

  internal suspend fun describeChatOrigin(sessionKey: String): ChatSessionEntry? =
    try {
      val session = fetchSessionDescription(sessionKey) { method, params -> requestGateway(method, params) }
      parseSessionEntry(session, fallbackKey = sessionKey)?.takeIf { it.key == sessionKey }
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (_: Exception) {
      null
    }

  private suspend fun fetchSessionDescription(
    sessionKey: String,
    agentId: String? = null,
    request: suspend (String, String) -> String,
  ): JsonObject? {
    val params =
      buildJsonObject {
        put("key", JsonPrimitive(sessionKey))
        agentId?.let { put("agentId", JsonPrimitive(it)) }
      }
    val root = json.parseToJsonElement(request("sessions.describe", params.toString())).asObjectOrNull() ?: error("invalid sessions.describe response")
    return when (val session = root["session"]) {
      is JsonObject -> session
      JsonNull -> null
      else -> error("sessions.describe returned no valid session field")
    }
  }

  private suspend fun requestGatewayBound(
    gatewayId: String?,
    method: String,
    paramsJson: String?,
  ): String =
    if (gatewayId == null) {
      requestGateway(method, paramsJson)
    } else {
      requestGatewayForGateway(gatewayId, method, paramsJson)
    }

  private suspend fun requestGatewayJson(
    gatewayId: String?,
    method: String,
    params: JsonObject,
  ): JsonElement = json.parseToJsonElement(requestGatewayBound(gatewayId, method, params.toString()))

  private suspend fun requestSessionCreate(
    gatewayScope: ChatCacheScope?,
    params: JsonObject,
    lease: GatewaySession.RequestLease,
  ): String {
    val parent =
      params["parentSessionKey"].asStringOrNull()?.let { key ->
        sessionSettingsKey(key, gatewayScope, params["agentId"].asStringOrNull())
      }

    fun requireMutableParent() {
      if (gatewayScope != currentCacheScope()) throw GatewayRequestNotEnqueued("gateway connection changed")
      if (parent != null && isSessionModelSelectionLocked(parent)) {
        throw GatewayRequestNotEnqueued("Model-selection-locked sessions cannot create child sessions from parent context.")
      }
    }

    synchronized(gatewayScopeApplyLock) { requireMutableParent() }

    suspend fun request(createParams: JsonObject): String =
      lease.request("sessions.create", createParams.toString()) { enqueue ->
        // The runtime owns locked parent lineage. Recheck its current metadata
        // after transport waiting, before the physical socket accepts the child.
        synchronized(gatewayScopeApplyLock) {
          requireMutableParent()
          enqueue()
        }
      }

    return try {
      request(params)
    } catch (err: GatewayRequestRejected) {
      val message = err.gatewayError.message
      if (err.gatewayError.code != "INVALID_REQUEST" || !message.contains("invalid sessions.create params")) throw err
      val unsupported =
        when {
          "succeedsParent" in params && message.contains("succeedsParent") -> setOf("succeedsParent", "parentSessionKey", "emitCommandHooks", "sidebarRoot")
          "sidebarRoot" in params && message.contains("sidebarRoot") -> setOf("sidebarRoot")
          else -> throw err
        }
      request(JsonObject(params.filterKeys { it !in unsupported }))
    }
  }

  private fun currentCacheScope(): ChatCacheScope? {
    val current = cacheScope() ?: return null
    val gatewayId = current.gatewayId.trim().takeIf { it.isNotEmpty() } ?: return null
    return if (gatewayId == current.gatewayId) current else current.copy(gatewayId = gatewayId)
  }

  private fun isSessionModelSelectionLocked(key: SessionSettingsKey): Boolean =
    (
      pendingSettingsMutations[key]?.confirmed
        ?: _sessions.value.firstOrNull {
          it.key == key.sessionKey && (it.ownerAgentId ?: resolveAgentIdFromMainSessionKey(it.key)) == key.ownerAgentId
        }
    )?.modelSelectionLocked == true

  /** Keeps an unscoped chat bound to its verified agent only while the same gateway reconnects. */
  private fun effectiveDefaultAgentId(): String? {
    currentDefaultAgentId()?.trim()?.takeIf { it.isNotEmpty() }?.let { return it }
    val gatewayId = currentCacheScope()?.gatewayId ?: return null
    return lastVerifiedDefaultAgentId.takeIf { lastVerifiedDefaultAgentGatewayId == gatewayId }
  }

  private fun sessionSettingsKey(
    sessionKey: String,
    gatewayScope: ChatCacheScope? = currentCacheScope(),
    ownerAgentId: String? = resolveAgentIdForSessionKey(sessionKey),
  ): SessionSettingsKey =
    SessionSettingsKey(
      gatewayScope = gatewayScope,
      sessionKey = sessionKey,
      ownerAgentId = ownerAgentId,
    )

  private fun normalizeThinking(raw: String): String = raw.trim().lowercase(Locale.US).ifEmpty { "off" }
}

// Group mutations enumerate whole stores; far past any realistic session count.
private const val GROUP_MEMBER_FETCH_LIMIT = 10_000
private const val FULL_MESSAGE_TEXT_MAX_CHARS = 1_000_000

internal inline fun <T> runCatchingCancellable(block: () -> T): Result<T> =
  try {
    Result.success(block())
  } catch (err: CancellationException) {
    throw err
  } catch (err: Throwable) {
    Result.failure(err)
  }

private fun sessionRequestParams(
  sessionKey: String,
  agentId: String,
  configure: JsonObjectBuilder.() -> Unit = {},
): JsonObject =
  buildJsonObject {
    put("sessionKey", JsonPrimitive(sessionKey))
    put("agentId", JsonPrimitive(agentId))
    configure()
  }

private fun sessionListParams(
  ownerAgentId: String,
  limit: Int?,
  archived: Boolean = false,
  search: String? = null,
  offset: Int? = null,
): JsonObject =
  buildJsonObject {
    put("includeGlobal", JsonPrimitive(true))
    put("includeUnknown", JsonPrimitive(false))
    put("includeLastMessage", JsonPrimitive(true))
    put("agentId", JsonPrimitive(ownerAgentId))
    if (limit != null) put("limit", JsonPrimitive(limit))
    if (offset != null) put("offset", JsonPrimitive(offset))
    if (search != null) put("search", JsonPrimitive(search))
    if (archived) put("archived", JsonPrimitive(true))
  }

internal fun isCurrentHistoryLoad(
  requestedSessionKey: String,
  currentSessionKey: String,
  requestGeneration: Long,
  activeGeneration: Long,
): Boolean = requestedSessionKey == currentSessionKey && requestGeneration == activeGeneration

/**
 * Convert gateway chat content parts into Android UI content parts.
 */
internal fun parseChatMessageContent(el: JsonElement): ChatMessageContent? {
  val obj = el.asObjectOrNull() ?: return null
  val rawType = obj["type"].asStringOrNull() ?: "text"
  return when (val type = normalizeChatToolContentType(rawType) ?: rawType) {
    "text", "input_text", "output_text" -> {
      ChatMessageContent(
        type = "text",
        text = obj["text"].asStringOrNull() ?: obj["content"].asStringOrNull(),
      )
    }

    "image", "audio", "video" -> {
      parseChatMediaContent(obj, type)
    }

    "attachment", "file" -> {
      val attachment = obj["attachment"].asObjectOrNull() ?: obj
      val mimeType = attachment["mimeType"].asStringOrNull()
      val type =
        when {
          attachment["kind"].asStringOrNull() == "audio" || mimeType?.startsWith("audio/") == true -> "audio"
          attachment["kind"].asStringOrNull() == "video" || mimeType?.startsWith("video/") == true -> "video"
          attachment["kind"].asStringOrNull() == "document" || !attachment.containsKey("kind") -> "file"
          else -> return null
        }
      parseChatMediaContent(
        obj = attachment,
        type = type,
        fileName = attachment["fileName"].asStringOrNull() ?: (attachment["label"] ?: attachment["name"]).asStringOrNull(),
      )
    }

    "canvas" -> {
      val preview = obj["preview"].asObjectOrNull() ?: return null
      val sandbox = preview["sandbox"].asStringOrNull() ?: return null
      if (preview["kind"].asStringOrNull() != "canvas" ||
        preview["surface"].asStringOrNull() != "assistant_message" ||
        preview["render"].asStringOrNull() != "url" ||
        (sandbox != "scripts" && sandbox != "strict")
      ) {
        return null
      }
      val path = preview.nonBlankString("url") ?: return null
      if (!ChatWidgetUrlResolver.supportsTarget(path) && parseYouTubeVideo(path) == null) return null
      ChatMessageContent(
        type = "canvas",
        widget =
          ChatWidgetPreview(
            title = preview["title"].asStringOrNull(),
            path = path,
            preferredHeight = preview["preferredHeight"].asLongOrNull()?.coerceIn(160, 1200)?.toInt(),
            sandbox = sandbox,
          ),
      )
    }

    "toolCall", "toolResult" -> {
      parseToolActivityContent(obj, resultBlock = type == "toolResult")
    }

    "clawhub" -> {
      parsePluginRecommendation(obj)?.let { ChatMessageContent(type = "clawhub", pluginRecommendation = it) }
    }

    "template_plugin_install" -> {
      parsePluginInstallReceipt(obj)?.let { ChatMessageContent(type = rawType, pluginInstall = it) }
    }

    else -> {
      null
    }
  }
}

private val pluginCatalogIdPattern = Regex("ch_[A-Za-z0-9_-]{1,509}")

private fun parsePluginRecommendation(obj: JsonObject): ChatPluginRecommendation? {
  if (obj["kind"].asJsonStringOrNull() != "plugin") return null
  val id = obj["id"].asJsonStringOrNull()?.takeIf(pluginCatalogIdPattern::matches) ?: return null
  val name = obj["name"].asJsonStringOrNull()?.trim()?.takeIf { it.length in 1..120 } ?: return null
  return ChatPluginRecommendation(id = id, name = name, official = obj.boolean("official"), pluginId = obj.nonBlankString("pluginId"))
}

private fun parsePluginInstallReceipt(obj: JsonObject): ChatPluginInstallReceipt? {
  val status = obj["status"].asJsonStringOrNull()
  if (status != "installed" && status != "error") return null
  return ChatPluginInstallReceipt(
    pluginId = obj.nonBlankString("pluginId") ?: return null,
    name = obj.nonBlankString("displayName") ?: return null,
    installed = status == "installed",
    error = obj.nonBlankString("error"),
  )
}

private fun parseChatPluginResult(
  details: JsonElement?,
  toolCallId: String?,
  toolName: String,
): ChatPluginResult? {
  val view = details.asObjectOrNull()?.get("pluginView").asObjectOrNull() ?: return null
  if (view["type"].asJsonStringOrNull() != "plugin_view" || "payload" !in view) return null
  if (toolCallId == null || view["toolCallId"].asJsonStringOrNull() != toolCallId || view["toolName"].asJsonStringOrNull() != toolName) return null
  return ChatPluginResult(
    pluginId = view.nonBlankString("pluginId") ?: return null,
    summary = boundedToolText(view.nonBlankString("summary"), CHAT_TOOL_RESULT_MAX_CHARS) ?: return null,
  )
}

private fun parseChatAssistantPhase(obj: JsonObject): String? {
  if (!obj["openclawStreamFallback"]
      .asObjectOrNull()
      ?.get("itemId")
      .asJsonStringOrNull()
      .isNullOrBlank()
  ) {
    return "commentary"
  }
  val phases =
    obj["content"].asArrayOrNull().orEmpty().mapNotNull { element ->
      val block = element.asObjectOrNull() ?: return@mapNotNull null
      if (block["type"].asStringOrNull() !in setOf("text", "input_text", "output_text")) return@mapNotNull null
      val signature = block["textSignature"].asJsonStringOrNull() ?: return@mapNotNull null
      val metadata = runCatching { Json.parseToJsonElement(signature).asObjectOrNull() }.getOrNull()
      if (metadata?.get("v") != JsonPrimitive(1)) return@mapNotNull null
      val phase = metadata["phase"].asStringOrNull()?.takeIf { it == "commentary" || it == "final_answer" } ?: return@mapNotNull null
      phase to !block["text"].asStringOrNull().isNullOrBlank()
    }
  // Mixed-phase messages keep every explicit answer outside the work disclosure.
  if (phases.any { (phase, visible) -> phase == "final_answer" && visible }) return "final_answer"
  obj["phase"].asStringOrNull()?.takeIf { it == "commentary" || it == "final_answer" }?.let { return it }
  return phases.map { it.first }.distinct().singleOrNull()
}

// Match gateway-client user-turn ownership, including the persisted user suffix.
private fun normalizeChatRunId(value: JsonElement?): String? =
  value
    .asJsonStringOrNull()
    ?.trim()
    ?.removeSuffix(":user")
    ?.takeIf(String::isNotEmpty)

private const val CHAT_TOOL_DETAIL_MAX_CHARS = 600
private const val CHAT_TOOL_RESULT_MAX_CHARS = 2_000

private fun boundedToolText(
  value: String?,
  limit: Int,
): String? =
  value?.trim()?.takeIf(String::isNotEmpty)?.let { text ->
    if (text.length <= limit) text else text.take(limit).trimEnd() + "…"
  }

private fun toolResultText(element: JsonElement?): String? =
  when (element) {
    is JsonPrimitive -> {
      element.contentOrNull
    }

    is JsonArray -> {
      buildString {
        // Keep ordered text blocks, but never materialize an unbounded result projection.
        for (item in element) {
          val text = item.asObjectOrNull().nonBlankString("text") ?: continue
          if (isNotEmpty()) append('\n')
          append(text.take((CHAT_TOOL_RESULT_MAX_CHARS + 1 - length).coerceAtLeast(0)))
          if (length > CHAT_TOOL_RESULT_MAX_CHARS) break
        }
      }.takeIf(String::isNotEmpty)
    }

    is JsonObject -> {
      element["text"].asStringOrNull() ?: element["content"].asStringOrNull()
    }

    else -> {
      null
    }
  }

private fun toolDetail(args: JsonObject?): String? {
  if (args == null) return null
  val keys = listOf("command", "cmd", "path", "filePath", "file_path", "notebook_path", "query", "url", "target", "description")
  return keys.firstNotNullOfOrNull { key ->
    boundedToolText(args[key].asStringOrNull(), CHAT_TOOL_DETAIL_MAX_CHARS)?.let { "$key: $it" }
  }
}

private fun toolPresentationArguments(args: JsonObject?): JsonObject? {
  if (args == null) return null
  val projected =
    buildJsonObject {
      listOf("command", "cmd", "path", "filePath", "file_path", "notebook_path", "query", "url", "target", "description", "markdown").forEach { key ->
        boundedToolText(args[key].asStringOrNull(), CHAT_TOOL_DETAIL_MAX_CHARS)?.let { put(key, JsonPrimitive(it)) }
      }
      (args["plan"] as? JsonArray)?.let { plan ->
        put(
          "plan",
          buildJsonArray {
            plan.take(50).forEach { entry ->
              val step = entry.asObjectOrNull() ?: return@forEach
              val text = boundedToolText(step["step"].asStringOrNull(), CHAT_TOOL_DETAIL_MAX_CHARS) ?: return@forEach
              val status = step["status"].asStringOrNull()?.takeIf { it in setOf("pending", "in_progress", "completed") } ?: return@forEach
              add(
                buildJsonObject {
                  put("step", JsonPrimitive(text))
                  put("status", JsonPrimitive(status))
                },
              )
            }
          },
        )
      }
    }
  return projected.takeIf { it.isNotEmpty() }
}

private fun parseToolActivityContent(
  obj: JsonObject,
  resultBlock: Boolean,
  topLevel: Boolean = false,
): ChatMessageContent? {
  // Match the web transcript aliases. Result envelopes often carry toolName,
  // not name; losing it creates a spurious generic "Tool" row.
  val name =
    listOf("name", "toolName", "tool_name")
      .firstNotNullOfOrNull(obj::nonBlankString)
      .orEmpty()
  val id =
    listOf("toolCallId", "tool_call_id", "toolUseId", "tool_use_id", "callId").firstNotNullOfOrNull(obj::nonBlankString)
      ?: if (topLevel) null else obj.nonBlankString("id")
  if (name.isEmpty() && id == null) return null
  // Transcript envelopes carry their own identity and arguments, not tool block fields.
  val args = if (topLevel) null else (obj["arguments"] ?: obj["input"] ?: obj["args"]).asObjectOrNull()
  val displayCall = unwrapToolCallForDisplay(name, args)
  val result = if (resultBlock) boundedToolText(toolResultText(obj["content"] ?: obj["result"] ?: obj["text"]), CHAT_TOOL_RESULT_MAX_CHARS) else null
  val details = if (resultBlock) obj["details"].asObjectOrNull() else null
  return ChatMessageContent(
    type = if (resultBlock) "toolResult" else "toolCall",
    toolActivity =
      ChatToolActivity(
        toolCallId = id,
        name = displayCall.name.ifEmpty { "tool" },
        detail = toolDetail(displayCall.args),
        result = result,
        isError = isChatToolError(obj),
        arguments = toolPresentationArguments(displayCall.args),
        exitCode = listOfNotNull(obj.takeIf { resultBlock }, details).firstNotNullOfOrNull { (it["exitCode"] ?: it["exit_code"]).asLongOrNull() }?.toInt(),
        durationMs = details?.get("durationMs").asLongOrNull(),
        pluginResult = if (resultBlock && !isChatToolError(obj)) parseChatPluginResult(obj["details"], id, name) else null,
        browserTab = if (resultBlock && name == "browser" && !isChatToolError(obj)) parseChatBrowserTab(obj["details"]) else null,
        connectorSignIn = if (resultBlock) parseChatConnectorSignIn(obj["details"]) else null,
        nodePermission = if (resultBlock) parseChatNodePermission(obj["details"]) else null,
        reviews = parseChatCommandReviews(obj["details"].asObjectOrNull()),
        createdAutomationId = if (resultBlock && !isChatToolError(obj)) parseCreatedAutomationId(name, obj["details"]) else null,
        askedQuestions = if (isAskUserTool(displayCall.name)) parseAskedQuestions(displayCall.args) else emptyList(),
        questionOutcome = if (resultBlock && (name.isEmpty() || isAskUserTool(name))) parseQuestionOutcome(obj["content"] ?: obj["result"] ?: obj["text"]) else null,
      ),
  )
}

private fun parseChatMediaContent(
  obj: JsonObject,
  type: String,
  fileName: String? = obj["fileName"].asStringOrNull(),
): ChatMessageContent {
  val url = obj["url"].asStringOrNull()
  return ChatMessageContent(
    type = type,
    mimeType = obj["mimeType"].asStringOrNull(),
    fileName = fileName,
    artifactId =
      obj["artifactId"].asStringOrNull()
        ?: if (type == "image") managedImageArtifactId(url) else managedMediaArtifactId(url),
    url = url,
    openUrl = obj["openUrl"].asStringOrNull(),
    alt = obj["alt"].asStringOrNull(),
    width = obj["width"].asLongOrNull()?.toInt(),
    height = obj["height"].asLongOrNull()?.toInt(),
    sizeBytes = obj["sizeBytes"].asLongOrNull(),
    base64 = obj["content"].asStringOrNull()?.takeIf { type == "image" && it.isNotBlank() && it.length <= CHAT_IMAGE_MAX_BASE64_CHARS },
    durationMs = obj["durationMs"].asLongOrNull(),
    playback = obj["playback"].asStringOrNull()?.takeIf { it == "native" || it == "transcode" },
  )
}

internal fun managedImageArtifactId(rawUrl: String?): String? = managedMediaAttachmentId(rawUrl)?.let { "artifact_managed_image_$it" }

internal fun managedMediaArtifactId(rawUrl: String?): String? = managedMediaAttachmentId(rawUrl)?.let { "artifact_managed_media_$it" }

private fun managedMediaAttachmentId(rawUrl: String?): String? {
  val match =
    rawUrl
      ?.trim()
      ?.let(MANAGED_MEDIA_PATH_REGEX::matchEntire)
      ?: return null
  return runCatching { UUID.fromString(match.groupValues[1]).toString() }.getOrNull()
}

internal fun parseChatMessageContents(obj: JsonObject): List<ChatMessageContent> {
  val parsed =
    obj["content"].asArrayOrNull()?.mapNotNull(::parseChatMessageContent)
      ?: obj["content"].asStringOrNull()?.let { listOf(ChatMessageContent(type = "text", text = it)) }
      ?: obj["text"].asStringOrNull()?.let { listOf(ChatMessageContent(type = "text", text = it)) }
      ?: emptyList()
  val content = parsed + parseHistoryMediaImages(obj, parsed)
  val transcriptAudio = parseTranscriptAudioContents(obj)
  if (transcriptAudio.isEmpty()) return content
  val matched = BooleanArray(transcriptAudio.size)
  val mergedContent =
    content.map { part ->
      if (part.type != "audio") return@map part
      val index =
        transcriptAudio.indices.firstOrNull { !matched[it] && part.isSameAttachmentAs(transcriptAudio[it]) }
          ?: return@map part
      matched[index] = true
      val fact = transcriptAudio[index]
      part.copy(
        mimeType = part.mimeType ?: fact.mimeType,
        fileName = part.fileName ?: fact.fileName,
        sizeBytes = fact.sizeBytes ?: part.sizeBytes,
        durationMs = fact.durationMs ?: part.durationMs,
        transcribed = part.transcribed || fact.transcribed,
      )
    }
  return mergedContent +
    transcriptAudio.filterIndexed { index, audio ->
      !matched[index] && mergedContent.none { it.isSameAttachmentAs(audio) }
    }
}

/**
 * Text and other identity-less parts also carry null MIME and filename, so a bare audio fact
 * (`kind: "audio"` only) may stand in only for an existing audio part, never for the text.
 */
private fun ChatMessageContent.isSameAttachmentAs(audio: ChatMessageContent): Boolean {
  if (mimeType != audio.mimeType || fileName != audio.fileName) return false
  return type == "audio" || mimeType != null || fileName != null
}

internal fun parseChatMessageUsage(obj: JsonObject): ChatMessageUsage? {
  val usage = obj["usage"].asObjectOrNull() ?: return null

  fun read(vararg keys: String): Long? = keys.firstNotNullOfOrNull { key -> usage[key].asLongOrNull()?.takeIf { it >= 0L } }

  val parsed =
    ChatMessageUsage(
      // Only canonical input is non-cached; provider prompt aliases can include cache
      // whose split is absent from the display projection. Keep that input unknown.
      input = read("input"),
      output = read("output", "outputTokens", "output_tokens", "completionTokens", "completion_tokens"),
      cacheRead = read("cacheRead", "cache_read_input_tokens"),
      cacheWrite = read("cacheWrite", "cache_creation_input_tokens"),
    )
  return parsed.takeIf { listOf(it.input, it.output, it.cacheRead, it.cacheWrite).any { value -> value != null } }
}

internal fun parseChatMessageCost(obj: JsonObject): ChatMessageCost? {
  val direct = obj["cost"].asObjectOrNull()
  val nested = obj["usage"].asObjectOrNull()?.get("cost").asObjectOrNull()

  fun parse(cost: JsonObject?): ChatMessageCost? {
    fun read(key: String): Double? = cost?.get(key).asJsonNumberOrNull()?.takeIf { it.isFinite() && it >= 0.0 }

    val parsed =
      ChatMessageCost(
        input = read("input"),
        output = read("output"),
        cacheRead = read("cacheRead"),
        cacheWrite = read("cacheWrite"),
        total = read("total"),
      )
    return parsed.takeIf { listOf(it.input, it.output, it.cacheRead, it.cacheWrite, it.total).any { value -> value != null } }
  }

  return parse(direct) ?: parse(nested)
}

/**
 * When the Gateway rewrites a user turn (e.g. with a voice transcription) the photo can survive
 * only in `__openclaw.media`. Restore managed and canonical inbound images; inbound
 * references are loaded through the Gateway's authenticated assistant-media route.
 */
private fun parseHistoryMediaImages(
  obj: JsonObject,
  existing: List<ChatMessageContent>,
): List<ChatMessageContent> {
  val facts = obj["__openclaw"].asObjectOrNull()?.get("media").asArrayOrNull() ?: return emptyList()
  return facts.mapNotNull { element ->
    val fact = element.asObjectOrNull() ?: return@mapNotNull null
    val mimeType = fact["contentType"].asStringOrNull()
    val kind = fact["kind"].asStringOrNull() ?: mimeType?.substringBefore('/')
    if (kind != "image" || mimeType.equals("image/svg+xml", ignoreCase = true)) return@mapNotNull null
    val url = (fact["url"] ?: fact["path"]).asStringOrNull()?.trim()
    val artifactId = managedImageArtifactId(url)
    if (artifactId == null && !isInboundMediaSource(url)) return@mapNotNull null
    if (existing.any { it.type == "image" && ((artifactId != null && it.artifactId == artifactId) || (url != null && it.url == url)) }) {
      return@mapNotNull null
    }
    ChatMessageContent(
      type = "image",
      mimeType = mimeType,
      fileName = fact["fileName"].asStringOrNull(),
      artifactId = artifactId,
      url = url,
      width = fact["width"].asLongOrNull()?.toInt(),
      height = fact["height"].asLongOrNull()?.toInt(),
      sizeBytes = fact["sizeBytes"].asLongOrNull(),
    )
  }
}

/**
 * Merges legacy `MediaPaths`/`MediaTypes` audio rows with canonical `__openclaw.media` facts.
 * When both describe the same file, the canonical fact wins (it carries duration, size and
 * transcription provenance) and the legacy row only fills a missing MIME type, so one audio row
 * is emitted per voice note.
 */
private fun parseTranscriptAudioContents(obj: JsonObject): List<ChatMessageContent> {
  val legacy = parseLegacyTranscriptAudioContents(obj)
  val canonical = parseHistoryMediaAudio(obj)
  val matched = BooleanArray(canonical.size)
  val merged =
    legacy.map { row ->
      val index = canonical.indices.firstOrNull { !matched[it] && canonical[it].isSameAudioAs(row) } ?: return@map row
      matched[index] = true
      val fact = canonical[index]
      fact.copy(
        mimeType = fact.mimeType ?: row.mimeType,
        fileName = fact.fileName ?: row.fileName,
        transcribed = fact.transcribed || row.transcribed,
      )
    }
  return merged + canonical.filterIndexed { index, _ -> !matched[index] }
}

private fun ChatMessageContent.isSameAudioAs(other: ChatMessageContent): Boolean = fileName == other.fileName && (mimeType == null || other.mimeType == null || mimeType == other.mimeType)

private fun parseLegacyTranscriptAudioContents(obj: JsonObject): List<ChatMessageContent> {
  val paths =
    obj["MediaPaths"].asArrayOrNull()?.mapNotNull { it.asStringOrNull() }
      ?: obj["MediaPath"].asStringOrNull()?.let { listOf(it) }
      ?: return emptyList()
  val types =
    obj["MediaTypes"].asArrayOrNull()?.map { it.asStringOrNull().orEmpty() }
      ?: obj["MediaType"].asStringOrNull()?.let { listOf(it) }
      ?: emptyList()
  val transcribedIndexes =
    obj["MediaTranscribedIndexes"]
      .asArrayOrNull()
      ?.mapNotNull { it.asLongOrNull()?.toInt() }
      ?.toSet()
      .orEmpty()
  return paths.mapIndexedNotNull { index, path ->
    val mimeType = types.getOrNull(index)?.takeIf { it.startsWith("audio/") } ?: return@mapIndexedNotNull null
    ChatMessageContent(
      type = "audio",
      mimeType = mimeType,
      fileName = path.substringAfterLast('/').takeIf(String::isNotBlank),
      transcribed = index in transcribedIndexes,
    )
  }
}

/**
 * Canonical transcript rows keep a sent voice note only as a durable `__openclaw.media` fact
 * (kind, label, duration); restore the voice row from it so history refreshes keep it.
 * Playback of `media://inbound/...` stays with the inbound loader, so no URL is guessed here.
 */
private fun parseHistoryMediaAudio(obj: JsonObject): List<ChatMessageContent> {
  val facts = obj["__openclaw"].asObjectOrNull()?.get("media").asArrayOrNull() ?: return emptyList()
  return facts.mapNotNull { element ->
    val fact = element.asObjectOrNull() ?: return@mapNotNull null
    val mimeType = fact["contentType"].asStringOrNull() ?: fact["mimeType"].asStringOrNull()
    val kind = fact["kind"].asStringOrNull() ?: mimeType?.substringBefore('/')
    // An explicit `kind: "audio"` is enough; a MIME type, when present, must still be audio.
    if (kind != "audio" || (mimeType != null && !mimeType.startsWith("audio/"))) return@mapNotNull null
    ChatMessageContent(
      type = "audio",
      mimeType = mimeType,
      fileName =
        fact.nonBlankString("fileName")
          ?: fact["url"].asStringOrNull()?.substringAfterLast('/')?.takeIf(String::isNotBlank),
      sizeBytes = fact["sizeBytes"].asLongOrNull(),
      durationMs = fact["durationMs"].asLongOrNull(),
      transcribed = fact["transcribed"].asBooleanOrNull() == true,
    )
  }
}

private fun parseCreatedSessionKey(
  json: Json,
  sessionJson: String,
): String? {
  val root =
    runCatching { json.parseToJsonElement(sessionJson).asObjectOrNull() }.getOrNull()
      ?: return null

  return root.nonBlankString("key")
    ?: root.nonBlankString("sessionKey")
    ?: root["session"].asObjectOrNull()?.let { session ->
      session.nonBlankString("key") ?: session.nonBlankString("sessionKey")
    }
}

internal fun parseChatCommands(root: JsonObject?): List<ChatCommandEntry> {
  val commands = root?.get("commands").asArrayOrNull() ?: return emptyList()
  return commands.mapNotNull { item ->
    val obj = item.asObjectOrNull() ?: return@mapNotNull null
    val aliases =
      obj["textAliases"]
        .asArrayOrNull()
        ?.mapNotNull { alias -> alias.asStringOrNull()?.trim()?.takeIf { it.startsWith("/") && it.length > 1 } }
        ?.distinct()
        .orEmpty()
    val name =
      obj["name"]
        .asStringOrNull()
        ?.trim()
        ?.removePrefix("/")
        ?.takeIf { it.isNotEmpty() }
        ?: aliases.firstOrNull()?.removePrefix("/")
        ?: return@mapNotNull null
    ChatCommandEntry(
      name = name,
      description = obj["description"].asStringOrNull()?.trim().orEmpty(),
      category = obj.nonBlankString("category"),
      textAliases = aliases,
      acceptsArgs = obj["acceptsArgs"].asBooleanOrNull() ?: false,
      isSkill = obj["source"].asStringOrNull() == "skill",
    )
  }
}

/**
 * Keep Compose item identity stable across history refreshes by matching existing messages to incoming copies.
 */
internal fun reconcileMessageIds(
  previous: List<ChatMessage>,
  incoming: List<ChatMessage>,
): List<ChatMessage> {
  if (previous.isEmpty() || incoming.isEmpty()) return incoming

  val previousByEntry = previous.filter { it.entryId != null }.associateBy { it.entryId }
  val privateByRun = previous.filter { it.privateCommandRedactedContent != null && it.runId != null }.associateBy { it.runId }
  val messagesByKey = LinkedHashMap<String, ArrayDeque<ChatMessage>>()
  for (message in previous) {
    val key = messageIdentityKey(message) ?: continue
    messagesByKey.getOrPut(key) { ArrayDeque() }.addLast(message)
  }

  return incoming.map { message ->
    (
      previousByEntry[message.entryId] ?: privateByRun[message.runId]?.takeIf {
        message.role == "assistant" && message.phase != "commentary" && !message.isSyntheticDisplay
      }
    )?.let { canonical ->
      messageIdentityKey(canonical)?.let { messagesByKey[it]?.remove(canonical) }
      return@map adoptCanonicalChatMessage(canonical, message)
    }
    val key = messageIdentityKey(message) ?: return@map message
    val matches = messagesByKey[key]?.takeIf { it.isNotEmpty() } ?: return@map message
    val matchIndex =
      matches.indexOfFirst { previousMessage ->
        message.entryId == null || previousMessage.entryId == null || message.entryId == previousMessage.entryId
      }
    if (matchIndex < 0) return@map message
    val previousMessage = matches.removeAt(matchIndex)
    if (matches.isEmpty()) {
      messagesByKey.remove(key)
    }
    adoptCanonicalChatMessage(previousMessage, message)
  }
}

private fun adoptCanonicalChatMessage(
  previous: ChatMessage,
  incoming: ChatMessage,
): ChatMessage {
  val retainPrivate =
    previous.privateCommandRedactedContent != null && incoming.privateCommandRedactedContent == null &&
      (
        (incoming.entryId != null && incoming.entryId == previous.entryId) ||
          (
            incoming.role == "assistant" && incoming.phase != "commentary" && !incoming.isSyntheticDisplay &&
              incoming.runId != null && incoming.runId == previous.runId
          )
      )
  return incoming.copy(
    id = previous.id,
    content = if (retainPrivate) previous.content else preserveOptimisticAudioDuration(previous, incoming),
    privateCommandRedactedContent = if (retainPrivate) incoming.content else incoming.privateCommandRedactedContent,
  )
}

private fun preserveOptimisticAudioDuration(
  previous: ChatMessage,
  incoming: ChatMessage,
): List<ChatMessageContent> {
  val idempotencyKey = incoming.idempotencyKey?.trim().orEmpty()
  if (idempotencyKey.isEmpty() || idempotencyKey != previous.idempotencyKey?.trim()) return incoming.content

  val remainingAudio =
    previous.content
      .filter { it.mimeType?.startsWith("audio/") == true && it.durationMs != null }
      .toMutableList()
  if (remainingAudio.isEmpty()) return incoming.content

  return incoming.content.map { part ->
    if (part.durationMs != null || part.mimeType?.startsWith("audio/") != true) return@map part
    if (remainingAudio.isEmpty()) return@map part
    val exactIndex =
      remainingAudio.indexOfFirst {
        it.mimeType == part.mimeType && it.fileName == part.fileName
      }
    val match = remainingAudio.removeAt(if (exactIndex >= 0) exactIndex else 0)
    part.copy(durationMs = match.durationMs)
  }
}

internal fun mergeOptimisticMessages(
  incoming: List<ChatMessage>,
  optimistic: Collection<ChatMessage>,
): List<ChatMessage> {
  if (optimistic.isEmpty()) return incoming

  val missingOptimistic = retainUnmatchedOptimisticMessages(incoming = incoming, optimistic = optimistic)
  if (missingOptimistic.isEmpty()) return incoming

  val order = compareBy<ChatMessage> { it.timestampMs ?: Long.MAX_VALUE }.thenBy { it.id }
  val pending = missingOptimistic.sortedWith(order)
  return buildList(incoming.size + pending.size) {
    var next = 0
    for (message in incoming) {
      // The completion time of placed activity does not order neighbouring turns.
      if (message.displayPosition?.activity == null) {
        while (next < pending.size && order.compare(pending[next], message) < 0) add(pending[next++])
      }
      add(message)
    }
    for (index in next until pending.size) add(pending[index])
  }
}

internal fun retainUnmatchedOptimisticMessages(
  incoming: List<ChatMessage>,
  optimistic: Collection<ChatMessage>,
): List<ChatMessage> {
  if (optimistic.isEmpty()) return emptyList()

  val unmatchedIncoming = incoming.toMutableList()
  return optimistic.filter { message ->
    val matchIndex =
      unmatchedIncoming.indexOfFirst { incomingMessage ->
        incomingMessageConsumesOptimistic(incomingMessage, message)
      }
    if (matchIndex >= 0) unmatchedIncoming.removeAt(matchIndex)
    matchIndex < 0
  }
}

/**
 * Message identity used only for refresh reconciliation; it avoids exposing gateway ids as UI keys.
 */
internal fun messageIdentityKey(message: ChatMessage): String? {
  val idempotencyKey = message.idempotencyKey?.trim().orEmpty()
  if (idempotencyKey.isNotEmpty()) {
    return listOf(message.role.trim().lowercase(), idempotencyKey).joinToString(separator = "|")
  }
  val contentKey = messageContentIdentityKey(message) ?: return null
  val timestamp = message.timestampMs?.toString().orEmpty()
  return listOf(contentKey, timestamp).joinToString(separator = "|")
}

private fun incomingMessageConsumesOptimistic(
  incoming: ChatMessage,
  optimistic: ChatMessage,
): Boolean {
  val optimisticIdempotencyKey = optimistic.idempotencyKey?.trim().orEmpty()
  if (optimisticIdempotencyKey.isNotEmpty()) {
    return incoming.idempotencyKey?.trim() == optimisticIdempotencyKey
  }
  if (messageContentIdentityKey(incoming) != messageContentIdentityKey(optimistic)) return false
  val incomingTimestamp = incoming.timestampMs ?: return false
  val optimisticTimestamp = optimistic.timestampMs ?: return true
  return incomingTimestamp >= optimisticTimestamp
}

private fun messageContentIdentityKey(message: ChatMessage): String? {
  val role = message.role.trim().lowercase()
  if (role.isEmpty()) return null

  val contentFingerprint =
    message.content.joinToString(separator = "\u001E") { part ->
      listOf(
        part.type.trim().lowercase(),
        part.text?.trim().orEmpty(),
        part.mimeType
          ?.trim()
          ?.lowercase()
          .orEmpty(),
        part.fileName?.trim().orEmpty(),
        part.artifactId?.trim().orEmpty(),
        part.url?.trim().orEmpty(),
        part.openUrl?.trim().orEmpty(),
        part.base64
          ?.hashCode()
          ?.toString()
          .orEmpty(),
      ).joinToString(separator = "\u001F")
    }

  return listOf(role, contentFingerprint).joinToString(separator = "|")
}

private fun parseSessionEditorAttachments(value: JsonElement?): List<SessionEditorAttachment> =
  value.asArrayOrNull()?.mapNotNull { element ->
    val attachment = element.asObjectOrNull() ?: return@mapNotNull null
    val mimeType =
      attachment["mimeType"]
        .asStringOrNull()
        ?.trim()
        ?.takeIf { it.matches(Regex("[\\w.+-]+/[\\w.+-]+(?:;[^,\\r\\n]*)?")) }
        ?: return@mapNotNull null
    val data =
      attachment["data"]
        .asStringOrNull()
        ?.takeIf { it.isNotEmpty() && it.length.toLong() <= SESSION_EDITOR_MAX_BASE64_CHARS }
        ?: return@mapNotNull null
    val decoded =
      try {
        Base64.getDecoder().decode(data)
      } catch (_: IllegalArgumentException) {
        return@mapNotNull null
      }
    if (decoded.isEmpty() || decoded.size.toLong() > OUTBOX_MAX_COMMAND_ATTACHMENT_BYTES) return@mapNotNull null
    SessionEditorAttachment(mimeType = mimeType, data = data, fileName = attachment.nonBlankString("fileName"))
  } ?: emptyList()

private fun JsonElement?.asJsonNumberOrNull(): Double? =
  (this as? JsonPrimitive)
    ?.takeUnless(JsonPrimitive::isString)
    ?.content
    ?.toDoubleOrNull()

private fun JsonElement?.asPositiveJsonLongOrNull(): Long? =
  (this as? JsonPrimitive)
    ?.takeUnless(JsonPrimitive::isString)
    ?.asLongOrNull()
    ?.takeIf { it > 0L }

private fun parseChatDiffStat(element: JsonElement?): ChatDiffStat? {
  val value = element.asObjectOrNull() ?: return null

  fun count(key: String): Int? =
    value[key]
      .asLongOrNull()
      ?.takeIf { it in 0..Int.MAX_VALUE.toLong() }
      ?.toInt()

  return ChatDiffStat(
    added = count("added") ?: return null,
    removed = count("removed") ?: return null,
  )
}

internal fun resolvePreferredActiveRunId(
  localRunIds: Collection<String>,
  advertisedRunIds: List<String>,
): String? =
  advertisedRunIds.firstOrNull(localRunIds::contains)
    ?: localRunIds.firstOrNull()
    ?: advertisedRunIds.firstOrNull()

internal fun resolveSelectedActiveRunCount(
  localRunIds: Collection<String>,
  advertisedRunIds: Collection<String>,
  hasAdvertisedRun: Boolean,
): Int =
  maxOf(
    localRunIds.union(advertisedRunIds).size,
    if (hasAdvertisedRun) 1 else 0,
  )

private fun mergeChatSessionSettings(
  existing: ChatSessionEntry,
  settings: ChatSessionEntry,
  authoritativeSessionSettings: Boolean,
): ChatSessionEntry =
  existing.copy(
    modelProvider = settings.modelProvider ?: existing.modelProvider,
    model = settings.model ?: existing.model,
    modelSelectionLocked = settings.modelSelectionLocked ?: existing.modelSelectionLocked,
    agentRuntimeId = settings.agentRuntimeId ?: existing.agentRuntimeId,
    thinkingLevel = settings.thinkingLevel ?: existing.thinkingLevel,
    thinkingLevels = settings.thinkingLevels ?: existing.thinkingLevels,
    thinkingDefault = settings.thinkingDefault ?: existing.thinkingDefault,
    permissionMode =
      if (authoritativeSessionSettings || settings.hasPermissionModeMetadata) {
        settings.permissionMode
      } else {
        existing.permissionMode
      },
    hasPermissionModeMetadata =
      if (authoritativeSessionSettings) {
        settings.hasPermissionModeMetadata
      } else {
        existing.hasPermissionModeMetadata || settings.hasPermissionModeMetadata
      },
    permissionModePending =
      if (authoritativeSessionSettings) settings.permissionModePending else settings.permissionModePending ?: existing.permissionModePending,
    toolOverrides = if (authoritativeSessionSettings || settings.hasToolOverridesMetadata) settings.toolOverrides else existing.toolOverrides,
    hasToolOverridesMetadata =
      if (authoritativeSessionSettings) settings.hasToolOverridesMetadata else existing.hasToolOverridesMetadata || settings.hasToolOverridesMetadata,
    fastMode =
      if (authoritativeSessionSettings || settings.hasFastModeMetadata) settings.fastMode else existing.fastMode,
    effectiveFastMode =
      if (authoritativeSessionSettings || settings.hasEffectiveFastModeMetadata) {
        settings.effectiveFastMode
      } else {
        existing.effectiveFastMode
      },
    hasFastModeMetadata =
      if (authoritativeSessionSettings) settings.hasFastModeMetadata else existing.hasFastModeMetadata || settings.hasFastModeMetadata,
    hasEffectiveFastModeMetadata =
      if (authoritativeSessionSettings) {
        settings.hasEffectiveFastModeMetadata
      } else {
        existing.hasEffectiveFastModeMetadata || settings.hasEffectiveFastModeMetadata
      },
  )

private val ChatSessionEntry.isFiled: Boolean get() = sidebarParentKey != null || sidebarParentHidden == true

/**
 * The Gateway never ranks a filed chat as pinned, but its events leave out personal pins.
 * Without this, a pin from before the move would keep the chat under "Pinned".
 */
private fun effectivePin(
  pinned: Boolean?,
  sidebarParentKey: String?,
  sidebarParentHidden: Boolean?,
): Boolean? = if (sidebarParentKey != null || sidebarParentHidden == true) pinned?.let { false } else pinned

internal fun mergeChatSessionEntry(
  existing: ChatSessionEntry,
  next: ChatSessionEntry,
  preserveExistingContextUsageWithoutTotal: Boolean = false,
  replaceRunActivity: Boolean = false,
  authoritativeSessionSettings: Boolean = false,
  preserveSessionSettings: Boolean = false,
): ChatSessionEntry {
  val settings = if (preserveSessionSettings) existing else next
  val preserveExistingContextUsage = preserveExistingContextUsageWithoutTotal && next.totalTokens == null
  val authoritativeUsageReset =
    next.hasTotalTokensMetadata &&
      (next.totalTokens == null || next.totalTokens == 0L) &&
      !preserveExistingContextUsage
  val replaceSessionUsage = next.hasSessionUsageMetadata || authoritativeUsageReset
  val hasActiveRun = if (next.hasActiveRunMetadata) next.hasActiveRun else existing.hasActiveRun
  val activeRunIds =
    if (replaceRunActivity || next.hasActiveRunIdsMetadata) next.activeRunIds else existing.activeRunIds
  val observerDigest =
    reconcileSessionObserverDigest(
      existing = existing.observerDigest,
      next = next.observerDigest,
      hasNextProjection = next.hasObserverDigestMetadata,
      hasActiveRun = hasActiveRun,
      activeRunIds = activeRunIds,
      status = if (next.hasRunMetadata) next.status else existing.status,
    )
  // Full rows always have sidebarRoot and leave out a missing group and a missing or hidden parent.
  val sidebarParentKey = if (next.sidebarRoot != null) next.sidebarParentKey else existing.sidebarParentKey
  val sidebarParentHidden = next.sidebarParentHidden ?: existing.sidebarParentHidden
  return mergeChatSessionSettings(existing, settings, authoritativeSessionSettings).copy(
    // Partial events may omit identity; retain the last observed occurrence until
    // an authoritative event supplies the replacement session ID.
    sessionId = next.sessionId ?: existing.sessionId,
    updatedAtMs = next.updatedAtMs ?: existing.updatedAtMs,
    effectiveQueueMode = next.effectiveQueueMode ?: existing.effectiveQueueMode,
    ownerAgentId = next.ownerAgentId ?: existing.ownerAgentId,
    createdActorType = next.createdActorType ?: existing.createdActorType,
    createdVia = next.createdVia ?: existing.createdVia,
    subject = next.subject ?: existing.subject,
    classification = if (next.hasClassificationMetadata) next.classification else existing.classification,
    accountId = if (next.hasClassificationMetadata) next.accountId else existing.accountId,
    peerKind = if (next.hasClassificationMetadata) next.peerKind else existing.peerKind,
    isMain = if (next.hasClassificationMetadata) next.isMain else existing.isMain,
    isBackground = if (next.hasClassificationMetadata) next.isBackground else existing.isBackground,
    hasClassificationMetadata = existing.hasClassificationMetadata || next.hasClassificationMetadata,
    displayName = next.displayName ?: existing.displayName,
    label = next.label ?: existing.label,
    autoLabel = next.autoLabel ?: existing.autoLabel,
    category = if (next.sidebarRoot != null) next.category else next.category ?: existing.category,
    // Omitted metadata preserves the tint; explicit null from another client clears it.
    color = if (next.hasColorMetadata) next.color else existing.color,
    hasColorMetadata = existing.hasColorMetadata || next.hasColorMetadata,
    pinned = effectivePin(next.pinned ?: existing.pinned, sidebarParentKey, sidebarParentHidden),
    archived = next.archived ?: existing.archived,
    worktreeState = next.worktreeState ?: existing.worktreeState,
    sharingRole = if (next.hasSharingRoleMetadata) next.sharingRole else existing.sharingRole,
    placement = if (next.hasPlacementMetadata) next.placement else existing.placement,
    hasPlacementMetadata = existing.hasPlacementMetadata || next.hasPlacementMetadata,
    goal = if (next.hasGoalMetadata) next.goal else existing.goal,
    hasGoalMetadata = existing.hasGoalMetadata || next.hasGoalMetadata,
    visibility = if (next.hasVisibilityMetadata) next.visibility else existing.visibility,
    // The Gateway reports the role and the invitation together and leaves out an invitation that ended.
    invitedAccess = if (next.hasSharingRoleMetadata) next.invitedAccess else existing.invitedAccess,
    ownerName = next.ownerName ?: existing.ownerName,
    hasSharingRoleMetadata = existing.hasSharingRoleMetadata || next.hasSharingRoleMetadata,
    hasVisibilityMetadata = existing.hasVisibilityMetadata || next.hasVisibilityMetadata,
    unread = next.unread ?: existing.unread,
    createdAt = next.createdAt ?: existing.createdAt,
    lastReadAt = next.lastReadAt ?: existing.lastReadAt,
    markedUnreadAt =
      if (next.hasMarkedUnreadMetadata) next.markedUnreadAt else existing.markedUnreadAt,
    hasMarkedUnreadMetadata =
      existing.hasMarkedUnreadMetadata || next.hasMarkedUnreadMetadata,
    snoozedUntil = if (next.hasSnoozedUntilMetadata) next.snoozedUntil else existing.snoozedUntil,
    snoozeClockOffsetMs = if (next.hasSnoozedUntilMetadata) next.snoozeClockOffsetMs else existing.snoozeClockOffsetMs,
    snoozedAt = if (next.hasSnoozedAtMetadata) next.snoozedAt else existing.snoozedAt,
    hasSnoozedUntilMetadata = existing.hasSnoozedUntilMetadata || next.hasSnoozedUntilMetadata,
    hasSnoozedAtMetadata = existing.hasSnoozedAtMetadata || next.hasSnoozedAtMetadata,
    agentStatus = if (next.hasAgentStatusMetadata) next.agentStatus else existing.agentStatus,
    hasAgentStatusMetadata = existing.hasAgentStatusMetadata || next.hasAgentStatusMetadata,
    observerDigest = observerDigest,
    hasObserverDigestMetadata = existing.hasObserverDigestMetadata || next.hasObserverDigestMetadata,
    lastActivityAt = next.lastActivityAt ?: existing.lastActivityAt,
    // A reset keeps the key but starts another conversation, so its old preview must not survive.
    lastMessagePreview =
      next.lastMessagePreview
        ?: existing.lastMessagePreview.takeIf { next.sessionId == null || next.sessionId == existing.sessionId },
    inputTokens = if (replaceSessionUsage) next.inputTokens else existing.inputTokens,
    totalTokens =
      when {
        preserveExistingContextUsage -> existing.totalTokens
        next.hasContextUsageMetadata -> next.totalTokens
        else -> null
      },
    hasTotalTokensMetadata =
      when {
        preserveExistingContextUsage -> existing.hasTotalTokensMetadata
        else -> next.hasTotalTokensMetadata
      },
    totalTokensFresh =
      when {
        preserveExistingContextUsage -> existing.totalTokensFresh
        next.hasContextUsageMetadata -> next.totalTokensFresh
        else -> null
      },
    contextTokens =
      when {
        preserveExistingContextUsage -> next.contextTokens ?: existing.contextTokens
        next.hasContextUsageMetadata -> next.contextTokens
        else -> null
      },
    estimatedCostUsd =
      if (replaceSessionUsage) next.estimatedCostUsd else existing.estimatedCostUsd,
    hasContextUsageMetadata =
      when {
        preserveExistingContextUsage -> existing.hasContextUsageMetadata || next.contextTokens != null
        else -> next.hasContextUsageMetadata
      },
    hasActiveRun = hasActiveRun,
    activeRunIds = activeRunIds,
    hasActiveRunMetadata = existing.hasActiveRunMetadata || next.hasActiveRunMetadata,
    hasActiveRunIdsMetadata =
      if (replaceRunActivity) {
        next.hasActiveRunIdsMetadata
      } else {
        existing.hasActiveRunIdsMetadata || next.hasActiveRunIdsMetadata
      },
    parentSessionKey = next.parentSessionKey ?: existing.parentSessionKey,
    sidebarRoot = next.sidebarRoot ?: existing.sidebarRoot,
    sidebarParentKey = sidebarParentKey,
    sidebarParentHidden = sidebarParentHidden,
    worktreeId = if (next.hasWorktreeMetadata) next.worktreeId else existing.worktreeId,
    hasWorktreeMetadata = next.hasWorktreeMetadata || existing.hasWorktreeMetadata,
    device = if (next.hasDeviceMetadata) next.device else existing.device,
    hasDeviceMetadata = next.hasDeviceMetadata || existing.hasDeviceMetadata,
    spawnDepth = next.spawnDepth ?: existing.spawnDepth,
    forkedFromParent = next.forkedFromParent ?: existing.forkedFromParent,
    spawnedBy = next.spawnedBy ?: existing.spawnedBy,
    hasActiveSubagentRun = if (replaceRunActivity) next.hasActiveSubagentRun else next.hasActiveSubagentRun ?: existing.hasActiveSubagentRun,
    subagentRunState = if (replaceRunActivity) next.subagentRunState else next.subagentRunState ?: existing.subagentRunState,
    swarmGroupId = next.swarmGroupId ?: existing.swarmGroupId,
    swarmPhase = next.swarmPhase ?: existing.swarmPhase,
    swarmPhaseRank = next.swarmPhaseRank ?: existing.swarmPhaseRank,
    swarmLog = next.swarmLog ?: existing.swarmLog,
    status = if (next.hasRunMetadata) next.status else existing.status,
    lastRunId = if (next.hasRunMetadata) next.lastRunId else next.lastRunId ?: existing.lastRunId,
    lastRunError = if (next.hasRunMetadata) next.lastRunError else existing.lastRunError,
    startedAt = if (next.hasRunMetadata) next.startedAt else existing.startedAt,
    endedAt = if (next.hasRunMetadata) next.endedAt else existing.endedAt,
    runtimeMs = if (next.hasRunMetadata) next.runtimeMs else existing.runtimeMs,
    outputTokens =
      if (replaceSessionUsage) next.outputTokens else existing.outputTokens,
    hasSessionUsageMetadata =
      if (replaceSessionUsage) next.hasSessionUsageMetadata else existing.hasSessionUsageMetadata,
    hasRunMetadata = existing.hasRunMetadata || next.hasRunMetadata,
  )
}

internal fun applySessionObserverDigest(
  sessions: List<ChatSessionEntry>,
  digest: SessionObserverDigest,
  activeAgentId: String? = null,
): List<ChatSessionEntry> {
  val digestAgentId = normalizedObserverAgentId(digest.agentId)
  val selectedAgentId = normalizedObserverAgentId(activeAgentId)
  val scopedSessions =
    reconcileGlobalObserverDigestOwner(sessions, selectedAgentId, adoptOwnerless = false)
  if (
    digest.sessionKey == "global" &&
    (selectedAgentId == null || digestAgentId == null || selectedAgentId != digestAgentId)
  ) {
    return scopedSessions
  }
  val index = scopedSessions.indexOfFirst { it.key == digest.sessionKey }
  if (index < 0) return scopedSessions
  val session = scopedSessions[index]
  val runId = digest.runId?.trim()?.takeIf { it.isNotEmpty() } ?: return scopedSessions
  val isRunning = isSessionRunActive(session.hasActiveRun, session.status)
  val matchesActiveRun = session.activeRunIds.orEmpty().any { it.trim() == runId }
  if (!isRunning || !matchesActiveRun) return scopedSessions
  val previous = session.observerDigest
  if (previous?.runId == runId && !observerDigestIsNewer(digest, previous)) return scopedSessions
  return scopedSessions.toMutableList().also {
    it[index] = session.copy(observerDigest = digest, hasObserverDigestMetadata = true)
  }
}

internal fun reconcileGlobalObserverDigestOwner(
  sessions: List<ChatSessionEntry>,
  activeAgentId: String?,
  adoptOwnerless: Boolean = true,
): List<ChatSessionEntry> {
  // A missing owner is transient disconnect state, not a selection change.
  // Callers retain the last verified offline projection until hello supplies an owner.
  val selectedAgentId = normalizedObserverAgentId(activeAgentId) ?: return sessions
  val index = sessions.indexOfFirst { it.key == "global" }
  if (index < 0) return sessions
  val session = sessions[index]
  val digestAgentId = normalizedObserverAgentId(session.observerDigest?.agentId)
  if (digestAgentId == selectedAgentId) return sessions
  return sessions.toMutableList().also {
    it[index] =
      session.copy(
        observerDigest =
          if (digestAgentId == null && adoptOwnerless) {
            session.observerDigest?.copy(agentId = selectedAgentId)
          } else {
            null
          },
        hasObserverDigestMetadata = true,
      )
  }
}

internal fun reconcileSessionObserverProjectionOwner(
  session: ChatSessionEntry,
  ownerAgentId: String?,
): ChatSessionEntry {
  val digest = session.observerDigest
  if (session.key != "global" || digest == null) return session
  val owner =
    normalizedObserverAgentId(ownerAgentId)
      ?: return session.copy(observerDigest = null, hasObserverDigestMetadata = false)
  val digestOwner = normalizedObserverAgentId(digest.agentId)
  return when (digestOwner) {
    null -> session.copy(observerDigest = digest.copy(agentId = owner))
    owner -> session
    else -> session.copy(observerDigest = null, hasObserverDigestMetadata = false)
  }
}

private fun normalizedObserverAgentId(agentId: String?): String? = agentId?.trim()?.lowercase()?.takeIf(String::isNotEmpty)

private fun reconcileSessionObserverDigest(
  existing: SessionObserverDigest?,
  next: SessionObserverDigest?,
  hasNextProjection: Boolean,
  hasActiveRun: Boolean?,
  activeRunIds: List<String>?,
  status: String?,
): SessionObserverDigest? {
  val isRunning = isSessionRunActive(hasActiveRun, status)
  val activeIds = activeRunIds.orEmpty().mapNotNull { it.trim().takeIf(String::isNotEmpty) }.toSet()
  var resolved = existing
  if (isRunning && resolved?.runId?.trim()?.let(activeIds::contains) != true) {
    resolved = null
  }
  if (next != null) {
    val matchesActiveRun = !isRunning || next.runId?.trim()?.let(activeIds::contains) == true
    if (matchesActiveRun) {
      val previous = resolved
      resolved =
        if (previous != null && previous.runId == next.runId && !observerDigestIsNewer(next, previous)) {
          previous
        } else {
          next
        }
    }
  } else if (hasNextProjection) {
    resolved = null
  }
  return resolved
}

private fun observerDigestIsNewer(
  candidate: SessionObserverDigest,
  previous: SessionObserverDigest,
): Boolean =
  candidate.revision > previous.revision ||
    (candidate.revision == previous.revision && candidate.updatedAt > previous.updatedAt)

private fun ChatSessionEntry.carriesSessionSettings(): Boolean =
  modelProvider != null ||
    model != null ||
    modelSelectionLocked != null ||
    agentRuntimeId != null ||
    thinkingLevel != null ||
    thinkingLevels != null ||
    thinkingDefault != null ||
    hasPermissionModeMetadata ||
    permissionModePending != null ||
    hasToolOverridesMetadata ||
    hasFastModeMetadata ||
    hasEffectiveFastModeMetadata

private fun sameSessionSettings(
  previous: ChatSessionEntry,
  next: ChatSessionEntry,
): Boolean =
  previous.modelProvider == next.modelProvider &&
    previous.model == next.model &&
    (previous.modelSelectionLocked == true) == (next.modelSelectionLocked == true) &&
    previous.agentRuntimeId == next.agentRuntimeId &&
    previous.thinkingLevel == next.thinkingLevel &&
    previous.thinkingLevels == next.thinkingLevels &&
    previous.thinkingDefault == next.thinkingDefault &&
    previous.permissionMode == next.permissionMode &&
    (previous.permissionModePending == true) == (next.permissionModePending == true) &&
    previous.toolOverrides == next.toolOverrides &&
    previous.fastMode == next.fastMode &&
    previous.effectiveFastMode == next.effectiveFastMode

private fun providerQualifiedModelRef(
  model: String?,
  modelProvider: String?,
): String? {
  val normalizedModel = model?.trim()?.takeIf { it.isNotEmpty() } ?: return null
  val provider = modelProvider?.trim()?.takeIf { it.isNotEmpty() } ?: return normalizedModel
  return if (normalizedModel.startsWith("$provider/")) normalizedModel else "$provider/$normalizedModel"
}

internal data class SelectedTalkTarget(
  val gatewayId: String?,
  val callKey: String,
  val selectedKey: String,
) : java.io.Serializable
