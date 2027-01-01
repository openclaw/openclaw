package ai.openclaw.app.gateway

import ai.openclaw.app.GatewayWireRequest
import ai.openclaw.app.SecurePrefs
import ai.openclaw.app.drainWithMainLooper
import android.content.Context
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.Request
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.util.UUID
import java.util.concurrent.atomic.AtomicInteger

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], instrumentedPackages = ["ai.openclaw.app.gateway.GatewayTlsKt"], shadows = [FixtureGatewayTls::class])
class GatewayBrowserAdmissionTest {
  private val app = RuntimeEnvironment.getApplication()
  private val prefs = SecurePrefs(app, app.getSharedPreferences("browser-admission-${UUID.randomUUID()}", Context.MODE_PRIVATE))
  private val owner = ReverseProxyBrowserSessions(prefs, BrowserSessionLifecycleTest.Profiles())
  private val peer = BrowserAdmissionPeer(prefs)
  private val accepts = AtomicInteger()
  private var login = begin("session=synthetic-principal")

  @After fun closeGateway() = peer.close()

  private fun begin(cookie: String) =
    owner.begin(gatewayProxyDestination(peer.endpoint)) { { accepts.incrementAndGet() } }.also {
      it.cookies.setCookie(it.target.toString(), cookie)
    }

  @Test fun cancellingAClosedBrowserSocketAlsoStopsItsQueuedReconnect() =
    peer.exchange(owner) { request ->
      refuse(request, pairing = false)
      assertFalse(owner.isAdmitted(login))
      assertEquals(0, accepts.get())
      session.retireBrowserCredentialEpoch(login.profileName)
      session.reconnect()
      assertNull(withTimeoutOrNull(600) { peer.requests.receive() })
      assertEquals(1, peer.connects.get())
    }

  @Test fun operatorPairingRequirementIsNativeAdmissionWithoutNodeApproval() =
    peer.exchange(owner) { request ->
      refuse(request, pairing = true)
      assertTrue(owner.isAdmitted(login))
      assertEquals(1, accepts.get())
      assertEquals(1, peer.connects.get())
    }

  @Test fun cookieEpochChangeBeforeNativeResponseCannotAcceptOrSaveAuthority() =
    peer.exchange(owner) { request ->
      login.cookies.setCookie(login.target.toString(), "session=synthetic-other-principal")
      request.accept()
      assertEquals("disconnected", withTimeout(5_000) { terminal.await() })
      assertFalse(owner.isAdmitted(login))
      assertEquals(0, accepts.get())
      assertNull(peer.store.loadEntry(credentialScope, request.deviceId, "operator"))
    }

  @Test fun parallelOperatorRetriesWithTheVerifiedNodeRotation() =
    peer.exchange(owner) { old ->
      val request = Request.Builder().url(login.target).build()
      val node = checkNotNull(owner.authorization(peer.endpoint))
      node.authorizeUpgrade(request)
      node.receiveResponse(request.rotation(101))
      assertTrue(node.admitGatewayRole("node") { true })
      old.accept()
      val fresh = withTimeout(5_000) { peer.requests.receive() }
      assertEquals("session=rotated", fresh.upgrade.getHeader("Cookie"))
      assertFalse(owner.isAdmitted(login))
      fresh.accept()
      assertTrue(withTimeout(5_000) { login.admission.await() })
    }

  @Test fun acceptedRoleGrantPrecedesReadyAndSurvivesSameEpochCookieRotation() {
    lateinit var device: String
    val dispatcher = ReconnectTestDispatcher()
    val activity = CompletableDeferred<Unit>()
    peer.exchange(owner, lifecycleDispatcher = dispatcher, onEvent = { event, _ -> if (event == "activity-observed") activity.complete(Unit) }) { request ->
      device = request.deviceId
      acceptAndAwaitReady(request, methods = setOf("health.ping"))
      assertNotNull(peer.store.loadEntry(credentialScope, device, "operator"))
      assertEquals("session=synthetic-principal", withTimeout(5_000) { upgrades.receive() }.header("Cookie"))
      assertTrue(request.socket.send("""{"type":"event","event":"activity-observed","payload":{}}"""))
      withTimeout(5_000) { activity.await() }
      login.cookies.setCookie(login.target.toString(), "session=synthetic-rotated-same-principal")
      val monitor = scope.launch(dispatcher) { session.monitorActiveReplyConnection() }
      try {
        dispatcher.advanceNextDelay()
        withTimeout(5_000) { peer.quietPings.receive() }
        dispatcher.advanceNextDelay()
        assertEquals("The comparison must keep the admitted browser rotation", "session=synthetic-rotated-same-principal", withTimeout(5_000) { upgrades.receive() }.header("Cookie"))
        assertTrue(owner.isAdmitted(login))
        assertEquals("session=synthetic-rotated-same-principal", login.cookies.getCookie(login.target.toString()))
      } finally {
        monitor.cancelAndJoin()
      }
    }
    peer.exchange(owner, token = null) { request ->
      assertEquals(device, request.deviceId)
      val auth = request.params["auth"]!!.jsonObject
      assertEquals("synthetic-issued-operator", auth["token"]!!.jsonPrimitive.content)
      assertEquals("session=synthetic-rotated-same-principal", request.upgrade.getHeader("Cookie"))
      acceptAndAwaitReady(request)
    }
    owner.cancel(login)
    login = begin("session=synthetic-new-account")
    peer.exchange(owner, token = null) { request ->
      val auth = request.params["auth"]?.jsonObject
      assertNull(auth?.get("token"))
      assertNull(auth?.get("deviceToken"))
      acceptAndAwaitReady(request)
    }
  }

  @Test fun nodeAdmissionCannotActivateTheBrowserOperatorLogin() =
    peer.exchange(owner, role = "node") { request ->
      acceptAndAwaitReady(request)
      assertFalse(owner.isAdmitted(login))
      assertEquals(0, accepts.get())
    }
}

internal class BrowserAdmissionPeer(
  prefs: SecurePrefs,
) : AutoCloseable {
  val store = DeviceAuthStore(prefs)
  val requests = Channel<GatewayWireRequest>(Channel.UNLIMITED)
  val quietPings = Channel<GatewayWireRequest>(Channel.UNLIMITED)
  val connects = AtomicInteger()
  private val gateway =
    BrowserTestGateway(onHealthPing = { check(quietPings.trySend(it).isSuccess) }) {
      connects.incrementAndGet()
      check(requests.trySend(it).isSuccess)
    }
  val endpoint get() = gateway.endpoint

  fun exchange(
    owner: ReverseProxyBrowserSessions,
    role: String = "operator",
    token: String? = "synthetic-shared",
    bootstrapToken: String? = null,
    lifecycleDispatcher: CoroutineDispatcher = Dispatchers.IO,
    onEvent: (String, String?) -> Unit = { _, _ -> },
    check: suspend Exchange.(GatewayWireRequest) -> Unit,
  ) {
    val exchange = Exchange(owner, role, lifecycleDispatcher, onEvent)
    drainWithMainLooper {
      try {
        exchange.connect(token, bootstrapToken)
        exchange.check(withTimeout(5_000) { requests.receive() })
      } finally {
        exchange.session.disconnectAndJoin()
        exchange.scope.cancel()
        exchange.upgrades.close()
      }
    }
  }

  inner class Exchange(
    owner: ReverseProxyBrowserSessions,
    private val role: String,
    lifecycleDispatcher: CoroutineDispatcher,
    onEvent: (String, String?) -> Unit,
  ) {
    val upgrades = Channel<Request>(Channel.UNLIMITED)
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    val terminal = CompletableDeferred<String>()
    private val rejected = CompletableDeferred<String>()
    val credentialScope = checkNotNull(owner.authorization(endpoint)).deviceCredentialScope(endpoint.stableId)
    val session =
      GatewaySession(
        scope = scope,
        identityStore = testDeviceIdentityStore(RuntimeEnvironment.getApplication()),
        deviceAuthStore = store,
        onConnected = {
          if (role == "operator") check(owner.hasSession(gatewayProxyDestination(endpoint)))
          terminal.complete("ready")
        },
        onDisconnected = { if (it != "Connecting…") terminal.complete("disconnected") },
        onConnectFailure = { error, _ -> rejected.complete(error.code) },
        onEvent = onEvent,
        lifecycleDispatcher = lifecycleDispatcher,
        webSocketFactory = { client, request, listener ->
          client
            .newBuilder()
            .addInterceptor { chain ->
              chain.proceed(chain.request()).also { response -> upgrades.trySend(response.request) }
            }.build()
            .newWebSocket(request, listener)
        },
        ingressAuthorizationProvider = owner::authorization,
      )

    fun connect(
      token: String?,
      bootstrapToken: String?,
    ) {
      val options =
        GatewayConnectOptions(
          role = role,
          scopes = if (bootstrapToken == null) listOf("operator.read") else emptyList(),
          caps = emptyList(),
          commands = emptyList(),
          permissions = emptyMap(),
          client = GatewayClientInfo("openclaw-android-test", "Android Test", "1.0", "android", "ui", "synthetic", "android", "test"),
          userAgent = "synthetic-user-agent",
        )
      session.connect(endpoint, token, bootstrapToken, null, options, gateway.tls)
    }

    suspend fun refuse(
      request: GatewayWireRequest,
      pairing: Boolean,
    ) {
      val error =
        if (pairing) {
          ErrorShape("NOT_PAIRED", "pairing required", GatewayErrorDetails("PAIRING_REQUIRED", false, null, requestId = "synthetic-pending"))
        } else {
          ErrorShape("AUTH_UNAUTHORIZED", "synthetic refusal")
        }
      assertTrue(request.reject(error))
      assertEquals(error.code, withTimeout(5_000) { rejected.await() })
    }

    fun GatewayWireRequest.accept(methods: Set<String> = emptySet()) {
      val encodedMethods = methods.joinToString(",") { JsonPrimitive(it).toString() }
      assertTrue(reply("""{"auth":{"role":"$role","deviceToken":"synthetic-issued-operator","scopes":["operator.read"]},"features":{"methods":[$encodedMethods]},"snapshot":{}}"""))
    }

    suspend fun acceptAndAwaitReady(
      request: GatewayWireRequest,
      methods: Set<String> = emptySet(),
    ) {
      request.accept(methods)
      assertEquals("ready", withTimeout(5_000) { terminal.await() })
    }
  }

  override fun close() {
    gateway.close()
    requests.close()
    quietPings.close()
  }
}
