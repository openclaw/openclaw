package ai.openclaw.app.gateway

import ai.openclaw.app.SecurePrefs
import android.content.Context
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.OkHttpClient
import okhttp3.Protocol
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
import okio.Buffer
import okio.ByteString
import org.bouncycastle.asn1.ASN1Integer
import org.bouncycastle.asn1.DERBitString
import org.bouncycastle.asn1.DERNull
import org.bouncycastle.asn1.pkcs.PKCSObjectIdentifiers
import org.bouncycastle.asn1.x500.X500Name
import org.bouncycastle.asn1.x509.AlgorithmIdentifier
import org.bouncycastle.asn1.x509.BasicConstraints
import org.bouncycastle.asn1.x509.Certificate
import org.bouncycastle.asn1.x509.Extension
import org.bouncycastle.asn1.x509.ExtensionsGenerator
import org.bouncycastle.asn1.x509.GeneralName
import org.bouncycastle.asn1.x509.GeneralNames
import org.bouncycastle.asn1.x509.SubjectPublicKeyInfo
import org.bouncycastle.asn1.x509.Time
import org.bouncycastle.asn1.x509.V3TBSCertificateGenerator
import org.bouncycastle.asn1.x509.Validity
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import java.io.IOException
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.MessageDigest
import java.security.Signature
import java.security.cert.CertificateFactory
import java.util.Date
import java.util.UUID
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocketFactory
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager

private const val TEST_TIMEOUT_MS = 8_000L
private const val CONNECT_CHALLENGE_FRAME =
  """{"type":"event","event":"connect.challenge","payload":{"nonce":"android-test-nonce","ts":1700000000123}}"""

/** Substitute only CA discovery; the real builder enforces pins, chain trust, and hostnames. */
@Implements(className = "ai.openclaw.app.gateway.GatewayTlsKt", isInAndroidSdk = false)
class FixtureGatewayTls {
  companion object {
    var defaultTrust: X509TrustManager? = null

    @JvmStatic
    @Implementation
    fun buildGatewayTlsConfig(params: GatewayTlsParams?): GatewayTlsConfig? = params?.let { buildGatewayTlsConfig(it, requireNotNull(defaultTrust)) }
  }
}

private class NoopDeviceAuthStore : DeviceAuthTokenStore {
  override fun loadEntry(
    gatewayId: String,
    deviceId: String,
    role: String,
  ): DeviceAuthEntry? = null

  override fun saveToken(
    gatewayId: String,
    deviceId: String,
    role: String,
    token: String,
    scopes: List<String>,
    replacesStoredToken: String?,
  ) = true

  override fun clearToken(
    gatewayId: String,
    deviceId: String,
    role: String,
    onlyIfToken: String?,
  ) = Unit
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class GatewaySessionCustomHeadersTest {
  @Test
  @Config(instrumentedPackages = ["ai.openclaw.app.gateway.GatewayTlsKt"], shadows = [FixtureGatewayTls::class])
  fun browserLoginRequiresPlatformTrustAndHostnameEvenWhenThePinMatches() =
    runBlocking {
      val trusted = selfSignedGatewayTls()
      for (scenario in listOf("untrusted", "wrong-host", "wrong-pin", "trusted")) {
        val served =
          when (scenario) {
            "untrusted" -> selfSignedGatewayTls()
            "wrong-host" -> selfSignedGatewayTls("127.0.0.2")
            else -> trusted
          }
        FixtureGatewayTls.defaultTrust = if (scenario == "wrong-host") served.third else trusted.third
        val server = startCapturingGatewayServer(tls = served.first) {}
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val outcome = CompletableDeferred<Boolean>()
        val captured = CompletableDeferred<OkHttpClient>()
        val rotations = mutableListOf<String>()
        val endpoint = GatewayEndpoint.manual("127.0.0.1", server.port, true)
        val grant =
          BrowserSessionAuthorization(
            origin = gatewayProxyDestination(endpoint),
            cookies = { if (it.encodedPath == "/") "session=synthetic" else "path=" + it.encodedPath.removePrefix("/") },
            isCurrent = { true },
            receiveCookies = { _, cookies -> rotations.addAll(cookies) },
          )
        val session =
          ingressSession(
            scope,
            grant,
            onFailure = { _, _ -> outcome.complete(false) },
            onConnected = { outcome.complete(true) },
            onDisconnected = { if (it.startsWith("Gateway error:")) outcome.complete(false) },
            socketFactory = { client, request, listener ->
              captured.complete(client)
              client.newWebSocket(request, listener)
            },
          )
        try {
          val pin = if (scenario == "wrong-pin") "00".repeat(32) else served.second
          connectIngressSession(session, endpoint = endpoint, tls = GatewayTlsParams(pin))
          assertEquals(scenario, scenario == "trusted", withTimeout(TEST_TIMEOUT_MS) { outcome.await() })
          if (scenario == "trusted") {
            assertEquals("session=synthetic", server.takeRequest().getHeader("Cookie"))
            val client = captured.await()
            val responses = QueueDispatcher()
            server.dispatcher = responses
            for (path in listOf("first", "second")) {
              responses.enqueueResponse(MockResponse().setBody("ok").addHeader("Set-Cookie", "session=$path; Path=/; HttpOnly"))
              val url = gatewayProxyDestination(endpoint).resolve("/$path")!!
              client.newCall(Request.Builder().url(url).build()).execute().use { assertEquals(200, it.code) }
              assertEquals("path=$path", server.takeRequest(TEST_TIMEOUT_MS, TimeUnit.MILLISECONDS)?.getHeader("Cookie"))
            }
            assertEquals(listOf("session=first; Path=/; HttpOnly", "session=second; Path=/; HttpOnly"), rotations)
          } else {
            assertEquals(scenario, 0, server.requestCount)
          }
        } finally {
          session.disconnectAndJoin()
          scope.cancel()
          server.shutdown()
          FixtureGatewayTls.defaultTrust = null
        }
      }
    }

  @Test
  @Config(instrumentedPackages = ["ai.openclaw.app.gateway.GatewayTlsKt"], shadows = [FixtureGatewayTls::class])
  fun basicProxyKeepsGatewayAuthSeparateAndEnforcesTlsAndRedirectBoundaries() =
    runBlocking {
      val trusted = selfSignedGatewayTls()
      val wrongHost = selfSignedGatewayTls("127.0.0.2")
      val untrusted = selfSignedGatewayTls()
      val foreign = MockWebServer().apply { start() }
      try {
        for ((scenario, expected) in listOf(
          "ok" to null,
          "missing" to "PROXY_AUTH_REQUIRED",
          "password" to "PROXY_AUTH_REQUIRED",
          "forbidden" to "HTTP_UPGRADE_REJECTED",
          "redirect" to "PROXY_REDIRECT",
          "foreign" to "PROXY_REDIRECT",
          "host" to "PROXY_TLS_FAILURE",
          "ca" to "PROXY_TLS_FAILURE",
          "pin" to "PROXY_TLS_FAILURE",
        )) {
          val served =
            when (scenario) {
              "host" -> wrongHost
              "ca" -> untrusted
              else -> trusted
            }
          FixtureGatewayTls.defaultTrust = if (scenario == "host") wrongHost.third else trusted.third
          val connect = AtomicReference<JsonObject>()
          val server = startCapturingGatewayServer(tls = served.first, onConnect = connect::set) {}
          val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
          val outcome = CompletableDeferred<Pair<ErrorShape?, Boolean>>()
          val endpoint = GatewayEndpoint.manual("127.0.0.1", server.port, true)
          val grant = if (scenario == "missing") null else GatewayBasicProxyAuthorization(endpoint, GatewayProxyCredentials("alice", "secret"), isCurrent = { true })
          val session =
            ingressSession(
              scope,
              grant,
              onFailure = { error, paused -> outcome.complete(error to paused) },
              onConnected = { outcome.complete(null to false) },
              socketFactory = { client, request, listener -> client.newWebSocket(request, listener) },
            )
          try {
            val response =
              when (scenario) {
                "missing", "password" -> MockResponse().setResponseCode(401).setHeader("WWW-Authenticate", "Basic realm=\"proxy\"")
                "forbidden" -> MockResponse().setResponseCode(403)
                "redirect" -> MockResponse().setResponseCode(302).setHeader("Location", server.url("/other"))
                "foreign" -> MockResponse().setResponseCode(302).setHeader("Location", foreign.url("/must-not-load"))
                else -> null
              }
            if (response != null) server.dispatcher = QueueDispatcher().apply { enqueueResponse(response) }
            val pin =
              when (scenario) {
                "host", "ca" -> served.second
                "pin" -> "00".repeat(32)
                else -> null
              }
            connectIngressSession(session, endpoint = endpoint, tls = GatewayTlsParams(pin, requireSystemTrust = true))
            val (error, paused) = withTimeout(TEST_TIMEOUT_MS) { outcome.await() }
            assertEquals(scenario, expected, error?.code)
            assertEquals(scenario, expected != null, paused)
            if (expected == "PROXY_TLS_FAILURE") {
              assertEquals("Could not verify this destination’s secure connection. Check its certificate and address.", error?.message)
              assertEquals(0, server.requestCount)
            } else {
              assertEquals("Basic YWxpY2U6c2VjcmV0".takeUnless { scenario == "missing" }, server.takeRequest().getHeader("Authorization"))
              assertEquals(1, server.requestCount)
            }
            if (scenario == "ok") {
              val params = connect.get().getValue("params").jsonObject
              val auth = params.getValue("auth").jsonObject
              assertEquals("gateway-token", auth.getValue("token").jsonPrimitive.content)
              assertEquals("node", params.getValue("role").jsonPrimitive.content)
              val basePath = requireNotNull(resolveGatewayMediaBasePath(JsonObject(emptyMap()), server.url("/").toString()))
              val image = byteArrayOf(1, 2, 3, 4)
              server.dispatcher =
                QueueDispatcher().apply {
                  enqueueResponse(MockResponse().setResponseCode(401))
                  enqueueResponse(MockResponse().setHeader("Content-Type", "image/png").setBody(Buffer().write(image)))
                }
              assertNull(session.loadInboundImage(endpoint.stableId, basePath, "main", null, "media://inbound/rejected.png"))
              assertEquals("Basic YWxpY2U6c2VjcmV0", server.takeRequest().getHeader("Authorization"))
              assertEquals("A rejected image must not retry with Gateway Bearer", 2, server.requestCount)
              assertArrayEquals(image, session.loadInboundImage(endpoint.stableId, basePath, "main", null, "media://inbound/allowed.png")?.bytes)
              assertEquals("Basic YWxpY2U6c2VjcmV0", server.takeRequest().getHeader("Authorization"))
              assertEquals(3, server.requestCount)
            }
            assertEquals(0, foreign.requestCount)
          } finally {
            session.disconnectAndJoin()
            scope.cancel()
            server.shutdown()
          }
        }
      } finally {
        FixtureGatewayTls.defaultTrust = null
        foreign.shutdown()
      }
    }

  @Test
  @Config(instrumentedPackages = ["ai.openclaw.app.gateway.GatewayTlsKt"], shadows = [FixtureGatewayTls::class])
  fun basicProxyGatewayUnavailableKeepsAutomaticReconnect() =
    runBlocking {
      val tls = selfSignedGatewayTls()
      FixtureGatewayTls.defaultTrust = tls.third
      val server = startCapturingGatewayServer(tls = tls.first) {}
      val gateway = server.dispatcher
      val unavailable = AtomicBoolean(true)
      server.dispatcher =
        object : Dispatcher() {
          override fun dispatch(request: RecordedRequest): MockResponse = if (unavailable.getAndSet(false)) MockResponse().setResponseCode(502) else gateway.dispatch(request)
        }
      val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
      val failures = ConcurrentLinkedQueue<Pair<String, Boolean>>()
      val connected = CompletableDeferred<Unit>()
      val endpoint = GatewayEndpoint.manual("127.0.0.1", server.port, true)
      val session =
        ingressSession(
          scope,
          GatewayBasicProxyAuthorization(endpoint, GatewayProxyCredentials("alice", "secret"), isCurrent = { true }),
          onFailure = { error, paused -> failures.add(error.code to paused) },
          onConnected = { connected.complete(Unit) },
          socketFactory = { client, request, listener -> client.newWebSocket(request, listener) },
        )
      try {
        connectIngressSession(session, endpoint = endpoint, tls = GatewayTlsParams(null, requireSystemTrust = true))
        withTimeout(TEST_TIMEOUT_MS) { connected.await() }
        assertEquals(listOf("NETWORK_UNREACHABLE" to false), failures.toList())
        assertEquals(2, server.requestCount)
        repeat(2) { assertEquals("Basic YWxpY2U6c2VjcmV0", server.takeRequest().getHeader("Authorization")) }
      } finally {
        session.disconnectAndJoin()
        scope.cancel()
        server.shutdown()
        FixtureGatewayTls.defaultTrust = null
      }
    }

  @Test
  fun inboundPhotosUseReadAuthContextPathAndCurrentConnection() =
    runBlocking {
      assertInboundPhotos(contextPath = "/socket", basePath = "/ui")
    }

  @Test
  fun inboundPhotosPreserveNativeProxyMountsWithoutDuplicatingExplicitUiPaths() =
    runBlocking {
      for ((contextPath, basePath, encodedPath) in listOf(
        Triple("/openclaw", "", "/openclaw"),
        Triple("/tenant%20mount", "", "/tenant%20mount"),
        Triple("/openclaw", "/openclaw", "/openclaw"),
        Triple("/socket", "/team space", "/team%20space"),
        Triple("/socket", "/知识", "/%E7%9F%A5%E8%AF%86"),
        Triple("/socket", "/team%20space", "/team%20space"),
      )) {
        assertInboundPhotos(contextPath, basePath, expectedBasePath = encodedPath)
      }
    }

  @Test
  fun inboundPhotosPreserveTlsProxyAuthorizationAndCanFallBackToGatewayCredentials() =
    runBlocking {
      for (proxyAcceptsRead in listOf(true, false)) {
        assertInboundPhotos(contextPath = "/socket", basePath = "/ui", proxyAcceptsRead = proxyAcceptsRead)
      }
    }

  @Test
  fun embedPlaybackNeedsAPolicyTheOperatorCanSee() {
    fun config(mode: String?) = Json.parseToJsonElement(if (mode == null) "{}" else """{"gateway":{"controlUi":{"embedSandbox":"$mode"}}}""").jsonObject

    assertTrue(resolveGatewayAllowsEmbedScripts(config(null), adminView = true))
    assertFalse(resolveGatewayAllowsEmbedScripts(config("strict"), adminView = true))
    assertFalse(resolveGatewayAllowsEmbedScripts(config(null), adminView = false))
  }

  @Test
  fun inboundPhotosUseSeparateGatewayCredentialsWhenTheAcceptedHelloAdvertisesThem() =
    runBlocking {
      assertInboundPhotos(contextPath = "/socket", basePath = "/ui", proxyAcceptsRead = false, dualAuth = true)
    }

  private suspend fun assertInboundPhotos(
    contextPath: String,
    basePath: String,
    proxyAcceptsRead: Boolean? = null,
    expectedBasePath: String = basePath.ifEmpty { contextPath },
    dualAuth: Boolean = false,
  ) = coroutineScope {
    val connected = CompletableDeferred<Unit>()
    val slowStarted = CompletableDeferred<Unit>()
    val releaseSlow = java.util.concurrent.CountDownLatch(1)
    val photoRequests = ConcurrentLinkedQueue<RecordedRequest>()
    val imageBytes = byteArrayOf(1, 2, 3, 4)
    val tls = if (proxyAcceptsRead != null) gatewayTlsTestFixture() else null
    val proxyAuthorization = "Basic c3ludGhldGljOnByb3h5"
    val expectedAuthorization =
      if (dualAuth) {
        listOf(proxyAuthorization, proxyAuthorization)
      } else if (proxyAcceptsRead == true) {
        listOf(proxyAuthorization)
      } else {
        listOfNotNull(proxyAuthorization.takeIf { tls != null }) + listOf("Bearer issued-device-token", "Bearer shared-token")
      }
    val trap = MockWebServer().apply { start() }
    val server =
      MockWebServer().apply {
        tls?.let { useHttps(it.socketFactory, false) }
        dispatcher =
          object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
              if (request.path == contextPath) {
                if (tls != null && request.getHeader("Authorization") != proxyAuthorization) return MockResponse().setResponseCode(401)
                return MockResponse().withWebSocketUpgrade(
                  object : WebSocketListener() {
                    override fun onOpen(
                      webSocket: WebSocket,
                      response: Response,
                    ) {
                      webSocket.send(CONNECT_CHALLENGE_FRAME)
                    }

                    override fun onMessage(
                      webSocket: WebSocket,
                      text: String,
                    ) {
                      val frame = Json.parseToJsonElement(text).jsonObject
                      if (frame["method"]?.jsonPrimitive?.content == "connect") {
                        val id = frame.getValue("id").jsonPrimitive.content
                        val features = if (dualAuth) """"features":{"capabilities":["gateway-http-authorization-v1"]},""" else ""
                        webSocket.send("""{"type":"res","id":"$id","ok":true,"payload":{$features"auth":{"deviceToken":"issued-device-token","role":"operator","scopes":["operator.read"]}}}""")
                      }
                    }
                  },
                )
              }
              photoRequests.add(request)
              if (request.requestUrl?.encodedPath != "$expectedBasePath/__openclaw__/assistant-media") return MockResponse().setResponseCode(404)
              val authorization = request.getHeader("Authorization")
              if (dualAuth && (authorization != proxyAuthorization || request.getHeader("X-OpenClaw-Gateway-Authorization") != "Bearer shared-token")) return MockResponse().setResponseCode(401)
              if (proxyAcceptsRead == true && authorization != proxyAuthorization) return MockResponse().setResponseCode(401)
              if (!dualAuth && proxyAcceptsRead != true && authorization != "Bearer shared-token") return MockResponse().setResponseCode(401)
              return when (request.requestUrl?.queryParameter("source")) {
                "media://inbound/redirect.png" -> {
                  MockResponse().setResponseCode(302).setHeader("Location", trap.url("/must-not-load"))
                }

                "media://inbound/slow.png" -> {
                  slowStarted.complete(Unit)
                  releaseSlow.await(8, java.util.concurrent.TimeUnit.SECONDS)
                  MockResponse().setHeader("Content-Type", "image/png").setBody(Buffer().write(imageBytes))
                }

                else -> {
                  MockResponse().setHeader("Content-Type", "image/png").setBody(Buffer().write(imageBytes))
                }
              }
            }
          }
        start()
      }
    val sessionScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    val endpoint = GatewayEndpoint.manual("127.0.0.1", server.port, tlsEnabled = tls != null, contextPath = contextPath)
    val session =
      GatewaySession(
        scope = sessionScope,
        identityStore = testDeviceIdentityStore(RuntimeEnvironment.getApplication()),
        deviceAuthStore = NoopDeviceAuthStore(),
        onConnected = { connected.complete(Unit) },
        onDisconnected = {},
        onEvent = { _, _ -> },
        customHeadersProvider = {
          check(tls != null) { "Cleartext photo reads must not access proxy credentials" }
          mapOf("authorization" to proxyAuthorization, "X-Proxy-Route" to "photo-proof")
        },
      )
    val mediaBasePath =
      resolveGatewayMediaBasePath(
        Json.parseToJsonElement("""{"gateway":{"controlUi":{"basePath":"$basePath"}}}""").jsonObject,
        server.url(contextPath).toString(),
      )
    try {
      session.connect(
        endpoint = endpoint,
        token = "shared-token",
        bootstrapToken = "never-http-bootstrap",
        password = null,
        tls = tls?.let { GatewayTlsParams(expectedFingerprint = it.fingerprint) },
        options =
          GatewayConnectOptions(
            role = "operator",
            scopes = listOf("operator.read"),
            caps = emptyList(),
            commands = emptyList(),
            permissions = emptyMap(),
            client = GatewayClientInfo("openclaw-android-test", "Android Test", "1.0.0-test", "android", "ui", "photo-test", "android", "test"),
          ),
      )
      withTimeout(TEST_TIMEOUT_MS) { connected.await() }

      suspend fun load(name: String) = session.loadInboundImage(endpoint.stableId, mediaBasePath, "main", null, "media://inbound/$name")
      assertArrayEquals(imageBytes, load("photo.png")?.bytes)
      assertEquals(expectedAuthorization, photoRequests.map { it.getHeader("Authorization") })
      if (dualAuth) assertEquals(listOf("Bearer issued-device-token", "Bearer shared-token"), photoRequests.map { it.getHeader("X-OpenClaw-Gateway-Authorization") })
      assertTrue(photoRequests.all { it.requestUrl?.encodedPath == "$expectedBasePath/__openclaw__/assistant-media" })
      if (tls != null) assertTrue(photoRequests.all { it.getHeader("X-Proxy-Route") == "photo-proof" })
      assertNull(load("redirect.png"))
      assertEquals(0, trap.requestCount)
      val stale = async { load("slow.png") }
      withTimeout(TEST_TIMEOUT_MS) { slowStarted.await() }
      session.disconnect()
      releaseSlow.countDown()
      assertNull(withTimeout(TEST_TIMEOUT_MS) { stale.await() })
      assertNull(load("photo.png"))
    } finally {
      releaseSlow.countDown()
      session.disconnect()
      sessionScope.cancel()
      server.shutdown()
      trap.shutdown()
    }
  }

  @Test
  fun canonicalInboundPhotoUsesAuthenticatedAssistantMediaRouteAndImageBounds() =
    runBlocking {
      val connected = CompletableDeferred<Unit>()
      val requests = ConcurrentLinkedQueue<RecordedRequest>()
      val retiringRequest = CompletableDeferred<Unit>()
      val releaseRetiringRequest = CountDownLatch(1)
      val imageBytes = byteArrayOf(5, 6, 7, 8)
      val trap = MockWebServer().apply { start() }
      val server =
        MockWebServer().apply {
          dispatcher =
            object : Dispatcher() {
              override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.path == "/socket") {
                  return MockResponse().withWebSocketUpgrade(
                    object : WebSocketListener() {
                      override fun onOpen(
                        webSocket: WebSocket,
                        response: Response,
                      ) {
                        webSocket.send(CONNECT_CHALLENGE_FRAME)
                      }

                      override fun onMessage(
                        webSocket: WebSocket,
                        text: String,
                      ) {
                        val frame = Json.parseToJsonElement(text).jsonObject
                        if (frame["method"]?.jsonPrimitive?.content == "connect") {
                          val id = frame.getValue("id").jsonPrimitive.content
                          webSocket.send("""{"type":"res","id":"$id","ok":true,"payload":{"auth":{"deviceToken":"issued-device-token","role":"operator","scopes":["operator.read"]}}}""")
                        }
                      }
                    },
                  )
                }
                requests.add(request)
                if (request.requestUrl?.queryParameter("source") == "media://inbound/retired.jpg") {
                  retiringRequest.complete(Unit)
                  check(releaseRetiringRequest.await(TEST_TIMEOUT_MS, TimeUnit.MILLISECONDS))
                  return MockResponse().setResponseCode(401)
                }
                val accepted = if (request.requestUrl?.queryParameter("source") == "media://inbound/export.csv") "shared-token" else "issued-device-token"
                if (request.getHeader("Authorization") != "Bearer $accepted") return MockResponse().setResponseCode(401)
                return when (request.requestUrl?.queryParameter("source")) {
                  "media://inbound/large.jpg" -> MockResponse().setHeader("Content-Type", "image/jpeg").setChunkedBody(Buffer().write(ByteArray(12 * 1024 * 1024 + 1)), 65_536)
                  "media://inbound/export.csv" -> MockResponse().setHeader("Content-Type", "text/csv; charset=utf-8").setChunkedBody(Buffer().write(ByteArray(12 * 1024 * 1024 + 1)), 65_536)
                  "media://inbound/expired.csv" -> MockResponse().setResponseCode(404)
                  "media://inbound/refused.csv" -> MockResponse().setResponseCode(403)
                  "media://inbound/broken.csv" -> MockResponse().setHeader("Content-Type", "text/csv").setBody("a,b,c").setSocketPolicy(SocketPolicy.DISCONNECT_DURING_RESPONSE_BODY)
                  "media://inbound/redirect.jpg" -> MockResponse().setResponseCode(302).setHeader("Location", trap.url("/must-not-load"))
                  else -> MockResponse().setHeader("Content-Type", "image/jpeg").setBody(Buffer().write(imageBytes))
                }
              }
            }
          start()
        }
      val sessionScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
      val endpoint = GatewayEndpoint.manual("127.0.0.1", server.port, tlsEnabled = false, contextPath = "/socket")
      val session =
        GatewaySession(
          scope = sessionScope,
          identityStore = testDeviceIdentityStore(RuntimeEnvironment.getApplication()),
          deviceAuthStore = NoopDeviceAuthStore(),
          onConnected = { connected.complete(Unit) },
          onDisconnected = {},
          onEvent = { _, _ -> },
          customHeadersProvider = { error("Cleartext transport must not read custom headers") },
        )
      try {
        session.connect(
          endpoint = endpoint,
          token = "shared-token",
          bootstrapToken = null,
          password = null,
          tls = null,
          options =
            GatewayConnectOptions(
              role = "operator",
              scopes = listOf("operator.read"),
              caps = emptyList(),
              commands = emptyList(),
              permissions = emptyMap(),
              client = GatewayClientInfo("openclaw-android-test", "Android Test", "1.0.0-test", "android", "ui", "sent-image-test", "android", "test"),
            ),
        )
        withTimeout(TEST_TIMEOUT_MS) { connected.await() }

        val source = "media://inbound/photo---af3c4068.jpg"
        val loaded = session.loadInboundImage(endpoint.stableId, null, "agent:main:node-1", "main", source)
        assertArrayEquals(imageBytes, loaded?.bytes)
        assertEquals("image/jpeg", loaded?.mimeType)
        val request = requests.single()
        assertEquals("/socket/__openclaw__/assistant-media", request.requestUrl?.encodedPath)
        assertEquals(source, request.requestUrl?.queryParameter("source"))
        assertEquals("agent:main:node-1", request.requestUrl?.queryParameter("sessionKey"))
        assertEquals("main", request.requestUrl?.queryParameter("agentId"))
        assertEquals("image/*", request.getHeader("Accept"))
        assertArrayEquals(imageBytes, session.loadInboundImage(endpoint.stableId, "/ui", "main", null, source)?.bytes)
        assertEquals("/ui/__openclaw__/assistant-media", requests.last().requestUrl?.encodedPath)
        assertNull(session.loadInboundImage(endpoint.stableId, null, "main", null, "media://inbound/large.jpg"))
        assertNull(session.loadInboundImage(endpoint.stableId, null, "main", null, "media://inbound/redirect.jpg"))
        assertNull("A picture must not load a document", session.loadInboundImage(endpoint.stableId, null, "main", null, "media://inbound/export.csv"))

        requests.clear()
        val file = checkNotNull(session.openInboundFile(endpoint.stableId, null, "main", null, "media://inbound/export.csv"))
        val written = java.io.ByteArrayOutputStream()
        val download = file.copyTo({ written }, GatewayMediaKind.MAXIMUM_DOWNLOAD_BYTES) { _, _ -> }
        assertEquals("text/csv", download.mimeType)
        assertEquals("Documents are not held to the picture size limit", 12 * 1024 * 1024 + 1, written.size())
        assertEquals("A refused credential must be followed by the next one", listOf("Bearer issued-device-token", "Bearer shared-token"), requests.map { it.getHeader("Authorization") })
        assertEquals("*/*", requests.last().getHeader("Accept"))

        suspend fun failure(name: String): Throwable? {
          val media = checkNotNull(session.openInboundFile(endpoint.stableId, null, "main", null, "media://inbound/$name"))
          return runCatching { media.copyTo({ java.io.ByteArrayOutputStream() }, GatewayMediaKind.MAXIMUM_DOWNLOAD_BYTES) { _, _ -> } }.exceptionOrNull()
        }
        for ((name, code) in mapOf("redirect.jpg" to 302, "expired.csv" to 404, "refused.csv" to 401)) {
          assertEquals(code, (failure(name) as GatewayMediaHttpFailure).statusCode)
        }
        assertTrue("A broken transfer is a network failure, not a missing file", failure("broken.csv").let { it is java.io.IOException && it !is GatewayMediaHttpFailure })
        assertNull(session.openInboundFile(endpoint.stableId, null, "main", null, "media://inbound/.."))
        assertNull(session.openInboundFile("wrong-endpoint", null, "main", null, "media://inbound/export.csv"))
        assertEquals(0, trap.requestCount)
        val before = requests.size
        assertNull(session.loadInboundImage(endpoint.stableId, null, "main", null, "media://inbound/.."))
        assertNull(session.loadInboundImage("wrong-endpoint", null, "main", null, source))
        assertEquals(before, requests.size)

        val retiredFile = checkNotNull(session.openInboundFile(endpoint.stableId, null, "main", null, source))
        val pendingImage =
          async(Dispatchers.IO) {
            runCatching { session.loadInboundImage(endpoint.stableId, null, "main", null, "media://inbound/retired.jpg") }.getOrNull()
          }
        withTimeout(TEST_TIMEOUT_MS) { retiringRequest.await() }
        session.disconnect()
        releaseRetiringRequest.countDown()
        assertNull(withTimeout(TEST_TIMEOUT_MS) { pendingImage.await() })
        assertTrue(runCatching { retiredFile.copyTo({ java.io.ByteArrayOutputStream() }, 1_024L) { _, _ -> } }.isFailure)
        assertEquals("A retired connection must not try the next read credential", before + 1, requests.size)
      } finally {
        releaseRetiringRequest.countDown()
        session.disconnect()
        sessionScope.cancel()
        server.shutdown()
        trap.shutdown()
      }
    }

  @Test
  fun managedMediaDownload_usesArtifactTicketWithoutGatewayBearer() = runBlocking { assertManagedMediaDownload(contextPath = "") }

  @Test
  fun managedMediaDownload_preservesGatewayContextPathForEveryMediaType() =
    runBlocking {
      for (contextPath in listOf("/tenant/gw", "/tenant%2Fgw", "/tenant%20gw", "//tenant/gw")) {
        assertManagedMediaDownload(contextPath)
      }
    }

  private suspend fun assertManagedMediaDownload(contextPath: String) =
    coroutineScope {
      val app = RuntimeEnvironment.getApplication()
      val json = Json { ignoreUnknownKeys = true }
      val connected = CompletableDeferred<Unit>()
      val imageRequest = CompletableDeferred<RecordedRequest>()
      val imageBytes = byteArrayOf(1, 2, 3, 4)
      val attachmentId = "11111111-1111-4111-8111-111111111111"
      val artifactId = "artifact_managed_image_$attachmentId"
      val imagePath = "/api/chat/media/outgoing/main/$attachmentId/full?mediaTicket=ticket"
      val videoAttachmentId = "22222222-2222-4222-8222-222222222222"
      val videoArtifactId = "artifact_managed_media_$videoAttachmentId"
      val videoPath = "/api/chat/media/outgoing/main/$videoAttachmentId/full?mediaTicket=video-ticket"
      val videoBytes = byteArrayOf(9, 10, 11, 12)
      val audioAttachmentId = "33333333-3333-4333-8333-333333333333"
      val audioArtifactId = "artifact_managed_media_$audioAttachmentId"
      val audioPath = "/api/chat/media/outgoing/main/$audioAttachmentId/full?mediaTicket=audio-ticket"
      val audioPlaybackPath = "$audioPath&playback=1"
      val audioBytes = byteArrayOf(5, 6, 7, 8)
      val fileArtifactId = "artifact_managed_media_44444444-4444-4444-8444-444444444444"
      val filePath = "/api/chat/media/outgoing/main/44444444-4444-4444-8444-444444444444/full?mediaTicket=file-ticket"
      val fileBytes = "%PDF-1.7\nsynthetic document\n%%EOF".toByteArray()
      val csvBytes = "name,value\nexample,42\n".toByteArray()
      val csvData =
        java.util.Base64
          .getEncoder()
          .encodeToString(csvBytes)
      val artifactRequests = ConcurrentLinkedQueue<kotlinx.serialization.json.JsonObject>()
      val audioRequestCount = AtomicInteger()
      val mediaRequests = ConcurrentLinkedQueue<RecordedRequest>()
      val stalledDownloadRequest = CompletableDeferred<Unit>()
      val mediaClient = CompletableDeferred<OkHttpClient>()
      val invalidMediaPaths =
        mapOf(
          "invalid-absolute" to "https://attacker.invalid$imagePath",
          "invalid-authority" to "//attacker.invalid$imagePath",
          "invalid-fragment" to "$imagePath#fragment",
          "invalid-missing-ticket" to imagePath.substringBefore('?'),
          "invalid-empty-ticket" to "${imagePath.substringBefore('?')}?mediaTicket=",
          "invalid-prefix" to "/other/path?mediaTicket=ticket",
        )
      val redirectTrap =
        MockWebServer().apply {
          enqueue(MockResponse().setHeader("Content-Type", "application/pdf").setBody("unexpected redirect"))
          start()
        }
      val server =
        MockWebServer().apply {
          dispatcher =
            object : Dispatcher() {
              override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.path?.startsWith("$contextPath$filePath") == true) {
                  mediaRequests.add(request)
                  return when (request.requestUrl?.queryParameter("test")) {
                    "stalled" -> {
                      stalledDownloadRequest.complete(Unit)
                      MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE)
                    }

                    "redirect" -> {
                      MockResponse().setResponseCode(302).setHeader("Location", redirectTrap.url("/must-not-load"))
                    }

                    "oversized" -> {
                      MockResponse().setHeader("Content-Type", "application/pdf").setHeader("Content-Length", 100L * 1024L * 1024L + 1L)
                    }

                    "missing-mime" -> {
                      MockResponse().setBody(Buffer().write(fileBytes))
                    }

                    else -> {
                      MockResponse().setHeader("Content-Type", "application/pdf").setChunkedBody(Buffer().write(fileBytes), 8)
                    }
                  }
                }
                if (request.path == "$contextPath$imagePath") {
                  mediaRequests.add(request)
                  imageRequest.complete(request)
                  return MockResponse()
                    .setHeader("Content-Type", "image/png")
                    .setBody(Buffer().write(imageBytes))
                }
                if (request.path == "$contextPath$videoPath") {
                  mediaRequests.add(request)
                  return MockResponse()
                    .setHeader("Content-Type", "video/mp4")
                    .setBody(Buffer().write(videoBytes))
                }
                if (request.path == "$contextPath$audioPath") {
                  mediaRequests.add(request)
                  return MockResponse()
                    .setHeader("Content-Type", "audio/mp4")
                    .setBody(Buffer().write(audioBytes))
                }
                if (request.path == "$contextPath$audioPlaybackPath") {
                  mediaRequests.add(request)
                  if (audioRequestCount.incrementAndGet() == 1) {
                    return MockResponse().setResponseCode(202).setBody("""{"status":"preparing"}""")
                  }
                  return MockResponse()
                    .setHeader("Content-Type", "audio/mp4")
                    .setBody(Buffer().write(audioBytes))
                }
                if (request.path != contextPath.ifEmpty { "/" }) {
                  return MockResponse().setResponseCode(404)
                }
                return MockResponse().withWebSocketUpgrade(
                  object : WebSocketListener() {
                    override fun onOpen(
                      webSocket: WebSocket,
                      response: Response,
                    ) {
                      webSocket.send(CONNECT_CHALLENGE_FRAME)
                    }

                    override fun onMessage(
                      webSocket: WebSocket,
                      text: String,
                    ) {
                      val frame = json.parseToJsonElement(text).jsonObject
                      if (frame["type"]?.jsonPrimitive?.content != "req") return
                      val id = frame["id"]?.jsonPrimitive?.content ?: return
                      when (frame["method"]?.jsonPrimitive?.content) {
                        "connect" -> {
                          webSocket.send(
                            """{"type":"res","id":"$id","ok":true,"payload":{"snapshot":{"sessionDefaults":{"mainSessionKey":"main"}}}}""",
                          )
                        }

                        "artifacts.download" -> {
                          artifactRequests.add(frame.getValue("params").jsonObject)
                          val requestedArtifactId =
                            frame["params"]
                              ?.jsonObject
                              ?.get("artifactId")
                              ?.jsonPrimitive
                              ?.content
                          val invalidFilePath = requestedArtifactId?.removePrefix("file-")?.let(invalidMediaPaths::get)
                          val invalidMediaPath = invalidMediaPaths[requestedArtifactId]
                          if (requestedArtifactId == "inline-csv") {
                            webSocket.send(
                              """{"type":"res","id":"$id","ok":true,"payload":{"artifact":{"id":"inline-csv","type":"file","mimeType":"text/csv","download":{"mode":"bytes"}},"encoding":"base64","data":"$csvData"}}""",
                            )
                          } else if (requestedArtifactId == fileArtifactId || requestedArtifactId?.startsWith("file-") == true) {
                            val path =
                              invalidFilePath ?: when (requestedArtifactId) {
                                "file-redirect" -> "$filePath&test=redirect"
                                "file-stalled" -> "$filePath&test=stalled"
                                "file-oversized" -> "$filePath&test=oversized"
                                "file-missing-mime" -> "$filePath&test=missing-mime"
                                else -> filePath
                              }
                            webSocket.send(
                              """{"type":"res","id":"$id","ok":true,"payload":{"artifact":{"id":"$requestedArtifactId","type":"file","mimeType":"application/pdf","download":{"mode":"url"}},"url":"$path"}}""",
                            )
                          } else if (invalidMediaPath != null) {
                            webSocket.send(
                              """{"type":"res","id":"$id","ok":true,"payload":{"artifact":{"id":"$requestedArtifactId","type":"video","mimeType":"video/mp4","download":{"mode":"url"}},"url":"$invalidMediaPath"}}""",
                            )
                          } else if (requestedArtifactId == videoArtifactId) {
                            webSocket.send(
                              """{"type":"res","id":"$id","ok":true,"payload":{"artifact":{"id":"$videoArtifactId","type":"video","mimeType":"video/mp4","download":{"mode":"url"}},"url":"$videoPath"}}""",
                            )
                          } else if (requestedArtifactId == audioArtifactId) {
                            webSocket.send(
                              """{"type":"res","id":"$id","ok":true,"payload":{"artifact":{"id":"$audioArtifactId","type":"audio","mimeType":"audio/mp4","download":{"mode":"url"}},"url":"$audioPath"}}""",
                            )
                          } else {
                            webSocket.send(
                              """{"type":"res","id":"$id","ok":true,"payload":{"url":"$imagePath"}}""",
                            )
                          }
                        }
                      }
                    }
                  },
                )
              }
            }
          start()
        }
      val stableId = "manual|127.0.0.1|${server.port}"
      val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
      val session =
        GatewaySession(
          scope = scope,
          identityStore = testDeviceIdentityStore(app),
          deviceAuthStore = NoopDeviceAuthStore(),
          onConnected = { if (!connected.isCompleted) connected.complete(Unit) },
          onDisconnected = {},
          onEvent = { _, _ -> },
          customHeadersProvider = { error("Cleartext transport must not read custom headers") },
          webSocketFactory = { client, request, listener ->
            mediaClient.complete(client)
            client.newWebSocket(request, listener)
          },
        )

      try {
        session.connect(
          endpoint = GatewayEndpoint(stableId, "test", "127.0.0.1", server.port, tlsEnabled = false, contextPath = contextPath),
          token = "bootstrap-token",
          bootstrapToken = null,
          password = null,
          options =
            GatewayConnectOptions(
              role = "operator",
              scopes = listOf("operator.read"),
              caps = emptyList(),
              commands = emptyList(),
              permissions = emptyMap(),
              client =
                GatewayClientInfo(
                  id = "openclaw-android-test",
                  displayName = "Android Test",
                  version = "1.0.0-test",
                  platform = "android",
                  mode = "ui",
                  instanceId = "android-test-instance",
                  deviceFamily = "android",
                  modelIdentifier = "test",
                ),
            ),
          tls = null,
        )
        withTimeout(TEST_TIMEOUT_MS) { connected.await() }

        val loaded = session.loadImageArtifact(stableId, "main", "main", artifactId)
        assertArrayEquals(imageBytes, loaded?.bytes)
        assertEquals("image/png", loaded?.mimeType)
        val request = withTimeout(TEST_TIMEOUT_MS) { imageRequest.await() }
        assertNull(request.getHeader("Authorization"))
        assertEquals("image/*", request.getHeader("Accept"))

        val streamed =
          session.loadMediaArtifact(stableId, "main", "main", videoArtifactId, GatewayMediaKind.Video) as GatewayLoadedMedia.Streaming
        assertEquals("http://127.0.0.1:${server.port}$contextPath$videoPath", streamed.url)
        assertEquals("video/*", streamed.headers["Accept"])
        assertEquals("video/mp4", streamed.mimeType)
        assertEquals(false, streamed.retryPreparingPlayback)
        val videoRequest =
          Request
            .Builder()
            .url(streamed.url)
            .apply {
              for ((name, value) in streamed.headers) header(name, value)
            }.build()
        streamed.client.newCall(videoRequest).execute().use { response ->
          assertEquals(200, response.code)
          assertArrayEquals(videoBytes, response.body.bytes())
        }

        val transcodedVideo =
          session.loadMediaArtifact(stableId, "main", "main", videoArtifactId, GatewayMediaKind.Video, true) as GatewayLoadedMedia.Streaming
        assertEquals("http://127.0.0.1:${server.port}$contextPath$videoPath&playback=1", transcodedVideo.url)
        assertTrue(transcodedVideo.retryPreparingPlayback)

        val audio =
          session.loadMediaArtifact(stableId, "main", "main", audioArtifactId, GatewayMediaKind.Audio, true) as GatewayLoadedMedia.Buffered
        assertArrayEquals(audioBytes, audio.bytes)
        assertEquals(2, audioRequestCount.get())

        val file =
          session.loadMediaArtifact(stableId, "main", "main", fileArtifactId, GatewayMediaKind.File) as? GatewayLoadedMedia.Buffered
        assertArrayEquals(fileBytes, file?.bytes)
        assertEquals("application/pdf", file?.mimeType)
        val fileRequest = mediaRequests.last()
        assertEquals("$contextPath$filePath", fileRequest.path)
        assertEquals("*/*", fileRequest.getHeader("Accept"))

        val validMediaRequestCount = mediaRequests.size
        val csv =
          session.loadMediaArtifact(stableId, "main", "main", "inline-csv", GatewayMediaKind.File) as? GatewayLoadedMedia.Buffered
        assertArrayEquals(csvBytes, csv?.bytes)
        assertEquals("text/csv", csv?.mimeType)
        for (artifactId in invalidMediaPaths.keys) {
          assertNull(session.loadMediaArtifact(stableId, "main", "main", artifactId, GatewayMediaKind.Video))
          assertNull(session.loadMediaArtifact(stableId, "main", "main", "file-$artifactId", GatewayMediaKind.File))
        }
        // A file load must not inherit the old untyped image fallback or accept a different media kind.
        assertNull(session.loadMediaArtifact(stableId, "main", "main", artifactId, GatewayMediaKind.File))
        assertNull(session.loadMediaArtifact(stableId, "main", "main", videoArtifactId, GatewayMediaKind.File))
        for (kind in listOf(GatewayMediaKind.Image, GatewayMediaKind.Audio, GatewayMediaKind.Video)) {
          assertNull(session.loadMediaArtifact(stableId, "main", "main", fileArtifactId, kind))
        }
        assertEquals(validMediaRequestCount, mediaRequests.size)
        if (contextPath.isEmpty()) {
          for (id in listOf("file-redirect", "file-oversized", "file-missing-mime")) {
            assertNull(session.loadMediaArtifact(stableId, "main", "main", id, GatewayMediaKind.File))
          }
          assertEquals(0, redirectTrap.requestCount)

          val client = mediaClient.await()
          val pendingDownload =
            async { runCatching { session.loadMediaArtifact(stableId, "main", "main", "file-stalled", GatewayMediaKind.File) } }
          try {
            withTimeout(TEST_TIMEOUT_MS) { stalledDownloadRequest.await() }
            val call =
              client.dispatcher
                .runningCalls()
                .single { it.request().url.queryParameter("test") == "stalled" }
            pendingDownload.cancel()
            assertTrue(
              "Canceling a media load must close its HTTP call without waiting for the network timeout",
              call.isCanceled(),
            )
            withTimeout(TEST_TIMEOUT_MS) { pendingDownload.join() }
          } finally {
            pendingDownload.cancel()
            // Release the real stalled request even when the cancellation regression fails.
            client.dispatcher
              .runningCalls()
              .filter { it.request().url.queryParameter("test") == "stalled" }
              .forEach { it.cancel() }
          }
          val afterCancellation =
            session.loadMediaArtifact(stableId, "main", "main", fileArtifactId, GatewayMediaKind.File) as? GatewayLoadedMedia.Buffered
          assertArrayEquals(fileBytes, afterCancellation?.bytes)
        }
        // Exports reuse the same artifact route and ticketed path as playback, streamed for every media type.
        val exports =
          listOf(
            Triple(videoArtifactId to GatewayMediaKind.Video, videoBytes, "video/mp4"),
            Triple(audioArtifactId to GatewayMediaKind.Audio, audioBytes, "audio/mp4"),
            Triple(fileArtifactId to GatewayMediaKind.File, fileBytes, "application/pdf"),
          )
        for ((media, bytes, mimeType) in exports) {
          val (id, kind) = media
          val export = session.loadMediaArtifact(stableId, "main", "main", id, kind, download = true) as GatewayLoadedMedia.Streaming
          assertEquals(kind.acceptHeader, export.headers["Accept"])
          val sink = java.io.ByteArrayOutputStream()
          var openedWith: String? = null
          val progress = mutableListOf<Long>()
          val result = export.copyTo({ served -> sink.also { openedWith = served } }, GatewayMediaKind.MAXIMUM_DOWNLOAD_BYTES) { written, _ -> progress += written }
          assertArrayEquals(bytes, sink.toByteArray())
          assertEquals(mimeType, openedWith)
          assertEquals(bytes.size.toLong(), result.bytes)
          assertEquals(bytes.size.toLong(), progress.last())
          assertEquals(export.url.substringAfter("127.0.0.1:${server.port}"), mediaRequests.last().path)
        }
        val inlineCsv =
          session.loadMediaArtifact(stableId, "main", "main", "inline-csv", GatewayMediaKind.File, download = true) as GatewayLoadedMedia.Buffered
        assertArrayEquals(csvBytes, inlineCsv.bytes)
        assertNull(session.loadMediaArtifact(stableId, "main", "main", fileArtifactId, GatewayMediaKind.Video, download = true))
        for (artifactId in invalidMediaPaths.keys) {
          assertNull(session.loadMediaArtifact(stableId, "main", "main", "file-$artifactId", GatewayMediaKind.File, download = true))
        }
        assertTrue(
          artifactRequests.all {
            it["sessionKey"]?.jsonPrimitive?.content == "main" && it["agentId"]?.jsonPrimitive?.content == "main"
          },
        )
        assertTrue(mediaRequests.all { it.getHeader("Authorization") == null })
        session.disconnectAndJoin()
        assertNull(session.loadMediaArtifact(stableId, "main", "main", fileArtifactId, GatewayMediaKind.File))
      } finally {
        session.disconnectAndJoin()
        scope.cancel()
        server.shutdown()
        redirectTrap.shutdown()
      }
    }

  @Test
  fun preparingPlaybackInterceptorRetries202WithoutSurfacingLoadError() {
    val server = MockWebServer()
    server.enqueue(MockResponse().setResponseCode(202).setBody("""{"status":"preparing"}"""))
    server.enqueue(MockResponse().setResponseCode(200).setBody("ready"))
    server.start()
    var nowMs = 0L
    val client =
      OkHttpClient
        .Builder()
        .addInterceptor(
          GatewayPreparingPlaybackInterceptor(
            nowMs = { nowMs++ },
            sleepMs = {},
          ),
        ).build()

    try {
      client.newCall(Request.Builder().url(server.url("/video?playback=1")).build()).execute().use { response ->
        assertEquals(200, response.code)
        assertEquals("ready", response.body.string())
      }
      assertEquals(2, server.requestCount)
    } finally {
      server.shutdown()
    }
  }

  @Test
  fun preparingPlaybackRetryStopsAtTwoMinuteCap() {
    val retry = GatewayPlaybackRetryState(startedAtMs = 1_000L)

    assertTrue(retry.canAttempt(nowMs = 1_000L))
    assertEquals(500L, retry.nextDelayMs(nowMs = 1_000L))
    assertEquals(false, retry.canAttempt(nowMs = 121_000L))
    assertNull(retry.nextDelayMs(nowMs = 121_001L))
  }

  @Test
  fun preparingPlaybackInterceptorDoesNotStartRequestAfterOvershootingDeadline() {
    val server = MockWebServer()
    server.enqueue(MockResponse().setResponseCode(202).setBody("""{"status":"preparing"}"""))
    server.start()
    var nowMs = 0L
    val client =
      OkHttpClient
        .Builder()
        .addInterceptor(
          GatewayPreparingPlaybackInterceptor(
            nowMs = { nowMs },
            sleepMs = { nowMs = 120_001L },
          ),
        ).build()

    try {
      val failure =
        runCatching {
          client.newCall(Request.Builder().url(server.url("/video?playback=1")).build()).execute().use { }
        }.exceptionOrNull()
      assertTrue(failure is java.io.IOException)
      assertEquals(1, server.requestCount)
    } finally {
      server.shutdown()
    }
  }

  @Test
  fun tlsUpgradeRequest_carriesLatestSanitizedHeadersForOnlyThisGateway() {
    val app = RuntimeEnvironment.getApplication()
    val securePrefsBacking =
      app.getSharedPreferences("openclaw.node.secure.test.${UUID.randomUUID()}", Context.MODE_PRIVATE)
    val prefs = SecurePrefs(app, securePrefsOverride = securePrefsBacking)
    val stableId = "manual|gateway.example|443"
    val endpoint = GatewayEndpoint.manual(host = "gateway.example", port = 443)
    val tls = GatewayTlsParams(expectedFingerprint = "aa".repeat(32))

    prefs.saveGatewayCustomHeaders(stableId, mapOf("CF-Access-Client-Id" to "client-id"))
    securePrefsBacking
      .edit()
      .putString(
        "gateway.customHeaders.$stableId",
        """{"CF-Access-Client-Id":"client-id","Host":"smuggled.example"}""",
      ).commit()
    prefs.saveGatewayCustomHeaders("manual|other.example|443", mapOf("X-Other-Gateway" to "leak"))

    val first = buildGatewayWebSocketUpgradeRequest(endpoint, tls, prefs::loadGatewayCustomHeaders)
    assertTrue(first.url.isHttps)
    assertEquals("client-id", first.header("CF-Access-Client-Id"))
    assertNull(first.header("Host"))
    assertNull(first.header("X-Other-Gateway"))

    prefs.saveGatewayCustomHeaders(stableId, mapOf("CF-Access-Client-Id" to "updated-id"))
    val reconnected = buildGatewayWebSocketUpgradeRequest(endpoint, tls, prefs::loadGatewayCustomHeaders)
    assertEquals("updated-id", reconnected.header("CF-Access-Client-Id"))
  }

  @Test
  fun cleartextUpgrade_neverReadsOrSendsStoredCustomHeaders() =
    runBlocking {
      val app = RuntimeEnvironment.getApplication()
      val securePrefsBacking =
        app.getSharedPreferences("openclaw.node.secure.test.${UUID.randomUUID()}", Context.MODE_PRIVATE)
      val prefs = SecurePrefs(app, securePrefsOverride = securePrefsBacking)

      val handshake = AtomicReference<RecordedRequest?>(null)
      val server = startCapturingGatewayServer { request -> handshake.compareAndSet(null, request) }
      val stableId = "manual|127.0.0.1|${server.port}"
      prefs.saveGatewayCustomHeaders(
        stableId,
        mapOf("CF-Access-Client-Id" to "client-id", "CF-Access-Client-Secret" to "client-secret"),
      )
      val providerRead = AtomicBoolean(false)

      val sessionJob = SupervisorJob()
      val scope = CoroutineScope(sessionJob + Dispatchers.Default)
      val connected = CompletableDeferred<Unit>()
      val session =
        GatewaySession(
          scope = scope,
          identityStore = testDeviceIdentityStore(app),
          deviceAuthStore = NoopDeviceAuthStore(),
          onConnected = { if (!connected.isCompleted) connected.complete(Unit) },
          onDisconnected = {},
          onEvent = { _, _ -> },
          customHeadersProvider = { id ->
            providerRead.set(true)
            prefs.loadGatewayCustomHeaders(id)
          },
          ingressAuthorizationProvider = { error("Cleartext must not read an ingress grant") },
        )

      try {
        session.connect(
          endpoint =
            GatewayEndpoint(
              stableId = stableId,
              name = "test",
              host = "127.0.0.1",
              port = server.port,
              tlsEnabled = false,
            ),
          token = "test-token",
          bootstrapToken = null,
          password = null,
          options =
            GatewayConnectOptions(
              role = "node",
              scopes = emptyList(),
              caps = emptyList(),
              commands = emptyList(),
              permissions = emptyMap(),
              client =
                GatewayClientInfo(
                  id = "openclaw-android-test",
                  displayName = "Android Test",
                  version = "1.0.0-test",
                  platform = "android",
                  mode = "node",
                  instanceId = "android-test-instance",
                  deviceFamily = "android",
                  modelIdentifier = "test",
                ),
            ),
          tls = null,
        )
        withTimeout(TEST_TIMEOUT_MS) { connected.await() }

        val request = requireNotNull(handshake.get()) { "no websocket upgrade recorded" }
        assertEquals(false, providerRead.get())
        assertNull(request.getHeader("CF-Access-Client-Id"))
        assertNull(request.getHeader("CF-Access-Client-Secret"))
        assertEquals("127.0.0.1:${server.port}", request.getHeader("Host"))
      } finally {
        session.disconnectAndJoin()
        scope.cancel()
        server.shutdown()
      }
    }

  private fun selfSignedGatewayTls(sanIp: String = "127.0.0.1"): Triple<SSLSocketFactory, String, X509TrustManager> {
    val keyPair = KeyPairGenerator.getInstance("RSA").apply { initialize(2048) }.generateKeyPair()
    val algorithm = AlgorithmIdentifier(PKCSObjectIdentifiers.sha256WithRSAEncryption, DERNull.INSTANCE)
    val subject = X500Name("CN=gateway-test")
    val now = System.currentTimeMillis()
    val tbs =
      V3TBSCertificateGenerator()
        .apply {
          setSerialNumber(ASN1Integer.ONE)
          setSignature(algorithm)
          setIssuer(subject)
          setSubject(subject)
          setValidity(Validity(Time(Date(now - 60_000)), Time(Date(now + 86_400_000))))
          setSubjectPublicKeyInfo(SubjectPublicKeyInfo.getInstance(keyPair.public.encoded))
          setExtensions(
            ExtensionsGenerator()
              .apply {
                addExtension(Extension.basicConstraints, true, BasicConstraints(true))
                addExtension(Extension.subjectAlternativeName, false, GeneralNames(GeneralName(GeneralName.iPAddress, sanIp)))
              }.generate(),
          )
        }.generateTBSCertificate()
    val signature =
      Signature.getInstance("SHA256withRSA").apply {
        initSign(keyPair.private)
        update(tbs.encoded)
      }
    val encoded = Certificate(tbs, algorithm, DERBitString(signature.sign())).encoded
    val certificate = CertificateFactory.getInstance("X.509").generateCertificate(encoded.inputStream())
    val password = charArrayOf()
    val keyStore =
      KeyStore.getInstance("PKCS12").apply {
        load(null, null)
        setKeyEntry("server", keyPair.private, password, arrayOf(certificate))
      }
    val managers = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm()).apply { init(keyStore, password) }
    val factory = SSLContext.getInstance("TLS").apply { init(managers.keyManagers, null, null) }.socketFactory
    val fingerprint = MessageDigest.getInstance("SHA-256").digest(encoded).joinToString("") { "%02x".format(it) }
    val trust = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply { init(keyStore) }
    return Triple(factory, fingerprint, trust.trustManagers.filterIsInstance<X509TrustManager>().single())
  }

  @Test
  fun suspendedIngressCannotCreateSocketAfterDisconnect() =
    runBlocking {
      val started = CompletableDeferred<Unit>()
      val release = CompletableDeferred<Unit>()
      val socketCount = AtomicInteger()
      val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
      val authorization =
        object : GatewayIngressAuthorization {
          override suspend fun authorizeUpgrade(request: Request): Request {
            started.complete(Unit)
            withContext(NonCancellable) { release.await() }
            return request.newBuilder().header("CF-Access-Token", "test-grant").build()
          }

          override fun requireCurrent(request: Request) = Unit

          override fun rejection(response: Response): GatewayExternalAuthorizationException? = null
        }
      val session =
        ingressSession(scope, authorization, socketFactory = { _, _, _ ->
          socketCount.incrementAndGet()
          throw IOException("unexpected socket creation")
        })
      try {
        connectIngressSession(session)
        withTimeout(TEST_TIMEOUT_MS) { started.await() }
        session.disconnect()
        val drained = async { session.disconnectAndJoin() }
        release.complete(Unit)
        withTimeout(TEST_TIMEOUT_MS) { drained.await() }
        assertEquals(0, socketCount.get())
      } finally {
        release.complete(Unit)
        session.disconnectAndJoin()
        scope.cancel()
      }
    }

  @Test
  fun replacingGatewayCancelsAndDrainsPendingIngressBeforeConnecting() = runBlocking { assertPendingIngressRetirement("replace") }

  @Test
  fun reconnectingGatewayCancelsAndDrainsPendingIngressBeforeConnecting() = runBlocking { assertPendingIngressRetirement("reconnect") }

  @Test
  fun disconnectingGatewayCancelsAndDrainsPendingIngress() = runBlocking { assertPendingIngressRetirement("disconnect") }

  private suspend fun assertPendingIngressRetirement(mode: String) =
    coroutineScope {
      val started = CompletableDeferred<Unit>()
      val canceled = CompletableDeferred<Unit>()
      val releaseCleanup = CompletableDeferred<Unit>()
      val cleanupFinished = CompletableDeferred<Unit>()
      val socketAttempted = CompletableDeferred<Unit>()
      val authorizations = AtomicInteger()
      val sockets = AtomicInteger()
      val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
      val authorization =
        object : GatewayIngressAuthorization {
          override suspend fun authorizeUpgrade(request: Request): Request {
            if (authorizations.incrementAndGet() == 1) {
              started.complete(Unit)
              try {
                awaitCancellation()
              } finally {
                withContext(NonCancellable) {
                  canceled.complete(Unit)
                  releaseCleanup.await()
                  cleanupFinished.complete(Unit)
                }
              }
            }
            check(cleanupFinished.isCompleted) { "Successor authorization started before old probe drained" }
            return request.newBuilder().header("CF-Access-Token", "successor-grant").build()
          }

          override fun requireCurrent(request: Request) = Unit

          override fun rejection(response: Response): GatewayExternalAuthorizationException? = null
        }
      val session =
        ingressSession(scope, authorization, socketFactory = { _, request, _ ->
          assertTrue(cleanupFinished.isCompleted)
          assertEquals(if (mode == "replace") "replacement.example.test" else "gateway.example.test", request.url.host)
          assertEquals("successor-grant", request.header("CF-Access-Token"))
          sockets.incrementAndGet()
          socketAttempted.complete(Unit)
          throw GatewayExternalAuthorizationException("Test ends after successor socket admission")
        })
      try {
        connectIngressSession(session)
        withTimeout(TEST_TIMEOUT_MS) { started.await() }
        when (mode) {
          "replace" -> connectIngressSession(session, host = "replacement.example.test")
          "reconnect" -> session.reconnect()
          "disconnect" -> session.disconnect()
          else -> error("Unexpected retirement mode")
        }
        val disconnected = if (mode == "disconnect") async { session.disconnectAndJoin() } else null
        // Cancellation must arrive without releasing the probe or waiting for its connect timeout.
        withTimeout(TEST_TIMEOUT_MS) { canceled.await() }
        assertEquals(1, authorizations.get())
        assertEquals(0, sockets.get())
        assertTrue(disconnected?.isCompleted != true)
        releaseCleanup.complete(Unit)
        if (disconnected != null) {
          withTimeout(TEST_TIMEOUT_MS) { disconnected.await() }
          assertEquals(1, authorizations.get())
          assertEquals(0, sockets.get())
        } else {
          withTimeout(TEST_TIMEOUT_MS) { socketAttempted.await() }
          assertEquals(2, authorizations.get())
          assertEquals(1, sockets.get())
        }
      } finally {
        releaseCleanup.complete(Unit)
        session.disconnectAndJoin()
        scope.cancel()
      }
    }

  @Test
  fun ingressDenialPausesReconnectUntilExplicitRetry() =
    runBlocking {
      val failure = CompletableDeferred<Pair<ErrorShape, Boolean>>()
      val secondAuthorization = CompletableDeferred<Unit>()
      val socketCreated = CompletableDeferred<Unit>()
      val attempts = AtomicInteger()
      val allowed = AtomicBoolean(false)
      val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
      val authorization =
        object : GatewayIngressAuthorization {
          override suspend fun authorizeUpgrade(request: Request): Request {
            if (attempts.incrementAndGet() > 1) secondAuthorization.complete(Unit)
            if (!allowed.get()) throw GatewayExternalAuthorizationException("Sign in again")
            return request.newBuilder().header("CF-Access-Token", "test-grant").build()
          }

          override fun requireCurrent(request: Request) = Unit

          override fun rejection(response: Response): GatewayExternalAuthorizationException? = null
        }
      val session =
        ingressSession(
          scope,
          authorization,
          onFailure = { error, pause -> failure.complete(error to pause) },
          socketFactory = { client, request, _ ->
            assertEquals("test-grant", request.header("CF-Access-Token"))
            assertTrue(!client.followRedirects && !client.followSslRedirects)
            socketCreated.complete(Unit)
            throw IOException("test ends before a real socket")
          },
        )
      try {
        connectIngressSession(session)
        val observed = withTimeout(TEST_TIMEOUT_MS) { failure.await() }
        assertEquals("EXTERNAL_AUTH_REQUIRED", observed.first.code)
        assertTrue(observed.second)
        assertNull(withTimeoutOrNull(1000) { secondAuthorization.await() })
        allowed.set(true)
        connectIngressSession(session)
        withTimeout(TEST_TIMEOUT_MS) { socketCreated.await() }
      } finally {
        session.disconnectAndJoin()
        scope.cancel()
      }
    }

  @Test
  fun upgradeFollowUpRetainsItsGrantAndCannotOutliveOwnerRetirement() =
    runBlocking {
      for (mode in listOf("valid", "retire", "expired")) {
        val retire = mode == "retire"
        val valid = AtomicBoolean(true)
        val failure = CompletableDeferred<Pair<ErrorShape, Boolean>>()
        val server = MockWebServer()
        val firstRequest = CompletableDeferred<Unit>()
        val releaseResponse = CountDownLatch(if (retire) 1 else 0)
        val opened = CompletableDeferred<Unit>()
        val admissions = AtomicInteger()
        val requests = AtomicInteger()
        server.dispatcher =
          object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
              if (requests.incrementAndGet() == 1) {
                firstRequest.complete(Unit)
                check(releaseResponse.await(TEST_TIMEOUT_MS, TimeUnit.MILLISECONDS))
                return MockResponse().setResponseCode(503).setHeader("Retry-After", "0")
              }
              return MockResponse().withWebSocketUpgrade(object : WebSocketListener() {})
            }
          }
        server.start()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val authorization =
          object : GatewayIngressAuthorization {
            override suspend fun authorizeUpgrade(request: Request): Request {
              admissions.incrementAndGet()
              return request.newBuilder().header("CF-Access-Token", "test-grant").build()
            }

            override fun requireCurrent(request: Request) {
              if (!valid.get()) throw GatewayExternalAuthorizationException()
            }

            override fun rejection(response: Response): GatewayExternalAuthorizationException? = null
          }
        val session =
          ingressSession(scope, authorization, onFailure = { error, pause -> failure.complete(error to pause) }, socketFactory = { client, request, listener ->
            // Use a real loopback upgrade to exercise OkHttp's internal 503 follow-up;
            // endpoint/TLS admission remains covered separately from this transaction test.
            client.newWebSocket(
              request.newBuilder().url(server.url("/upgrade")).build(),
              object : WebSocketListener() {
                override fun onOpen(
                  webSocket: WebSocket,
                  response: Response,
                ) {
                  opened.complete(Unit)
                  if (mode == "expired") valid.set(false)
                  listener.onOpen(webSocket, response)
                }

                override fun onFailure(
                  webSocket: WebSocket,
                  t: Throwable,
                  response: Response?,
                ) = listener.onFailure(webSocket, t, response)

                override fun onClosing(
                  webSocket: WebSocket,
                  code: Int,
                  reason: String,
                ) = listener.onClosing(webSocket, code, reason)

                override fun onClosed(
                  webSocket: WebSocket,
                  code: Int,
                  reason: String,
                ) = listener.onClosed(webSocket, code, reason)
              },
            )
          })
        try {
          connectIngressSession(session)
          withTimeout(TEST_TIMEOUT_MS) { firstRequest.await() }
          val first = requireNotNull(server.takeRequest(TEST_TIMEOUT_MS, TimeUnit.MILLISECONDS))
          assertEquals("test-grant", first.getHeader("CF-Access-Token"))
          if (retire) {
            withTimeout(TEST_TIMEOUT_MS) { session.disconnectAndJoin() }
            releaseResponse.countDown()
            assertNull(server.takeRequest(250, TimeUnit.MILLISECONDS))
            assertTrue(!opened.isCompleted)
          } else {
            withTimeout(TEST_TIMEOUT_MS) { opened.await() }
            val repeated = requireNotNull(server.takeRequest(TEST_TIMEOUT_MS, TimeUnit.MILLISECONDS))
            assertEquals(first.path, repeated.path)
            assertEquals(first.getHeader("Host"), repeated.getHeader("Host"))
            assertEquals("test-grant", repeated.getHeader("CF-Access-Token"))
            if (mode == "expired") {
              val denied = withTimeout(TEST_TIMEOUT_MS) { failure.await() }
              assertEquals("EXTERNAL_AUTH_REQUIRED", denied.first.code)
              assertTrue(denied.second)
            }
          }
          assertEquals(1, admissions.get())
        } finally {
          releaseResponse.countDown()
          session.disconnectAndJoin()
          scope.cancel()
          server.shutdown()
        }
      }
    }

  @Test
  fun rejectedUpgradeClosesPeerBeforeFailureTeardown() =
    runBlocking {
      val valid = AtomicBoolean(true)
      val peerOpened = CompletableDeferred<Unit>()
      val peerClosed = CompletableDeferred<Unit>()
      val responseHeld = CompletableDeferred<Unit>()
      val rawFailure = CompletableDeferred<Throwable>()
      val failure = CompletableDeferred<Pair<ErrorShape, Boolean>>()
      val releaseResponse = CountDownLatch(1)
      val releaseFailure = CountDownLatch(1)
      val opened = AtomicInteger()
      val connected = AtomicInteger()
      val server = MockWebServer()
      server.enqueue(
        MockResponse().withWebSocketUpgrade(
          object : WebSocketListener() {
            override fun onOpen(
              webSocket: WebSocket,
              response: Response,
            ) {
              peerOpened.complete(Unit)
            }

            override fun onFailure(
              webSocket: WebSocket,
              t: Throwable,
              response: Response?,
            ) {
              peerClosed.complete(Unit)
            }
          },
        ),
      )
      server.start()
      val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
      val authorization =
        object : GatewayIngressAuthorization {
          override suspend fun authorizeUpgrade(request: Request) = request.newBuilder().header("CF-Access-Token", "test-grant").build()

          override fun requireCurrent(request: Request) {
            if (!valid.get()) throw GatewayExternalAuthorizationException()
          }

          override fun rejection(response: Response): GatewayExternalAuthorizationException? = null
        }
      val session =
        ingressSession(
          scope,
          authorization,
          onFailure = { error, pause -> failure.complete(error to pause) },
          onConnected = { connected.incrementAndGet() },
          socketFactory = { client, request, listener ->
            client
              .newBuilder()
              .addInterceptor { chain ->
                val response = chain.proceed(chain.request())
                check(response.code == 101 && response.socket != null)
                responseHeld.complete(Unit)
                check(releaseResponse.await(TEST_TIMEOUT_MS, TimeUnit.MILLISECONDS))
                response
              }.build()
              .newWebSocket(
                request.newBuilder().url(server.url("/upgrade")).build(),
                object : WebSocketListener() {
                  override fun onOpen(
                    webSocket: WebSocket,
                    response: Response,
                  ) {
                    opened.incrementAndGet()
                    listener.onOpen(webSocket, response)
                  }

                  override fun onFailure(
                    webSocket: WebSocket,
                    t: Throwable,
                    response: Response?,
                  ) {
                    rawFailure.complete(t)
                    // Hold application teardown so it cannot mask leaked upgrade streams.
                    check(releaseFailure.await(TEST_TIMEOUT_MS, TimeUnit.MILLISECONDS))
                    listener.onFailure(webSocket, t, response)
                  }
                },
              )
          },
        )
      try {
        connectIngressSession(session)
        withTimeout(TEST_TIMEOUT_MS) {
          peerOpened.await()
          responseHeld.await()
        }
        valid.set(false)
        releaseResponse.countDown()
        assertTrue(withTimeout(TEST_TIMEOUT_MS) { rawFailure.await() } is GatewayExternalAuthorizationException)
        withTimeout(TEST_TIMEOUT_MS) { peerClosed.await() }
        assertEquals(0, opened.get())
        assertEquals(0, connected.get())
        releaseFailure.countDown()
        val denied = withTimeout(TEST_TIMEOUT_MS) { failure.await() }
        assertEquals("EXTERNAL_AUTH_REQUIRED", denied.first.code)
        assertTrue(denied.second)
        assertEquals(1, server.requestCount)
        val request = requireNotNull(server.takeRequest(TEST_TIMEOUT_MS, TimeUnit.MILLISECONDS))
        assertEquals("test-grant", request.getHeader("CF-Access-Token"))
        assertNull(server.takeRequest(250, TimeUnit.MILLISECONDS))
      } finally {
        releaseResponse.countDown()
        releaseFailure.countDown()
        session.disconnectAndJoin()
        scope.cancel()
        server.shutdown()
      }
    }

  @Test
  fun onlyAnExplicitUpgradeChallengePausesForExternalAuthorization() =
    runBlocking {
      for (protected in listOf(false, true)) {
        val failure = CompletableDeferred<Pair<ErrorShape, Boolean>>()
        val disconnected = CompletableDeferred<Unit>()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val authorization =
          object : GatewayIngressAuthorization {
            override suspend fun authorizeUpgrade(request: Request) = request

            override fun requireCurrent(request: Request) = Unit

            override fun rejection(response: Response): GatewayExternalAuthorizationException? =
              if (response.code == 302 && response.header("WWW-Authenticate") == "Cloudflare-Access") {
                GatewayExternalAuthorizationException("Sign in again")
              } else {
                null
              }
          }
        val session =
          ingressSession(
            scope,
            authorization,
            onFailure = { error, pause -> failure.complete(error to pause) },
            socketFactory = { _, request, listener ->
              val socket =
                object : WebSocket {
                  override fun request() = request

                  override fun queueSize() = 0L

                  override fun send(text: String) = false

                  override fun send(bytes: ByteString) = false

                  override fun close(
                    code: Int,
                    reason: String?,
                  ) = true

                  override fun cancel() = Unit
                }
              val response =
                Response
                  .Builder()
                  .request(request)
                  .protocol(Protocol.HTTP_1_1)
                  .code(if (protected) 302 else 403)
                  .message("Denied")
                  .apply { if (protected) header("WWW-Authenticate", "Cloudflare-Access") }
                  .build()
              listener.onFailure(socket, IOException("Upgrade rejected"), response)
              disconnected.complete(Unit)
              socket
            },
          )
        try {
          connectIngressSession(session)
          withTimeout(TEST_TIMEOUT_MS) { disconnected.await() }
          if (protected) {
            val observed = withTimeout(TEST_TIMEOUT_MS) { failure.await() }
            assertEquals("EXTERNAL_AUTH_REQUIRED", observed.first.code)
            assertTrue(observed.second)
          } else {
            // A normal HTTP denial follows the existing generic connection path.
            assertNull(withTimeoutOrNull(200) { failure.await() })
          }
        } finally {
          session.disconnectAndJoin()
          scope.cancel()
        }
      }
    }

  @Test
  fun admittedHttpTransportDoesNotRedirectOrReuseRetiredMediaCapability() =
    runBlocking {
      val source = MockWebServer()
      val foreign = MockWebServer()
      source.start()
      foreign.start()
      source.enqueue(MockResponse().setResponseCode(302).setHeader("Location", foreign.url("/leak")))
      val captured = CompletableDeferred<OkHttpClient>()
      val valid = AtomicBoolean(true)
      val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
      val authorization =
        object : GatewayIngressAuthorization {
          override suspend fun authorizeUpgrade(request: Request) = request.newBuilder().header("CF-Access-Token", "test-grant").build()

          override fun requireCurrent(request: Request) {
            if (!valid.get()) throw GatewayExternalAuthorizationException()
            // The loopback HTTP endpoint isolates the shared client lifecycle; the
            // app grant owner separately enforces its exact HTTPS authority.
            check(request.url.host == "gateway.example.test" || request.url == source.url("/media"))
          }

          override fun rejection(response: Response): GatewayExternalAuthorizationException? = null
        }
      val session =
        ingressSession(scope, authorization, socketFactory = { client, request, listener ->
          captured.complete(client)
          object : WebSocket {
            override fun request() = request

            override fun queueSize() = 0L

            override fun send(text: String) = false

            override fun send(bytes: ByteString) = false

            override fun close(
              code: Int,
              reason: String?,
            ) = true

            override fun cancel() {
              listener.onFailure(this, IOException("fixture closed"), null)
            }
          }
        })
      try {
        connectIngressSession(session)
        val client = withTimeout(TEST_TIMEOUT_MS) { captured.await() }
        val request =
          Request
            .Builder()
            .url(source.url("/media"))
            .header("CF-Access-Token", "test-grant")
            .build()
        client.newCall(request).execute().use { assertEquals(302, it.code) }
        assertEquals("test-grant", source.takeRequest().getHeader("CF-Access-Token"))
        assertEquals(0, foreign.requestCount)

        source.enqueue(MockResponse().setResponseCode(202).setBody("preparing"))
        val retrying =
          client
            .newBuilder()
            .addInterceptor(
              GatewayPreparingPlaybackInterceptor(
                sleepMs = { valid.set(false) },
              ),
            ).build()
        val retryFailure = runCatching { retrying.newCall(request).execute().close() }
        assertTrue(retryFailure.exceptionOrNull() is GatewayExternalAuthorizationException)
        assertEquals(2, source.requestCount)
        valid.set(true)

        source.enqueue(MockResponse().setBody("ab").throttleBody(1, 1, TimeUnit.DAYS))
        client.newCall(request).execute().use { response ->
          assertEquals(
            97,
            response.body
              .source()
              .readByte()
              .toInt(),
          )
          val reading = CompletableDeferred<Unit>()
          val pending =
            async(Dispatchers.IO) {
              reading.complete(Unit)
              runCatching { response.body.source().readByte() }
            }
          withTimeout(TEST_TIMEOUT_MS) { reading.await() }
          session.disconnectAndJoin()
          assertTrue(withTimeout(TEST_TIMEOUT_MS) { pending.await() }.exceptionOrNull() is IOException)
        }
        val late = runCatching { client.newCall(request.newBuilder().header("Range", "bytes=10-").build()).execute().close() }
        assertTrue(late.exceptionOrNull() is GatewayExternalAuthorizationException)
        assertEquals(3, source.requestCount)
        assertEquals(0, foreign.requestCount)
      } finally {
        session.disconnectAndJoin()
        scope.cancel()
        source.shutdown()
        foreign.shutdown()
      }
    }

  @Test
  @Config(instrumentedPackages = ["ai.openclaw.app.gateway.GatewayTlsKt"], shadows = [FixtureGatewayTls::class])
  fun pinMismatchNamesTheSetupCodeOnlyForSetupCodePins() =
    runBlocking {
      val served = selfSignedGatewayTls()
      FixtureGatewayTls.defaultTrust = served.third
      for (fromSetupCode in listOf(true, false)) {
        val server = startCapturingGatewayServer(tls = served.first) {}
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val errors = Channel<String>(Channel.UNLIMITED)
        val session =
          ingressSession(
            scope,
            null,
            onDisconnected = { if (it.startsWith("Gateway error")) errors.trySend(it) },
            socketFactory = { client, request, listener -> client.newWebSocket(request, listener) },
          )
        try {
          val tls = GatewayTlsParams("00".repeat(32), expectedFromSetupCode = fromSetupCode)
          connectIngressSession(session, endpoint = GatewayEndpoint.manual("127.0.0.1", server.port, true), tls = tls)
          val message =
            withTimeout(TEST_TIMEOUT_MS) {
              errors.receive()
              errors.receive()
            }
          assertEquals(message, fromSetupCode, message.contains("doesn’t match the setup code"))
          assertEquals(0, server.requestCount)
        } finally {
          session.disconnectAndJoin()
          scope.cancel()
          server.shutdown()
        }
      }
    }

  private fun ingressSession(
    scope: CoroutineScope,
    authorization: GatewayIngressAuthorization?,
    onFailure: (ErrorShape, Boolean) -> Unit = { _, _ -> },
    onConnected: (GatewayHelloSummary) -> Unit = {},
    onDisconnected: (String) -> Unit = {},
    socketFactory: (OkHttpClient, Request, WebSocketListener) -> WebSocket,
  ) = GatewaySession(
    scope = scope,
    identityStore = testDeviceIdentityStore(RuntimeEnvironment.getApplication()),
    deviceAuthStore = NoopDeviceAuthStore(),
    onConnected = onConnected,
    onDisconnected = onDisconnected,
    onEvent = { _, _ -> },
    onConnectFailure = onFailure,
    ingressAuthorizationProvider = { authorization },
    webSocketFactory = socketFactory,
  )

  private fun connectIngressSession(
    session: GatewaySession,
    host: String = "gateway.example.test",
    endpoint: GatewayEndpoint = GatewayEndpoint.manual(host, 443),
    tls: GatewayTlsParams = GatewayTlsParams(expectedFingerprint = "aa".repeat(32)),
  ) {
    session.connect(
      endpoint = endpoint,
      token = "gateway-token",
      bootstrapToken = null,
      password = null,
      options =
        GatewayConnectOptions(
          role = "node",
          scopes = emptyList(),
          caps = emptyList(),
          commands = emptyList(),
          permissions = emptyMap(),
          client = GatewayClientInfo("openclaw-android-test", "Android Test", "test", "android", "node", "test", "android", "test"),
        ),
      tls = tls,
    )
  }

  private fun startCapturingGatewayServer(
    tls: SSLSocketFactory? = null,
    onConnect: (JsonObject) -> Unit = {},
    onHandshake: (RecordedRequest) -> Unit,
  ): MockWebServer {
    val json = Json { ignoreUnknownKeys = true }
    return MockWebServer().apply {
      tls?.let { useHttps(it, false) }
      dispatcher =
        object : Dispatcher() {
          override fun dispatch(request: RecordedRequest): MockResponse {
            onHandshake(request)
            return MockResponse().withWebSocketUpgrade(
              object : WebSocketListener() {
                override fun onOpen(
                  webSocket: WebSocket,
                  response: Response,
                ) {
                  webSocket.send(CONNECT_CHALLENGE_FRAME)
                }

                override fun onMessage(
                  webSocket: WebSocket,
                  text: String,
                ) {
                  val frame = json.parseToJsonElement(text).jsonObject
                  if (frame["type"]?.jsonPrimitive?.content != "req") return
                  val id = frame["id"]?.jsonPrimitive?.content ?: return
                  if (frame["method"]?.jsonPrimitive?.content != "connect") return
                  onConnect(frame)
                  webSocket.send(
                    """{"type":"res","id":"$id","ok":true,"payload":{"snapshot":{"sessionDefaults":{"mainSessionKey":"main"}}}}""",
                  )
                }
              },
            )
          }
        }
      start()
    }
  }
}
