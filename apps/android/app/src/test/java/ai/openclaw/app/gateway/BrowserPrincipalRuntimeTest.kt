package ai.openclaw.app.gateway

import ai.openclaw.app.GatewayWireRequest
import ai.openclaw.app.GatewayWireTestServer
import ai.openclaw.app.NodeApp
import ai.openclaw.app.NodeRuntime
import ai.openclaw.app.SecurePrefs
import ai.openclaw.app.closeNodeRuntimeTestFixture
import ai.openclaw.app.drainWithMainLooper
import android.content.Context
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.job
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.selects.select
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.util.ReflectionHelpers
import java.security.KeyStore
import java.util.UUID
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], instrumentedPackages = ["ai.openclaw.app.gateway.GatewayTlsKt"], shadows = [FixtureGatewayTls::class])
class BrowserPrincipalRuntimeTest {
  private val app = RuntimeEnvironment.getApplication() as NodeApp
  private val prefs by lazy { SecurePrefs(app, app.getSharedPreferences("principal-runtime-" + UUID.randomUUID(), Context.MODE_PRIVATE)) }
  private val owner by lazy { ReverseProxyBrowserSessions(prefs, BrowserSessionLifecycleTest.Profiles()) }
  private val operatorA = CompletableDeferred<GatewayWireRequest>()
  private val operatorB = CompletableDeferred<GatewayWireRequest>()
  private val nodeA = CompletableDeferred<GatewayWireRequest>()
  private val nodeB = CompletableDeferred<GatewayWireRequest>()
  private val gateway =
    BrowserTestGateway { request ->
      val cookie = request.upgrade.getHeader("Cookie")
      val node = request.params["role"]!!.jsonPrimitive.content == "node"
      when {
        cookie == "principal=account-a" -> (if (node) nodeA else operatorA).complete(request)
        cookie != "principal=account-b" -> request.socket.close(1008, "Unexpected principal")
        node -> nodeB.complete(request)
        !operatorB.complete(request) -> request.success("operator-account-b")
      }
    }

  @After fun releaseFixtureTrust() = gateway.close()

  @Test
  fun browserReturnWithoutAnEndpointConnectsToTheOriginalHttpsMount() =
    withLogin("/team%20space") { runtime, login ->
      assertNull(prefs.gatewayRegistry.activeEntry())
      runtime.resumeBrowserConnection(login.endpoint) { owner.isCurrent(login) }
      val operator = withTimeout(10_000) { operatorA.await() }
      assertEquals(login.target, operator.upgrade.requestUrl)
      assertEquals("/team%20space", operator.upgrade.path)
      assertFalse(login.admission.isCompleted)
      operator.success("operator-account-a")
      assertTrue(withTimeout(10_000) { login.admission.await() })
    }

  @Test fun oldNodeResponseBeforeNewOperatorCannotSaveOrReconnectWithOldAuthority() = scenario(false)

  @Test fun oldNodeResponseAfterNewOperatorCannotSaveOrReconnectWithOldAuthority() = scenario(true)

  @Test fun alreadyIssuedNodeGrantCannotConsumeFreshEventsAfterAccountReplacement() = scenario(true, nodeAlreadyAdmitted = true)

  private fun scenario(
    releaseAfterOperator: Boolean,
    nodeAlreadyAdmitted: Boolean = false,
  ) {
    app
      .getSharedPreferences("openclaw.node", Context.MODE_PRIVATE)
      .edit()
      .clear()
      .commit()
    withLogin("/") { runtime, login ->
      val startup =
        ReflectionHelpers
          .getField<CoroutineScope>(runtime, "scope")
          .coroutineContext.job.children
          .toList()
      startup.forEach { it.cancel() }
      startup.joinAll()
      val endpoint = login.endpoint
      val operation = checkNotNull(runtime.beginGatewayConnectionOperation { true })
      assertTrue(runtime.configureGatewayAndConnect(endpoint, NodeRuntime.GatewayConnectAuth("synthetic-shared", null, null), operation, false, clearComposer = {}) {})
      val oldNode = withTimeout(10_000) { nodeA.await() }
      val oldOperator = withTimeout(10_000) { operatorA.await() }
      if (nodeAlreadyAdmitted) {
        oldNode.success("node-account-a")
        withTimeout(10_000) { runtime.nodeConnected.first { it } }
      }
      login.cookies.setCookie(login.target.toString(), "principal=account-b")
      if (!releaseAfterOperator) oldNode.success("node-account-a")
      oldOperator.socket.close(1001, "synthetic operator reconnect")
      val newOperator = withTimeout(10_000) { operatorB.await() }
      newOperator.success("operator-account-b")
      withTimeout(10_000) {
        login.admission.await()
        runtime.gatewayConnectionDisplay.first { it.isConnected }
      }
      assertTrue(owner.isAdmitted(login))
      if (nodeAlreadyAdmitted) {
        oldNode.socket.send("""{"type":"event","event":"tick","payload":{}}""")
        withTimeout(10_000) { oldNode.closed.await() }
      } else {
        if (releaseAfterOperator) oldNode.success("node-account-a")
        withTimeout(10_000) {
          val ready = async(start = CoroutineStart.UNDISPATCHED) { runtime.nodeConnected.first { it } }
          select<Unit> {
            ready.onAwait { fail("An old-account node response must retire, never gain the new operator authority") }
            oldNode.closed.onAwait { ready.cancel() }
          }
        }
      }
      runtime.refreshGatewayConnection()
      val newNode = withTimeout(10_000) { nodeB.await() }
      assertEquals(oldNode.deviceId, newNode.deviceId)
      assertNull(newNode.params["auth"]?.jsonObject?.get("deviceToken"))
      assertFalse(newNode.params["auth"].toString().contains("node-account-a"))
      val scope = checkNotNull(owner.authorization(endpoint)).deviceCredentialScope(endpoint.stableId)
      assertNull(DeviceAuthStore(prefs).loadToken(scope, oldNode.deviceId, "node"))
      newNode.success("node-account-b")
      withTimeout(10_000) { runtime.nodeConnected.first { it } }
      assertEquals("node-account-b", DeviceAuthStore(prefs).loadToken(scope, oldNode.deviceId, "node"))
    }
  }

  private fun withLogin(
    path: String,
    test: suspend (NodeRuntime, ReverseProxyBrowserSessions.Attempt) -> Unit,
  ) {
    val target = gatewayProxyDestination(gateway.endpoint.copy(contextPath = path))
    val login = owner.begin(target)
    prefs.saveGatewayTlsFingerprint(login.endpoint.stableId, gateway.tls.expectedFingerprint!!)
    login.cookies.setCookie(target.toString(), "principal=account-a")
    val runtime = NodeRuntime.forGatewayAuthReset(app, prefs, owner)
    try {
      drainWithMainLooper { test(runtime, login) }
    } finally {
      owner.cancel(login)
      closeNodeRuntimeTestFixture(runtime)
    }
  }

  private fun GatewayWireRequest.success(token: String) {
    val role = params["role"]!!.jsonPrimitive.content
    val scopes = params["scopes"]?.toString() ?: "[]"
    reply("""{"auth":{"role":"$role","deviceToken":"$token","scopes":$scopes},"features":{"methods":["agents.list"]},"snapshot":{"sessionDefaults":{"mainSessionKey":"main"}}}""")
  }
}

internal val GatewayWireRequest.deviceId: String get() = params["device"]!!.jsonObject["id"]!!.jsonPrimitive.content

internal class BrowserTestGateway(
  private val onHealthPing: ((GatewayWireRequest) -> Unit)? = null,
  onConnect: (GatewayWireRequest) -> Unit,
) : AutoCloseable {
  private val server: GatewayWireTestServer
  val endpoint get() = server.endpoint
  val tls: GatewayTlsParams

  init {
    val fixture = gatewayTlsTestFixture()
    val roots =
      KeyStore.getInstance(KeyStore.getDefaultType()).apply {
        load(null, null)
        setCertificateEntry("localhost", fixture.leaf)
      }
    val trust = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply { init(roots) }
    FixtureGatewayTls.defaultTrust = trust.trustManagers.filterIsInstance<X509TrustManager>().single()
    tls = GatewayTlsParams(expectedFingerprint = fixture.fingerprint)
    server =
      GatewayWireTestServer(tls = fixture.socketFactory) { request ->
        {
          when (request.method) {
            "connect" -> onConnect(request)
            "health.ping" -> onHealthPing?.invoke(request) ?: request.reply("{}")
            "agents.list" -> request.reply("""{"agents":[{"id":"main","name":"Synthetic"}],"defaultId":"main"}""")
            else -> request.reply("{}")
          }
        }
      }
  }

  override fun close() {
    try {
      runBlocking { server.close() }
    } finally {
      FixtureGatewayTls.defaultTrust = null
    }
  }
}
