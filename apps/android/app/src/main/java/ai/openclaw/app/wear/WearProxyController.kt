package ai.openclaw.app.wear

import ai.openclaw.app.GatewayAgentSummary
import ai.openclaw.app.asArrayOrNull
import ai.openclaw.app.parseGatewayModelCatalog
import ai.openclaw.app.providerQualifiedRef
import ai.openclaw.app.resolveAgentIdFromMainSessionKey
import ai.openclaw.app.takeCodePoints
import ai.openclaw.app.takeUtf8Bytes
import ai.openclaw.wear.shared.WearMessage
import ai.openclaw.wear.shared.WearProxyCapability
import ai.openclaw.wear.shared.WearRealtimeTalkCodec
import ai.openclaw.wear.shared.WearRealtimeTalkSnapshot
import ai.openclaw.wear.shared.WearRealtimeTalkStatus
import ai.openclaw.wear.shared.WearReplyText
import ai.openclaw.wear.shared.WearReplyTextPage
import ai.openclaw.wear.shared.WearReplyTextStatus
import ai.openclaw.wear.shared.WearRpcError
import ai.openclaw.wear.shared.WearRpcMethod
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.util.Locale
import kotlin.time.TimeSource

internal class WearProxyGatewayException(
  val code: String,
  override val message: String,
) : IllegalStateException(message)

internal class WearProxyController(
  private val requestGateway: suspend (method: String, params: JsonObject, sendRoute: String?) -> JsonElement,
  private val isGatewayConnected: () -> Boolean,
  private val gatewayStatusText: () -> String,
  private val gatewayRoute: String? = null,
  private val gatewayProblemCode: () -> String? = { null },
  private val hasOperatorAdminScope: () -> Boolean = { false },
  private val supportsSessionModelCatalog: () -> Boolean = { false },
  private val activeAgentId: () -> String? = { null },
  private val activeSessionKey: () -> String? = { null },
  private val activeReplySessionKey: () -> String? = activeSessionKey,
  private val isProvisionalReplySession: (String) -> Boolean = { false },
  private val selectedModelRef: () -> String? = { null },
  private val agents: () -> List<GatewayAgentSummary> = { emptyList() },
  private val selectGatewayAgent: suspend (agentId: String) -> Boolean = { false },
  private val selectSessionModel: suspend (sessionKey: String, modelRef: String) -> Boolean = { _, _ -> false },
  private val connectGateway: suspend () -> Unit = {},
  private val disconnectGateway: suspend () -> Unit = {},
  private val loadAgentPulse: suspend (sessionKey: String?) -> JsonObject = {
    throw WearProxyGatewayException("unavailable", "Agent Pulse is unavailable")
  },
  private val startRealtimeTalk:
    suspend (nodeId: String, sessionKey: String, attemptId: String, language: String?, attemptScopedAudio: Boolean) -> WearRealtimeTalkSnapshot? = { _, _, _, _, _ -> null },
  private val readChatReply: suspend (String, String, String, Int, String?) -> WearReplyTextPage = { _, _, _, _, _ -> WearReplyTextPage(WearReplyTextStatus.Unsupported) },
  private val readTalkReply: (String, String, String, String, Int, String?) -> WearReplyTextPage = { _, _, _, _, _, _ -> WearReplyTextPage(WearReplyTextStatus.Unavailable) },
  private val stopRealtimeTalk: suspend (nodeId: String, attemptId: String) -> WearRealtimeTalkSnapshot? = { _, _ -> null },
) {
  suspend fun handle(
    request: WearMessage.Request,
    sourceNodeId: String = "",
  ): WearMessage.Response =
    try {
      val result =
        when (request.method) {
          WearRpcMethod.ProxyStatus -> proxyStatus(request.params)
          WearRpcMethod.AgentPulse -> agentPulse(request.params)
          WearRpcMethod.SessionsList -> listSessions(request.params)
          WearRpcMethod.AgentsList -> listAgents(request.params)
          WearRpcMethod.AgentsSelect -> selectAgent(request.params)
          WearRpcMethod.ModelsList -> listModels(request.params)
          WearRpcMethod.ModelsSelect -> selectModel(request.params)
          WearRpcMethod.GatewayConnect -> setGatewayEnabled(request.params, enabled = true)
          WearRpcMethod.GatewayDisconnect -> setGatewayEnabled(request.params, enabled = false)
          WearRpcMethod.ReplyText -> replyText(sourceNodeId, request.params)
          WearRpcMethod.ChatHistory -> chatHistory(request.params)
          WearRpcMethod.ChatSend -> sendChat(request.params)
          WearRpcMethod.ChatAbort -> abortChat(request.params)
          WearRpcMethod.TalkStart -> talkStart(sourceNodeId, request.params)
          WearRpcMethod.TalkStop -> talkStop(sourceNodeId, request.params)
        }
      WearMessage.Response(requestId = request.requestId, ok = true, result = result)
    } catch (err: WearProxyInvalidRequest) {
      failure(request.requestId, code = "invalid_request", message = err.message ?: "Invalid Wear request")
    } catch (err: WearProxyGatewayException) {
      failure(request.requestId, code = err.code, message = err.message)
    } catch (err: CancellationException) {
      throw err
    } catch (_: Throwable) {
      failure(request.requestId, code = "unavailable", message = "Phone gateway request failed")
    }

  private suspend fun replyText(
    sourceNodeId: String,
    params: JsonObject,
  ): JsonElement {
    if (sourceNodeId.isBlank()) throw WearProxyInvalidRequest("Missing Watch node")
    params.requireOnly("source", "sessionKey", "agentId", "entryId", "attemptId", "offset", "revision")
    val source = params.stringParam("source", 8)
    val session = params.stringParam("sessionKey", MAX_SESSION_KEY_CHARS)
    val entry = params.stringParam("entryId", 512)
    val offset = params.intParam("offset", 0, 0..WearReplyText.MAX_TEXT_LENGTH)
    val revision = params.optionalStringParam("revision", 64)
    val page =
      when (source) {
        "chat" -> readChatReply(session, params.stringParam("agentId", MAX_AGENT_ID_CHARS), entry, offset, revision)
        "talk" -> readTalkReply(sourceNodeId, session, params.stringParam("attemptId", MAX_ATTEMPT_ID_CHARS), entry, offset, revision)
        else -> throw WearProxyInvalidRequest("Invalid reply source")
      }
    return WearReplyText.encode(page)
  }

  private suspend fun agentPulse(params: JsonObject): JsonObject {
    params.requireOnly("sessionKey")
    val sessionKey = params.optionalStringParam("sessionKey", MAX_SESSION_KEY_CHARS)
    return loadAgentPulse(sessionKey)
  }

  private suspend fun talkStart(
    sourceNodeId: String,
    params: JsonObject,
  ): JsonElement {
    if (sourceNodeId.isBlank()) throw WearProxyInvalidRequest("Missing Watch node")
    params.requireOnly("sessionKey", "attemptId", "language", "attemptScopedAudio", "gatewayRoute")
    if (!isGatewayConnected() || (gatewayRoute == null && "gatewayRoute" in params)) {
      throw WearProxyGatewayException("gateway_offline", "No connected Gateway")
    }
    requireCurrentGateway(params)
    val sessionKey = params.stringParam("sessionKey", MAX_SESSION_KEY_CHARS)
    val attemptId = params.stringParam("attemptId", MAX_ATTEMPT_ID_CHARS)
    val language =
      params
        .optionalStringParam("language", 2)
        ?.lowercase(Locale.ROOT)
        ?.takeIf { value -> value.length == 2 && value.all { it in 'a'..'z' } }
        ?: if ("language" in params) throw WearProxyInvalidRequest("Invalid language") else null
    val attemptScopedAudio = params.optionalBooleanParam("attemptScopedAudio") ?: false
    val snapshot = startRealtimeTalk(sourceNodeId, sessionKey, attemptId, language, attemptScopedAudio)
    currentCoroutineContext().ensureActive()
    if (snapshot == null || snapshot.status == WearRealtimeTalkStatus.ERROR) {
      throw WearProxyGatewayException("rejected", "Real-Time Talk is unavailable")
    }
    return WearRealtimeTalkCodec.encode(snapshot)
  }

  private suspend fun talkStop(
    sourceNodeId: String,
    params: JsonObject,
  ): JsonElement {
    if (sourceNodeId.isBlank()) throw WearProxyInvalidRequest("Missing Watch node")
    params.requireOnly("attemptId")
    val attemptId = params.stringParam("attemptId", MAX_ATTEMPT_ID_CHARS)
    val snapshot =
      stopRealtimeTalk(sourceNodeId, attemptId)
        ?: throw WearProxyGatewayException("action_rejected", "Real-Time Talk belongs to another Watch")
    return WearRealtimeTalkCodec.encode(snapshot)
  }

  private fun proxyStatus(params: JsonObject): JsonObject {
    params.requireOnly()
    val connected = isGatewayConnected()
    val status = gatewayStatusText()
    return buildJsonObject {
      put("connected", connected)
      gatewayRoute?.let { put("gatewayRoute", it) }
      put("status", status.takeCodePoints(MAX_STATUS_CHARS))
      if (!connected) put("failure", wearConnectionFailure(gatewayProblemCode(), status).wireValue)
      put(
        "capabilities",
        buildJsonArray {
          WearProxyCapability.entries
            .filter { capability ->
              when (capability) {
                WearProxyCapability.SessionScopedModelCatalog,
                WearProxyCapability.ModelControls,
                WearProxyCapability.ModelCatalogSearch,
                -> hasOperatorAdminScope() && supportsSessionModelCatalog()

                // Only a captured connection can keep the roster and the lookup on one Gateway.
                WearProxyCapability.ScopedSessionSelectionLookup,
                WearProxyCapability.NotificationSessionSelectionLookup,
                -> gatewayRoute != null

                WearProxyCapability.SessionSelectionLookup -> false

                WearProxyCapability.ReplyText,
                WearProxyCapability.ChatHistoryInputReceipt,
                WearProxyCapability.AgentControls,
                WearProxyCapability.GatewayControls,
                WearProxyCapability.SessionSearchPagination,
                WearProxyCapability.AgentPulse,
                WearProxyCapability.AttemptScopedRealtimeAudio,
                WearProxyCapability.GatewayScopedTalkStart,
                -> true
              }
            }.forEach { capability -> add(JsonPrimitive(capability.wireValue)) }
        },
      )
      activeAgentId()?.takeIf(String::isNotBlank)?.let { put("activeAgentId", it.takeCodePoints(MAX_AGENT_ID_CHARS)) }
      activeSessionKey()?.takeIf(String::isNotBlank)?.let { put("activeSessionKey", it.takeCodePoints(MAX_SESSION_KEY_CHARS)) }
      canonicalModelRef(selectedModelRef())?.let { put("selectedModelRef", it) }
    }
  }

  private fun listAgents(params: JsonObject): JsonObject {
    params.requireOnly()
    val selected = activeAgentId()
    val availableAgents =
      agents().mapNotNull { agent ->
        agent.id
          .trim()
          .takeIf(String::isNotEmpty)
          ?.let { id -> id to agent }
      }
    val boundedAgents = availableAgents.take(MAX_AGENT_COUNT).toMutableList()
    availableAgents
      .firstOrNull { (id) -> id == selected }
      ?.takeIf { selectedAgent -> boundedAgents.none { (id) -> id == selectedAgent.first } }
      ?.let { selectedAgent ->
        boundedAgents[boundedAgents.lastIndex] = selectedAgent
      }
    return buildJsonObject {
      put(
        "agents",
        JsonArray(
          boundedAgents.map { (id, agent) ->
            buildJsonObject {
              put("id", id.takeCodePoints(MAX_AGENT_ID_CHARS))
              agent.name?.takeIf(String::isNotBlank)?.let { put("name", it.takeCodePoints(MAX_AGENT_NAME_CHARS)) }
              agent.emoji?.takeIf(String::isNotBlank)?.let { put("emoji", it.takeCodePoints(MAX_AGENT_EMOJI_CHARS)) }
              put("selected", id == selected)
            }
          },
        ),
      )
    }
  }

  private suspend fun selectAgent(params: JsonObject): JsonObject {
    params.requireOnly("agentId")
    val agentId = params.stringParam("agentId", MAX_AGENT_ID_CHARS)
    if (!selectGatewayAgent(agentId)) {
      throw WearProxyGatewayException("not_found", "Agent is no longer available")
    }
    return buildJsonObject { put("activeAgentId", agentId) }
  }

  private suspend fun listModels(params: JsonObject): JsonObject {
    params.requireOnly("sessionKey", "selectedModelRef", "query")
    // Shipped protocol-v1 Watches omit the session; both forms use the same catalog owner.
    val sessionKey =
      params.optionalStringParam("sessionKey", MAX_SESSION_KEY_CHARS)
        ?: activeSessionKey()?.takeIf(String::isNotBlank)
        ?: throw WearProxyInvalidRequest("Missing sessionKey")
    val query = params.optionalStringParam("query", MAX_SEARCH_QUERY_CHARS)?.trim().orEmpty()
    val selected =
      canonicalModelRef(params.optionalStringParam("selectedModelRef", MAX_MODEL_REF_CHARS))
    if (!supportsSessionModelCatalog()) {
      throw WearProxyGatewayException("unsupported_peer", "Update the Gateway to choose models for this chat")
    }
    val catalog =
      parseGatewayModelCatalog(
        requestObject("models.list") {
          put("sessionKey", sessionKey)
          put("view", "configured")
          put("includeDetails", true)
        },
      )
    val availableModels =
      catalog.models
        .filter { it.manualSelectionAllowed != false && it.available != false }
        .mapNotNull { model -> canonicalModelRef(model.providerQualifiedRef())?.let { ref -> ref to model } }
        .distinctBy { (ref) -> ref }
    val matchingModels =
      availableModels.filter { (ref, model) ->
        query.isBlank() || model.name.contains(query, ignoreCase = true) || ref.contains(query, ignoreCase = true)
      }
    // Queries match the full catalog before the bounded transport response.
    // Blank requests keep the selected model centered in the compact Watch list.
    // Centering keeps both directions reachable without exceeding the message cap.
    val selectedIndex = availableModels.indexOfFirst { (ref) -> ref == selected }
    val boundedModels =
      if (query.isNotBlank()) {
        matchingModels.take(MAX_MODEL_COUNT)
      } else if (availableModels.size <= MAX_MODEL_COUNT || selectedIndex < 0) {
        availableModels.take(MAX_MODEL_COUNT)
      } else {
        val start =
          (selectedIndex - MAX_MODEL_COUNT / 2)
            .coerceIn(0, availableModels.size - MAX_MODEL_COUNT)
        availableModels.subList(start, start + MAX_MODEL_COUNT)
      }
    return buildJsonObject {
      put("refreshFailed", catalog.refreshFailed)
      put(
        "models",
        JsonArray(
          boundedModels.map { (ref, model) ->
            buildJsonObject {
              put("ref", ref)
              put("name", model.name.takeCodePoints(MAX_MODEL_NAME_CHARS))
            }
          },
        ),
      )
    }
  }

  private suspend fun selectModel(params: JsonObject): JsonObject {
    params.requireOnly("sessionKey", "modelRef")
    val sessionKey = params.stringParam("sessionKey", MAX_SESSION_KEY_CHARS)
    val modelRef =
      canonicalModelRef(params.stringParam("modelRef", MAX_MODEL_REF_CHARS))
        ?: throw WearProxyInvalidRequest("Invalid modelRef")
    if (!selectSessionModel(sessionKey, modelRef)) {
      throw WearProxyGatewayException("action_rejected", "Model could not be changed")
    }
    return buildJsonObject {
      put("sessionKey", sessionKey)
      put("selectedModelRef", modelRef)
    }
  }

  private fun canonicalModelRef(value: String?): String? =
    value
      ?.trim()
      ?.takeIf { ref -> ref.isNotEmpty() && ref.codePointCount() <= MAX_MODEL_REF_CHARS }

  private suspend fun setGatewayEnabled(
    params: JsonObject,
    enabled: Boolean,
  ): JsonObject {
    params.requireOnly()
    if (enabled) connectGateway() else disconnectGateway()
    return proxyStatus(buildJsonObject {})
  }

  private suspend fun listSessions(params: JsonObject): JsonObject {
    val started = TimeSource.Monotonic.markNow()
    params.requireOnly("limit", "offset", "search", "selectedSessionKey", "gatewayRoute", "notification")
    val fromNotification = params.optionalBooleanParam("notification") == true
    val limit = params.intParam("limit", default = DEFAULT_SESSION_LIMIT, range = 1..MAX_SESSION_LIMIT)
    val offset = params.optionalIntParam("offset", range = 0..MAX_SESSION_OFFSET)
    val search = params.optionalStringParam("search", MAX_SEARCH_QUERY_CHARS)?.trim()?.takeIf(String::isNotEmpty)
    // The key may be resolved only on its originating connection. Unqualified callers get the roster.
    val expectedRoute = params.optionalStringParam("gatewayRoute", 64)
    val selectedSessionKey =
      params
        .optionalStringParam("selectedSessionKey", MAX_SESSION_KEY_CHARS)
        ?.takeIf { expectedRoute != null && expectedRoute == gatewayRoute }
    val agentId = activeAgentId()?.trim()?.takeIf(String::isNotEmpty)
    val includePhoneSession = search == null && offset == null && gatewayRoute != null
    val phoneSessionKey =
      activeReplySessionKey()?.takeIf { key ->
        includePhoneSession && agentId != null && resolveAgentIdFromMainSessionKey(key) == agentId
      }
    val gatewayResult =
      requestObject("sessions.list") {
        put("limit", limit)
        offset?.let { put("offset", it) }
        search?.let { put("search", it) }
        put("includeGlobal", false)
        put("includeUnknown", false)
        agentId?.let { put("agentId", it.takeCodePoints(MAX_AGENT_ID_CHARS)) }
      }
    val sessions =
      gatewayResult["sessions"]
        .asArrayOrNull()
        ?.mapNotNull { projectSession(it, agentId) }
        .orEmpty()
    val selectedAgentId =
      resolveAgentIdFromMainSessionKey(selectedSessionKey)?.takeIf { fromNotification || it == agentId }
    val selectedLookupKey =
      selectedSessionKey?.takeIf { key -> selectedAgentId != null && sessions.none { session -> session.stringOrNull("key") == key } }
    val describedSessions =
      listOfNotNull(selectedLookupKey, phoneSessionKey)
        .distinct()
        .filter { key -> sessions.none { session -> session.stringOrNull("key") == key } }
        .associateWith { key ->
          suspend fun describe() =
            runCatching {
              val lookupResult =
                requestObject("sessions.describe", sendRoute = gatewayRoute) {
                  put("key", key)
                  put("agentId", checkNotNull(resolveAgentIdFromMainSessionKey(key)).takeCodePoints(MAX_AGENT_ID_CHARS))
                }
              when (val session = lookupResult["session"]) {
                is JsonObject -> session
                JsonNull -> null
                else -> error("sessions.describe returned no session")
              }
            }.onFailure { if (it is CancellationException || key == selectedLookupKey) throw it }
          if (key == selectedLookupKey) {
            describe()
          } else {
            withTimeoutOrNull(8_000L - started.elapsedNow().inWholeMilliseconds) { describe() }
          }
        }
    val selectedSession = selectedSessionKey?.let { describedSessions[it]?.getOrNull() }?.takeIf { it.stringOrNull("key") == selectedSessionKey }
    val selectedSessionValid = selectedSession?.get("archived").booleanPrimitiveOrNull() == false
    val phoneReplyKey =
      phoneSessionKey
        ?.let { key ->
          if (sessions.any { it.stringOrNull("key") == key }) {
            key
          } else {
            describedSessions[key]?.takeIf { it.isSuccess }?.let { lookup ->
              val session = lookup.getOrNull()
              if (session == null) {
                key.takeIf(isProvisionalReplySession)
              } else {
                val returnedKey = session.stringOrNull("key")
                val returnedAgent = resolveAgentIdFromMainSessionKey(returnedKey) ?: session.stringOrNull("agentId")
                key.takeIf { returnedKey != null && session["archived"].booleanPrimitiveOrNull() == false && (returnedAgent == null || returnedAgent == agentId) }
              }
            }
          }
        }?.takeIf { it == activeReplySessionKey() && agentId == activeAgentId()?.trim() }
    return buildJsonObject {
      put("sessions", JsonArray(sessions))
      if (includePhoneSession) put("activeSessionKey", phoneReplyKey)
      gatewayRoute?.let { put("gatewayRoute", it) }
      agentId?.let { put("activeAgentId", it.takeCodePoints(MAX_AGENT_ID_CHARS)) }
      if (selectedSessionKey != null) put("selectedSessionValid", selectedSessionValid)
      if (selectedSessionValid) put("selectedSessionAgentId", selectedAgentId)
      gatewayResult["nextOffset"].longPrimitiveOrNull()?.let { put("nextOffset", it) }
      gatewayResult["hasMore"].booleanPrimitiveOrNull()?.let { put("hasMore", it) }
      gatewayResult["totalCount"].longPrimitiveOrNull()?.let { put("totalCount", it) }
    }
  }

  private fun requireCurrentGateway(params: JsonObject) {
    val expected = params.optionalStringParam("gatewayRoute", 64)
    if (expected != null && expected != gatewayRoute) throw WearProxyGatewayException("gateway_changed", "Chat is on another Gateway")
  }

  private suspend fun chatHistory(params: JsonObject): JsonObject {
    params.requireOnly("sessionKey", "limit", "maxChars", "offset", "gatewayRoute", "inputRunId")
    requireCurrentGateway(params)
    val sessionKey = params.stringParam("sessionKey", MAX_SESSION_KEY_CHARS)
    val limit = params.intParam("limit", default = DEFAULT_HISTORY_LIMIT, range = 1..MAX_HISTORY_LIMIT)
    val maxChars = params.intParam("maxChars", default = DEFAULT_HISTORY_CHARS, range = 1..MAX_HISTORY_CHARS)
    val offset = params.optionalIntParam("offset", range = 0..MAX_HISTORY_OFFSET)
    val inputRunId = params.optionalStringParam("inputRunId", MAX_RUN_ID_CHARS)
    val result =
      requestObject("chat.history") {
        put("sessionKey", sessionKey)
        put("limit", limit)
        put("maxChars", maxChars)
        offset?.let { put("offset", it) }
        inputRunId?.let { put("inputRunIds", JsonArray(listOf(JsonPrimitive(it)))) }
      }
    return projectHistory(result, inputRunId)
  }

  private suspend fun sendChat(params: JsonObject): JsonObject {
    params.requireOnly("sessionKey", "message", "idempotencyKey", "gatewayRoute")
    val result =
      requestObject("chat.send", sendRoute = params.optionalStringParam("gatewayRoute", 64)) {
        put("sessionKey", params.stringParam("sessionKey", MAX_SESSION_KEY_CHARS))
        put("message", params.stringParam("message", MAX_MESSAGE_CHARS))
        put("idempotencyKey", params.stringParam("idempotencyKey", MAX_IDEMPOTENCY_KEY_CHARS))
        put("deliver", false)
      }
    return projectAck(result)
  }

  private suspend fun abortChat(params: JsonObject): JsonObject {
    params.requireOnly("sessionKey", "runId")
    val result =
      requestObject("chat.abort") {
        put("sessionKey", params.stringParam("sessionKey", MAX_SESSION_KEY_CHARS))
        params.optionalStringParam("runId", MAX_RUN_ID_CHARS)?.let { put("runId", it) }
      }
    return projectAck(result)
  }

  private suspend fun requestObject(
    method: String,
    sendRoute: String? = null,
    params: JsonObjectBuilder.() -> Unit,
  ): JsonObject = requestGateway(method, buildJsonObject(params), sendRoute).asObject(method)

  private fun failure(
    requestId: String,
    code: String,
    message: String,
  ): WearMessage.Response =
    WearMessage.Response(
      requestId = requestId,
      ok = false,
      error = WearRpcError(code = code.takeCodePoints(MAX_ERROR_CODE_CHARS), message = message.takeCodePoints(MAX_ERROR_MESSAGE_CHARS)),
    )

  private companion object {
    const val DEFAULT_SESSION_LIMIT = 20
    const val MAX_SESSION_LIMIT = 50
    const val MAX_SESSION_OFFSET = 100_000
    const val MAX_SEARCH_QUERY_CHARS = 200
    const val DEFAULT_HISTORY_LIMIT = 20
    const val MAX_HISTORY_LIMIT = 20
    const val DEFAULT_HISTORY_CHARS = 2_000
    const val MAX_HISTORY_CHARS = 2_000
    const val MAX_HISTORY_OFFSET = 100_000
    const val MAX_ATTEMPT_ID_CHARS = 128
    const val MAX_MESSAGE_CHARS = 4_000
    const val MAX_STATUS_CHARS = 200
    const val MAX_AGENT_COUNT = 32
    const val MAX_AGENT_ID_CHARS = 200
    const val MAX_AGENT_NAME_CHARS = 200
    const val MAX_AGENT_EMOJI_CHARS = 32
    const val MAX_MODEL_COUNT = 50
    const val MAX_MODEL_REF_CHARS = 200
    const val MAX_MODEL_NAME_CHARS = 200
    const val MAX_ERROR_CODE_CHARS = 64
  }
}

internal fun projectWearChatEvent(payload: JsonElement): JsonObject? {
  val source = payload as? JsonObject ?: return null
  return buildJsonObject {
    copyString(source, "runId", MAX_RUN_ID_CHARS)
    copyString(source, "sessionKey", MAX_SESSION_KEY_CHARS)
    copyString(source, "agentId", MAX_SESSION_KEY_CHARS)
    copyLong(source, "seq")
    copyString(source, "state", 32)
    copyString(source, "deltaText", MAX_EVENT_TEXT_CHARS)
    copyBoolean(source, "replace")
    copyString(source, "errorMessage", MAX_ERROR_MESSAGE_CHARS)
    copyString(source, "stopReason", 100)
    projectMessage(source["message"])?.let { message ->
      val anonymousFinal =
        source.stringOrNull("state") == "final" && message.stringOrNull("role") == "assistant" &&
          message["id"] == null && message["entryId"] == null && message["idempotencyKey"] == null
      // Anonymous final timestamps describe broadcast time, not the stored reply.
      // History owns its canonical timestamp; retaining this clock duplicates the reply on Wear.
      put("message", if (anonymousFinal) JsonObject(message - "timestamp") else message)
    }
  }
}

internal fun wearStreamMessageText(message: JsonElement?): String? {
  val source = message as? JsonObject ?: return null
  if (source.stringOrNull("role") == null) return null
  // Empty canonical content is a replacement, not an absent message/delta.
  return when (source["content"]) {
    is JsonPrimitive, is JsonArray -> wearReplyText(source)
    else -> null
  }
}

private fun projectHistory(
  source: JsonObject,
  inputRunId: String?,
): JsonObject =
  buildJsonObject {
    copyString(source, "sessionKey", MAX_SESSION_KEY_CHARS)
    copyString(source, "sessionId", MAX_SESSION_KEY_CHARS)
    val messages = source["messages"].asArrayOrNull()?.mapNotNull(::projectMessage).orEmpty()
    put("messages", JsonArray(messages))
    copyLong(source, "offset")
    copyLong(source, "nextOffset")
    copyLong(source, "totalMessages")
    copyBoolean(source, "hasMore")
    if (
      inputRunId != null &&
      source["inputReceipts"].asArrayOrNull().orEmpty().any { element ->
        val receipt = element as? JsonObject ?: return@any false
        receipt.stringOrNull("runId") == inputRunId &&
          (
            receipt.stringOrNull("state") == "consumed" ||
              (receipt.stringOrNull("state") == "pending" && receipt["cancelled"].booleanPrimitiveOrNull() == true)
          )
      }
    ) {
      put("resolvedInputRunId", inputRunId)
    }
    val sessionInfo = source["sessionInfo"] as? JsonObject
    if (sessionInfo != null && sessionInfo["hasActiveRun"].booleanPrimitiveOrNull() == false) {
      sessionInfo.stringOrNull("lastRunId")?.takeIf { it.length <= MAX_RUN_ID_CHARS }?.let { runId ->
        when (sessionInfo.stringOrNull("status")) {
          "done" -> put("completedRunId", runId)
          "killed" -> put("abortedRunId", runId)
          "failed", "timeout" -> put("failedRunId", runId)
          else -> Unit
        }
      }
    }
    (sessionInfo?.providerQualifiedModelRef() ?: source.providerQualifiedModelRef())
      ?.let { put("selectedModelRef", it) }
    val inFlight = source["inFlightRun"] as? JsonObject
    if (inFlight != null) {
      put(
        "inFlightRun",
        buildJsonObject {
          copyString(inFlight, "runId", MAX_RUN_ID_CHARS)
          copyString(inFlight, "text", MAX_EVENT_TEXT_CHARS)
        },
      )
    }
  }

private fun projectSession(
  element: JsonElement,
  agentId: String?,
): JsonObject? {
  val source = element as? JsonObject ?: return null
  val key = source.stringOrNull("key") ?: source.stringOrNull("sessionKey") ?: return null
  return buildJsonObject {
    put("key", key.takeCodePoints(MAX_SESSION_KEY_CHARS))
    agentId?.let { put("agentId", it.takeCodePoints(MAX_PROJECTED_AGENT_ID_CHARS)) }
    copyString(source, "displayName", MAX_SESSION_LABEL_CHARS)
    copyString(source, "label", MAX_SESSION_LABEL_CHARS)
    copyLong(source, "updatedAt")
    copyLong(source, "lastActivityAt")
    copyBoolean(source, "pinned")
    copyBoolean(source, "unread")
    copyBoolean(source, "hasActiveRun")
    source.providerQualifiedModelRef()?.let { put("modelRef", it) }
  }
}

private fun projectMessage(element: JsonElement?): JsonObject? {
  val source = element as? JsonObject ?: return null
  val role = source.stringOrNull("role") ?: return null
  return buildJsonObject {
    copyString(source, "id", MAX_RUN_ID_CHARS)
    put("role", role.takeCodePoints(32))
    copyLong(source, "timestamp")
    copyString(source, "idempotencyKey", MAX_IDEMPOTENCY_KEY_CHARS)
    val content = projectContent(source["content"])
    content?.let { put("content", it) }
    // Lookup identity is not the display row ID. Never shorten an opaque reference.
    if (!wearReplyIsSynthetic(source)) {
      wearReplyEntryId(source)?.takeIf { it.length <= 512 }?.let { put("entryId", it) }
    }
    val projectedText = wearReplyText(buildJsonObject { content?.let { put("content", it) } })
    put("textTruncated", wearReplyIsTruncated(source, 2_000) || projectedText != wearReplyText(source))
  }
}

private fun projectContent(content: JsonElement?): JsonElement? =
  when (content) {
    is JsonPrimitive -> {
      content.contentOrNull?.let { JsonPrimitive(it.takeUtf8Bytes(MAX_PROJECTED_CONTENT_BYTES)) }
    }

    is JsonArray -> {
      buildJsonArray {
        var remainingBytes = MAX_PROJECTED_CONTENT_BYTES
        var partCount = 0
        for (part in content) {
          if (remainingBytes == 0 || partCount == MAX_PROJECTED_CONTENT_PARTS) break
          val text = part.wearTextPart() ?: continue
          val projectedText = text.takeUtf8Bytes(remainingBytes)
          if (projectedText.isEmpty() && text.isNotEmpty()) break

          // The Wear transport has one byte ceiling for the complete event. Bound text across
          // all parts so a terminal event remains encodable and can still carry its final state.
          if (part is JsonObject) {
            add(
              buildJsonObject {
                put("type", "text")
                put("text", projectedText)
              },
            )
          } else {
            add(JsonPrimitive(projectedText))
          }
          remainingBytes -= projectedText.toByteArray(Charsets.UTF_8).size
          partCount += 1
        }
      }
    }

    else -> {
      null
    }
  }

private fun projectAck(source: JsonObject): JsonObject =
  buildJsonObject {
    copyString(source, "runId", MAX_RUN_ID_CHARS)
    copyString(source, "status", 64)
    copyBoolean(source, "aborted")
  }

private class WearProxyInvalidRequest(
  message: String,
) : IllegalArgumentException(message)

private fun JsonObject.requireOnly(vararg allowed: String) {
  val allowedNames = allowed.toSet()
  if (keys.any { it !in allowedNames }) throw WearProxyInvalidRequest("Unsupported Wear request field")
}

private fun JsonObject.stringParam(
  name: String,
  maxChars: Int,
): String {
  val value = stringOrNull(name) ?: throw WearProxyInvalidRequest("Missing $name")
  if (value.isBlank() || value.codePointCount() > maxChars) {
    throw WearProxyInvalidRequest("Invalid $name")
  }
  return value
}

private fun JsonObject.optionalStringParam(
  name: String,
  maxChars: Int,
): String? = if (name in this) stringParam(name, maxChars) else null

private fun JsonObject.intParam(
  name: String,
  default: Int,
  range: IntRange,
): Int = optionalIntParam(name, range) ?: default

private fun JsonObject.optionalIntParam(
  name: String,
  range: IntRange,
): Int? {
  if (name !in this) return null
  val primitive = this[name] as? JsonPrimitive
  val value = primitive?.takeUnless { it.isString }?.intOrNull
  if (value == null || value !in range) throw WearProxyInvalidRequest("Invalid $name")
  return value
}

private fun JsonObject.optionalBooleanParam(name: String): Boolean? {
  if (name !in this) return null
  return this[name].booleanPrimitiveOrNull()
    ?: throw WearProxyInvalidRequest("Invalid $name")
}

private fun JsonElement.asObject(method: String): JsonObject = this as? JsonObject ?: throw WearProxyGatewayException("invalid_response", "$method returned an invalid response")

private fun JsonObject.stringOrNull(name: String): String? = (this[name] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

private fun JsonObject.providerQualifiedModelRef(): String? {
  val model = stringOrNull("model")?.trim()?.takeIf(String::isNotEmpty) ?: return null
  val provider = stringOrNull("modelProvider")?.trim()?.takeIf(String::isNotEmpty)
  val ref = if (provider == null || model.startsWith("$provider/")) model else "$provider/$model"
  return ref.takeIf { it.codePointCount() <= MAX_PROJECTED_MODEL_REF_CHARS }
}

private fun JsonElement?.booleanPrimitiveOrNull(): Boolean? = (this as? JsonPrimitive)?.takeUnless { it.isString }?.booleanOrNull

private fun JsonElement?.longPrimitiveOrNull(): Long? = (this as? JsonPrimitive)?.takeUnless { it.isString }?.longOrNull

private fun kotlinx.serialization.json.JsonObjectBuilder.copyString(
  source: JsonObject,
  name: String,
  maxChars: Int,
) {
  source.stringOrNull(name)?.let { put(name, it.takeCodePoints(maxChars)) }
}

private fun kotlinx.serialization.json.JsonObjectBuilder.copyLong(
  source: JsonObject,
  name: String,
) {
  source[name].longPrimitiveOrNull()?.let { put(name, it) }
}

private fun kotlinx.serialization.json.JsonObjectBuilder.copyBoolean(
  source: JsonObject,
  name: String,
) {
  source[name].booleanPrimitiveOrNull()?.let { put(name, it) }
}

private fun String.codePointCount(): Int = codePointCount(0, length)

private const val MAX_SESSION_KEY_CHARS = 512
private const val MAX_PROJECTED_AGENT_ID_CHARS = 200
private const val MAX_PROJECTED_MODEL_REF_CHARS = 200
private const val MAX_RUN_ID_CHARS = 128
private const val MAX_IDEMPOTENCY_KEY_CHARS = 128
private const val MAX_SESSION_LABEL_CHARS = 200
private const val MAX_EVENT_TEXT_CHARS = 2_000
private const val MAX_PROJECTED_CONTENT_BYTES = 1_024
private const val MAX_PROJECTED_CONTENT_PARTS = 20
private const val MAX_ERROR_MESSAGE_CHARS = 300
