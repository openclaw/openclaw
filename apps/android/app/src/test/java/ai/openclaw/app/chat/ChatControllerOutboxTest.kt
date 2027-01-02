package ai.openclaw.app.chat

import ai.openclaw.app.NodeApp
import ai.openclaw.app.NodeForegroundService
import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.gateway.GatewayErrorDetails
import ai.openclaw.app.gateway.GatewayRequestNotEnqueued
import ai.openclaw.app.gateway.GatewayRequestOutcomeUnknown
import ai.openclaw.app.gateway.GatewayRequestRejected
import ai.openclaw.app.gateway.GatewayRequestTooLarge
import ai.openclaw.app.gateway.GatewaySession
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment

private data class DeliveredSend(
  val key: String,
  val message: String,
  val sessionKey: String,
)

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
class ChatControllerOutboxTest {
  private val json = Json { ignoreUnknownKeys = true }

  private class LoadGate(
    var remainingLoads: Int,
    val entered: CompletableDeferred<Unit>,
    val release: CompletableDeferred<Unit>,
  )

  /** Injects storage failures around the same Room owner used by the app. */
  private class TestCommandOutbox(
    scope: CoroutineScope,
    private val capacity: Int = OUTBOX_MAX_QUEUED,
    private val database: ClientStateDatabase = scope.createChatOutboxDatabase(),
    private val store: ChatCommandOutbox = RoomChatCommandOutbox(database),
  ) : ChatCommandOutbox by store {
    private val gateways = linkedSetOf<String>()
    val deletedSessions = mutableListOf<String>()
    var recoveryGate: CompletableDeferred<Unit>? = null
    var recoveryFailure: Throwable? = null
    var failedStatusUpdateFailure: Throwable? = null
    var acceptedStatusUpdateFailure: Throwable? = null
    var queuedStatusUpdateFailure: Throwable? = null
    var sendingStatusUpdateFailure: Throwable? = null
    var pinSessionKeyFailure: Throwable? = null
    var enqueueGate: CompletableDeferred<Unit>? = null
    var claimGate: CompletableDeferred<Unit>? = null
    var deleteFailure: Throwable? = null
    var beforeDeleteIfQueued: (suspend () -> Unit)? = null
    var beforeStoppedWrite: (suspend () -> Unit)? = null
    var deleteOnFailedStatus = false
    var loadGate: LoadGate? = null
    var onStatusUpdated: ((ChatOutboxStatus) -> Unit)? = null

    suspend fun rows(): Map<String, ChatOutboxItem> = gateways.flatMap { store.load(it) }.associateBy { it.id }

    suspend fun attachments(): List<OutboxAttachmentEntity> = database.outboxDao().allAttachments()

    suspend fun seed(
      item: ChatOutboxItem,
      gatewayId: String = "gateway-test",
    ) {
      gateways += gatewayId
      database.outboxDao().insert(
        OutboxCommandEntity(
          id = item.id,
          gatewayId = gatewayId,
          sessionKey = item.sessionKey,
          text = item.text,
          thinkingLevel = item.thinkingLevel,
          createdAtMs = item.createdAtMs,
          status = item.status.dbValue,
          retryCount = item.retryCount,
          lastError = item.lastError,
          gatedEpoch = item.gatedEpoch,
          ownerAgentId = item.ownerAgentId,
        ),
      )
    }

    override suspend fun load(gatewayId: String): List<ChatOutboxItem> {
      val snapshot = store.load(gatewayId)
      // A completed database snapshot can resume after another caller changes the rows.
      loadGate?.let { gate ->
        if (gate.remainingLoads == 0) {
          loadGate = null
          gate.entered.complete(Unit)
          gate.release.await()
        } else {
          gate.remainingLoads -= 1
        }
      }
      return snapshot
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
      enqueueGate?.await()
      gateways += gatewayId
      // Inject QueueFull with a small fixture; Room's actual capacity is covered by its suite.
      if (capacity < OUTBOX_MAX_QUEUED && store.load(gatewayId).size >= capacity) return ChatOutboxEnqueueResult.QueueFull
      return store.enqueue(gatewayId, sessionKey, text, thinkingLevel, nowMs, attachments, gatedEpoch, ownerAgentId, idempotencyKey, mentions, delivery)
    }

    override suspend fun claimForSendingIfAttempt(
      id: String,
      expectedAttemptVersion: Int,
      retryCount: Int,
      lastError: String?,
      dispatchEpoch: Long?,
      sentSessionId: String?,
    ): Int {
      claimGate?.await()
      sendingStatusUpdateFailure?.let { throw it }
      return store.claimForSendingIfAttempt(id, expectedAttemptVersion, retryCount, lastError, dispatchEpoch, sentSessionId).also {
        if (it > 0) onStatusUpdated?.invoke(ChatOutboxStatus.Sending)
      }
    }

    override suspend fun pinSessionKey(
      id: String,
      sessionKey: String,
    ) {
      pinSessionKeyFailure?.let { throw it }
      store.pinSessionKey(id, sessionKey)
    }

    override suspend fun updateStatusIfAttempt(
      id: String,
      expectedAttemptVersion: Int,
      status: ChatOutboxStatus,
      retryCount: Int,
      lastError: String?,
      expectedStatus: ChatOutboxStatus?,
    ): Int {
      val current = rows()[id] ?: return 0
      if (current.attemptVersion != expectedAttemptVersion || (expectedStatus != null && current.status != expectedStatus)) return 0
      if (status == ChatOutboxStatus.Stopped) beforeStoppedWrite?.invoke()
      if (status == ChatOutboxStatus.Failed && deleteOnFailedStatus) {
        store.delete(id)
        return 0
      }
      if (status == ChatOutboxStatus.Failed) failedStatusUpdateFailure?.let { throw it }
      if (status == ChatOutboxStatus.Accepted) acceptedStatusUpdateFailure?.let { throw it }
      if (status == ChatOutboxStatus.Queued) queuedStatusUpdateFailure?.let { throw it }
      if (status == ChatOutboxStatus.Sending) sendingStatusUpdateFailure?.let { throw it }
      return store.updateStatusIfAttempt(id, expectedAttemptVersion, status, retryCount, lastError, expectedStatus).also {
        if (it > 0) onStatusUpdated?.invoke(status)
      }
    }

    override suspend fun delete(id: String) {
      deleteFailure?.let { throw it }
      store.delete(id)
    }

    override suspend fun deleteIfQueued(id: String): Boolean {
      deleteFailure?.let { throw it }
      beforeDeleteIfQueued?.invoke()
      return store.deleteIfQueued(id)
    }

    override suspend fun deleteForSession(
      gatewayId: String,
      sessionKey: String,
      ownerAgentId: String,
    ) {
      deletedSessions += sessionKey
      store.deleteForSession(gatewayId, sessionKey, ownerAgentId)
    }

    override suspend fun failSendingAfterRestart() {
      recoveryGate?.await()
      recoveryFailure?.let { throw it }
      store.failSendingAfterRestart()
    }
  }

  /**
   * Toggleable gateway seam: records chat.send idempotency keys and echoes them as run ids.
   * Sends that returned an acknowledgement are echoed into chat.history as `<key>:user` rows
   * plus an assistant reply, mirroring how the real gateway persists delivered turns; sends
   * that threw after dispatch are not echoed (their persistence is genuinely unknown).
   */
  private inner class FakeGateway {
    private var connection = 0
    var inputCustody = false
    var online = false
      set(value) {
        if (value && !field) connection++
        field = value
      }
    var sendFailureBeforeDispatch: Throwable? = null
    var sendFailureAfterDispatch: Throwable? = null
    var sendGate: CompletableDeferred<Unit>? = null
    var settingsPatchStarted: CompletableDeferred<Unit>? = null
    var settingsPatchGate: CompletableDeferred<Unit>? = null
    val settingsPatchFailures = mutableListOf<Throwable?>()
    var sendResponse: (idempotencyKey: String) -> String = { key -> """{"runId":"$key","status":"started"}""" }
    val sentIdempotencyKeys = mutableListOf<String>()
    val sentLeaves = mutableListOf<String?>()
    val createdChats = mutableListOf<JsonObject>()
    val sentParams = mutableListOf<JsonObject>()
    var sessionId = "session-1"
    val sentMessages = mutableListOf<String>()
    val sentSessionKeys = mutableListOf<String>()
    val sentAgentIds = mutableListOf<String>()
    val sentThinkingLevels = mutableListOf<String?>()
    var createFailure: Throwable? = null
    var createReplyLost: Throwable? = null
    val refusedCreates = mutableListOf<JsonObject>()
    val sentQueueModes = mutableListOf<String?>()
    val sentAttachmentFileNames = mutableListOf<List<String>>()
    val historyAgentIds = mutableListOf<String?>()
    var echoDeliveredSendsInHistory = true
    private val deliveredSends = mutableListOf<DeliveredSend>()
    val sessionSettings = mutableMapOf<Pair<String?, String?>, JsonObject>()
    val savedWithoutEffort = mutableSetOf<String>()
    var historyMessagesJson = "[]"
    var historyDefaultsField = ""
    var branchesJson = "[]"
    var pendingInputsJson = "[]"
    var offPageRunId: String? = null
    var offPageQueued = true
    var consumedRunId: String? = null
    var cancelledRunId: String? = null
    var rejectReceiptQuery = false
    val receiptQueries = mutableListOf<JsonObject>()
    var inFlightRunId: String? = null
    var deltaCursor: String? = null
    val historyMessagesByAgent = mutableMapOf<String, String>()
    var metadataModelsJson = "[]"
    var modelsListRequests = 0

    fun captureRequestLease(gatewayScope: ChatCacheScope?): GatewaySession.RequestLease? {
      if (!online) return null
      val captured = connection
      return GatewaySession.RequestLease(
        endpointStableId = gatewayScope?.gatewayId.orEmpty(),
        isCurrentImpl = { online && connection == captured },
      ) { method, paramsJson, _, withEnqueue ->
        if (!online || connection != captured) throw GatewayRequestNotEnqueued("connection replaced")
        withEnqueue {}
        request(method, paramsJson)
      }
    }

    suspend fun request(
      method: String,
      paramsJson: String?,
    ): String {
      if (!online) throw IllegalStateException("offline")
      return when (method) {
        "sessions.create" -> {
          val params = json.parseToJsonElement(paramsJson.orEmpty()) as JsonObject
          assertTrue("The chat exists before its first message", params["key"]?.let { (it as JsonPrimitive).content } !in sentSessionKeys)
          createFailure?.let {
            createFailure = null
            refusedCreates += params
            throw it
          }
          val replay = createdChats.any { it["idempotencyKey"] == params["idempotencyKey"] }
          if (!replay) createdChats += params
          val agent = (params["agentId"] as? JsonPrimitive)?.content
          val owner = agent to (params["key"] as? JsonPrimitive)?.content
          val parent = (params["parentSessionKey"] as? JsonPrimitive)?.let { sessionSettings[agent to it.content] }.orEmpty()
          val inherited = if (parent["modelOverrideSource"] == JsonPrimitive("user")) parent else parent.filterKeys { it == "thinkingLevel" }
          val saved = if (replay) sessionSettings[owner].orEmpty() else JsonObject(sessionSettings[owner].orEmpty() + inherited)
          sessionSettings[owner] = JsonObject(saved)
          createReplyLost?.let { throw it }
          val entry = JsonObject((if (replay) saved else inherited).filterKeys { it == "thinkingLevel" } + ("sessionId" to JsonPrimitive("created")))
          """{"key":${params["key"]},"sessionId":"created","entry":$entry,"resolved":{"modelProvider":${saved["modelProvider"]},"model":${saved["model"]}}}"""
        }

        "chat.send" -> {
          sendFailureBeforeDispatch?.let { throw it }
          val params = json.parseToJsonElement(paramsJson.orEmpty()) as JsonObject
          val key = (params["idempotencyKey"] as JsonPrimitive).content
          val message = (params["message"] as JsonPrimitive).content
          val sessionKey = (params["sessionKey"] as JsonPrimitive).content
          val agentId = (params["agentId"] as JsonPrimitive).content
          sentIdempotencyKeys += key
          sentLeaves += (params["expectedLeafEntryId"] as? JsonPrimitive)?.content
          sentParams += params
          sentMessages += message
          sentSessionKeys += sessionKey
          sentAgentIds += agentId
          sentThinkingLevels += (params["thinking"] as? JsonPrimitive)?.content
          sentQueueModes += (params["queueMode"] as? JsonPrimitive)?.content
          sentAttachmentFileNames +=
            (params["attachments"] as? JsonArray)
              ?.mapNotNull { ((it as? JsonObject)?.get("fileName") as? JsonPrimitive)?.content }
              .orEmpty()
          sendFailureAfterDispatch?.let { throw it }
          sendGate?.await()
          val response = sendResponse(key)
          // Terminal failures never persist a turn; every other returned ack means the gateway
          // accepted the dispatch and the turn becomes visible in canonical history.
          val status =
            runCatching { (json.parseToJsonElement(response) as? JsonObject)?.get("status") as? JsonPrimitive }
              .getOrNull()
              ?.content
          if (status != "timeout" && status != "error") {
            deliveredSends += DeliveredSend(key = key, message = message, sessionKey = sessionKey)
          }
          response
        }

        "chat.history" -> {
          val params =
            runCatching {
              json.parseToJsonElement(paramsJson.orEmpty()) as? JsonObject
            }.getOrNull()
          val requestedKey = (params?.get("sessionKey") as? JsonPrimitive)?.content
          val requestedAgentId = (params?.get("agentId") as? JsonPrimitive)?.content
          historyAgentIds += requestedAgentId
          val echoed =
            if (echoDeliveredSendsInHistory) {
              deliveredSends
                .filter { requestedKey == null || it.sessionKey == requestedKey }
                .flatMapIndexed { index, send ->
                  listOf(
                    """{"role":"user","content":"${send.message}","timestamp":${100 + index * 2},"idempotencyKey":"${send.key}:user"}""",
                    """{"role":"assistant","content":"reply","timestamp":${101 + index * 2},"idempotencyKey":"${send.key}:assistant"}""",
                  )
                }
            } else {
              emptyList()
            }
          val explicitJson = requestedAgentId?.let(historyMessagesByAgent::get) ?: historyMessagesJson
          val explicit = (json.parseToJsonElement(explicitJson) as JsonArray).map { it.toString() }
          val responseSessionId = if (requestedKey?.startsWith("agent:other:") == true) "session-other" else sessionId
          val sessionInfo =
            buildJsonObject {
              put("key", JsonPrimitive(requestedKey))
              put("agentId", JsonPrimitive(requestedAgentId))
              val saved = requestedKey == null || !isLocalChatKey(requestedKey) || deliveredSends.any { it.sessionKey == requestedKey } || createdChats.any { it["key"] == JsonPrimitive(requestedKey) }
              if (saved) put("sessionId", JsonPrimitive(responseSessionId))
              sessionSettings[requestedAgentId to requestedKey]?.forEach { (key, value) -> if (!saved || key != "thinkingLevel" || requestedKey !in savedWithoutEffort) put(key, value) }
            }
          val inFlightField = inFlightRunId?.let { ""","inFlightRun":{"runId":"$it","text":""}""" }.orEmpty()
          val runIds = params?.get("inputRunIds") as? JsonArray
          if (runIds != null) {
            receiptQueries += checkNotNull(params)
            if (rejectReceiptQuery) {
              throw GatewayRequestRejected(ErrorShape("INVALID_REQUEST", "invalid chat.history params: at root: unexpected property 'inputRunIds'"))
            }
          }
          val queuedId = offPageRunId
          val receipts =
            if (consumedRunId != null && runIds?.contains(JsonPrimitive(consumedRunId)) == true) {
              """[{"runId":"$consumedRunId","state":"consumed","consumedByEventId":"earlier-event"}]"""
            } else if (cancelledRunId != null && runIds?.contains(JsonPrimitive(cancelledRunId)) == true) {
              """[{"runId":"$cancelledRunId","state":"pending","cancelled":true}]"""
            } else if (queuedId != null && runIds?.contains(JsonPrimitive(queuedId)) == true) {
              val queued = if (offPageQueued) ""","queued":true""" else ""
              """[{"runId":"$queuedId","state":"pending"$queued}]"""
            } else {
              "[]"
            }
          val pendingInputsField = ""","pendingInputs":{"items":$pendingInputsJson},"inputReceipts":$receipts"""
          val deltaCursorField = deltaCursor?.let { ""","deltaCursor":"$it"""" }.orEmpty()
          val kindField = if (params?.get("cursor") != null && deltaCursor != null) ""","kind":"delta"""" else ""
          """{"sessionId":"$responseSessionId","sessionInfo":$sessionInfo,"messages":[${(explicit + echoed).joinToString(",")}]$historyDefaultsField$pendingInputsField$inFlightField$deltaCursorField$kindField}"""
        }

        "sessions.branches.list" -> {
          """{"branches":$branchesJson}"""
        }

        "models.list" -> {
          modelsListRequests++
          """{"commands":[],"models":$metadataModelsJson}"""
        }

        "sessions.patch" -> {
          settingsPatchStarted?.complete(Unit)
          settingsPatchGate?.await()
          if (settingsPatchFailures.isNotEmpty()) {
            settingsPatchFailures.removeAt(0)?.let { throw it }
          }
          val params = json.parseToJsonElement(paramsJson.orEmpty()) as JsonObject
          val owner = (params["agentId"] as? JsonPrimitive)?.content to (params["key"] as? JsonPrimitive)?.content
          val settings = sessionSettings[owner].orEmpty().toMutableMap()
          params["model"]?.let {
            val model = (it as JsonPrimitive).contentOrNull
            settings["modelProvider"] = JsonPrimitive(model?.substringBefore('/'))
            settings["model"] = JsonPrimitive(model?.substringAfter('/'))
          }
          params["thinkingLevel"]?.let { settings["thinkingLevel"] = it }
          sessionSettings[owner] = JsonObject(settings)
          "{}"
        }

        else -> {
          emptyChatGatewayResponse(method)
        }
      }
    }
  }

  private fun controller(
    scope: CoroutineScope,
    gateway: FakeGateway,
    outbox: ChatCommandOutbox,
    requestGateway: suspend (String, String?) -> String = gateway::request,
  ): ChatController =
    ChatController(
      scope = scope,
      json = json,
      requestGateway = requestGateway,
      gatewayAdvertisesCapability = { it == "session-scoped-model-catalog" || (it == "chat-input-custody-v1" && gateway.inputCustody) },
      captureRequestLease = gateway::captureRequestLease,
      cacheScope = { ChatCacheScope(gatewayId = "gateway-test", connectionGeneration = 1L) },
      currentDefaultAgentId = { "main" },
      commandOutbox = outbox,
    )

  private inner class OutboxScenario(
    private val testScope: TestScope,
    capacity: Int = OUTBOX_MAX_QUEUED,
  ) : CoroutineScope by testScope {
    val gateway = FakeGateway()
    val outbox = TestCommandOutbox(testScope, capacity)

    fun controller(
      scope: CoroutineScope = testScope,
      cacheScope: () -> ChatCacheScope? = { ChatCacheScope(gatewayId = "gateway-test", connectionGeneration = 1L) },
      currentDefaultAgentId: () -> String? = { "main" },
      currentDefaultAgentRevision: () -> Long = { 0L },
    ): ChatController =
      ChatController(
        scope = scope,
        json = json,
        requestGateway = gateway::request,
        gatewayAdvertisesCapability = { it == "session-scoped-model-catalog" || (it == "chat-input-custody-v1" && gateway.inputCustody) },
        captureRequestLease = gateway::captureRequestLease,
        cacheScope = cacheScope,
        currentDefaultAgentId = currentDefaultAgentId,
        currentDefaultAgentRevision = currentDefaultAgentRevision,
        commandOutbox = outbox,
      )

    suspend fun seed(
      id: String,
      text: String,
      createdAtMs: Long,
      sessionKey: String = "main",
      thinkingLevel: String = "off",
      status: ChatOutboxStatus = ChatOutboxStatus.Queued,
      retryCount: Int = 0,
      lastError: String? = null,
      gatedEpoch: Long? = null,
      ownerAgentId: String? = "main",
    ) {
      outbox.seed(
        ChatOutboxItem(
          id = id,
          sessionKey = sessionKey,
          text = text,
          thinkingLevel = thinkingLevel,
          createdAtMs = createdAtMs,
          status = status,
          retryCount = retryCount,
          lastError = lastError,
          gatedEpoch = gatedEpoch,
          ownerAgentId = ownerAgentId,
        ),
      )
    }

    fun advanceUntilIdle() = testScope.advanceUntilIdle()

    fun runCurrent() = testScope.runCurrent()

    fun advanceTimeBy(delayTimeMillis: Long) = testScope.advanceTimeBy(delayTimeMillis)

    suspend fun ChatController.send(message: String) = sendMessageAwaitAcceptance(message = message, thinkingLevel = "off", attachments = emptyList())
  }

  private fun outboxTest(
    capacity: Int = OUTBOX_MAX_QUEUED,
    block: suspend OutboxScenario.() -> Unit,
  ) = runTest {
    OutboxScenario(this, capacity).block()
  }

  private fun ChatController.singleOutboxStatus(): ChatOutboxStatus =
    outboxItems.value
      .single()
      .status

  private suspend fun TestCommandOutbox.singleStatus(): ChatOutboxStatus =
    rows()
      .values
      .single()
      .status

  private suspend fun TestCommandOutbox.statusFor(text: String): ChatOutboxStatus =
    rows()
      .values
      .first { it.text == text }
      .status

  @Test
  fun enqueueWhileOfflineShowsQueuedRowAndSurvivesControllerRecreation() =
    outboxTest {
      val first = controller()
      first.load("main")
      advanceUntilIdle()
      assertFalse(first.healthOk.value)

      val accepted = first.sendMessageAwaitAcceptance(message = "offline hello", thinkingLevel = "off", attachments = emptyList())

      assertTrue(accepted)
      val queuedRow = first.outboxItems.value.single()
      assertEquals("offline hello", queuedRow.text)
      assertEquals(ChatOutboxStatus.Queued, queuedRow.status)

      first.startNewChat()
      advanceUntilIdle()
      assertTrue(first.takeNewChatFocus(first.selectionGeneration.value))
      val newKey = first.sessionKey.value
      assertTrue(newKey.startsWith("agent:main:"))
      assertTrue(first.send("Plan the trip"))
      assertTrue(first.send("Add a map"))

      val second = controller()
      advanceUntilIdle()
      val pending = second.sessions.value.single { it.key == newKey }
      assertEquals("Plan the trip", pending.localFallbackTitle)
      assertEquals(listOf("main", newKey, newKey), second.outboxItems.value.map { it.sessionKey })
      gateway.online = true
      second.handleGatewayEvent("health", null)
      advanceUntilIdle()
      assertEquals(listOf("offline hello", "Plan the trip", "Add a map"), gateway.sentMessages)
      assertEquals(listOf("main", newKey, newKey), gateway.sentSessionKeys)
      val created = gateway.createdChats.single()
      assertEquals(listOf(newKey, newKey, "main"), listOf("key", "idempotencyKey", "parentSessionKey").map { (created[it] as JsonPrimitive).content })
      assertTrue(second.outboxItems.value.isEmpty())
    }

  @Test
  fun newChatShowsTheSettingsOfTheChatItCameFromAndReachesTheGatewayWithItsFirstMessage() =
    outboxTest {
      fun settings(
        model: String,
        thinking: String,
      ) = buildJsonObject {
        put("modelProvider", JsonPrimitive("openai"))
        put("model", JsonPrimitive(model))
        put("modelOverrideSource", JsonPrimitive("user"))
        put("thinkingLevel", JsonPrimitive(thinking))
      }

      fun ChatController.composer() = selectedModelRef.value to thinkingLevel.value

      suspend fun ChatController.send(): List<String?> {
        val sends = gateway.sentThinkingLevels.size
        assertTrue(sendMessageAwaitAcceptance("Next", thinkingLevel.value, emptyList()))
        if (gateway.online) advanceUntilIdle()
        return gateway.sentThinkingLevels.drop(sends)
      }

      fun ChatController.openDraft(
        agentId: String,
        open: () -> Boolean,
      ) {
        assertTrue(open())
        gateway.sessionSettings[agentId to sessionKey.value] = settings("one", "low")
        advanceUntilIdle()
      }
      gateway.online = true
      gateway.sessionSettings["main" to "main"] = settings("two", "high")
      val chat = controller()
      chat.load("main")
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()
      val inherited = "openai/two" to "high"
      val defaults = "openai/one" to "low"
      assertEquals(inherited, chat.composer())

      val historyReads = gateway.historyAgentIds.size
      chat.openDraft("main") {
        chat.startNewChat().also {
          assertEquals(historyReads, gateway.historyAgentIds.size)
          assertEquals(inherited, chat.composer())
        }
      }
      assertTrue(chat.isUnsentLocalChat())
      assertEquals(inherited, chat.composer())
      gateway.metadataModelsJson =
        """[{"id":"two","name":"Two","provider":"openai","available":false,"unavailableReason":"missing-auth","input":["text"],"reasoning":true,"thinkingLevels":[{"id":"low","label":"Low"},{"id":"medium","label":"Medium"},{"id":"high","label":"High"}]}]"""
      chat.openDraft("scout") { chat.openLocalChat("scout") }
      assertTrue(chat.sessionKey.value.startsWith("agent:scout:"))
      assertEquals(defaults, chat.composer())
      chat.openDraft("main") { chat.openLocalChat("main") }
      val key = chat.sessionKey.value
      chat.switchSession("main")
      advanceUntilIdle()
      chat.switchSession(key)
      advanceUntilIdle()
      assertEquals(inherited, chat.composer())
      assertTrue(gateway.createdChats.isEmpty())
      val catalogReads = gateway.modelsListRequests

      assertEquals(listOf(null), chat.send())
      assertEquals(listOf(key), gateway.sentSessionKeys)
      val created = gateway.createdChats.single()
      assertEquals(listOf(key, "main"), listOf("key", "parentSessionKey").map { (created[it] as JsonPrimitive).content })
      assertEquals(inherited, chat.composer())
      assertEquals(catalogReads to null, gateway.modelsListRequests to chat.errorText.value)
      assertEquals(listOf("Two" to null), chat.modelCatalog.value.map { it.name to it.available })
      assertEquals(listOf("high"), chat.send())
      gateway.metadataModelsJson = "[]"
      gateway.sessionSettings["main" to key] = settings("two", "medium")
      chat.switchSession("main")
      advanceUntilIdle()
      chat.switchSession(key)
      advanceUntilIdle()
      assertEquals("openai/two" to "medium", chat.composer())
      chat.switchSession("main")
      advanceUntilIdle()
      chat.openDraft("main") { chat.startNewChat() }
      assertEquals(inherited, chat.composer())
      gateway.sessionSettings["main" to "main"] = settings("two", "medium")
      gateway.sendGate = CompletableDeferred()
      val first = async { chat.sendMessageAwaitAcceptance("Next", chat.thinkingLevel.value, emptyList()) }
      runCurrent()
      assertEquals("openai/two" to "medium", chat.composer())
      val second = async { chat.sendMessageAwaitAcceptance("Next", chat.thinkingLevel.value, emptyList()) }
      runCurrent()
      gateway.sendGate?.complete(Unit)
      gateway.sendGate = null
      assertTrue(first.await() && second.await())
      advanceUntilIdle()
      assertEquals(listOf(null, "medium"), gateway.sentThinkingLevels.takeLast(2))
      gateway.sessionSettings["main" to "main"] = settings("two", "high")
      chat.openDraft("scout") { chat.openLocalChat("scout") }

      suspend fun firstSendFromNewChat(
        pick: String? = null,
        beforeSend: (String) -> Unit = {},
      ): List<String?> {
        chat.switchSession("main")
        advanceUntilIdle()
        chat.openDraft("main") { chat.startNewChat() }
        pick?.let(chat::setThinkingLevel)
        advanceUntilIdle()
        beforeSend(chat.sessionKey.value)
        return chat.send()
      }
      gateway.createFailure = GatewayRequestRejected(ErrorShape("INVALID_REQUEST", "unknown parent session"))
      gateway.sendFailureBeforeDispatch = GatewayRequestNotEnqueued("gateway send failed")
      val beforeRetry = gateway.sentThinkingLevels.size
      chat.switchSession("main")
      advanceUntilIdle()
      chat.openDraft("main") { chat.startNewChat() }
      gateway.savedWithoutEffort += chat.sessionKey.value
      chat.sendMessageAwaitAcceptance("Next", chat.thinkingLevel.value, emptyList())
      advanceUntilIdle()
      gateway.sendFailureBeforeDispatch = null
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()
      assertEquals(listOf(null), gateway.sentThinkingLevels.drop(beforeRetry))
      assertTrue(gateway.createdChats.none { it["key"] == JsonPrimitive(chat.sessionKey.value) })
      assertEquals(defaults, chat.composer())
      assertEquals(listOf("low"), chat.send())
      gateway.createFailure = GatewayRequestRejected(ErrorShape("INVALID_REQUEST", "invalid sessions.create params: at root: unexpected property 'succeedsParent'"))
      assertEquals(listOf(null), firstSendFromNewChat())
      assertEquals(JsonPrimitive(false), gateway.refusedCreates.last()["succeedsParent"])
      assertFalse("parentSessionKey" in gateway.createdChats.last())
      assertEquals(listOf("medium"), firstSendFromNewChat(pick = "medium"))
      gateway.createFailure = GatewayRequestRejected(ErrorShape("INVALID_REQUEST", "unknown parent session"))
      assertEquals(listOf("high"), firstSendFromNewChat(pick = "high"))
      chat.switchSession("main")
      advanceUntilIdle()
      chat.openDraft("main") { chat.startNewChat() }
      val older = chat.sessionKey.value
      chat.switchSession("main")
      advanceUntilIdle()
      chat.openDraft("main") { chat.startNewChat() }
      val newer = chat.sessionKey.value
      gateway.online = false
      chat.onDisconnected("Offline")
      chat.switchSession(older)
      advanceUntilIdle()
      assertEquals("high", chat.thinkingLevel.value)
      gateway.online = true
      gateway.sessionSettings["main" to older] = JsonObject(settings("one", "off") + ("thinkingLevels" to json.parseToJsonElement("""[{"id":"off","label":"Off"}]""")))
      gateway.sessionSettings["main" to "main"] = JsonObject(settings("two", "high") + ("thinkingLevels" to json.parseToJsonElement("""[{"id":"low","label":"Low"},{"id":"high","label":"High"}]""")))
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()
      assertEquals(inherited, chat.composer())
      assertEquals(listOf(null), chat.send())
      assertEquals(inherited, chat.composer())
      assertEquals(listOf("high"), chat.send())
      chat.switchSession(newer)
      advanceUntilIdle()
      assertEquals(inherited to listOf(null), chat.composer() to chat.send())
      gateway.metadataModelsJson = """[{"id":"three","name":"Three","provider":"openai","input":["text"],"reasoning":true,"thinkingDefault":"medium","thinkingLevels":[{"id":"low","label":"Low"},{"id":"medium","label":"Medium"}]}]"""
      chat.switchSession("main")
      advanceUntilIdle()
      chat.openDraft("main") { chat.startNewChat() }
      gateway.savedWithoutEffort += chat.sessionKey.value
      gateway.sessionSettings["main" to "main"] = JsonObject(settings("three", "high") - "thinkingLevel")
      assertEquals(listOf(null, "medium"), chat.send() + chat.send())
      gateway.sessionSettings["main" to "main"] = JsonObject(settings("two", "high") + ("modelOverrideSource" to JsonPrimitive("auto")))
      gateway.metadataModelsJson = """[{"id":"one","name":"One","provider":"openai","available":false,"unavailableReason":"missing-auth","input":["text"]}]"""
      chat.switchSession("main")
      advanceUntilIdle()
      chat.openDraft("main") { chat.startNewChat() }
      assertFalse(chat.sendMessageAwaitAcceptance("Next", chat.thinkingLevel.value, emptyList()))
      gateway.metadataModelsJson = "[]"
      assertEquals(listOf(null), firstSendFromNewChat { assertEquals("openai/one" to "high", chat.composer()) })
      gateway.sessionSettings["main" to "main"] = settings("two", "high")
      gateway.sessionSettings["main" to "agent:main:cached"] = buildJsonObject { put("thinkingLevel", JsonPrimitive("high")) }
      chat.switchSession("agent:main:cached")
      advanceUntilIdle()
      chat.openDraft("main") { chat.startNewChat() }
      assertEquals("openai/one" to "high", chat.composer())
      assertEquals(listOf(null), chat.send())
      gateway.sessionSettings["main" to "agent:main:unset"] =
        JsonObject(
          settings("two", "high").filterKeys { it != "thinkingLevel" } +
            mapOf(
              "thinkingDefault" to JsonPrimitive("high"),
              "thinkingLevels" to json.parseToJsonElement("""[{"id":"low","label":"Low"},{"id":"high","label":"High"}]"""),
            ),
        )
      chat.switchSession("agent:main:unset")
      advanceUntilIdle()
      assertEquals(inherited, chat.composer())
      chat.openDraft("main") { chat.startNewChat().also { assertEquals(inherited, chat.composer()) } }
      assertEquals(inherited, chat.composer())
      assertEquals(listOf(null), chat.send())
      gateway.historyDefaultsField = ""","defaults":{"modelProvider":"openai","model":"one"}"""
      gateway.metadataModelsJson =
        """[{"id":"one","name":"One","provider":"openai","input":["text"],"reasoning":true,"thinkingLevels":[{"id":"low","label":"Low"},{"id":"medium","label":"Medium"}]}]"""
      val two = settings("two", "high").filterKeys { it != "modelOverrideSource" }
      for ((parent, row, shown) in listOf(
        Triple("agent:main:inherited", two + mapOf("modelOverrideSource" to JsonPrimitive("inherited"), "thinkingLevel" to JsonPrimitive("medium")), "medium"),
        Triple("agent:main:channel", two, "low"),
        Triple("agent:main:auto-default", two - "thinkingLevel" + mapOf("modelOverrideSource" to JsonPrimitive("auto"), "thinkingDefault" to JsonPrimitive("high")), "low"),
      )) {
        gateway.sessionSettings["main" to parent] = JsonObject(row)
        chat.switchSession(parent)
        advanceUntilIdle()
        assertEquals("openai/two", chat.selectedModelRef.value)
        chat.openDraft("main") { chat.startNewChat() }
        assertEquals("openai/one" to shown, chat.composer())
        assertEquals(listOf(shown.takeIf { it == "low" }), chat.send())
        assertEquals(JsonPrimitive("one"), gateway.sessionSettings["main" to chat.sessionKey.value]?.get("model"))
      }
      gateway.metadataModelsJson = "[]"
      gateway.sessionSettings["main" to "agent:main:plain"] = JsonObject(settings("one", "high").filterKeys { it != "modelOverrideSource" })
      chat.switchSession("agent:main:plain")
      advanceUntilIdle()
      chat.openDraft("main") { chat.startNewChat() }
      assertEquals("openai/one" to "high", chat.composer())
      assertEquals(listOf(null), chat.send())
      for ((picked, source) in listOf("agent:main:picked" to null, "agent:main:picked-auto" to "auto")) {
        gateway.sessionSettings["main" to picked] = JsonObject(settings("one", "high").filterKeys { it != "modelOverrideSource" } + listOfNotNull(source?.let { "modelOverrideSource" to JsonPrimitive(it) }))
        chat.switchSession(picked)
        advanceUntilIdle()
        assertTrue(chat.setSessionModelAwait(picked, "openai/two"))
        advanceUntilIdle()
        chat.openDraft("main") { chat.startNewChat() }
        assertEquals(inherited, chat.composer())
        assertEquals(listOf(null), chat.send())
      }
      gateway.historyDefaultsField = ""
      chat.switchSession("main")
      advanceUntilIdle()
      chat.openDraft("main") { chat.startNewChat() }
      val lost = chat.sessionKey.value
      gateway.createReplyLost = IllegalStateException("create reply lost")
      val beforeLost = gateway.sentThinkingLevels.size
      assertTrue(chat.sendMessageAwaitAcceptance("Next", chat.thinkingLevel.value, emptyList()))
      advanceUntilIdle()
      gateway.sessionSettings["main" to lost] = settings("two", "medium")
      chat.switchSession("main")
      advanceUntilIdle()
      chat.switchSession(lost)
      advanceUntilIdle()
      assertEquals("openai/two" to "medium", chat.composer())
      chat.switchSession("agent:other:main")
      advanceUntilIdle()
      gateway.online = false
      chat.onDisconnected("Offline")
      chat.switchSession(lost)
      advanceUntilIdle()
      assertEquals("medium" to false, chat.thinkingLevel.value to chat.newChatPreviewCarriesModel())
      assertTrue(chat.sendMessageAwaitAcceptance("Next", chat.thinkingLevel.value, emptyList()))
      gateway.savedWithoutEffort += lost
      gateway.createReplyLost = null
      gateway.online = true
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()
      assertEquals(listOf(null, "medium"), gateway.sentThinkingLevels.drop(beforeLost))
      assertEquals("openai/two" to "medium", chat.composer())
      assertEquals(1, gateway.createdChats.count { it["key"] == JsonPrimitive(lost) })
      chat.switchSession("main")
      advanceUntilIdle()
      chat.openDraft("main") { chat.startNewChat() }
      val offlineDraft = chat.sessionKey.value
      chat.switchSession("main")
      advanceUntilIdle()
      gateway.online = false
      chat.onDisconnected("Offline")
      chat.switchSession(offlineDraft)
      advanceUntilIdle()
      assertEquals(inherited, chat.composer())
      val sends = gateway.sentThinkingLevels.size
      assertEquals(emptyList<String?>(), chat.send())
      assertEquals(emptyList<String?>(), chat.send())
      assertTrue(chat.startNewChat())
      advanceUntilIdle()
      assertEquals(inherited, chat.composer())
      chat.openDraft("scout") { chat.openLocalChat("scout") }
      gateway.online = true
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()
      assertEquals(listOf(null, null), gateway.sentThinkingLevels.drop(sends))
      assertTrue(chat.sessions.value.none { it.key == offlineDraft })
    }

  @Test
  fun reconnectFlushesQueuedCommandsInOrderWithRowIdsAsIdempotencyKeys() =
    outboxTest {
      val chat = controller()
      chat.load("agent:main:main")
      advanceUntilIdle()

      chat.sendMessageAwaitAcceptance(message = "one", thinkingLevel = "high", attachments = emptyList())
      chat.sendMessageAwaitAcceptance(message = "two", thinkingLevel = "off", attachments = emptyList())
      chat.sendMessageAwaitAcceptance(message = "three", thinkingLevel = "off", attachments = emptyList())
      val queuedIds = chat.outboxItems.value.map { it.id }
      assertEquals(3, queuedIds.size)
      // A later selector change must not rewrite the thinking level of already-queued sends.
      chat.setThinkingLevel("low")

      gateway.online = true
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()

      assertEquals(listOf("one", "two", "three"), gateway.sentMessages)
      assertEquals(queuedIds, gateway.sentIdempotencyKeys)
      assertEquals(listOf("agent:main:main", "agent:main:main", "agent:main:main"), gateway.sentSessionKeys)
      assertEquals(listOf("high", "off", "off"), gateway.sentThinkingLevels)
      assertTrue(chat.outboxItems.value.isEmpty())
    }

  @Test
  fun offlineMessagesFollowTheConfirmedTurnAfterReceiptSupportChanges() =
    outboxTest {
      val key = "agent:main:main"

      fun history(
        leaf: String,
        message: String,
      ) {
        gateway.sessionSettings["main" to key] = buildJsonObject { put("activeLeafEntryId", JsonPrimitive(leaf)) }
        gateway.branchesJson = """[{"leafEntryId":"$leaf","headline":"Current","messageCount":1,"active":true}]"""
        gateway.historyMessagesJson = message
      }

      gateway.online = true
      gateway.inputCustody = true
      gateway.echoDeliveredSendsInHistory = false
      history("old-tip", "[]")
      val chat = controller()
      chat.load(key)
      runCurrent()
      chat.sendMessageAwaitAcceptance("first", "off", emptyList())
      gateway.consumedRunId = gateway.sentIdempotencyKeys.single()
      history("earlier-event", "[]")
      chat.handleGatewayEvent("session.message", """{"sessionKey":"$key","agentId":"main","phase":"message"}""")
      runCurrent()
      assertTrue(outbox.rows().isEmpty())
      gateway.online = false
      chat.onDisconnected("Offline")
      for (text in listOf("second", "third")) chat.sendMessageAwaitAcceptance(text, "off", emptyList())
      val ids = outbox.rows().values.map { it.id }
      assertEquals(2, ids.size)
      gateway.inputCustody = false
      gateway.online = true
      history("reply", """[{"role":"user","content":"first","timestamp":1,"__openclaw":{"id":"earlier-event"}}]""")
      chat.handleGatewayEvent("health", null)
      runCurrent()
      assertEquals(listOf("first", "second", "third"), gateway.sentMessages)
      assertEquals(ids, gateway.sentIdempotencyKeys.drop(1))
    }

  @Test
  fun reconnectFlushWaitsForPendingSessionSettings() =
    outboxTest {
      val chat = controller()
      chat.load("main")
      advanceUntilIdle()
      assertTrue(chat.sendMessageAwaitAcceptance(message = "queued", thinkingLevel = "high", attachments = emptyList()))

      gateway.online = true
      gateway.settingsPatchStarted = CompletableDeferred()
      gateway.settingsPatchGate = CompletableDeferred()
      chat.setSessionModel("main", "openai/gpt-5.6-sol")
      gateway.settingsPatchStarted?.await()
      chat.handleGatewayEvent("health", null)
      runCurrent()

      assertTrue(gateway.sentMessages.isEmpty())
      assertEquals(ChatOutboxStatus.Queued, chat.singleOutboxStatus())

      gateway.settingsPatchGate?.complete(Unit)
      advanceUntilIdle()
      assertEquals(listOf("queued"), gateway.sentMessages)
    }

  @Test
  fun reconnectFlushWaitsForQueuedRowsOwnerAfterVisibleOwnerChanges() =
    outboxTest {
      val chat = controller()
      chat.load("custom", ownerAgentId = "agent-a")
      advanceUntilIdle()
      assertTrue(chat.sendMessageAwaitAcceptance(message = "owned by agent a", thinkingLevel = "off", attachments = emptyList()))

      gateway.online = true
      gateway.settingsPatchStarted = CompletableDeferred()
      gateway.settingsPatchGate = CompletableDeferred()
      chat.setSessionModel("custom", "openai/gpt-5.6-sol")
      gateway.settingsPatchStarted?.await()

      chat.switchSession("custom", ownerAgentId = "agent-b")
      runCurrent()
      chat.handleGatewayEvent("health", null)
      runCurrent()

      assertTrue(gateway.sentMessages.isEmpty())
      assertEquals(ChatOutboxStatus.Queued, chat.singleOutboxStatus())

      gateway.settingsPatchGate?.complete(Unit)
      advanceUntilIdle()
      assertEquals(listOf("owned by agent a"), gateway.sentMessages)
      assertEquals(listOf("agent-a"), gateway.sentAgentIds)
    }

  @Test
  fun reconnectFlushResumesAfterNewerPendingSessionSettingSucceeds() =
    outboxTest {
      val chat = controller()
      chat.load("main")
      advanceUntilIdle()
      assertTrue(chat.sendMessageAwaitAcceptance(message = "queued", thinkingLevel = "high", attachments = emptyList()))

      gateway.online = true
      gateway.settingsPatchStarted = CompletableDeferred()
      gateway.settingsPatchGate = CompletableDeferred()
      gateway.settingsPatchFailures += IllegalStateException("first patch rejected")
      gateway.settingsPatchFailures += null
      chat.setSessionModel("main", "anthropic/claude-fable-5")
      gateway.settingsPatchStarted?.await()
      chat.setSessionModel("main", "openai/gpt-5.6-sol")
      chat.handleGatewayEvent("health", null)
      runCurrent()

      assertTrue(gateway.sentMessages.isEmpty())
      gateway.settingsPatchGate?.complete(Unit)
      advanceUntilIdle()

      assertEquals(listOf("queued"), gateway.sentMessages)
      assertTrue(chat.outboxItems.value.isEmpty())
    }

  @Test
  fun knownAdmissionAcksWithRunIdsRemoveRows() =
    runTest {
      for (status in listOf("started", "in_flight", "ok")) {
        val gateway = FakeGateway()
        val outbox = TestCommandOutbox(this)
        val historyAfterAck = CompletableDeferred<Unit>()
        val releaseHistory = CompletableDeferred<Unit>()
        val chat =
          controller(backgroundScope, gateway, outbox) { method, params ->
            if (method == "chat.history" && gateway.sentMessages.isNotEmpty()) {
              historyAfterAck.complete(Unit)
              releaseHistory.await()
            }
            gateway.request(method, params)
          }
        chat.load("main")
        runCurrent()
        chat.sendMessageAwaitAcceptance(
          message = status,
          thinkingLevel = "off",
          attachments = emptyList(),
        )

        gateway.online = true
        gateway.sendResponse = { key -> """{"runId":"$key","status":"$status"}""" }
        val beforeAckTime = testScheduler.currentTime
        try {
          chat.handleGatewayEvent("health", null)
          runCurrent()
          historyAfterAck.await()
          assertEquals("ACK settlement must not wait for recovery", beforeAckTime, testScheduler.currentTime)
          assertEquals(if (status == "ok") 0 else 1, chat.pendingRunCount.value)
          assertEquals(ChatOutboxStatus.Accepted, outbox.singleStatus())
        } finally {
          releaseHistory.complete(Unit)
        }
        runCurrent()
        chat.outboxItems.first { it.isEmpty() }
        assertEquals(listOf(status), gateway.sentMessages)
        assertTrue(chat.outboxItems.value.isEmpty())
      }
    }

  @Test
  fun failedAcceptedPersistenceRearmsRecoveryBeforeYoungerRows() =
    outboxTest {
      val chat = controller()
      chat.load("main")
      advanceUntilIdle()
      chat.send("accepted")
      chat.send("younger")

      // The acknowledged transition to accepted cannot be made durable; the flush must stop
      // before younger rows instead of advancing past an ambiguous head still marked sending.
      gateway.echoDeliveredSendsInHistory = false
      outbox.acceptedStatusUpdateFailure = IllegalStateException("storage unavailable")
      gateway.online = true
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()

      assertEquals(listOf("accepted"), gateway.sentMessages)
      assertFalse(chat.healthOk.value)
      assertEquals(ChatOutboxStatus.Sending, outbox.statusFor("accepted"))
      assertEquals(ChatOutboxStatus.Queued, outbox.statusFor("younger"))

      outbox.acceptedStatusUpdateFailure = null
      chat.handleGatewayEvent("health", null)
      // Bounded advance: enough for recovery, the flush, and its reconcile passes, but before
      // the pending-run timeout would park the still-unproven younger send.
      advanceTimeBy(5_000)
      runCurrent()

      // The re-armed recovery sweep parks the interrupted head for review and the younger row
      // proceeds; the parked head no longer blocks the session.
      assertEquals(listOf("accepted", "younger"), gateway.sentMessages)
      val parked = outbox.rows().values.first { it.text == "accepted" }
      assertEquals(ChatOutboxStatus.Failed, parked.status)
      assertEquals(OUTBOX_DELIVERY_UNCONFIRMED_ERROR, parked.lastError)
      assertEquals(ChatOutboxStatus.Accepted, outbox.statusFor("younger"))
    }

  @Test
  fun reconnectGatesActiveSessionThinkingAndFailsOpenForOtherSessions() =
    outboxTest {
      val now = System.currentTimeMillis()
      // Gating reads the session catalog published by models.list,
      // so hydrate first (empty queue) and seed the rows afterwards; the flush loop re-reads
      // the outbox on each health transition.
      gateway.metadataModelsJson =
        """[{"id":"plain","name":"Plain","provider":"openai","available":true,"input":["text"],"reasoning":false,"thinkingLevels":[]}]"""
      val chat = controller()
      gateway.online = true
      chat.load("main")
      advanceUntilIdle()

      seed(
        id = "active",
        text = "active session",
        createdAtMs = now,
        thinkingLevel = "high",
        status = ChatOutboxStatus.Failed,
        lastError = "retry manually",
      )
      seed(
        id = "other",
        text = "unknown session",
        createdAtMs = now + 1,
        sessionKey = "other-session",
        thinkingLevel = "medium",
      )
      assertTrue(chat.setSessionModelAwait("main", "openai/plain"))
      // Drop health via a transport failure mid-flush: unlike a disconnect this keeps the
      // hydrated catalog, which is the state where the flush gate has data to act on.
      gateway.sendFailureBeforeDispatch = GatewayRequestNotEnqueued("gateway send failed")
      runCurrent()
      assertTrue(chat.outboxItems.value.any { it.id == "active" })
      chat.retryOutboxCommand("active")
      advanceUntilIdle()
      assertFalse(chat.healthOk.value)

      gateway.sendFailureBeforeDispatch = null
      chat.handleGatewayEvent("health", null)
      advanceTimeBy(1_000)
      runCurrent()

      // retryOutboxCommand refreshes the active row's createdAt, so the untouched
      // unknown-session row flushes first in createdAt order.
      assertEquals(listOf("unknown session", "active session"), gateway.sentMessages)
      assertEquals(listOf("medium", "off"), gateway.sentThinkingLevels)
      assertFalse(outbox.rows().containsKey("active"))
      assertEquals(ChatOutboxStatus.Accepted, outbox.rows().getValue("other").status)
    }

  @Test
  fun mainAliasRowsFlushToCanonicalMainSessionAfterHello() =
    outboxTest {
      val chat = controller()
      chat.load("main")
      advanceUntilIdle()
      chat.sendMessageAwaitAcceptance(message = "queued pre-hello", thinkingLevel = "off", attachments = emptyList())
      val queuedRow = chat.outboxItems.value.single()
      assertEquals("main", queuedRow.sessionKey)

      // Gateway hello announces the canonical main session key, then health recovers.
      gateway.online = true
      chat.applyMainSessionKey("agent:main:main")
      advanceUntilIdle()
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()

      assertEquals(listOf("agent:main:main"), gateway.sentSessionKeys)
      assertTrue(chat.outboxItems.value.isEmpty())
    }

  @Test
  fun queuedRowsStayWithTheirGatewayAcrossSwitchAndFlushAfterSwitchBack() =
    outboxTest {
      var activeScope = ChatCacheScope(gatewayId = "gateway-a", connectionGeneration = 1L)
      val chat = controller(cacheScope = { activeScope })
      chat.load("main")
      advanceUntilIdle()
      chat.sendMessageAwaitAcceptance(message = "gateway A queued", thinkingLevel = "off", attachments = emptyList())
      val queuedId =
        chat.outboxItems.value
          .single()
          .id

      val loadEntered = CompletableDeferred<Unit>()
      val releaseLoad = CompletableDeferred<Unit>()
      outbox.loadGate = LoadGate(remainingLoads = 0, entered = loadEntered, release = releaseLoad)
      chat.onDisconnected("Offline")
      runCurrent()
      loadEntered.await()
      try {
        // Explicit invalidation also retires reads when the same endpoint/scope is still selected.
        chat.onGatewayScopeChanging()
        assertTrue(chat.outboxItems.value.isEmpty())
        releaseLoad.complete(Unit)
        advanceUntilIdle()
        assertTrue("Retired publication repopulated a cleared Gateway", chat.outboxItems.value.isEmpty())
      } finally {
        releaseLoad.complete(Unit)
      }

      activeScope = ChatCacheScope(gatewayId = "gateway-b", connectionGeneration = 2L)
      chat.onDisconnected("Offline")
      gateway.online = true
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()
      assertTrue(gateway.sentMessages.isEmpty())
      assertTrue(chat.outboxItems.value.isEmpty())
      assertEquals(listOf(queuedId), outbox.load("gateway-a").map { it.id })
      assertTrue(outbox.load("gateway-b").isEmpty())

      activeScope = ChatCacheScope(gatewayId = "gateway-a", connectionGeneration = 3L)
      chat.onGatewayScopeChanging()
      chat.onDisconnected("Offline")
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()
      assertEquals(listOf("gateway A queued"), gateway.sentMessages)
      assertTrue(outbox.load("gateway-a").isEmpty())
    }

  @Test
  fun terminalFailureAcksFailUnconfirmedWithoutReplay() =
    runTest {
      val responses =
        listOf<(String) -> String>(
          { key -> """{"runId":"$key","status":"error"}""" },
          { key -> """{"runId":"$key","status":"timeout"}""" },
          { _ -> """{"status":"error"}""" },
          { _ -> """{"status":"timeout"}""" },
        )

      for ((index, response) in responses.withIndex()) {
        val gateway = FakeGateway()
        val outbox = TestCommandOutbox(this)
        val chat = controller(this, gateway, outbox)
        chat.load("main")
        advanceUntilIdle()
        chat.sendMessageAwaitAcceptance(message = "terminal-$index", thinkingLevel = "off", attachments = emptyList())

        gateway.online = true
        gateway.sendResponse = response
        chat.handleGatewayEvent("health", null)
        advanceUntilIdle()

        val failed = chat.outboxItems.value.single()
        assertEquals(ChatOutboxStatus.Failed, failed.status)
        assertEquals(0, failed.retryCount)
        assertEquals(OUTBOX_DELIVERY_UNCONFIRMED_ERROR, failed.lastError)
        assertEquals(1, gateway.sentMessages.size)
        assertTrue(chat.healthOk.value)

        chat.handleGatewayEvent("health", null)
        advanceUntilIdle()
        assertEquals(1, gateway.sentMessages.size)
      }
    }

  @Test
  fun acknowledgedFailureKeepsGatewayOnlineAndFlushesLaterRows() =
    outboxTest {
      val chat = controller()
      chat.load("main")
      advanceUntilIdle()
      chat.send("fails")
      chat.send("continues")

      gateway.online = true
      gateway.sendResponse = { key ->
        if (gateway.sentMessages.size == 1) {
          """{"runId":"$key","status":"error"}"""
        } else {
          """{"runId":"$key","status":"started"}"""
        }
      }
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()

      assertTrue(chat.healthOk.value)
      assertEquals(listOf("fails", "continues"), gateway.sentMessages)
      val failed = chat.outboxItems.value.single()
      assertEquals("fails", failed.text)
      assertEquals(ChatOutboxStatus.Failed, failed.status)
      assertEquals(OUTBOX_DELIVERY_UNCONFIRMED_ERROR, failed.lastError)
    }

  @Test
  fun failedFailurePersistenceStopsBeforeYoungerRows() =
    outboxTest {
      val chat = controller()
      chat.load("main")
      advanceUntilIdle()
      chat.send("ambiguous")
      chat.send("younger")

      outbox.failedStatusUpdateFailure = IllegalStateException("storage unavailable")
      gateway.online = true
      gateway.sendResponse = { key -> """{"runId":"$key","status":"error"}""" }
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()

      assertEquals(listOf("ambiguous"), gateway.sentMessages)
      assertFalse(chat.healthOk.value)
      assertEquals(ChatOutboxStatus.Sending, outbox.statusFor("ambiguous"))
      assertEquals(ChatOutboxStatus.Queued, outbox.statusFor("younger"))

      outbox.failedStatusUpdateFailure = null
      gateway.sendResponse = { key -> """{"runId":"$key","status":"started"}""" }
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()

      assertEquals(listOf("ambiguous", "younger"), gateway.sentMessages)
      val recovered = chat.outboxItems.value.single()
      assertEquals("ambiguous", recovered.text)
      assertEquals(ChatOutboxStatus.Failed, recovered.status)
      assertEquals(OUTBOX_DELIVERY_UNCONFIRMED_ERROR, recovered.lastError)

      val restarted = controller()
      restarted.handleGatewayEvent("health", null)
      advanceUntilIdle()
      assertEquals(listOf("ambiguous", "younger"), gateway.sentMessages)
      assertEquals(ChatOutboxStatus.Failed, restarted.singleOutboxStatus())
    }

  @Test
  fun failedClaimPersistenceStopsBeforeDispatch() =
    outboxTest {
      val chat = controller()
      chat.load("main")
      advanceUntilIdle()
      chat.send("older")
      chat.send("younger")

      outbox.sendingStatusUpdateFailure = IllegalStateException("storage unavailable")
      gateway.online = true
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()

      assertTrue(gateway.sentMessages.isEmpty())
      assertFalse(chat.healthOk.value)
      assertEquals(
        listOf(ChatOutboxStatus.Queued, ChatOutboxStatus.Queued),
        outbox.rows().values.map { it.status },
      )

      outbox.sendingStatusUpdateFailure = null
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()

      assertEquals(listOf("older", "younger"), gateway.sentMessages)
      assertTrue(chat.outboxItems.value.isEmpty())
    }

  @Test
  fun failedNotDispatchedPersistenceRearmsRecoveryBeforeYoungerRows() =
    outboxTest {
      val chat = controller()
      chat.load("main")
      advanceUntilIdle()
      chat.send("older")
      chat.send("younger")

      outbox.queuedStatusUpdateFailure = IllegalStateException("storage unavailable")
      gateway.online = true
      gateway.sendFailureBeforeDispatch = GatewayRequestNotEnqueued("gateway send failed")
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()

      assertTrue(gateway.sentMessages.isEmpty())
      assertFalse(chat.healthOk.value)
      assertEquals(ChatOutboxStatus.Sending, outbox.statusFor("older"))
      assertEquals(ChatOutboxStatus.Queued, outbox.statusFor("younger"))

      outbox.queuedStatusUpdateFailure = null
      gateway.sendFailureBeforeDispatch = null
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()

      assertEquals(listOf("younger"), gateway.sentMessages)
      val recovered = chat.outboxItems.value.single()
      assertEquals("older", recovered.text)
      assertEquals(ChatOutboxStatus.Failed, recovered.status)
      assertEquals(OUTBOX_DELIVERY_UNCONFIRMED_ERROR, recovered.lastError)
    }

  @Test
  fun restartAdmissionRejectionResumesTheSameSendAfterReconnect() {
    for (liveSend in listOf(false, true)) {
      outboxTest {
        val chat = controller()
        gateway.online = liveSend
        chat.load("main")
        advanceUntilIdle()
        gateway.sendFailureAfterDispatch =
          GatewayRequestRejected(
            ErrorShape(
              code = "UNAVAILABLE",
              message = "Gateway is restarting",
              details =
                GatewayErrorDetails(
                  code = null,
                  canRetryWithDeviceToken = false,
                  recommendedNextStep = null,
                  reason = "gateway-restarting",
                  retryable = true,
                ),
            ),
          )
        chat.sendMessageAwaitAcceptance(message = "survive the restart", thinkingLevel = "off", attachments = emptyList())
        if (!liveSend) {
          gateway.online = true
          chat.handleGatewayEvent("health", null)
        }
        advanceUntilIdle()

        val queued = chat.outboxItems.value.single()
        assertEquals(ChatOutboxStatus.Queued, queued.status)
        assertEquals(0, queued.retryCount)
        assertEquals(listOf(queued.id), gateway.sentIdempotencyKeys)
        assertFalse(chat.healthOk.value)

        gateway.sendFailureAfterDispatch = null
        chat.handleGatewayEvent("health", null)
        advanceUntilIdle()

        assertEquals(listOf(queued.id, queued.id), gateway.sentIdempotencyKeys)
        assertTrue(chat.outboxItems.value.isEmpty())
        assertEquals(1, chat.messages.value.count { it.idempotencyKey == "${queued.id}:user" })
      }
    }
  }

  @Test
  fun transmittedGatewayRejectionNeverReplaysUntilExplicitRetryAcrossRestart() =
    outboxTest {
      val processJob = SupervisorJob()
      val processScope = CoroutineScope(coroutineContext + processJob)
      val first = controller(processScope)
      first.load("main")
      advanceUntilIdle()
      first.sendMessageAwaitAcceptance(message = "manual retry only", thinkingLevel = "off", attachments = emptyList())

      gateway.online = true
      gateway.sendFailureAfterDispatch =
        GatewayRequestRejected(ErrorShape(code = "UNAVAILABLE", message = "cached run failed"))
      first.handleGatewayEvent("health", null)
      advanceUntilIdle()

      val ambiguous = first.outboxItems.value.single()
      assertEquals(ChatOutboxStatus.Failed, ambiguous.status)
      assertEquals(0, ambiguous.retryCount)
      assertEquals(OUTBOX_DELIVERY_UNCONFIRMED_ERROR, ambiguous.lastError)
      assertEquals(1, gateway.sentMessages.size)
      assertTrue(first.healthOk.value)
      processJob.cancel()

      gateway.sendFailureAfterDispatch = null
      val restarted = controller()
      restarted.handleGatewayEvent("health", null)
      advanceUntilIdle()

      assertEquals(1, gateway.sentMessages.size)
      assertEquals(ChatOutboxStatus.Failed, restarted.singleOutboxStatus())

      restarted.retryOutboxCommand(ambiguous.id)
      advanceUntilIdle()
      assertEquals(listOf(ambiguous.id, ambiguous.id), gateway.sentIdempotencyKeys)
      assertTrue(restarted.outboxItems.value.isEmpty())
    }

  @Test
  fun stoppedInputsStayVisibleWithoutResending() =
    outboxTest {
      seed("in-history", "in-history", System.currentTimeMillis(), status = ChatOutboxStatus.Accepted)
      outbox.load("gateway-test")
      outbox.confirmBranchChange("gateway-test", ChatOutboxScope("main", "main"), "new-leaf", OUTBOX_BRANCH_CHANGED_ERROR)
      gateway.online = true
      val chat = controller()
      chat.load("main")
      advanceUntilIdle()
      assertTrue(
        chat.outboxItems.value
          .single()
          .parkedWasAccepted,
      )

      seed("not-in-history", "not-in-history", System.currentTimeMillis(), status = ChatOutboxStatus.Failed, lastError = OUTBOX_DELIVERY_UNCONFIRMED_ERROR)
      val writingStop = CompletableDeferred<Unit>()
      val releaseStop = CompletableDeferred<Unit>()
      outbox.beforeStoppedWrite = {
        writingStop.complete(Unit)
        releaseStop.await()
      }
      gateway.pendingInputsJson = """[{"runId":"in-history","state":"cancelled","endCause":"user-stop"}]"""
      chat.refresh()
      writingStop.await()
      chat.retryOutboxCommand("in-history")
      runCurrent()
      releaseStop.complete(Unit)
      advanceUntilIdle()
      assertEquals(ChatOutboxStatus.Stopped, outbox.rows().getValue("in-history").status)
      assertEquals(ChatOutboxStatus.Failed, outbox.statusFor("not-in-history"))

      gateway.sendFailureAfterDispatch =
        GatewayRequestRejected(
          ErrorShape("INVALID_REQUEST", "cancelled", GatewayErrorDetails(null, false, null, reason = "chat-input-cancelled", endCause = "user-stop")),
        )
      chat.retryOutboxCommand("not-in-history")
      advanceUntilIdle()
      assertEquals(ChatOutboxStatus.Stopped, outbox.statusFor("not-in-history"))
      assertEquals(listOf("not-in-history"), gateway.sentIdempotencyKeys)

      gateway.sendFailureAfterDispatch = null
      gateway.inputCustody = true
      gateway.cancelledRunId = "off-page"
      val now = System.currentTimeMillis()
      seed("off-page", "cancelled", now, status = ChatOutboxStatus.Failed, lastError = OUTBOX_DELIVERY_UNCONFIRMED_ERROR)
      seed("rejected", "invalid", now + 1)
      seed("next", "next", now + 2)
      gateway.sendResponse = { key ->
        if (key == "rejected") throw GatewayRequestRejected(ErrorShape("INVALID_REQUEST", "invalid message"))
        """{"runId":"$key","status":"ok"}"""
      }
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()
      val rows = outbox.rows()
      assertTrue(rows.getValue("off-page").canRetry)
      assertTrue(rows.getValue("rejected").canRetry)
      assertEquals(listOf("not-in-history", "rejected", "next"), gateway.sentIdempotencyKeys)
    }

  @Test
  fun failedKnownOwnerRowNeverSendsUntilExplicitRetry() =
    outboxTest {
      seed(
        id = "migrated-ambiguous",
        text = "possibly delivered before upgrade",
        createdAtMs = System.currentTimeMillis(),
        status = ChatOutboxStatus.Failed,
        lastError = OUTBOX_DELIVERY_UNCONFIRMED_ERROR,
      )
      val chat = controller()
      gateway.online = true
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()

      assertTrue(gateway.sentMessages.isEmpty())
      assertEquals(ChatOutboxStatus.Failed, chat.singleOutboxStatus())

      chat.retryOutboxCommand("migrated-ambiguous")
      advanceUntilIdle()
      assertEquals(listOf("migrated-ambiguous"), gateway.sentIdempotencyKeys)
      assertTrue(chat.outboxItems.value.isEmpty())
    }

  @Test
  fun notDispatchedKeepsRowQueuedForNextReconnectInsteadOfBurningAttempts() =
    outboxTest {
      val chat = controller()
      chat.load("main")
      advanceUntilIdle()
      chat.sendMessageAwaitAcceptance(message = "survives drops", thinkingLevel = "off", attachments = emptyList())

      gateway.online = true
      gateway.sendFailureBeforeDispatch = GatewayRequestNotEnqueued("gateway send failed")
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()

      // The frame never entered the socket queue, so reconnect may retry it automatically.
      val row = chat.outboxItems.value.single()
      assertEquals(ChatOutboxStatus.Queued, row.status)
      assertEquals(0, row.retryCount)
      assertTrue(gateway.sentMessages.isEmpty())
      assertFalse(chat.healthOk.value)

      gateway.sendFailureBeforeDispatch = null
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()

      assertEquals(listOf("survives drops"), gateway.sentMessages)
      assertTrue(chat.outboxItems.value.isEmpty())
    }

  @Test
  fun deletedUnknownOutcomeStillStopsBeforeYoungerRows() =
    outboxTest {
      val chat = controller()
      chat.load("main")
      advanceUntilIdle()
      chat.send("older")
      chat.send("younger")

      outbox.deleteOnFailedStatus = true
      gateway.online = true
      gateway.sendFailureAfterDispatch = GatewayRequestOutcomeUnknown("ack lost")
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()

      assertEquals(listOf("older"), gateway.sentMessages)
      assertFalse(chat.healthOk.value)
      assertEquals(listOf("younger"), chat.outboxItems.value.map { it.text })

      outbox.deleteOnFailedStatus = false
      gateway.sendFailureAfterDispatch = null
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()

      assertEquals(listOf("older", "younger"), gateway.sentMessages)
      assertTrue(chat.outboxItems.value.isEmpty())
    }

  @Test
  fun healthFlushRequestDuringActiveFlushIsDrainedAfterRelease() =
    outboxTest {
      val chat = controller()
      chat.load("main")
      advanceUntilIdle()
      chat.send("ambiguous")
      chat.send("younger")

      val finalPublishEntered = CompletableDeferred<Unit>()
      val releaseFinalPublish = CompletableDeferred<Unit>()
      outbox.onStatusUpdated = { status ->
        if (status == ChatOutboxStatus.Failed) {
          outbox.onStatusUpdated = null
          // The first load republishes Failed; the second is the owning flush's finally block.
          outbox.loadGate =
            LoadGate(
              remainingLoads = 1,
              entered = finalPublishEntered,
              release = releaseFinalPublish,
            )
        }
      }
      gateway.online = true
      gateway.sendFailureAfterDispatch = GatewayRequestOutcomeUnknown("ack lost")
      chat.handleGatewayEvent("health", null)
      runCurrent()
      finalPublishEntered.await()

      assertEquals(listOf("ambiguous"), gateway.sentMessages)
      assertFalse(chat.healthOk.value)
      gateway.sendFailureAfterDispatch = null
      chat.handleGatewayEvent("health", null)
      runCurrent()
      assertEquals(listOf("ambiguous"), gateway.sentMessages)

      releaseFinalPublish.complete(Unit)
      advanceUntilIdle()

      assertEquals(listOf("ambiguous", "younger"), gateway.sentMessages)
      val failed = chat.outboxItems.value.single()
      assertEquals("ambiguous", failed.text)
      assertEquals(ChatOutboxStatus.Failed, failed.status)
    }

  private suspend fun OutboxScenario.loseAckOfQueuedSend(
    message: String,
    openedChat: String? = null,
  ): Pair<ChatController, String> {
    gateway.inputCustody = true
    gateway.online = true
    val chat = controller()
    chat.load("main")
    advanceUntilIdle()
    gateway.online = false
    chat.onDisconnected("Offline")
    advanceUntilIdle()
    chat.sendMessageAwaitAcceptance(message = message, thinkingLevel = "off", attachments = emptyList())
    advanceUntilIdle()
    val id = outbox.rows().keys.single()
    assertTrue(gateway.sentMessages.isEmpty())
    openedChat?.let { chat.switchSession(it) }

    gateway.online = true
    gateway.sendFailureAfterDispatch = GatewayRequestOutcomeUnknown("ack lost")
    chat.handleGatewayEvent("health", null)
    advanceUntilIdle()
    assertEquals(listOf(id), gateway.sentIdempotencyKeys)
    return chat to id
  }

  @Test
  fun lostMessageIsSentAgainAsTheSameRequest() =
    outboxTest {
      val (chat, id) = loseAckOfQueuedSend("send once")
      assertEquals(ChatOutboxStatus.Accepted, outbox.singleStatus())

      gateway.sendFailureAfterDispatch = null
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()
      assertEquals(listOf(id, id), gateway.sentIdempotencyKeys)
      assertEquals(gateway.sentParams.first(), gateway.sentParams.last())
      assertTrue(outbox.rows().isEmpty())
    }

  @Test
  fun laterMessageWaitsForOneTheGatewayMayNotHave() =
    outboxTest {
      gateway.inputCustody = true
      gateway.online = true
      val chat = controller()
      chat.load("main")
      advanceUntilIdle()
      gateway.sendFailureAfterDispatch = GatewayRequestOutcomeUnknown("ack lost")
      assertTrue(chat.send("first"))
      runCurrent()
      gateway.sendFailureAfterDispatch = null
      assertTrue(chat.send("second"))
      advanceUntilIdle()
      assertEquals(listOf("first", "first", "second"), gateway.sentMessages)
      assertTrue(outbox.rows().isEmpty())
    }

  @Test
  fun lostMessageIsSentAgainWhileAnotherChatIsOpen() =
    outboxTest {
      val (chat, id) = loseAckOfQueuedSend("send once", openedChat = "agent:other:main")
      assertEquals(ChatOutboxStatus.Accepted, outbox.singleStatus())

      assertEquals("session-1", outbox.rows()[id]?.sentSessionId)
      gateway.sendFailureAfterDispatch = null
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()
      assertEquals(listOf(id, id), gateway.sentIdempotencyKeys)
      assertEquals(gateway.sentParams.first(), gateway.sentParams.last())
      assertTrue(outbox.rows().isEmpty())
    }

  @Test
  fun lostMessageIsNotSentIntoAReplacedSessionWhileAnotherChatIsOpen() =
    outboxTest {
      val (chat, id) = loseAckOfQueuedSend("send once", openedChat = "agent:other:main")
      gateway.sessionId = "session-2"
      gateway.sendFailureAfterDispatch = null
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()
      assertEquals(listOf(id), gateway.sentIdempotencyKeys)
      assertEquals(ChatOutboxStatus.Failed, outbox.singleStatus())
    }

  @Test
  fun preparedResendStopsWhenItsChatIsResetWhileAnotherChatIsOpen() =
    outboxTest {
      val (chat, id) = loseAckOfQueuedSend("send once")
      gateway.sendFailureAfterDispatch = null
      gateway.settingsPatchStarted = CompletableDeferred()
      gateway.settingsPatchGate = CompletableDeferred()
      chat.setSessionModel("main", "openai/gpt-5.6-sol")
      gateway.settingsPatchStarted?.await()
      chat.switchSession("agent:other:main")
      chat.handleGatewayEvent("health", null)
      advanceTimeBy(3_000)
      runCurrent()
      assertEquals(listOf(id), gateway.sentIdempotencyKeys)
      assertEquals(ChatOutboxStatus.Accepted, outbox.singleStatus())

      gateway.sessionId = "session-2"
      chat.handleGatewayEvent(
        "sessions.changed",
        """{"reason":"reset","sessionKey":"main","agentId":"main","session":{"key":"main","sessionId":"session-2"}}""",
      )
      runCurrent()
      gateway.settingsPatchGate?.complete(Unit)
      advanceUntilIdle()
      assertEquals(listOf(id), gateway.sentIdempotencyKeys)
      assertEquals(ChatOutboxStatus.Failed, outbox.singleStatus())
    }

  @Test
  fun messageTheGatewayAlreadyHasIsNotSentAgain() =
    outboxTest {
      val (chat, id) = loseAckOfQueuedSend("send once")
      gateway.consumedRunId = id
      gateway.sendFailureAfterDispatch = null
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()
      assertEquals(listOf(id), gateway.sentIdempotencyKeys)
      assertTrue(outbox.rows().isEmpty())
    }

  @Test
  fun lostMessageIsNotSentIntoAReplacedSession() =
    outboxTest {
      val (chat, id) = loseAckOfQueuedSend("send once")
      gateway.sessionId = "session-2"
      gateway.sendFailureAfterDispatch = null
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()
      assertEquals(listOf(id), gateway.sentIdempotencyKeys)
      assertEquals(ChatOutboxStatus.Failed, outbox.singleStatus())
    }

  private suspend fun OutboxScenario.stopBeforeResend(
    chat: ChatController,
    id: String,
  ) {
    gateway.sendFailureAfterDispatch = GatewayRequestNotEnqueued("socket closed")
    chat.handleGatewayEvent("health", null)
    advanceUntilIdle()
    assertEquals(listOf(id, id), gateway.sentIdempotencyKeys)
    gateway.sentIdempotencyKeys.clear()
    gateway.online = false
    chat.onDisconnected("Offline")
    advanceUntilIdle()
    gateway.sendFailureAfterDispatch = null
  }

  @Test
  fun waitingResendIsNotSentIntoAReplacedSession() =
    outboxTest {
      val (chat, id) = loseAckOfQueuedSend("send once")
      stopBeforeResend(chat, id)
      gateway.sessionId = "session-2"
      gateway.online = true
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()
      assertTrue(gateway.sentIdempotencyKeys.isEmpty())
      assertEquals(ChatOutboxStatus.Failed, outbox.singleStatus())
    }

  @Test
  fun waitingResendIsNotSentIntoAReplacedSessionWhileAnotherChatIsOpen() =
    outboxTest {
      val (chat, id) = loseAckOfQueuedSend("send once")
      stopBeforeResend(chat, id)
      chat.switchSession("agent:other:main")
      gateway.sessionId = "session-2"
      gateway.online = true
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()
      assertTrue(gateway.sentIdempotencyKeys.isEmpty())
    }

  @Test
  fun waitingResendIsNotSentOnceTheGatewayHasTheMessage() =
    outboxTest {
      val (chat, id) = loseAckOfQueuedSend("send once")
      gateway.echoDeliveredSendsInHistory = false
      stopBeforeResend(chat, id)
      gateway.consumedRunId = id
      gateway.online = true
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()
      assertTrue(gateway.sentIdempotencyKeys.isEmpty())
    }

  @Test
  fun messageTheGatewayStillHoldsIsNotSentAgain() =
    outboxTest {
      val (chat, id) = loseAckOfQueuedSend("send once")
      gateway.offPageRunId = id
      gateway.offPageQueued = false
      gateway.sendFailureAfterDispatch = null
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()
      assertEquals(listOf(id), gateway.sentIdempotencyKeys)
    }

  @Test
  fun unconfirmedSlashCommandIsNeverSentAgain() =
    outboxTest {
      val (chat, id) = loseAckOfQueuedSend("/btw what time is it")
      assertEquals(ChatOutboxStatus.Failed, outbox.singleStatus())
      gateway.sendFailureAfterDispatch = null
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()
      assertEquals(listOf(id), gateway.sentIdempotencyKeys)
    }

  @Test
  fun preparedResendStopsWhenTheGatewayReportsTheQueuedMessage() = checkPreparedResendStops(queued = true)

  @Test
  fun preparedResendStopsWhenTheGatewayReportsThePendingMessage() = checkPreparedResendStops(queued = false)

  private fun checkPreparedResendStops(queued: Boolean) =
    outboxTest {
      val (chat, id) = loseAckOfQueuedSend("send once")
      gateway.echoDeliveredSendsInHistory = false
      gateway.sendFailureAfterDispatch = null
      gateway.settingsPatchStarted = CompletableDeferred()
      gateway.settingsPatchGate = CompletableDeferred()
      chat.setSessionModel("main", "openai/gpt-5.6-sol")
      gateway.settingsPatchStarted?.await()
      chat.handleGatewayEvent("health", null)
      advanceTimeBy(3_000)
      runCurrent()
      assertEquals(listOf(id), gateway.sentIdempotencyKeys)

      gateway.offPageRunId = id
      gateway.offPageQueued = queued
      chat.refresh()
      runCurrent()
      gateway.settingsPatchGate?.complete(Unit)
      advanceTimeBy(3_000)
      runCurrent()
      assertEquals(listOf(id), gateway.sentIdempotencyKeys)

      gateway.offPageRunId = null
      gateway.consumedRunId = id
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()
      assertEquals(listOf(id), gateway.sentIdempotencyKeys)
      if (queued) assertTrue(outbox.rows().isEmpty())
    }

  @Test
  fun resendsThatNeverLeaveThePhoneDoNotUseUpTheLimit() =
    outboxTest {
      val (chat, id) = loseAckOfQueuedSend("send once")
      gateway.echoDeliveredSendsInHistory = false
      repeat(7) {
        gateway.sendFailureAfterDispatch = GatewayRequestNotEnqueued("socket closed")
        chat.handleGatewayEvent("health", null)
        advanceUntilIdle()
        gateway.online = false
        chat.onDisconnected("Offline")
        advanceUntilIdle()
        gateway.online = true
      }
      assertEquals(ChatOutboxStatus.Accepted, outbox.singleStatus())

      gateway.sendFailureAfterDispatch = null
      gateway.echoDeliveredSendsInHistory = true
      gateway.sentIdempotencyKeys.clear()
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()
      assertEquals(listOf(id), gateway.sentIdempotencyKeys)
    }

  @Test
  fun missingReceiptIsSentAgainAndThenLeftToTheUser() =
    outboxTest {
      gateway.inputCustody = true
      gateway.online = true
      gateway.echoDeliveredSendsInHistory = false
      val chat = controller()
      chat.load("main")
      advanceUntilIdle()
      chat.sendMessageAwaitAcceptance(message = "never recorded", thinkingLevel = "off", attachments = emptyList())
      repeat(20) {
        advanceUntilIdle()
        chat.handleGatewayEvent("health", null)
      }
      advanceUntilIdle()

      assertEquals(1, gateway.sentIdempotencyKeys.toSet().size)
      assertEquals(6, gateway.sentIdempotencyKeys.size)
      assertEquals(ChatOutboxStatus.Failed, outbox.singleStatus())
    }

  @Test
  fun droppedAckOnAnOlderGatewayWaitsForExplicitRetry() =
    outboxTest {
      val first = controller()
      first.load("main")
      advanceUntilIdle()
      first.sendMessageAwaitAcceptance(message = "send once", thinkingLevel = "off", attachments = emptyList())

      gateway.online = true
      gateway.sendFailureAfterDispatch = GatewayRequestOutcomeUnknown("ack lost")
      first.handleGatewayEvent("health", null)
      advanceUntilIdle()

      val ambiguous = first.outboxItems.value.single()
      assertEquals(listOf("send once"), gateway.sentMessages)
      assertFalse(first.healthOk.value)

      gateway.sendFailureAfterDispatch = null
      first.handleGatewayEvent("health", null)
      first.handleGatewayEvent("health", null)
      advanceUntilIdle()
      // Reconnect must not replay an ambiguous row; only the explicit retry below may dispatch it.
      assertEquals(1, gateway.sentMessages.size)
      assertEquals(ChatOutboxStatus.Failed, ambiguous.status)
      assertEquals(0, ambiguous.retryCount)
      assertEquals(OUTBOX_DELIVERY_UNCONFIRMED_ERROR, ambiguous.lastError)

      val restarted = controller()
      restarted.handleGatewayEvent("health", null)
      advanceUntilIdle()
      assertEquals(1, gateway.sentMessages.size)
      assertEquals(ChatOutboxStatus.Failed, restarted.singleOutboxStatus())

      // Checking an unconfirmed message neither resends it nor lets it be rewritten.
      assertEquals(ChatDeliveryCheck.NotFound, restarted.checkDelivery(ambiguous.id))
      restarted.retryOutboxCommand(ambiguous.id, "rewritten")
      advanceUntilIdle()
      assertEquals(1, gateway.sentMessages.size)
      assertEquals(ChatOutboxStatus.Failed, restarted.singleOutboxStatus())

      restarted.retryOutboxCommand(ambiguous.id)
      advanceUntilIdle()
      assertEquals(listOf(ambiguous.id, ambiguous.id), gateway.sentIdempotencyKeys)
      assertTrue(restarted.outboxItems.value.isEmpty())
    }

  @Test
  fun refusedMessageIsEditedAndSentOnceAsANewRequest() =
    outboxTest {
      val chat = controller()
      gateway.online = true
      chat.load("agent:main:main")
      advanceUntilIdle()
      gateway.sendFailureBeforeDispatch = GatewayRequestRejected(ErrorShape("INVALID_REQUEST", "message refused"))
      chat.sendMessageAwaitAcceptance("too long", "off", emptyList())
      advanceUntilIdle()
      val refused = chat.outboxItems.value.single()
      assertEquals(ChatOutboxStatus.Failed, refused.status)
      assertFalse(refused.deliveryUncertain)

      gateway.sendFailureBeforeDispatch = null
      chat.retryOutboxCommand(refused.id, "shorter")
      advanceUntilIdle()
      assertEquals(listOf("shorter"), gateway.sentMessages)
      assertFalse("The Gateway would repeat its refusal for the old ID", refused.id in gateway.sentIdempotencyKeys)
      assertTrue(chat.outboxItems.value.isEmpty())
    }

  @Test
  fun runIdOnlyAckFailsUnconfirmed() =
    outboxTest {
      val chat = controller()
      chat.load("main")
      advanceUntilIdle()
      chat.send("missing status")

      gateway.online = true
      gateway.sendResponse = { key -> """{"runId":"$key"}""" }
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()

      assertEquals(listOf("missing status"), gateway.sentMessages)
      val failed = chat.outboxItems.value.single()
      assertEquals(ChatOutboxStatus.Failed, failed.status)
      assertEquals(OUTBOX_DELIVERY_UNCONFIRMED_ERROR, failed.lastError)
      assertTrue(chat.healthOk.value)
    }

  @Test
  fun unknownOrMalformedAckFailsUnconfirmed() =
    runTest {
      val responses =
        listOf<(String) -> String>(
          { key -> """{"runId":"$key","status":"mystery"}""" },
          { key -> """{"runId":"$key","status":"accepted"}""" },
          { _ -> """{"status":"accepted"}""" },
          { _ -> """{"status":"started"}""" },
          { _ -> """{"status":"in_flight"}""" },
          { key -> """{"runId":"$key","status":42}""" },
          { key -> """{"runId":"$key","status":null}""" },
          { key -> """{"runId":"$key","status":" "}""" },
          { _ -> "not-json" },
        )

      for ((index, response) in responses.withIndex()) {
        val gateway = FakeGateway()
        val outbox = TestCommandOutbox(this)
        val chat = controller(this, gateway, outbox)
        chat.load("main")
        advanceUntilIdle()
        chat.sendMessageAwaitAcceptance(message = "unknown-$index", thinkingLevel = "off", attachments = emptyList())
        gateway.online = true
        gateway.sendResponse = response

        chat.handleGatewayEvent("health", null)
        advanceUntilIdle()

        val failed = chat.outboxItems.value.single()
        assertEquals(ChatOutboxStatus.Failed, failed.status)
        assertEquals(0, failed.retryCount)
        assertEquals(OUTBOX_DELIVERY_UNCONFIRMED_ERROR, failed.lastError)
        assertEquals(1, gateway.sentMessages.size)
        assertTrue(chat.healthOk.value)

        chat.handleGatewayEvent("health", null)
        advanceUntilIdle()
        assertEquals(1, gateway.sentMessages.size)
      }
    }

  @Test
  fun terminalSuccessAckWithoutRunIdFailsUnconfirmed() =
    outboxTest {
      val chat = controller()
      chat.load("main")
      advanceUntilIdle()
      chat.sendMessageAwaitAcceptance(message = "completed ack", thinkingLevel = "off", attachments = emptyList())

      gateway.online = true
      gateway.sendResponse = { _ -> """{"status":"ok"}""" }
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()

      assertEquals(listOf("completed ack"), gateway.sentMessages)
      val failed = chat.outboxItems.value.single()
      assertEquals(ChatOutboxStatus.Failed, failed.status)
      assertEquals(OUTBOX_DELIVERY_UNCONFIRMED_ERROR, failed.lastError)
      assertTrue(chat.healthOk.value)
    }

  @Test
  fun retryResetsFailedRowAndFlushesImmediately() =
    outboxTest {
      // Recent timestamp: the startup/flush expiry sweep must not expire this row.
      seed(
        id = "failed-row",
        text = "try me again",
        createdAtMs = System.currentTimeMillis(),
        status = ChatOutboxStatus.Failed,
        retryCount = 2,
        lastError = "boom",
      )
      val chat = controller()
      gateway.online = true
      chat.load("main")
      advanceUntilIdle()
      assertTrue(chat.healthOk.value)
      val seededRow = chat.outboxItems.value.single()
      assertEquals(ChatOutboxStatus.Failed, seededRow.status)

      chat.retryOutboxCommand("failed-row")
      advanceUntilIdle()

      assertEquals(listOf("failed-row"), gateway.sentIdempotencyKeys)
      assertTrue(chat.outboxItems.value.isEmpty())
    }

  @Test
  fun deleteRemovesQueuedRow() =
    outboxTest {
      val chat = controller()
      chat.load("main")
      advanceUntilIdle()
      chat.sendMessageAwaitAcceptance(message = "delete me", thinkingLevel = "off", attachments = emptyList())
      val queuedRow = chat.outboxItems.value.single()
      val id = queuedRow.id

      val loadEntered = CompletableDeferred<Unit>()
      val releaseLoad = CompletableDeferred<Unit>()
      outbox.loadGate = LoadGate(remainingLoads = 0, entered = loadEntered, release = releaseLoad)
      chat.onDisconnected("Offline")
      runCurrent()
      loadEntered.await()
      val publications = mutableListOf<List<String>>()
      val observer =
        launch(UnconfinedTestDispatcher()) {
          chat.outboxItems.collect { rows -> publications += rows.map { it.id } }
        }
      try {
        chat.deleteOutboxCommand(id)
        runCurrent()
        assertTrue(outbox.rows().isEmpty())
        assertTrue("Delete waited for an unrelated read", chat.outboxItems.value.isEmpty())
        publications.clear()
        releaseLoad.complete(Unit)
        advanceUntilIdle()

        assertTrue("Deleted input was republished: $publications", publications.none { id in it })
        assertTrue(outbox.rows().isEmpty())
      } finally {
        releaseLoad.complete(Unit)
        observer.cancel()
      }
    }

  @Test
  fun failedNewestOutboxLoadKeepsRowsUntilFreshRestoration() =
    outboxTest {
      seed("retained-row", "keep visible during storage failure", System.currentTimeMillis())
      val chat = controller()
      advanceUntilIdle()
      val retainedRows = chat.outboxItems.value
      assertEquals(listOf("retained-row"), retainedRows.map { it.id })
      assertTrue(chat.outboxPresentationRestored.value)

      val olderEntered = CompletableDeferred<Unit>()
      val releaseOlder = CompletableDeferred<Unit>()
      val newerEntered = CompletableDeferred<Unit>()
      val releaseNewer = CompletableDeferred<Unit>()
      outbox.loadGate = LoadGate(remainingLoads = 0, entered = olderEntered, release = releaseOlder)
      try {
        chat.onDisconnected("Offline")
        runCurrent()
        assertTrue("Older snapshot was not captured", olderEntered.isCompleted)
        olderEntered.await()

        outbox.loadGate = LoadGate(remainingLoads = 0, entered = newerEntered, release = releaseNewer)
        chat.onDisconnected("Offline")
        runCurrent()
        assertTrue("Newer load waited for an unrelated read", newerEntered.isCompleted)
        newerEntered.await()
        releaseNewer.completeExceptionally(IllegalStateException("storage unavailable"))
        runCurrent()
        assertEquals(retainedRows, chat.outboxItems.value)
        assertFalse(chat.outboxPresentationRestored.value)

        releaseOlder.complete(Unit)
        advanceUntilIdle()
        assertEquals(retainedRows, chat.outboxItems.value)
        assertFalse("Older success masked the latest load failure", chat.outboxPresentationRestored.value)

        chat.onDisconnected("Offline")
        advanceUntilIdle()
        assertEquals(retainedRows, chat.outboxItems.value)
        assertTrue(chat.outboxPresentationRestored.value)
        assertTrue(gateway.sentMessages.isEmpty())
      } finally {
        releaseOlder.complete(Unit)
        releaseNewer.complete(Unit)
      }
    }

  @Test
  fun flushBuildsTheRequestIdentityFromTheCurrentReplacementRowId() =
    outboxTest {
      seed(
        id = "replacement-client-id",
        text = "retry on the selected branch",
        createdAtMs = System.currentTimeMillis(),
      )
      val chat = controller()
      gateway.online = true
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()

      assertEquals(listOf("replacement-client-id"), gateway.sentIdempotencyKeys)
    }

  @Test
  fun queueFullRefusalSurfacesErrorWithoutQueueing() =
    outboxTest(capacity = 1) {
      val chat = controller()
      chat.load("main")
      advanceUntilIdle()
      assertTrue(chat.sendMessageAwaitAcceptance(message = "fits", thinkingLevel = "off", attachments = emptyList()))

      val accepted = chat.sendMessageAwaitAcceptance(message = "overflow", thinkingLevel = "off", attachments = emptyList())

      assertFalse(accepted)
      assertEquals(1, outbox.rows().size)
      val errorText = chat.errorText.value.orEmpty()
      assertTrue(errorText.contains("full"))
    }

  @Test
  fun sendingRowsBecomeDeliveryUnconfirmedOnControllerStartup() =
    outboxTest {
      // Recent timestamp: startup recovery must surface this row before any retry decision.
      seed(
        id = "interrupted",
        sessionKey = "agent:main:other",
        text = "crashed mid-send",
        createdAtMs = System.currentTimeMillis(),
        status = ChatOutboxStatus.Sending,
        retryCount = 1,
        lastError = "socket closed",
      )

      val chat = controller()
      advanceUntilIdle()

      val recovered = chat.outboxItems.value.single()
      assertEquals(ChatOutboxStatus.Failed, recovered.status)
      assertEquals(OUTBOX_DELIVERY_UNCONFIRMED_ERROR, recovered.lastError)
      assertEquals(1, recovered.retryCount)

      seed(id = "next", sessionKey = "agent:main:other", text = "follow up", createdAtMs = recovered.createdAtMs + 1)
      gateway.inputCustody = true
      gateway.online = true
      gateway.offPageRunId = recovered.id
      gateway.offPageQueued = false
      chat.handleGatewayEvent("health", null)
      runCurrent()
      assertTrue(gateway.sentMessages.isEmpty())

      gateway.offPageRunId = null
      gateway.consumedRunId = recovered.id
      gateway.historyMessagesJson = """[{"role":"assistant","content":"later","timestamp":2,"__openclaw":{"id":"later"}}]"""
      gateway.branchesJson = """[{"leafEntryId":"later","headline":"Current","messageCount":2,"active":true}]"""
      gateway.sendFailureAfterDispatch =
        GatewayRequestRejected(ErrorShape("INVALID_REQUEST", "branch changed", GatewayErrorDetails(null, false, null, reason = "active-leaf-changed")))
      advanceUntilIdle()
      assertEquals(listOf("earlier-event"), gateway.sentLeaves)
      val parked = chat.outboxItems.value.single()
      assertEquals("follow up", parked.text)
      assertEquals(OUTBOX_BRANCH_CHANGED_ERROR, chatOutboxDisplayError(parked.lastError))

      gateway.sendFailureAfterDispatch = null
      gateway.sendResponse = { key -> """{"runId":"$key","status":"ok"}""" }
      chat.retryOutboxCommand(parked.id)
      advanceUntilIdle()
      assertEquals(listOf("earlier-event", "later"), gateway.sentLeaves)
      assertTrue(chat.outboxItems.value.isEmpty())
    }

  @Test
  fun startupRecoveryFinishesBeforeAHealthFlushCanClaimQueuedRows() =
    outboxTest {
      val recoveryGate = CompletableDeferred<Unit>()
      outbox.recoveryGate = recoveryGate
      val now = System.currentTimeMillis()
      seed(
        id = "interrupted",
        text = "already dispatched",
        createdAtMs = now,
        status = ChatOutboxStatus.Sending,
        retryCount = 1,
      )
      seed(id = "queued", text = "send after recovery", createdAtMs = now + 1)

      val chat = controller()
      gateway.online = true
      chat.handleGatewayEvent("health", null)
      runCurrent()

      try {
        assertTrue(gateway.sentMessages.isEmpty())
        assertEquals(ChatOutboxStatus.Sending, outbox.rows().getValue("interrupted").status)
        assertEquals(ChatOutboxStatus.Queued, outbox.rows().getValue("queued").status)
      } finally {
        // Never strand the controller's child job if a pre-release assertion fails.
        recoveryGate.complete(Unit)
      }
      advanceUntilIdle()

      assertEquals(listOf("send after recovery"), gateway.sentMessages)
      assertEquals(ChatOutboxStatus.Failed, outbox.rows().getValue("interrupted").status)
      assertEquals(OUTBOX_DELIVERY_UNCONFIRMED_ERROR, outbox.rows().getValue("interrupted").lastError)
      assertFalse(outbox.rows().containsKey("queued"))
    }

  @Test
  fun startupRecoveryFailureBlocksFlushUntilRecoveryCanBeRetried() =
    outboxTest {
      val now = System.currentTimeMillis()
      seed(id = "interrupted", text = "possibly delivered", createdAtMs = now, status = ChatOutboxStatus.Sending)
      seed(id = "queued", text = "younger queued work", createdAtMs = now + 1)
      outbox.recoveryFailure = IllegalStateException("database unavailable")
      val chat = controller()

      gateway.online = true
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()

      assertFalse(chat.healthOk.value)
      assertTrue(gateway.sentMessages.isEmpty())
      assertEquals(ChatOutboxStatus.Sending, outbox.rows().getValue("interrupted").status)
      assertEquals(ChatOutboxStatus.Queued, outbox.rows().getValue("queued").status)

      outbox.recoveryFailure = null
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()

      assertEquals(ChatOutboxStatus.Failed, outbox.rows().getValue("interrupted").status)
      assertEquals(OUTBOX_DELIVERY_UNCONFIRMED_ERROR, outbox.rows().getValue("interrupted").lastError)
      assertEquals(listOf("younger queued work"), gateway.sentMessages)
      assertFalse(outbox.rows().containsKey("queued"))
    }

  @Test
  fun cancellationLeavesTheClaimForStartupRecoveryInsteadOfReplaying() =
    outboxTest {
      val processJob = SupervisorJob()
      val processScope = CoroutineScope(coroutineContext + processJob)
      val first = controller(processScope)
      first.load("main")
      advanceUntilIdle()
      first.sendMessageAwaitAcceptance(message = "interrupted send", thinkingLevel = "off", attachments = emptyList())

      gateway.online = true
      gateway.sendFailureAfterDispatch = CancellationException("process stopping")
      first.handleGatewayEvent("health", null)
      advanceUntilIdle()

      assertEquals(listOf("interrupted send"), gateway.sentMessages)
      assertEquals(ChatOutboxStatus.Sending, outbox.singleStatus())
      processJob.cancel()

      gateway.sendFailureAfterDispatch = null
      val restarted = controller()
      advanceUntilIdle()

      val recovered = restarted.outboxItems.value.single()
      assertEquals(ChatOutboxStatus.Failed, recovered.status)
      assertEquals(OUTBOX_DELIVERY_UNCONFIRMED_ERROR, recovered.lastError)
      restarted.handleGatewayEvent("health", null)
      advanceUntilIdle()
      assertEquals(1, gateway.sentMessages.size)
    }

  @Test
  fun staleQueuedRowsExpireToFailedInsteadOfSendingOnReconnect() =
    outboxTest {
      seed(id = "stale", text = "two days old", createdAtMs = System.currentTimeMillis() - OUTBOX_EXPIRY_MS)
      val chat = controller()
      gateway.online = true
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()

      assertTrue(gateway.sentIdempotencyKeys.isEmpty())
      val expired = chat.outboxItems.value.single()
      assertEquals(ChatOutboxStatus.Failed, expired.status)
      assertEquals(OUTBOX_EXPIRED_ERROR, expired.lastError)

      // Retrying an expired row refreshes its createdAt, so the flush sweep cannot
      // immediately re-expire it and the send actually happens.
      chat.retryOutboxCommand("stale")
      advanceUntilIdle()
      assertEquals(listOf("stale"), gateway.sentIdempotencyKeys)
      assertTrue(chat.outboxItems.value.isEmpty())
    }

  @Test
  fun sessionDeleteEventPurgesThatSessionsOutboxRows() =
    outboxTest {
      seed(
        id = "doomed-session-row",
        text = "orphaned",
        createdAtMs = 5,
        sessionKey = "agent:old:main",
        ownerAgentId = "old",
      )
      val chat = controller()
      advanceUntilIdle()

      chat.handleGatewayEvent(
        "sessions.changed",
        """{"reason":"delete","sessionKey":"agent:old:main"}""",
      )
      advanceUntilIdle()

      assertEquals(listOf("agent:old:main"), outbox.deletedSessions)
      assertTrue(chat.outboxItems.value.isEmpty())
    }

  @Test
  fun offlineAttachmentSendsQueueDurablyWithByteRecovery() =
    outboxTest {
      val chat = controller()
      chat.load("main")
      advanceUntilIdle()

      val imageBytes = byteArrayOf(1, 2, 3, 4)
      val voiceBytes = byteArrayOf(9, 8, 7)
      val accepted =
        chat.sendMessageAwaitAcceptance(
          message = "with media",
          thinkingLevel = "off",
          attachments =
            listOf(
              OutgoingAttachment(
                type = "image",
                mimeType = "image/jpeg",
                fileName = "a.jpg",
                base64 =
                  java.util.Base64
                    .getEncoder()
                    .encodeToString(imageBytes),
              ),
              OutgoingAttachment(
                type = "audio",
                mimeType = "audio/mp4",
                fileName = "note.m4a",
                base64 =
                  java.util.Base64
                    .getEncoder()
                    .encodeToString(voiceBytes),
                durationMs = 1200L,
              ),
            ),
        )

      assertTrue(accepted)
      val queued = chat.outboxItems.value.single()
      assertEquals(ChatOutboxStatus.Queued, queued.status)
      assertEquals(listOf("a.jpg", "note.m4a"), queued.attachments.map { it.fileName })
      assertEquals(1200L, queued.attachments[1].durationMs)
      // Exact bytes survive the round trip into durable storage.
      val loaded = outbox.loadAttachments(queued.id)
      assertTrue(imageBytes.contentEquals(loaded[0].bytes))
      assertTrue(voiceBytes.contentEquals(loaded[1].bytes))
      // The queued bubble's thumbnail reads the stored photo; audio never feeds an image preview.
      assertTrue(imageBytes.contentEquals(chat.loadOutboxImagePreview(queued.attachments[0])))
      assertNull(chat.loadOutboxImagePreview(queued.attachments[1]))

      // Reconnect flushes the attachment payload with the captured metadata.
      gateway.online = true
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()
      assertEquals(listOf(listOf("a.jpg", "note.m4a")), gateway.sentAttachmentFileNames)
      assertTrue(chat.outboxItems.value.isEmpty())
      assertTrue(outbox.attachments().isEmpty())
    }

  @Test
  fun historyProofRetiresRowAndTheCanonicalCopyIsTheOnlyBubble() =
    outboxTest {
      val chat = controller()
      chat.load("main")
      advanceUntilIdle()

      chat.sendMessageAwaitAcceptance(message = "queued text", thinkingLevel = "off", attachments = emptyList())
      val queuedRow = chat.outboxItems.value.single()
      val queuedId = queuedRow.id

      gateway.online = true
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()

      assertTrue(chat.outboxItems.value.isEmpty())
      val userCopies = chat.messages.value.filter { message -> message.content.any { it.text == "queued text" } }
      assertEquals(1, userCopies.size)
      assertEquals("$queuedId:user", userCopies.single().idempotencyKey)
    }

  @Test
  fun acceptedRowSurvivesUntilCanonicalHistoryConfirmsIt() =
    outboxTest {
      val chat = controller()
      chat.load("main")
      advanceUntilIdle()

      chat.sendMessageAwaitAcceptance(message = "await proof", thinkingLevel = "off", attachments = emptyList())
      val queuedId =
        chat.outboxItems.value
          .single()
          .id

      // The gateway acks the send, but history lags: the durable row must not be deleted on
      // the ACK alone, or a gateway crash before the transcript write would lose the message.
      gateway.echoDeliveredSendsInHistory = false
      gateway.online = true
      chat.handleGatewayEvent("health", null)
      runCurrent()

      assertEquals(listOf(queuedId), gateway.sentIdempotencyKeys)
      assertEquals(ChatOutboxStatus.Accepted, outbox.rows().getValue(queuedId).status)

      // Canonical history catches up and retires the row.
      gateway.echoDeliveredSendsInHistory = true
      chat.refresh()
      advanceUntilIdle()
      assertFalse(outbox.rows().containsKey(queuedId))
    }

  @Test
  fun healthySendsAreJournaledBeforeDispatchAndRetiredByHistoryProof() =
    outboxTest {
      val chat = controller()
      gateway.online = true
      chat.load("main")
      advanceUntilIdle()
      assertTrue(chat.healthOk.value)

      gateway.echoDeliveredSendsInHistory = false
      val accepted = chat.sendMessageAwaitAcceptance(message = "healthy send", thinkingLevel = "off", attachments = emptyList())
      runCurrent()

      assertTrue(accepted)
      // The dispatch used the durable row id as its idempotency key, and the row survives the
      // started ACK: only canonical history proof may retire it.
      val row = outbox.rows().values.single()
      assertEquals(ChatOutboxStatus.Accepted, row.status)
      assertEquals(listOf(row.id), gateway.sentIdempotencyKeys)
      assertEquals(1, chat.messages.value.count { it.idempotencyKey == "${row.id}:user" })

      gateway.echoDeliveredSendsInHistory = true
      chat.refresh()
      advanceUntilIdle()
      assertTrue(outbox.rows().isEmpty())
      assertEquals(1, chat.messages.value.count { it.idempotencyKey == "${row.id}:user" })
    }

  @Test
  fun processDeathDuringHealthyDispatchLeavesTheClaimForStartupRecovery() =
    outboxTest {
      val processJob = SupervisorJob()
      val processScope = CoroutineScope(coroutineContext + processJob)
      val first = controller(processScope)
      gateway.online = true
      first.load("main")
      advanceUntilIdle()

      gateway.sendFailureAfterDispatch = CancellationException("process died mid-send")
      runCatching { first.sendMessageAwaitAcceptance(message = "died in flight", thinkingLevel = "off", attachments = emptyList()) }
      processJob.cancel()

      // The row keeps its 'sending' claim; the next process surfaces it as delivery-unconfirmed
      // instead of silently replaying a possibly delivered dispatch.
      assertEquals(ChatOutboxStatus.Sending, outbox.singleStatus())
      gateway.sendFailureAfterDispatch = null
      gateway.echoDeliveredSendsInHistory = false
      val restarted = controller()
      restarted.handleGatewayEvent("health", null)
      advanceUntilIdle()
      val recovered = restarted.outboxItems.value.single()
      assertEquals(ChatOutboxStatus.Failed, recovered.status)
      assertEquals(OUTBOX_DELIVERY_UNCONFIRMED_ERROR, recovered.lastError)
      assertEquals(1, gateway.sentMessages.size)
    }

  @Test
  fun restartOrphanedAcceptedRowIsRetiredByHistoryProofWithoutResending() =
    outboxTest {
      val processJob = SupervisorJob()
      val processScope = CoroutineScope(coroutineContext + processJob)
      val first = controller(processScope)
      first.load("main")
      advanceUntilIdle()
      first.sendMessageAwaitAcceptance(message = "acked then killed", thinkingLevel = "off", attachments = emptyList())

      // Flush accepts the row, then the process dies before history could confirm it.
      gateway.echoDeliveredSendsInHistory = false
      gateway.online = true
      first.handleGatewayEvent("health", null)
      runCurrent()
      assertEquals(ChatOutboxStatus.Accepted, outbox.singleStatus())
      processJob.cancel()

      // The next process proves the turn against canonical history and retires the row
      // without a second dispatch, even though the ACK was never locally processed further.
      gateway.echoDeliveredSendsInHistory = true
      val restarted = controller()
      restarted.handleGatewayEvent("health", null)
      advanceUntilIdle()
      assertTrue(outbox.rows().isEmpty())
      assertEquals(1, gateway.sentIdempotencyKeys.size)
    }

  @Test
  fun restartOrphanedAcceptedRowWithoutHistoryProofParksForManualReview() =
    outboxTest {
      val processJob = SupervisorJob()
      val processScope = CoroutineScope(coroutineContext + processJob)
      val first = controller(processScope)
      first.load("main")
      advanceUntilIdle()
      first.sendMessageAwaitAcceptance(message = "acked but lost", thinkingLevel = "off", attachments = emptyList())

      gateway.echoDeliveredSendsInHistory = false
      gateway.online = true
      first.handleGatewayEvent("health", null)
      runCurrent()
      assertEquals(ChatOutboxStatus.Accepted, outbox.singleStatus())
      processJob.cancel()

      // The gateway lost the turn (crash between ACK and transcript write): an idle history
      // without the row's key parks it for explicit review instead of auto-retrying.
      val restarted = controller()
      restarted.handleGatewayEvent("health", null)
      advanceUntilIdle()
      val parked = restarted.outboxItems.value.single()
      assertEquals(ChatOutboxStatus.Failed, parked.status)
      assertEquals(OUTBOX_DELIVERY_UNCONFIRMED_ERROR, parked.lastError)
      assertEquals(1, gateway.sentIdempotencyKeys.size)

      // Explicit retry reuses the same idempotency key.
      restarted.retryOutboxCommand(parked.id)
      advanceUntilIdle()
      assertEquals(listOf(parked.id, parked.id), gateway.sentIdempotencyKeys)
    }

  @Test
  fun preHelloMainRowsArePinnedAtFirstDispatchAndNeverRetarget() =
    outboxTest {
      val chat = controller()
      chat.load("main")
      advanceUntilIdle()
      chat.sendMessageAwaitAcceptance(message = "pinned input", thinkingLevel = "off", attachments = emptyList())
      assertEquals(
        "main",
        outbox
          .rows()
          .values
          .single()
          .sessionKey,
      )

      // First dispatch resolves the alias against the hello-announced main session and pins it.
      gateway.echoDeliveredSendsInHistory = false
      gateway.sendFailureAfterDispatch = GatewayRequestOutcomeUnknown("ack lost")
      gateway.online = true
      chat.applyMainSessionKey("agent:main:main")
      advanceUntilIdle()
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()
      val parked = outbox.rows().values.single()
      assertEquals("agent:main:main", parked.sessionKey)
      assertEquals(ChatOutboxStatus.Failed, parked.status)

      // A later default-agent change must not redirect the captured input on retry.
      gateway.sendFailureAfterDispatch = null
      chat.applyMainSessionKey("agent:other:main")
      advanceUntilIdle()
      chat.retryOutboxCommand(parked.id)
      advanceUntilIdle()
      assertEquals(listOf("agent:main:main", "agent:main:main"), gateway.sentSessionKeys)
      assertEquals(listOf("main", "main"), gateway.sentAgentIds)
    }

  @Test
  fun preHelloAliasParksWhenCanonicalSessionBelongsToAnotherAgent() =
    outboxTest {
      val chat = controller()
      chat.load("main")
      advanceUntilIdle()
      assertTrue(chat.sendMessageAwaitAcceptance(message = "do not retarget", thinkingLevel = "off", attachments = emptyList()))

      gateway.online = true
      chat.applyMainSessionKey("agent:work:main")
      advanceUntilIdle()
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()

      assertTrue(gateway.sentMessages.isEmpty())
      val parked = outbox.rows().values.single()
      assertEquals(ChatOutboxStatus.Failed, parked.status)
      assertEquals(OUTBOX_OWNER_CHANGED_ERROR, parked.lastError)
    }

  @Test
  fun queuedCommandsThatDoNotRenameAutoSendOnReconnect() =
    outboxTest {
      val chat = controller()
      chat.load("main")
      advanceUntilIdle()
      // Older clients recorded a socket epoch even for plugins and read-only commands.
      seed(id = "old-command", text = "/help", createdAtMs = System.currentTimeMillis() - 1000L, gatedEpoch = 5L)
      assertTrue(chat.sendMessageAwaitAcceptance(message = "/name", thinkingLevel = "off", attachments = emptyList()))

      gateway.online = true
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()
      assertEquals(listOf("/help", "/name"), gateway.sentMessages)
    }

  @Test
  fun lateSideAnswerResolvesQuestionFirstSentAfterReconnect() =
    outboxTest {
      val key = "agent:main:side"
      var epoch = 1L
      val chat = controller(cacheScope = { ChatCacheScope("gateway-test", epoch) })
      chat.load(key)
      advanceUntilIdle()
      assertTrue(chat.send("/btw what changed?"))
      val rowId =
        outbox
          .rows()
          .values
          .single()
          .id

      epoch++
      gateway.online = true
      gateway.sendFailureAfterDispatch = GatewayRequestOutcomeUnknown("ack lost")
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()
      assertEquals(listOf(rowId), gateway.sentIdempotencyKeys)
      assertEquals(OUTBOX_DELIVERY_UNCONFIRMED_ERROR, outbox.rows().getValue(rowId).lastError)

      chat.handleGatewayEvent("chat.side_result", """{"kind":"btw","sessionKey":"$key","runId":"$rowId","text":"The build passed."}""")
      advanceUntilIdle()
      assertEquals(
        "The build passed.",
        chat.sideAnswers.value[
          chat.messages.value
            .single()
            .id,
        ],
      )
      assertTrue(outbox.rows().isEmpty())
      assertEquals(listOf(rowId), gateway.sentIdempotencyKeys)
    }

  @Test
  fun queuedRenameSendsWhenManualNameIsUnchangedOrAlreadyDesired() =
    outboxTest {
      val key = "agent:main:rename"
      val chat = controller()
      gateway.online = true
      chat.load(key)
      advanceUntilIdle()
      for (current in listOf(null, "Wanted")) {
        gateway.online = false
        chat.onDisconnected("offline")
        assertTrue(chat.send("/NAME: Wanted"))
        assertEquals(
          ChatOutboxStatus.Queued,
          outbox
            .rows()
            .values
            .single()
            .status,
        )
        gateway.sessionSettings["main" to key] = buildJsonObject { current?.let { put("label", JsonPrimitive(it)) } }
        gateway.online = true
        chat.handleGatewayEvent("health", null)
        advanceUntilIdle()
        assertTrue(outbox.rows().isEmpty())
      }
      assertEquals(listOf("/NAME: Wanted", "/NAME: Wanted"), gateway.sentMessages)
    }

  @Test
  fun reconnectDuringOnlineRenameClaimChecksTheNewTitleBeforeSending() =
    outboxTest {
      val key = "agent:main:rename"
      val chat = controller()
      gateway.online = true
      chat.load(key)
      advanceUntilIdle()
      outbox.claimGate = CompletableDeferred()
      val send = launch { assertTrue(chat.send("/name Wanted")) }
      runCurrent()
      gateway.online = false
      chat.onDisconnected("offline")
      gateway.sessionSettings["main" to key] = buildJsonObject { put("label", JsonPrimitive("Desktop")) }
      gateway.online = true
      outbox.claimGate?.complete(Unit)
      send.join()
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()
      assertTrue(gateway.sentMessages.isEmpty())
      assertEquals(
        OUTBOX_RENAME_CHANGED_ERROR,
        outbox
          .rows()
          .values
          .single()
          .lastError,
      )
    }

  @Test
  fun restoredRenameNeedsRetryEvenWithFreshHistory() =
    outboxTest {
      val key = "agent:main:rename"
      seed(id = "restored", text = "/name Offline", sessionKey = key, createdAtMs = System.currentTimeMillis())
      val chat = controller()
      gateway.online = true
      chat.load(key)
      advanceUntilIdle()
      assertEquals(OUTBOX_RENAME_UNVERIFIED_ERROR, outbox.rows().getValue("restored").lastError)
      assertTrue(gateway.sentMessages.isEmpty())
      gateway.online = false
      chat.onDisconnected("offline")
      chat.retryOutboxCommand("restored")
      advanceUntilIdle()
      assertEquals(ChatOutboxStatus.Queued, outbox.rows().getValue("restored").status)
      assertTrue(gateway.sentMessages.isEmpty())
      gateway.online = true
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()
      assertEquals(listOf("restored"), gateway.sentIdempotencyKeys)
    }

  @Test
  fun sendClaimedAcrossSessionRoundTripRestoresRunIntoRevisitedChat() =
    outboxTest {
      val chat = controller()
      gateway.online = true
      gateway.echoDeliveredSendsInHistory = false
      chat.load("agent:main:main")
      advanceUntilIdle()

      outbox.claimGate = CompletableDeferred()
      var accepted: Boolean? = null
      val send =
        launch {
          accepted =
            chat.sendMessageAwaitAcceptance(
              message = "captured main turn",
              thinkingLevel = "off",
              attachments = emptyList(),
              expectedOwner =
                ChatComposerOwner(
                  gatewayStableId = "gateway-test",
                  agentId = "main",
                  sessionKey = "agent:main:main",
                ),
            )
        }
      runCurrent()

      // The final owner values match the captured values, but this is a new UI generation.
      chat.switchSession("agent:other:main")
      chat.switchSession("agent:main:main")
      outbox.claimGate?.complete(Unit)
      send.join()
      runCurrent()

      assertEquals(true, accepted)
      assertEquals(listOf("agent:main:main"), gateway.sentSessionKeys)
      assertTrue(chat.messages.value.any { message -> message.content.any { it.text == "captured main turn" } })
      assertEquals(1, chat.pendingRunCount.value)
      assertNull(chat.errorText.value)
    }

  @Test
  fun waitingMessagesLeaveOneAtATimeWithTheirLatestText() =
    outboxTest {
      gateway.inputCustody = true
      val chat = controller()
      gateway.echoDeliveredSendsInHistory = false
      chat.load("agent:main:main")
      runCurrent()
      for (text in listOf("first", "second", "third", "fourth", "fifth")) assertTrue(chat.sendMessageAwaitAcceptance(text, "off", emptyList()))

      gateway.online = true
      chat.handleGatewayEvent("health", null)
      runCurrent()
      assertEquals(listOf("first"), gateway.sentMessages)

      val waiting = chat.outboxItems.value.filter { it.status == ChatOutboxStatus.Queued }
      assertTrue(chat.editQueuedMessage(waiting.first().id, "second, edited"))
      assertFalse(chat.editQueuedMessage(gateway.sentIdempotencyKeys.single(), "too late"))
      runCurrent()
      assertEquals(listOf("first"), gateway.sentMessages)

      fun recordSentMessages() {
        gateway.historyMessagesJson =
          gateway.sentMessages
            .zip(gateway.sentIdempotencyKeys) { text, key -> """{"role":"user","content":"$text","timestamp":1,"idempotencyKey":"$key:user"}""" }
            .joinToString(",", "[", "]")
      }

      // A finished reply and a stopped one each release exactly the next message.
      recordSentMessages()
      chat.handleGatewayEvent("chat", chatTerminalPayload("agent:main:main", gateway.sentIdempotencyKeys[0], 1))
      runCurrent()
      assertEquals(listOf("first", "second, edited"), gateway.sentMessages)
      recordSentMessages()
      chat.handleGatewayEvent("chat", chatTerminalPayload("agent:main:main", gateway.sentIdempotencyKeys[1], 1, state = "aborted"))
      runCurrent()
      assertEquals(listOf("first", "second, edited", "third"), gateway.sentMessages)

      // An older Gateway cannot confirm receipt, so what still waits leaves at once, in order.
      gateway.inputCustody = false
      chat.handleGatewayEvent("health", null)
      runCurrent()
      assertEquals(listOf("first", "second, edited", "third", "fourth", "fifth"), gateway.sentMessages)
    }

  @Test
  fun sendReachesTheRunningReplyOrWaitsForItAsChosen() =
    outboxTest {
      gateway.inputCustody = true
      var chat = controller()
      gateway.online = true
      gateway.echoDeliveredSendsInHistory = false
      chat.load("agent:main:main")
      runCurrent()

      suspend fun send(
        text: String,
        mode: ChatFollowUpMode = ChatFollowUpMode.Automatic,
      ) = assertTrue(chat.sendMessageAwaitAcceptance(text, "off", emptyList(), followUpMode = mode))

      send("question")
      send("default")
      send("later", ChatFollowUpMode.WaitForReply)
      send("behind the queue")
      send("now", ChatFollowUpMode.SendNow)
      send("/status")
      runCurrent()
      // Automatic leaves the choice to the chat; only an explicit choice names a mode.
      assertEquals(listOf("question" to null, "default" to null, "now" to "steer", "/status" to null), gateway.sentMessages.zip(gateway.sentQueueModes))

      // The choice belongs to the message, so it survives the app being closed.
      gateway.inFlightRunId = gateway.sentIdempotencyKeys.first()
      chat = controller()
      chat.load("agent:main:main")
      runCurrent()
      assertEquals(
        listOf("later" to "followup", "behind the queue" to null),
        chat.outboxItems.value
          .filter { it.status == ChatOutboxStatus.Queued }
          .map { it.text to it.delivery.queueMode },
      )
      gateway.inFlightRunId = null
    }

  @Test
  fun projectedSendAcrossSessionRoundTripIsReprojectedAfterAck() =
    outboxTest {
      val chat = controller()
      gateway.online = true
      gateway.echoDeliveredSendsInHistory = false
      gateway.sendGate = CompletableDeferred()
      chat.load("agent:main:main")
      advanceUntilIdle()

      val send =
        async {
          chat.sendMessageAwaitAcceptance(
            message = "already projected turn",
            thinkingLevel = "off",
            attachments = emptyList(),
            expectedOwner =
              ChatComposerOwner(
                gatewayStableId = "gateway-test",
                agentId = "main",
                sessionKey = "agent:main:main",
              ),
          )
        }
      runCurrent()
      assertEquals(1, chat.pendingRunCount.value)

      chat.switchSession("agent:other:main")
      chat.switchSession("agent:main:main")
      assertEquals(1, chat.pendingRunCount.value)
      gateway.sendGate?.complete(Unit)
      assertTrue(send.await())

      assertTrue(chat.messages.value.any { message -> message.content.any { it.text == "already projected turn" } })
      assertEquals(1, chat.pendingRunCount.value)
    }

  @Test
  fun ackReceivedInAnotherChatRestoresPendingRunWhenOwnerReturns() =
    outboxTest {
      val chat = controller()
      gateway.online = true
      gateway.sendGate = CompletableDeferred()
      chat.load("agent:main:main")
      advanceUntilIdle()

      var saved = false
      val send =
        async {
          chat.sendMessageAwaitAcceptance(
            message = "return after ack",
            thinkingLevel = "off",
            attachments = emptyList(),
            expectedOwner =
              ChatComposerOwner(
                gatewayStableId = "gateway-test",
                agentId = "main",
                sessionKey = "agent:main:main",
              ),
            onSaved = { saved = true },
          )
        }
      runCurrent()
      assertTrue("The editor is free before the Gateway answers", saved)
      chat.switchSession("agent:other:main")
      gateway.sendGate?.complete(Unit)
      assertTrue(send.await())
      assertEquals(0, chat.pendingRunCount.value)

      chat.switchSession("agent:main:main")

      assertEquals(1, chat.pendingRunCount.value)
      assertTrue(chat.messages.value.any { message -> message.content.any { it.text == "return after ack" } })
    }

  @Test
  fun hiddenAcceptedRunParksAfterItsReconciliationDeadline() =
    outboxTest {
      val chat = controller()
      gateway.online = true
      gateway.sendGate = CompletableDeferred()
      chat.load("agent:main:main")
      advanceUntilIdle()

      val send =
        async {
          chat.sendMessageAwaitAcceptance(
            message = "hidden accepted turn",
            thinkingLevel = "off",
            attachments = emptyList(),
            expectedOwner = ChatComposerOwner("gateway-test", "main", "agent:main:main"),
          )
        }
      runCurrent()
      chat.switchSession("agent:other:main")
      gateway.sendGate?.complete(Unit)
      assertTrue(send.await())
      assertEquals(ChatOutboxStatus.Accepted, outbox.singleStatus())

      advanceTimeBy(120_001)
      runCurrent()

      assertEquals(ChatOutboxStatus.Failed, outbox.singleStatus())
      chat.switchSession("agent:main:main")
      assertEquals(0, chat.pendingRunCount.value)
      assertTrue(chat.messages.value.none { message -> message.content.any { it.text == "hidden accepted turn" } })
    }

  @Test
  fun visibleAcceptedRunGetsADeadlineWhenItsOwnerIsHidden() =
    outboxTest {
      val chat = controller()
      gateway.online = true
      gateway.echoDeliveredSendsInHistory = false
      chat.load("agent:main:main")
      advanceUntilIdle()

      assertTrue(
        chat.sendMessageAwaitAcceptance(
          message = "visible then hidden turn",
          thinkingLevel = "off",
          attachments = emptyList(),
          expectedOwner = ChatComposerOwner("gateway-test", "main", "agent:main:main"),
        ),
      )
      assertEquals(1, chat.pendingRunCount.value)

      chat.switchSession("agent:other:main")
      advanceTimeBy(120_001)
      runCurrent()

      assertEquals(ChatOutboxStatus.Failed, outbox.singleStatus())
      chat.switchSession("agent:main:main")
      assertEquals(0, chat.pendingRunCount.value)
    }

  @Test
  fun queuedSendSurvivesLeavingItsChatUntilTheGatewaySettlesIt() =
    outboxTest {
      val chat = controller()
      gateway.online = true
      gateway.echoDeliveredSendsInHistory = false
      gateway.inFlightRunId = "earlier-run"
      chat.load("agent:main:main")
      runCurrent()

      assertTrue(chat.sendMessageAwaitAcceptance("queued then hidden", "off", emptyList()))
      runCurrent()
      val queuedId = gateway.sentIdempotencyKeys.single()
      gateway.offPageRunId = queuedId

      chat.switchSession("agent:other:main")
      gateway.receiptQueries.clear()
      advanceTimeBy(240_002)
      runCurrent()
      assertEquals(ChatOutboxStatus.Accepted, outbox.singleStatus())
      assertTrue(gateway.receiptQueries.any { it["sessionKey"] == JsonPrimitive("agent:main:main") })

      chat.switchSession("agent:main:main")
      runCurrent()
      assertEquals(1, chat.pendingRunCount.value)
      assertTrue(chat.messages.value.any { message -> message.content.any { it.text == "queued then hidden" } })
      assertTrue(chat.sendMessageAwaitAcceptance("next message", "off", emptyList()))
      runCurrent()
      assertEquals(listOf("queued then hidden", "next message"), gateway.sentMessages)

      chat.switchSession("agent:other:main")
      gateway.inFlightRunId = null
      gateway.offPageRunId = null
      gateway.consumedRunId = queuedId
      advanceTimeBy(120_001)
      runCurrent()
      val dropped = outbox.rows().values.single()
      assertEquals("next message", dropped.text)
      assertEquals(ChatOutboxStatus.Failed, dropped.status)

      chat.switchSession("agent:main:main")
      advanceTimeBy(121_000)
      runCurrent()
      assertEquals(0, chat.pendingRunCount.value)
      assertNull(chat.errorText.value)
      assertEquals(2, gateway.sentMessages.size)
    }

  @Test
  fun consumedHiddenFirstSendKeepsItsQueuedFollowUpOnTheSameBranch() =
    outboxTest {
      val chat = controller()
      gateway.online = true
      gateway.echoDeliveredSendsInHistory = false
      chat.load("agent:main:main")
      runCurrent()
      assertTrue(chat.sendMessageAwaitAcceptance("first in an empty chat", "off", emptyList()))
      assertTrue(chat.sendMessageAwaitAcceptance("follow-up", "off", emptyList()))
      runCurrent()
      val (firstId, followUpId) = gateway.sentIdempotencyKeys

      chat.switchSession("agent:other:main")
      gateway.consumedRunId = firstId
      gateway.offPageRunId = followUpId
      gateway.historyMessagesByAgent["main"] =
        """[{"role":"user","content":"first in an empty chat","timestamp":1,"idempotencyKey":"$firstId:user","__openclaw":{"id":"entry-first"}}]"""
      gateway.branchesJson = """[{"leafEntryId":"entry-first","headline":"Current","messageCount":1,"active":true}]"""
      advanceTimeBy(130_000)
      runCurrent()
      assertEquals(setOf(followUpId), outbox.rows().keys)

      chat.switchSession("agent:main:main")
      runCurrent()
      val followUp = outbox.rows().values.single()
      assertNull(followUp.lastError)
      assertEquals(ChatOutboxStatus.Accepted, followUp.status)

      gateway.offPageRunId = null
      gateway.consumedRunId = followUpId
      advanceTimeBy(121_000)
      runCurrent()
      assertTrue(outbox.rows().isEmpty())
      assertEquals(2, gateway.sentMessages.size)
    }

  @Test
  fun restartReplayKeepsCapturedDefaultAgentForUnscopedSession() =
    outboxTest {
      var defaultAgentId = "main"
      val first = controller(currentDefaultAgentId = { defaultAgentId })
      first.load("custom")
      advanceUntilIdle()

      assertTrue(first.sendMessageAwaitAcceptance(message = "owned offline", thinkingLevel = "off", attachments = emptyList()))
      assertEquals(
        "main",
        outbox
          .rows()
          .values
          .single()
          .ownerAgentId,
      )

      defaultAgentId = "other"
      val restarted =
        controller(
          cacheScope = { ChatCacheScope(gatewayId = "gateway-test", connectionGeneration = 2L) },
          currentDefaultAgentId = { defaultAgentId },
        )
      gateway.online = true
      restarted.handleGatewayEvent("health", null)
      advanceUntilIdle()

      assertEquals(listOf("custom"), gateway.sentSessionKeys)
      assertEquals(listOf("main"), gateway.sentAgentIds)
    }

  @Test
  fun unscopedSendWaitsForVerifiedDefaultAgent() =
    outboxTest {
      var defaultAgentId: String? = null
      val chat = controller(currentDefaultAgentId = { defaultAgentId })
      chat.load("custom")
      advanceUntilIdle()

      assertFalse(chat.sendMessageAwaitAcceptance(message = "unknown owner", thinkingLevel = "off", attachments = emptyList()))
      assertTrue(outbox.rows().isEmpty())

      defaultAgentId = "work"
      assertTrue(chat.sendMessageAwaitAcceptance(message = "verified owner", thinkingLevel = "off", attachments = emptyList()))
      assertEquals(
        "work",
        outbox
          .rows()
          .values
          .single()
          .ownerAgentId,
      )
    }

  @Test
  fun unscopedOfflineSendKeepsTheLastVerifiedOwnerOnTheSameGateway() =
    outboxTest {
      var defaultAgentId: String? = "work"
      val chat =
        controller(
          cacheScope = { ChatCacheScope(gatewayId = "gateway-test", connectionGeneration = 2L) },
          currentDefaultAgentId = { defaultAgentId },
        )
      chat.load("custom")
      advanceUntilIdle()

      defaultAgentId = null
      chat.onDefaultAgentChanged(null)
      chat.onDisconnected("offline")
      assertTrue(chat.sendMessageAwaitAcceptance("offline work", "off", emptyList()))

      assertEquals(
        "work",
        outbox
          .rows()
          .values
          .single()
          .ownerAgentId,
      )
    }

  @Test
  fun flushedRunProjectionAndEventsStayWithCapturedOwner() =
    outboxTest {
      var defaultAgentId: String? = "other"
      var defaultAgentRevision = 0L
      seed(
        id = "owner-a-row",
        text = "owner A turn",
        createdAtMs = System.currentTimeMillis(),
        sessionKey = "custom",
        ownerAgentId = "owner-a",
      )
      val chat =
        controller(
          currentDefaultAgentId = { defaultAgentId },
          currentDefaultAgentRevision = { defaultAgentRevision },
        )
      gateway.online = true
      gateway.echoDeliveredSendsInHistory = false
      chat.load("custom")
      advanceTimeBy(1_000)
      runCurrent()

      chat.handleGatewayEvent("health", null)
      runCurrent()

      assertEquals(listOf("owner-a"), gateway.sentAgentIds)
      assertEquals(0, chat.pendingRunCount.value)
      assertTrue(chat.messages.value.none { message -> message.content.any { it.text == "owner A turn" } })
      chat.handleGatewayEvent(
        "chat",
        """{"sessionKey":"custom","runId":"owner-a-row","state":"delta","message":{"role":"assistant","content":[{"type":"text","text":"private A stream"}]}}""",
      )
      assertNull(chat.streamingAssistant.value?.text)

      chat.switchSession("agent:other:main")
      defaultAgentId = "owner-a"
      defaultAgentRevision += 1
      chat.switchSession("custom")

      assertEquals(1, chat.pendingRunCount.value)
      assertTrue(chat.messages.value.any { message -> message.content.any { it.text == "owner A turn" } })
    }

  @Test
  fun currentHistoryCannotConfirmAnotherOwnersUnscopedRow() =
    outboxTest {
      seed(
        id = "owner-a-accepted",
        text = "owner A turn",
        createdAtMs = System.currentTimeMillis(),
        sessionKey = "custom",
        status = ChatOutboxStatus.Accepted,
        ownerAgentId = "owner-a",
      )
      gateway.historyMessagesByAgent["owner-b"] =
        """[{"role":"user","content":"wrong owner proof","timestamp":1,"idempotencyKey":"owner-a-accepted:user"}]"""
      gateway.historyMessagesByAgent["owner-a"] = "[]"
      val chat = controller(currentDefaultAgentId = { "owner-b" })
      gateway.online = true

      chat.load("custom")
      advanceUntilIdle()

      assertTrue("owner-b" in gateway.historyAgentIds)
      assertTrue("owner-a" in gateway.historyAgentIds)
      assertEquals(ChatOutboxStatus.Failed, outbox.rows().getValue("owner-a-accepted").status)
    }

  @Test
  fun retryDoesNotInferOwnerForMigratedUnscopedRow() =
    outboxTest {
      var defaultAgentId = "original"
      val row =
        ChatOutboxItem(
          id = "migrated-row",
          sessionKey = "custom",
          text = "migrated input",
          thinkingLevel = "off",
          createdAtMs = 1,
          status = ChatOutboxStatus.Failed,
          retryCount = 0,
          lastError = OUTBOX_OWNER_CHANGED_ERROR,
          ownerAgentId = null,
        )
      outbox.seed(row)
      val chat = controller(currentDefaultAgentId = { defaultAgentId })
      chat.load("custom")
      advanceUntilIdle()
      defaultAgentId = "replacement"
      gateway.online = true
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()

      chat.retryOutboxCommand(row.id)
      advanceUntilIdle()

      assertTrue(gateway.sentMessages.isEmpty())
      assertEquals(ChatOutboxStatus.Failed, outbox.rows().getValue(row.id).status)
      assertNull(outbox.rows().getValue(row.id).ownerAgentId)
    }

  @Test
  fun sameOwnerHistoryReloadKeepsSuspendedSendProjection() =
    outboxTest {
      val chat = controller()
      gateway.online = true
      chat.load("agent:main:main")
      advanceUntilIdle()

      outbox.claimGate = CompletableDeferred()
      var accepted: Boolean? = null
      val send =
        launch {
          accepted =
            chat.sendMessageAwaitAcceptance(
              message = "same owner turn",
              thinkingLevel = "off",
              attachments = emptyList(),
              expectedOwner =
                ChatComposerOwner(
                  gatewayStableId = "gateway-test",
                  agentId = "main",
                  sessionKey = "agent:main:main",
                ),
            )
        }
      runCurrent()

      // A missing sessions.create key reloads the current parent. It is a history generation,
      // not a composer-owner change, so the suspended send still owns this UI.
      assertTrue(chat.startNewChatAwait())
      outbox.claimGate?.complete(Unit)
      send.join()

      assertEquals(true, accepted)
      assertEquals(listOf("agent:main:main"), gateway.sentSessionKeys)
      assertTrue(chat.messages.value.any { message -> message.content.any { it.text == "same owner turn" } })
      assertEquals(1, chat.pendingRunCount.value)
    }

  @Test
  fun resumeRetiredWhileWaitingForSessionSettingsDoesNotAdmit() {
    for (retireResume in listOf(true, false)) {
      outboxTest {
        val app = RuntimeEnvironment.getApplication() as NodeApp
        val gatewayId = "gateway-test"
        val owner = ChatComposerOwner(gatewayId, "main", "agent:main:main")
        val chat = controller()
        gateway.online = true
        gateway.sendResponse = { key -> """{"runId":"$key","status":"ok"}""" }
        chat.load(owner.sessionKey)
        advanceUntilIdle()
        assertTrue(chat.healthOk.value)
        assertTrue(chat.isCurrentComposerOwner(owner))
        assertNull(app.peekRuntime())

        val canAdmit = NodeForegroundService.resume(app, startNow = false)
        val settingsStarted = CompletableDeferred<Unit>()
        val releaseSettings = CompletableDeferred<Unit>()
        val releaseEnqueue = CompletableDeferred<Unit>()
        val releaseSend = CompletableDeferred<Unit>()
        gateway.settingsPatchStarted = settingsStarted
        gateway.settingsPatchGate = releaseSettings
        gateway.sendGate = releaseSend
        outbox.enqueueGate = releaseEnqueue
        val commandId = "settings-held-reply"
        val attachment = OutgoingAttachment(type = "image", mimeType = "image/png", fileName = "reply.png", base64 = "AQIDBA==")
        val send =
          async(start = CoroutineStart.LAZY) {
            chat.sendMessageAwaitAcceptance(
              message = "reply after settings",
              thinkingLevel = "off",
              attachments = listOf(attachment),
              expectedOwner = owner,
              idempotencyKey = commandId,
              canAdmit = canAdmit,
            )
          }
        try {
          chat.setSessionModel(owner.sessionKey, "openai/gpt-5.6-sol")
          settingsStarted.await()
          send.start()
          runCurrent()
          assertFalse(send.isCompleted)

          if (retireResume) NodeForegroundService.stop(app)
          NodeForegroundService.resume(app, startNow = false)
          releaseSettings.complete(Unit)
          runCurrent()

          if (retireResume) {
            // Enqueue stays closed: false must come from admission, not journal-then-delete.
            assertTrue("The retired Resume must reject after settings settle", send.isCompleted)
            assertFalse(send.await())
            assertTrue(outbox.load(gatewayId).isEmpty())
            assertFalse(chat.wasOutboxCommandAdmitted(commandId))
            assertTrue(outbox.attachments().isEmpty())
            assertTrue(gateway.sentIdempotencyKeys.isEmpty())
          } else {
            assertFalse(send.isCompleted)
            releaseEnqueue.complete(Unit)
            runCurrent()
            val row = outbox.load(gatewayId).single()
            assertEquals(commandId, row.id)
            assertEquals(ChatOutboxStatus.Sending, row.status)
            assertTrue(chat.wasOutboxCommandAdmitted(commandId))
            assertTrue(byteArrayOf(1, 2, 3, 4).contentEquals(outbox.loadAttachments(commandId).single().bytes))
            assertEquals(listOf(commandId), gateway.sentIdempotencyKeys)
            assertEquals(listOf("reply after settings"), gateway.sentMessages)
            assertEquals(listOf(owner.sessionKey), gateway.sentSessionKeys)
            assertEquals(listOf(owner.agentId), gateway.sentAgentIds)
            assertEquals(listOf(listOf(attachment.fileName)), gateway.sentAttachmentFileNames)
            releaseSend.complete(Unit)
            assertTrue(send.await())
          }
          assertTrue(chat.isCurrentComposerOwner(owner))
          assertNull(app.peekRuntime())
        } finally {
          send.cancel()
          releaseSettings.complete(Unit)
          releaseEnqueue.complete(Unit)
          releaseSend.complete(Unit)
          NodeForegroundService.resume(app, startNow = false)
          runCurrent()
        }
      }
    }
  }

  @Test
  fun resumeRetiredWhileWaitingForHistoryPublicationDoesNotAdmit() {
    for (retireResume in listOf(true, false)) {
      outboxTest {
        val app = RuntimeEnvironment.getApplication() as NodeApp
        val gatewayId = "gateway-test"
        val owner = ChatComposerOwner(gatewayId, "main", "agent:main:main")
        val chat = controller()
        gateway.online = true
        gateway.sendResponse = { key -> """{"runId":"$key","status":"ok"}""" }
        chat.load(owner.sessionKey)
        advanceUntilIdle()
        assertTrue(chat.healthOk.value)
        assertTrue(chat.isCurrentComposerOwner(owner))
        assertNull(app.peekRuntime())
        val branch = requireNotNull(outbox.branchState(gatewayId, ChatOutboxScope(owner.sessionKey, owner.agentId)))
        assertNull(branch.lastActiveLeafEntryId)
        assertNull(branch.switchPendingSinceMs)

        val canAdmit = NodeForegroundService.resume(app, startNow = false)
        val historyEntered = CompletableDeferred<Unit>()
        val releaseHistory = CompletableDeferred<Unit>()
        val releaseEnqueue = CompletableDeferred<Unit>()
        val releaseSend = CompletableDeferred<Unit>()
        outbox.loadGate = LoadGate(remainingLoads = 0, entered = historyEntered, release = releaseHistory)
        outbox.enqueueGate = releaseEnqueue
        gateway.sendGate = releaseSend
        val commandId = "history-held-reply"
        val attachment = OutgoingAttachment(type = "image", mimeType = "image/png", fileName = "reply.png", base64 = "AQIDBA==")
        val send =
          async(start = CoroutineStart.LAZY) {
            chat.sendMessageAwaitAcceptance(
              message = "reply after history",
              thinkingLevel = "off",
              attachments = listOf(attachment),
              expectedOwner = owner,
              idempotencyKey = commandId,
              canAdmit = canAdmit,
            )
          }
        try {
          // Empty-root history loads outbox evidence while holding the publication mutex.
          // Initial work settled above; an ordinary outbox publication would not own this lock.
          chat.refresh()
          historyEntered.await()
          send.start()
          runCurrent()
          assertFalse(send.isCompleted)

          if (retireResume) NodeForegroundService.stop(app)
          NodeForegroundService.resume(app, startNow = false)
          releaseHistory.complete(Unit)
          runCurrent()

          if (retireResume) {
            // The closed enqueue gate excludes both journaling and post-journal rollback.
            assertTrue("The retired Resume must reject after history releases admission", send.isCompleted)
            assertFalse(send.await())
            assertTrue(outbox.load(gatewayId).isEmpty())
            assertFalse(chat.wasOutboxCommandAdmitted(commandId))
            assertTrue(outbox.attachments().isEmpty())
            assertTrue(gateway.sentIdempotencyKeys.isEmpty())
          } else {
            assertFalse(send.isCompleted)
            releaseEnqueue.complete(Unit)
            runCurrent()
            val row = outbox.load(gatewayId).single()
            assertEquals(commandId, row.id)
            assertEquals(ChatOutboxStatus.Sending, row.status)
            assertTrue(chat.wasOutboxCommandAdmitted(commandId))
            assertTrue(byteArrayOf(1, 2, 3, 4).contentEquals(outbox.loadAttachments(commandId).single().bytes))
            assertEquals(listOf(commandId), gateway.sentIdempotencyKeys)
            assertEquals(listOf("reply after history"), gateway.sentMessages)
            assertEquals(listOf(owner.sessionKey), gateway.sentSessionKeys)
            assertEquals(listOf(owner.agentId), gateway.sentAgentIds)
            assertEquals(listOf(listOf(attachment.fileName)), gateway.sentAttachmentFileNames)
            releaseSend.complete(Unit)
            assertTrue(send.await())
          }
          assertTrue(chat.isCurrentComposerOwner(owner))
          assertNull(app.peekRuntime())
        } finally {
          send.cancel()
          releaseHistory.complete(Unit)
          releaseEnqueue.complete(Unit)
          releaseSend.complete(Unit)
          NodeForegroundService.resume(app, startNow = false)
          runCurrent()
        }
      }
    }
  }

  @Test
  fun defaultAgentRoundTripDuringAdmissionRejectsBeforeDispatch() =
    outboxTest {
      var defaultAgentId: String? = "main"
      var defaultAgentRevision = 0L
      val chat =
        controller(
          currentDefaultAgentId = { defaultAgentId },
          currentDefaultAgentRevision = { defaultAgentRevision },
        )
      gateway.online = true
      outbox.enqueueGate = CompletableDeferred()
      chat.load("custom")
      advanceUntilIdle()

      var accepted: Boolean? = null
      val send =
        launch {
          accepted =
            chat.sendMessageAwaitAcceptance(
              message = "old agent turn",
              thinkingLevel = "off",
              attachments = emptyList(),
              expectedOwner = ChatComposerOwner(gatewayStableId = "gateway-test", agentId = "main", sessionKey = "custom"),
            )
        }
      runCurrent()

      defaultAgentId = "other"
      defaultAgentRevision += 1
      defaultAgentId = "main"
      defaultAgentRevision += 1
      outbox.enqueueGate?.complete(Unit)
      send.join()

      assertEquals(false, accepted)
      assertTrue(gateway.sentSessionKeys.isEmpty())
      assertTrue(outbox.rows().isEmpty())
      assertTrue(chat.messages.value.none { message -> message.content.any { it.text == "old agent turn" } })
      assertEquals(0, chat.pendingRunCount.value)
    }

  @Test
  fun claimedRowStillOwnsInputWhenComposerOwnerChangesDuringAdmission() =
    outboxTest {
      var defaultAgentId: String? = "main"
      var defaultAgentRevision = 0L
      val chat =
        controller(
          currentDefaultAgentId = { defaultAgentId },
          currentDefaultAgentRevision = { defaultAgentRevision },
        )
      gateway.online = true
      outbox.enqueueGate = CompletableDeferred()
      chat.load("custom")
      advanceUntilIdle()

      var accepted: Boolean? = null
      val send =
        launch {
          accepted =
            chat.sendMessageAwaitAcceptance(
              message = "flush-owned turn",
              thinkingLevel = "off",
              attachments = emptyList(),
              expectedOwner = ChatComposerOwner("gateway-test", "main", "custom"),
            )
        }
      runCurrent()
      defaultAgentId = "other"
      defaultAgentRevision += 1
      outbox.beforeDeleteIfQueued = {
        val row = outbox.rows().values.single()
        outbox.claimForSendingIfAttempt(row.id, row.attemptVersion, row.retryCount, row.lastError)
      }
      outbox.enqueueGate?.complete(Unit)
      send.join()

      assertEquals(true, accepted)
      assertEquals(ChatOutboxStatus.Sending, outbox.singleStatus())
      assertTrue(gateway.sentMessages.isEmpty())
    }

  @Test
  fun defaultAgentChangeAfterAdmissionStillDispatchesToCapturedOwner() =
    outboxTest {
      var defaultAgentId: String? = "main"
      var defaultAgentRevision = 0L
      val chat =
        controller(
          currentDefaultAgentId = { defaultAgentId },
          currentDefaultAgentRevision = { defaultAgentRevision },
        )
      gateway.online = true
      outbox.claimGate = CompletableDeferred()
      chat.load("custom")
      advanceUntilIdle()

      val send =
        async {
          chat.sendMessageAwaitAcceptance(
            message = "captured owner",
            thinkingLevel = "off",
            attachments = emptyList(),
            expectedOwner = ChatComposerOwner(gatewayStableId = "gateway-test", agentId = "main", sessionKey = "custom"),
          )
        }
      runCurrent()

      defaultAgentId = "other"
      defaultAgentRevision += 1
      outbox.claimGate?.complete(Unit)
      assertTrue(send.await())

      assertEquals(listOf("custom"), gateway.sentSessionKeys)
      assertEquals(listOf("main"), gateway.sentAgentIds)
      assertEquals(0, chat.pendingRunCount.value)
    }

  @Test
  fun oldNotEnqueuedRequestDoesNotPoisonNewConnectionHealth() =
    runTest {
      val outbox = TestCommandOutbox(this)
      val sendStarted = CompletableDeferred<Unit>()
      val sendGate = CompletableDeferred<Unit>()
      var generation = 1L
      var sendRequestCount = 0
      val chat =
        ChatController(
          scope = this,
          json = json,
          requestGateway = { method, paramsJson ->
            if (method == "chat.send") {
              sendRequestCount += 1
              if (sendRequestCount == 1) {
                sendStarted.complete(Unit)
                sendGate.await()
                throw GatewayRequestNotEnqueued("old connection closed")
              }
              val params = json.parseToJsonElement(paramsJson.orEmpty()) as JsonObject
              val runId = (params["idempotencyKey"] as JsonPrimitive).content
              """{"runId":"$runId","status":"started"}"""
            } else {
              emptyChatGatewayResponse(method)
            }
          },
          cacheScope = { ChatCacheScope(gatewayId = "gateway-test", connectionGeneration = generation) },
          currentDefaultAgentId = { "main" },
          commandOutbox = outbox,
        )
      chat.load("main")
      runCurrent()

      val accepted =
        async {
          chat.sendMessageAwaitAcceptance(
            message = "survive reconnect",
            thinkingLevel = "off",
            attachments = emptyList(),
          )
        }
      sendStarted.await()
      generation = 2L
      chat.handleGatewayEvent("health", null)
      sendGate.complete(Unit)

      assertTrue(accepted.await())
      chat.outboxItems.first { it.singleOrNull()?.status == ChatOutboxStatus.Accepted }
      assertTrue(chat.healthOk.value)
      assertEquals(ChatOutboxStatus.Accepted, outbox.singleStatus())
      assertEquals(2, sendRequestCount)
      assertEquals(1, chat.pendingRunCount.value)
    }

  @Test
  fun acceptedRowAckedUnderDifferentRunIdStaysOwnedWhileTheRunIsLive() =
    outboxTest {
      val chat = controller()
      gateway.online = true
      // The gateway acknowledges the send under a run id that differs from the row's
      // idempotency key; local ownership transfers to that id while the row keeps its own.
      gateway.sendResponse = { _ -> """{"runId":"gw-run-777","status":"started"}""" }
      gateway.echoDeliveredSendsInHistory = false
      chat.load("main")
      advanceUntilIdle()

      val accepted = chat.sendMessageAwaitAcceptance(message = "slow turn", thinkingLevel = "off", attachments = emptyList())
      advanceTimeBy(1_000)
      assertTrue(accepted)
      assertEquals(ChatOutboxStatus.Accepted, outbox.singleStatus())

      chat.handleGatewayEvent(
        "chat",
        buildJsonObject {
          put("sessionKey", JsonPrimitive(chat.sessionKey.value))
          put("runId", JsonPrimitive("gw-run-777"))
          put("state", JsonPrimitive("delta"))
          put(
            "message",
            buildJsonObject {
              put("role", JsonPrimitive("assistant"))
              put(
                "content",
                JsonArray(
                  listOf(
                    buildJsonObject {
                      put("type", JsonPrimitive("text"))
                      put("text", JsonPrimitive("Original run is still working."))
                    },
                  ),
                ),
              )
            },
          )
        }.toString(),
      )
      assertEquals("Original run is still working.", chat.streamingAssistant.value?.text)

      // A follow-up send must see the accepted head as live-owned: it dispatches directly,
      // without erasing the running turn or parking its durable row.
      val followUp = chat.sendMessageAwaitAcceptance(message = "second", thinkingLevel = "off", attachments = emptyList())
      advanceTimeBy(10_000)
      assertTrue(followUp)
      assertEquals(listOf("slow turn", "second"), gateway.sentMessages)
      assertEquals("Original run is still working.", chat.streamingAssistant.value?.text)
      assertTrue(outbox.rows().values.none { it.status == ChatOutboxStatus.Failed })
    }

  @Test
  fun flushedSendAckedUnderDifferentRunIdResolvesWithTheLiveRun() =
    outboxTest {
      val chat = controller()
      gateway.sendResponse = { _ -> """{"runId":"gw-run-9","status":"started"}""" }
      gateway.echoDeliveredSendsInHistory = false
      chat.load("main")
      advanceUntilIdle()

      // Captured offline, delivered by the reconnect flush under a divergent acked run id.
      chat.sendMessageAwaitAcceptance(message = "queued turn", thinkingLevel = "off", attachments = emptyList())
      gateway.online = true
      chat.handleGatewayEvent("health", null)
      advanceTimeBy(5_000)
      assertEquals(listOf("queued turn"), gateway.sentMessages)
      assertEquals(ChatOutboxStatus.Accepted, outbox.singleStatus())

      // The run completes under the acknowledged id and its turn becomes visible in
      // canonical history. The adopted send must resolve with the live run: without the
      // ownership transfer the row-id pending run times out and surfaces a spurious error
      // for a turn that was delivered.
      gateway.echoDeliveredSendsInHistory = true
      chat.handleGatewayEvent("chat", chatTerminalPayload("main", "gw-run-9", seq = 1, state = "final", assistantText = "done"))
      advanceTimeBy(130_000)
      assertEquals(0, chat.pendingRunCount.value)
      assertTrue(outbox.rows().isEmpty())
      assertNull(chat.errorText.value)
    }

  @Test
  fun failedSessionPinKeepsTheRowQueuedInsteadOfDispatching() =
    outboxTest {
      val chat = controller()
      seed(id = "alias-row", text = "captured pre-hello", createdAtMs = System.currentTimeMillis())
      chat.load("main")
      chat.applyMainSessionKey("agent:main:main")
      advanceUntilIdle()

      // The durable pin is the only record of the alias resolution; if it cannot persist,
      // dispatching anyway would let a retry after a default change target another session.
      outbox.pinSessionKeyFailure = IllegalStateException("storage unavailable")
      gateway.online = true
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()
      assertTrue(gateway.sentMessages.isEmpty())
      assertEquals(ChatOutboxStatus.Queued, outbox.rows().getValue("alias-row").status)
      assertFalse(chat.healthOk.value)

      // Storage recovers; the next health transition pins and delivers exactly once.
      outbox.pinSessionKeyFailure = null
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()
      assertEquals(listOf("agent:main:main"), gateway.sentSessionKeys)
      assertTrue(outbox.rows().values.none { it.sessionKey == "main" })
    }

  @Test
  fun reconcileParkWriteFailureFailsClosedThenParksAfterRecovery() =
    outboxTest {
      val chat = controller()
      gateway.echoDeliveredSendsInHistory = false
      seed(id = "orphan-row", text = "ambiguous send", createdAtMs = System.currentTimeMillis(), status = ChatOutboxStatus.Accepted)
      chat.load("main")
      advanceUntilIdle()

      // Two sightings without proof want to park the row, but the write fails: health drops
      // instead of the reconciler claiming a change it never persisted.
      outbox.failedStatusUpdateFailure = IllegalStateException("storage unavailable")
      gateway.online = true
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()
      assertEquals(ChatOutboxStatus.Accepted, outbox.rows().getValue("orphan-row").status)
      assertFalse(chat.healthOk.value)

      // Storage recovers; the next pass parks the orphan for manual review.
      outbox.failedStatusUpdateFailure = null
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()
      val parked = outbox.rows().getValue("orphan-row")
      assertEquals(ChatOutboxStatus.Failed, parked.status)
      assertEquals(OUTBOX_DELIVERY_UNCONFIRMED_ERROR, parked.lastError)
    }

  @Test
  fun renameParkWriteFailureFailsClosedInsteadOfSpinning() =
    outboxTest {
      val chat = controller()
      seed(id = "stale-command", text = "/name New title", createdAtMs = System.currentTimeMillis(), gatedEpoch = 5L)
      chat.load("main")
      advanceUntilIdle()

      // The park write fails; the flush must drop health and stop instead of reloading the
      // same stale row forever on a healthy connection.
      outbox.failedStatusUpdateFailure = IllegalStateException("storage unavailable")
      gateway.online = true
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()
      assertFalse(chat.healthOk.value)
      assertEquals(ChatOutboxStatus.Queued, outbox.rows().getValue("stale-command").status)
      assertTrue(gateway.sentMessages.isEmpty())

      // Storage recovers; the next health transition parks the stale command for review.
      outbox.failedStatusUpdateFailure = null
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()
      val parked = outbox.rows().getValue("stale-command")
      assertEquals(ChatOutboxStatus.Failed, parked.status)
      assertEquals(OUTBOX_RENAME_UNVERIFIED_ERROR, parked.lastError)
      assertTrue(gateway.sentMessages.isEmpty())
    }

  @Test
  fun orphanedAcceptedHeadBlocksItsSessionUntilReconciliationParksIt() =
    outboxTest {
      val now = System.currentTimeMillis()
      seed(id = "retry-a", text = "earlier failure", createdAtMs = now - 1, sessionKey = "agent:a:main", status = ChatOutboxStatus.Failed, ownerAgentId = "a")
      seed(
        id = "ambiguous-a",
        text = "unresolved head",
        createdAtMs = now,
        sessionKey = "agent:a:main",
        status = ChatOutboxStatus.Accepted,
        ownerAgentId = "a",
      )
      seed(
        id = "queued-a",
        text = "blocked successor",
        createdAtMs = now + 1,
        sessionKey = "agent:a:main",
        ownerAgentId = "a",
      )
      seed(
        id = "queued-b",
        text = "independent session",
        createdAtMs = now + 2,
        sessionKey = "agent:b:main",
        ownerAgentId = "b",
      )
      val chat = controller()
      chat.load("main")
      advanceUntilIdle()
      chat.retryOutboxCommand("retry-a")
      advanceUntilIdle()
      gateway.online = true
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()

      // The unproven accepted head held its session while the unrelated session flowed first;
      // once reconciliation parked it for review, the released successor followed. Full virtual
      // idle also reaches both hidden runs' proof deadlines, so their accepted rows park too.
      assertEquals(listOf("independent session", "earlier failure", "blocked successor"), gateway.sentMessages)
      assertEquals(ChatOutboxStatus.Failed, outbox.rows().getValue("ambiguous-a").status)
      assertEquals(OUTBOX_DELIVERY_UNCONFIRMED_ERROR, outbox.rows().getValue("ambiguous-a").lastError)
      assertEquals(ChatOutboxStatus.Failed, outbox.rows().getValue("queued-a").status)
      assertEquals(OUTBOX_DELIVERY_UNCONFIRMED_ERROR, outbox.rows().getValue("queued-a").lastError)
      assertEquals(ChatOutboxStatus.Failed, outbox.rows().getValue("queued-b").status)
      assertEquals(OUTBOX_DELIVERY_UNCONFIRMED_ERROR, outbox.rows().getValue("queued-b").lastError)
    }

  @Test
  fun watchdogPersistsStopDiscoveredAfterLostAck() =
    outboxTest {
      gateway.online = true
      val chat = controller()
      chat.load("main")
      advanceUntilIdle()

      gateway.sendFailureAfterDispatch = GatewayRequestOutcomeUnknown("ack lost")
      chat.send("stopped elsewhere")
      runCurrent()
      val id = gateway.sentIdempotencyKeys.single()
      assertEquals(ChatOutboxStatus.Accepted, outbox.singleStatus())
      assertEquals(1, chat.pendingRunCount.value)

      // Earlier recovery reads see no stop; only the watchdog at the deadline sees it.
      advanceTimeBy(120_000)
      gateway.pendingInputsJson = """[{"runId":"$id","state":"cancelled","endCause":"user-stop"}]"""
      runCurrent()

      assertEquals(ChatOutboxStatus.Stopped, outbox.singleStatus())
      assertEquals(ChatOutboxStatus.Stopped, chat.singleOutboxStatus())
      assertEquals(0, chat.pendingRunCount.value)
    }

  @Test
  fun unconfirmedTimeoutParksTheAcceptedRowForReview() =
    outboxTest {
      val chat = controller()
      gateway.online = true
      chat.load("main")
      advanceUntilIdle()

      // The gateway accepts the dispatch but its turn never reaches canonical history.
      gateway.echoDeliveredSendsInHistory = false
      chat.sendMessageAwaitAcceptance(message = "never confirmed", thinkingLevel = "off", attachments = emptyList())
      runCurrent()
      assertEquals(ChatOutboxStatus.Accepted, outbox.singleStatus())

      // Run ownership expires without proof; the row surfaces for manual review.
      advanceUntilIdle()
      val parked = outbox.rows().values.single()
      assertEquals(ChatOutboxStatus.Failed, parked.status)
      assertEquals(OUTBOX_DELIVERY_UNCONFIRMED_ERROR, parked.lastError)
    }

  @Test
  fun callerCancellationAfterTheClaimDoesNotStrandTheDirectSend() {
    for (suspendedAt in listOf("response wait", "own publication", "unrelated publication")) {
      outboxTest {
        val blockOwnPublication = suspendedAt == "own publication"
        val blockOtherPublication = suspendedAt == "unrelated publication"
        if (blockOtherPublication) {
          seed("unrelated-failed", "discard me", System.currentTimeMillis(), status = ChatOutboxStatus.Failed)
        }
        val chat = controller()
        gateway.online = true
        chat.load("main")
        advanceUntilIdle()

        val releaseClaim = CompletableDeferred<Unit>()
        if (blockOtherPublication) outbox.claimGate = releaseClaim
        val publicationEntered = CompletableDeferred<Unit>()
        val releasePublication = CompletableDeferred<Unit>()
        if (blockOwnPublication) {
          outbox.onStatusUpdated = { status ->
            if (status == ChatOutboxStatus.Sending) {
              outbox.loadGate = LoadGate(remainingLoads = 0, entered = publicationEntered, release = releasePublication)
            }
          }
        }
        val releaseResponse = CompletableDeferred<Unit>()
        gateway.sendGate = releaseResponse
        val message = "survives $suspendedAt"
        val callerJob = SupervisorJob()
        val caller = CoroutineScope(coroutineContext + callerJob)
        caller.launch {
          chat.sendMessageAwaitAcceptance(message = message, thinkingLevel = "off", attachments = emptyList())
        }
        try {
          runCurrent()
          if (blockOtherPublication) {
            assertEquals(ChatOutboxStatus.Queued, outbox.statusFor(message))
            outbox.loadGate = LoadGate(remainingLoads = 0, entered = publicationEntered, release = releasePublication)
            chat.deleteOutboxCommand("unrelated-failed")
            runCurrent()
            publicationEntered.await()
            releaseClaim.complete(Unit)
            runCurrent()
          }
          if (blockOwnPublication) publicationEntered.await()
          assertEquals(ChatOutboxStatus.Sending, outbox.statusFor(message))
          if (blockOtherPublication) {
            assertEquals("Unrelated publication delayed a claimed send", listOf(message), gateway.sentMessages)
          }
          callerJob.cancel()
          runCurrent()

          // Keep held reads blocked so their later flush cannot hide a lost dispatch handoff.
          assertEquals(listOf(message), gateway.sentMessages)
        } finally {
          callerJob.cancel()
          releaseClaim.complete(Unit)
          releasePublication.complete(Unit)
          releaseResponse.complete(Unit)
        }
        advanceUntilIdle()

        // The controller-owned dispatch settles despite losing its UI caller.
        assertEquals(listOf(message), gateway.sentMessages)
        assertTrue(outbox.rows().isEmpty())
      }
    }
  }

  @Test
  fun directSendClaimFailureHandsDeliveryToTheFlushLane() =
    outboxTest {
      val chat = controller()
      gateway.online = true
      chat.load("main")
      advanceUntilIdle()

      // The durable claim itself cannot be persisted; the admitted row must not be reported
      // as sent-with-no-owner. The flush lane takes over and fails closed on the same error.
      outbox.sendingStatusUpdateFailure = IllegalStateException("storage unavailable")
      val accepted = chat.sendMessageAwaitAcceptance(message = "owned by flush", thinkingLevel = "off", attachments = emptyList())
      advanceUntilIdle()
      assertTrue(accepted)
      assertEquals(ChatOutboxStatus.Queued, outbox.singleStatus())
      assertTrue(gateway.sentMessages.isEmpty())
      assertFalse(chat.healthOk.value)

      // Storage recovers; the next health transition delivers the queued row exactly once.
      outbox.sendingStatusUpdateFailure = null
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()
      assertEquals(listOf("owned by flush"), gateway.sentMessages)
      assertTrue(outbox.rows().isEmpty())
    }

  @Test
  fun directSendPersistenceFailureRearmsRecoveryInsteadOfStrandingSending() =
    outboxTest {
      val chat = controller()
      gateway.online = true
      chat.load("main")
      advanceUntilIdle()

      // The acknowledged transition to accepted cannot be made durable mid-direct-send.
      gateway.echoDeliveredSendsInHistory = false
      outbox.acceptedStatusUpdateFailure = IllegalStateException("storage unavailable")
      chat.sendMessageAwaitAcceptance(message = "stranded claim", thinkingLevel = "off", attachments = emptyList())
      runCurrent()
      assertEquals(ChatOutboxStatus.Sending, outbox.singleStatus())
      assertFalse(chat.healthOk.value)

      // The re-armed recovery sweep parks the row on the next health transition, so the
      // session is not blocked forever by a claim with no user action available.
      outbox.acceptedStatusUpdateFailure = null
      chat.handleGatewayEvent("health", null)
      advanceTimeBy(5_000)
      runCurrent()
      val parked = outbox.rows().values.single()
      assertEquals(ChatOutboxStatus.Failed, parked.status)
      assertEquals(OUTBOX_DELIVERY_UNCONFIRMED_ERROR, parked.lastError)
    }

  @Test
  fun notEnqueuedDirectSendKeepsTheJournaledRowQueuedForReconnect() =
    outboxTest {
      val chat = controller()
      gateway.online = true
      chat.load("main")
      advanceUntilIdle()
      assertTrue(chat.healthOk.value)

      // The frame never enters the socket queue mid-direct-send; the durable copy must stay
      // queued for reconnect instead of being deleted with only the volatile draft left.
      gateway.sendFailureBeforeDispatch = GatewayRequestNotEnqueued("gateway send failed")
      val accepted = chat.sendMessageAwaitAcceptance(message = "survives direct drop", thinkingLevel = "off", attachments = emptyList())
      assertTrue(accepted)
      val row = outbox.rows().values.single()
      assertEquals(ChatOutboxStatus.Queued, row.status)
      assertFalse(chat.healthOk.value)
      assertTrue(gateway.sentMessages.isEmpty())

      gateway.sendFailureBeforeDispatch = null
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()
      assertEquals(listOf("survives direct drop"), gateway.sentMessages)
      assertTrue(outbox.rows().isEmpty())
    }

  @Test
  fun interruptedOversizedSendBecomesDeleteOnlyAndLetsLaterTextSend() =
    outboxTest {
      val now = System.currentTimeMillis()
      seed(id = "old-video", text = "video", createdAtMs = now, status = ChatOutboxStatus.Sending)
      seed(id = "later-text", text = "later text", createdAtMs = now + 1)
      val chat = controller()
      chat.load("main")
      advanceUntilIdle()
      val interrupted = outbox.rows().getValue("old-video")
      assertEquals(OUTBOX_DELIVERY_UNCONFIRMED_ERROR, interrupted.lastError)
      assertTrue(interrupted.canRetry)

      chat.retryOutboxCommand(interrupted.id)
      advanceUntilIdle()
      assertEquals(ChatOutboxStatus.Queued, outbox.rows().getValue(interrupted.id).status)
      gateway.sendFailureBeforeDispatch = GatewayRequestTooLarge()
      outbox.onStatusUpdated = { status ->
        if (status == ChatOutboxStatus.Failed) gateway.sendFailureBeforeDispatch = null
      }
      gateway.online = true
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()

      val oversized = outbox.rows().getValue(interrupted.id)
      assertEquals(ChatOutboxStatus.Failed, oversized.status)
      assertEquals(OUTBOX_TOO_LARGE_ERROR, oversized.lastError)
      assertFalse(oversized.canRetry)
      assertTrue(chat.healthOk.value)
      assertEquals(listOf("later text"), gateway.sentMessages)

      chat.retryOutboxCommand(oversized.id)
      advanceUntilIdle()
      assertEquals(oversized, outbox.rows().getValue(oversized.id))
      assertEquals(listOf("later text"), gateway.sentMessages)
      chat.deleteOutboxCommand(oversized.id)
      advanceUntilIdle()
      assertFalse(outbox.rows().containsKey(oversized.id))
    }

  @Test
  fun directDispatchWaitsForStartupRecoveryBeforeClaimingItsRow() =
    outboxTest {
      val recoveryGate = CompletableDeferred<Unit>()
      outbox.recoveryGate = recoveryGate
      val chat = controller()
      gateway.online = true
      chat.load("main")
      runCurrent()
      chat.setThinkingLevel("off")

      val send = async { chat.sendMessageAwaitAcceptance(message = "waits for recovery", thinkingLevel = "off", attachments = emptyList()) }
      runCurrent()
      try {
        // The row is journaled but must not be claimed 'sending' while the unscoped recovery
        // sweep is pending, or the sweep would park this live dispatch as unconfirmed.
        assertTrue(gateway.sentMessages.isEmpty())
        val row = outbox.rows().values.single()
        assertEquals(ChatOutboxStatus.Queued, row.status)
      } finally {
        recoveryGate.complete(Unit)
      }
      assertTrue(send.await())
      advanceUntilIdle()
      assertEquals(listOf("waits for recovery"), gateway.sentMessages)
      assertTrue(outbox.rows().isEmpty())
    }

  @Test
  fun ambiguousDirectSendKeepsTheComposerClearBecauseTheRowOwnsTheInput() =
    outboxTest {
      val chat = controller()
      gateway.online = true
      chat.load("main")
      advanceUntilIdle()

      gateway.sendFailureAfterDispatch = IllegalStateException("transport wedged")
      val accepted = chat.sendMessageAwaitAcceptance(message = "kept by the row", thinkingLevel = "off", attachments = emptyList())

      // The dispatch outcome is unknown, so the journaled row parks for review and owns the
      // input; a false return would restore a duplicate draft into the composer.
      assertTrue(accepted)
      val parked = outbox.rows().values.single()
      assertEquals(ChatOutboxStatus.Failed, parked.status)
      assertEquals(OUTBOX_DELIVERY_UNCONFIRMED_ERROR, parked.lastError)
      assertEquals(1, gateway.sentMessages.size)
    }

  @Test
  fun historyProofOnABlockedHeadReleasesItsQueuedSuccessorInTheSameFlush() =
    outboxTest {
      val now = System.currentTimeMillis()
      seed(id = "head", text = "delivered before restart", createdAtMs = now, status = ChatOutboxStatus.Accepted)
      seed(id = "tail", text = "blocked successor", createdAtMs = now + 1)
      // Canonical history already carries the head's turn from the previous process.
      gateway.historyMessagesJson =
        """[{"role":"user","content":"delivered before restart","timestamp":5,"idempotencyKey":"head:user"},""" +
        """{"role":"assistant","content":"r","timestamp":6,"idempotencyKey":"head:assistant"}]"""
      val chat = controller()
      gateway.online = true
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()

      // Confirming the head must restart the drain so the released successor actually sends.
      assertEquals(listOf("blocked successor"), gateway.sentMessages)
      assertFalse(outbox.rows().containsKey("head"))
      assertFalse(outbox.rows().containsKey("tail"))
    }

  @Test
  fun retryingAnUnconfirmedHeadWhileOfflineKeepsItAheadOfQueuedSuccessors() =
    outboxTest {
      val now = System.currentTimeMillis()
      seed(
        id = "head",
        text = "ambiguous head",
        createdAtMs = now,
        status = ChatOutboxStatus.Failed,
        lastError = OUTBOX_DELIVERY_UNCONFIRMED_ERROR,
      )
      seed(id = "tail", text = "younger successor", createdAtMs = now + 1)
      val chat = controller()
      chat.load("main")
      advanceUntilIdle()

      // Retry while still offline: the head re-queues ahead of its still-queued successor, so
      // the reconnect flush cannot deliver younger turns before the turn the user retried.
      chat.retryOutboxCommand("head")
      advanceUntilIdle()
      gateway.online = true
      chat.handleGatewayEvent("health", null)
      advanceUntilIdle()

      assertEquals(listOf("ambiguous head", "younger successor"), gateway.sentMessages)
      assertTrue(outbox.rows().isEmpty())
    }

  @Test
  fun steeredMidTurnSendSurvivesLongEarlierTurnWhileQueuedAndSettlesOnReceipt() =
    outboxTest {
      val chat = controller()
      gateway.online = true
      gateway.inFlightRunId = "earlier-run"
      chat.load("main")
      runCurrent()

      gateway.echoDeliveredSendsInHistory = false
      assertTrue(chat.sendMessageAwaitAcceptance("Rename thread", "off", emptyList()))
      runCurrent()
      val steeredId = gateway.sentIdempotencyKeys.single()

      // Gateway holds the pending steer in pendingInputs while earlier-run runs past 2m.
      gateway.pendingInputsJson = """[{"runId":"$steeredId","state":"queued"}]"""
      advanceTimeBy(240_000)
      runCurrent()
      assertNull(chat.errorText.value)
      assertEquals(ChatOutboxStatus.Accepted, outbox.singleStatus())

      // Gateway consumes the steer into earlier-run, persists the user turn, and emits final for steeredId.
      gateway.pendingInputsJson = "[]"
      gateway.historyMessagesJson =
        """[{"role":"user","content":"Rename thread","timestamp":100,"idempotencyKey":"$steeredId:user"}]"""
      chat.handleGatewayEvent("chat", """{"sessionKey":"main","runId":"$steeredId","seq":2,"state":"final"}""")
      runCurrent()

      assertNull(chat.errorText.value)
      assertEquals(1, chat.pendingRunCount.value)
      assertTrue(outbox.rows().isEmpty())

      // Earlier turn finishes cleanly afterward.
      gateway.inFlightRunId = null
      gateway.historyMessagesJson =
        """[{"role":"user","content":"Rename thread","timestamp":100,"idempotencyKey":"$steeredId:user"},{"role":"assistant","content":"Renamed.","timestamp":101}]"""
      chat.handleGatewayEvent("chat", """{"sessionKey":"main","runId":"earlier-run","seq":3,"state":"final"}""")
      advanceUntilIdle()

      assertNull(chat.errorText.value)
      assertEquals(0, chat.pendingRunCount.value)
    }

  @Test
  fun queuedMidTurnFollowUpSurvivesLongEarlierTurnAndIdleGapThenExpiresOnceDropped() =
    outboxTest {
      val chat = controller()
      gateway.online = true
      gateway.inFlightRunId = "earlier-run"
      chat.load("main")
      runCurrent()

      gateway.echoDeliveredSendsInHistory = false
      assertTrue(chat.sendMessageAwaitAcceptance("follow-up image", "off", emptyList()))
      runCurrent()
      val queuedId = gateway.sentIdempotencyKeys.single()

      gateway.deltaCursor = "cursor-1"
      gateway.offPageRunId = queuedId
      gateway.pendingInputsJson = (1..20).joinToString(prefix = "[", postfix = "]") { """{"runId":"old-$it","state":"cancelled"}""" }
      advanceTimeBy(120_000)
      runCurrent()
      assertNull(chat.errorText.value)
      assertEquals(ChatOutboxStatus.Accepted, outbox.singleStatus())

      advanceTimeBy(120_000)
      runCurrent()
      assertTrue(gateway.receiptQueries.any { it["cursor"] == JsonPrimitive("cursor-1") })
      assertNull(chat.errorText.value)
      assertEquals(ChatOutboxStatus.Accepted, outbox.singleStatus())

      // Survives an idle gap after earlier-run ends while still queued on the gateway.
      gateway.inFlightRunId = null
      chat.refresh()
      advanceTimeBy(2_000)
      runCurrent()
      assertNull(chat.errorText.value)
      assertEquals(ChatOutboxStatus.Accepted, outbox.singleStatus())

      gateway.offPageQueued = false
      advanceTimeBy(120_000)
      runCurrent()

      assertEquals(ChatOutboxStatus.Failed, outbox.singleStatus())
      assertEquals(
        OUTBOX_DELIVERY_UNCONFIRMED_ERROR,
        outbox
          .rows()
          .values
          .single()
          .lastError,
      )
      assertEquals("Timed out waiting for a reply; try again or refresh.", chat.errorText.value)
    }

  @Test
  fun legacyHistoryRejectingReceiptQueriesStillKeepsVisibleQueuedSendsAlive() =
    outboxTest {
      val chat = controller()
      gateway.online = true
      gateway.rejectReceiptQuery = true
      gateway.echoDeliveredSendsInHistory = false
      chat.load("main")
      runCurrent()
      assertTrue(chat.send("follow-up"))
      runCurrent()
      val id = gateway.sentIdempotencyKeys.single()
      gateway.pendingInputsJson = """[{"runId":"$id","state":"queued"}]"""
      advanceTimeBy(120_000)
      runCurrent()
      assertTrue(gateway.receiptQueries.isNotEmpty())
      assertNull(chat.errorText.value)
      assertEquals(ChatOutboxStatus.Accepted, outbox.singleStatus())
      gateway.pendingInputsJson = "[]"
      advanceUntilIdle()
    }

  @Test
  fun coldStartRetiresConsumedSendOutsideTheTranscriptWithoutResending() =
    outboxTest {
      seed(id = "consumed", text = "delivered", createdAtMs = System.currentTimeMillis(), status = ChatOutboxStatus.Accepted)
      gateway.online = true
      gateway.consumedRunId = "consumed"
      controller().handleGatewayEvent("health", null)
      advanceUntilIdle()
      assertTrue(outbox.rows().isEmpty())
      assertTrue(gateway.sentMessages.isEmpty())
    }

  @Test
  fun coldStartKeepsOffPageSendUntilQueueOwnershipEndsWithoutAnEvent() =
    outboxTest {
      val queuedId = "queued-after-cold-start"
      seed(
        id = queuedId,
        text = "queued follow-up",
        createdAtMs = System.currentTimeMillis(),
        status = ChatOutboxStatus.Accepted,
      )
      val chat = controller()
      gateway.online = true
      gateway.offPageRunId = queuedId

      chat.load("main")
      runCurrent()
      chat.refresh()
      runCurrent()
      chat.refresh()
      runCurrent()

      assertEquals(ChatOutboxStatus.Accepted, outbox.singleStatus())

      advanceTimeBy(121_000)
      runCurrent()
      assertEquals(ChatOutboxStatus.Accepted, outbox.singleStatus())
      gateway.offPageRunId = null
      gateway.inFlightRunId = queuedId
      advanceTimeBy(121_000)
      runCurrent()
      assertEquals(ChatOutboxStatus.Accepted, outbox.singleStatus())
      gateway.inFlightRunId = null
      advanceTimeBy(121_000)
      runCurrent()
      assertEquals(ChatOutboxStatus.Failed, outbox.singleStatus())
      assertEquals(OUTBOX_DELIVERY_UNCONFIRMED_ERROR, outbox.rows().getValue(queuedId).lastError)
      assertTrue(gateway.sentMessages.isEmpty())
    }
}
