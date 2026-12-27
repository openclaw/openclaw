package ai.openclaw.app

import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.chat.ChatTranscriptCache
import ai.openclaw.app.gateway.BrowserSessionLifecycleTest
import ai.openclaw.app.gateway.DeviceAuthPayload
import ai.openclaw.app.gateway.DeviceAuthStore
import ai.openclaw.app.gateway.DeviceIdentityStore
import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.gateway.GATEWAY_CONNECT_TIMEOUT_MS
import ai.openclaw.app.gateway.GatewayConnectOptions
import ai.openclaw.app.gateway.GatewayEndpoint
import ai.openclaw.app.gateway.GatewayErrorDetails
import ai.openclaw.app.gateway.GatewayHelloSummary
import ai.openclaw.app.gateway.GatewayProxyCredentials
import ai.openclaw.app.gateway.GatewayProxySaveResult
import ai.openclaw.app.gateway.GatewayRegistryEntry
import ai.openclaw.app.gateway.GatewayRegistryEntryKind
import ai.openclaw.app.gateway.GatewaySession
import ai.openclaw.app.gateway.GatewayTlsParams
import ai.openclaw.app.gateway.GatewayTlsProbeFailure
import ai.openclaw.app.gateway.GatewayTlsProbeResult
import ai.openclaw.app.gateway.GatewayTlsTestObservation
import ai.openclaw.app.gateway.ReverseProxyBrowserSessions
import ai.openclaw.app.gateway.admitBrowserOperator
import ai.openclaw.app.gateway.gatewayProxyDestination
import ai.openclaw.app.gateway.gatewayTlsTestFixture
import ai.openclaw.app.gateway.tlsTestCauses
import ai.openclaw.app.node.ConnectionManager
import ai.openclaw.app.node.InvokeDispatcher
import ai.openclaw.app.protocol.OpenClawCameraCommand
import ai.openclaw.app.protocol.OpenClawLocationCommand
import ai.openclaw.app.protocol.OpenClawTalkCommand
import ai.openclaw.app.ui.GatewayConnectPlan
import ai.openclaw.app.ui.GatewaySavedAuthAction
import ai.openclaw.app.ui.canFinishNodeCapabilityApproval
import ai.openclaw.app.ui.canFinishOnboarding
import ai.openclaw.app.ui.nodeCapabilityApprovalNeedsUserAction
import ai.openclaw.app.ui.resolveGatewayConnectConfig
import ai.openclaw.app.ui.resolveScannedSetupCodeResult
import ai.openclaw.app.voice.MicCaptureManager
import ai.openclaw.app.voice.TalkModeManager
import android.Manifest
import android.content.Context
import android.content.SharedPreferences
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModelStore
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.job
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestCoroutineScheduler
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.yield
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.QueueDispatcher
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.mockwebserver.SocketPolicy
import okio.ByteString
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.junit.runners.model.MultipleFailureException
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowNetwork
import org.robolectric.shadows.ShadowNetworkCapabilities
import java.io.IOException
import java.lang.reflect.Field
import java.net.InetAddress
import java.net.Proxy
import java.net.ProxySelector
import java.net.SocketAddress
import java.net.URI
import java.security.cert.CertificateException
import java.util.Base64
import java.util.UUID
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class GatewayBootstrapAuthTest {
  private data class RuntimeFixture(
    val runtime: NodeRuntime,
    val startupJobs: List<Job>,
  )

  private val runtimes = mutableListOf<RuntimeFixture>()
  private val previousProxySelector = ProxySelector.getDefault()
  private val gatewayServerDelegate =
    lazy {
      MockWebServer().apply {
        (dispatcher as QueueDispatcher).setFailFast(MockResponse().setResponseCode(503))
        start(InetAddress.getByName("127.0.0.1"), 0)
      }
    }
  private val gatewayServer by gatewayServerDelegate

  @After
  fun closeFixtures() {
    val failures =
      runtimes
        .mapNotNull { (runtime, startupJobs) ->
          runCatching {
            try {
              drainWithMainLooper {
                // Stop discovery/fleet producers before snapshotting sessions. Keep their shared
                // parent alive until disconnect tails have drained accepted frames and callbacks.
                startupJobs.forEach { it.cancel() }
                startupJobs.joinAll()
                val sessions =
                  listOf(readField<GatewaySession>(runtime, "operatorSession"), readField<GatewaySession>(runtime, "nodeSession")) +
                    readField<Map<String, Any>>(runtime, "secondaryOperatorSessions").values.map { readField<GatewaySession>(it, "session") }
                runtime.disconnect()
                sessions.forEach { it.disconnectAndJoin() }
              }
            } finally {
              closeNodeRuntimeTestFixture(runtime)
            }
          }.exceptionOrNull()
        }.toMutableList()
    try {
      if (gatewayServerDelegate.isInitialized()) {
        runCatching { gatewayServer.shutdown() }.exceptionOrNull()?.let(failures::add)
      }
    } finally {
      ProxySelector.setDefault(previousProxySelector)
    }
    MultipleFailureException.assertEmpty(failures)
  }

  private fun trackRuntime(runtime: NodeRuntime): NodeRuntime =
    runtime.also {
      runtimes +=
        RuntimeFixture(
          it,
          readField<CoroutineScope>(it, "scope")
            .coroutineContext.job.children
            .toList(),
        )
    }

  private fun gatewayEndpoint(): GatewayEndpoint = GatewayEndpoint.manual("127.0.0.1", gatewayServer.port)

  private fun tlsGatewayEndpoint(): GatewayEndpoint = GatewayEndpoint.manual("gateway.test", gatewayServer.port, tlsEnabled = true)

  @Before
  fun setUpFixtures() {
    RuntimeEnvironment
      .getApplication()
      .getSharedPreferences("openclaw.node", android.content.Context.MODE_PRIVATE)
      .edit()
      .clear()
      .commit()
    // Numeric loopback is not a system-trust candidate. Route the synthetic DNS
    // authority through our proxy, and keep loopback independent of machine proxy settings.
    ProxySelector.setDefault(
      object : ProxySelector() {
        override fun select(uri: URI): List<Proxy> = if (uri.host == "gateway.test") listOf(gatewayServer.toProxyAddress()) else listOf(Proxy.NO_PROXY)

        override fun connectFailed(
          uri: URI,
          address: SocketAddress,
          failure: IOException,
        ) = Unit
      },
    )
  }

  @Test
  fun networkAttachmentWakesEveryDesiredSecondaryGateway() =
    runBlocking {
      data class Peer(
        val server: MockWebServer,
        val stalled: CompletableDeferred<Unit>,
        val resumed: CompletableDeferred<Unit>,
        val release: CountDownLatch,
      )
      val (app, prefs, runtime) = gatewayFixture()
      val peers =
        List(2) {
          val stalled = CompletableDeferred<Unit>()
          val resumed = CompletableDeferred<Unit>()
          val release = CountDownLatch(1)
          val attempts = AtomicInteger()
          val server =
            MockWebServer().apply {
              dispatcher =
                object : Dispatcher() {
                  override fun dispatch(request: RecordedRequest): MockResponse {
                    when (attempts.incrementAndGet()) {
                      3 -> {
                        stalled.complete(Unit)
                        release.await(10, TimeUnit.SECONDS)
                      }

                      4 -> {
                        resumed.complete(Unit)
                      }
                    }
                    return MockResponse().setResponseCode(503)
                  }
                }
              start()
            }
          Peer(server, stalled, resumed, release)
        }
      try {
        for (peer in peers) {
          val endpoint = GatewayEndpoint.manual("127.0.0.1", peer.server.port)
          prefs.gatewayRegistry.upsert(
            GatewayRegistryEntry(
              stableId = endpoint.stableId,
              kind = GatewayRegistryEntryKind.MANUAL,
              name = endpoint.name,
              host = endpoint.host,
              port = endpoint.port,
              tls = false,
            ),
          )
          prefs.saveGatewayCredentials(endpoint.stableId, token = "shared-token")
          runtime.setGatewayConnectionEnabled(endpoint.stableId, true)
        }
        // The real fleet collector creates both sessions. Hold their third HTTP upgrade
        // responses so only a recovery wake can admit another attempt before release.
        withTimeout(10_000) { peers.forEach { it.stalled.await() } }
        val network = ShadowNetwork.newInstance(321)
        val capabilities = ShadowNetworkCapabilities.newInstance()
        shadowOf(capabilities).addCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
        shadowOf(app.getSystemService(ConnectivityManager::class.java)).networkCallbacks.toList().forEach { callback ->
          callback.onAvailable(network)
          callback.onCapabilitiesChanged(network, capabilities)
        }
        withTimeout(2_000) { peers.forEach { it.resumed.await() } }
      } finally {
        peers.forEach { it.release.countDown() }
        runtime.disconnect()
        peers.forEach { it.server.shutdown() }
      }
    }

  @Test fun admittedOperatorCanLeavePairingWhileOptionalNodeIsPending() =
    runBlocking {
      withOnboardingGateway(operatorReady = true) { runtime, gateway, _ ->
        withTimeout(5_000) { gateway.nodeRequested.await() }
        withTimeout(5_000) { runtime.gatewayConnectionDisplay.first { it.isConnected } }
        assertFalse(runtime.nodeConnected.value)
        val ready = canFinishOnboarding(runtime.gatewayConnectionDisplay.value, gateway.server.endpoint.stableId)
        assertTrue("An admitted operator must not wait indefinitely for optional node approval", ready)
        assertFalse(nodeCapabilityApprovalNeedsUserAction(runtime.nodeCapabilityApproval.value))
      }
    }

  @Test fun admittedNodeCannotStandInForTheOperator() =
    runBlocking {
      withOnboardingGateway(operatorReady = false) { runtime, gateway, _ ->
        withTimeout(5_000) { gateway.operatorRequested.await() }
        withTimeout(5_000) { runtime.nodeConnected.first { it } }
        assertFalse(runtime.gatewayConnectionDisplay.value.isConnected)
        assertFalse(canFinishOnboarding(runtime.gatewayConnectionDisplay.value, gateway.server.endpoint.stableId))
      }
    }

  @Test fun anotherReadySavedGatewayCannotCompleteTheOriginalTarget() =
    runBlocking {
      withOnboardingGateway(operatorReady = true) { runtime, original, prefs ->
        val originalId = original.server.endpoint.stableId
        withTimeout(5_000) { runtime.gatewayConnectionDisplay.first { it.isConnected && it.targetStableId == originalId } }
        val second = OnboardingGateway(true)
        try {
          val endpoint = second.server.endpoint
          connectOnboardingGateway(runtime, second, "synthetic-second", replaceAuth = false)
          val display = withTimeout(5_000) { runtime.gatewayConnectionDisplay.first { it.isConnected && it.targetStableId == endpoint.stableId } }
          assertFalse(canFinishOnboarding(display, originalId))
          assertTrue(canFinishOnboarding(display, endpoint.stableId))
          assertEquals(2, prefs.gatewayRegistry.entries.value.size)
        } finally {
          second.server.close()
        }
      }
    }

  private suspend fun withOnboardingGateway(
    operatorReady: Boolean,
    action: suspend (NodeRuntime, OnboardingGateway, SecurePrefs) -> Unit,
  ) {
    val (runtime, prefs) = createNeutralizedRuntime()
    val gateway = OnboardingGateway(operatorReady)
    try {
      connectOnboardingGateway(runtime, gateway, "synthetic-shared", replaceAuth = true)
      action(runtime, gateway, prefs)
    } finally {
      gateway.server.close()
    }
  }

  private suspend fun connectOnboardingGateway(
    runtime: NodeRuntime,
    gateway: OnboardingGateway,
    token: String,
    replaceAuth: Boolean,
  ) {
    val endpoint = gateway.server.endpoint
    val operation = checkNotNull(runtime.beginGatewayConnectionOperation { true })
    assertTrue(
      runtime.configureGatewayAndConnect(endpoint, auth(token = token), operation, replaceAuth, clearComposer = {}) {
        runtime.prefs.saveGatewayCredentials(endpoint.stableId, token = token)
        runtime.prefs.gatewayRegistry.upsert(gatewayRegistryEntry(endpoint, null))
      },
    )
  }

  private class OnboardingGateway(
    operatorReady: Boolean,
  ) {
    val nodeRequested = CompletableDeferred<Unit>()
    val operatorRequested = CompletableDeferred<Unit>()
    val server =
      GatewayWireTestServer { request ->
        {
          when (request.method) {
            "connect" -> {
              val role = request.params["role"]!!.jsonPrimitive.content
              val scopes = request.params["scopes"]?.toString() ?: "[]"
              if (role == "node") nodeRequested.complete(Unit) else operatorRequested.complete(Unit)
              if ((role == "operator") == operatorReady) {
                request.reply("""{"auth":{"deviceToken":"synthetic-$role-token","role":"$role","scopes":$scopes},"features":{"methods":["agents.list"]},"snapshot":{"sessionDefaults":{"mainSessionKey":"main"}}}""")
              } else {
                request.reject(ErrorShape("NOT_PAIRED", "pairing required", GatewayErrorDetails("PAIRING_REQUIRED", false, null, requestId = "synthetic-$role-request")))
              }
            }

            "agents.list" -> {
              request.reply("""{"agents":[{"id":"main","name":"Synthetic"}],"defaultId":"main"}""")
            }

            else -> {
              request.reply("{}")
            }
          }
        }
      }
  }

  @Test
  fun nodeFirstBootstrapBecomesReadyWhenOperatorConnects() {
    assertReadyAfterBothSessionsConnect(nodeFirst = true)
  }

  @Test
  fun operatorFirstConnectionRefreshesApprovalWhenNodeConnects() {
    assertReadyAfterBothSessionsConnect(nodeFirst = false)
  }

  @OptIn(ExperimentalCoroutinesApi::class)
  private fun assertReadyAfterBothSessionsConnect(nodeFirst: Boolean) =
    runBlocking {
      val (app, prefs, runtime) = gatewayFixture()
      neutralizeColdStartAutoConnect(runtime)
      val originalScope = readField<CoroutineScope>(runtime, "scope")
      val clock = TestCoroutineScheduler()
      val refreshScope = CoroutineScope(SupervisorJob() + StandardTestDispatcher(clock))
      writeField(runtime, "scope", refreshScope)
      val deviceId = DeviceIdentityStore.withPrefs(app, prefs).loadOrCreate().deviceId
      val helloRequests = mapOf("node" to CompletableDeferred<Unit>(), "operator" to CompletableDeferred<Unit>())
      val releaseHello = mapOf("node" to CompletableDeferred<Unit>(), "operator" to CompletableDeferred<Unit>())
      val initialNodeListRead = CompletableDeferred<Unit>()
      val nodeHelloHandled = CompletableDeferred<Unit>()
      val nodeSession = readField<GatewaySession>(runtime, "nodeSession")
      val operatorSession = readField<GatewaySession>(runtime, "operatorSession")
      val onNodeConnected = readField<(GatewayHelloSummary) -> Unit>(nodeSession, "onConnected")
      val observeNodeConnected: (GatewayHelloSummary) -> Unit = { hello ->
        onNodeConnected(hello)
        nodeHelloHandled.complete(Unit)
      }
      writeField(nodeSession, "onConnected", observeNodeConnected)
      val wire =
        GatewayWireTestServer { request ->
          val role = request.params["role"]?.jsonPrimitive?.content
          if (request.method == "connect") helloRequests.getValue(checkNotNull(role)).complete(Unit)
          suspend {
            val payload =
              when (request.method) {
                "connect" -> {
                  releaseHello.getValue(checkNotNull(role)).await()
                  val scopes = if (role == "operator") "[\"operator.read\"]" else "[]"
                  """{"server":{"host":"Test gateway"},"features":{"methods":["agents.list","node.list"]},"auth":{"role":"$role","scopes":$scopes}}"""
                }

                "agents.list" -> {
                  """{"defaultId":"main","mainKey":"main","agents":[{"id":"main"}]}"""
                }

                "node.list" -> {
                  if (runtime.nodeConnected.value) {
                    """{"nodes":[{"nodeId":"$deviceId","paired":true,"connected":true,"approvalState":"approved"}]}"""
                  } else {
                    initialNodeListRead.complete(Unit)
                    """{"nodes":[]}"""
                  }
                }

                else -> {
                  "{}"
                }
              }
            request.reply(payload)
          }
        }

      suspend fun awaitBootstrap(condition: () -> Boolean) {
        withTimeout(10_000) {
          while (true) {
            clock.runCurrent()
            if (condition()) return@withTimeout
            delay(1)
          }
        }
      }

      fun ready(): Boolean =
        canFinishNodeCapabilityApproval(
          isOperatorConnected = runtime.gatewayConnectionDisplay.value.isConnected,
          isNodeConnected = runtime.nodeConnected.value,
          approval = runtime.nodeCapabilityApproval.value,
        )

      try {
        writeField(runtime, "connectedEndpoint", wire.endpoint)
        val manager = readField<ConnectionManager>(runtime, "connectionManager")
        nodeSession.connect(wire.endpoint, "bootstrap-proof", null, null, manager.buildNodeConnectOptions())
        operatorSession.connect(wire.endpoint, "bootstrap-proof", null, null, manager.buildOperatorConnectOptions())
        awaitBootstrap { helloRequests.values.all { it.isCompleted } }
        releaseHello.getValue(if (nodeFirst) "node" else "operator").complete(Unit)
        if (nodeFirst) {
          // The real node callback has queued its offline refresh before this scheduler drain.
          awaitBootstrap { nodeHelloHandled.isCompleted }
          clock.runCurrent()
        } else {
          // Settle the empty canonical read before node success can hide a missing refresh.
          awaitBootstrap { initialNodeListRead.isCompleted && !runtime.nodesDevicesRefreshing.value }
        }
        assertEquals(GatewayNodeCapabilityApproval.Loading, runtime.nodeCapabilityApproval.value)
        assertFalse(ready())
        assertFalse(runtime.nodesDevicesRefreshing.value)

        releaseHello.getValue(if (nodeFirst) "operator" else "node").complete(Unit)
        awaitBootstrap { runtime.nodeCapabilityApproval.value == GatewayNodeCapabilityApproval.Approved }
        assertEquals(GatewayNodeCapabilityApproval.Approved, runtime.nodeCapabilityApproval.value)
        assertTrue(ready())
      } finally {
        releaseHello.values.forEach { it.complete(Unit) }
        try {
          runtime.disconnect()
          nodeSession.disconnectAndJoin()
          operatorSession.disconnectAndJoin()
        } finally {
          writeField(nodeSession, "onConnected", onNodeConnected)
          writeField(runtime, "scope", originalScope)
          refreshScope.coroutineContext.job.cancel()
          clock.runCurrent()
          refreshScope.coroutineContext.job.join()
          wire.close()
        }
      }
    }

  @Test
  fun standaloneStatusPreservesLiveOperatorConnection() {
    val runtime = createTestRuntime(RuntimeEnvironment.getApplication())
    writeField(runtime, "operatorConnected", true)
    val method =
      runtime.javaClass.getDeclaredMethod(
        "setStandaloneGatewayStatus",
        String::class.java,
        GatewayConnectionProblem::class.java,
        NodeRuntime.GatewayConnectionOperation::class.java,
      )
    method.isAccessible = true

    method.invoke(runtime, "Verify gateway TLS fingerprint…", null, null)

    assertTrue(runtime.gatewayConnectionDisplay.value.isConnected)
    assertEquals("Verify gateway TLS fingerprint…", runtime.gatewayConnectionDisplay.value.statusText)
    assertNull(runtime.gatewayConnectionDisplay.value.problem)
  }

  @Test
  fun unstructuredRetryClearsEarlierOperatorAuthProblem() {
    val runtime = createTestRuntime(RuntimeEnvironment.getApplication())
    val session = readField<GatewaySession>(runtime, "operatorSession")
    val onDisconnected = readField<(String) -> Unit>(session, "onDisconnected")
    val onConnectFailure = readField<(ErrorShape, Boolean) -> Unit>(session, "onConnectFailure")

    onDisconnected("Gateway error: unauthorized")
    onConnectFailure(
      ErrorShape(
        code = "UNAUTHORIZED",
        message = "unauthorized",
        details =
          GatewayErrorDetails(
            code = "AUTH_TOKEN_MISSING",
            canRetryWithDeviceToken = false,
            recommendedNextStep = "provide_token",
          ),
      ),
      true,
    )
    val problemCode =
      runtime.gatewayConnectionDisplay.value.problem
        ?.code
    assertEquals(
      "AUTH_TOKEN_MISSING",
      problemCode,
    )

    onDisconnected("Reconnecting…")
    assertEquals("Reconnecting…", runtime.gatewayConnectionDisplay.value.statusText)
    assertNull(runtime.gatewayConnectionDisplay.value.problem)

    onDisconnected("Gateway error: timeout")
    assertEquals("Gateway error: timeout", runtime.gatewayConnectionDisplay.value.statusText)
    assertNull(runtime.gatewayConnectionDisplay.value.problem)
  }

  @Test
  fun networkProblemStaysVisibleDuringAutomaticOperatorRetry() {
    val runtime = createTestRuntime(RuntimeEnvironment.getApplication())
    val session = readField<GatewaySession>(runtime, "operatorSession")
    val onDisconnected = readField<(String) -> Unit>(session, "onDisconnected")
    val onConnectFailure = readField<(ErrorShape, Boolean) -> Unit>(session, "onConnectFailure")
    val failure =
      ai.openclaw.app.gateway
        .gatewayNetworkConnectError(timedOut = true)
    onConnectFailure(failure, false)
    for (status in listOf("Reconnecting…", "Connecting…")) {
      onDisconnected(status)
      assertEquals(failure.message, runtime.gatewayConnectionDisplay.value.statusText)
      assertEquals(
        "NETWORK_UNREACHABLE",
        runtime.gatewayConnectionDisplay.value.problem
          ?.code,
      )
    }
    onDisconnected("Offline")
    assertNull(runtime.gatewayConnectionDisplay.value.problem)
  }

  @Test
  fun retryableNodePairingProblemSurvivesReconnectStatus() {
    val runtime = createTestRuntime(RuntimeEnvironment.getApplication())
    val session = readField<GatewaySession>(runtime, "nodeSession")
    val onDisconnected = readField<(String) -> Unit>(session, "onDisconnected")
    val onConnectFailure = readField<(ErrorShape, Boolean) -> Unit>(session, "onConnectFailure")

    onDisconnected("Gateway error: pairing required")
    onConnectFailure(
      ErrorShape(
        code = "NOT_PAIRED",
        message = "pairing required",
        details =
          GatewayErrorDetails(
            code = "PAIRING_REQUIRED",
            canRetryWithDeviceToken = false,
            recommendedNextStep = "wait_then_retry",
            reason = "not-paired",
            requestId = "request-1",
            retryable = true,
          ),
      ),
      false,
    )

    onDisconnected("Reconnecting…")

    val reconnectDisplay = runtime.gatewayConnectionDisplay.value
    assertEquals("Reconnecting…", reconnectDisplay.statusText)
    assertEquals("PAIRING_REQUIRED", reconnectDisplay.problem?.code)
    assertEquals("request-1", reconnectDisplay.problem?.requestId)

    onDisconnected("Gateway error: timeout")
    assertNull(runtime.gatewayConnectionDisplay.value.problem)
  }

  @Test
  fun doesNotConnectOperatorSessionWhenOnlyBootstrapAuthExists() {
    assertFalse(operatorAuth(auth(token = "", bootstrapToken = "bootstrap-1", password = ""), "") != null)
  }

  @Test
  fun connectsOperatorSessionWhenSharedPasswordOrStoredAuthExists() {
    assertTrue(operatorAuth(auth(token = "shared-token", bootstrapToken = "bootstrap-1")) != null)
    assertTrue(operatorAuth(auth(bootstrapToken = "bootstrap-1", password = "shared-password")) != null)
    assertTrue(operatorAuth(auth(bootstrapToken = "bootstrap-1"), "stored-token") != null)
    assertTrue(operatorAuth(auth(bootstrapToken = "")) != null)
  }

  @Test
  fun resolveOperatorSessionConnectAuthUsesStoredTokenPathAfterBootstrapHandoff() {
    val resolved =
      operatorAuth(auth(bootstrapToken = "bootstrap-1"), "stored-token")

    assertEquals(auth(), resolved)
  }

  @Test
  fun resolveOperatorSessionConnectAuthIgnoresBootstrapWhenNoStoredOperatorTokenExists() {
    val resolved =
      operatorAuth(auth(bootstrapToken = "bootstrap-1"))

    assertNull(resolved)
  }

  @Test
  fun resolveOperatorSessionConnectAuthUsesNoAuthWhenGatewayHasNoAuth() {
    val resolved =
      operatorAuth(auth())

    assertEquals(auth(), resolved)
  }

  @Test
  fun resolveOperatorSessionConnectAuthPrefersExplicitSharedAuth() {
    val resolved =
      operatorAuth(auth(token = "shared-token", bootstrapToken = "bootstrap-1", password = "shared-password"), "stored-token")

    assertEquals(
      auth(token = "shared-token"),
      resolved,
    )
  }

  @Test
  fun controlPageUsesCurrentNativeOperatorGrantAndRetiresAfterDisconnect() =
    runBlocking {
      val (app, prefs, runtime) = gatewayFixture()
      neutralizeColdStartAutoConnect(runtime)
      prefs.setManualTls(false)
      val endpoint = gatewayEndpoint()
      prefs.saveGatewayTlsFingerprint(endpoint.stableId, "ab".repeat(32))
      installControlPageGateway(authMethod = "device-token")
      assertTrue(runtime.connectSwitchingGateway(endpoint, auth(token = "setup-shared-secret")))
      val page =
        withTimeout(5_000) {
          runtime.gatewayControlPage.first { page ->
            page?.connectAuth?.let { runCatching { it("browser-challenge", 1700000000123) }.isSuccess } == true
          }
        }!!
      // Manual local cleartext ignores a saved pin; the page must reflect the admitted transport.
      assertNull(page.tlsFingerprintSha256)
      val identityStore = DeviceIdentityStore.withPrefs(app, prefs)
      val identity = identityStore.loadOrCreate()
      val tokens = DeviceAuthStore(prefs)
      for (token in listOf("native-operator-token", "rotated-operator-token")) {
        tokens.saveToken(endpoint.stableId, identity.deviceId, "operator", token, listOf("operator.read"))
        val result = requireNotNull(page.connectAuth).invoke("browser-challenge", 1700000000123)
        val client = result.getValue("client").jsonObject
        val scopes = result.getValue("scopes").jsonArray.map { it.jsonPrimitive.content }
        assertEquals(listOf("operator.read"), scopes)
        assertEquals("openclaw-android", client.getValue("id").jsonPrimitive.content)
        assertEquals(
          token,
          result
            .getValue("auth")
            .jsonObject
            .getValue("deviceToken")
            .jsonPrimitive.content,
        )
        val payload = DeviceAuthPayload.buildV3(identity.deviceId, "openclaw-android", "ui", "operator", scopes, 1700000000123, token, "browser-challenge", "android", "Android")
        assertTrue(
          identityStore.verifySelfSignature(
            payload,
            result
              .getValue("device")
              .jsonObject
              .getValue("signature")
              .jsonPrimitive.content,
            identity,
          ),
        )
      }
      tokens.clearToken(endpoint.stableId, identity.deviceId, "operator")
      assertTrue("A node token or shared setup secret cannot replace revoked operator access", runCatching { requireNotNull(page.connectAuth).invoke("revoked-challenge", 1700000000123) }.isFailure)
      runtime.disconnect()
      assertTrue(runCatching { requireNotNull(page.connectAuth).invoke("late-challenge", 1700000000123) }.isFailure)
      assertTrue(runtime.connectSwitchingGateway(endpoint, auth(token = "setup-shared-secret")))
      val replacement =
        withTimeout(5_000) {
          runtime.gatewayControlPage.first { candidate ->
            candidate !== page && candidate?.connectAuth?.let { runCatching { it("fresh-challenge", 1700000000123) }.isSuccess } == true
          }
        }
      assertNotNull(replacement)
      assertTrue("Reconnecting the same route must not revive an old page", runCatching { requireNotNull(page.connectAuth).invoke("late-challenge", 1700000000123) }.isFailure)
    }

  @Test
  fun controlPagePreservesAcceptedSharedAuthenticationAndLegacyHello() =
    runBlocking {
      for ((field, configuredAuth) in listOf("token" to auth(token = "accepted-shared-token"), "password" to auth(password = "accepted-password"))) {
        for (method in listOf(field, null)) {
          val (app, prefs, runtime) = gatewayFixture()
          neutralizeColdStartAutoConnect(runtime)
          prefs.setManualTls(false)
          val endpoint = gatewayEndpoint()
          val operatorConnect = CompletableDeferred<JsonObject>()
          installControlPageGateway(method) { operatorConnect.complete(it) }
          assertTrue(runtime.connectSwitchingGateway(endpoint, configuredAuth))
          val page =
            withTimeout(5_000) {
              runtime.gatewayControlPage.first { page ->
                page?.connectAuth?.let { runCatching { it("browser-challenge", 1700000000123) }.isSuccess } == true
              }
            }!!
          val expectedCredential = if (field == "token") "accepted-shared-token" else "accepted-password"
          val nativeAuth = withTimeout(5_000) { operatorConnect.await() }.getValue("auth").jsonObject
          assertEquals(expectedCredential, nativeAuth.getValue(field).jsonPrimitive.content)
          val identityStore = DeviceIdentityStore.withPrefs(app, prefs)
          val identity = identityStore.loadOrCreate()
          // An issued device token is not a substitute for the accepted user-level method.
          DeviceAuthStore(prefs).clearToken(endpoint.stableId, identity.deviceId, "operator")
          val result = requireNotNull(page.connectAuth).invoke("browser-challenge", 1700000000123)
          assertEquals(nativeAuth, result.getValue("auth").jsonObject)
          assertEquals(setOf(field), result.getValue("auth").jsonObject.keys)
          val scopes = result.getValue("scopes").jsonArray.map { it.jsonPrimitive.content }
          assertEquals(listOf("operator.read"), scopes)
          val payload = DeviceAuthPayload.buildV3(identity.deviceId, "openclaw-android", "ui", "operator", scopes, 1700000000123, if (field == "token") expectedCredential else null, "browser-challenge", "android", "Android")
          assertTrue(
            identityStore.verifySelfSignature(
              payload,
              result
                .getValue("device")
                .jsonObject
                .getValue("signature")
                .jsonPrimitive.content,
              identity,
            ),
          )
          runtime.disconnect()
          assertTrue(runCatching { requireNotNull(page.connectAuth).invoke("late-challenge", 1700000000123) }.isFailure)
        }
      }
    }

  @Test
  fun controlPageNeverReusesRejectedSharedTokenAfterLegacyDeviceRetry() =
    runBlocking {
      val (app, prefs, runtime) = gatewayFixture()
      neutralizeColdStartAutoConnect(runtime)
      prefs.setManualTls(false)
      val endpoint = gatewayEndpoint()
      val identity = DeviceIdentityStore.withPrefs(app, prefs).loadOrCreate()
      DeviceAuthStore(prefs).saveToken(endpoint.stableId, identity.deviceId, "operator", "stored-operator-token", listOf("operator.read"))
      val acceptedConnect = CompletableDeferred<JsonObject>()
      installControlPageGateway(authMethod = null, rejectSharedToken = true) { acceptedConnect.complete(it) }
      assertTrue(runtime.connectSwitchingGateway(endpoint, auth(token = "rejected-shared-token")))
      val page =
        withTimeout(10_000) {
          runtime.gatewayControlPage.first { page ->
            page?.connectAuth?.let { runCatching { it("browser-challenge", 1700000000123) }.isSuccess } == true
          }
        }!!
      val acceptedAuth = withTimeout(5_000) { acceptedConnect.await() }.getValue("auth").jsonObject
      assertEquals("rejected-shared-token", acceptedAuth.getValue("token").jsonPrimitive.content)
      assertEquals("stored-operator-token", acceptedAuth.getValue("deviceToken").jsonPrimitive.content)
      val resultAuth = requireNotNull(page.connectAuth).invoke("browser-challenge", 1700000000123).getValue("auth").jsonObject
      assertEquals(setOf("deviceToken"), resultAuth.keys)
      assertEquals("native-operator-token", resultAuth.getValue("deviceToken").jsonPrimitive.content)
    }

  @Test
  fun operatorConnectScopesForAuthUsesNativeScopesWhenNoStoredOperatorMetadata() {
    assertEquals(
      listOf(
        "operator.admin",
        "operator.approvals",
        "operator.questions",
        "operator.read",
        "operator.talk.secrets",
        "operator.write",
      ),
      operatorConnectScopesForAuth(
        usesStoredDeviceToken = false,
        storedOperatorScopes = null,
      ),
    )
  }

  @Test
  fun operatorConnectScopesForAuthPreservesStoredScopesForReconnects() {
    val storedScopes = listOf("operator.approvals", "operator.read", "operator.write")

    assertEquals(
      storedScopes,
      operatorConnectScopesForAuth(
        usesStoredDeviceToken = true,
        storedOperatorScopes = storedScopes,
      ),
    )
  }

  @Test
  fun operatorConnectScopesForAuthFallsBackToLegacyScopesForOldStoredDeviceTokens() {
    assertEquals(
      ConnectionManager.legacyOperatorScopes,
      operatorConnectScopesForAuth(
        usesStoredDeviceToken = true,
        storedOperatorScopes = emptyList(),
      ),
    )
  }

  @Test
  fun operatorConnectScopesForAuthUsesNativeScopesForExplicitReauth() {
    assertEquals(
      ConnectionManager.nativeClientOperatorScopes,
      operatorConnectScopesForAuth(
        usesStoredDeviceToken = false,
        storedOperatorScopes = listOf("operator.approvals", "operator.read", "operator.write"),
      ),
    )
  }

  @Test
  fun operatorSessionUsesStoredDeviceTokenOnlyWithoutExplicitSharedAuth() {
    assertTrue(usesStoredOperatorToken(auth(bootstrapToken = "bootstrap-1")))
    assertFalse(usesStoredOperatorToken(auth(token = "shared-token")))
    assertFalse(usesStoredOperatorToken(auth(password = "password")))
  }

  @Test
  fun resolveGatewayConnectAuth_prefersExplicitSetupAuthOverStoredPrefs() {
    val (_, prefs, runtime) = gatewayFixture()
    val endpoint = GatewayEndpoint.manual("gateway.example", 18789)
    prefs.saveGatewayCredentials(endpoint.stableId, token = "stale-shared-token", password = "stale-password")

    val auth =
      runtime.resolveGatewayConnectAuth(
        endpoint,
        auth(bootstrapToken = "setup-bootstrap-token"),
      )

    assertNull(auth.token)
    assertEquals("setup-bootstrap-token", auth.bootstrapToken)
    assertNull(auth.password)
    assertFalse(auth.bootstrapHandoff!!.allowStoredTokenRecovery)
    prefs.saveGatewayCredentials(endpoint.stableId, bootstrapToken = "setup-bootstrap-token")
    assertTrue(runtime.resolveGatewayConnectAuth(endpoint).bootstrapHandoff!!.allowStoredTokenRecovery)
  }

  @Test
  fun setupCodeConnectionSavesFingerprintOnlyAfterVerifiedConnection() {
    val tls = gatewayTlsTestFixture()
    gatewayServer.useHttps(tls.socketFactory, false)
    val fixture = gatewayFixture()
    val (app, prefs, runtime) = fixture
    val endpoint = gatewayEndpoint().copy(tlsEnabled = true)
    val oldPin = tls.wrongFingerprint
    val identity = DeviceIdentityStore.withPrefs(app, prefs).loadOrCreate()
    assertTrue(DeviceAuthStore(prefs).saveToken(endpoint.stableId, identity.deviceId, "node", "previous-node-token", emptyList()))
    prefs.saveGatewayTlsFingerprint(endpoint.stableId, oldPin)
    val savedPin = CompletableDeferred<String?>()
    val plainPrefs = app.getSharedPreferences("openclaw.node", Context.MODE_PRIVATE)
    val listener =
      SharedPreferences.OnSharedPreferenceChangeListener { _, key ->
        if (key == "gateway.tls.${endpoint.stableId}") savedPin.complete(prefs.loadGatewayTlsFingerprint(endpoint.stableId))
      }
    plainPrefs.registerOnSharedPreferenceChangeListener(listener)
    try {
      withSetupCodeConnection(fixture, endpoint, tls.fingerprint) {
        assertNull(runtime.pendingGatewayTrust.value)
        val desired = checkNotNull(desiredConnection(runtime, "nodeSession")) { "setup code did not start a connection pinned to its fingerprint" }
        assertEquals(endpoint.stableId, readField<GatewayEndpoint>(desired, "endpoint").stableId)
        assertEquals("setup-bootstrap-token", readField<String?>(desired, "bootstrapToken"))
        assertEquals(tls.fingerprint, readField<GatewayTlsParams>(desired, "tls").expectedFingerprint)
        assertEquals(oldPin, prefs.loadGatewayTlsFingerprint(endpoint.stableId))

        installControlPageGateway(authMethod = null)
        runtime.refreshGatewayConnection()
        drainWithMainLooper {
          withTimeout(8_000) { assertEquals(tls.fingerprint, savedPin.await()) }
        }
        assertTrue(runtime.nodeConnected.value)
        assertEquals(tls.fingerprint, prefs.loadGatewayTlsFingerprint(endpoint.stableId))
        assertNull(prefs.loadGatewayCredentials(endpoint.stableId).setupTlsFingerprint)
        assertNull(runtime.pendingGatewayTrust.value)
      }
    } finally {
      plainPrefs.unregisterOnSharedPreferenceChangeListener(listener)
    }
  }

  @Test
  fun setupCodeRetryKeepsMismatchedCertificateRejectedAndSavedPinIntact() {
    val tls = gatewayTlsTestFixture()
    gatewayServer.useHttps(tls.socketFactory, false)
    val probes = AtomicInteger()
    val fixture =
      gatewayFixture { _, _ ->
        probes.incrementAndGet()
        GatewayTlsProbeResult(fingerprintSha256 = tls.fingerprint)
      }
    val (_, prefs, runtime) = fixture
    val endpoint = gatewayEndpoint().copy(tlsEnabled = true)
    val savedPin = "aa".repeat(32)
    prefs.gatewayRegistry.upsert(gatewayRegistryEntry(endpoint, null).copy(lastConnectedAtMs = 1L))
    prefs.saveGatewayTlsFingerprint(endpoint.stableId, savedPin)
    val observations = Channel<GatewayTlsTestObservation>(Channel.UNLIMITED)
    val factory: (OkHttpClient, Request, WebSocketListener) -> WebSocket = { client, request, listener ->
      val observation = GatewayTlsTestObservation()
      observations.trySend(observation)
      client.newWebSocket(request, observation.observeWebSocket(listener))
    }
    writeField(readField<GatewaySession>(runtime, "nodeSession"), "webSocketFactory", factory)

    withSetupCodeConnection(fixture, endpoint, tls.wrongFingerprint) {
      assertEquals(0, probes.get())
      assertNull(runtime.pendingGatewayTrust.value)
      checkNotNull(desiredConnection(runtime, "nodeSession")) { "setup code did not start a connection pinned to its fingerprint" }
      drainWithMainLooper {
        withTimeout(8_000) {
          val mismatch = observations.receive().failure.await()
          assertTrue(mismatch.tlsTestCauses().any { it is CertificateException && it.message.orEmpty().contains("fingerprint mismatch") })
          runtime.gatewayConnectionDisplay.first { it.problem?.code == "TLS_FINGERPRINT_MISMATCH" }
          assertEquals(savedPin, prefs.loadGatewayTlsFingerprint(endpoint.stableId))
          assertNull(runtime.pendingGatewayTrust.value)

          runtime.refreshGatewayConnection()
          runtime.gatewayConnectionHandoff.first { !it.pending }
          val retryMismatch = observations.receive().failure.await()
          assertTrue(retryMismatch.tlsTestCauses().any { it is CertificateException && it.message.orEmpty().contains("fingerprint mismatch") })
          val problem = runtime.gatewayConnectionDisplay.first { it.problem?.code == "TLS_FINGERPRINT_MISMATCH" }.problem
          assertEquals(
            "The Gateway’s certificate doesn’t match the setup code. Check that you’re on the right network and connecting to the correct Gateway, then get a fresh setup code.",
            problem?.message,
          )
          assertTrue(problem?.pauseReconnect == true)
        }
      }
      assertEquals(tls.wrongFingerprint, readField<GatewayTlsParams>(checkNotNull(desiredConnection(runtime, "nodeSession")), "tls").expectedFingerprint)
      assertEquals(savedPin, prefs.loadGatewayTlsFingerprint(endpoint.stableId))
      assertNull(runtime.pendingGatewayTrust.value)
      assertEquals(0, probes.get())
      assertEquals(0, gatewayServer.requestCount)
    }
  }

  @Test
  fun newSetupPinRejectsMismatchedCertificateAfterRelaunch() = assertSetupPinAfterRelaunch(alreadyPaired = false)

  @Test
  fun failedSetupForPairedGatewayKeepsItsPinAndSetupPinAfterRelaunch() = assertSetupPinAfterRelaunch(alreadyPaired = true)

  private fun assertSetupPinAfterRelaunch(alreadyPaired: Boolean) {
    val tls = gatewayTlsTestFixture()
    gatewayServer.useHttps(tls.socketFactory, false)
    val app = RuntimeEnvironment.getApplication()
    val securePrefs = app.getSharedPreferences("openclaw.node.secure.restart.${UUID.randomUUID()}", Context.MODE_PRIVATE)
    val fixture = gatewayFixture(SecurePrefs(app, securePrefs))
    val (_, prefs, runtime) = fixture
    val endpoint = gatewayEndpoint().copy(tlsEnabled = true)
    val expectedSavedPin = if (alreadyPaired) tls.fingerprint else null
    if (alreadyPaired) {
      prefs.gatewayRegistry.upsert(gatewayRegistryEntry(endpoint, null).copy(lastConnectedAtMs = 1L))
      prefs.saveGatewayTlsFingerprint(endpoint.stableId, tls.fingerprint)
    }
    withSetupCodeConnection(fixture, endpoint, tls.wrongFingerprint) {
      drainWithMainLooper {
        withTimeout(8_000) { runtime.gatewayConnectionDisplay.first { it.problem?.code == "TLS_FINGERPRINT_MISMATCH" } }
      }
      assertEquals(expectedSavedPin, prefs.loadGatewayTlsFingerprint(endpoint.stableId))
      assertNull(runtime.pendingGatewayTrust.value)
    }
    runtime.disconnect()

    val relaunchedPrefs = SecurePrefs(app, securePrefs)
    val (_, _, relaunched) =
      gatewayFixture(relaunchedPrefs) { _, _ -> GatewayTlsProbeResult(fingerprintSha256 = tls.fingerprint) }
    assertEquals(tls.wrongFingerprint, relaunchedPrefs.loadGatewayCredentials(endpoint.stableId).setupTlsFingerprint)

    drainWithMainLooper {
      withTimeout(8_000) { relaunched.gatewayConnectionDisplay.first { it.problem?.code == "TLS_FINGERPRINT_MISMATCH" } }
    }
    assertFalse(relaunched.nodeConnected.value)
    assertNull(relaunched.pendingGatewayTrust.value)
    assertEquals(expectedSavedPin, relaunchedPrefs.loadGatewayTlsFingerprint(endpoint.stableId))
    assertEquals(0, gatewayServer.requestCount)
  }

  private fun withSetupCodeConnection(
    fixture: GatewayFixture,
    endpoint: GatewayEndpoint,
    setupFingerprint: String,
    verify: () -> Unit,
  ) {
    val (app, prefs, runtime) = fixture
    neutralizeColdStartAutoConnect(runtime)
    val payload = """{"url":"wss://${endpoint.host}:${endpoint.port}","bootstrapToken":"setup-bootstrap-token","tlsFingerprint":"$setupFingerprint"}"""
    val code = Base64.getUrlEncoder().withoutPadding().encodeToString(payload.toByteArray())
    val scanned = resolveScannedSetupCodeResult(code)
    val config = requireNotNull(resolveGatewayConnectConfig(true, requireNotNull(scanned.setupCode), "", "", false, "", "", ""))
    val nodeApp = app as NodeApp
    val originalRuntime = nodeApp.peekRuntime()
    bindNodeRuntimeTestFixture(nodeApp, runtime)
    val viewModel = MainViewModel(nodeApp, prefs, SavedStateHandle())
    val store = ViewModelStore().apply { put("setup", viewModel) }
    try {
      val previousJobs =
        viewModel.viewModelScope.coroutineContext.job.children
          .toSet()
      viewModel.saveGatewayConfigAndConnect(GatewayConnectPlan(config, GatewaySavedAuthAction.REPLACE_SETUP))
      val connectionJobs =
        viewModel.viewModelScope.coroutineContext.job.children
          .filter { it !in previousJobs }
          .toList()
      drainWithMainLooper {
        withTimeout(5_000) { connectionJobs.joinAll() }
      }

      verify()
    } finally {
      store.clear()
      bindNodeRuntimeTestFixture(nodeApp, originalRuntime)
    }
  }

  @Test
  fun acceptGatewayTrustPrompt_preservesExplicitSetupAuth() =
    runBlocking {
      val (_, prefs, runtime) =
        gatewayFixture { _, _ -> GatewayTlsProbeResult(fingerprintSha256 = "ab".repeat(32)) }
      val endpoint = tlsGatewayEndpoint()
      prefs.saveGatewayCredentials(endpoint.stableId, token = "stale-shared-token", password = "stale-password")
      val explicitAuth = auth(bootstrapToken = "setup-bootstrap-token")

      runtime.connect(endpoint, explicitAuth)
      val prompt = waitForGatewayTrustPrompt(runtime)
      assertEquals("setup-bootstrap-token", prompt.auth.bootstrapToken)

      runtime.acceptGatewayTrustPrompt(prompt)

      assertEquals("setup-bootstrap-token", waitForDesiredBootstrapToken(runtime, "nodeSession"))
      assertEquals("ab".repeat(32), prefs.loadGatewayTlsFingerprint(endpoint.stableId))
      assertEquals("ab".repeat(32), runtime.gatewayControlPage.value?.tlsFingerprintSha256)
      assertNull(desiredBootstrapToken(runtime, "operatorSession"))
    }

  @Test
  fun connect_promptsBeforeReplacingChangedTlsFingerprint() = assertChangedTlsFingerprintRecovery(basicProxy = false)

  @Test
  fun connect_basicProxyPromptsBeforeReplacingChangedTlsFingerprint() = assertChangedTlsFingerprintRecovery(basicProxy = true)

  private fun assertChangedTlsFingerprintRecovery(basicProxy: Boolean) =
    runBlocking {
      val (_, prefs, runtime) =
        gatewayFixture { _, _ -> GatewayTlsProbeResult(fingerprintSha256 = "bb".repeat(32), systemTrusted = true) }
      val endpoint = tlsGatewayEndpoint()
      val oldFingerprint = "aa".repeat(32)
      val newFingerprint = "bb".repeat(32)
      neutralizeColdStartAutoConnect(runtime)
      prefs.gatewayRegistry.upsert(gatewayRegistryEntry(endpoint, null))
      prefs.saveGatewayTlsFingerprint(endpoint.stableId, oldFingerprint)
      if (basicProxy) {
        assertEquals(GatewayProxySaveResult.SAVED, prefs.saveGatewayProxyCredentials(endpoint, GatewayProxyCredentials("alice", "secret")))
      }

      runtime.connect(
        endpoint,
        auth(token = "shared-token"),
      )

      val prompt = waitForGatewayTrustPrompt(runtime)
      assertEquals(oldFingerprint, prompt.previousFingerprintSha256)
      assertEquals(newFingerprint, prompt.fingerprintSha256)
      assertTrue(prompt.systemTrustAvailable)
      assertEquals(oldFingerprint, prefs.loadGatewayTlsFingerprint(endpoint.stableId))
      val selection = runtime.switchToGateway(endpoint.stableId) as GatewayTargetSelection.Selected
      assertTrue(selection.isCurrent())

      runtime.declineGatewayTrustPrompt(prompt)
      withTimeout(500) { runtime.pendingGatewayTrust.first { it == null } }

      assertFalse("Decline must retire the selection awaiting this trust decision", selection.isCurrent())
      assertNull(runtime.pendingGatewayTrust.value)
      assertNull(desiredConnection(runtime, "nodeSession"))
      assertNull(desiredConnection(runtime, "operatorSession"))
      assertEquals(oldFingerprint, prefs.loadGatewayTlsFingerprint(endpoint.stableId))
      assertEquals(0, gatewayServer.requestCount)

      runtime.connect(
        endpoint,
        auth(token = "shared-token"),
      )
      val freshPrompt = waitForGatewayTrustPrompt(runtime)
      val freshSelection = runtime.switchToGateway(endpoint.stableId) as GatewayTargetSelection.Selected
      assertTrue("A fresh explicit connection must be admitted after Decline", freshSelection.isCurrent())
      assertFalse(selection.isCurrent())
      runtime.acceptGatewayTrustPrompt(freshPrompt)

      val desired = waitForDesiredConnection(runtime, "nodeSession")
      val tls = readField<GatewayTlsParams>(desired, "tls")
      assertEquals(newFingerprint, tls.expectedFingerprint)
      assertEquals(basicProxy, tls.requireSystemTrust)
      assertEquals(endpoint.stableId, readField<GatewayEndpoint>(desired, "endpoint").stableId)
      assertEquals("shared-token", readField<String?>(desired, "token"))
      assertEquals(newFingerprint, prefs.loadGatewayTlsFingerprint(endpoint.stableId))
      assertTrue("Pin approval must preserve the selection waiting on this attempt", freshSelection.isCurrent())
    }

  @Test
  fun connect_distinguishesEstablishedPlatformTrustFromFirstContact() {
    val endpoint = tlsGatewayEndpoint()

    fun capture(previouslyConnected: Boolean): NodeRuntime.GatewayTrustPrompt {
      val (_, prefs, runtime) =
        gatewayFixture { _, _ -> GatewayTlsProbeResult(fingerprintSha256 = "bb".repeat(32)) }
      neutralizeColdStartAutoConnect(runtime)
      if (previouslyConnected) {
        prefs.gatewayRegistry.upsert(gatewayRegistryEntry(endpoint, null))
        prefs.gatewayRegistry.markConnected(endpoint.stableId, 42L)
      }
      runtime.connect(endpoint, auth(token = "test-token-placeholder"))
      val prompt = waitForGatewayTrustPrompt(runtime)
      assertNull(prefs.loadGatewayTlsFingerprint(endpoint.stableId))
      assertNull(desiredConnection(runtime, "nodeSession"))
      assertNull(desiredConnection(runtime, "operatorSession"))
      assertEquals(previouslyConnected, prompt.systemTrustLost)
      if (previouslyConnected) {
        runtime.acceptGatewayTrustPrompt(prompt)
        val desired = waitForDesiredConnection(runtime, "nodeSession")
        assertEquals("bb".repeat(32), readField<GatewayTlsParams>(desired, "tls").expectedFingerprint)
        assertEquals("bb".repeat(32), prefs.loadGatewayTlsFingerprint(endpoint.stableId))
        assertEquals("test-token-placeholder", readField<String?>(desired, "token"))
      }
      return prompt
    }

    val firstContact = capture(false)
    val established = capture(true)
    assertFalse("An established Gateway must not be indistinguishable from first contact", firstContact == established)
  }

  @Test
  fun connect_systemTrustedCandidateWithoutStoredPinUsesPlatformTrust() {
    val (_, prefs, runtime) =
      gatewayFixture { _, _ -> GatewayTlsProbeResult(fingerprintSha256 = "bb".repeat(32), systemTrusted = true) }
    val endpoint = tlsGatewayEndpoint()

    runtime.connect(
      endpoint,
      auth(token = "test-token-placeholder"),
    )

    val desired = waitForDesiredConnection(runtime, "nodeSession")
    val tls = readField<GatewayTlsParams>(desired, "tls")
    assertNull(tls.expectedFingerprint)
    assertNull(prefs.loadGatewayTlsFingerprint(endpoint.stableId))
    assertEquals(endpoint.stableId, prefs.gatewayRegistry.activeStableId.value)
    assertNull(runtime.pendingGatewayTrust.value)
    val request = gatewayServer.takeRequest(5, TimeUnit.SECONDS)
    assertNotNull("The TLS candidate must use the test-owned proxy", request)
    assertEquals("CONNECT gateway.test:${gatewayServer.port} HTTP/1.1", request!!.requestLine)
  }

  @Test
  fun connect_systemTrustedChangedPinSwitchClearsPinAndUsesPlatformTrust() = assertChangedPinSystemTrustRecovery(basicProxy = false)

  @Test
  fun connect_basicProxyChangedPinSwitchClearsPinAndUsesPlatformTrust() = assertChangedPinSystemTrustRecovery(basicProxy = true)

  @Test
  fun refreshGatewayConnection_reviewsChangedPinOnExistingBasicProxyConnection() {
    val oldFingerprint = "aa".repeat(32)
    val newFingerprint = "bb".repeat(32)
    val presentedFingerprint = AtomicReference(oldFingerprint)
    val (_, prefs, runtime) =
      gatewayFixture { _, _ -> GatewayTlsProbeResult(fingerprintSha256 = presentedFingerprint.get(), systemTrusted = true) }
    val endpoint = tlsGatewayEndpoint()
    neutralizeColdStartAutoConnect(runtime)
    prefs.gatewayRegistry.upsert(gatewayRegistryEntry(endpoint, null))
    prefs.saveGatewayCredentials(endpoint.stableId, token = "test-token-placeholder")
    prefs.saveGatewayTlsFingerprint(endpoint.stableId, oldFingerprint)
    assertEquals(GatewayProxySaveResult.SAVED, prefs.saveGatewayProxyCredentials(endpoint, GatewayProxyCredentials("alice", "secret")))
    runtime.connect(endpoint)
    waitForDesiredConnection(runtime, "nodeSession")

    presentedFingerprint.set(newFingerprint)
    runtime.refreshGatewayConnection()

    val prompt = waitForGatewayTrustPrompt(runtime)
    assertEquals(oldFingerprint, prompt.previousFingerprintSha256)
    assertEquals(newFingerprint, prompt.fingerprintSha256)
    assertTrue(prompt.systemTrustAvailable)
    assertEquals(oldFingerprint, prefs.loadGatewayTlsFingerprint(endpoint.stableId))
    runtime.useSystemGatewayTrustPrompt(prompt)
    val tls = readField<GatewayTlsParams>(waitForDesiredConnection(runtime, "nodeSession"), "tls")
    assertNull(tls.expectedFingerprint)
    assertTrue(tls.requireSystemTrust)
  }

  private fun assertChangedPinSystemTrustRecovery(basicProxy: Boolean) {
    val oldFingerprint = "aa".repeat(32)
    val newFingerprint = "bb".repeat(32)
    val (_, prefs, runtime) =
      gatewayFixture { _, _ -> GatewayTlsProbeResult(fingerprintSha256 = newFingerprint, systemTrusted = true) }
    val endpoint = tlsGatewayEndpoint()
    neutralizeColdStartAutoConnect(runtime)
    prefs.gatewayRegistry.upsert(gatewayRegistryEntry(endpoint, null))
    prefs.saveGatewayTlsFingerprint(endpoint.stableId, oldFingerprint)
    if (basicProxy) {
      assertEquals(GatewayProxySaveResult.SAVED, prefs.saveGatewayProxyCredentials(endpoint, GatewayProxyCredentials("alice", "secret")))
    }

    runtime.connect(
      endpoint,
      auth(token = "test-token-placeholder"),
    )

    val prompt = waitForGatewayTrustPrompt(runtime)
    assertTrue(prompt.systemTrustAvailable)
    assertEquals(oldFingerprint, prefs.loadGatewayTlsFingerprint(endpoint.stableId))
    val selection = runBlocking { runtime.switchToGateway(endpoint.stableId) } as GatewayTargetSelection.Selected
    assertTrue(selection.isCurrent())

    runtime.useSystemGatewayTrustPrompt(prompt)

    val desired = waitForDesiredConnection(runtime, "nodeSession")
    val tls = readField<GatewayTlsParams>(desired, "tls")
    assertNull(tls.expectedFingerprint)
    assertEquals(basicProxy, tls.requireSystemTrust)
    assertNull(prefs.loadGatewayTlsFingerprint(endpoint.stableId))
    assertTrue("System trust approval must preserve the selection waiting on this attempt", selection.isCurrent())
  }

  @Test
  fun connect_ignoresStaleTlsProbeAfterDisconnect() =
    runBlocking {
      val fingerprint = "aa".repeat(32)
      val probeJob = CompletableDeferred<Job>()
      val probeResult = CompletableDeferred<GatewayTlsProbeResult>()
      val (_, prefs, runtime) =
        gatewayFixture { _, _ ->
          probeJob.complete(checkNotNull(currentCoroutineContext()[Job]))
          probeResult.await()
        }
      val endpoint = tlsGatewayEndpoint()
      neutralizeColdStartAutoConnect(runtime)
      prefs.saveGatewayTlsFingerprint(endpoint.stableId, fingerprint)
      val runtimeScope = readField<CoroutineScope>(runtime, "scope")
      val existingJobs =
        runtimeScope.coroutineContext.job.children
          .toSet()

      try {
        runtime.connect(
          endpoint,
          auth(token = "shared-token"),
        )
        val tlsProbeJob = withTimeout(5_000) { probeJob.await() }
        val probeJobs =
          runtimeScope.coroutineContext.job.children
            .filterNot(existingJobs::contains)
            .toList()

        runtime.disconnect()
        // Drain this Stop's tails before the stale producer gets another chance to connect.
        val disconnectTails =
          listOf("operatorSession", "nodeSession").mapNotNull { field ->
            readField<Job?>(readField<GatewaySession>(runtime, field), "disconnectTail")
          }
        withTimeout(5_000) { disconnectTails.joinAll() }
        probeResult.complete(GatewayTlsProbeResult(fingerprintSha256 = fingerprint))
        withTimeout(5_000) {
          tlsProbeJob.join()
          probeJobs.joinAll()
        }

        assertNull(runtime.pendingGatewayTrust.value)
        assertNull(desiredConnection(runtime, "nodeSession"))
        assertNull(desiredConnection(runtime, "operatorSession"))
        assertEquals("Offline", runtime.gatewayConnectionDisplay.value.statusText)
        assertEquals(fingerprint, prefs.loadGatewayTlsFingerprint(endpoint.stableId))
        assertEquals(0, gatewayServer.requestCount)
      } finally {
        probeResult.complete(GatewayTlsProbeResult(fingerprintSha256 = fingerprint))
      }
    }

  @Test
  fun connect_replacementPreservesNewGatewayWhenOldTlsProbeCompletes() =
    runBlocking {
      val oldProbeJob = CompletableDeferred<Job>()
      val oldProbeResult = CompletableDeferred<GatewayTlsProbeResult>()
      val fingerprint = "bb".repeat(32)
      val (_, prefs, runtime) =
        gatewayFixture { host, _ ->
          if (host == "gateway.test") {
            oldProbeJob.complete(currentCoroutineContext().job)
            oldProbeResult.await()
          } else {
            GatewayTlsProbeResult(fingerprintSha256 = fingerprint)
          }
        }
      val oldEndpoint = tlsGatewayEndpoint()
      val nextEndpoint = GatewayEndpoint.manual("127.0.0.1", gatewayServer.port, tlsEnabled = true)
      neutralizeColdStartAutoConnect(runtime)
      for (endpoint in listOf(oldEndpoint, nextEndpoint)) {
        prefs.gatewayRegistry.upsert(gatewayRegistryEntry(endpoint, null))
        prefs.saveGatewayCredentials(endpoint.stableId, token = "shared-token")
      }

      try {
        val oldSelection =
          withTimeout(5_000) { runtime.switchToGateway(oldEndpoint.stableId) } as GatewayTargetSelection.Selected
        val producer = withTimeout(5_000) { oldProbeJob.await() }
        assertTrue(oldSelection.isCurrent())

        runtime.connect(nextEndpoint, auth(token = "shared-token"))
        val nextPrompt = waitForGatewayTrustPrompt(runtime)
        // Same-target selection waits for B's prompt publisher without starting another attempt.
        val nextSelection =
          withTimeout(5_000) { runtime.switchToGateway(nextEndpoint.stableId) } as GatewayTargetSelection.Selected
        assertEquals(nextEndpoint.stableId, nextPrompt.endpoint.stableId)
        assertTrue(nextSelection.isCurrent())
        assertFalse(oldSelection.isCurrent())

        oldProbeResult.complete(GatewayTlsProbeResult(fingerprintSha256 = "aa".repeat(32)))
        withTimeout(5_000) { producer.join() }

        assertSame("A retired probe must not replace the newer trust prompt", nextPrompt, runtime.pendingGatewayTrust.value)
        assertEquals(fingerprint, nextPrompt.fingerprintSha256)
        assertEquals(nextEndpoint.stableId, prefs.gatewayRegistry.activeStableId.value)
        assertTrue(nextSelection.isCurrent())
        assertFalse(oldSelection.isCurrent())
        assertNull(desiredConnection(runtime, "nodeSession"))
        assertNull(desiredConnection(runtime, "operatorSession"))
        assertEquals(0, gatewayServer.requestCount)
      } finally {
        oldProbeResult.complete(GatewayTlsProbeResult(fingerprintSha256 = "aa".repeat(32)))
      }
    }

  @Test
  fun stalePinActionCannotResolveReplacementPrompt() = assertStaleTrustActionDoesNotResolveReplacement(StaleTrustAction.Pin)

  @Test
  fun staleSystemTrustActionCannotResolveReplacementPrompt() = assertStaleTrustActionDoesNotResolveReplacement(StaleTrustAction.System)

  @Test
  fun staleDeclineCannotRetireReplacementPrompt() = assertStaleTrustActionDoesNotResolveReplacement(StaleTrustAction.Decline)

  @Test
  fun duplicateDeclineCannotRetireReplacementPrompt() = assertStaleTrustActionDoesNotResolveReplacement(StaleTrustAction.DuplicateDecline)

  @Test
  fun queuedValidDeclineDoesNotRetireLaterTarget() = assertStaleTrustActionDoesNotResolveReplacement(StaleTrustAction.QueuedDecline)

  private enum class StaleTrustAction { Pin, System, Decline, DuplicateDecline, QueuedDecline }

  private fun assertStaleTrustActionDoesNotResolveReplacement(action: StaleTrustAction) =
    runBlocking {
      val fingerprint = "bb".repeat(32)
      val oldFingerprint = "aa".repeat(32)
      val (_, prefs, runtime) =
        gatewayFixture { _, _ -> GatewayTlsProbeResult(fingerprintSha256 = fingerprint, systemTrusted = true) }
      val oldEndpoint = tlsGatewayEndpoint()
      val nextEndpoint = GatewayEndpoint.manual(oldEndpoint.host, oldEndpoint.port, tlsEnabled = true, contextPath = "/replacement")
      neutralizeColdStartAutoConnect(runtime)
      for (endpoint in listOf(oldEndpoint, nextEndpoint)) {
        prefs.gatewayRegistry.upsert(gatewayRegistryEntry(endpoint, null))
        prefs.saveGatewayCredentials(endpoint.stableId, token = "shared-token")
        prefs.saveGatewayTlsFingerprint(endpoint.stableId, oldFingerprint)
      }
      runtime.connect(oldEndpoint)
      val oldPrompt = waitForGatewayTrustPrompt(runtime)
      assertTrue(oldPrompt.systemTrustAvailable)
      val retainedAction: () -> Unit =
        when (action) {
          StaleTrustAction.Pin -> {
            { runtime.acceptGatewayTrustPrompt(oldPrompt) }
          }

          StaleTrustAction.System -> {
            { runtime.useSystemGatewayTrustPrompt(oldPrompt) }
          }

          StaleTrustAction.Decline, StaleTrustAction.DuplicateDecline, StaleTrustAction.QueuedDecline -> {
            { runtime.declineGatewayTrustPrompt(oldPrompt) }
          }
        }
      if (action == StaleTrustAction.DuplicateDecline) {
        retainedAction()
        assertNull(runtime.pendingGatewayTrust.value)
      }
      val nextSelection =
        if (action == StaleTrustAction.QueuedDecline) {
          val oldSelection = runtime.switchToGateway(oldEndpoint.stableId) as GatewayTargetSelection.Selected
          val switchMutex = readField<Mutex>(runtime, "gatewaySwitchMutex")
          switchMutex.lock()
          val next =
            try {
              retainedAction()
              assertFalse("A valid decline must revoke its attempt before the cleanup wait", oldSelection.isCurrent())
              async(start = CoroutineStart.UNDISPATCHED) { runtime.switchToGateway(nextEndpoint.stableId) }
            } finally {
              switchMutex.unlock()
            }
          withTimeout(5_000) { next.await() } as GatewayTargetSelection.Selected
        } else {
          runtime.switchToGateway(nextEndpoint.stableId) as GatewayTargetSelection.Selected
        }
      val nextPrompt = withTimeout(5_000) { runtime.pendingGatewayTrust.first { it?.endpoint?.stableId == nextEndpoint.stableId } }!!
      assertTrue(nextSelection.isCurrent())
      assertTrue(nextPrompt.systemTrustAvailable)

      retainedAction()

      assertTrue("An old dialog action must not retire the replacement target", nextSelection.isCurrent())
      assertSame("An old dialog action must not resolve the replacement prompt", nextPrompt, runtime.pendingGatewayTrust.value)
      assertEquals(oldFingerprint, prefs.loadGatewayTlsFingerprint(oldEndpoint.stableId))
      assertEquals(oldFingerprint, prefs.loadGatewayTlsFingerprint(nextEndpoint.stableId))
      assertEquals(nextEndpoint.stableId, prefs.gatewayRegistry.activeStableId.value)
      assertNull(desiredConnection(runtime, "nodeSession"))
      assertNull(desiredConnection(runtime, "operatorSession"))
    }

  @Test
  fun queuedReplacementRetiresOldPinApproval() = assertQueuedReplacementRetiresOldTrust(useSystemTrust = false)

  @Test
  fun queuedReplacementRetiresOldSystemTrustApproval() = assertQueuedReplacementRetiresOldTrust(useSystemTrust = true)

  private fun assertQueuedReplacementRetiresOldTrust(useSystemTrust: Boolean) =
    runBlocking {
      val fingerprint = "bb".repeat(32)
      val oldFingerprint = "aa".repeat(32)
      val (_, prefs, runtime) =
        gatewayFixture { _, _ -> GatewayTlsProbeResult(fingerprintSha256 = fingerprint, systemTrusted = true) }
      val oldEndpoint = tlsGatewayEndpoint()
      val nextEndpoint = GatewayEndpoint.manual("127.0.0.1", gatewayServer.port, tlsEnabled = true)
      neutralizeColdStartAutoConnect(runtime)
      for (endpoint in listOf(oldEndpoint, nextEndpoint)) {
        prefs.gatewayRegistry.upsert(gatewayRegistryEntry(endpoint, null))
        prefs.saveGatewayCredentials(endpoint.stableId, token = "shared-token")
      }
      prefs.saveGatewayTlsFingerprint(oldEndpoint.stableId, oldFingerprint)
      runtime.connect(oldEndpoint)
      val oldPrompt = waitForGatewayTrustPrompt(runtime)
      assertTrue(oldPrompt.systemTrustAvailable)
      val oldSelection = runtime.switchToGateway(oldEndpoint.stableId) as GatewayTargetSelection.Selected
      val switchMutex = readField<Mutex>(runtime, "gatewaySwitchMutex")
      val scope = readField<CoroutineScope>(runtime, "scope")
      switchMutex.lock()
      val next = async(start = CoroutineStart.UNDISPATCHED) { runtime.switchToGateway(nextEndpoint.stableId) }
      val beforeApproval =
        scope.coroutineContext.job.children
          .toSet()
      val approvalJobs: List<Job>
      try {
        assertFalse(next.isCompleted)
        if (useSystemTrust) runtime.useSystemGatewayTrustPrompt(oldPrompt) else runtime.acceptGatewayTrustPrompt(oldPrompt)
        approvalJobs =
          scope.coroutineContext.job.children
            .filterNot(beforeApproval::contains)
            .toList()
      } finally {
        switchMutex.unlock()
      }
      val nextSelection = withTimeout(5_000) { next.await() }
      withTimeout(5_000) { approvalJobs.joinAll() }
      assertEquals("Old approval must not change its pin after B is admitted", oldFingerprint, prefs.loadGatewayTlsFingerprint(oldEndpoint.stableId))
      assertTrue(nextSelection is GatewayTargetSelection.Selected && nextSelection.isCurrent())
      assertFalse(oldSelection.isCurrent())
      val nextPrompt = waitForGatewayTrustPrompt(runtime)
      assertEquals(nextEndpoint.stableId, nextPrompt.endpoint.stableId)
      assertEquals(nextEndpoint.stableId, prefs.gatewayRegistry.activeStableId.value)
      assertNull(desiredConnection(runtime, "nodeSession"))
      assertNull(desiredConnection(runtime, "operatorSession"))
      assertEquals(0, gatewayServer.requestCount)
    }

  @Test
  fun malformedStoredPinRetiresFailedSameTargetAttempt() =
    runBlocking {
      val fingerprint = "ab".repeat(32)
      val probes = kotlinx.coroutines.channels.Channel<Job>(kotlinx.coroutines.channels.Channel.UNLIMITED)
      val secondProbe = CompletableDeferred<Unit>()
      val calls = AtomicInteger()
      val (_, prefs, runtime) =
        gatewayFixture { _, _ ->
          probes.send(currentCoroutineContext().job)
          if (calls.incrementAndGet() == 2) secondProbe.await()
          GatewayTlsProbeResult(fingerprintSha256 = fingerprint)
        }
      val endpoint = tlsGatewayEndpoint()
      neutralizeColdStartAutoConnect(runtime)
      prefs.gatewayRegistry.upsert(gatewayRegistryEntry(endpoint, null))
      prefs.saveGatewayCredentials(endpoint.stableId, token = "shared-token")
      prefs.saveGatewayTlsFingerprint(endpoint.stableId, fingerprint)
      try {
        assertTrue(runtime.connectSwitchingGateway(endpoint))
        withTimeout(5_000) { probes.receive().join() }
        val original = waitForDesiredConnection(runtime, "nodeSession")
        prefs.saveGatewayTlsFingerprint(endpoint.stableId, "malformed-stored-pin")
        assertTrue(runtime.connectSwitchingGateway(endpoint))
        val failedProbe = withTimeout(5_000) { probes.receive() }
        val failedSelection = runtime.switchToGateway(endpoint.stableId) as GatewayTargetSelection.Selected
        secondProbe.complete(Unit)
        // Probe completion can precede its queued lifecycle commit while the switch mutex is held.
        withTimeout(5_000) {
          failedProbe.join()
          while (failedSelection.isCurrent()) delay(10)
        }
        assertNull(runtime.pendingGatewayTrust.value)
        assertSame(original, desiredConnection(runtime, "nodeSession"))
        assertFalse("A terminal malformed-pin failure must retire its selection despite the retained old endpoint", failedSelection.isCurrent())

        prefs.saveGatewayTlsFingerprint(endpoint.stableId, fingerprint)
        val retry = runtime.switchToGateway(endpoint.stableId) as GatewayTargetSelection.Selected
        val refreshed =
          withTimeout(5_000) {
            probes.receive().join()
            var desired = desiredConnection(runtime, "nodeSession")
            while (desired == null || desired === original) {
              delay(10)
              desired = desiredConnection(runtime, "nodeSession")
            }
            desired
          }
        assertEquals(fingerprint, readField<GatewayTlsParams>(refreshed, "tls").expectedFingerprint)
        assertTrue(retry.isCurrent())
        assertFalse(failedSelection.isCurrent())
      } finally {
        secondProbe.complete(Unit)
        probes.close()
      }
    }

  @Test
  fun connectedRefreshRetiresOldSelectionAndReusesFreshConnection() =
    runBlocking {
      val (runtime, prefs) = createNeutralizedRuntime()
      armSavedActiveManualGateway(prefs)
      val endpoint = gatewayEndpoint()
      assertTrue(runtime.connectSwitchingGateway(endpoint))
      val oldSelection = runtime.switchToGateway(endpoint.stableId) as GatewayTargetSelection.Selected
      val original = waitForDesiredConnection(runtime, "nodeSession")
      runtime.refreshGatewayConnection()
      val refreshed = waitForDesiredConnection(runtime, "nodeSession")
      assertFalse("Explicit refresh must replace the desired connection", original === refreshed)
      val freshSelection = runtime.switchToGateway(endpoint.stableId) as GatewayTargetSelection.Selected
      assertSame("Selecting the refreshed target must reuse its connection", refreshed, desiredConnection(runtime, "nodeSession"))
      assertTrue(freshSelection.isCurrent())
      assertFalse("A retired selection must not become current again after refresh", oldSelection.isCurrent())
    }

  @Test
  fun forgetGatewayRetiresInFlightTlsProbeBeforePurgingAuth() =
    runBlocking {
      val probeJob = CompletableDeferred<Job>()
      val probeResult = CompletableDeferred<GatewayTlsProbeResult>()
      val (_, prefs, runtime) =
        gatewayFixture { _, _ ->
          probeJob.complete(currentCoroutineContext().job)
          probeResult.await()
        }
      val endpoint = tlsGatewayEndpoint()
      neutralizeColdStartAutoConnect(runtime)
      prefs.gatewayRegistry.upsert(gatewayRegistryEntry(endpoint, null))
      prefs.saveGatewayCredentials(endpoint.stableId, token = "shared-token")

      try {
        runtime.connect(endpoint)
        val producer = withTimeout(5_000) { probeJob.await() }
        assertTrue(runtime.forgetGateway(endpoint.stableId))
        probeResult.complete(GatewayTlsProbeResult(fingerprintSha256 = "aa".repeat(32)))
        withTimeout(5_000) { producer.join() }

        assertNull(
          prefs.gatewayRegistry.entries.value
            .firstOrNull { it.stableId == endpoint.stableId },
        )
        assertNull(prefs.gatewayRegistry.activeStableId.value)
        assertEquals(GatewayCredentials(), prefs.loadGatewayCredentials(endpoint.stableId))
        assertNull(runtime.pendingGatewayTrust.value)
        assertNull(desiredConnection(runtime, "nodeSession"))
        assertNull(desiredConnection(runtime, "operatorSession"))
        assertEquals(0, gatewayServer.requestCount)
      } finally {
        probeResult.complete(GatewayTlsProbeResult(fingerprintSha256 = "aa".repeat(32)))
      }
    }

  @Test
  fun foregroundReentryPreservesSelectedPreReadyHandshake() =
    runBlocking {
      val (_, prefs, runtime) = gatewayFixture()
      neutralizeColdStartAutoConnect(runtime)
      runtime.setForeground(false)
      prefs.setManualTls(false)
      val connectFrame = CompletableDeferred<JsonObject>()
      gatewayServer.enqueue(
        MockResponse().withWebSocketUpgrade(
          object : WebSocketListener() {
            override fun onOpen(
              webSocket: WebSocket,
              response: Response,
            ) {
              webSocket.send("""{"type":"event","event":"connect.challenge","payload":{"nonce":"foreground-handshake","ts":1700000000123}}""")
            }

            override fun onMessage(
              webSocket: WebSocket,
              text: String,
            ) {
              connectFrame.complete(Json.parseToJsonElement(text).jsonObject)
            }
          },
        ),
      )
      val endpoint = gatewayEndpoint()
      prefs.gatewayRegistry.upsert(gatewayRegistryEntry(endpoint, null))
      prefs.saveGatewayCredentials(endpoint.stableId, bootstrapToken = "synthetic-bootstrap")
      val selection = runtime.switchToGateway(endpoint.stableId) as GatewayTargetSelection.Selected
      val frame = withTimeout(5_000) { connectFrame.await() }
      assertEquals("connect", frame["method"]?.jsonPrimitive?.content)
      waitForDesiredConnection(runtime, "nodeSession")
      assertTrue(selection.isCurrent())
      assertFalse(runtime.gatewayConnectionDisplay.value.isConnected)

      runtime.setForeground(true)

      assertTrue("Foreground reentry must preserve the accepted handshake still awaiting hello", selection.isCurrent())
      assertEquals(endpoint, readField<GatewayEndpoint>(waitForDesiredConnection(runtime, "nodeSession"), "endpoint"))
    }

  @Test
  fun retiredReplyDoesNotAwaitReplacementSameTargetReadiness() =
    runBlocking {
      val (_, prefs, runtime) = gatewayFixture { _, _ -> GatewayTlsProbeResult(fingerprintSha256 = "ab".repeat(32)) }
      neutralizeColdStartAutoConnect(runtime)
      val endpoint = tlsGatewayEndpoint()
      prefs.gatewayRegistry.upsert(gatewayRegistryEntry(endpoint, null))
      prefs.saveGatewayCredentials(endpoint.stableId, token = "shared-token")
      val first = runtime.switchToGateway(endpoint.stableId) as GatewayTargetSelection.Selected
      val firstPrompt = waitForGatewayTrustPrompt(runtime)
      val target = ConversationNotificationTarget(endpoint.stableId, "main", "agent:main:readiness-owner", "readiness-owner")
      val readyWaitEntered = CompletableDeferred<Unit>()
      var replacement: GatewayTargetSelection.Selected? = null
      var replacementPrompt: NodeRuntime.GatewayTrustPrompt? = null
      var switchedSession = false
      var sent = false
      val reply =
        async(start = CoroutineStart.UNDISPATCHED) {
          routeConversationNotificationReply(
            target = target,
            reply = "Synthetic readiness ownership",
            idempotencyKey = "readiness-owner-command",
            switchGateway = {
              GatewayTargetSelection.Selected(
                isCurrent = first.isCurrent,
                awaitReady = {
                  assertTrue("A1 passed the consumer's selection check before replacement", first.isCurrent())
                  assertTrue(runtime.connectSwitchingGateway(endpoint))
                  replacementPrompt = withTimeout(5_000) { runtime.pendingGatewayTrust.first { it != null && it !== firstPrompt } }
                  replacement = runtime.switchToGateway(endpoint.stableId) as GatewayTargetSelection.Selected
                  assertFalse(first.isCurrent())
                  assertTrue(requireNotNull(replacement).isCurrent())
                  readyWaitEntered.complete(Unit)
                  first.awaitReady()
                },
                selectSession = { key, agent, callerIsCurrent ->
                  switchedSession = true
                  first.selectSession(key, agent, callerIsCurrent)
                },
              )
            },
            isCurrent = { true },
            send = { _, _, _, _ ->
              sent = true
              true
            },
          )
        }
      try {
        withTimeout(5_000) { readyWaitEntered.await() }
        assertFalse("Retired A1 must finish without awaiting the unapproved A2 connection", withTimeout(5_000) { reply.await() })
        assertFalse(switchedSession)
        assertFalse(sent)
        assertTrue(requireNotNull(replacement).isCurrent())
        assertSame(replacementPrompt, runtime.pendingGatewayTrust.value)
      } finally {
        reply.cancelAndJoin()
      }
    }

  @Test
  fun retiredNotificationSelectionCannotCommitItsSessionIntoReplacementGateway() =
    runBlocking {
      val (_, prefs, runtime) = gatewayFixture { _, _ -> GatewayTlsProbeResult(fingerprintSha256 = "ab".repeat(32)) }
      neutralizeColdStartAutoConnect(runtime)
      val firstEndpoint = tlsGatewayEndpoint()
      val nextEndpoint = GatewayEndpoint.manual(firstEndpoint.host, firstEndpoint.port, tlsEnabled = true, contextPath = "/replacement")
      for (endpoint in listOf(firstEndpoint, nextEndpoint)) {
        prefs.gatewayRegistry.upsert(gatewayRegistryEntry(endpoint, null))
        prefs.saveGatewayCredentials(endpoint.stableId, token = "shared-token")
      }
      val first = runtime.switchToGateway(firstEndpoint.stableId) as GatewayTargetSelection.Selected
      waitForGatewayTrustPrompt(runtime)
      val firstSession = "agent:alpha:late-a"
      val nextSession = "agent:bravo:keep-b"
      val commitReached = CompletableDeferred<Unit>()
      val releaseCommit = CompletableDeferred<Unit>()
      val route =
        async(Dispatchers.Default) {
          routeConversationNotificationTarget(
            target = ConversationNotificationTarget(firstEndpoint.stableId, "alpha", firstSession, "session-commit"),
            switchGateway = {
              GatewayTargetSelection.Selected(
                isCurrent = first.isCurrent,
                awaitReady = first.awaitReady,
                selectSession = { key, agent, callerIsCurrent ->
                  commitReached.complete(Unit)
                  runBlocking { releaseCommit.await() }
                  first.selectSession(key, agent, callerIsCurrent)
                },
              )
            },
            isCurrent = { true },
          )
        }
      try {
        withTimeout(5_000) { commitReached.await() }
        assertTrue("A passed routing validation before B was selected", first.isCurrent())
        val next = runtime.switchToGateway(nextEndpoint.stableId) as GatewayTargetSelection.Selected
        runtime.switchChatSession(nextSession, "bravo")
        assertTrue(next.isCurrent())
        assertFalse(first.isCurrent())
        assertEquals(nextSession, runtime.chat.sessionKey.value)
        releaseCommit.complete(Unit)
        val result = withTimeout(5_000) { route.await() }
        assertEquals("Retired A must not replace B's selected chat session", nextSession, runtime.chat.sessionKey.value)
        assertEquals("bravo", runtime.chat.sessionOwnerAgentId.value)
        assertEquals(nextEndpoint.stableId, prefs.gatewayRegistry.activeStableId.value)
        assertTrue(next.isCurrent())
        assertEquals(GatewayTargetSelection.Retired, result)
      } finally {
        releaseCommit.complete(Unit)
        route.cancelAndJoin()
      }
    }

  @Test
  fun inactiveForgetCannotCancelAdmittedTlsDeclineCleanup() = assertRetiredTrustPresentationClears(inactiveForget = true)

  @Test
  fun vanishedQueuedTargetClearsRetiredTlsPresentation() = assertRetiredTrustPresentationClears(inactiveForget = false)

  private fun assertRetiredTrustPresentationClears(inactiveForget: Boolean) =
    runBlocking {
      val (_, prefs, runtime) = gatewayFixture { _, _ -> GatewayTlsProbeResult(fingerprintSha256 = "ab".repeat(32)) }
      neutralizeColdStartAutoConnect(runtime)
      val endpoint = tlsGatewayEndpoint()
      prefs.gatewayRegistry.upsert(gatewayRegistryEntry(endpoint, null))
      prefs.saveGatewayCredentials(endpoint.stableId, token = "shared-token")
      val selected = runtime.switchToGateway(endpoint.stableId) as GatewayTargetSelection.Selected
      val prompt = waitForGatewayTrustPrompt(runtime)
      val other = gatewayEndpoint().copy(stableId = "bonjour-other-target", tlsEnabled = true)
      prefs.gatewayRegistry.upsert(GatewayRegistryEntry(stableId = other.stableId, kind = GatewayRegistryEntryKind.DISCOVERED, name = "Other target"))
      val discovered = discoveredGateways(runtime)
      discovered.value = listOf(other)
      val switchMutex = readField<Mutex>(runtime, "gatewaySwitchMutex")
      val scope = readField<CoroutineScope>(runtime, "scope")
      switchMutex.lock()
      val beforeDecline =
        scope.coroutineContext.job.children
          .toSet()
      val cleanupJobs: List<Job>
      val operation =
        try {
          if (inactiveForget) runtime.declineGatewayTrustPrompt(prompt)
          cleanupJobs =
            scope.coroutineContext.job.children
              .filterNot(beforeDecline::contains)
              .toList()
          val pending =
            async(start = CoroutineStart.UNDISPATCHED) {
              if (inactiveForget) {
                assertTrue(runtime.forgetGateway(other.stableId))
              } else {
                assertEquals(GatewayTargetSelection.Unavailable, runtime.switchToGateway(other.stableId))
              }
            }
          assertFalse(pending.isCompleted)
          assertFalse("The superseded TLS selection must be retired before waiting", selected.isCurrent())
          if (!inactiveForget) discovered.value = emptyList()
          pending
        } finally {
          switchMutex.unlock()
        }
      withTimeout(5_000) {
        operation.await()
        cleanupJobs.joinAll()
      }
      assertFalse(selected.isCurrent())
      assertNull("No modal prompt may remain for a retired attempt after its owning operation completes", runtime.pendingGatewayTrust.value)
      assertNull("Retired TLS state must not keep foreground reconnect suppressed", readField<GatewayEndpoint?>(runtime, "connectingEndpoint"))
      assertNull(desiredConnection(runtime, "nodeSession"))
      assertNull(desiredConnection(runtime, "operatorSession"))
      assertEquals(endpoint.stableId, prefs.gatewayRegistry.activeStableId.value)
      assertEquals("shared-token", prefs.loadGatewayCredentials(endpoint.stableId).token)
      assertEquals(
        !inactiveForget,
        prefs.gatewayRegistry.entries.value
          .any { it.stableId == other.stableId },
      )
    }

  @Test
  fun refreshGatewayConnection_reconnectsSavedManualEndpointAfterDisconnect() {
    val (runtime, prefs) = createNeutralizedRuntime()
    armSavedActiveManualGateway(prefs)

    runtime.connect(
      gatewayEndpoint(),
      auth(token = "initial-token"),
    )
    runtime.disconnect()
    assertNull(desiredConnection(runtime, "nodeSession"))

    runtime.refreshGatewayConnection()

    val desired = waitForDesiredConnection(runtime, "nodeSession")
    val endpoint = readField<GatewayEndpoint>(desired, "endpoint")
    assertEquals("127.0.0.1", endpoint.host)
    assertEquals(gatewayServer.port, endpoint.port)
    assertEquals("shared-token", readField<String?>(desired, "token"))
  }

  @Test
  fun foregroundAfterExplicitDisconnectStaysOfflineUntilExplicitReconnect() {
    val (runtime, prefs) = createNeutralizedRuntime()
    armSavedActiveManualGateway(prefs)

    runtime.connect(gatewayEndpoint())
    runtime.disconnect()
    runtime.setCameraEnabled(true)
    runtime.setLocationMode(LocationMode.WhileUsing)
    runtime.setForeground(false)
    runtime.setForeground(true)

    assertNull(desiredConnection(runtime, "nodeSession"))

    runtime.refreshGatewayConnection()

    val desired = waitForDesiredConnection(runtime, "nodeSession")
    assertEquals("127.0.0.1", readField<GatewayEndpoint>(desired, "endpoint").host)
  }

  @Test
  fun advertisedSurfaceSettingsReconnectNodeWithCurrentCommands() {
    val (runtime, prefs) = createNeutralizedRuntime()
    armSavedActiveManualGateway(prefs)
    val endpoint = gatewayEndpoint()
    runBlocking { assertTrue(runtime.connectSwitchingGateway(endpoint)) }
    val selection = runBlocking { runtime.switchToGateway(endpoint.stableId) } as GatewayTargetSelection.Selected

    runtime.setCameraEnabled(true)

    val cameraOptions =
      readField<GatewayConnectOptions>(
        waitForDesiredConnection(runtime, "nodeSession"),
        "options",
      )
    assertTrue(cameraOptions.commands.contains(OpenClawCameraCommand.Snap.rawValue))
    assertFalse(cameraOptions.commands.contains(OpenClawLocationCommand.Get.rawValue))

    runtime.setLocationMode(LocationMode.WhileUsing)

    val locationOptions =
      readField<GatewayConnectOptions>(
        waitForDesiredConnection(runtime, "nodeSession"),
        "options",
      )
    assertTrue(locationOptions.commands.contains(OpenClawCameraCommand.Snap.rawValue))
    assertTrue(locationOptions.commands.contains(OpenClawLocationCommand.Get.rawValue))
    assertTrue("Settings surface refresh must retain the accepted target selection", selection.isCurrent())
  }

  @Test
  fun permissionSurfaceReconnectsOnlyAfterAndroidAuthorityChanges() {
    val app: android.app.Application = RuntimeEnvironment.getApplication()
    shadowOf(app).denyPermissions(Manifest.permission.CAMERA)
    val (runtime, prefs) = createNeutralizedRuntime()
    armSavedActiveManualGateway(prefs)
    runBlocking { assertTrue(runtime.connectSwitchingGateway(gatewayEndpoint())) }
    val original = waitForDesiredConnection(runtime, "nodeSession")

    runtime.refreshNodePermissionSurface()
    assertSame(original, desiredConnection(runtime, "nodeSession"))

    shadowOf(app).grantPermissions(Manifest.permission.CAMERA)
    runtime.refreshNodePermissionSurface()

    val options =
      readField<GatewayConnectOptions>(
        waitForDesiredConnection(runtime, "nodeSession"),
        "options",
      )
    assertTrue(options.permissions.getValue("camera"))
  }

  @Test
  fun unreachableTailnetEndpointShowsNetworkRecoveryWithoutCertificatePrompt() {
    val (_, _, runtime) =
      gatewayFixture { _, _ -> GatewayTlsProbeResult(failure = GatewayTlsProbeFailure.ENDPOINT_UNREACHABLE) }
    runtime.connect(
      GatewayEndpoint.manual(host = "gateway.tail-example.ts.net", port = 443),
      auth(token = "test-token-placeholder"),
    )
    runBlocking {
      withTimeout(5_000) {
        runtime.gatewayConnectionDisplay.first { it.problem?.code == "NETWORK_UNREACHABLE" }
      }
    }
    val problem = runtime.gatewayConnectionDisplay.value.problem
    assertEquals("NETWORK_UNREACHABLE", problem?.code)
    assertTrue(problem?.isTailscaleRoute == true)
    assertNull(runtime.pendingGatewayTrust.value)
  }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun supersededTlsRequestsWaitForOneNativeWorkerWithoutBlamingUnattemptedTargets() =
    runBlocking {
      for (disconnectBeforeRelease in listOf(false, true)) {
        val started = CountDownLatch(1)
        val release = CountDownLatch(1)
        val worker = AtomicReference<Job>()
        val hosts = ConcurrentLinkedQueue<String>()
        val (_, _, runtime) =
          gatewayFixture { host, _ ->
            hosts.add(host)
            if (host == "first.tail-example.ts.net") {
              worker.set(currentCoroutineContext().job)
              started.countDown()
              check(release.await(10, TimeUnit.SECONDS))
            }
            GatewayTlsProbeResult(fingerprintSha256 = "ab".repeat(32))
          }
        neutralizeColdStartAutoConnect(runtime)
        val originalScope = readField<CoroutineScope>(runtime, "scope")
        val scheduler = TestCoroutineScheduler()
        try {
          runtime.connect(GatewayEndpoint.manual("first.tail-example.ts.net", 443))
          assertTrue(started.await(5, TimeUnit.SECONDS))
          writeField(runtime, "scope", CoroutineScope(originalScope.coroutineContext + StandardTestDispatcher(scheduler)))
          runtime.connect(GatewayEndpoint.manual("second.tail-example.ts.net", 443))
          assertTrue("A new request cancels the old native owner before admission", worker.get().isCancelled)
          withTimeout(5_000) {
            while (readField<Job?>(runtime, "tlsProbeJob") == null) {
              scheduler.runCurrent()
              delay(10)
            }
          }
          val secondProbe = readField<Job>(runtime, "tlsProbeJob")
          runtime.connect(GatewayEndpoint.manual("third.tail-example.ts.net", 443))
          assertTrue("The superseded waiter must not later start DNS", secondProbe.isCancelled)
          scheduler.runCurrent()
          assertEquals(listOf("first.tail-example.ts.net"), hosts.toList())
          assertNull(runtime.pendingGatewayTrust.value)
          assertNull(runtime.gatewayConnectionDisplay.value.problem)
          scheduler.advanceTimeBy(GATEWAY_CONNECT_TIMEOUT_MS)
          scheduler.runCurrent()
          assertEquals(
            "transport-cleanup",
            runtime.gatewayConnectionDisplay.value.problem
              ?.reason,
          )
          assertFalse(
            runtime.gatewayConnectionDisplay.value.problem
              ?.isTailscaleRoute == true,
          )
          assertNull(runtime.pendingGatewayTrust.value)
          if (disconnectBeforeRelease) runtime.disconnect()
          release.countDown()
          withTimeout(5_000) {
            while (!worker.get().isCompleted || (!disconnectBeforeRelease && runtime.pendingGatewayTrust.value == null)) {
              scheduler.runCurrent()
              delay(10)
            }
          }
          scheduler.runCurrent()
          if (disconnectBeforeRelease) {
            assertEquals(listOf("first.tail-example.ts.net"), hosts.toList())
            assertEquals("Offline", runtime.gatewayConnectionDisplay.value.statusText)
            assertNull(runtime.gatewayConnectionDisplay.value.problem)
            assertNull(runtime.pendingGatewayTrust.value)
          } else {
            assertEquals(listOf("first.tail-example.ts.net", "third.tail-example.ts.net"), hosts.toList())
            assertEquals(
              "third.tail-example.ts.net",
              runtime.pendingGatewayTrust.value
                ?.endpoint
                ?.host,
            )
            assertNull(runtime.gatewayConnectionDisplay.value.problem)
          }
        } finally {
          release.countDown()
          runtime.disconnect()
          scheduler.runCurrent()
          writeField(runtime, "scope", originalScope)
          originalScope.coroutineContext.job.cancel()
          withTimeout(5_000) {
            while (!originalScope.coroutineContext.job.isCompleted) {
              scheduler.runCurrent()
              delay(10)
            }
          }
        }
      }
    }

  @Test
  fun connect_showsSecureEndpointGuidanceWhenTlsProbeFails() {
    val (_, _, runtime) =
      gatewayFixture { _, _ -> GatewayTlsProbeResult(failure = GatewayTlsProbeFailure.TLS_UNAVAILABLE) }

    runtime.connect(
      tlsGatewayEndpoint(),
      auth(token = "shared-token"),
    )

    val prompt = waitForGatewayTrustPrompt(runtime)
    assertEquals(
      "Failed: no secure gateway endpoint was detected. Enable gateway TLS or Tailscale Serve, or use a trusted private LAN address with Unencrypted selected.",
      runtime.gatewayConnectionDisplay.value.statusText,
    )
    assertNull(prompt.fingerprintSha256)
    assertEquals(GatewayTlsProbeFailure.TLS_UNAVAILABLE, prompt.probeFailure)
  }

  @Test
  fun connect_enforcesAcceptedManualFingerprintAfterTlsProbeFailure() {
    val (_, prefs, runtime) =
      gatewayFixture { _, _ -> GatewayTlsProbeResult(failure = GatewayTlsProbeFailure.TLS_UNAVAILABLE) }
    val endpoint = tlsGatewayEndpoint()

    runtime.connect(
      endpoint,
      auth(token = "test-token-placeholder"),
    )
    val prompt = waitForGatewayTrustPrompt(runtime)
    val manualFingerprint = "cd".repeat(32)
    runtime.acceptGatewayTrustPrompt(prompt, "SHA256: ${manualFingerprint.uppercase()}")

    val desired = waitForDesiredConnection(runtime, "nodeSession")
    val tls = readField<GatewayTlsParams>(desired, "tls")
    assertEquals(manualFingerprint, tls.expectedFingerprint)
    assertEquals(manualFingerprint, prefs.loadGatewayTlsFingerprint(endpoint.stableId))
  }

  @Test
  fun selectedGatewayThatHasNotConnectedIsNotKeptConnectedInTheBackground() {
    val (_, prefs, runtime) =
      gatewayFixture { _, _ -> GatewayTlsProbeResult(failure = GatewayTlsProbeFailure.TLS_UNAVAILABLE) }
    val endpoint = tlsGatewayEndpoint()
    // Manual setup registers the typed target before the first connection attempt.
    prefs.gatewayRegistry.upsert(gatewayRegistryEntry(endpoint, null))

    runBlocking { assertTrue(runtime.connectSwitchingGateway(endpoint, auth(token = "test-token-placeholder"))) }
    waitForGatewayTrustPrompt(runtime)

    assertEquals(endpoint.stableId, prefs.gatewayRegistry.activeStableId.value)
    assertEquals(emptyList<String>(), prefs.gatewayRegistry.connectedStableIds.value)
  }

  @Test
  fun tlsHandshakeTimeoutShowsRetryableNetworkRecoveryWithoutCertificatePrompt() {
    val (_, _, runtime) =
      gatewayFixture { _, _ -> GatewayTlsProbeResult(failure = GatewayTlsProbeFailure.TLS_HANDSHAKE_TIMEOUT) }
    runtime.connect(
      GatewayEndpoint.manual(host = "gateway.tail-example.ts.net", port = 443),
      auth(token = "shared-token"),
    )
    runBlocking {
      withTimeout(5_000) {
        runtime.gatewayConnectionDisplay.first { it.problem?.code == "NETWORK_UNREACHABLE" }
      }
    }
    val problem = runtime.gatewayConnectionDisplay.value.problem
    assertEquals(
      "Failed: secure endpoint reached, but TLS fingerprint verification timed out. Check Tailscale Serve or gateway TLS and retry.",
      problem?.message,
    )
    assertEquals(GATEWAY_TLS_HANDSHAKE_TIMEOUT_REASON, problem?.reason)
    assertTrue(problem?.retryable == true)
    assertTrue(problem?.isTailscaleRoute == true)
    assertNull(runtime.pendingGatewayTrust.value)
  }

  @Test
  fun tlsHandshakeTimeoutRecoveryCanEnterAManualPinThatIsEnforced() {
    val probes = AtomicInteger()
    val (_, prefs, runtime) =
      gatewayFixture { _, _ ->
        probes.incrementAndGet()
        GatewayTlsProbeResult(failure = GatewayTlsProbeFailure.TLS_HANDSHAKE_TIMEOUT)
      }
    neutralizeColdStartAutoConnect(runtime)
    val endpoint = tlsGatewayEndpoint()
    prefs.gatewayRegistry.upsert(
      GatewayRegistryEntry(
        stableId = endpoint.stableId,
        kind = GatewayRegistryEntryKind.MANUAL,
        name = endpoint.name,
        host = endpoint.host,
        port = endpoint.port,
        tls = true,
      ),
    )
    prefs.gatewayRegistry.setActive(endpoint.stableId)
    prefs.saveGatewayCredentials(endpoint.stableId, token = "test-token-placeholder")
    assertTrue(runtime.restoreChatSession(endpoint.stableId, "agent:scout:reading", "scout"))
    runtime.connect(endpoint)
    runBlocking {
      withTimeout(5_000) {
        runtime.gatewayConnectionDisplay.first { it.problem?.reason == GATEWAY_TLS_HANDSHAKE_TIMEOUT_REASON }
      }
    }

    assertEquals("agent:scout:reading", runtime.chat.sessionKey.value)
    runtime.switchChatSession("agent:main:newer", "main")
    runtime.refreshGatewayConnection(manualTlsTrust = true)
    val prompt = waitForGatewayTrustPrompt(runtime)
    assertNull(prompt.fingerprintSha256)
    assertEquals(endpoint.stableId, prompt.endpoint.stableId)
    assertEquals("agent:main:newer", runtime.chat.sessionKey.value)
    assertEquals("Manual pin entry must not wait for another stalled probe", 1, probes.get())

    val manualFingerprint = "cd".repeat(32)
    runtime.acceptGatewayTrustPrompt(prompt, manualFingerprint)
    val desired = waitForDesiredConnection(runtime, "nodeSession")
    assertEquals(manualFingerprint, readField<GatewayTlsParams>(desired, "tls").expectedFingerprint)
    assertEquals(manualFingerprint, prefs.loadGatewayTlsFingerprint(endpoint.stableId))
  }

  @Test
  fun authResetInvalidatesHandoffBeforeWaitingForConnectionCleanup() =
    runBlocking {
      val (_, prefs, runtime) = gatewayFixture()
      val endpoint = gatewayEndpoint()
      prefs.setManualTls(false)
      prefs.saveGatewayCredentials(endpoint.stableId, bootstrapToken = "setup")
      assertTrue(runtime.connectSwitchingGateway(endpoint, auth(bootstrapToken = "setup")))
      val desired = waitForDesiredConnection(runtime, "nodeSession")
      val handoff = readField<ai.openclaw.app.gateway.GatewayBootstrapHandoff>(desired, "bootstrapHandoff")
      val switchMutex = readField<Mutex>(runtime, "gatewaySwitchMutex")
      switchMutex.lock()
      val reset = async(start = CoroutineStart.UNDISPATCHED) { runtime.resetGatewaySetupAuth(endpoint.stableId) }
      try {
        assertFalse(reset.isCompleted)
        assertFalse(handoff.complete())
        assertEquals("setup", prefs.loadGatewayCredentials(endpoint.stableId).bootstrapToken)
      } finally {
        switchMutex.unlock()
      }
      assertTrue(reset.await())
      assertNull(prefs.loadGatewayCredentials(endpoint.stableId).bootstrapToken)
    }

  @Test
  fun resetGatewaySetupAuth_clearsOnlyTargetGatewayCredentialsAndDeviceTokens() =
    runBlocking {
      val (app, prefs, runtime) = gatewayFixture()
      val deviceId = DeviceIdentityStore.withPrefs(app, prefs).loadOrCreate().deviceId
      val authStore = DeviceAuthStore(prefs)
      val target = GatewayEndpoint.manual("target.example", 18789).stableId
      val other = GatewayEndpoint.manual("other.example", 18789).stableId
      prefs.saveGatewayCredentials(target, token = "target-token")
      prefs.saveGatewayCredentials(other, token = "other-token")
      authStore.saveToken(target, deviceId, "node", "target-node-token")
      authStore.saveToken(other, deviceId, "node", "other-node-token")

      assertTrue(runtime.resetGatewaySetupAuth(target))

      assertEquals(GatewayCredentials(), prefs.loadGatewayCredentials(target))
      assertEquals("other-token", prefs.loadGatewayCredentials(other).token)
      assertNull(authStore.loadToken(target, deviceId, "node"))
      assertEquals("other-node-token", authStore.loadToken(other, deviceId, "node"))
    }

  @Test
  fun browserIdentityRetirementClearsOnlyTargetOfflineChat() =
    runBlocking {
      val app = RuntimeEnvironment.getApplication()
      val prefs = testPrefs(app)
      val owner = ReverseProxyBrowserSessions(prefs, BrowserSessionLifecycleTest.Profiles())
      val transcriptCache = RecordingTranscriptCache()
      val runtime = trackRuntime(NodeRuntime(app, prefs, NodeRuntimeMode.ScreenshotFixture, browserSessions = owner, externalTranscriptCache = transcriptCache))
      val target = GatewayEndpoint.manual("target.example.test", 443, tlsEnabled = true)
      val other = GatewayEndpoint.manual("other.example.test", 443, tlsEnabled = true)
      for (endpoint in listOf(target, other)) prefs.gatewayRegistry.upsert(gatewayRegistryEntry(endpoint, null))
      val url = gatewayProxyDestination(target)
      owner.admitBrowserOperator(owner.begin(url), target)
      val registrations = prefs.gatewayRegistry.entries.value
      val identity = DeviceIdentityStore.withPrefs(app, prefs).loadOrCreate().deviceId
      val store = DeviceAuthStore(prefs)
      store.saveToken(other.stableId, identity, "node", "other-principal-token")
      drainWithMainLooper { runtime.signOutBrowserSession(url, retry = false) }
      assertFalse(owner.hasSession(url))
      assertEquals(listOf(target.stableId), transcriptCache.clearedGatewayIds)
      assertEquals(registrations, prefs.gatewayRegistry.entries.value)
      assertEquals(identity, DeviceIdentityStore.withPrefs(app, prefs).loadOrCreate().deviceId)
      assertEquals("other-principal-token", store.loadToken(other.stableId, identity, "node"))
    }

  @Test
  fun resetGatewaySetupAuthClearsInjectedTranscriptStore() =
    runBlocking {
      val app = RuntimeEnvironment.getApplication()
      val prefs = testPrefs(app)
      val transcriptCache = RecordingTranscriptCache()
      val runtime = trackRuntime(NodeRuntime(app, prefs, transcriptCache))
      val target = GatewayEndpoint.manual("target.example", 18789).stableId

      assertTrue(runtime.resetGatewaySetupAuth(target))

      assertEquals(listOf(target), transcriptCache.clearedGatewayIds)
    }

  @Test
  fun proxyAccountCannotChangeUntilForgetClearsLocalChat() =
    runBlocking {
      val app = RuntimeEnvironment.getApplication()
      val prefs = testPrefs(app)
      val cache = RecordingTranscriptCache().apply { failClear = true }
      val runtime = trackRuntime(NodeRuntime(app, prefs, cache))
      val endpoint = GatewayEndpoint.manual("gateway.example", 443, true)
      prefs.gatewayRegistry.upsert(gatewayRegistryEntry(endpoint, null))
      val device = DeviceIdentityStore.withPrefs(app, prefs).loadOrCreate().deviceId
      assertTrue(DeviceAuthStore(prefs).saveToken(endpoint.stableId, device, "operator", "paired-token"))
      assertEquals(GatewayProxySaveResult.SAVED, prefs.saveGatewayProxyCredentials(endpoint, GatewayProxyCredentials("alice", "secret")))
      assertFalse(runtime.forgetGateway(endpoint.stableId))
      assertNull(prefs.loadGatewayProxyCredentials(endpoint))
      assertEquals(GatewayProxySaveResult.ACCOUNT_LOCKED, prefs.saveGatewayProxyCredentials(endpoint, GatewayProxyCredentials("bob", "other")))
      cache.failClear = false
      assertTrue(runtime.forgetGateway(endpoint.stableId))
      assertNull(prefs.gatewayProxyPrincipal(endpoint.stableId))
      assertEquals(listOf(endpoint.stableId), cache.clearedGatewayIds)
    }

  @Test
  fun switchToUndiscoveredGatewayKeepsCurrentConnectionAndActiveGateway() {
    val (_, prefs, runtime) = gatewayFixture()
    neutralizeColdStartAutoConnect(runtime)
    val current = gatewayEndpoint()
    val missingStableId = "bonjour-missing"
    prefs.gatewayRegistry.upsert(
      GatewayRegistryEntry(
        stableId = current.stableId,
        kind = GatewayRegistryEntryKind.MANUAL,
        name = current.name,
        host = current.host,
        port = current.port,
        tls = false,
      ),
    )
    prefs.gatewayRegistry.upsert(
      GatewayRegistryEntry(
        stableId = missingStableId,
        kind = GatewayRegistryEntryKind.DISCOVERED,
        name = "Missing gateway",
      ),
    )
    prefs.gatewayRegistry.setActive(current.stableId)
    writeField(runtime, "connectedEndpoint", current)
    val currentStatus = runtime.gatewayConnectionDisplay.value.statusText

    assertEquals(GatewayTargetSelection.Unavailable, runBlocking { runtime.switchToGateway(missingStableId) })

    assertEquals(current, readField<GatewayEndpoint?>(runtime, "connectedEndpoint"))
    assertEquals(current.stableId, prefs.gatewayRegistry.activeStableId.value)
    assertEquals(currentStatus, runtime.gatewayConnectionDisplay.value.statusText)
  }

  @Test
  fun independentUnavailableTargetDoesNotRetireSwitchAfterDisconnect() = assertSelectionDuringDisconnect(QueuedGatewayTarget.Missing)

  @Test
  fun independentUndiscoveredTargetDoesNotRetireSwitchAfterDisconnect() = assertSelectionDuringDisconnect(QueuedGatewayTarget.Undiscovered)

  @Test
  fun validSwitchCompletesAfterOldSessionTailDrains() = assertSelectionDuringDisconnect(QueuedGatewayTarget.None)

  @Test
  fun independentAvailableTargetSupersedesSwitchAfterDisconnect() = assertSelectionDuringDisconnect(QueuedGatewayTarget.Available)

  @Test
  fun discoveredTargetLostBeforeSwitchMutexIsRefused() = assertSelectionDuringDisconnect(QueuedGatewayTarget.Disappears)

  private enum class QueuedGatewayTarget {
    None,
    Missing,
    Undiscovered,
    Available,
    Disappears,
  }

  private fun assertSelectionDuringDisconnect(queuedTarget: QueuedGatewayTarget) =
    runBlocking {
      val (_, prefs, runtime) = gatewayFixture()
      neutralizeColdStartAutoConnect(runtime)
      val current = GatewayEndpoint.manual("127.0.0.1", 18788)
      val next = gatewayEndpoint()
      for (endpoint in listOf(current, next)) {
        prefs.gatewayRegistry.upsert(
          GatewayRegistryEntry(
            stableId = endpoint.stableId,
            kind = GatewayRegistryEntryKind.MANUAL,
            name = endpoint.name,
            host = endpoint.host,
            port = endpoint.port,
            tls = false,
          ),
        )
      }
      val replyTarget = next.copy(stableId = "bonjour-notification-target")
      if (queuedTarget != QueuedGatewayTarget.None && queuedTarget != QueuedGatewayTarget.Missing) {
        prefs.gatewayRegistry.upsert(
          GatewayRegistryEntry(
            stableId = replyTarget.stableId,
            kind = GatewayRegistryEntryKind.DISCOVERED,
            name = "Notification target",
          ),
        )
      }
      val discovered = discoveredGateways(runtime)
      if (queuedTarget == QueuedGatewayTarget.Available || queuedTarget == QueuedGatewayTarget.Disappears) {
        discovered.value = listOf(replyTarget)
      }
      prefs.gatewayRegistry.setActive(current.stableId)
      writeField(runtime, "connectedEndpoint", current)
      val oldTail = CompletableDeferred<Unit>()
      writeField(readField<GatewaySession>(runtime, "operatorSession"), "disconnectTail", oldTail)
      val uiCurrent = { true }
      val replyCurrent = { true }
      val switch =
        async(start = CoroutineStart.UNDISPATCHED) {
          runtime.connectSwitchingGateway(next, auth(token = "synthetic-switch-token"), uiCurrent)
        }
      try {
        // The real owner has cleared A, but cannot start B until its old session tail joins.
        assertNull(readField<GatewayEndpoint?>(runtime, "connectedEndpoint"))
        assertFalse(switch.isCompleted)
        val reply =
          if (queuedTarget == QueuedGatewayTarget.None) {
            null
          } else {
            async(start = CoroutineStart.UNDISPATCHED) { runtime.switchToGateway(replyTarget.stableId, replyCurrent) }
          }
        // C was available at admission, but its current advertisement can disappear while queued.
        if (queuedTarget == QueuedGatewayTarget.Disappears) discovered.value = emptyList()
        oldTail.complete(Unit)
        val switched = withTimeout(5_000) { switch.await() }
        val selection = reply?.let { withTimeout(5_000) { it.await() } }
        if (queuedTarget == QueuedGatewayTarget.Available) {
          assertTrue(selection is GatewayTargetSelection.Selected)
          assertTrue((selection as GatewayTargetSelection.Selected).isCurrent())
        } else if (reply != null) {
          assertEquals(GatewayTargetSelection.Unavailable, selection)
        }
        val selectedEndpoint =
          when (queuedTarget) {
            QueuedGatewayTarget.None, QueuedGatewayTarget.Missing, QueuedGatewayTarget.Undiscovered -> {
              assertTrue("An independent unavailable Reply must not retire the valid switch after disconnect", switched)
              next
            }

            QueuedGatewayTarget.Available -> {
              assertFalse("A valid later independent selection must retire the earlier switch", switched)
              replyTarget
            }

            QueuedGatewayTarget.Disappears -> {
              assertFalse("C was valid when admitted and retired B before its advertisement disappeared", switched)
              null
            }
          }
        if (selectedEndpoint != null) {
          assertEquals(selectedEndpoint.stableId, prefs.gatewayRegistry.activeStableId.value)
          assertEquals(selectedEndpoint, readField<GatewayEndpoint>(requireNotNull(desiredConnection(runtime, "nodeSession")), "endpoint"))
        } else {
          assertNull(desiredConnection(runtime, "nodeSession"))
          assertNull(readField<GatewayEndpoint?>(runtime, "connectedEndpoint"))
        }
      } finally {
        oldTail.complete(Unit)
      }
    }

  @Test
  fun acceptedConnectingDiscoveredTargetSurvivesDiscoveryLoss() = assertAcceptedDiscoveredTargetSurvivesDiscoveryLoss(tlsPending = true)

  @Test
  fun acceptedConnectedDiscoveredTargetSurvivesDiscoveryLoss() = assertAcceptedDiscoveredTargetSurvivesDiscoveryLoss(tlsPending = false)

  private fun assertAcceptedDiscoveredTargetSurvivesDiscoveryLoss(tlsPending: Boolean) =
    runBlocking {
      val probe = CompletableDeferred<GatewayTlsProbeResult>()
      val (_, prefs, runtime) = gatewayFixture(tlsFingerprintProbe = { _, _ -> probe.await() })
      neutralizeColdStartAutoConnect(runtime)
      val endpoint = gatewayEndpoint().copy(stableId = "bonjour-accepted-target", tlsEnabled = tlsPending)
      prefs.gatewayRegistry.upsert(
        GatewayRegistryEntry(
          stableId = endpoint.stableId,
          kind = GatewayRegistryEntryKind.DISCOVERED,
          name = endpoint.name,
        ),
      )
      val discovered = discoveredGateways(runtime)
      discovered.value = listOf(endpoint)
      try {
        val first = withTimeout(5_000) { runtime.switchToGateway(endpoint.stableId) }
        assertTrue(first is GatewayTargetSelection.Selected)
        assertEquals(endpoint, readField<GatewayEndpoint?>(runtime, if (tlsPending) "connectingEndpoint" else "connectedEndpoint"))
        discovered.value = emptyList()
        val repeated = withTimeout(5_000) { runtime.switchToGateway(endpoint.stableId) }
        assertTrue(repeated is GatewayTargetSelection.Selected)
        assertTrue((first as GatewayTargetSelection.Selected).isCurrent())
        assertTrue((repeated as GatewayTargetSelection.Selected).isCurrent())
        assertEquals(endpoint.stableId, prefs.gatewayRegistry.activeStableId.value)
      } finally {
        probe.cancel()
      }
    }

  private fun discoveredGateways(runtime: NodeRuntime): MutableStateFlow<List<GatewayEndpoint>> = readField(readField<Any>(runtime, "discovery"), "_gateways")

  @Test
  fun switchingHealthyOrInactiveGatewayDoesNotPublishNetworkFailure() =
    runBlocking {
      for (wasConnected in listOf(false, true)) {
        val probeStarted = CompletableDeferred<Unit>()
        val probeResult = CompletableDeferred<GatewayTlsProbeResult>()
        val (_, _, runtime) =
          gatewayFixture { _, _ ->
            probeStarted.complete(Unit)
            probeResult.await()
          }
        neutralizeColdStartAutoConnect(runtime)
        val current = GatewayEndpoint.manual("127.0.0.1", 18789)
        val replacement = GatewayEndpoint.manual("replacement.tail-example.ts.net", 443)
        writeField(runtime, "connectedEndpoint", current)
        writeField(runtime, "operatorConnected", wasConnected)
        readField<MutableStateFlow<Boolean>>(runtime, "_nodeConnected").value = wasConnected
        readField<MutableStateFlow<GatewayConnectionDisplay>>(runtime, "_gatewayConnectionDisplay").value =
          GatewayConnectionDisplay(wasConnected, if (wasConnected) "Connected" else "Offline", null)
        val observed = ConcurrentLinkedQueue<GatewayConnectionDisplay>()
        val collector =
          launch(Dispatchers.Unconfined, start = CoroutineStart.UNDISPATCHED) {
            runtime.gatewayConnectionDisplay.collect { observed.add(it) }
          }
        try {
          assertTrue(withTimeout(5_000) { runtime.connectSwitchingGateway(replacement, auth(bootstrapToken = "replacement-bootstrap")) })
          withTimeout(5_000) { probeStarted.await() }
          assertTrue(observed.any { it.statusText == "Connecting…" })
          assertFalse(observed.any { it.problem?.isNetworkFailure == true })
          assertEquals("Verify gateway TLS fingerprint…", runtime.gatewayConnectionDisplay.value.statusText)
        } finally {
          runtime.disconnect()
          collector.cancelAndJoin()
          withTimeout(5_000) { readField<CoroutineScope>(runtime, "scope").coroutineContext[Job]?.cancelAndJoin() }
        }
      }
    }

  @Test
  fun switchingGatewayKeepsCleanupProblemVisibleUntilTheRetiredTransportFinishes() =
    runBlocking {
      val probeCalls = AtomicInteger()
      val (_, prefs, runtime) =
        gatewayFixture { _, _ ->
          probeCalls.incrementAndGet()
          GatewayTlsProbeResult(failure = GatewayTlsProbeFailure.ENDPOINT_UNREACHABLE)
        }
      neutralizeColdStartAutoConnect(runtime)
      prefs.setManualTls(false)
      val current = GatewayEndpoint.manual("127.0.0.1", 18789)
      val replacement = GatewayEndpoint.manual("replacement.tail-example.ts.net", 443)
      val nodeSession = readField<GatewaySession>(runtime, "nodeSession")
      val operatorSession = readField<GatewaySession>(runtime, "operatorSession")
      val stalled = installStalledTransport(nodeSession)
      writeField(nodeSession, "connectTimeoutMs", 100L)
      var switching: Deferred<Boolean>? = null
      var transport: Pair<WebSocket, WebSocketListener>? = null
      try {
        runtime.connect(current, auth(bootstrapToken = "test-bootstrap"))
        transport = withTimeout(5_000) { stalled.created.await() }
        withTimeout(5_000) {
          while (runtime.gatewayConnectionDisplay.value.problem
              ?.reason != "timeout"
          ) {
            delay(10)
          }
        }
        val previousOperatorCleanup = readField<Job?>(operatorSession, "disconnectTail")
        val switchAttempt =
          async(Dispatchers.Default) {
            runtime.connectSwitchingGateway(replacement, auth(bootstrapToken = "replacement-bootstrap"))
          }
        switching = switchAttempt
        withTimeout(5_000) {
          stalled.cancelled.await()
          var operatorCleanup = readField<Job?>(operatorSession, "disconnectTail")
          while (operatorCleanup == null || operatorCleanup === previousOperatorCleanup) {
            delay(10)
            operatorCleanup = readField(operatorSession, "disconnectTail")
          }
          operatorCleanup.join()
        }
        assertFalse(switchAttempt.isCompleted)
        assertEquals(0, probeCalls.get())
        val problem = runtime.gatewayConnectionDisplay.value.problem
        assertEquals("NETWORK_UNREACHABLE", problem?.code)
        assertEquals("transport-cleanup", problem?.reason)
        assertFalse(problem?.isTailscaleRoute == true)
        assertEquals(problem?.message, runtime.gatewayConnectionDisplay.value.statusText)

        val (socket, listener) = checkNotNull(transport)
        listener.onFailure(socket, IOException("cancelled"), null)
        assertTrue(withTimeout(5_000) { switchAttempt.await() })
        withTimeout(5_000) {
          while (runtime.gatewayConnectionDisplay.value.problem
              ?.reason != "unreachable"
          ) {
            delay(10)
          }
        }
        assertEquals(1, probeCalls.get())
        assertNull(runtime.pendingGatewayTrust.value)
      } finally {
        runtime.disconnect()
        transport?.let { (socket, listener) -> listener.onFailure(socket, IOException("cancelled"), null) }
        switching?.cancelAndJoin()
        withTimeout(5_000) { readField<CoroutineScope>(runtime, "scope").coroutineContext[Job]?.cancelAndJoin() }
      }
    }

  @Test
  fun queuedGatewaySwitchKeepsRetirementDeadlineUnlessExplicitlyDisconnected() = runBlocking { assertQueuedGatewayCleanupDeadline(StalledSessionOwner.PRIMARY) }

  @Test
  fun idlePrimaryCleanupKeepsRetirementDeadlineUnlessExplicitlyDisconnected() = runBlocking { assertQueuedGatewayCleanupDeadline(StalledSessionOwner.IDLE_PRIMARY) }

  @Test
  fun secondaryPromotionKeepsRetirementDeadlineUnlessExplicitlyDisconnected() = runBlocking { assertQueuedGatewayCleanupDeadline(StalledSessionOwner.SECONDARY) }

  private enum class StalledSessionOwner { PRIMARY, IDLE_PRIMARY, SECONDARY }

  @OptIn(ExperimentalCoroutinesApi::class)
  private suspend fun assertQueuedGatewayCleanupDeadline(stalledOwner: StalledSessionOwner) =
    kotlinx.coroutines.coroutineScope {
      for (disconnectBeforeDeadline in listOf(false, true)) {
        val probeCalls = AtomicInteger()
        val (_, prefs, runtime) =
          gatewayFixture { _, _ ->
            probeCalls.incrementAndGet()
            GatewayTlsProbeResult(failure = GatewayTlsProbeFailure.ENDPOINT_UNREACHABLE)
          }
        prefs.setManualTls(false)
        val current = if (stalledOwner == StalledSessionOwner.SECONDARY) gatewayEndpoint() else GatewayEndpoint.manual("127.0.0.1", 18789)
        val replacement = if (stalledOwner == StalledSessionOwner.SECONDARY) current else GatewayEndpoint.manual("replacement.tail-example.ts.net", 443)
        val queuedTarget = GatewayEndpoint.manual("queued.tail-example.ts.net", 443)
        val scheduler = TestCoroutineScheduler()
        val dispatcher = StandardTestDispatcher(scheduler)
        var switching: Deferred<Boolean>? = null
        var queued: Deferred<Boolean>? = null
        var transport: Pair<WebSocket, WebSocketListener>? = null
        var liveSocket: WebSocket? = null
        try {
          val stalled =
            if (stalledOwner == StalledSessionOwner.SECONDARY) {
              gatewayServer.enqueue(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE))
              prefs.gatewayRegistry.upsert(
                GatewayRegistryEntry(
                  stableId = current.stableId,
                  kind = GatewayRegistryEntryKind.MANUAL,
                  name = current.name,
                  host = current.host,
                  port = current.port,
                  tls = false,
                ),
              )
              prefs.saveGatewayCredentials(current.stableId, token = "secondary-token")
              runtime.setGatewayConnectionEnabled(current.stableId, true)
              val connection =
                withTimeout(5_000) {
                  var connection: Any? = null
                  while (connection == null || readField<WebSocket?>(connection, "socket") == null) {
                    val owner = readField<Map<String, Any>>(runtime, "secondaryOperatorSessions")[current.stableId]
                    connection = owner?.let { readField<Any?>(readField<GatewaySession>(it, "session"), "currentConnection") }
                    delay(10)
                  }
                  checkNotNull(connection)
                }
              val socket = readField<WebSocket>(connection, "socket")
              liveSocket = socket
              val stalled = StalledGatewayTransport()
              // The fleet creates the real secondary. Delay only its terminal callback so
              // promotion must drain the existing owner before admitting primary credentials.
              writeField(
                connection,
                "socket",
                object : WebSocket by socket {
                  override fun cancel() {
                    stalled.cancelled.complete(Unit)
                  }
                },
              )
              stalled.created.complete(socket to readField<WebSocketListener>(connection, "listener"))
              neutralizeColdStartAutoConnect(runtime)
              stalled
            } else {
              neutralizeColdStartAutoConnect(runtime)
              installStalledTransport(readField(runtime, "nodeSession")).also {
                runtime.connect(current, auth(bootstrapToken = "test-bootstrap"))
              }
            }
          transport = withTimeout(5_000) { stalled.created.await() }
          if (stalledOwner == StalledSessionOwner.IDLE_PRIMARY) runtime.disconnect()
          val runtimeScope = readField<CoroutineScope>(runtime, "scope")
          writeField(runtime, "scope", CoroutineScope(runtimeScope.coroutineContext + dispatcher))
          assertNull(runtime.gatewayConnectionDisplay.value.problem)
          val operatorSession = readField<GatewaySession>(runtime, "operatorSession")
          val previousOperatorCleanup = readField<Job?>(operatorSession, "disconnectTail")
          val first =
            async(dispatcher) {
              runtime.connectSwitchingGateway(replacement, auth(bootstrapToken = "replacement-bootstrap"))
            }
          switching = first
          scheduler.runCurrent()
          withTimeout(5_000) {
            // An earlier Disconnect may already have cancelled the socket. Observe this
            // switch's drain before queueing its replacement, not that earlier signal alone.
            var operatorCleanup = readField<Job?>(operatorSession, "disconnectTail")
            while (!stalled.cancelled.isCompleted || operatorCleanup == null ||
              operatorCleanup === previousOperatorCleanup || !operatorCleanup.isCompleted
            ) {
              scheduler.runCurrent()
              delay(10)
              operatorCleanup = readField(operatorSession, "disconnectTail")
            }
          }
          assertEquals("Connecting…", runtime.gatewayConnectionDisplay.value.statusText)
          assertNull(runtime.gatewayConnectionDisplay.value.problem)

          val next =
            async(dispatcher) {
              runtime.connectSwitchingGateway(queuedTarget, auth(bootstrapToken = "queued-bootstrap"))
            }
          queued = next
          scheduler.runCurrent()
          assertFalse(first.isCompleted)
          assertFalse(next.isCompleted)
          if (disconnectBeforeDeadline) runtime.disconnect()

          scheduler.advanceTimeBy(GATEWAY_CONNECT_TIMEOUT_MS)
          scheduler.runCurrent()
          assertEquals(0, probeCalls.get())
          if (disconnectBeforeDeadline) {
            assertEquals("Offline", runtime.gatewayConnectionDisplay.value.statusText)
            assertNull(runtime.gatewayConnectionDisplay.value.problem)
          } else {
            val problem = runtime.gatewayConnectionDisplay.value.problem
            assertEquals("NETWORK_UNREACHABLE", problem?.code)
            assertEquals("transport-cleanup", problem?.reason)
            assertFalse(problem?.isTailscaleRoute == true)
            assertEquals(problem?.message, runtime.gatewayConnectionDisplay.value.statusText)
          }

          val (socket, listener) = checkNotNull(transport)
          listener.onFailure(socket, IOException("cancelled"), null)
          withTimeout(5_000) {
            while (!first.isCompleted || !next.isCompleted) {
              scheduler.runCurrent()
              delay(10)
            }
          }
          assertFalse(first.await())
          assertEquals(!disconnectBeforeDeadline, next.await())
        } finally {
          runtime.disconnect()
          transport?.let { (socket, listener) -> listener.onFailure(socket, IOException("cancelled"), null) }
          liveSocket?.cancel()
          switching?.cancel()
          queued?.cancel()
          withTimeout(5_000) {
            while (listOfNotNull(switching, queued).any { !it.isCompleted }) {
              scheduler.runCurrent()
              delay(10)
            }
            val owner = readField<CoroutineScope>(runtime, "scope").coroutineContext[Job]
            owner?.cancel()
            while (owner?.isCompleted == false) {
              scheduler.runCurrent()
              delay(10)
            }
          }
        }
      }
    }

  @Test
  fun gatewayConnectDoesNotHoldAuthMonitorWhileWaitingForSessionLifecycle() =
    runBlocking {
      val app = RuntimeEnvironment.getApplication()
      val prefs = testPrefs(app).apply { setManualTls(false) }
      val runtime = trackRuntime(NodeRuntime(app, prefs))
      neutralizeColdStartAutoConnect(runtime)
      val connectFrame = CompletableDeferred<JsonObject>()
      gatewayServer.enqueue(
        MockResponse().withWebSocketUpgrade(
          object : WebSocketListener() {
            override fun onOpen(
              webSocket: WebSocket,
              response: Response,
            ) {
              webSocket.send("""{"type":"event","event":"connect.challenge","payload":{"nonce":"bootstrap-test","ts":1700000000123}}""")
            }

            override fun onMessage(
              webSocket: WebSocket,
              text: String,
            ) {
              connectFrame.complete(Json.parseToJsonElement(text).jsonObject)
            }
          },
        ),
      )
      val endpoint = gatewayEndpoint()
      val auth = auth(bootstrapToken = "bootstrap")
      val nodeSession = readField<GatewaySession>(runtime, "nodeSession")
      val lifecycleLock = readField<Any>(nodeSession, "lifecycleLock")
      val connectWithAuth =
        runtime.javaClass.declaredMethods.single { method ->
          method.name == "connectWithAuth" && method.parameterTypes.size == 3
        }
      connectWithAuth.isAccessible = true
      val lockHeld = CompletableDeferred<Unit>()
      val releaseLock = CompletableDeferred<Unit>()
      val lifecycleDispatcher = Executors.newFixedThreadPool(3).asCoroutineDispatcher()
      val workers = CoroutineScope(SupervisorJob() + lifecycleDispatcher)
      val lockHolder =
        workers.async {
          synchronized(lifecycleLock) {
            lockHeld.complete(Unit)
            runBlocking { releaseLock.await() }
          }
        }
      try {
        withTimeout(5_000) { lockHeld.await() }
        val connect = workers.async { connectWithAuth.invoke(runtime, endpoint, auth, { Unit }) }
        withTimeout(5_000) {
          while (readField<Int>(runtime, "gatewayConnectOperationsInFlight") == 0) delay(10)
        }
        val callback =
          workers.async {
            val method = runtime.javaClass.getDeclaredMethod("runGatewayConnectOperation", Function0::class.java)
            method.isAccessible = true
            method.invoke(runtime, { Unit })
          }
        withTimeout(1_000) { callback.await() }
        releaseLock.complete(Unit)
        withTimeout(5_000) {
          lockHolder.await()
          connect.await()
        }
        val request = gatewayServer.takeRequest(5, TimeUnit.SECONDS)
        assertNotNull("The runtime must reach the test-owned listener after lifecycle release", request)
        assertEquals("websocket", request!!.getHeader("Upgrade"))
        val frame = withTimeout(5_000) { connectFrame.await() }
        assertEquals("connect", frame["method"]?.jsonPrimitive?.content)
        val params = frame.getValue("params").jsonObject
        assertEquals("node", params["role"]?.jsonPrimitive?.content)
        assertEquals(
          "bootstrap",
          params
            .getValue("auth")
            .jsonObject["bootstrapToken"]
            ?.jsonPrimitive
            ?.content,
        )
      } finally {
        releaseLock.complete(Unit)
        try {
          workers.coroutineContext.job.cancelAndJoin()
        } finally {
          lifecycleDispatcher.close()
        }
      }
      Unit
    }

  @Test
  fun restoredManualMicWithoutRecordAudioClearsStalePreference() {
    val app = RuntimeEnvironment.getApplication()
    shadowOf(app).denyPermissions(Manifest.permission.RECORD_AUDIO)
    val prefs = testPrefs(app)
    prefs.setVoiceMicEnabled(true)

    val runtime = trackRuntime(NodeRuntime(app, prefs))

    assertEquals(VoiceCaptureMode.Off, runtime.voiceCaptureMode.value)
    assertFalse(prefs.voiceMicEnabled.value)
    assertFalse(readField<MutableStateFlow<Boolean>>(runtime, "externalAudioCaptureActive").value)
  }

  @Test
  fun revokedRecordAudioPermissionStopsGatewayPttBeforeMicStart() {
    val app = RuntimeEnvironment.getApplication()
    val runtime = createVoiceRuntime(app)
    val talkMode = readField<Lazy<TalkModeManager>>(runtime, "talkMode\$delegate").value
    writeField(talkMode, "activePttCaptureId", "capture-1")
    talkMode.ttsOnAllResponses = true
    readField<MutableStateFlow<Boolean>>(runtime, "externalAudioCaptureActive").value = true
    shadowOf(app).denyPermissions(Manifest.permission.RECORD_AUDIO)

    runtime.setMicEnabled(true)

    assertEquals(VoiceCaptureMode.Off, runtime.voiceCaptureMode.value)
    assertNull(talkMode.activePushToTalkCaptureId)
    assertFalse(talkMode.ttsOnAllResponses)
    assertFalse(readField<MutableStateFlow<Boolean>>(runtime, "externalAudioCaptureActive").value)
    assertFalse(runtime.prefs.voiceMicEnabled.value)
  }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun voiceNoteMicOwnershipBlocksLocalVoiceAndGatewayPtt() =
    runBlocking {
      val runtime = createVoiceRuntime()
      val dispatcher = readField<InvokeDispatcher>(runtime, "invokeDispatcher")
      Dispatchers.setMain(Dispatchers.Unconfined)
      try {
        assertTrue(runtime.tryAcquireVoiceNoteMic())

        runtime.setMicEnabled(true)
        runtime.setTalkModeEnabled(true)
        val ptt = dispatcher.handleInvoke(OpenClawTalkCommand.PttStart.rawValue, null)

        assertEquals(VoiceCaptureMode.Off, runtime.voiceCaptureMode.value)
        assertEquals("MIC_BUSY", ptt.error?.code)
        assertEquals("MIC_BUSY: voice note recording is active", ptt.error?.message)
        assertFalse(readField<MutableStateFlow<Boolean>>(runtime, "externalAudioCaptureActive").value)
      } finally {
        runtime.releaseVoiceNoteMic()
        Dispatchers.resetMain()
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun dictationMicOwnershipBlocksLocalVoiceAndGatewayPtt() =
    runBlocking {
      val runtime = createVoiceRuntime()
      val dispatcher = readField<InvokeDispatcher>(runtime, "invokeDispatcher")
      Dispatchers.setMain(Dispatchers.Unconfined)
      try {
        assertTrue(runtime.tryAcquireDictationMic())

        runtime.setMicEnabled(true)
        runtime.setTalkModeEnabled(true)
        val ptt = dispatcher.handleInvoke(OpenClawTalkCommand.PttStart.rawValue, null)

        assertEquals(VoiceCaptureMode.Off, runtime.voiceCaptureMode.value)
        assertEquals("MIC_BUSY", ptt.error?.code)
        assertEquals("MIC_BUSY: dictation is active", ptt.error?.message)
        assertFalse(readField<MutableStateFlow<Boolean>>(runtime, "externalAudioCaptureActive").value)
      } finally {
        runtime.releaseDictationMic()
        Dispatchers.resetMain()
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun talkPttStart_cleansPreparedCaptureWhenBeginFails() =
    runBlocking {
      val runtime = createVoiceRuntime()
      val dispatcher = readField<InvokeDispatcher>(runtime, "invokeDispatcher")
      Dispatchers.setMain(Dispatchers.Unconfined)
      try {
        val result = dispatcher.handleInvoke(OpenClawTalkCommand.PttStart.rawValue, null)

        assertEquals("UNAVAILABLE", result.error?.code)
        assertEquals(VoiceCaptureMode.Off, runtime.voiceCaptureMode.value)
        assertFalse(readField<MutableStateFlow<Boolean>>(runtime, "externalAudioCaptureActive").value)
        val talkMode = readField<Lazy<TalkModeManager>>(runtime, "talkMode\$delegate").value
        assertFalse(talkMode.ttsOnAllResponses)
      } finally {
        Dispatchers.resetMain()
      }
    }

  @Test
  fun talkPttStart_rejectsNewCaptureWhenBackgrounded() =
    runBlocking {
      val runtime = createVoiceRuntime()
      runtime.setForeground(false)
      val dispatcher = readField<InvokeDispatcher>(runtime, "invokeDispatcher")

      val result = dispatcher.handleInvoke(OpenClawTalkCommand.PttStart.rawValue, null)

      assertEquals("NODE_BACKGROUND_UNAVAILABLE", result.error?.code)
      assertEquals("NODE_BACKGROUND_UNAVAILABLE: command requires foreground", result.error?.message)
      assertEquals(VoiceCaptureMode.Off, runtime.voiceCaptureMode.value)
      assertFalse(readField<MutableStateFlow<Boolean>>(runtime, "externalAudioCaptureActive").value)
    }

  @Test
  fun staleTalkPttCleanupPreservesNewerManualMicOwnership() {
    val runtime = createVoiceRuntime()
    val ownershipEpoch = readField<AtomicLong>(runtime, "voiceCaptureOwnershipEpoch")
    ownershipEpoch.set(41L)

    runtime.setMicEnabled(true)
    val cleanup = runtime.javaClass.getDeclaredMethod("cleanupFailedTalkCapture", Long::class.javaPrimitiveType)
    cleanup.isAccessible = true
    cleanup.invoke(runtime, 41L)

    assertEquals(VoiceCaptureMode.ManualMic, runtime.voiceCaptureMode.value)
    assertTrue(readField<MutableStateFlow<Boolean>>(runtime, "externalAudioCaptureActive").value)
  }

  @Test
  fun talkPttOnceRetryReturnsBusyWithoutPreparingCapture() =
    runBlocking {
      val runtime = createVoiceRuntime()
      val talkMode = readField<Lazy<TalkModeManager>>(runtime, "talkMode\$delegate").value
      writeField(talkMode, "activePttCaptureId", "capture-1")
      val dispatcher = readField<InvokeDispatcher>(runtime, "invokeDispatcher")
      val preparationMutex = readField<Mutex>(runtime, "voiceCapturePreparationMutex")
      preparationMutex.lock()
      try {
        val retry =
          withTimeout(1_000) { dispatcher.handleInvoke(OpenClawTalkCommand.PttOnce.rawValue, null) }
        assertNull(retry.error)
        assertEquals("""{"captureId":"capture-1","status":"busy"}""", retry.payloadJson)
        assertEquals("capture-1", talkMode.activePushToTalkCaptureId)
        assertFalse(readField<MutableStateFlow<Boolean>>(runtime, "externalAudioCaptureActive").value)
      } finally {
        preparationMutex.unlock()
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun talkPttOnceRechecksFinishingTurnAfterPreparationWait() =
    runBlocking {
      val runtime = createVoiceRuntime()
      val talkMode = readField<Lazy<TalkModeManager>>(runtime, "talkMode\$delegate").value
      val dispatcher = readField<InvokeDispatcher>(runtime, "invokeDispatcher")
      val preparationMutex = readField<Mutex>(runtime, "voiceCapturePreparationMutex")
      preparationMutex.lock()
      try {
        val request = async { dispatcher.handleInvoke(OpenClawTalkCommand.PttOnce.rawValue, null) }
        yield()
        writeField(talkMode, "finishingPttCaptureId", "capture-finishing")
        preparationMutex.unlock()

        val result = withTimeout(5_000) { request.await() }

        assertNull(result.error)
        assertEquals("""{"captureId":"capture-finishing","status":"busy"}""", result.payloadJson)
        assertFalse(readField<MutableStateFlow<Boolean>>(runtime, "externalAudioCaptureActive").value)
        assertEquals(VoiceCaptureMode.Off, runtime.voiceCaptureMode.value)
      } finally {
        if (preparationMutex.isLocked) preparationMutex.unlock()
      }
    }

  @Test
  fun talkPttStartRejectsFinishingTurnWithoutPreparingCapture() =
    runBlocking {
      val runtime = createVoiceRuntime()
      val talkMode = readField<Lazy<TalkModeManager>>(runtime, "talkMode\$delegate").value
      writeField(talkMode, "finishingPttCaptureId", "capture-1")
      val dispatcher = readField<InvokeDispatcher>(runtime, "invokeDispatcher")
      val preparationMutex = readField<Mutex>(runtime, "voiceCapturePreparationMutex")
      preparationMutex.lock()
      try {
        val retry =
          withTimeout(1_000) { dispatcher.handleInvoke(OpenClawTalkCommand.PttStart.rawValue, null) }

        assertEquals("PTT_BUSY", retry.error?.code)
        assertEquals("PTT_BUSY: previous push-to-talk turn is still finishing", retry.error?.message)
        assertFalse(readField<MutableStateFlow<Boolean>>(runtime, "externalAudioCaptureActive").value)
      } finally {
        preparationMutex.unlock()
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun pttStartQueuedAfterCancelUsesNewCommandEpoch() =
    runBlocking {
      val runtime = createVoiceRuntime()
      val dispatcher = readField<InvokeDispatcher>(runtime, "invokeDispatcher")
      val preparationMutex = readField<Mutex>(runtime, "voiceCapturePreparationMutex")
      Dispatchers.setMain(Dispatchers.Unconfined)
      try {
        preparationMutex.lock()
        val cancel = async { dispatcher.handleInvoke(OpenClawTalkCommand.PttCancel.rawValue, null) }
        yield()
        val start = async { dispatcher.handleInvoke(OpenClawTalkCommand.PttStart.rawValue, null) }
        yield()
        preparationMutex.unlock()

        assertNull(withTimeout(5_000) { cancel.await() }.error)
        assertEquals("UNAVAILABLE", withTimeout(5_000) { start.await() }.error?.code)
        val talkMode = readField<Lazy<TalkModeManager>>(runtime, "talkMode\$delegate").value
        assertNull(talkMode.activePushToTalkCaptureId)
        assertFalse(readField<MutableStateFlow<Boolean>>(runtime, "externalAudioCaptureActive").value)
      } finally {
        if (preparationMutex.isLocked) preparationMutex.unlock()
        Dispatchers.resetMain()
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun pttStartWaitingForPreparationIsInvalidatedByCancel() =
    runBlocking {
      val runtime = createVoiceRuntime()
      val dispatcher = readField<InvokeDispatcher>(runtime, "invokeDispatcher")
      val preparationMutex = readField<Mutex>(runtime, "voiceCapturePreparationMutex")
      Dispatchers.setMain(Dispatchers.Unconfined)
      preparationMutex.lock()
      try {
        val start = async { dispatcher.handleInvoke(OpenClawTalkCommand.PttStart.rawValue, null) }
        yield()
        val cancel = async { dispatcher.handleInvoke(OpenClawTalkCommand.PttCancel.rawValue, null) }
        yield()
        preparationMutex.unlock()

        assertEquals("NODE_BACKGROUND_UNAVAILABLE", withTimeout(5_000) { start.await() }.error?.code)
        assertNull(withTimeout(5_000) { cancel.await() }.error)
        val talkMode = readField<Lazy<TalkModeManager>>(runtime, "talkMode\$delegate").value
        assertNull(talkMode.activePushToTalkCaptureId)
        assertFalse(readField<MutableStateFlow<Boolean>>(runtime, "externalAudioCaptureActive").value)
      } finally {
        if (preparationMutex.isLocked) preparationMutex.unlock()
        Dispatchers.resetMain()
      }
    }

  @Test
  fun sameManualMicModeReassertsCaptureAndInvalidatesPendingPtt() {
    val runtime = createVoiceRuntime()
    runtime.setMicEnabled(true)
    val commandEpoch = readField<AtomicLong>(runtime, "talkPttCommandEpoch")
    val epochBeforeReassertion = commandEpoch.get()
    val micCapture = readField<Lazy<MicCaptureManager>>(runtime, "micCapture\$delegate").value
    val talkMode = readField<Lazy<TalkModeManager>>(runtime, "talkMode\$delegate").value
    micCapture.setMicEnabled(false)
    writeField(talkMode, "activePttCaptureId", "capture-stale")

    runtime.setMicEnabled(true)

    assertTrue(runtime.micEnabled.value)
    assertNull(talkMode.activePushToTalkCaptureId)
    assertTrue(commandEpoch.get() > epochBeforeReassertion)
    assertEquals(VoiceCaptureMode.ManualMic, runtime.voiceCaptureMode.value)
  }

  @Test
  fun backgroundingStopsTalkModeCapture() {
    val runtime = createTestRuntime(RuntimeEnvironment.getApplication())
    val talkMode = readField<Lazy<TalkModeManager>>(runtime, "talkMode\$delegate").value
    readField<MutableStateFlow<VoiceCaptureMode>>(runtime, "_voiceCaptureMode").value = VoiceCaptureMode.TalkMode
    readField<MutableStateFlow<Boolean>>(talkMode, "_isEnabled").value = true
    readField<MutableStateFlow<Boolean>>(runtime, "externalAudioCaptureActive").value = true
    talkMode.ttsOnAllResponses = true

    assertEquals(VoiceCaptureMode.TalkMode, runtime.voiceCaptureMode.value)
    assertTrue(talkMode.isEnabled.value)
    assertTrue(readField<MutableStateFlow<Boolean>>(runtime, "externalAudioCaptureActive").value)

    runtime.setForeground(false)

    assertEquals(VoiceCaptureMode.Off, runtime.voiceCaptureMode.value)
    assertFalse(talkMode.isEnabled.value)
    assertFalse(talkMode.ttsOnAllResponses)
    assertFalse(readField<MutableStateFlow<Boolean>>(runtime, "externalAudioCaptureActive").value)
  }

  @Test
  fun backgroundingStopsGatewayPttWhenVoiceModeIsOff() {
    val runtime = createVoiceRuntime()
    val talkMode = readField<Lazy<TalkModeManager>>(runtime, "talkMode\$delegate").value
    writeField(talkMode, "activePttCaptureId", "capture-1")
    readField<MutableStateFlow<Boolean>>(runtime, "externalAudioCaptureActive").value = true

    assertEquals(VoiceCaptureMode.Off, runtime.voiceCaptureMode.value)

    runtime.setForeground(false)

    assertNull(readField<String?>(talkMode, "activePttCaptureId"))
    assertEquals(VoiceCaptureMode.Off, runtime.voiceCaptureMode.value)
    assertFalse(readField<MutableStateFlow<Boolean>>(runtime, "externalAudioCaptureActive").value)
  }

  @Test
  fun coldStartAutoConnectConnectsSavedActiveGatewayWhenNoExplicitIntentExists() {
    val (runtime, prefs) = createNeutralizedRuntime()
    armSavedActiveManualGateway(prefs)
    val restored = "agent:scout:reading"
    assertFalse(runtime.restoreChatSession("another-gateway", restored, "scout"))
    assertTrue(runtime.restoreChatSession(gatewayEndpoint().stableId, restored, "scout"))
    assertEquals(restored, runtime.chat.sessionKey.value)

    invokeAutoConnectIfNeeded(runtime)

    val desired = waitForDesiredConnection(runtime, "nodeSession")
    assertEquals("127.0.0.1", readField<GatewayEndpoint>(desired, "endpoint").host)
    assertEquals("shared-token", readField<String?>(desired, "token"))
    assertEquals(restored, runtime.chat.sessionKey.value)
    assertEquals("scout", runtime.chat.sessionOwnerAgentId.value)
  }

  @Test
  fun firstConnectionKeepsTheNewerChatChosenWhileOffline() =
    runBlocking {
      val (runtime, prefs) = createNeutralizedRuntime()
      armSavedActiveManualGateway(prefs)
      val gateway = gatewayEndpoint().stableId
      assertTrue(runtime.restoreChatSession(gateway, "agent:scout:reading", "scout"))
      runtime.switchChatSession("agent:main:newer", "main")

      val selection = runtime.switchToGateway(gateway) as GatewayTargetSelection.Selected

      assertEquals("agent:main:newer", runtime.chat.sessionKey.value)
      assertEquals("main", runtime.chat.sessionOwnerAgentId.value)
      assertTrue(selection.selectSession("agent:main:notification", "main") { true })
      assertFalse(runtime.restoreChatSession(gateway, "agent:scout:reading", "scout"))
      assertEquals("agent:main:notification", runtime.chat.sessionKey.value)
    }

  @Test
  fun sameGatewayReconnectKeepsTheCurrentChatUntilLoginChanges() =
    runBlocking {
      val (runtime, prefs) = createNeutralizedRuntime()
      armSavedActiveManualGateway(prefs)
      val endpoint = gatewayEndpoint()
      installControlPageGateway(authMethod = "token")
      assertTrue(runtime.restoreChatSession(endpoint.stableId, "agent:main:reading", "main"))
      val first = runtime.switchToGateway(endpoint.stableId) as GatewayTargetSelection.Selected
      assertTrue(withTimeout(5_000) { first.awaitReady() })
      runtime.switchChatSession("agent:scout:newer", "scout")

      assertTrue(runtime.connectSwitchingGateway(endpoint))
      val refreshed = runtime.switchToGateway(endpoint.stableId) as GatewayTargetSelection.Selected
      assertFalse(first.isCurrent())
      assertTrue(withTimeout(5_000) { refreshed.awaitReady() })
      assertEquals("agent:scout:newer", runtime.chat.sessionKey.value)
      assertEquals("scout", runtime.chat.sessionOwnerAgentId.value)

      assertTrue(runtime.connectSwitchingGateway(endpoint, auth(token = "replacement-token")))
      assertNotEquals("agent:scout:newer", runtime.chat.sessionKey.value)
      assertNotEquals("scout", runtime.chat.sessionOwnerAgentId.value)
    }

  @Test
  fun restoredChatDoesNotFollowAConnectionToAnotherGateway() =
    runBlocking {
      val (runtime, prefs) = createNeutralizedRuntime()
      armSavedActiveManualGateway(prefs)
      assertTrue(runtime.restoreChatSession(gatewayEndpoint().stableId, "agent:scout:reading", "scout"))
      assertTrue(runtime.connectSwitchingGateway(gatewayEndpoint()))
      assertEquals("agent:scout:reading", runtime.chat.sessionKey.value)

      val other = gatewayEndpoint().copy(stableId = "another-gateway")
      assertTrue(runtime.connectSwitchingGateway(other))
      assertNotEquals("agent:scout:reading", runtime.chat.sessionKey.value)
      assertNotEquals("scout", runtime.chat.sessionOwnerAgentId.value)
    }

  @Test
  fun coldStartAutoConnectStandsDownAfterExplicitLifecycleIntent() {
    val (runtime, prefs) = createNeutralizedRuntime()
    armSavedActiveManualGateway(prefs)
    runtime.disconnect()

    invokeAutoConnectIfNeeded(runtime)

    assertNull(desiredConnection(runtime, "nodeSession"))
  }

  // Arms the registry only after the runtime's startup work is neutralized, so the real
  // discovery collector can never observe an auto-connectable active gateway.
  private fun createNeutralizedRuntime(): Pair<NodeRuntime, SecurePrefs> {
    val app = RuntimeEnvironment.getApplication()
    val prefs = testPrefs(app)
    val runtime = trackRuntime(NodeRuntime(app, prefs))
    neutralizeColdStartAutoConnect(runtime)
    return runtime to prefs
  }

  private fun armSavedActiveManualGateway(prefs: SecurePrefs) {
    val savedEndpoint = gatewayEndpoint()
    prefs.setManualEnabled(true)
    prefs.setManualHost(savedEndpoint.host)
    prefs.setManualPort(savedEndpoint.port)
    prefs.setManualTls(false)
    prefs.gatewayRegistry.upsert(
      GatewayRegistryEntry(
        stableId = savedEndpoint.stableId,
        kind = GatewayRegistryEntryKind.MANUAL,
        name = savedEndpoint.name,
        host = savedEndpoint.host,
        port = savedEndpoint.port,
        tls = false,
      ),
    )
    prefs.gatewayRegistry.setActive(savedEndpoint.stableId)
    prefs.saveGatewayCredentials(savedEndpoint.stableId, token = "shared-token")
  }

  private fun invokeAutoConnectIfNeeded(runtime: NodeRuntime) {
    val method = runtime.javaClass.getDeclaredMethod("autoConnectIfNeeded")
    method.isAccessible = true
    method.invoke(runtime)
  }

  // NodeRuntime's init collects gateway discovery on a background dispatcher and auto-connects
  // the saved active gateway whenever that collector happens to run, racing scripted lifecycle
  // steps (observed as CI-only flakes on loaded Linux runners). Cancel and join startup jobs
  // before arming the registry, but keep the parent live for subsequent real session IO.
  private fun neutralizeColdStartAutoConnect(runtime: NodeRuntime) {
    runBlocking {
      val jobs = runtimes.single { it.runtime === runtime }.startupJobs
      jobs.forEach { it.cancel() }
      jobs.joinAll()
    }
  }

  private fun waitForGatewayTrustPrompt(runtime: NodeRuntime): NodeRuntime.GatewayTrustPrompt {
    repeat(50) {
      runtime.pendingGatewayTrust.value?.let { return it }
      Thread.sleep(10)
    }
    error("Expected pending gateway trust prompt")
  }

  private fun createTestRuntime(app: android.app.Application): NodeRuntime = trackRuntime(NodeRuntime(app, testPrefs(app)))

  private fun createVoiceRuntime(
    app: android.app.Application = RuntimeEnvironment.getApplication(),
  ): NodeRuntime {
    shadowOf(app).grantPermissions(Manifest.permission.RECORD_AUDIO)
    return createTestRuntime(app)
  }

  private fun testPrefs(app: android.app.Application): SecurePrefs =
    SecurePrefs(
      app,
      app.getSharedPreferences(
        "openclaw.node.secure.test.${UUID.randomUUID()}",
        android.content.Context.MODE_PRIVATE,
      ),
    )

  private data class GatewayFixture(
    val app: android.app.Application,
    val prefs: SecurePrefs,
    val runtime: NodeRuntime,
  )

  private data class StalledGatewayTransport(
    val created: CompletableDeferred<Pair<WebSocket, WebSocketListener>> = CompletableDeferred(),
    val cancelled: CompletableDeferred<Unit> = CompletableDeferred(),
  )

  private fun installStalledTransport(session: GatewaySession): StalledGatewayTransport {
    val stalled = StalledGatewayTransport()
    val factory: (OkHttpClient, Request, WebSocketListener) -> WebSocket =
      { _, request, listener ->
        val socket =
          object : WebSocket {
            override fun request(): Request = request

            override fun queueSize(): Long = 0

            override fun send(text: String): Boolean = false

            override fun send(bytes: ByteString): Boolean = false

            override fun close(
              code: Int,
              reason: String?,
            ): Boolean = false

            override fun cancel() {
              stalled.cancelled.complete(Unit)
            }
          }
        stalled.created.complete(socket to listener)
        socket
      }
    writeField(session, "webSocketFactory", factory)
    return stalled
  }

  private fun installControlPageGateway(
    authMethod: String?,
    rejectSharedToken: Boolean = false,
    onOperatorConnect: (JsonObject) -> Unit = {},
  ) {
    gatewayServer.dispatcher =
      object : Dispatcher() {
        override fun dispatch(request: RecordedRequest): MockResponse =
          MockResponse().withWebSocketUpgrade(
            object : WebSocketListener() {
              override fun onOpen(
                webSocket: WebSocket,
                response: Response,
              ) {
                webSocket.send("""{"type":"event","event":"connect.challenge","payload":{"nonce":"native-challenge","ts":1700000000123}}""")
              }

              override fun onMessage(
                webSocket: WebSocket,
                text: String,
              ) {
                val frame = Json.parseToJsonElement(text).jsonObject
                val id = frame["id"]?.jsonPrimitive?.content ?: return
                val payload =
                  if (frame["method"]?.jsonPrimitive?.content == "connect") {
                    val role =
                      frame
                        .getValue("params")
                        .jsonObject
                        .getValue("role")
                        .jsonPrimitive.content
                    val params = frame.getValue("params").jsonObject
                    if (role == "operator" && rejectSharedToken && params["auth"]?.jsonObject?.containsKey("deviceToken") != true) {
                      webSocket.send("""{"type":"res","id":"$id","ok":false,"error":{"code":"UNAUTHORIZED","message":"Shared token rejected","details":{"code":"AUTH_TOKEN_MISMATCH","canRetryWithDeviceToken":true}}}""")
                      return
                    }
                    if (role == "operator") onOperatorConnect(params)
                    val methodField = authMethod?.let { "\"method\":\"$it\"," }.orEmpty()
                    val scopes = if (role == "operator") "[\"operator.read\"]" else "[]"
                    """{"auth":{$methodField"deviceToken":"native-$role-token","role":"$role","scopes":$scopes},"snapshot":{"sessionDefaults":{"mainSessionKey":"main"}}}"""
                  } else if (frame["method"]?.jsonPrimitive?.content == "agents.list") {
                    """{"defaultId":"main","mainKey":"main","agents":[{"id":"main"}]}"""
                  } else {
                    "{}"
                  }
                webSocket.send("""{"type":"res","id":"$id","ok":true,"payload":$payload}""")
              }
            },
          )
      }
  }

  private fun gatewayFixture(
    prefs: SecurePrefs = testPrefs(RuntimeEnvironment.getApplication()),
    tlsFingerprintProbe: (suspend (String, Int) -> GatewayTlsProbeResult)? = null,
  ): GatewayFixture {
    val app: android.app.Application = RuntimeEnvironment.getApplication()
    val runtime =
      tlsFingerprintProbe?.let { NodeRuntime(app, prefs, tlsFingerprintProbe = it) }
        ?: NodeRuntime(app, prefs)
    return GatewayFixture(app, prefs, trackRuntime(runtime))
  }

  private fun auth(
    token: String? = null,
    bootstrapToken: String? = null,
    password: String? = null,
  ): NodeRuntime.GatewayConnectAuth = NodeRuntime.GatewayConnectAuth(token, bootstrapToken, password)

  private fun operatorAuth(
    auth: NodeRuntime.GatewayConnectAuth,
    storedToken: String? = null,
  ): NodeRuntime.GatewayConnectAuth? = resolveOperatorSessionConnectAuth(auth, storedToken)

  private fun usesStoredOperatorToken(auth: NodeRuntime.GatewayConnectAuth): Boolean = operatorSessionUsesStoredDeviceToken(auth, "stored-token")

  private fun desiredBootstrapToken(
    runtime: NodeRuntime,
    sessionFieldName: String,
  ): String? {
    val desired = desiredConnection(runtime, sessionFieldName) ?: return null
    return readField(desired, "bootstrapToken")
  }

  private fun desiredConnection(
    runtime: NodeRuntime,
    sessionFieldName: String,
  ): Any? {
    val session = readField<GatewaySession>(runtime, sessionFieldName)
    return readField(session, "desired")
  }

  private fun waitForDesiredConnection(
    runtime: NodeRuntime,
    sessionFieldName: String,
  ): Any {
    repeat(50) {
      desiredConnection(runtime, sessionFieldName)?.let { return it }
      Thread.sleep(10)
    }
    error("Expected desired connection for $sessionFieldName")
  }

  private fun writeField(
    target: Any,
    name: String,
    value: Any?,
  ) {
    findTestField(target, name).set(target, value)
  }

  private fun waitForDesiredBootstrapToken(
    runtime: NodeRuntime,
    sessionFieldName: String,
  ): String {
    repeat(50) {
      desiredBootstrapToken(runtime, sessionFieldName)?.let { return it }
      Thread.sleep(10)
    }
    error("Expected desired bootstrap token for $sessionFieldName")
  }

  private fun <T> readField(
    target: Any,
    name: String,
  ): T {
    @Suppress("UNCHECKED_CAST")
    return findTestField(target, name).get(target) as T
  }

  private class RecordingTranscriptCache : ChatTranscriptCache {
    val clearedGatewayIds = mutableListOf<String>()
    var failClear = false

    override suspend fun loadLastDefaultAgentId(gatewayId: String): String? = null

    override suspend fun saveLastDefaultAgentId(
      gatewayId: String,
      agentId: String,
    ) = Unit

    override suspend fun loadSessions(
      gatewayId: String,
      agentId: String,
    ): List<ChatSessionEntry> = emptyList()

    override suspend fun loadTranscript(
      gatewayId: String,
      agentId: String,
      sessionKey: String,
    ): List<ChatMessage> = emptyList()

    override suspend fun saveSessions(
      gatewayId: String,
      agentId: String,
      sessions: List<ChatSessionEntry>,
      retainedSessionKey: String?,
    ) = Unit

    override suspend fun saveTranscript(
      gatewayId: String,
      agentId: String,
      sessionKey: String,
      messages: List<ChatMessage>,
      sessionInfo: ChatSessionEntry?,
    ) = Unit

    override suspend fun deleteSession(
      gatewayId: String,
      agentId: String,
      sessionKey: String,
    ) = Unit

    override suspend fun clearGateway(gatewayId: String) {
      check(!failClear) { "synthetic transcript clear failure" }
      clearedGatewayIds += gatewayId
    }
  }
}

internal fun findTestField(
  target: Any,
  name: String,
): Field {
  var type: Class<*>? = target.javaClass
  while (type != null) {
    try {
      return type.getDeclaredField(name).apply { isAccessible = true }
    } catch (_: NoSuchFieldException) {
      type = type.superclass
    }
  }
  error("Field $name not found on ${target.javaClass.name}")
}
