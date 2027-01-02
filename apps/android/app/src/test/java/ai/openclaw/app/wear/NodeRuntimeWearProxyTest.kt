package ai.openclaw.app.wear

import ai.openclaw.app.GatewayWireRequest
import ai.openclaw.app.GatewayWireTestServer
import ai.openclaw.app.NodeApp
import ai.openclaw.app.NodeRuntime
import ai.openclaw.app.SecurePrefs
import ai.openclaw.app.closeNodeRuntimeTestFixture
import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.gateway.GatewayEndpoint
import ai.openclaw.app.gateway.GatewayErrorDetails
import ai.openclaw.app.gateway.GatewayRegistryEntry
import ai.openclaw.app.gateway.GatewayRegistryEntryKind
import ai.openclaw.app.gateway.GatewaySession
import ai.openclaw.app.gatewayRegistryEntry
import ai.openclaw.app.voice.MicCaptureManager
import ai.openclaw.wear.shared.WearDecodeResult
import ai.openclaw.wear.shared.WearEventType
import ai.openclaw.wear.shared.WearMessage
import ai.openclaw.wear.shared.WearProtocol
import ai.openclaw.wear.shared.WearProtocolCodec
import ai.openclaw.wear.shared.WearProxyCapability
import ai.openclaw.wear.shared.WearRpcMethod
import ai.openclaw.wear.shared.wearSha256Hex
import android.content.Context
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.util.ReflectionHelpers
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

private const val WEAR_GATEWAY_READY_TIMEOUT_MS = 15_000L
private const val WEAR_SESSIONS_SEARCH = "wear-runtime-proof"

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class NodeRuntimeWearProxyTest {
  @Test
  fun selectionFromThePreviousGatewayIsNeverResolvedOnTheFocusedGateway() =
    runBlocking {
      val app = RuntimeEnvironment.getApplication()
      val first = NodeRuntimeWearGateway()
      val second = NodeRuntimeWearGateway()
      val prefs = SecurePrefs(app, app.getSharedPreferences("wear-scope-${UUID.randomUUID()}", Context.MODE_PRIVATE))
      listOf(first, second).forEach { gateway ->
        prefs.gatewayRegistry.upsert(gatewayRegistryEntry(gateway.endpoint, existing = null))
        prefs.saveGatewayCredentials(gateway.endpoint.stableId, token = "synthetic-wear-runtime-token")
      }
      prefs.gatewayRegistry.setActive(first.endpoint.stableId)
      val runtime = NodeRuntime.forGatewayAuthReset(app, prefs)
      try {
        runtime.connect(first.endpoint)
        awaitPhoneSessionsReady(runtime, first.endpoint)
        val firstStatus = checkNotNull(runtime.handleWearProxyRequest("watch-1", request(WearRpcMethod.ProxyStatus)).result).jsonObject
        val firstRoute = firstStatus.getValue("gatewayRoute").jsonPrimitive.content
        val lookupCapabilities = firstStatus.getValue("capabilities").jsonArray.map { it.jsonPrimitive.content }
        assertTrue(WearProxyCapability.ScopedSessionSelectionLookup.wireValue in lookupCapabilities)
        assertFalse(WearProxyCapability.SessionSelectionLookup.wireValue in lookupCapabilities)
        runtime.switchToGateway(second.endpoint.stableId)
        awaitPhoneSessionsReady(runtime, second.endpoint)
        val secondRoute = wearSha256Hex(second.endpoint.stableId)
        first.wearCalls.clear()

        // The Watch asked about its first-Gateway chat before it learned about the switch.
        for (expectedRoute in listOf(firstRoute, null)) {
          second.wearCalls.clear()
          val stale = runtime.handleWearProxyRequest("watch-1", sessionsRequest("agent:main:wear-first-only", expectedRoute))
          val staleResult = checkNotNull(stale.result).jsonObject
          assertEquals(secondRoute, staleResult.getValue("gatewayRoute").jsonPrimitive.content)
          assertFalse("selectedSessionValid" in staleResult)
          assertEquals(listOf("sessions.list"), second.wearCalls.map { (method) -> method })
          assertTrue(first.wearCalls.isEmpty())
        }

        // The same-Gateway off-page check still reaches the focused Gateway.
        second.wearCalls.clear()
        val confirmed = runtime.handleWearProxyRequest("watch-1", sessionsRequest("agent:main:wear-second-deep", secondRoute))
        assertTrue(confirmed.ok)
        assertTrue(
          checkNotNull(confirmed.result)
            .jsonObject
            .getValue("selectedSessionValid")
            .jsonPrimitive.content
            .toBoolean(),
        )
        assertEquals(listOf("sessions.list", "sessions.describe"), second.wearCalls.map { (method) -> method })
        val lookupParams = second.wearCalls.last().second
        assertEquals("agent:main:wear-second-deep", lookupParams.getValue("key").jsonPrimitive.content)
        assertTrue(first.wearCalls.isEmpty())
      } finally {
        closeNodeRuntimeTestFixture(runtime)
        first.close()
        second.close()
      }
    }

  @Test
  fun phoneAliasUsesItsCapturedOwnerAndSuppressesAnArchive() =
    runBlocking {
      val app = RuntimeEnvironment.getApplication()
      val gateway = NodeRuntimeWearGateway(listOf("main", "work"))
      val prefs = SecurePrefs(app, app.getSharedPreferences("wear-alias-${UUID.randomUUID()}", Context.MODE_PRIVATE))
      prefs.gatewayRegistry.upsert(gatewayRegistryEntry(gateway.endpoint, existing = null))
      prefs.saveGatewayCredentials(gateway.endpoint.stableId, token = "synthetic-wear-runtime-token")
      prefs.gatewayRegistry.setActive(gateway.endpoint.stableId)
      val runtime = NodeRuntime.forGatewayAuthReset(app, prefs)
      try {
        runtime.connect(gateway.endpoint)
        awaitPhoneSessionsReady(runtime, gateway.endpoint)
        runtime.switchChatSession("wear-alias", "work")
        val status = runtime.handleWearProxyRequest("watch-1", request(WearRpcMethod.ProxyStatus))
        assertEquals(
          "wear-alias",
          checkNotNull(status.result)
            .jsonObject
            .getValue("activeSessionKey")
            .jsonPrimitive.content,
        )
        val foreign = runtime.handleWearProxyRequest("watch-1", request(WearRpcMethod.SessionsList))
        assertTrue(foreign.ok)
        assertEquals(JsonNull, checkNotNull(foreign.result).jsonObject.getValue("activeSessionKey"))
        runtime.selectChatAgent("work")
        runtime.switchChatSession("wear-alias", "work")
        val canonical = "agent:work:wear-alias"
        gateway.wearCalls.clear()
        val active = runtime.handleWearProxyRequest("watch-1", request(WearRpcMethod.SessionsList))
        assertTrue(active.ok)
        assertEquals(
          canonical,
          checkNotNull(active.result)
            .jsonObject
            .getValue("activeSessionKey")
            .jsonPrimitive.content,
        )
        assertEquals(
          "work",
          gateway.wearCalls
            .last { it.first == "sessions.describe" }
            .second
            .getValue("agentId")
            .jsonPrimitive.content,
        )
        gateway.archivedSessionKey = canonical
        val archived = runtime.handleWearProxyRequest("watch-1", request(WearRpcMethod.SessionsList))
        assertTrue(archived.ok)
        assertEquals(JsonNull, checkNotNull(archived.result).jsonObject.getValue("activeSessionKey"))
      } finally {
        closeNodeRuntimeTestFixture(runtime)
        gateway.close()
      }
    }

  @Test
  fun phoneProvisionalFallbackRequiresCurrentAuthorizedHistory() =
    runBlocking {
      val app = RuntimeEnvironment.getApplication()
      val gateway = NodeRuntimeWearGateway()
      val prefs = SecurePrefs(app, app.getSharedPreferences("wear-provisional-${UUID.randomUUID()}", Context.MODE_PRIVATE))
      prefs.gatewayRegistry.upsert(gatewayRegistryEntry(gateway.endpoint, existing = null))
      prefs.saveGatewayCredentials(gateway.endpoint.stableId, token = "synthetic-wear-runtime-token")
      prefs.gatewayRegistry.setActive(gateway.endpoint.stableId)
      val runtime = NodeRuntime.forGatewayAuthReset(app, prefs)
      try {
        runtime.connect(gateway.endpoint)
        awaitPhoneSessionsReady(runtime, gateway.endpoint)
        for (hidden in listOf(false, true)) {
          val key = if (hidden) "agent:main:wear-hidden" else "agent:main:wear-new"
          gateway.missingSessionKey = key
          val history = CompletableDeferred<Unit>()
          gateway.historyGate = history
          gateway.rejectMissingHistory = hidden
          gateway.missingHistoryRequests.set(0)
          runtime.switchChatSession(key, "main")
          withTimeout(WEAR_GATEWAY_READY_TIMEOUT_MS) {
            while (gateway.missingHistoryRequests.get() == 0) delay(10)
          }
          val pending = runtime.handleWearProxyRequest("watch-1", request(WearRpcMethod.SessionsList))
          assertEquals(JsonNull, checkNotNull(pending.result).jsonObject.getValue("activeSessionKey"))
          history.complete(Unit)
          withTimeout(WEAR_GATEWAY_READY_TIMEOUT_MS) {
            while (runtime.chat.historyLoading.value) delay(10)
          }
          val loaded = runtime.handleWearProxyRequest("watch-1", request(WearRpcMethod.SessionsList))
          val result = checkNotNull(loaded.result).jsonObject
          assertEquals(if (hidden) JsonNull else JsonPrimitive(key), result.getValue("activeSessionKey"))
        }
      } finally {
        gateway.historyGate?.complete(Unit)
        closeNodeRuntimeTestFixture(runtime)
        gateway.close()
      }
    }

  @Test
  fun wearRequestsRecoverOnlyAfterThePhoneOperatorSessionIsReady() =
    runBlocking {
      val app = RuntimeEnvironment.getApplication()
      val gateway = NodeRuntimeWearGateway()
      val prefs =
        SecurePrefs(
          app,
          app.getSharedPreferences("wear-runtime-${UUID.randomUUID()}", Context.MODE_PRIVATE),
        )
      prefs.setManualEnabled(true)
      prefs.setManualHost(gateway.endpoint.host)
      prefs.setManualPort(gateway.endpoint.port)
      prefs.setManualTls(false)
      prefs.gatewayRegistry.upsert(
        GatewayRegistryEntry(
          stableId = gateway.endpoint.stableId,
          kind = GatewayRegistryEntryKind.MANUAL,
          name = gateway.endpoint.name,
          host = gateway.endpoint.host,
          port = gateway.endpoint.port,
          tls = false,
        ),
      )
      prefs.gatewayRegistry.setActive(gateway.endpoint.stableId)
      prefs.saveGatewayCredentials(gateway.endpoint.stableId, token = "synthetic-wear-runtime-token")
      val runtime = NodeRuntime.forGatewayAuthReset(app, prefs)

      try {
        gateway.holdNodeHellos()
        gateway.rejectOperatorProtocol = true
        runtime.connect(gateway.endpoint)
        withTimeout(WEAR_GATEWAY_READY_TIMEOUT_MS) {
          while (runtime.gatewayConnectionDisplay.value.problem
              ?.code != "PROTOCOL_MISMATCH"
          ) {
            delay(10)
          }
        }
        repeat(2) {
          val incompatible = checkNotNull(runtime.handleWearProxyRequest("watch-1", request(WearRpcMethod.ProxyStatus)).result).jsonObject
          assertEquals("incompatible", incompatible.getValue("failure").jsonPrimitive.content)
          assertEquals("false", incompatible.getValue("connected").jsonPrimitive.content)
        }
        gateway.rejectOperatorProtocol = false
        runtime.refreshGatewayConnection()
        awaitOperatorReady(runtime, gateway.endpoint)
        assertTrue(runtime.handleWearProxyRequest("watch-1", sessionsRequest()).ok)
        val status = runtime.handleWearProxyRequest("watch-1", request(WearRpcMethod.ProxyStatus))
        assertFalse("failure" in checkNotNull(status.result).jsonObject)
        assertTrue(
          checkNotNull(status.result).jsonObject.getValue("capabilities").jsonArray.any {
            it.jsonPrimitive.content == WearProxyCapability.SessionScopedModelCatalog.wireValue
          },
        )
        val catalog =
          runtime.handleWearProxyRequest(
            "watch-1",
            WearMessage.Request(
              requestId = UUID.randomUUID().toString(),
              method = WearRpcMethod.ModelsList,
              params = buildJsonObject { put("sessionKey", "agent:main:watch-catalog") },
            ),
          )
        assertTrue(catalog.ok)
        val catalogResult = checkNotNull(catalog.result).jsonObject
        assertEquals(
          listOf("fixture/watch", "fixture/native"),
          catalogResult.getValue("models").jsonArray.map {
            it.jsonObject
              .getValue("ref")
              .jsonPrimitive.content
          },
        )
        assertEquals("true", catalogResult.getValue("refreshFailed").jsonPrimitive.content)
        assertEquals(
          buildJsonObject {
            put("sessionKey", "agent:main:watch-catalog")
            put("view", "configured")
            put("includeDetails", true)
          },
          gateway.wearModelRequest.get(),
        )
        gateway.releaseNodeHellos()
        awaitPhoneSessionsReady(runtime, gateway.endpoint)

        suspend fun openOnWatch(
          node: String,
          key: String,
        ) = assertTrue(runtime.handleWearProxyRequest(node, request(WearRpcMethod.ChatHistory).copy(params = buildJsonObject { put("sessionKey", key) })).ok)
        val expected = mutableListOf<String>()

        suspend fun awaitLiveText(vararg calls: String) {
          expected += calls
          withTimeoutOrNull(WEAR_GATEWAY_READY_TIMEOUT_MS) { while (gateway.liveText.size < expected.size) delay(10) }
          assertEquals(expected, gateway.liveText.toList())
        }
        gateway.liveTextGate = CompletableDeferred()
        openOnWatch("watch-1", "agent:main:a")
        awaitLiveText()
        gateway.liveTextGate?.complete(Unit)
        awaitLiveText("subscribe android-wear-watch-1 agent:main:a")

        gateway.holdOperatorHellos()
        gateway.holdNodeHellos()
        val disconnected = runtime.handleWearProxyRequest("watch-1", request(WearRpcMethod.GatewayDisconnect))
        assertFalse(
          checkNotNull(disconnected.result)
            .jsonObject
            .getValue("connected")
            .jsonPrimitive.content
            .toBoolean(),
        )
        assertEquals(
          "gateway_offline",
          checkNotNull(disconnected.result)
            .jsonObject
            .getValue("failure")
            .jsonPrimitive.content,
        )
        assertUnavailable(runtime.handleWearProxyRequest("watch-1", sessionsRequest()))

        val reconnecting = runtime.handleWearProxyRequest("watch-1", request(WearRpcMethod.GatewayConnect))
        assertFalse(
          checkNotNull(reconnecting.result)
            .jsonObject
            .getValue("connected")
            .jsonPrimitive.content
            .toBoolean(),
        )
        gateway.awaitHeldOperatorHello()
        assertUnavailable(runtime.handleWearProxyRequest("watch-1", sessionsRequest()))

        gateway.releaseOperatorHellos()
        awaitOperatorReady(runtime, gateway.endpoint)
        val recovered = runtime.handleWearProxyRequest("watch-1", sessionsRequest())

        assertTrue(recovered.ok)
        assertEquals(
          0,
          checkNotNull(recovered.result)
            .jsonObject
            .getValue("sessions")
            .jsonArray.size,
        )
        assertEquals(2, gateway.wearSessionsRequests.get())

        openOnWatch("watch-1", "agent:main:a")
        awaitLiveText("subscribe android-wear-watch-1 agent:main:a")
        openOnWatch("watch-2", "agent:main:b")
        awaitLiveText("subscribe android-wear-watch-2 agent:main:b")
        val otherGateway =
          buildJsonObject {
            put("sessionKey", "agent:main:a")
            put("gatewayRoute", "other")
          }
        assertFalse(runtime.handleWearProxyRequest("watch-2", request(WearRpcMethod.ChatHistory).copy(params = otherGateway)).ok)
        val mic = ReflectionHelpers.getField<Lazy<MicCaptureManager>>(runtime, "micCapture\$delegate").value
        mic.submitTranscribedMessage("Hello")
        withTimeout(WEAR_GATEWAY_READY_TIMEOUT_MS) { while (gateway.wearSends.isEmpty()) delay(10) }
        val sent = gateway.wearSends.single()
        val micSession = sent.getValue("sessionKey").jsonPrimitive.content
        awaitLiveText("subscribe android-voice $micSession", "send $micSession")
        val run = """"sessionKey":"$micSession","runId":${sent["idempotencyKey"]}"""
        gateway.publishChat("""{"state":"delta",$run,"message":{"role":"assistant","content":"Hi"}}""")
        withTimeout(WEAR_GATEWAY_READY_TIMEOUT_MS) { mic.conversation.first { entries -> entries.any { it.text == "Hi" && it.isStreaming } } }
        gateway.publishChat("""{"state":"aborted",$run}""")
        awaitLiveText("unsubscribe android-voice $micSession")
        gateway.liveTextGate = CompletableDeferred()
        mic.submitTranscribedMessage("Again")
        awaitLiveText("send $micSession")
        gateway.liveTextGate?.complete(Unit)
        awaitLiveText("subscribe android-voice $micSession")
      } finally {
        gateway.releaseOperatorHellos()
        gateway.releaseNodeHellos()
        closeNodeRuntimeTestFixture(runtime)
        gateway.close()
      }
    }

  @Test
  @Config(application = NodeApp::class)
  fun watchSendUsesTheNotifyingGatewayWithoutChangingPhoneFocus() =
    runBlocking {
      val app = RuntimeEnvironment.getApplication() as NodeApp
      val origin = NodeRuntimeWearGateway()
      val other = NodeRuntimeWearGateway()
      val prefs = SecurePrefs(app, app.getSharedPreferences("wear-route-${UUID.randomUUID()}", Context.MODE_PRIVATE))
      listOf(origin, other).forEach { gateway ->
        prefs.gatewayRegistry.upsert(gatewayRegistryEntry(gateway.endpoint, existing = null))
        prefs.saveGatewayCredentials(gateway.endpoint.stableId, token = "synthetic-wear-runtime-token")
      }
      prefs.gatewayRegistry.setActive(origin.endpoint.stableId)
      val runtime = NodeRuntime.forGatewayAuthReset(app, prefs)
      val capturedEvent = CompletableDeferred<WearMessage.Event>()
      val bridgeJob = SupervisorJob()
      val bridge =
        WearProxyBridge(
          scope = CoroutineScope(bridgeJob + Dispatchers.Default),
          sender =
            WearMessageSender { _, path, bytes ->
              if (path == WearProtocol.EVENT_PATH) {
                val event = (WearProtocolCodec.decode(bytes) as WearDecodeResult.Success).message as WearMessage.Event
                if (event.event == WearEventType.Chat) capturedEvent.complete(event)
              }
            },
          peerResolver = WearPeerResolver { setOf("watch-1") },
          handleRequest = runtime::handleWearProxyRequest,
        )
      val bridgeField = NodeApp::class.java.getDeclaredField("wearProxyBridge\$delegate").apply { isAccessible = true }
      val previousBridge = bridgeField.get(app)
      bridgeField.set(app, lazyOf(bridge))
      try {
        runtime.connect(origin.endpoint)
        awaitPhoneSessionsReady(runtime, origin.endpoint)
        origin.publishNotification()
        val notification = checkNotNull(withTimeout(WEAR_GATEWAY_READY_TIMEOUT_MS) { capturedEvent.await() }.payload).jsonObject
        assertEquals(wearSha256Hex(origin.endpoint.stableId), notification["gatewayRoute"]?.jsonPrimitive?.content)
        val send =
          request(WearRpcMethod.ChatSend).copy(
            params =
              buildJsonObject {
                put("sessionKey", "agent:main:main") // Deliberately valid on both Gateways.
                put("message", "Draft from the first Gateway")
                put("idempotencyKey", "wear-origin-send")
                notification["gatewayRoute"]?.let { put("gatewayRoute", it) }
              },
          )
        runtime.switchToGateway(other.endpoint.stableId)
        awaitPhoneSessionsReady(runtime, other.endpoint)
        val secondary = ReflectionHelpers.getField<Map<String, Any>>(runtime, "secondaryOperatorSessions")
        withTimeout(WEAR_GATEWAY_READY_TIMEOUT_MS) {
          while (secondary[origin.endpoint.stableId]?.let { ReflectionHelpers.getField<GatewaySession>(it, "session").isReady() } != true) delay(10)
        }

        assertTrue(runtime.handleWearProxyRequest("watch-1", send).ok)
        assertEquals(emptyList<JsonObject>(), other.wearSends.toList())
        assertEquals(
          listOf(
            buildJsonObject {
              put("sessionKey", "agent:main:main")
              put("message", "Draft from the first Gateway")
              put("idempotencyKey", "wear-origin-send")
              put("deliver", false)
            },
          ),
          origin.wearSends.toList(),
        )
        assertEquals(other.endpoint.stableId, runtime.activeGatewayStableId.value)
        for (reason in listOf(null, "chat-input-failed")) {
          origin.wearSendError =
            ErrorShape("UNAVAILABLE", "Send failed", GatewayErrorDetails(null, false, null, reason = reason))
          assertEquals(reason ?: "UNAVAILABLE", runtime.handleWearProxyRequest("watch-1", send).error?.code)
          assertTrue(other.wearSends.isEmpty())
          assertEquals(other.endpoint.stableId, runtime.activeGatewayStableId.value)
        }
        origin.wearSendError = null
        runtime.setGatewayConnectionEnabled(origin.endpoint.stableId, false)
        assertEquals("gateway_changed", runtime.handleWearProxyRequest("watch-1", send).error?.code)
        assertEquals(3, origin.wearSends.size)
        assertTrue(other.wearSends.isEmpty())
      } finally {
        closeNodeRuntimeTestFixture(runtime)
        bridgeJob.cancelAndJoin()
        bridgeField.set(app, previousBridge)
        origin.close()
        other.close()
      }
    }

  private suspend fun awaitOperatorReady(
    runtime: NodeRuntime,
    endpoint: GatewayEndpoint,
  ) {
    val session = readGatewaySession(runtime, "operatorSession")
    val statusLock = ReflectionHelpers.getField<Any>(runtime, "gatewayStatusLock")
    withTimeout(WEAR_GATEWAY_READY_TIMEOUT_MS) {
      while (
        session.captureRequestLease(endpoint.stableId)?.isCurrent() != true ||
        !synchronized(statusLock) {
          ReflectionHelpers.getField<Boolean>(runtime, "operatorConnected")
        }
      ) {
        delay(10)
      }
    }
  }

  private suspend fun awaitPhoneSessionsReady(
    runtime: NodeRuntime,
    endpoint: GatewayEndpoint,
  ) {
    awaitSessionReady(runtime, endpoint, "nodeSession")
    awaitOperatorReady(runtime, endpoint)
  }

  private suspend fun awaitSessionReady(
    runtime: NodeRuntime,
    endpoint: GatewayEndpoint,
    fieldName: String,
  ) {
    val session = readGatewaySession(runtime, fieldName)
    withTimeout(WEAR_GATEWAY_READY_TIMEOUT_MS) {
      while (session.captureRequestLease(endpoint.stableId)?.isCurrent() != true) {
        delay(10)
      }
    }
  }

  private fun readGatewaySession(
    runtime: NodeRuntime,
    fieldName: String,
  ): GatewaySession = ReflectionHelpers.getField(runtime, fieldName)

  private fun assertUnavailable(response: WearMessage.Response) {
    assertFalse(response.ok)
    assertEquals("unavailable", response.error?.code)
  }

  private fun request(method: WearRpcMethod): WearMessage.Request =
    WearMessage.Request(
      requestId = UUID.randomUUID().toString(),
      method = method,
      params = buildJsonObject {},
    )

  private fun sessionsRequest(
    selectedSessionKey: String? = null,
    gatewayRoute: String? = null,
  ): WearMessage.Request =
    WearMessage.Request(
      requestId = UUID.randomUUID().toString(),
      method = WearRpcMethod.SessionsList,
      params =
        buildJsonObject {
          put("search", WEAR_SESSIONS_SEARCH)
          selectedSessionKey?.let { put("selectedSessionKey", it) }
          gatewayRoute?.let { put("gatewayRoute", it) }
        },
    )
}

private class NodeRuntimeWearGateway(
  private val agentIds: List<String> = listOf("main"),
) : AutoCloseable {
  private val operatorHelloGate = GatewayHelloGate()
  private val nodeHelloGate = GatewayHelloGate()

  @Volatile var rejectOperatorProtocol = false

  @Volatile var wearSendError: ErrorShape? = null

  @Volatile var archivedSessionKey: String? = null

  @Volatile var missingSessionKey: String? = null

  @Volatile var historyGate: CompletableDeferred<Unit>? = null

  @Volatile var rejectMissingHistory = false

  val missingHistoryRequests = AtomicInteger()
  val wearSessionsRequests = AtomicInteger()
  val wearSends = CopyOnWriteArrayList<JsonObject>()
  val wearModelRequest = AtomicReference<JsonObject?>()
  private val server = GatewayWireTestServer(prepareResponse = ::response)
  val endpoint get() = server.endpoint
  private val operatorRequest = AtomicReference<GatewayWireRequest>()

  fun publishNotification() = publishChat("""{"state":"final","sessionKey":"agent:main:main","runId":"wear-notify","message":{"id":"notification-a","role":"assistant","content":"Reply from A"}}""")

  fun publishChat(payload: String) = check(operatorRequest.get().socket.send("""{"type":"event","event":"chat","payload":$payload}"""))

  val liveText = CopyOnWriteArrayList<String>()

  @Volatile var liveTextGate: CompletableDeferred<Unit>? = null

  /** Watch-originated roster calls, identified by the Watch search or a selection lookup. */
  val wearCalls = CopyOnWriteArrayList<Pair<String, JsonObject>>()

  fun holdOperatorHellos() {
    operatorHelloGate.hold()
  }

  fun holdNodeHellos() {
    nodeHelloGate.hold()
  }

  suspend fun awaitHeldOperatorHello() {
    operatorHelloGate.awaitHeld()
  }

  fun releaseOperatorHellos() {
    operatorHelloGate.release { request -> sendHello(request, role = "operator") }
  }

  fun releaseNodeHellos() {
    nodeHelloGate.release { request -> sendHello(request, role = "node") }
  }

  private fun response(request: GatewayWireRequest): suspend () -> Unit {
    val method = request.method
    val params = request.params
    if (method == "connect") {
      val role = checkNotNull(params["role"]?.jsonPrimitive?.content)
      if (role == "operator") operatorRequest.set(request)
      val gate = if (role == "operator") operatorHelloGate else nodeHelloGate
      if (!gate.capture(request)) sendHello(request, role)
      return {}
    }
    if (method.startsWith("sessions.messages.")) {
      val (key, owner) = listOf("key", "subscriptionId").map { params.getValue(it).jsonPrimitive.content }
      return {
        if (owner != "android-chat") {
          liveTextGate?.await()
          liveText += "${method.removePrefix("sessions.messages.")} $owner $key"
        }
        request.reply("{}")
      }
    }
    if (params["key"]?.jsonPrimitive?.content?.contains(":wear-") == true || params["search"]?.jsonPrimitive?.content == WEAR_SESSIONS_SEARCH) wearCalls += method to params
    val payload =
      if (method == "agents.list") {
        buildJsonObject {
          put("defaultId", "main")
          put("mainKey", "main")
          put("agents", buildJsonArray { agentIds.forEach { add(buildJsonObject { put("id", it) }) } })
        }.toString()
      } else if (method == "chat.send") {
        liveText += "send ${params.getValue("sessionKey").jsonPrimitive.content}"
        wearSends += params
        wearSendError?.let { error -> return { request.reject(error) } }
        "{}"
      } else if (method == "sessions.describe") {
        val key = params.getValue("key").jsonPrimitive.content
        if (key.contains(":wear-") && key != missingSessionKey) {
          buildJsonObject {
            put(
              "session",
              buildJsonObject {
                put("key", key)
                put("archived", key == archivedSessionKey)
              },
            )
          }.toString()
        } else {
          """{"session":null}"""
        }
      } else if (method == "chat.history" && params["sessionKey"]?.jsonPrimitive?.content == missingSessionKey) {
        val gate = historyGate
        val hidden = rejectMissingHistory
        missingHistoryRequests.incrementAndGet()
        return {
          gate?.await()
          if (hidden) request.reject(ErrorShape("INVALID_REQUEST", "Session not found")) else request.reply("""{"messages":[]}""")
        }
      } else if (method == "sessions.list") {
        if (params["search"]?.jsonPrimitive?.content == WEAR_SESSIONS_SEARCH) {
          wearSessionsRequests.incrementAndGet()
        }
        """{"sessions":[]}"""
      } else if (method == "models.list" && params["sessionKey"]?.jsonPrimitive?.content == "agent:main:watch-catalog") {
        wearModelRequest.set(params)
        """{"models":[{"id":"watch","provider":"fixture","name":"Watch","available":true},{"id":"native","provider":"fixture","name":"Native"},{"id":"refused","provider":"fixture","name":"Refused","available":false},{"id":"automatic","provider":"fixture","name":"Automatic","available":true,"manualSelectionAllowed":false}],"refreshFailed":true}"""
      } else {
        "{}"
      }
    return { request.reply(payload) }
  }

  private fun sendHello(
    request: GatewayWireRequest,
    role: String,
  ) {
    if (role == "operator" && rejectOperatorProtocol) {
      request.reject(
        ErrorShape(
          "INVALID_REQUEST",
          "Versions differ",
          GatewayErrorDetails(
            "PROTOCOL_MISMATCH",
            false,
            null,
            clientMinProtocol = 4,
            clientMaxProtocol = 4,
            expectedProtocol = 5,
            minimumProbeProtocol = 4,
          ),
        ),
      )
      return
    }
    val scopes = if (role == "operator") """["operator.read","operator.write","operator.admin"]""" else "[]"
    request.reply(
      """{"type":"hello-ok","protocol":3,"server":{"host":"wear-runtime","version":"proof"},"features":{"methods":["agents.list","sessions.list","models.list","sessions.messages.subscribe","sessions.messages.unsubscribe"],"events":[],"capabilities":["session-scoped-model-catalog"]},"auth":{"role":"$role","scopes":$scopes},"snapshot":{"sessionDefaults":{"mainSessionKey":"agent:main:main"}}}""",
    )
  }

  override fun close() = runBlocking { server.close() }
}

private class GatewayHelloGate {
  private val lock = Any()
  private var held = false
  private var observed = CompletableDeferred<Unit>()
  private val pending = mutableListOf<GatewayWireRequest>()

  fun hold() {
    synchronized(lock) {
      check(!held)
      check(pending.isEmpty())
      observed = CompletableDeferred()
      held = true
    }
  }

  suspend fun awaitHeld() {
    val signal = synchronized(lock) { observed }
    withTimeout(WEAR_GATEWAY_READY_TIMEOUT_MS) {
      signal.await()
    }
  }

  fun capture(request: GatewayWireRequest): Boolean =
    synchronized(lock) {
      if (!held) return@synchronized false
      pending += request
      observed.complete(Unit)
      true
    }

  fun release(sendHello: (GatewayWireRequest) -> Unit) {
    val captured =
      synchronized(lock) {
        held = false
        pending.toList().also { pending.clear() }
      }
    captured.forEach(sendHello)
  }
}
