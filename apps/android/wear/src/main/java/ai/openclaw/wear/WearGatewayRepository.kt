package ai.openclaw.wear

import ai.openclaw.wear.shared.WearProxyCapability
import ai.openclaw.wear.shared.WearRealtimeTalkCodec
import ai.openclaw.wear.shared.WearRealtimeTalkSnapshot
import ai.openclaw.wear.shared.WearReplyText
import ai.openclaw.wear.shared.WearReplyTextPage
import ai.openclaw.wear.shared.WearReplyTextStatus
import ai.openclaw.wear.shared.WearRpcMethod
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.io.Serializable
import java.util.UUID

internal data class WearProxyStatus(
  val connected: Boolean,
  val activeAgentId: String?,
  val activeSessionKey: String?,
  val selectedModelRef: String?,
  val capabilities: Set<WearProxyCapability>,
  val eventSequence: Long?,
  val phoneNodeId: String,
  val eventStreamId: String? = null,
  val failure: WearConversationFailure? = null,
  val gatewayRoute: String? = null,
)

internal enum class WearAgentPulseSwarmState {
  Active,
  Idle,
  Unavailable,
}

internal data class WearAgentPulsePhase(
  val queued: Int,
  val running: Int,
  val done: Int,
  val failed: Int,
  val hidden: Int,
)

internal data class WearAgentPulseSwarm(
  val state: WearAgentPulseSwarmState,
  val groups: Int? = null,
  val running: Int? = null,
  val done: Int? = null,
  val failed: Int? = null,
  val phases: List<WearAgentPulsePhase> = emptyList(),
  val morePhases: Boolean? = null,
)

internal enum class WearAgentPulseApprovalsState {
  Ready,
  Refreshing,
  Unavailable,
}

internal data class WearAgentPulseApprovals(
  val state: WearAgentPulseApprovalsState,
  val pending: Int? = null,
)

internal data class WearAgentPulseSnapshot(
  val swarm: WearAgentPulseSwarm,
  val approvals: WearAgentPulseApprovals,
  val eventSequence: Long?,
  val phoneNodeId: String,
  val eventStreamId: String? = null,
)

internal data class WearAgent(
  val id: String,
  val name: String,
  val emoji: String?,
  val selected: Boolean,
)

internal data class WearSession(
  val key: String,
  val title: String?,
  val updatedAt: Long?,
  val hasActiveRun: Boolean,
  val phoneNodeId: String,
  val agentId: String? = null,
  val modelRef: String? = null,
  val gatewayRoute: String? = null,
  val phoneAgentIdAtNotificationOpen: String? = null,
)

internal data class WearSessionList(
  val sessions: List<WearSession>,
  val eventSequence: Long?,
  val phoneNodeId: String,
  val eventStreamId: String? = null,
  val activeAgentId: String? = null,
  val selectedSessionValid: Boolean = false,
  val selectedSessionAgentId: String? = null,
  val hasMore: Boolean = false,
  val nextOffset: Int? = null,
  val gatewayRoute: String? = null,
  val activeSessionKey: String? = null,
  val hasActiveSessionKey: Boolean = false,
)

internal data class WearModel(
  val ref: String,
  val name: String,
)

internal data class WearModelList(
  val models: List<WearModel>,
  val eventSequence: Long?,
  val phoneNodeId: String,
  val eventStreamId: String? = null,
  val refreshFailed: Boolean = false,
)

internal data class WearModelSelection(
  val selectedModelRef: String,
  val eventSequence: Long?,
  val phoneNodeId: String,
  val eventStreamId: String? = null,
)

internal data class WearChatMessage(
  val id: String?,
  val role: String,
  val text: String,
  val timestamp: Long?,
  val idempotencyKey: String? = null,
  val entryId: String? = null,
  val textTruncated: Boolean? = null,
)

// These exact keys belong to terminal transcript writers. CLI keys can also
// identify yielded progress, so neither prefixes nor arbitrary suffixes prove completion.
internal fun WearChatMessage.replyOutcomeForRun(runId: String): WearReplyOutcome? {
  if (role != "assistant") return null
  return when (idempotencyKey) {
    runId, "$runId:settled-finalization-fallback" -> WearReplyOutcome.Final
    "$runId:assistant" -> WearReplyOutcome.Aborted
    "$runId:terminal-error" -> WearReplyOutcome.Error
    else -> null
  }
}

internal data class WearTranscript(
  val sessionKey: String,
  val messages: List<WearChatMessage>,
  val activeRunId: String?,
  val activeText: String?,
  val selectedModelRef: String?,
  val eventSequence: Long?,
  val phoneNodeId: String,
  val eventStreamId: String? = null,
  val completedRunId: String? = null,
  val abortedRunId: String? = null,
  val failedRunId: String? = null,
  val resolvedInputRunId: String? = null,
)

internal data class WearChatEvent(
  val sessionKey: String?,
  val runId: String?,
  val state: String?,
  val deltaText: String?,
  val replace: Boolean,
  val streamText: String?,
  val streamTextComplete: Boolean,
  val message: WearChatMessage?,
  val gatewayRoute: String? = null,
)

internal data class WearSendAttempt(
  val sessionKey: String,
  val message: String,
  val idempotencyKey: String,
  val phoneNodeId: String,
  val gatewayRoute: String? = null,
) : Serializable

internal class WearSendAttemptTracker(
  private val newId: () -> String = { UUID.randomUUID().toString() },
) {
  private var ambiguousAttempt: WearSendAttempt? = null
  private var latestAttempt: WearSendAttempt? = null
  var retryingUncertainDelivery = false
    private set

  fun begin(
    sessionKey: String,
    message: String,
    phoneNodeId: String,
    gatewayRoute: String? = null,
    restoredRetry: WearSendAttempt? = null,
  ): WearSendAttempt {
    if (restoredRetry != null) ambiguousAttempt = restoredRetry
    val retry = ambiguousAttempt?.takeIf { it.sessionKey == sessionKey && it.message == message && it.phoneNodeId == phoneNodeId && it.gatewayRoute == gatewayRoute }
    return own(retry?.copy() ?: WearSendAttempt(sessionKey, message, "wear-${newId()}", phoneNodeId, gatewayRoute))
  }

  fun retry(
    runId: String,
    sessionKey: String,
    message: String,
    phoneNodeId: String,
    gatewayRoute: String? = null,
  ): WearSendAttempt? =
    ambiguousAttempt
      ?.takeIf {
        it.idempotencyKey == runId && it.sessionKey == sessionKey && it.message == message && it.phoneNodeId == phoneNodeId && it.gatewayRoute == gatewayRoute
      }?.copy()
      ?.let(::own)

  private fun own(attempt: WearSendAttempt): WearSendAttempt {
    // Retries reuse the logical key, never the authority of an older invocation.
    retryingUncertainDelivery = ambiguousAttempt == attempt
    ambiguousAttempt = null
    latestAttempt = attempt
    return attempt
  }

  fun isCurrent(attempt: WearSendAttempt): Boolean = latestAttempt === attempt

  fun isAmbiguous(attempt: WearSendAttempt): Boolean = isCurrent(attempt) && ambiguousAttempt === attempt

  fun reset() {
    ambiguousAttempt = null
    latestAttempt = null
    retryingUncertainDelivery = false
  }

  fun retainForTarget(
    sessionKey: String?,
    phoneNodeId: String?,
    gatewayRoute: String?,
  ) {
    val current = latestAttempt ?: return
    if (current.sessionKey != sessionKey || current.phoneNodeId != phoneNodeId || current.gatewayRoute != gatewayRoute) reset()
  }

  fun markDisconnected(phoneNodeId: String?) {
    val current = latestAttempt ?: return
    if (phoneNodeId != null && current.phoneNodeId != phoneNodeId) {
      reset()
    } else {
      // Delivery is uncertain, but callbacks from the disconnected invocation are retired.
      restoreAmbiguous(current.copy())
    }
  }

  fun restoreAmbiguous(attempt: WearSendAttempt) {
    latestAttempt = attempt
    ambiguousAttempt = attempt
  }

  fun markAmbiguous(attempt: WearSendAttempt) {
    if (isCurrent(attempt)) ambiguousAttempt = attempt
  }

  fun markSucceeded(attempt: WearSendAttempt) {
    if (isCurrent(attempt)) reset()
  }

  fun retire(
    sessionKey: String,
    phoneNodeId: String,
    runId: String?,
  ): Boolean {
    val current = latestAttempt ?: return false
    if (current.sessionKey != sessionKey || current.phoneNodeId != phoneNodeId || current.idempotencyKey != runId) return false
    reset()
    return true
  }

  fun reconcileTerminalHistory(transcript: WearTranscript): Boolean {
    val current = latestAttempt ?: return false
    if (transcript.terminalFor(current.idempotencyKey) == null) return false
    return retire(transcript.sessionKey, transcript.phoneNodeId, current.idempotencyKey)
  }
}

// Validation and a missing captured Gateway reject this invocation before admission. Neither disproves an earlier uncertain send.
internal val WearProxyException.definitelyRejectedSend: Boolean
  get() = code == "invalid_request" || code == "INVALID_REQUEST" || code == "gateway_changed"

internal val WearProxyException.cancelledInput: Boolean
  get() = code == "chat-input-cancelled"

internal val WearProxyException.failedInput: Boolean
  get() = code == "chat-input-failed"

internal class WearGatewayRepository(
  private val requester: WearRpcRequester,
) {
  suspend fun status(expectedNodeId: String? = null): WearProxyStatus {
    val response = request(WearRpcMethod.ProxyStatus, expectedNodeId, requirePreferredNode = false)
    return response.toProxyStatus("proxy.status")
  }

  suspend fun agentPulse(
    expectedNodeId: String,
    capabilities: Set<WearProxyCapability>,
    selectedSessionKey: String? = null,
  ): WearAgentPulseSnapshot {
    capabilities.require(WearProxyCapability.AgentPulse)
    val response =
      request(WearRpcMethod.AgentPulse, expectedNodeId) {
        selectedSessionKey?.takeIf(String::isNotBlank)?.let { put("sessionKey", it) }
      }
    val result = response.payload.asObject("agent.pulse")
    return WearAgentPulseSnapshot(
      swarm = parseAgentPulseSwarm(result["swarm"]),
      approvals = parseAgentPulseApprovals(result["approvals"]),
      eventStreamId = response.eventStreamId,
      eventSequence = response.eventSequence,
      phoneNodeId = response.sourceNodeId,
    )
  }

  suspend fun agents(
    expectedNodeId: String,
    capabilities: Set<WearProxyCapability>,
  ): List<WearAgent> {
    capabilities.require(WearProxyCapability.AgentControls)
    val response = request(WearRpcMethod.AgentsList, expectedNodeId)
    val result = response.payload.asObject("agents.list")
    return (result["agents"] as? JsonArray).orEmpty().mapNotNull(::parseAgent)
  }

  suspend fun selectAgent(
    agentId: String,
    phoneNodeId: String,
    capabilities: Set<WearProxyCapability>,
  ) {
    capabilities.require(WearProxyCapability.AgentControls)
    request(WearRpcMethod.AgentsSelect, phoneNodeId) { put("agentId", agentId) }
  }

  suspend fun models(
    expectedNodeId: String,
    capabilities: Set<WearProxyCapability>,
    sessionKey: String,
    selectedModelRef: String? = null,
    query: String? = null,
  ): WearModelList {
    capabilities.require(WearProxyCapability.ModelControls)
    capabilities.require(WearProxyCapability.SessionScopedModelCatalog)
    val response =
      request(WearRpcMethod.ModelsList, expectedNodeId) {
        put("sessionKey", sessionKey)
        selectedModelRef?.let { put("selectedModelRef", it) }
        if (WearProxyCapability.ModelCatalogSearch in capabilities) {
          query?.takeIf(String::isNotBlank)?.let { put("query", it) }
        }
      }
    val result = response.payload.asObject("models.list")
    return WearModelList(
      models =
        (result["models"] as? JsonArray)
          .orEmpty()
          .mapNotNull(::parseModel),
      refreshFailed = result.boolean("refreshFailed") ?: false,
      eventStreamId = response.eventStreamId,
      eventSequence = response.eventSequence,
      phoneNodeId = response.sourceNodeId,
    )
  }

  suspend fun selectModel(
    sessionKey: String,
    modelRef: String,
    phoneNodeId: String,
    capabilities: Set<WearProxyCapability>,
  ): WearModelSelection {
    capabilities.require(WearProxyCapability.ModelControls)
    val response =
      request(WearRpcMethod.ModelsSelect, phoneNodeId) {
        put("sessionKey", sessionKey)
        put("modelRef", modelRef)
      }
    val selectedModelRef =
      response.payload
        .asObject("models.select")
        .string("selectedModelRef")
        ?: throw WearProxyException("invalid_response", "models.select returned invalid data")
    return WearModelSelection(
      selectedModelRef = selectedModelRef,
      eventStreamId = response.eventStreamId,
      eventSequence = response.eventSequence,
      phoneNodeId = response.sourceNodeId,
    )
  }

  suspend fun setGatewayEnabled(
    enabled: Boolean,
    phoneNodeId: String,
    capabilities: Set<WearProxyCapability>,
  ): WearProxyStatus {
    capabilities.require(WearProxyCapability.GatewayControls)
    val method = if (enabled) WearRpcMethod.GatewayConnect else WearRpcMethod.GatewayDisconnect
    val response = request(method, phoneNodeId)
    return response.toProxyStatus(if (enabled) "gateway.connect" else "gateway.disconnect")
  }

  suspend fun sessions(
    expectedNodeId: String? = null,
    selectedSession: WearSession? = null,
    fromNotification: Boolean = false,
    expectedGatewayRoute: String? = null,
    capabilities: Set<WearProxyCapability> = emptySet(),
    limit: Int = 30,
    offset: Int? = null,
    search: String? = null,
  ): WearSessionList {
    val lookup =
      selectedSession?.takeIf {
        WearProxyCapability.ScopedSessionSelectionLookup in capabilities &&
          expectedGatewayRoute != null && it.gatewayRoute == expectedGatewayRoute && it.phoneNodeId == expectedNodeId
      }
    val response =
      request(WearRpcMethod.SessionsList, expectedNodeId, requirePreferredNode = false) {
        put("limit", limit)
        if (WearProxyCapability.SessionSearchPagination in capabilities) {
          offset?.let { put("offset", it) }
          search?.takeIf(String::isNotBlank)?.let { put("search", it) }
        }
        if (lookup != null) {
          put("selectedSessionKey", lookup.key)
          put("gatewayRoute", lookup.gatewayRoute)
          if (fromNotification && WearProxyCapability.NotificationSessionSelectionLookup in capabilities) put("notification", true)
        }
      }
    val result = response.payload.asObject("sessions.list")
    val gatewayRoute = result.string("gatewayRoute")
    return WearSessionList(
      gatewayRoute = gatewayRoute,
      sessions =
        (result["sessions"] as? JsonArray)
          .orEmpty()
          .mapNotNull { parseSession(it, response.sourceNodeId, gatewayRoute) },
      eventStreamId = response.eventStreamId,
      eventSequence = response.eventSequence,
      phoneNodeId = response.sourceNodeId,
      activeAgentId = result.string("activeAgentId"),
      selectedSessionValid = lookup != null && lookup.gatewayRoute == gatewayRoute && result.boolean("selectedSessionValid") == true,
      selectedSessionAgentId = result.string("selectedSessionAgentId"),
      hasActiveSessionKey = "activeSessionKey" in result,
      activeSessionKey =
        result.string("activeSessionKey").takeIf {
          WearProxyCapability.ScopedSessionSelectionLookup in capabilities &&
            expectedGatewayRoute != null && expectedGatewayRoute == gatewayRoute && response.sourceNodeId == expectedNodeId
        },
      hasMore = result.boolean("hasMore") ?: false,
      nextOffset = result.long("nextOffset")?.toInt(),
    )
  }

  suspend fun replyText(
    target: WearReplyTarget,
    offset: Int,
    revision: String?,
  ): WearReplyTextPage {
    val response =
      request(WearRpcMethod.ReplyText, target.phoneNodeId) {
        put("source", if (target.attemptId == null) "chat" else "talk")
        put("sessionKey", target.sessionKey)
        target.agentId?.let { put("agentId", it) }
        put("entryId", target.entryId)
        target.attemptId?.let { put("attemptId", it) }
        put("offset", offset)
        revision?.let { put("revision", it) }
      }
    if (response.sourceNodeId != target.phoneNodeId) return WearReplyTextPage(WearReplyTextStatus.Changed)
    val page = WearReplyText.decode(response.payload)
    val nextOffset = page.nextOffset
    if (page.status == WearReplyTextStatus.Ready &&
      (
        page.offset != offset || page.text.length > WearReplyText.PAGE_LENGTH || page.revision.isNullOrBlank() ||
          (revision != null && page.revision != revision) || page.totalLength !in offset..WearReplyText.MAX_TEXT_LENGTH ||
          page.offset + page.text.length > page.totalLength ||
          (nextOffset != null && (nextOffset != offset + page.text.length || nextOffset <= offset || nextOffset >= page.totalLength)) ||
          (page.nextOffset == null && offset + page.text.length != page.totalLength)
      )
    ) {
      return WearReplyTextPage(WearReplyTextStatus.Failed)
    }
    return page
  }

  suspend fun history(
    sessionKey: String,
    expectedNodeId: String,
    gatewayRoute: String? = null,
    inputRunId: String? = null,
  ): WearTranscript {
    val response =
      request(WearRpcMethod.ChatHistory, expectedNodeId, requirePreferredNode = false) {
        gatewayRoute?.let { put("gatewayRoute", it) }
        put("sessionKey", sessionKey)
        put("limit", 20)
        put("maxChars", 2_000)
        inputRunId?.let { put("inputRunId", it) }
      }
    val result = response.payload.asObject("chat.history")
    val inFlight = result["inFlightRun"] as? JsonObject
    return WearTranscript(
      sessionKey = result.string("sessionKey") ?: sessionKey,
      messages = (result["messages"] as? JsonArray).orEmpty().mapNotNull(::parseChatMessage),
      activeRunId = inFlight?.string("runId"),
      activeText = inFlight?.string("text"),
      completedRunId = result.string("completedRunId"),
      abortedRunId = result.string("abortedRunId"),
      failedRunId = result.string("failedRunId"),
      resolvedInputRunId = result.string("resolvedInputRunId"),
      selectedModelRef = result.string("selectedModelRef"),
      eventStreamId = response.eventStreamId,
      eventSequence = response.eventSequence,
      phoneNodeId = response.sourceNodeId,
    )
  }

  suspend fun send(attempt: WearSendAttempt): WearReplyOutcome? {
    val response =
      request(WearRpcMethod.ChatSend, attempt.phoneNodeId) {
        attempt.gatewayRoute?.let { put("gatewayRoute", it) }
        put("sessionKey", attempt.sessionKey)
        put("message", attempt.message)
        put("idempotencyKey", attempt.idempotencyKey)
      }
    val ack = response.payload as? JsonObject ?: return null
    // Phone projectAck forwards the stop result as {aborted: false/true}; it
    // omits Gateway ok/runIds. Missing runId alone (including legacy {}) is not proof.
    val matchesRun = ack.string("runId") == attempt.idempotencyKey
    return when {
      matchesRun && ack.string("status") == "ok" -> WearReplyOutcome.Final
      matchesRun && ack.string("status") == "timeout" -> WearReplyOutcome.Aborted
      "runId" !in ack && "status" !in ack && ack.boolean("aborted") != null -> WearReplyOutcome.Canceled
      else -> null
    }
  }

  suspend fun abort(
    sessionKey: String,
    runId: String?,
    phoneNodeId: String,
  ): Boolean {
    val response =
      request(WearRpcMethod.ChatAbort, phoneNodeId) {
        put("sessionKey", sessionKey)
        runId?.let { put("runId", it) }
      }
    return response.payload.asObject("chat.abort").boolean("aborted") == true
  }

  suspend fun startRealtimeTalk(
    session: WearSession,
    attemptId: String,
    language: String?,
    capabilities: Set<WearProxyCapability>,
  ): WearRealtimeTalkSnapshot {
    val response =
      request(WearRpcMethod.TalkStart, session.phoneNodeId) {
        put("sessionKey", session.key)
        put("attemptId", attemptId)
        language?.let { put("language", it) }
        if (WearProxyCapability.AttemptScopedRealtimeAudio in capabilities) put("attemptScopedAudio", true)
        if (WearProxyCapability.GatewayScopedTalkStart in capabilities) {
          put("gatewayRoute", session.gatewayRoute ?: throw WearProxyException("gateway_changed", "Missing chat Gateway"))
        }
      }
    return WearRealtimeTalkCodec.decode(response.payload)
  }

  suspend fun stopRealtimeTalk(
    phoneNodeId: String,
    attemptId: String,
  ): WearRealtimeTalkSnapshot {
    val response =
      request(WearRpcMethod.TalkStop, phoneNodeId) { put("attemptId", attemptId) }
    return WearRealtimeTalkCodec.decode(response.payload)
  }

  private suspend fun request(
    method: WearRpcMethod,
    phoneNodeId: String?,
    requirePreferredNode: Boolean = true,
    params: JsonObjectBuilder.() -> Unit = {},
  ): WearRpcResult = requester.request(method, buildJsonObject(params), phoneNodeId, requirePreferredNode)
}

private fun WearRpcResult.toProxyStatus(method: String): WearProxyStatus {
  val result = payload.asObject(method)
  return WearProxyStatus(
    connected = result.boolean("connected") ?: false,
    gatewayRoute = result.string("gatewayRoute"),
    failure = wearConversationFailureForConnection(result),
    activeAgentId = result.string("activeAgentId"),
    activeSessionKey = result.string("activeSessionKey"),
    selectedModelRef = result.string("selectedModelRef"),
    capabilities = result.proxyCapabilities(),
    eventStreamId = eventStreamId,
    eventSequence = eventSequence,
    phoneNodeId = sourceNodeId,
  )
}

internal fun parseWearChatEvent(payload: JsonElement?): WearChatEvent? {
  val source = payload as? JsonObject ?: return null
  return WearChatEvent(
    sessionKey = source.string("sessionKey"),
    runId = source.string("runId"),
    state = source.string("state"),
    deltaText = source.string("deltaText"),
    replace = source.boolean("replace") ?: false,
    streamText = source.string("streamText"),
    streamTextComplete = source.boolean("streamTextComplete") ?: false,
    message = parseChatMessage(source["message"]),
    gatewayRoute = source.string("gatewayRoute"),
  )
}

private fun parseAgentPulseSwarm(element: JsonElement?): WearAgentPulseSwarm {
  val source = element as? JsonObject ?: invalidAgentPulse()
  val state =
    when (source.string("state")) {
      "active" -> WearAgentPulseSwarmState.Active
      "idle" -> WearAgentPulseSwarmState.Idle
      "unavailable" -> WearAgentPulseSwarmState.Unavailable
      else -> invalidAgentPulse()
    }
  if (state == WearAgentPulseSwarmState.Unavailable) return WearAgentPulseSwarm(state)
  if (source.string("scope") != "selected-session") invalidAgentPulse()
  if (state == WearAgentPulseSwarmState.Idle) return WearAgentPulseSwarm(state)
  val phases = source["phases"] as? JsonArray ?: invalidAgentPulse()
  if (phases.size > MAX_AGENT_PULSE_PHASES) invalidAgentPulse()
  return WearAgentPulseSwarm(
    state = state,
    groups = source.nonNegativeInt("groups"),
    running = source.nonNegativeInt("running"),
    done = source.nonNegativeInt("done"),
    failed = source.nonNegativeInt("failed"),
    phases = phases.map(::parseAgentPulsePhase),
    morePhases = source.requiredBoolean("morePhases"),
  )
}

private fun parseAgentPulsePhase(element: JsonElement): WearAgentPulsePhase {
  val source = element as? JsonObject ?: invalidAgentPulse()
  return WearAgentPulsePhase(
    queued = source.nonNegativeInt("queued"),
    running = source.nonNegativeInt("running"),
    done = source.nonNegativeInt("done"),
    failed = source.nonNegativeInt("failed"),
    hidden = source.nonNegativeInt("hidden"),
  )
}

private fun parseAgentPulseApprovals(element: JsonElement?): WearAgentPulseApprovals {
  val source = element as? JsonObject ?: invalidAgentPulse()
  val state =
    when (source.string("state")) {
      "ready" -> WearAgentPulseApprovalsState.Ready
      "refreshing" -> WearAgentPulseApprovalsState.Refreshing
      "unavailable" -> WearAgentPulseApprovalsState.Unavailable
      else -> invalidAgentPulse()
    }
  return WearAgentPulseApprovals(
    state = state,
    pending = if (state == WearAgentPulseApprovalsState.Ready) source.nonNegativeInt("pending") else null,
  )
}

private fun JsonObject.nonNegativeInt(name: String): Int {
  val value = (this[name] as? JsonPrimitive)?.takeUnless(JsonPrimitive::isString)?.intOrNull
  return value?.takeIf { it >= 0 } ?: invalidAgentPulse()
}

private fun JsonObject.requiredBoolean(name: String): Boolean = boolean(name) ?: invalidAgentPulse()

private fun invalidAgentPulse(): Nothing = throw WearProxyException("invalid_response", "agent.pulse returned invalid data")

private const val MAX_AGENT_PULSE_PHASES = 8

private fun parseSession(
  element: JsonElement,
  phoneNodeId: String,
  gatewayRoute: String?,
): WearSession? {
  val source = element as? JsonObject ?: return null
  val key = source.string("key") ?: return null
  val title =
    source.string("displayName")
      ?: source.string("label")
      ?: key.substringAfterLast(':').ifBlank { "Session" }
  return WearSession(
    key = key,
    title = title,
    updatedAt = source.long("updatedAt") ?: source.long("lastActivityAt"),
    hasActiveRun = source.boolean("hasActiveRun") ?: false,
    phoneNodeId = phoneNodeId,
    agentId = source.string("agentId"),
    modelRef = source.string("modelRef"),
    gatewayRoute = gatewayRoute,
  )
}

private fun parseModel(element: JsonElement): WearModel? {
  val source = element as? JsonObject ?: return null
  val ref = source.string("ref") ?: return null
  return WearModel(
    ref = ref,
    name = source.string("name") ?: ref,
  )
}

private fun parseAgent(element: JsonElement): WearAgent? {
  val source = element as? JsonObject ?: return null
  val id = source.string("id") ?: return null
  return WearAgent(
    id = id,
    name = source.string("name") ?: id,
    emoji = source.string("emoji"),
    selected = source.boolean("selected") ?: false,
  )
}

internal fun parseChatMessage(element: JsonElement?): WearChatMessage? {
  val source = element as? JsonObject ?: return null
  val role = source.string("role") ?: return null
  val text = contentText(source["content"])
  if (text.isBlank()) return null
  return WearChatMessage(
    id = source.string("id"),
    role = role,
    text = text,
    timestamp = source.long("timestamp"),
    idempotencyKey = source.string("idempotencyKey"),
    entryId = source.string("entryId"),
    textTruncated = source.boolean("textTruncated"),
  )
}

private fun contentText(element: JsonElement?): String =
  when (element) {
    is JsonPrimitive -> {
      element.contentOrNull.orEmpty()
    }

    is JsonArray -> {
      element
        .mapNotNull { part ->
          when (part) {
            is JsonPrimitive -> part.contentOrNull
            is JsonObject -> part.string("text")
            else -> null
          }
        }.filter { it.isNotBlank() }
        .joinToString("\n")
    }

    else -> {
      ""
    }
  }

private fun JsonElement.asObject(method: String): JsonObject = this as? JsonObject ?: throw WearProxyException("invalid_response", "$method returned invalid data")

internal fun JsonObject?.string(name: String): String? = (this?.get(name) as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

internal fun JsonObject?.boolean(name: String): Boolean? = (this?.get(name) as? JsonPrimitive)?.takeUnless { it.isString }?.booleanOrNull

private fun JsonObject.long(name: String): Long? = (this[name] as? JsonPrimitive)?.takeUnless { it.isString }?.longOrNull

private fun JsonObject.proxyCapabilities(): Set<WearProxyCapability> =
  (this["capabilities"] as? JsonArray)
    .orEmpty()
    .mapNotNull { element ->
      (element as? JsonPrimitive)
        ?.takeIf(JsonPrimitive::isString)
        ?.contentOrNull
        ?.let(WearProxyCapability::fromWireValue)
    }.toSet()

private fun Set<WearProxyCapability>.require(capability: WearProxyCapability) {
  if (capability !in this) {
    // Old phones omit capability negotiation. Fail before sending an RPC they
    // cannot decode so the paired app remains usable during staggered updates.
    throw WearProxyException("unsupported_peer", "Update OpenClaw on the paired phone")
  }
}
