package ai.openclaw.app.gateway

import ai.openclaw.app.NotificationNodeEventOutbox
import ai.openclaw.app.PendingNotificationNodeEvent
import kotlinx.coroutines.CancellableContinuation
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Delay
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.DisposableHandle
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.InternalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.selects.select
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestCoroutineScheduler
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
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
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.mockwebserver.SocketPolicy
import okio.Buffer
import okio.ByteString
import okio.ForwardingSource
import okio.Socket
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowSystemClock
import java.io.IOException
import java.lang.management.ManagementFactory
import java.security.KeyStore
import java.time.Duration
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import javax.net.ssl.SSLSocketFactory
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager
import kotlin.coroutines.CoroutineContext

private const val LIFECYCLE_TEST_TIMEOUT_MS = 8_000L
private const val LIFECYCLE_CONNECT_CHALLENGE_FRAME =
  """{"type":"event","event":"connect.challenge","payload":{"nonce":"android-test-nonce","ts":1700000000123}}"""

private class ReconnectDeviceAuthStore(
  private val entry: DeviceAuthEntry? = null,
) : DeviceAuthTokenStore {
  override fun loadEntry(
    gatewayId: String,
    deviceId: String,
    role: String,
  ): DeviceAuthEntry? = entry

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

private class BlockingSaveDeviceAuthStore : DeviceAuthTokenStore {
  val saveStarted = CountDownLatch(1)
  val allowSave = CountDownLatch(1)
  val savedToken = CompletableDeferred<String>()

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
  ): Boolean {
    saveStarted.countDown()
    allowSave.await(LIFECYCLE_TEST_TIMEOUT_MS, TimeUnit.MILLISECONDS)
    savedToken.complete(token)
    return true
  }

  override fun clearToken(
    gatewayId: String,
    deviceId: String,
    role: String,
    onlyIfToken: String?,
  ) = Unit
}

private class RecordingDeviceAuthStore : DeviceAuthTokenStore {
  val savedToken = CompletableDeferred<String>()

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
  ): Boolean {
    savedToken.complete(token)
    return true
  }

  override fun clearToken(
    gatewayId: String,
    deviceId: String,
    role: String,
    onlyIfToken: String?,
  ) = Unit
}

private data class ReconnectHarness(
  val session: GatewaySession,
  val sessionJob: Job,
)

@OptIn(ExperimentalCoroutinesApi::class, InternalCoroutinesApi::class)
internal class ReconnectTestDispatcher :
  CoroutineDispatcher(),
  Delay {
  private val scheduler = TestCoroutineScheduler()
  private val timers = StandardTestDispatcher(scheduler)
  private val scheduledTimeouts = Channel<ScheduledTimeout>(Channel.UNLIMITED)
  private val scheduledDelays = Channel<Pair<Long, CancellableContinuation<Unit>>>(Channel.UNLIMITED)
  private val dispatchJob = ThreadLocal<Job?>()
  val currentJob: Job? get() = dispatchJob.get()
  private val dispatchTimeouts = ThreadLocal<MutableList<ScheduledTimeout>>()

  class ScheduledTimeout(
    val delayMs: Long,
  ) {
    val disposed = CompletableDeferred<Unit>()
  }

  val nowMs: Long
    get() = scheduler.currentTime

  override fun dispatch(
    context: CoroutineContext,
    block: Runnable,
  ) = Dispatchers.IO.dispatch(context) {
    val registrations = mutableListOf<ScheduledTimeout>()
    dispatchTimeouts.set(registrations)
    dispatchJob.set(context[Job])
    try {
      block.run()
    } finally {
      dispatchTimeouts.remove()
      dispatchJob.remove()
      // Select must finish registration before virtual time can fire its timeout.
      registrations.forEach { scheduledTimeouts.trySend(it).getOrThrow() }
    }
  }

  override fun scheduleResumeAfterDelay(
    timeMillis: Long,
    continuation: CancellableContinuation<Unit>,
  ) {
    timers.scheduleResumeAfterDelay(timeMillis, continuation)
    scheduledDelays.trySend(timeMillis to continuation).getOrThrow()
  }

  suspend fun awaitNextDelayRegistration(): Long {
    while (true) {
      val (delayMs, continuation) = scheduledDelays.receive()
      if (continuation.isActive) return delayMs
    }
  }

  suspend fun advanceNextDelay() {
    val delayMs = withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { awaitNextDelayRegistration() }
    ShadowSystemClock.advanceBy(Duration.ofMillis(delayMs))
    advanceRegisteredTimeBy(delayMs)
  }

  override fun invokeOnTimeout(
    timeMillis: Long,
    block: Runnable,
    context: CoroutineContext,
  ): DisposableHandle {
    val timeout = ScheduledTimeout(timeMillis)
    val handle = timers.invokeOnTimeout(timeMillis, block, context)
    checkNotNull(dispatchTimeouts.get()).add(timeout)
    return DisposableHandle {
      handle.dispose()
      timeout.disposed.complete(Unit)
    }
  }

  suspend fun awaitNextTimeoutRegistration(): ScheduledTimeout {
    while (true) {
      val timeout = scheduledTimeouts.receive()
      if (!timeout.disposed.isCompleted) return timeout
    }
  }

  fun advanceRegisteredTimeBy(timeMillis: Long) {
    scheduler.advanceTimeBy(timeMillis)
    scheduler.runCurrent()
  }

  suspend fun advanceNextTimeout() {
    // A retry timer is registered only after the real HTTP failure and socket cleanup return.
    scheduler.advanceTimeBy(awaitNextTimeoutRegistration().delayMs)
    scheduler.runCurrent()
  }
}

private data class TerminalCallbackObservation(
  val inFlightHandlerCompleted: Boolean,
  val issuedTokenPersisted: Boolean,
)

private data class ReconnectServer(
  val server: MockWebServer,
  val sockets: ConcurrentLinkedQueue<WebSocket>,
  val requestFrames: ConcurrentLinkedQueue<JsonObject>,
) {
  val port: Int
    get() = server.port

  val requestCount: Int
    get() = server.requestCount

  fun shutdown() {
    server.shutdown()
  }
}

private fun OkHttpClient.withPausedSocketReads(
  paused: AtomicBoolean,
  readWaiting: Channel<Unit>,
  allowRead: Semaphore,
): OkHttpClient =
  newBuilder()
    .addInterceptor { chain ->
      val response = chain.proceed(chain.request())
      val socket = checkNotNull(response.socket)
      response
        .newBuilder()
        .socket(
          object : Socket by socket {
            override val source =
              object : ForwardingSource(socket.source) {
                override fun read(
                  sink: Buffer,
                  byteCount: Long,
                ): Long {
                  if (!paused.get()) return super.read(sink, byteCount)
                  readWaiting.trySend(Unit)
                  check(allowRead.tryAcquire(LIFECYCLE_TEST_TIMEOUT_MS, TimeUnit.MILLISECONDS))
                  return super.read(sink, minOf(byteCount, 16))
                }
              }
          },
        ).build()
    }.build()

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class GatewaySessionReconnectTest {
  @Test
  fun networkAttachmentProbesReadyTransportBeforeRetiringIt() {
    assertExplicitRecovery(onForeground = false)
  }

  @Test
  fun networkRecoveryKeepsExplicitDeadlineWithPendingRequests() {
    for (method in listOf("health.ping", "sessions.list")) {
      assertExplicitRecovery(onForeground = false, pendingMethod = method)
    }
  }

  @Test
  fun foregroundRecoveryKeepsExplicitDeadlineWithPendingRequests() {
    for (method in listOf("health.ping", "sessions.list")) {
      assertExplicitRecovery(onForeground = true, pendingMethod = method)
    }
  }

  @Test
  fun explicitRecoveryWaitsForACompleteMessageAfterPartialRead() {
    for (foreground in listOf(false, true)) {
      assertExplicitRecovery(onForeground = foreground, partialFrame = true)
    }
  }

  private fun assertExplicitRecovery(
    onForeground: Boolean,
    pendingMethod: String? = null,
    partialFrame: Boolean = false,
  ) {
    runBlocking {
      val dispatcher = ReconnectTestDispatcher()
      val connected = Channel<Unit>(Channel.UNLIMITED)
      val activityObserved = CompletableDeferred<Unit>()
      val pendingReceived = CompletableDeferred<Unit>()
      val probe = CompletableDeferred<Unit>()
      val paused = AtomicBoolean()
      val readWaiting = Channel<Unit>(Channel.UNLIMITED)
      val allowRead = Semaphore(0)
      var pendingWork: Job? = null
      val server =
        startGatewayServer(json = Json) { socket, id, method ->
          when (method) {
            "connect" -> socket.send(if (pendingMethod == null) connectResponseFrame(id) else connectResponseFrame(id, methods = setOf("health.ping")))
            "health" -> probe.complete(Unit)
            "health.ping", "sessions.list" -> pendingReceived.complete(Unit)
          }
        }
      val harness =
        createReconnectHarness(
          lifecycleDispatcher = dispatcher,
          onConnected = { connected.trySend(Unit) },
          onEvent = { event, _ -> if (event == "activity-observed") activityObserved.complete(Unit) },
          webSocketFactory = { client, request, listener ->
            val transport = if (partialFrame) client.withPausedSocketReads(paused, readWaiting, allowRead) else client
            transport.newWebSocket(request, listener)
          },
        )
      try {
        connectSession(harness.session, server.port)
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { connected.receive() }
        server.sockets.first().send("""{"type":"event","event":"activity-observed","payload":{}}""")
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { activityObserved.await() }
        if (pendingMethod != null) {
          pendingWork = launch(start = CoroutineStart.UNDISPATCHED) { runCatching { harness.session.request(pendingMethod, "{}", timeoutMs = 0) } }
          withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { pendingReceived.await() }
        }
        if (partialFrame) {
          paused.set(true)
          server.sockets.first().send("""{"type":"event","event":"partial-update","payload":{"text":"""" + "x".repeat(65_536) + """"}}""")
          withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { readWaiting.receive() }
        }
        val connection = readField<Any>(harness.session, "currentConnection")
        repeat(3) {
          if (onForeground) harness.session.checkConnectionOnForeground() else harness.session.retryAfterNetworkRestore()
        }
        val owner = readField<Job?>(connection, "networkRestoreProbe")
        assertTrue("Explicit recovery must still start with a pending RPC", owner != null)
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { probe.await() }
        assertEquals(1, server.requestFrames.count { it["method"]?.jsonPrimitive?.content == "health" })
        assertEquals(
          "false",
          server.requestFrames
            .first { it["method"]?.jsonPrimitive?.content == "health" }["params"]
            ?.jsonObject
            ?.get("probe")
            ?.jsonPrimitive
            ?.content,
        )
        assertTrue(harness.session.isReady())
        val timeout = withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { dispatcher.awaitNextTimeoutRegistration() }
        assertEquals(15_000L, timeout.delayMs)
        if (partialFrame) {
          allowRead.release()
          withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { readWaiting.receive() }
          assertTrue("A partial frame must not cancel the explicit recovery deadline", checkNotNull(owner).isActive)
          assertFalse(timeout.disposed.isCompleted)
          paused.set(false)
          allowRead.release()
          withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { timeout.disposed.await() }
          assertTrue(harness.session.isReady())
          assertEquals(1, server.requestCount)
        } else {
          ShadowSystemClock.advanceBy(Duration.ofMillis(timeout.delayMs))
          dispatcher.advanceRegisteredTimeBy(timeout.delayMs)
          withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { connected.receive() }
          assertTrue(harness.session.isReady())
          assertEquals(2, server.requestCount)
        }
      } finally {
        paused.set(false)
        allowRead.release()
        pendingWork?.cancelAndJoin()
        connected.close()
        shutdownReconnectHarness(harness, server)
        readWaiting.close()
      }
    }
  }

  @Test
  fun foregroundCheckYieldsToNetworkChecksAndSkipsUnfinishedUploads() =
    runBlocking {
      for (networkCheckRunning in listOf(false, true)) {
        val dispatcher = ReconnectTestDispatcher()
        val ready = Channel<Unit>(Channel.UNLIMITED)
        val health = CompletableDeferred<Unit>()
        val unsentBytes = AtomicLong(1_000L)
        val server =
          startGatewayServer(json = Json) { socket, id, method ->
            when (method) {
              "connect" -> socket.send(connectResponseFrame(id))
              "health" -> health.complete(Unit)
            }
          }
        val harness =
          createReconnectHarness(
            lifecycleDispatcher = dispatcher,
            onConnected = { ready.trySend(Unit) },
            webSocketFactory = { client, request, listener ->
              object : WebSocket by client.newWebSocket(request, listener) {
                override fun queueSize(): Long = unsentBytes.get()
              }
            },
          )
        try {
          connectSession(harness.session, server.port)
          withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { ready.receive() }
          val connection = readField<Any>(harness.session, "currentConnection")
          val writeLock = readField<Mutex>(harness.session, "writeLock")
          for (queuedAtEntry in listOf(1_000_000L, 1_000L)) {
            val check =
              writeLock.withLock {
                unsentBytes.set(queuedAtEntry)
                harness.session.checkConnectionOnForeground()
                unsentBytes.set(1_000_000L)
                readField<Job?>(connection, "networkRestoreProbe")
              } ?: continue
            withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) {
              select<Unit> {
                health.onAwait { error("Foreground check was queued behind an unfinished upload") }
                check.onJoin {}
              }
            }
            assertTrue(harness.session.isReady())
          }
          unsentBytes.set(1_000L)

          if (!networkCheckRunning) {
            harness.session.checkConnectionOnForeground()
            val foregroundCheck = readField<Job>(connection, "networkRestoreProbe")
            assertEquals(15_000L, withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { dispatcher.awaitNextTimeoutRegistration() }.delayMs)
            harness.session.checkConnectionOnForeground()
            assertSame(foregroundCheck, readField<Job>(connection, "networkRestoreProbe"))
            harness.session.retryAfterNetworkRestore()
            assertTrue(foregroundCheck.isCancelled)
          } else {
            harness.session.retryAfterNetworkRestore()
          }
          val networkCheck = readField<Job>(connection, "networkRestoreProbe")
          assertEquals(15_000L, withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { dispatcher.awaitNextTimeoutRegistration() }.delayMs)
          harness.session.checkConnectionOnForeground()
          harness.session.retryAfterNetworkRestore()
          assertSame(networkCheck, readField<Job>(connection, "networkRestoreProbe"))
          assertTrue(networkCheck.isActive)
          assertTrue(harness.session.isReady())
          assertEquals(1, server.requestCount)
        } finally {
          shutdownReconnectHarness(harness, server)
        }
      }
    }

  @Test
  @Config(instrumentedPackages = ["ai.openclaw.app.gateway.GatewayTlsKt"], shadows = [FixtureGatewayTls::class])
  fun quietRecoveryUsesRotatedBrowserCookieWithoutClearingTheSession() = assertQuietProxyRecovery(basicProxy = false)

  @Test
  @Config(instrumentedPackages = ["ai.openclaw.app.gateway.GatewayTlsKt"], shadows = [FixtureGatewayTls::class])
  fun quietRecoveryUsesBasicProxyAuthorization() = assertQuietProxyRecovery(basicProxy = true)

  private fun assertQuietProxyRecovery(basicProxy: Boolean) =
    runBlocking {
      val tls = gatewayTlsTestFixture()
      val roots =
        KeyStore.getInstance(KeyStore.getDefaultType()).apply {
          load(null, null)
          setCertificateEntry("localhost", tls.leaf)
        }
      val trust = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply { init(roots) }
      FixtureGatewayTls.defaultTrust = trust.trustManagers.filterIsInstance<X509TrustManager>().single()
      val dispatcher = ReconnectTestDispatcher()
      val connected = Channel<Unit>(Channel.UNLIMITED)
      val upgrades = Channel<String>(Channel.UNLIMITED)
      val activity = CompletableDeferred<Unit>()
      val quietSent = CompletableDeferred<Unit>()
      val cookie = AtomicReference<String?>("session=initial")
      val basic = okhttp3.Credentials.basic("synthetic", "proxy")
      val videoPath = "/api/chat/media/outgoing/main/22222222-2222-4222-8222-222222222222/full?mediaTicket=synthetic-ticket"
      val videoBytes = ByteArray(32_768) { (it % 251).toByte() }
      val rotated = AtomicBoolean()
      var monitor: Job? = null
      val server =
        startGatewayServer(json = Json, socketFactory = tls.socketFactory) { socket, id, method ->
          when (method) {
            "connect" -> socket.send(connectResponseFrame(id, methods = setOf("health.ping")))
            "health.ping" -> quietSent.complete(Unit)
            "artifacts.download" -> socket.send("""{"type":"res","id":"$id","ok":true,"payload":{"artifact":{"id":"synthetic-video","type":"video","mimeType":"video/mp4","download":{"mode":"url"}},"url":"$videoPath"}}""")
          }
        }
      val normal = server.server.dispatcher
      server.server.dispatcher =
        object : Dispatcher() {
          override fun dispatch(request: RecordedRequest): MockResponse {
            if (request.path == videoPath) {
              assertEquals(cookie.get(), request.getHeader("Cookie"))
              return MockResponse().setHeader("Content-Type", "video/mp4").setBody(Buffer().write(videoBytes))
            }
            val supplied = request.getHeader(if (basicProxy) "Authorization" else "Cookie").orEmpty()
            upgrades.trySend(supplied).getOrThrow()
            if (rotated.get() && supplied != (if (basicProxy) basic else "session=rotated")) {
              return MockResponse()
                .setResponseCode(401)
                .addHeader("Content-Type", "text/html")
                .addHeader("Set-Cookie", "session=; Max-Age=0; Secure")
            }
            return normal.dispatch(request)
          }
        }
      val authorization =
        if (basicProxy) {
          GatewayBasicProxyAuthorization(GatewayEndpoint.manual("localhost", server.port, true), GatewayProxyCredentials("synthetic", "proxy"), isCurrent = { true })
        } else {
          BrowserSessionAuthorization(
            server.server.url("/"),
            { cookie.get() },
            { true },
            { _, values -> if (values.any { "Max-Age=0" in it }) cookie.set(null) },
          )
        }
      val harness =
        createReconnectHarness(
          lifecycleDispatcher = dispatcher,
          onConnected = { connected.trySend(Unit) },
          onEvent = { event, _ -> if (event == "activity-observed") activity.complete(Unit) },
          ingressAuthorizationProvider = { authorization },
        )

      suspend fun advanceDelay() {
        val delay = withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { dispatcher.awaitNextDelayRegistration() }
        ShadowSystemClock.advanceBy(Duration.ofMillis(delay))
        dispatcher.advanceRegisteredTimeBy(delay)
      }
      try {
        connectSession(harness.session, server.port, role = "operator", scopes = listOf("operator.read"), tls = GatewayTlsParams(expectedFingerprint = tls.fingerprint, requireSystemTrust = basicProxy))
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { connected.receive() }
        assertEquals(if (basicProxy) basic else "session=initial", withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { upgrades.receive() })
        server.sockets.first().send("""{"type":"event","event":"activity-observed","payload":{}}""")
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { activity.await() }
        var afterDownloadDelayMs: Long? = null
        if (!basicProxy) {
          val stream = harness.session.loadMediaArtifact(null, "main", "main", "synthetic-video", GatewayMediaKind.Video) as GatewayLoadedMedia.Streaming
          val request =
            Request
              .Builder()
              .url(stream.url)
              .apply { stream.headers.forEach { (name, value) -> header(name, value) } }
              .build()
          stream.client.newCall(request).execute().use { response ->
            assertEquals(200, response.code)
            assertTrue(response.body.source().request(1))
            monitor = launch(dispatcher) { harness.session.monitorActiveReplyConnection() }
            repeat(3) { advanceDelay() }
            afterDownloadDelayMs = withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { dispatcher.awaitNextDelayRegistration() }
            assertFalse("An active video body must not trigger quiet probes", quietSent.isCompleted)
            assertArrayEquals(videoBytes, response.body.bytes())
          }
        }
        cookie.set("session=rotated")
        rotated.set(true)
        if (monitor == null) monitor = launch(dispatcher) { harness.session.monitorActiveReplyConnection() }
        val nextDelay = afterDownloadDelayMs
        if (nextDelay == null) {
          advanceDelay()
        } else {
          ShadowSystemClock.advanceBy(Duration.ofMillis(nextDelay))
          dispatcher.advanceRegisteredTimeBy(nextDelay)
        }
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { quietSent.await() }
        advanceDelay()
        assertEquals("The comparison must use current proxy authorization", if (basicProxy) basic else "session=rotated", withTimeoutOrNull(LIFECYCLE_TEST_TIMEOUT_MS) { upgrades.receive() })
        val probe = readField<Job>(readField<Any>(harness.session, "currentConnection"), "networkRestoreProbe")
        advanceDelay()
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) {
          probe.join()
          val reconnected = async { connected.receive() }
          val retry = async { dispatcher.advanceNextTimeout() }
          try {
            select<Unit> {
              reconnected.onAwait { }
              retry.onAwait { reconnected.await() }
            }
          } finally {
            retry.cancelAndJoin()
            reconnected.cancelAndJoin()
          }
        }
        assertEquals(if (basicProxy) basic else "session=rotated", withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { upgrades.receive() })
        assertEquals("session=rotated", cookie.get())
        assertTrue(harness.session.isReady())
      } finally {
        monitor?.cancelAndJoin()
        shutdownReconnectHarness(harness, server)
        connected.close()
        upgrades.close()
        FixtureGatewayTls.defaultTrust = null
      }
    }

  @Test
  fun quietReplyComparisonReleasesStalledUpgradeAtTheProbeDeadline() =
    runBlocking {
      for (action in listOf("expiry", "foreground", "network")) {
        val dispatcher = ReconnectTestDispatcher()
        val connected = Channel<Unit>(Channel.UNLIMITED)
        val activityObserved = CompletableDeferred<Unit>()
        val quietSent = CompletableDeferred<Unit>()
        val explicitSent = CompletableDeferred<Unit>()
        val freshStalled = CompletableDeferred<Unit>()
        val freshRetried = CompletableDeferred<Unit>()
        val freshClosed = CompletableDeferred<Unit>()
        val dials = AtomicInteger()
        var monitor: Job? = null
        val server =
          startGatewayServer(json = Json) { socket, id, method ->
            when (method) {
              "connect" -> socket.send(connectResponseFrame(id, methods = setOf("health.ping")))
              "health.ping" -> quietSent.complete(Unit)
              "health" -> explicitSent.complete(Unit)
            }
          }
        val harness =
          createReconnectHarness(
            lifecycleDispatcher = dispatcher,
            onConnected = { connected.trySend(Unit) },
            onEvent = { event, _ -> if (event == "activity-observed") activityObserved.complete(Unit) },
            webSocketFactory = { client, request, listener ->
              if (dials.incrementAndGet() == 2) {
                client.newWebSocket(
                  request,
                  object : WebSocketListener() {
                    override fun onFailure(
                      webSocket: WebSocket,
                      t: Throwable,
                      response: Response?,
                    ) {
                      listener.onFailure(webSocket, t, response)
                      freshClosed.complete(Unit)
                    }
                  },
                )
              } else {
                client.newWebSocket(request, listener)
              }
            },
          )

        suspend fun advanceDelay() {
          val delay = withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { dispatcher.awaitNextDelayRegistration() }
          ShadowSystemClock.advanceBy(Duration.ofMillis(delay))
          dispatcher.advanceRegisteredTimeBy(delay)
        }
        try {
          connectSession(harness.session, server.port)
          withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { connected.receive() }
          server.sockets.first().send("""{"type":"event","event":"activity-observed","payload":{}}""")
          withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { activityObserved.await() }
          val normal = server.server.dispatcher
          val attempts = AtomicInteger()
          server.server.dispatcher =
            object : Dispatcher() {
              override fun dispatch(request: RecordedRequest): MockResponse {
                if (attempts.incrementAndGet() == 1) {
                  freshStalled.complete(Unit)
                  return MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE)
                }
                freshRetried.complete(Unit)
                return normal.dispatch(request)
              }
            }
          monitor = launch(dispatcher) { harness.session.monitorActiveReplyConnection() }
          advanceDelay()
          withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { quietSent.await() }
          advanceDelay()
          withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { freshStalled.await() }
          val connection = readField<Any>(harness.session, "currentConnection")
          val quietOwner = readField<Job>(connection, "networkRestoreProbe")
          val budget =
            try {
              withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { dispatcher.awaitNextTimeoutRegistration() }
            } catch (error: kotlinx.coroutines.TimeoutCancellationException) {
              throw AssertionError("Quiet comparison accepted a stalled upgrade without the existing RPC budget", error)
            }
          assertEquals(15_000L, budget.delayMs)
          if (action == "expiry") {
            ShadowSystemClock.advanceBy(Duration.ofMillis(budget.delayMs))
            dispatcher.advanceRegisteredTimeBy(budget.delayMs)
            withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { freshClosed.await() }
            withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { quietOwner.join() }
            assertTrue("A failed fresh comparison must retain the old connection", harness.session.isReady())
            assertFalse(quietOwner.isActive)
            advanceDelay()
            advanceDelay()
            withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { freshRetried.await() }
            assertEquals(3, dials.get())
          } else {
            if (action == "foreground") harness.session.checkConnectionOnForeground() else harness.session.retryAfterNetworkRestore()
            val explicitOwner = readField<Job>(connection, "networkRestoreProbe")
            assertTrue("Explicit recovery must replace a quiet-only check", explicitOwner !== quietOwner)
            withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { budget.disposed.await() }
            withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { freshClosed.await() }
            withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { explicitSent.await() }
            monitor.cancelAndJoin()
            monitor = null
            val explicitBudget = withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { dispatcher.awaitNextTimeoutRegistration() }
            assertEquals(15_000L, explicitBudget.delayMs)
            ShadowSystemClock.advanceBy(Duration.ofMillis(explicitBudget.delayMs))
            dispatcher.advanceRegisteredTimeBy(explicitBudget.delayMs)
            withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { connected.receive() }
            assertTrue(harness.session.isReady())
          }
        } finally {
          monitor?.cancelAndJoin()
          connected.close()
          shutdownReconnectHarness(harness, server)
        }
      }
    }

  @Test
  fun activeReplyRecoveryRequiresAValidFreshGatewayWithoutInterruptingOtherWork() =
    runBlocking {
      for (scenario in listOf("silent", "responding", "invalid-fresh", "pending-write", "partial-frame", "fresh-silent", "fresh-refused")) {
        val dispatcher = ReconnectTestDispatcher()
        val ready = CompletableDeferred<Unit>()
        val freshResponse = CompletableDeferred<Unit>()
        val comparisonWork = CompletableDeferred<Job>()
        val freshClosed = CompletableDeferred<Unit>()
        val activityObserved = CompletableDeferred<Unit>()
        val oldResponse = CompletableDeferred<Unit>()
        val oldProbeSent = CompletableDeferred<Unit>()
        val probing = AtomicBoolean()
        val closedAt = CompletableDeferred<Long>()
        val dials = AtomicInteger()
        val throttle = AtomicBoolean()
        val readWaiting = Channel<Unit>(Channel.UNLIMITED)
        val allowRead = Semaphore(0)
        var pendingWrite: Job? = null
        var monitor: Job? = null
        lateinit var harness: ReconnectHarness
        val server =
          startGatewayServer(json = Json) { socket, id, method ->
            when (method) {
              "connect" -> {
                socket.send(connectResponseFrame(id, methods = setOf("health.ping")))
              }

              "health", "health.ping" -> {
                oldProbeSent.complete(Unit)
                if (scenario == "responding") socket.send("""{"type":"res","id":"$id","ok":true,"payload":{}}""")
              }
            }
          }
        harness =
          createReconnectHarness(
            lifecycleDispatcher = dispatcher,
            onConnected = { ready.complete(Unit) },
            onEvent = { event, _ -> if (event == "activity-observed") activityObserved.complete(Unit) },
            webSocketFactory = { client, request, listener ->
              val dial = dials.incrementAndGet()
              if (dial == 2) dispatcher.currentJob?.let { comparisonWork.complete(it) }
              if (dial == 2 && scenario == "fresh-refused") {
                freshResponse.complete(Unit)
                throw IOException("Fresh connection refused")
              }
              val transport =
                if (dial == 1 && scenario == "partial-frame") {
                  client.withPausedSocketReads(throttle, readWaiting, allowRead)
                } else {
                  client
                }
              transport.newWebSocket(
                request,
                object : WebSocketListener() {
                  override fun onOpen(
                    webSocket: WebSocket,
                    response: Response,
                  ) = listener.onOpen(webSocket, response)

                  override fun onMessage(
                    webSocket: WebSocket,
                    text: String,
                  ) {
                    if (dial == 2 && scenario == "fresh-silent") {
                      freshResponse.complete(Unit)
                      return
                    }
                    if (dial == 2 && scenario == "pending-write") {
                      pendingWrite =
                        launch(start = CoroutineStart.UNDISPATCHED) {
                          runCatching { harness.session.request("unclassified.get", "{}") }
                        }
                    }
                    if (dial == 1 && probing.get()) oldResponse.complete(Unit)
                    listener.onMessage(
                      webSocket,
                      if (dial == 2 && scenario == "invalid-fresh") {
                        """{"type":"event","event":"connect.challenge","payload":{"nonce":"","ts":1}}"""
                      } else {
                        text
                      },
                    )
                    if (dial == 2) freshResponse.complete(Unit)
                  }

                  override fun onFailure(
                    webSocket: WebSocket,
                    t: Throwable,
                    response: Response?,
                  ) {
                    if (dial == 1) closedAt.complete(dispatcher.nowMs)
                    if (dial == 2) freshClosed.complete(Unit)
                    listener.onFailure(webSocket, t, response)
                  }

                  override fun onClosing(
                    webSocket: WebSocket,
                    code: Int,
                    reason: String,
                  ) = listener.onClosing(webSocket, code, reason)

                  override fun onClosed(
                    webSocket: WebSocket,
                    code: Int,
                    reason: String,
                  ) {
                    if (dial == 1) closedAt.complete(dispatcher.nowMs)
                    if (dial == 2) freshClosed.complete(Unit)
                    listener.onClosed(webSocket, code, reason)
                  }
                },
              )
            },
          )
        try {
          connectSession(harness.session, server.port)
          withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { ready.await() }
          server.sockets.first().send("""{"type":"event","event":"activity-observed","payload":{}}""")
          withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { activityObserved.await() }
          if (scenario == "partial-frame") {
            throttle.set(true)
            server.sockets.first().send("""{"type":"event","event":"slow-live","payload":{"text":"""" + "x".repeat(65_536) + """"}}""")
            withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { readWaiting.receive() }
          }
          probing.set(true)
          val connection = readField<Any>(harness.session, "currentConnection")
          monitor = launch(dispatcher) { harness.session.monitorActiveReplyConnection() }
          val quiet = withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { dispatcher.awaitNextDelayRegistration() }
          ShadowSystemClock.advanceBy(Duration.ofMillis(quiet))
          dispatcher.advanceRegisteredTimeBy(quiet)
          withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { oldProbeSent.await() }
          val probe = readField<Job?>(connection, "networkRestoreProbe")
          if (scenario == "responding") {
            withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { oldResponse.await() }
            withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { probe?.join() }
          } else {
            checkNotNull(probe)
            val grace = withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { dispatcher.awaitNextDelayRegistration() }
            if (scenario == "partial-frame") {
              ShadowSystemClock.advanceBy(Duration.ofMillis(1))
              allowRead.release()
              withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { readWaiting.receive() }
            } else {
              ShadowSystemClock.advanceBy(Duration.ofMillis(grace))
              dispatcher.advanceRegisteredTimeBy(grace)
              withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { freshResponse.await() }
              if (scenario == "fresh-silent") {
                probe.cancel()
              } else {
                val comparison = withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { comparisonWork.await() }
                if (scenario != "invalid-fresh" && scenario != "fresh-refused") {
                  val pacing = withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { dispatcher.awaitNextDelayRegistration() }
                  ShadowSystemClock.advanceBy(Duration.ofMillis(pacing))
                  dispatcher.advanceRegisteredTimeBy(pacing)
                }
                withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { comparison.join() }
                if (scenario != "silent") probe.cancel()
              }
              if (scenario != "fresh-refused") withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { freshClosed.await() }
            }
            withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { probe.join() }
          }
          if (scenario == "silent") {
            val retiredAfterMs = withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { closedAt.await() }
            assertTrue("Silent transport took $retiredAfterMs ms to retire", retiredAfterMs <= 5_000)
          } else {
            assertFalse("$scenario must keep the current transport", closedAt.isCompleted)
            assertTrue(harness.session.isReady())
          }
          if (scenario == "responding" || scenario == "partial-frame") assertEquals(1, dials.get())
          if (scenario in listOf("invalid-fresh", "pending-write", "fresh-silent", "fresh-refused")) assertEquals(2, dials.get())
        } finally {
          monitor?.cancelAndJoin()
          throttle.set(false)
          allowRead.release()
          pendingWrite?.cancelAndJoin()
          shutdownReconnectHarness(harness, server)
          readWaiting.close()
        }
      }
    }

  @Test
  fun networkAttachmentKeepsTransportAfterAnyPeerResponse() =
    runBlocking {
      for (response in listOf("success", "error", "event")) {
        val dispatcher = ReconnectTestDispatcher()
        val connected = CompletableDeferred<Unit>()
        val probe = CompletableDeferred<Pair<WebSocket, String>>()
        val server =
          startGatewayServer(json = Json) { socket, id, method ->
            when (method) {
              "connect" -> socket.send(connectResponseFrame(id))
              "health" -> probe.complete(socket to id)
            }
          }
        val harness =
          createReconnectHarness(
            lifecycleDispatcher = dispatcher,
            onConnected = { connected.complete(Unit) },
          )
        try {
          connectSession(harness.session, server.port)
          withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { connected.await() }
          harness.session.retryAfterNetworkRestore()
          val (socket, id) = withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { probe.await() }
          val timeout = withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { dispatcher.awaitNextTimeoutRegistration() }
          when (response) {
            "success" -> socket.send("""{"type":"res","id":"$id","ok":true,"payload":{"ok":true}}""")
            "error" -> socket.send("""{"type":"res","id":"$id","ok":false,"error":{"code":"FORBIDDEN","message":"not allowed"}}""")
            "event" -> socket.send("""{"type":"event","event":"probe-settled","payload":{}}""")
          }
          withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { timeout.disposed.await() }
          dispatcher.advanceRegisteredTimeBy(timeout.delayMs)
          assertTrue("Peer response $response must keep the socket ready", harness.session.isReady())
          assertEquals(1, server.requestCount)
        } finally {
          shutdownReconnectHarness(harness, server)
        }
      }
    }

  @Test
  fun networkProbeCannotRetireAReplacementEndpoint() =
    runBlocking {
      val dispatcher = ReconnectTestDispatcher()
      val connected = Channel<Unit>(Channel.UNLIMITED)
      val probe = CompletableDeferred<Unit>()
      val oldServer =
        startGatewayServer(json = Json) { socket, id, method ->
          when (method) {
            "connect" -> socket.send(connectResponseFrame(id))
            "health" -> probe.complete(Unit)
          }
        }
      val newServer =
        startGatewayServer(json = Json) { socket, id, method ->
          if (method == "connect") {
            socket.send(connectResponseFrame(id))
          } else {
            socket.send("""{"type":"res","id":"$id","ok":true,"payload":{"ok":true}}""")
          }
        }
      val harness =
        createReconnectHarness(
          lifecycleDispatcher = dispatcher,
          onConnected = { connected.trySend(Unit) },
        )
      try {
        connectSession(harness.session, oldServer.port)
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { connected.receive() }
        harness.session.retryAfterNetworkRestore()
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { probe.await() }
        val timeout = withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { dispatcher.awaitNextTimeoutRegistration() }
        connectSession(harness.session, newServer.port)
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { connected.receive() }
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { timeout.disposed.await() }
        dispatcher.advanceRegisteredTimeBy(timeout.delayMs)
        assertTrue(harness.session.isReady())
        assertEquals("manual|127.0.0.1|${newServer.port}", harness.session.currentEndpointStableId())
        assertEquals("""{"ok":true}""", harness.session.request("health", "{}", timeoutMs = 2_000))
        assertEquals(1, oldServer.requestCount)
        assertEquals(1, newServer.requestCount)
      } finally {
        connected.close()
        shutdownReconnectHarness(harness, oldServer, newServer)
      }
    }

  @Test
  fun networkAttachmentPreservesHandshakeAndDisconnectedState() =
    runBlocking {
      val connected = CompletableDeferred<Unit>()
      val handshake = CompletableDeferred<Pair<WebSocket, String>>()
      val server =
        startGatewayServer(json = Json) { socket, id, method ->
          if (method == "connect") handshake.complete(socket to id)
        }
      val harness = createReconnectHarness(onConnected = { connected.complete(Unit) })
      try {
        connectSession(harness.session, server.port)
        val (socket, id) = withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { handshake.await() }
        repeat(3) { harness.session.retryAfterNetworkRestore() }
        socket.send(connectResponseFrame(id))
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { connected.await() }
        assertTrue("An unrelated available network must preserve the open handshake", harness.session.isReady())
        assertEquals(1, server.requestFrames.size)
        assertEquals(1, server.requestCount)
        harness.session.disconnectAndJoin()
        harness.session.retryAfterNetworkRestore()
        assertFalse(harness.session.isReady())
        assertNull(harness.session.currentEndpointStableId())
        assertEquals(1, server.requestCount)
      } finally {
        shutdownReconnectHarness(harness, server)
      }
    }

  @Test
  fun persistentFailuresKeepBackgroundBackoffAndShortenForegroundRetries() =
    runBlocking {
      val dispatcher = ReconnectTestDispatcher()
      val foreground = AtomicBoolean(false)
      val starts = ConcurrentLinkedQueue<Long>()
      val eighthAttempt = CompletableDeferred<Unit>()
      val server = startGatewayServer(json = Json) { _, _, _ -> }
      server.server.dispatcher =
        object : Dispatcher() {
          override fun dispatch(request: RecordedRequest): MockResponse = MockResponse().setResponseCode(503)
        }
      val harness =
        createReconnectHarness(
          lifecycleDispatcher = dispatcher,
          isForeground = foreground::get,
          onDisconnected = { message ->
            if (message == "Connecting…" || message == "Reconnecting…") {
              starts += dispatcher.nowMs
              if (starts.size == 8) eighthAttempt.complete(Unit)
            }
          },
        )
      try {
        connectSession(harness.session, server.port)
        withTimeout(60_000) {
          repeat(7) { dispatcher.advanceNextTimeout() }
          eighthAttempt.await()
        }
        val attempts = starts.toList()
        val intervalMs = attempts[7] - attempts[6]
        assertTrue("Persistent per-session attempt interval was ${intervalMs}ms", intervalMs > 9_000)
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) {
          val pendingBackgroundRetry = dispatcher.awaitNextTimeoutRegistration()
          foreground.set(true)
          dispatcher.advanceRegisteredTimeBy(pendingBackgroundRetry.delayMs)
          repeat(3) { index ->
            val retry = dispatcher.awaitNextTimeoutRegistration()
            assertTrue("Visible chat retry was ${retry.delayMs}ms", retry.delayMs in 5_000L..8_000L)
            if (index == 2) foreground.set(false)
            dispatcher.advanceRegisteredTimeBy(retry.delayMs)
          }
          val backgroundRetry = dispatcher.awaitNextTimeoutRegistration()
          assertTrue("Background retry was ${backgroundRetry.delayMs}ms", backgroundRetry.delayMs in 30_000L..60_000L)
        }
      } finally {
        shutdownReconnectHarness(harness, server)
      }
    }

  @Test
  fun onlyTimeAfterHelloCountsTowardStableReconnect() =
    runBlocking {
      val dispatcher = ReconnectTestDispatcher()
      val ready = Channel<Unit>(Channel.UNLIMITED)
      val server =
        startGatewayServer(json = Json) { socket, id, method ->
          if (method == "connect") {
            ShadowSystemClock.advanceBy(Duration.ofSeconds(10))
            socket.send(connectResponseFrame(id))
          }
        }
      val harness = createReconnectHarness(onConnected = { ready.trySend(Unit) }, lifecycleDispatcher = dispatcher)
      try {
        connectSession(harness.session, server.port)
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) {
          ready.receive()
          for (attempt in listOf(1, 2, 1)) {
            val start = dispatcher.nowMs
            server.sockets.last().close(1012, "restart")
            dispatcher.advanceNextTimeout()
            ready.receive()
            assertEquals(gatewayReconnectDelayMs(attempt), dispatcher.nowMs - start)
            if (attempt == 2) {
              harness.session.reconnect()
              ready.receive()
            }
          }
          ShadowSystemClock.advanceBy(Duration.ofSeconds(10))
          server.sockets.last().close(1012, "restart")
          ready.receive() // No retry clock advance after a stable connection.
        }
      } finally {
        shutdownReconnectHarness(harness, server)
      }
    }

  @Test
  fun gatewayThatClosesRightAfterHelloGetsTheRetryLadder() =
    runBlocking {
      val dispatcher = ReconnectTestDispatcher()
      val starts = ConcurrentLinkedQueue<Long>()
      val fourthAttempt = CompletableDeferred<Unit>()
      val server =
        startGatewayServer(json = Json) { socket, id, method ->
          if (method == "connect") {
            socket.send(connectResponseFrame(id))
            socket.close(1012, "service restart")
          }
        }
      val harness =
        createReconnectHarness(
          lifecycleDispatcher = dispatcher,
          onDisconnected = { message ->
            if (message == "Connecting…" || message == "Reconnecting…") {
              starts += dispatcher.nowMs
              if (starts.size == 4) fourthAttempt.complete(Unit)
            }
          },
        )
      try {
        connectSession(harness.session, server.port)
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) {
          repeat(3) { dispatcher.advanceNextTimeout() }
          fourthAttempt.await()
        }
        val spanMs = starts.toList()[3] - starts.toList()[0]
        assertTrue("Three hello-then-close cycles took ${spanMs}ms of backoff", spanMs >= 3_000)
      } finally {
        shutdownReconnectHarness(harness, server)
      }
    }

  @Test
  fun manualReconnectResetsTheSameRetryLadder() = assertWakeResetsRetryLadder(manual = true)

  @Test
  fun networkAttachmentResetsTheSameRetryLadder() = assertWakeResetsRetryLadder(manual = false)

  private fun assertWakeResetsRetryLadder(manual: Boolean) =
    runBlocking {
      val dispatcher = ReconnectTestDispatcher()
      val fourthAttempt = CompletableDeferred<Unit>()
      val fifthAttempt = CompletableDeferred<Unit>()
      val sixthAttempt = CompletableDeferred<Unit>()
      val starts = ConcurrentLinkedQueue<Long>()
      val server = startGatewayServer(json = Json) { _, _, _ -> }
      server.server.dispatcher =
        object : Dispatcher() {
          override fun dispatch(request: RecordedRequest): MockResponse = MockResponse().setResponseCode(503)
        }
      val harness =
        createReconnectHarness(
          lifecycleDispatcher = dispatcher,
          onDisconnected = { message ->
            if (message == "Connecting…" || message == "Reconnecting…") {
              starts += dispatcher.nowMs
              when (starts.size) {
                4 -> fourthAttempt.complete(Unit)
                5 -> fifthAttempt.complete(Unit)
                6 -> sixthAttempt.complete(Unit)
              }
            }
          },
        )
      try {
        connectSession(harness.session, server.port)
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) {
          repeat(3) { dispatcher.advanceNextTimeout() }
          fourthAttempt.await()
        }
        val wokeAtMs = dispatcher.nowMs
        if (manual) harness.session.reconnect() else harness.session.retryAfterNetworkRestore()
        // The wake starts an immediate attempt; its failure gets the initial 595ms wait,
        // not the old target's next multi-second slot. No new loop is introduced.
        withTimeout(2_000) {
          // The fifth attempt proves the wake disposed any fourth-attempt timer before advancing.
          fifthAttempt.await()
          dispatcher.advanceNextTimeout()
          sixthAttempt.await()
        }
        val intervalMs = starts.toList()[5] - wokeAtMs
        assertTrue("Wake-to-sixth-attempt interval was ${intervalMs}ms", intervalMs < 2_000)
      } finally {
        shutdownReconnectHarness(harness, server)
      }
    }

  @Test
  fun serverAcknowledgesPeerCloseBeforeTeardown() =
    runBlocking {
      val opened = CompletableDeferred<Unit>()
      val peerClosed = CompletableDeferred<Pair<Int, String>>()
      val serverClosed = CompletableDeferred<Unit>()
      val terminalCallbacks = AtomicInteger()
      val server =
        startGatewayServer(
          json = Json,
          onClosed = {
            terminalCallbacks.incrementAndGet()
            serverClosed.complete(Unit)
          },
        ) { _, _, _ -> }
      val client = OkHttpClient()
      val socket =
        client.newWebSocket(
          Request.Builder().url("ws://127.0.0.1:${server.port}/").build(),
          object : WebSocketListener() {
            override fun onOpen(
              webSocket: WebSocket,
              response: Response,
            ) {
              opened.complete(Unit)
            }

            override fun onClosed(
              webSocket: WebSocket,
              code: Int,
              reason: String,
            ) {
              peerClosed.complete(code to reason)
            }

            override fun onFailure(
              webSocket: WebSocket,
              t: Throwable,
              response: Response?,
            ) {
              opened.completeExceptionally(t)
              peerClosed.completeExceptionally(t)
            }
          },
        )

      try {
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { opened.await() }
        assertTrue(socket.close(1000, "test complete"))
        assertEquals(1000 to "test complete", withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { peerClosed.await() })
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { serverClosed.await() }
        server.shutdown()
        assertEquals(1, terminalCallbacks.get())
      } finally {
        // A missing acknowledgment must fail the test without leaving the server writer open.
        server.sockets.forEach { it.close(1000, "test complete") }
        socket.cancel()
        client.dispatcher.executorService.shutdown()
        client.connectionPool.evictAll()
        server.shutdown()
      }
    }

  @Test
  fun streamDeltasBecomeLocalSnapshotsAndMissingBaselinesReconnect() =
    runBlocking {
      val json = Json { ignoreUnknownKeys = true }
      val connections = Channel<Unit>(Channel.UNLIMITED)
      val events = Channel<Pair<String, String?>>(Channel.UNLIMITED)
      val server =
        startGatewayServer(json = json) { webSocket, id, method ->
          if (method == "connect") webSocket.send(connectResponseFrame(id))
        }
      val harness =
        createReconnectHarness(
          onConnected = { connections.trySend(Unit).getOrThrow() },
          onEvent = { event, payload -> events.trySend(event to payload).getOrThrow() },
        )

      suspend fun nextEvent(): Pair<String, String?> = withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { events.receive() }

      fun send(
        event: String,
        payload: String,
      ) {
        checkNotNull(server.sockets.lastOrNull()).send("""{"type":"event","event":"$event","payload":$payload}""")
      }
      try {
        val refs = "session-event-field-refs"
        connectSession(harness.session, server.port, caps = listOf(refs, "session-row-deltas"))
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { connections.receive() }
        val patch = """{"session":{"key":"main","version":2,"base":1,"set":{},"remove":[]},"sessionFieldRefs":[11,35,46]}"""
        send("session.message", patch)
        assertEquals("session.message" to patch, nextEvent())
        connectSession(harness.session, server.port, caps = listOf(refs))
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { connections.receive() }
        send("sessions.changed", """{"session":{"label":"Notes","key":"main","color":null},"sessionFieldRefs":[0,2]}""")
        val update = json.parseToJsonElement(checkNotNull(nextEvent().second)).jsonObject
        assertEquals("Notes", update.getValue("label").jsonPrimitive.content)
        assertEquals(kotlinx.serialization.json.JsonNull, update.getValue("color"))
        assertFalse("sessionFieldRefs" in update)
        send("chat", """{"runId":"run","sessionKey":"main","state":"delta","deltaText":"Hello","message":{"role":"assistant","content":[{"type":"text","text":"Hello"}]}}""")
        nextEvent()
        send("agent", """{"runId":"run","sessionKey":"main","stream":"assistant","data":{"text":"Item","delta":"Item"}}""")
        nextEvent()
        send("chat", """{"runId":"run","sessionKey":"main","state":"delta","deltaText":" world"}""")
        val chat = json.parseToJsonElement(checkNotNull(nextEvent().second)).jsonObject
        assertEquals(
          "Hello world",
          chat
            .getValue("message")
            .jsonObject
            .getValue("content")
            .jsonArray
            .first()
            .jsonObject
            .getValue("text")
            .jsonPrimitive.content,
        )
        send("agent", """{"runId":"run","sessionKey":"main","stream":"assistant","data":{"delta":" tail"}}""")
        val agent = json.parseToJsonElement(checkNotNull(nextEvent().second)).jsonObject
        assertEquals(
          "Item tail",
          agent
            .getValue("data")
            .jsonObject
            .getValue("text")
            .jsonPrimitive.content,
        )

        harness.session.reconnect()
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { connections.receive() }
        send("chat", """{"runId":"run","sessionKey":"main","state":"delta","deltaText":" suffix without baseline"}""")
        assertEquals("seqGap" to null, nextEvent())
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { connections.receive() }
        send("chat", """{"runId":"run","sessionKey":"main","state":"delta","deltaText":"ignored","message":{"role":"assistant","content":[{"type":"text","text":"New baseline"}]}}""")
        val reattached = json.parseToJsonElement(checkNotNull(nextEvent().second)).jsonObject
        assertEquals(
          "New baseline",
          reattached
            .getValue("message")
            .jsonObject
            .getValue("content")
            .jsonArray
            .first()
            .jsonObject
            .getValue("text")
            .jsonPrimitive.content,
        )
      } finally {
        shutdownReconnectHarness(harness, server)
      }
    }

  @Test
  fun gappedChatTerminalsSettleBeforeRecoveryAndCanDisconnect() =
    runBlocking {
      val json = Json { ignoreUnknownKeys = true }
      val connections = Channel<Unit>(Channel.UNLIMITED)
      val events = Channel<Pair<String, String?>>(Channel.UNLIMITED)
      val offline = CompletableDeferred<Unit>()
      val disconnectOnTerminal = AtomicBoolean()
      lateinit var session: GatewaySession
      val server =
        startGatewayServer(json = json) { webSocket, id, method ->
          if (method == "connect") webSocket.send(connectResponseFrame(id))
        }
      val harness =
        createReconnectHarness(
          onConnected = { connections.trySend(Unit).getOrThrow() },
          onDisconnected = { if (it == "Offline") offline.complete(Unit) },
          onEvent = { event, payload ->
            events.trySend(event to payload).getOrThrow()
            if (event == "chat" && disconnectOnTerminal.get()) session.disconnect()
          },
        )
      session = harness.session
      try {
        connectSession(session, server.port)
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { connections.receive() }
        for ((state, disconnect) in listOf("final" to false, "error" to false, "aborted" to false, "final" to true)) {
          disconnectOnTerminal.set(disconnect)
          val terminal = """{"runId":"run","sessionKey":"main","state":"$state","message":{"role":"assistant","content":[{"type":"text","text":"settled"}]}}"""
          val socket = checkNotNull(server.sockets.lastOrNull())
          socket.send("""{"type":"event","event":"health","payload":{},"seq":1}""")
          socket.send("""{"type":"event","event":"chat","payload":$terminal,"seq":3}""")
          assertEquals("health", withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { events.receive() }.first)
          assertEquals("chat" to terminal, withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { events.receive() })
          if (disconnect) {
            withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { offline.await() }
            assertTrue(events.tryReceive().isFailure)
            assertTrue(connections.tryReceive().isFailure)
          } else {
            assertEquals("seqGap" to null, withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { events.receive() })
            withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { connections.receive() }
          }
        }
      } finally {
        shutdownReconnectHarness(harness, server)
      }
    }

  @Test
  fun sequenceGapReconnectsWithoutAdmittingTheTriggeringEvent() =
    runBlocking {
      val json = Json { ignoreUnknownKeys = true }
      val connected = CompletableDeferred<Unit>()
      val reconnected = CompletableDeferred<Unit>()
      val received = ConcurrentLinkedQueue<String>()
      val server =
        startGatewayServer(json = json) { webSocket, id, method ->
          if (method == "connect") webSocket.send(connectResponseFrame(id))
        }
      val harness =
        createReconnectHarness(
          onConnected = { if (!connected.complete(Unit)) reconnected.complete(Unit) },
          onEvent = { event, payload ->
            val marker =
              payload?.let { value ->
                json
                  .parseToJsonElement(value)
                  .jsonObject["marker"]
                  ?.jsonPrimitive
                  ?.content
              }
            received += marker ?: event
          },
        )

      try {
        connectSession(harness.session, server.port)
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { connected.await() }
        val socket = checkNotNull(server.sockets.peek())
        socket.send("""{"type":"event","event":"health","payload":{"marker":"first"},"seq":41}""")
        socket.send("""{"type":"event","event":"health","payload":{"marker":"unsequenced"}}""")
        socket.send("""{"type":"event","event":"health","payload":{"marker":"contiguous"},"seq":42}""")
        socket.send("""{"type":"event","event":"health","payload":{"marker":"duplicate"},"seq":42}""")
        socket.send("""{"type":"event","event":"health","payload":{"marker":"older"},"seq":41}""")
        socket.send("""{"type":"event","event":"health","payload":{"marker":"after-older"},"seq":42}""")
        socket.send("""{"type":"event","event":"chat","payload":{"marker":"after-gap"},"seq":44}""")
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { reconnected.await() }

        assertEquals(
          listOf("first", "unsequenced", "contiguous", "duplicate", "older", "after-older", "seqGap"),
          received.toList(),
        )
      } finally {
        shutdownReconnectHarness(harness, server)
      }
    }

  @Test
  fun sequenceGapReconnectsWithoutInvokingTheTriggeringCommand() =
    runBlocking {
      val json = Json { ignoreUnknownKeys = true }
      val connected = CompletableDeferred<Unit>()
      val reconnected = CompletableDeferred<Unit>()
      val received = ConcurrentLinkedQueue<String>()
      val server =
        startGatewayServer(json = json) { webSocket, id, method ->
          if (method == "connect") webSocket.send(connectResponseFrame(id))
        }
      val harness =
        createReconnectHarness(
          onConnected = { if (!connected.complete(Unit)) reconnected.complete(Unit) },
          onEvent = { event, _ -> received += event },
          onInvoke = {
            received += "invoke"
            InvokeResult.ok("{}")
          },
        )

      try {
        connectSession(harness.session, server.port)
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { connected.await() }
        val socket = checkNotNull(server.sockets.peek())
        socket.send("""{"type":"event","event":"health","payload":{},"seq":1}""")
        socket.send(
          """{"type":"event","event":"node.invoke.request","payload":{"id":"gap-invoke","nodeId":"node-1","command":"calendar.events"},"seq":3}""",
        )
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { reconnected.await() }

        assertEquals(listOf("health", "seqGap"), received.toList())
      } finally {
        shutdownReconnectHarness(harness, server)
      }
    }

  @Test
  fun sequenceGapCallbackCannotAdmitAnEventAfterDisconnect() =
    runBlocking {
      val json = Json { ignoreUnknownKeys = true }
      val connected = CompletableDeferred<Unit>()
      val disconnected = CompletableDeferred<Unit>()
      val decision = CompletableDeferred<String>()
      val received = ConcurrentLinkedQueue<String>()
      var currentSession: GatewaySession? = null
      val server =
        startGatewayServer(json = json) { webSocket, id, method ->
          if (method == "connect") webSocket.send(connectResponseFrame(id))
        }
      val harness =
        createReconnectHarness(
          onConnected = { connected.complete(Unit) },
          onDisconnected = { disconnected.complete(Unit) },
          onEvent = { event, _ ->
            received += event
            if (event == "seqGap") {
              checkNotNull(currentSession).disconnect()
              decision.complete(event)
            } else if (event == "chat") {
              decision.complete(event)
            }
          },
        )
      currentSession = harness.session

      try {
        connectSession(harness.session, server.port)
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { connected.await() }
        val socket = checkNotNull(server.sockets.peek())
        socket.send("""{"type":"event","event":"health","payload":{},"seq":1}""")
        socket.send("""{"type":"event","event":"chat","payload":{},"seq":3}""")

        assertEquals("seqGap", withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { decision.await() })
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { disconnected.await() }
        assertEquals(listOf("health", "seqGap"), received.toList())
      } finally {
        shutdownReconnectHarness(harness, server)
      }
    }

  @Test
  fun sequenceTrackingStartsFreshAfterReconnect() =
    runBlocking {
      val json = Json { ignoreUnknownKeys = true }
      val firstConnected = CompletableDeferred<Unit>()
      val secondConnected = CompletableDeferred<Unit>()
      val firstSocketEvent = CompletableDeferred<Unit>()
      val thirdConnected = CompletableDeferred<Unit>()
      val connections = AtomicInteger()
      val received = ConcurrentLinkedQueue<String>()
      val server =
        startGatewayServer(json = json) { webSocket, id, method ->
          if (method == "connect") webSocket.send(connectResponseFrame(id))
        }
      val harness =
        createReconnectHarness(
          onConnected = {
            when (connections.incrementAndGet()) {
              1 -> firstConnected.complete(Unit)
              2 -> secondConnected.complete(Unit)
              else -> thirdConnected.complete(Unit)
            }
          },
          onEvent = { event, payload ->
            val marker =
              payload?.let { value ->
                json
                  .parseToJsonElement(value)
                  .jsonObject["marker"]
                  ?.jsonPrimitive
                  ?.content
              }
            received += marker ?: event
            if (marker == "first-socket") firstSocketEvent.complete(Unit)
          },
        )

      try {
        connectSession(harness.session, server.port)
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { firstConnected.await() }
        checkNotNull(server.sockets.peek())
          .send("""{"type":"event","event":"health","payload":{"marker":"first-socket"},"seq":1}""")
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { firstSocketEvent.await() }

        harness.session.reconnect()
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { secondConnected.await() }
        val secondSocket = checkNotNull(server.sockets.lastOrNull())
        secondSocket.send("""{"type":"event","event":"health","payload":{"marker":"second-first"},"seq":100}""")
        secondSocket.send("""{"type":"event","event":"chat","payload":{"marker":"second-after-gap"},"seq":102}""")
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { thirdConnected.await() }

        assertEquals(listOf("first-socket", "second-first", "seqGap"), received.toList())
      } finally {
        shutdownReconnectHarness(harness, server)
      }
    }

  @Test
  fun preUpgradeDeadlinePublishesFailureWithoutWaitingForTheTransportCallback() =
    runBlocking {
      val created = CompletableDeferred<Pair<WebSocket, WebSocketListener>>()
      val replacementCreated = CompletableDeferred<Pair<WebSocket, WebSocketListener>>()
      val reconnected = CompletableDeferred<Unit>()
      val failure = CompletableDeferred<ErrorShape>()
      val attempts = AtomicInteger()
      val sends = AtomicInteger()
      val cancellations = AtomicInteger()
      val connected = AtomicInteger()
      val harness =
        createReconnectHarness(
          connectTimeoutMs = 2_000,
          onConnected = {
            connected.incrementAndGet()
            reconnected.complete(Unit)
          },
          webSocketFactory = { _, request, listener ->
            attempts.incrementAndGet()
            val socket =
              object : WebSocket {
                override fun request(): Request = request

                override fun queueSize(): Long = 0

                override fun send(text: String): Boolean {
                  sends.incrementAndGet()
                  val frame = Json.parseToJsonElement(text).jsonObject
                  if (frame["method"]?.jsonPrimitive?.content == "connect") {
                    listener.onMessage(this, connectResponseFrame(frame.getValue("id").jsonPrimitive.content))
                  }
                  return true
                }

                override fun send(bytes: ByteString): Boolean = true.also { sends.incrementAndGet() }

                override fun close(
                  code: Int,
                  reason: String?,
                ): Boolean = true

                override fun cancel() {
                  cancellations.incrementAndGet()
                }
              }
            if (!created.complete(socket to listener)) replacementCreated.complete(socket to listener)
            socket
          },
          onConnectFailure = { error, _ -> failure.complete(error) },
        )
      var transport: Pair<WebSocket, WebSocketListener>? = null
      try {
        connectSession(harness.session, 18789)
        transport = withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { created.await() }
        assertEquals(
          "NETWORK_UNREACHABLE",
          withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { failure.await() }.code,
        )
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) {
          while (cancellations.get() == 0) delay(10)
        }
        repeat(3) { connectSession(harness.session, 18790) }
        assertEquals(1, attempts.get())
        val (socket, listener) = checkNotNull(transport)
        listener.onOpen(
          socket,
          Response
            .Builder()
            .request(socket.request())
            .protocol(Protocol.HTTP_1_1)
            .code(101)
            .message("Upgrade")
            .build(),
        )
        listener.onMessage(socket, LIFECYCLE_CONNECT_CHALLENGE_FRAME)
        assertEquals(0, connected.get())
        assertEquals(0, sends.get())
        listener.onFailure(socket, IOException("cancelled"), null)
        val replacement = withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { replacementCreated.await() }
        transport = replacement
        replacement.second.onOpen(
          replacement.first,
          Response
            .Builder()
            .request(replacement.first.request())
            .protocol(Protocol.HTTP_1_1)
            .code(101)
            .message("Upgrade")
            .build(),
        )
        replacement.second.onMessage(replacement.first, LIFECYCLE_CONNECT_CHALLENGE_FRAME)
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { reconnected.await() }
        assertEquals(2, attempts.get())
        assertEquals(1, connected.get())
      } finally {
        harness.session.disconnect()
        transport?.let { (socket, listener) -> listener.onFailure(socket, IOException("cancelled"), null) }
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { harness.session.disconnectAndJoin() }
        harness.sessionJob.cancelAndJoin()
      }
    }

  @Test
  fun replacementCleanupDeadlineIsVisibleUnlessExplicitlyDisconnected() =
    runBlocking {
      for (disconnectBeforeDeadline in listOf(false, true)) {
        val created = CompletableDeferred<Pair<WebSocket, WebSocketListener>>()
        val failure = CompletableDeferred<ErrorShape>()
        val attempts = AtomicInteger()
        val harness =
          createReconnectHarness(
            connectTimeoutMs = 2_000,
            webSocketFactory = { _, request, listener ->
              attempts.incrementAndGet()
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

                  override fun cancel() = Unit
                }
              created.complete(socket to listener)
              socket
            },
            onConnectFailure = { error, _ -> failure.complete(error) },
          )
        var transport: Pair<WebSocket, WebSocketListener>? = null
        try {
          connectSession(harness.session, 18789)
          transport = withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { created.await() }
          connectSession(harness.session, 18790)
          assertFalse(failure.isCompleted)
          if (disconnectBeforeDeadline) harness.session.disconnect()

          if (disconnectBeforeDeadline) {
            assertNull(withTimeoutOrNull(2_500) { failure.await() })
          } else {
            assertEquals("transport-cleanup", withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { failure.await() }.details?.reason)
          }
          assertEquals(1, attempts.get())
        } finally {
          harness.session.disconnect()
          transport?.let { (socket, listener) -> listener.onFailure(socket, IOException("cancelled"), null) }
          withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { harness.session.disconnectAndJoin() }
          harness.sessionJob.cancelAndJoin()
        }
      }
    }

  @Test
  fun realUpgradeThatNeverRespondsProducesTypedNetworkTimeout() =
    runBlocking {
      val server = MockWebServer()
      server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE))
      server.start()
      val failure = CompletableDeferred<ErrorShape>()
      val harness =
        createReconnectHarness(connectTimeoutMs = 2_000) { error, _ -> failure.complete(error) }
      try {
        connectSession(harness.session, server.port)
        val error = withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { failure.await() }
        assertEquals("NETWORK_UNREACHABLE", error.code)
        assertEquals("timeout", error.details?.reason)
        assertTrue(server.requestCount >= 1)
      } finally {
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { harness.session.disconnectAndJoin() }
        harness.sessionJob.cancelAndJoin()
        server.shutdown()
      }
    }

  @Test
  fun failedTalkDetachReconnectsOnlyItsOwningSocket() =
    runBlocking {
      val ready = Channel<GatewaySession.RequestLease>(Channel.UNLIMITED)
      val server =
        startGatewayServer(json = Json) { webSocket, id, method ->
          webSocket.send(
            if (method == "connect") {
              connectResponseFrame(id, capabilities = setOf("talk-session-close-disposition"))
            } else {
              """{"type":"res","id":"$id","ok":false,"error":{"code":"UNAVAILABLE","message":"close unavailable"}}"""
            },
          )
        }
      val harness = createReconnectHarness()
      try {
        connectSession(harness.session, server.port, onReady = {
          ready.trySend(requireNotNull(harness.session.captureRequestLease()))
        })
        val original = withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { ready.receive() }
        val abort = runCatching { original.closeTalkSession("relay-1", TalkSessionCloseDisposition.Abort) }
        assertTrue(abort.exceptionOrNull() is GatewayRequestRejected)
        assertTrue(original.isCurrent())

        val detach = runCatching { original.closeTalkSession("relay-1", TalkSessionCloseDisposition.Detach) }
        assertTrue(detach.exceptionOrNull() is GatewayRequestRejected)
        val replacement = withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { ready.receive() }
        assertFalse(original.isCurrent())

        val stale = runCatching { original.closeTalkSession("relay-1", TalkSessionCloseDisposition.Detach) }
        assertTrue(stale.exceptionOrNull() is GatewayRequestNotEnqueued)
        assertTrue(replacement.isCurrent())
      } finally {
        shutdownReconnectHarness(harness, server)
      }
    }

  @Test
  fun pairingChangedCloseAutomaticallyReauthenticatesWithoutReplayingRejectedEvent() =
    runBlocking {
      val json = Json { ignoreUnknownKeys = true }
      val ready = Channel<GatewaySession.RequestLease>(Channel.UNLIMITED)
      val disconnected = CompletableDeferred<Pair<Boolean, Boolean>>()
      val originalLease = AtomicReference<GatewaySession.RequestLease>()
      val eventCount = AtomicInteger()
      val server =
        startGatewayServer(json = json) { webSocket, id, method ->
          when (method) {
            "connect" -> {
              webSocket.send(connectResponseFrame(id))
            }

            "node.event" -> {
              if (eventCount.incrementAndGet() == 1) {
                webSocket.send(
                  """{"type":"res","id":"$id","ok":false,"error":{"code":"UNAVAILABLE","message":"node pairing changed; reconnect","details":{"code":"PAIRING_CHANGED"}}}""",
                )
                webSocket.close(4001, "node pairing changed; reconnect")
              } else {
                webSocket.send("""{"type":"res","id":"$id","ok":true,"payload":{}}""")
              }
            }
          }
        }
      lateinit var session: GatewaySession
      val harness =
        createReconnectHarness(
          onDisconnected = {
            originalLease.get()?.let { lease ->
              disconnected.complete(session.isReady() to lease.isCurrent())
            }
          },
        )
      session = harness.session

      try {
        connectSession(session, server.port, onReady = {
          ready.trySend(requireNotNull(session.captureRequestLease()))
        })
        originalLease.set(withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { ready.receive() })
        val rejected = session.sendNodeEventDetailedForEndpoint(null, "node.host.stats", """{"cpuCount":4,"memoryTotalBytes":8192,"memoryFreeBytes":1024}""")
        assertFalse(rejected.ok)
        assertEquals("UNAVAILABLE", rejected.error?.code)
        assertEquals("PAIRING_CHANGED", rejected.error?.details?.code)
        assertEquals(false to false, withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { disconnected.await() })
        val replacement = withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { ready.receive() }
        assertFalse(originalLease.get().isCurrent())
        assertTrue(replacement.isCurrent())
        assertTrue(session.isReady())
        assertTrue(session.sendNodeEventDetailedForEndpoint(null, "node.host.stats", """{"cpuCount":4,"memoryTotalBytes":8192,"memoryFreeBytes":6144}""").ok)

        val handshakes = server.requestFrames.filter { it["method"]?.jsonPrimitive?.content == "connect" }
        assertEquals(2, handshakes.size)
        val devices =
          handshakes.map {
            it
              .getValue("params")
              .jsonObject
              .getValue("device")
              .jsonObject
          }
        assertEquals(devices[0].getValue("id"), devices[1].getValue("id"))
        devices.forEach {
          assertTrue(
            it
              .getValue("signature")
              .jsonPrimitive.content
              .isNotBlank(),
          )
        }
        val events = server.requestFrames.filter { it["method"]?.jsonPrimitive?.content == "node.event" }
        assertEquals(
          listOf("""{"cpuCount":4,"memoryTotalBytes":8192,"memoryFreeBytes":1024}""", """{"cpuCount":4,"memoryTotalBytes":8192,"memoryFreeBytes":6144}"""),
          events.map {
            it
              .getValue("params")
              .jsonObject
              .getValue("payloadJSON")
              .jsonPrimitive.content
          },
        )
      } finally {
        shutdownReconnectHarness(harness, server)
      }
    }

  @Test
  fun capturedRequestLeaseRejectsReplacementSocketBeforeEnqueue() =
    runBlocking {
      val json = Json { ignoreUnknownKeys = true }
      val connected = CompletableDeferred<Unit>()
      val reconnected = CompletableDeferred<Unit>()
      val connectionCount = AtomicInteger()
      val readyCount = AtomicInteger()
      val readyLeases = ConcurrentLinkedQueue<GatewaySession.RequestLease>()
      val unexpectedRequest = CompletableDeferred<Unit>()
      val server =
        startGatewayServer(json = json) { webSocket, id, method ->
          if (method == "connect") {
            webSocket.send(connectResponseFrame(id))
          } else {
            unexpectedRequest.complete(Unit)
          }
        }
      val harness = createReconnectHarness(onHello = { connectionCount.incrementAndGet() })
      val onReady = {
        assertEquals("Hello publication must precede readiness", readyCount.incrementAndGet(), connectionCount.get())
        readyLeases.add(requireNotNull(harness.session.captureRequestLease("manual|127.0.0.1|${server.port}")))
        if (readyCount.get() == 1) connected.complete(Unit) else reconnected.complete(Unit)
        Unit
      }

      try {
        connectSession(harness.session, server.port, onReady = onReady)
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { connected.await() }
        val lease = requireNotNull(readyLeases.poll())
        assertTrue(lease.isCurrent())
        harness.session.reconnect()
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { reconnected.await() }
        assertFalse(lease.isCurrent())
        assertTrue(requireNotNull(readyLeases.poll()).isCurrent())
        assertEquals(2, readyCount.get())
        assertTrue(readyLeases.isEmpty())
        var committed = false
        assertFalse(lease.commitIfCurrent { committed = true })
        assertFalse(committed)
        val result =
          runCatching {
            lease.request(
              method = "sessions.patch",
              paramsJson = "{}",
            )
          }

        assertTrue(result.exceptionOrNull() is GatewayRequestNotEnqueued)
        assertNull(withTimeoutOrNull(200) { unexpectedRequest.await() })
      } finally {
        shutdownReconnectHarness(harness, server)
      }
    }

  @Test
  fun oversizedRequestFailsWithoutDroppingTheSocket() =
    runBlocking {
      val connected = CompletableDeferred<GatewaySession.RequestLease>()
      val readyCount = AtomicInteger()
      val server =
        startGatewayServer(json = Json { ignoreUnknownKeys = true }) { webSocket, id, method ->
          when (method) {
            "connect" -> webSocket.send(connectResponseFrame(id))
            "health" -> webSocket.send("""{"type":"res","id":"$id","ok":true,"payload":{"connection":1}}""")
          }
        }
      val harness = createReconnectHarness()
      val onReady = {
        readyCount.incrementAndGet()
        connected.complete(requireNotNull(harness.session.captureRequestLease("manual|127.0.0.1|${server.port}")))
        Unit
      }

      try {
        connectSession(harness.session, server.port, onReady = onReady)
        val lease = withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { connected.await() }
        val content = "A".repeat(4 * ((13 * 1024 * 1024 + 2) / 3))
        val error = runCatching { lease.request(method = "chat.send", paramsJson = """{"attachments":[{"content":"$content"}]}""") }.exceptionOrNull()

        assertTrue(error is GatewayRequestTooLarge)
        assertTrue(lease.request(method = "health", paramsJson = "{}").contains("\"connection\":1"))
        assertEquals(1, readyCount.get())
      } finally {
        shutdownReconnectHarness(harness, server)
      }
    }

  @Test
  fun retiringConnectionRejectsQueuedRequestsBeforeSocketCancellation() =
    runBlocking {
      for (fireAndForget in listOf(false, true)) {
        val connected = CompletableDeferred<Unit>()
        val cancelStarted = CompletableDeferred<Unit>()
        val allowCancel = CountDownLatch(1)
        val requestSeen = CompletableDeferred<Unit>()
        val errors = ConcurrentLinkedQueue<ErrorShape>()
        val server =
          startGatewayServer(json = Json) { webSocket, id, method ->
            if (method == "connect") {
              webSocket.send(connectResponseFrame(id))
            } else {
              requestSeen.complete(Unit)
            }
          }
        val harness = createReconnectHarness(onConnected = { connected.complete(Unit) })
        var replacement: Job? = null
        var pending: Job? = null
        var writeLock: Mutex? = null
        val lockOwner = Any()
        try {
          connectSession(harness.session, server.port)
          withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { connected.await() }
          val connection = readField<Any>(harness.session, "currentConnection")
          val socketField = connection.javaClass.getDeclaredField("socket").apply { isAccessible = true }
          val socket = socketField.get(connection) as WebSocket
          socketField.set(
            connection,
            object : WebSocket by socket {
              override fun cancel() {
                // Hold only the interval after logical retirement and before physical cancellation.
                // All sends still reach the real OkHttp socket and MockWebServer peer.
                cancelStarted.complete(Unit)
                check(allowCancel.await(LIFECYCLE_TEST_TIMEOUT_MS, TimeUnit.MILLISECONDS))
                socket.cancel()
              }
            },
          )
          val heldWriteLock = readField<Mutex>(harness.session, "writeLock").also { writeLock = it }
          heldWriteLock.lock(lockOwner)
          val queued =
            async(start = CoroutineStart.UNDISPATCHED) {
              runCatching {
                if (fireAndForget) {
                  harness.session.sendRequestFrameForEndpoint(harness.session.currentEndpointStableId(), "transport-fence-test", null, onError = errors::add)
                } else {
                  harness.session.request("transport-fence-test", null)
                }
              }
            }.also { pending = it }
          assertTrue(queued.isActive)
          replacement = launch(Dispatchers.IO) { connectSession(harness.session, server.port) }
          withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { cancelStarted.await() }
          assertFalse(harness.session.isReady())
          heldWriteLock.unlock(lockOwner)
          val result = withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { queued.await() }
          if (result.isSuccess) withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { requestSeen.await() }
          assertTrue(
            "Retired request reached peer=${requestSeen.isCompleted}; fireAndForget=$fireAndForget",
            result.exceptionOrNull() is GatewayRequestNotEnqueued,
          )
          assertFalse(requestSeen.isCompleted)
        } finally {
          allowCancel.countDown()
          writeLock?.takeIf { it.holdsLock(lockOwner) }?.unlock(lockOwner)
          pending?.cancelAndJoin()
          replacement?.join()
          shutdownReconnectHarness(harness, server)
        }
        assertTrue("Rejected enqueue must not create an asynchronous reply watcher", errors.isEmpty())
      }
    }

  @Test
  fun replacementLeaseCannotObserveUnpublishedHelloMetadata() =
    runBlocking {
      val json = Json { ignoreUnknownKeys = true }
      val threads = ManagementFactory.getThreadMXBean()
      val initialMethods = setOf("health", "users.prefs.get", "users.prefs.set")
      val replacementMethods = setOf("health", "users.prefs.get")
      val connectRequests = AtomicInteger()
      val publishedMethods = AtomicReference<Set<String>?>(null)
      val connected = CompletableDeferred<Unit>()
      val replacementPublished = CompletableDeferred<Unit>()
      val replacementHelloStarted = CountDownLatch(1)
      val publicationThread = AtomicReference<Thread?>(null)
      val allowReplacementHello = CountDownLatch(1)
      val observerStarted = CountDownLatch(1)
      val observation = CompletableDeferred<Pair<GatewaySession.RequestLease?, Set<String>?>>()
      val server =
        startGatewayServer(json = json) { webSocket, id, method ->
          when (method) {
            "connect" -> {
              val methods = if (connectRequests.incrementAndGet() == 1) initialMethods else replacementMethods
              webSocket.send(connectResponseFrame(id, methods))
            }

            "health" -> {
              webSocket.send("""{"type":"res","id":"$id","ok":true,"payload":{}}""")
            }
          }
        }
      val harness =
        createReconnectHarness(
          onHello = { hello ->
            if (hello.methods == replacementMethods) {
              publicationThread.set(Thread.currentThread())
              replacementHelloStarted.countDown()
              try {
                check(allowReplacementHello.await(LIFECYCLE_TEST_TIMEOUT_MS, TimeUnit.MILLISECONDS)) {
                  "Replacement hello publication was not released"
                }
              } catch (err: Throwable) {
                replacementPublished.completeExceptionally(err)
                throw err
              }
            }
            publishedMethods.set(hello.methods)
            if (hello.methods == initialMethods) connected.complete(Unit) else replacementPublished.complete(Unit)
          },
        )
      val gatewayId = "manual|127.0.0.1|${server.port}"
      val captureLease = harness.session::captureRequestLease
      val captureMethodName = captureLease.name.substringBefore('$')
      val observer =
        Thread {
          try {
            observerStarted.countDown()
            val lease = captureLease(gatewayId)
            observation.complete(lease to publishedMethods.get())
          } catch (err: Throwable) {
            observation.completeExceptionally(err)
          }
        }

      try {
        connectSession(harness.session, server.port)
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { connected.await() }
        val initialLease = requireNotNull(captureLease(gatewayId))
        assertEquals(initialMethods, publishedMethods.get())
        assertTrue(initialLease.supportsMethod("users.prefs.set"))

        harness.session.reconnect()
        assertTrue(replacementHelloStarted.await(LIFECYCLE_TEST_TIMEOUT_MS, TimeUnit.MILLISECONDS))
        assertFalse(initialLease.isCurrent())
        observer.start()
        assertTrue(observerStarted.await(LIFECYCLE_TEST_TIMEOUT_MS, TimeUnit.MILLISECONDS))
        val observerThreadId = observer.threadId()
        val publicationThreadId = requireNotNull(publicationThread.get()).threadId()
        // Unrelated parking or class loading must not release hello early. Require
        // the capture call to be waiting on a lock owned by the paused publisher.
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) {
          while (!observation.isCompleted) {
            val read = threads.getThreadInfo(observerThreadId, Int.MAX_VALUE)
            if (
              read != null &&
              read.lockOwnerId == publicationThreadId &&
              read.stackTrace.any {
                it.className == GatewaySession::class.java.name &&
                  it.methodName.substringBefore('$') == captureMethodName
              }
            ) {
              break
            }
            delay(10)
          }
        }

        allowReplacementHello.countDown()
        val (observedLease, observedMethods) = withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { observation.await() }
        if (observedLease != null) {
          assertEquals("A ready replacement must expose its own hello metadata", replacementMethods, observedMethods)
          assertTrue(observedLease.isCurrent())
          assertTrue(observedLease.supportsMethod("users.prefs.get"))
          assertFalse(observedLease.supportsMethod("users.prefs.set"))
        }
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { replacementPublished.await() }
        val currentLease = requireNotNull(captureLease(gatewayId))
        assertEquals(replacementMethods, publishedMethods.get())
        assertTrue(initialLease.supportsMethod("users.prefs.set"))
        assertFalse(currentLease.supportsMethod("users.prefs.set"))
        assertEquals("{}", currentLease.request("health", null))
      } finally {
        allowReplacementHello.countDown()
        try {
          observer.join(LIFECYCLE_TEST_TIMEOUT_MS)
          assertFalse("The hello observer must finish before teardown", observer.isAlive)
        } finally {
          shutdownReconnectHarness(harness, server)
        }
      }
    }

  @Test
  fun connectedHelloPublishesCanonicalAndLegacyApprovalMethods() =
    runBlocking {
      val catalogs =
        listOf(
          setOf("approval.get", "approval.resolve"),
          setOf("exec.approval.get", "exec.approval.resolve"),
        )

      for (methods in catalogs) {
        val json = Json { ignoreUnknownKeys = true }
        val hello = CompletableDeferred<GatewayHelloSummary>()
        val server =
          startGatewayServer(json = json) { webSocket, id, method ->
            if (method == "connect") webSocket.send(connectResponseFrame(id, methods))
          }
        val harness = createReconnectHarness(onHello = hello::complete)

        try {
          connectSession(harness.session, server.port)
          assertEquals(methods, withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { hello.await() }.methods)
        } finally {
          shutdownReconnectHarness(harness, server)
        }
      }
    }

  @Test
  fun unknownChallengeCapabilitiesPreserveNativeConnectWithoutCatalogOptIn() =
    runBlocking {
      val hello = CompletableDeferred<GatewayHelloSummary>()
      val server =
        startGatewayServer(
          json = Json { ignoreUnknownKeys = true },
          challengeFrame =
            """{"type":"event","event":"connect.challenge","payload":{"nonce":"android-test-nonce","ts":1700000000123,"capabilities":["model-catalog-snapshot","future-capability"]}}""",
        ) { webSocket, id, method ->
          if (method == "connect") webSocket.send(connectResponseFrame(id))
        }
      val harness = createReconnectHarness(onHello = hello::complete)

      try {
        connectSession(harness.session, server.port)
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { hello.await() }
        val params =
          server.requestFrames
            .single { it["method"]?.jsonPrimitive?.content == "connect" }
            .getValue("params")
            .jsonObject
        assertNull(params["modelCatalog"])
        assertNull(params["caps"])
      } finally {
        shutdownReconnectHarness(harness, server)
      }
    }

  @Test
  fun connectedOperatorHelloPublishesServerCapabilitiesAndSessionCap() =
    runBlocking {
      val json = Json { ignoreUnknownKeys = true }
      val hello = CompletableDeferred<GatewayHelloSummary>()
      val capabilities = setOf("session-unread-ack-contract", "session-scoped-chat-metadata")
      val auth = json.parseToJsonElement("""{"role":"operator","scopes":["operator.write"],"sessionCap":"view"}""").jsonObject
      val server =
        startGatewayServer(json = json) { webSocket, id, method ->
          if (method == "connect") {
            webSocket.send(connectResponseFrame(id, capabilities = capabilities, auth = auth))
          }
        }
      val harness = createReconnectHarness(onHello = hello::complete)

      try {
        connectSession(harness.session, server.port, role = "operator", scopes = listOf("operator.write"))
        val summary = withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { hello.await() }
        val params =
          server.requestFrames
            .single { it["method"]?.jsonPrimitive?.content == "connect" }
            .getValue("params")
            .jsonObject
        assertEquals("operator", params["role"]?.jsonPrimitive?.content)
        assertEquals(capabilities, summary.capabilities)
        assertEquals("operator", summary.authRole)
        assertEquals(listOf("operator.write"), summary.authScopes)
        assertEquals("view", summary.authSessionCap)
        assertNull(summary.authRoleAllowsAdmin)
      } finally {
        shutdownReconnectHarness(harness, server)
      }
    }

  @Test
  fun connectedOperatorHelloKeepsTheRoleCeiling() =
    runBlocking {
      val json = Json { ignoreUnknownKeys = true }
      val hello = CompletableDeferred<GatewayHelloSummary>()
      val auth =
        json
          .parseToJsonElement("""{"role":"operator","scopes":["operator.read","operator.write"],"roleAllowsAdmin":false}""")
          .jsonObject
      val server =
        startGatewayServer(json = json) { webSocket, id, method ->
          if (method == "connect") webSocket.send(connectResponseFrame(id, auth = auth))
        }
      val harness = createReconnectHarness(onHello = hello::complete)

      try {
        connectSession(harness.session, server.port, role = "operator", scopes = listOf("operator.read", "operator.write"))
        val summary = withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { hello.await() }
        assertEquals(listOf("operator.read", "operator.write"), summary.authScopes)
        assertEquals(false, summary.authRoleAllowsAdmin)
      } finally {
        shutdownReconnectHarness(harness, server)
      }
    }

  @Test
  fun connectedHelloScopesGlobalSessionsOnlyForTheCurrentConnection() =
    runBlocking {
      for (mainSessionKey in listOf("global", "agent:main:conversation")) {
        val hello = CompletableDeferred<GatewayHelloSummary>()
        val server =
          startGatewayServer(json = Json { ignoreUnknownKeys = true }) { webSocket, id, method ->
            if (method == "connect") webSocket.send(connectResponseFrame(id, mainSessionKey = mainSessionKey, mainKey = "conversation"))
          }
        val harness = createReconnectHarness(onHello = hello::complete)
        try {
          assertNull(harness.session.sessionRouting)
          connectSession(harness.session, server.port)
          assertEquals(mainSessionKey, withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { hello.await() }.mainSessionKey)
          assertEquals(GatewaySessionRouting(mainSessionKey, "conversation"), harness.session.sessionRouting)
          harness.session.disconnectAndJoin()
          assertNull(harness.session.sessionRouting)
        } finally {
          shutdownReconnectHarness(harness, server)
        }
      }
    }

  @Test
  fun connectedHelloKeepsMethodCatalogUnknownWhenHelloOmitsFeatures() =
    runBlocking {
      val json = Json { ignoreUnknownKeys = true }
      val hello = CompletableDeferred<GatewayHelloSummary>()
      val server =
        startGatewayServer(json = json) { webSocket, id, method ->
          if (method == "connect") webSocket.send(connectResponseFrame(id, methods = null))
        }
      val harness = createReconnectHarness(onHello = hello::complete)

      try {
        connectSession(harness.session, server.port, role = "operator", scopes = listOf("operator.write"))
        val summary = withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { hello.await() }
        assertNull(summary.methods)
        assertNull(summary.authSessionCap)
      } finally {
        shutdownReconnectHarness(harness, server)
      }
    }

  @Test
  fun disconnectAndJoinWaitsForNaturalFailureCallback() =
    runBlocking {
      val json = Json { ignoreUnknownKeys = true }
      val connected = CompletableDeferred<Unit>()
      val terminalCallbackStarted = CountDownLatch(1)
      val allowTerminalCallback = CountDownLatch(1)
      val blockNextTerminalCallback = AtomicBoolean(true)
      val server =
        startGatewayServer(json = json) { webSocket, id, method ->
          if (method == "connect") webSocket.send(connectResponseFrame(id))
        }
      val harness =
        createReconnectHarness(
          onConnected = { connected.complete(Unit) },
          onDisconnected = { message ->
            val shouldBlock =
              message.startsWith("Gateway ") &&
                blockNextTerminalCallback.compareAndSet(true, false)
            if (shouldBlock) {
              terminalCallbackStarted.countDown()
              allowTerminalCallback.await(LIFECYCLE_TEST_TIMEOUT_MS, TimeUnit.MILLISECONDS)
            }
          },
        )

      try {
        connectSession(harness.session, server.port)
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { connected.await() }
        val connection = readField<Any>(harness.session, "currentConnection")
        val socket = readField<WebSocket>(connection, "socket")
        socket.cancel()
        assertTrue(
          terminalCallbackStarted.await(LIFECYCLE_TEST_TIMEOUT_MS, TimeUnit.MILLISECONDS),
        )

        val disconnect = async { harness.session.disconnectAndJoin() }
        delay(100)
        assertFalse(disconnect.isCompleted)

        allowTerminalCallback.countDown()
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { disconnect.await() }
      } finally {
        allowTerminalCallback.countDown()
        shutdownReconnectHarness(harness, server)
      }
    }

  @Test
  fun disconnectAndJoinWaitsForTerminalCallback() =
    runBlocking {
      val disconnected = CompletableDeferred<String>()
      val harness = createReconnectHarness(onDisconnected = { disconnected.complete(it) })

      try {
        harness.session.disconnectAndJoin()

        assertEquals("Offline", disconnected.await())
      } finally {
        harness.sessionJob.cancelAndJoin()
      }
    }

  @Test
  fun disconnectAndJoinWaitsForInFlightIssuedTokenPersistence() =
    runBlocking {
      val json = Json { ignoreUnknownKeys = true }
      val authStore = BlockingSaveDeviceAuthStore()
      val server =
        startGatewayServer(json = json) { webSocket, id, method ->
          if (method == "connect") {
            webSocket.send(
              """{"type":"res","id":"$id","ok":true,"payload":{"auth":{"deviceToken":"issued-token","role":"node","scopes":[]},"snapshot":{"sessionDefaults":{"mainSessionKey":"main"}}}}""",
            )
          }
        }
      val harness = createReconnectHarness(deviceAuthStore = authStore)

      try {
        connectSession(harness.session, server.port)
        assertTrue(authStore.saveStarted.await(LIFECYCLE_TEST_TIMEOUT_MS, TimeUnit.MILLISECONDS))

        val disconnect = async { harness.session.disconnectAndJoin() }
        delay(100)
        assertFalse(disconnect.isCompleted)

        authStore.allowSave.countDown()
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { disconnect.await() }
      } finally {
        authStore.allowSave.countDown()
        shutdownReconnectHarness(harness, server)
      }
    }

  @Test
  fun reconnectDoesNotRetireConnectionBeforeIssuedTokenPersistenceFinishes() =
    runBlocking {
      val json = Json { ignoreUnknownKeys = true }
      val authStore = BlockingSaveDeviceAuthStore()
      val server =
        startGatewayServer(json = json) { webSocket, id, method ->
          if (method == "connect") {
            webSocket.send(
              """{"type":"res","id":"$id","ok":true,"payload":{"auth":{"deviceToken":"issued-token","role":"node","scopes":[]},"snapshot":{"sessionDefaults":{"mainSessionKey":"main"}}}}""",
            )
          }
        }
      val harness = createReconnectHarness(deviceAuthStore = authStore)

      try {
        connectSession(harness.session, server.port)
        assertTrue(authStore.saveStarted.await(LIFECYCLE_TEST_TIMEOUT_MS, TimeUnit.MILLISECONDS))
        val connection = readField<Any>(harness.session, "currentConnection")

        harness.session.reconnect()
        delay(200)

        assertTrue(readField<Any?>(harness.session, "currentConnection") === connection)
        authStore.allowSave.countDown()
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { harness.session.disconnectAndJoin() }
      } finally {
        authStore.allowSave.countDown()
        shutdownReconnectHarness(harness, server)
      }
    }

  @Test
  fun disconnectDrainsConnectionCancelledBeforeInstallation() =
    runBlocking {
      val threads = ManagementFactory.getThreadMXBean()
      val connectingStarted = CountDownLatch(1)
      val allowConstruction = CountDownLatch(1)
      val connectionThread = AtomicReference<Thread?>(null)
      val server =
        startGatewayServer(json = Json) { webSocket, id, method ->
          if (method == "connect") webSocket.send(connectResponseFrame(id))
        }
      val harness =
        createReconnectHarness(
          onDisconnected = { message ->
            if (message == "Connecting…") {
              connectionThread.set(Thread.currentThread())
              connectingStarted.countDown()
              check(allowConstruction.await(LIFECYCLE_TEST_TIMEOUT_MS, TimeUnit.MILLISECONDS)) {
                "Connection construction was not released"
              }
            }
          },
        )

      try {
        connectSession(harness.session, server.port)
        assertTrue(connectingStarted.await(LIFECYCLE_TEST_TIMEOUT_MS, TimeUnit.MILLISECONDS))
        val lifecycleLock = readField<Any>(harness.session, "lifecycleLock")
        val previousChildren = harness.sessionJob.children.toSet()
        lateinit var constructedOwner: Job
        lateinit var disconnect: Job
        synchronized(lifecycleLock) {
          val observerThreadId = Thread.currentThread().threadId()
          val connectionThreadId = requireNotNull(connectionThread.get()).threadId()
          val lockIdentity = System.identityHashCode(lifecycleLock)
          val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(LIFECYCLE_TEST_TIMEOUT_MS)
          allowConstruction.countDown()
          var waitingToInstall = false
          // The callback already passed the loop's first lifecycle read. Blocking on this
          // exact monitor now proves construction finished before cancellation retires it.
          while (System.nanoTime() < deadline) {
            val observed = threads.getThreadInfo(connectionThreadId)
            if (
              observed != null &&
              observed.lockOwnerId == observerThreadId &&
              observed.lockInfo?.identityHashCode == lockIdentity
            ) {
              waitingToInstall = true
              break
            }
            Thread.sleep(1)
          }
          assertTrue("The constructed connection must be waiting to install", waitingToInstall)
          constructedOwner = harness.sessionJob.children.single { it !in previousChildren }
          assertTrue(constructedOwner.isActive)
          assertNull(readField<Any?>(harness.session, "currentConnection"))
          harness.session.disconnect()
          disconnect = readField(harness.session, "disconnectTail")
        }

        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { disconnect.join() }
        assertTrue("Disconnect must retire even a connection that never installed", constructedOwner.isCompleted)
        assertEquals(0, server.requestCount)
      } finally {
        allowConstruction.countDown()
        shutdownReconnectHarness(harness, server)
      }
    }

  @Test
  fun retiredDisconnectCleanupCannotOverwriteReplacementConnectionState() =
    runBlocking {
      assertRetiredConnectionCannotOverwriteReplacementState(failTransportBeforeDisconnect = false)
    }

  @Test
  fun retiredTransportFailureCannotOverwriteReplacementConnectionState() =
    runBlocking {
      assertRetiredConnectionCannotOverwriteReplacementState(failTransportBeforeDisconnect = true)
    }

  private suspend fun assertRetiredConnectionCannotOverwriteReplacementState(failTransportBeforeDisconnect: Boolean) {
    val json = Json { ignoreUnknownKeys = true }
    val authStore = BlockingSaveDeviceAuthStore()
    val replacementConnected = CompletableDeferred<Unit>()
    val observedState = AtomicReference("Offline")
    val firstServer =
      startGatewayServer(json = json) { webSocket, id, method ->
        if (method == "connect") {
          webSocket.send(
            """{"type":"res","id":"$id","ok":true,"payload":{"auth":{"deviceToken":"issued-token","role":"node","scopes":[]},"snapshot":{"sessionDefaults":{"mainSessionKey":"main"}}}}""",
          )
        }
      }
    val secondServer =
      startGatewayServer(json = json) { webSocket, id, method ->
        when (method) {
          "connect" -> webSocket.send(connectResponseFrame(id))
          "health" -> webSocket.send("""{"type":"res","id":"$id","ok":true,"payload":{"connection":2}}""")
        }
      }
    val harness =
      createReconnectHarness(
        onConnected = {
          observedState.set("Connected")
          replacementConnected.complete(Unit)
        },
        onDisconnected = observedState::set,
        deviceAuthStore = authStore,
      )

    try {
      connectSession(harness.session, firstServer.port)
      assertTrue(authStore.saveStarted.await(LIFECYCLE_TEST_TIMEOUT_MS, TimeUnit.MILLISECONDS))
      if (failTransportBeforeDisconnect) {
        val retiredConnection = readField<Any>(harness.session, "currentConnection")
        val terminalClaimed = readField<AtomicBoolean>(retiredConnection, "terminalCallbackClaimed")
        val transportState = readField<AtomicReference<*>>(retiredConnection, "state")
        // Server WebSockets have no client Call for cancel(); shutdown closes the actual peer socket.
        firstServer.shutdown()
        // Observe the real peer failure before disconnect; its callback is still held by token persistence.
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) {
          while (!terminalClaimed.get() || transportState.get().toString() != "CLOSED") {
            delay(10)
          }
        }
      }

      harness.session.disconnect()
      val retiredCleanup = readField<Job>(harness.session, "disconnectTail")
      connectSession(harness.session, secondServer.port)
      withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { replacementConnected.await() }
      assertFalse(retiredCleanup.isCompleted)

      authStore.allowSave.countDown()
      withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { retiredCleanup.join() }
      assertEquals("issued-token", withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { authStore.savedToken.await() })
      assertEquals("""{"connection":2}""", harness.session.request("health", null))
      assertEquals("Connected", observedState.get())
    } finally {
      authStore.allowSave.countDown()
      shutdownReconnectHarness(harness, firstServer, secondServer)
    }
  }

  @Test
  fun retiredAuthenticationFailureCannotPauseReplacementConnection() =
    runBlocking {
      val json = Json { ignoreUnknownKeys = true }
      val originalFailure = CompletableDeferred<Pair<ErrorShape, Boolean>>()
      val replacementConnected = CompletableDeferred<Unit>()
      var currentSession: GatewaySession? = null
      val firstServer =
        startGatewayServer(json = json) { webSocket, id, method ->
          if (method == "connect") {
            webSocket.send(
              """{"type":"res","id":"$id","ok":false,"error":{"code":"INVALID_REQUEST","message":"authentication failed","details":{"code":"AUTH_TOKEN_MISMATCH"}}}""",
            )
          }
        }
      val secondServer =
        startGatewayServer(json = json) { webSocket, id, method ->
          if (method == "connect") webSocket.send(connectResponseFrame(id))
        }
      val harness =
        createReconnectHarness(
          onConnected = { replacementConnected.complete(Unit) },
          onConnectFailure = { error, pauseReconnect ->
            if (originalFailure.complete(error to pauseReconnect)) {
              connectSession(checkNotNull(currentSession), secondServer.port)
            }
          },
        )
      currentSession = harness.session

      try {
        connectSession(harness.session, firstServer.port)
        val (error, pauseReconnect) = withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { originalFailure.await() }
        assertEquals("AUTH_TOKEN_MISMATCH", error.details?.code)
        assertTrue(pauseReconnect)
        assertTrue(
          "The retired authentication failure must not pause the replacement requested by its callback",
          withTimeoutOrNull(LIFECYCLE_TEST_TIMEOUT_MS) { replacementConnected.await() } != null,
        )
      } finally {
        shutdownReconnectHarness(harness, firstServer, secondServer)
      }
    }

  @Test
  fun passwordMissingFromStoredDeviceTokenPausesAndExplicitReconnectSucceeds() =
    runBlocking {
      val json = Json { ignoreUnknownKeys = true }
      val connectFailure = CompletableDeferred<Pair<ErrorShape, Boolean>>()
      val secondAttempt = CompletableDeferred<Unit>()
      val reconnected = CompletableDeferred<Unit>()
      val connectAttempts = AtomicInteger()
      val storedToken = "stored-device-token"
      val server =
        startGatewayServer(json = json) { webSocket, id, method ->
          if (method != "connect") return@startGatewayServer
          when (connectAttempts.incrementAndGet()) {
            1 -> {
              webSocket.send(
                """{"type":"res","id":"$id","ok":false,"error":{"code":"INVALID_REQUEST","message":"gateway password required","details":{"code":"AUTH_PASSWORD_MISSING"}}}""",
              )
            }

            else -> {
              secondAttempt.complete(Unit)
              webSocket.send(connectResponseFrame(id))
            }
          }
        }
      val authStore =
        ReconnectDeviceAuthStore(
          DeviceAuthEntry(
            token = storedToken,
            role = "node",
            scopes = listOf("node:invoke"),
            updatedAtMs = 1,
          ),
        )
      val harness =
        createReconnectHarness(
          onConnected = { reconnected.complete(Unit) },
          deviceAuthStore = authStore,
          onConnectFailure = { error, pauseReconnect ->
            connectFailure.complete(error to pauseReconnect)
          },
        )

      try {
        connectSession(harness.session, server.port, token = null)
        val (error, pauseReconnect) =
          withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { connectFailure.await() }
        val desiredConnection = readField<Any>(harness.session, "desired")

        assertEquals("AUTH_PASSWORD_MISSING", error.details?.code)
        assertTrue(pauseReconnect)
        assertTrue(readField<Boolean>(desiredConnection, "reconnectPausedForAuthFailure"))
        val firstAuth =
          server.requestFrames
            .first { it["method"]?.jsonPrimitive?.content == "connect" }
            .getValue("params")
            .jsonObject
            .getValue("auth")
            .jsonObject
        assertEquals(storedToken, firstAuth.getValue("token").jsonPrimitive.content)
        assertNull(firstAuth["deviceToken"])
        assertNull(firstAuth["password"])

        harness.session.retryAfterNetworkRestore()
        assertNull(
          "Terminal authentication failure must suppress automatic reconnects",
          withTimeoutOrNull(LIFECYCLE_TEST_TIMEOUT_MS) { secondAttempt.await() },
        )
        assertTrue(readField<Boolean>(desiredConnection, "reconnectPausedForAuthFailure"))
        assertEquals(1, connectAttempts.get())

        harness.session.reconnect()
        assertFalse(readField<Boolean>(desiredConnection, "reconnectPausedForAuthFailure"))
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { secondAttempt.await() }
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { reconnected.await() }

        assertEquals(2, connectAttempts.get())
        val reconnectAuth =
          server.requestFrames
            .filter { it["method"]?.jsonPrimitive?.content == "connect" }
            .last()
            .getValue("params")
            .jsonObject
            .getValue("auth")
            .jsonObject
        assertEquals(storedToken, reconnectAuth.getValue("token").jsonPrimitive.content)
        assertNull(reconnectAuth["deviceToken"])
        assertNull(reconnectAuth["password"])
      } finally {
        shutdownReconnectHarness(harness, server)
      }
    }

  @Test
  fun handshakeRejectionIsNotRepublishedAsTransportDisconnect() =
    runBlocking {
      for (transportFailure in listOf(false, true)) {
        val detailCode = if (transportFailure) "AUTH_UNAUTHORIZED" else "AUTH_VERIFIED_USER_REQUIRED"
        val authReason = if (transportFailure) "trusted_proxy_user_missing" else null
        val connectRequestId = CompletableDeferred<String>()
        val blockEventStarted = CountDownLatch(1)
        val allowBlockEvent = CountDownLatch(1)
        val connectFailure = CompletableDeferred<Pair<ErrorShape, Boolean>>()
        val callbacks = ConcurrentLinkedQueue<String>()
        val server =
          startGatewayServer(json = Json) { _, id, method ->
            if (method == "connect") connectRequestId.complete(id)
          }
        val harness =
          createReconnectHarness(
            onConnected = { callbacks += "connected" },
            onDisconnected = { callbacks += "disconnected:$it" },
            onConnectFailure = { error, paused ->
              callbacks += "failure:${error.details?.code}"
              connectFailure.complete(error to paused)
            },
            onEvent = { event, _ ->
              if (event == "block") {
                blockEventStarted.countDown()
                check(allowBlockEvent.await(LIFECYCLE_TEST_TIMEOUT_MS, TimeUnit.MILLISECONDS))
              }
            },
          )
        var clientSocket: WebSocket? = null
        try {
          connectSession(harness.session, server.port, role = "operator", scopes = listOf("operator.read"))
          val requestId = withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { connectRequestId.await() }
          val connection = readField<Any>(harness.session, "currentConnection")
          val listener = readField<WebSocketListener>(connection, "listener")
          val socket = readField<WebSocket>(connection, "socket").also { clientSocket = it }
          val closed = readField<CompletableDeferred<Unit>>(connection, "closedDeferred")
          listener.onMessage(socket, """{"type":"event","event":"block","payload":{}}""")
          assertTrue(blockEventStarted.await(LIFECYCLE_TEST_TIMEOUT_MS, TimeUnit.MILLISECONDS))
          // Hold the pump so the terminal callback closes CONNECTING before it drains the rejection.
          listener.onMessage(
            socket,
            """{"type":"res","id":"$requestId","ok":false,"error":{"code":"INVALID_REQUEST","message":"verified user identity required","details":{"code":"$detailCode","authReason":${JsonPrimitive(authReason)},"recommendedNextStep":"review_auth_configuration"}}}""",
          )
          if (transportFailure) {
            listener.onFailure(socket, IOException("test transport failure"), null)
          } else {
            listener.onClosed(socket, 1008, "verified user identity required")
          }
          assertFalse(closed.isCompleted)
          allowBlockEvent.countDown()

          withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { closed.await() }
          val (error, paused) = withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { connectFailure.await() }
          assertEquals(detailCode, error.details?.code)
          assertEquals(authReason, error.details?.reason)
          assertTrue(paused)
          // Both schedules are wrong: a generic close before OR after the structured failure.
          assertEquals(
            listOf(
              "disconnected:Connecting…",
              "disconnected:Gateway error: verified user identity required",
              "failure:$detailCode",
            ),
            callbacks.toList(),
          )
          assertFalse(harness.session.isReady())
        } finally {
          allowBlockEvent.countDown()
          // Synthetic terminal delivery does not close the real OkHttp transport.
          clientSocket?.cancel()
          shutdownReconnectHarness(harness, server)
        }
      }
    }

  @Test
  fun failureOrdersDisconnectAfterInFlightHandlerAndAcceptedConnectResponse() =
    runBlocking {
      val json = Json { ignoreUnknownKeys = true }
      val authStore = RecordingDeviceAuthStore()
      val connectRequestId = CompletableDeferred<String>()
      val blockEventStarted = CountDownLatch(1)
      val allowBlockEvent = CountDownLatch(1)
      val blockEventCompleted = AtomicBoolean()
      val terminalCallback = CompletableDeferred<TerminalCallbackObservation>()
      val allowTerminalCallback = CountDownLatch(1)
      val retiredInvokeCount = AtomicInteger()
      var clientSocket: WebSocket? = null
      val server =
        startGatewayServer(json = json) { _, id, method ->
          if (method == "connect") connectRequestId.complete(id)
        }
      val harness =
        createReconnectHarness(
          onDisconnected = { message ->
            if (message.startsWith("Gateway error:")) {
              terminalCallback.complete(
                TerminalCallbackObservation(
                  inFlightHandlerCompleted = blockEventCompleted.get(),
                  issuedTokenPersisted = authStore.savedToken.isCompleted,
                ),
              )
              allowTerminalCallback.await(LIFECYCLE_TEST_TIMEOUT_MS, TimeUnit.MILLISECONDS)
            }
          },
          deviceAuthStore = authStore,
          onEvent = { event, _ ->
            if (event == "block") {
              blockEventStarted.countDown()
              try {
                allowBlockEvent.await(LIFECYCLE_TEST_TIMEOUT_MS, TimeUnit.MILLISECONDS)
              } finally {
                blockEventCompleted.set(true)
              }
            }
          },
          onInvoke = {
            retiredInvokeCount.incrementAndGet()
            InvokeResult.ok("{}")
          },
        )

      try {
        connectSession(harness.session, server.port)
        val requestId = withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { connectRequestId.await() }
        val connection = readField<Any>(harness.session, "currentConnection")
        val listener = readField<WebSocketListener>(connection, "listener")
        val socket = readField<WebSocket>(connection, "socket").also { clientSocket = it }
        listener.onMessage(socket, """{"type":"event","event":"block","payload":{}}""")
        assertTrue(blockEventStarted.await(LIFECYCLE_TEST_TIMEOUT_MS, TimeUnit.MILLISECONDS))
        listener.onMessage(
          socket,
          """{"type":"event","event":"node.invoke.request","payload":{"id":"retired-invoke","nodeId":"node-1","command":"notification.action"}}""",
        )
        listener.onMessage(
          socket,
          """{"type":"res","id":"$requestId","ok":true,"payload":{"auth":{"deviceToken":"issued-token","role":"node","scopes":[]},"snapshot":{"sessionDefaults":{"mainSessionKey":"main"}}}}""",
        )
        listener.onFailure(socket, IOException("test failure"), null)
        assertNull(withTimeoutOrNull(100) { terminalCallback.await() })

        allowBlockEvent.countDown()

        val observation = withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { terminalCallback.await() }
        assertTrue(observation.inFlightHandlerCompleted)
        assertTrue(observation.issuedTokenPersisted)
        assertEquals("issued-token", withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { authStore.savedToken.await() })
        assertEquals(0, retiredInvokeCount.get())
        val messagePumpJob = readField<Job>(connection, "messagePumpJob")
        assertTrue(withTimeoutOrNull(1_000) { messagePumpJob.join() } != null)

        allowTerminalCallback.countDown()
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { harness.session.disconnectAndJoin() }
      } finally {
        allowBlockEvent.countDown()
        allowTerminalCallback.countDown()
        // The synthetic failure bypasses OkHttp cleanup and lets the session forget this socket.
        clientSocket?.cancel()
        shutdownReconnectHarness(harness, server)
      }
    }

  @Test
  fun inboundOverloadClosesOnceAndDrainsTheAcceptedConnectToken() =
    runBlocking {
      for (limit in listOf("count", "bytes", "frame")) {
        val authStore = RecordingDeviceAuthStore()
        val connectRequestId = CompletableDeferred<String>()
        val blockEventStarted = CountDownLatch(1)
        val allowBlockEvent = CountDownLatch(1)
        val terminalCallback = CompletableDeferred<Unit>()
        val allowTerminalCallback = CountDownLatch(1)
        val closeRequests = ConcurrentLinkedQueue<Pair<Int, String>>()
        val terminalCount = AtomicInteger()
        val retiredEventCount = AtomicInteger()
        val server =
          startGatewayServer(json = Json { ignoreUnknownKeys = true }) { _, id, method ->
            if (method == "connect") connectRequestId.complete(id)
          }
        val harness =
          createReconnectHarness(
            deviceAuthStore = authStore,
            onDisconnected = { message ->
              if (message.contains("inbound", ignoreCase = true)) {
                terminalCount.incrementAndGet()
                assertTrue(authStore.savedToken.isCompleted)
                terminalCallback.complete(Unit)
                allowTerminalCallback.await(LIFECYCLE_TEST_TIMEOUT_MS, TimeUnit.MILLISECONDS)
              }
            },
            onEvent = { event, _ ->
              if (event == "block") {
                blockEventStarted.countDown()
                allowBlockEvent.await(LIFECYCLE_TEST_TIMEOUT_MS, TimeUnit.MILLISECONDS)
              } else {
                retiredEventCount.incrementAndGet()
              }
            },
            webSocketFactory = { client, request, listener ->
              val socket = client.newWebSocket(request, listener)
              object : WebSocket by socket {
                override fun close(
                  code: Int,
                  reason: String?,
                ): Boolean {
                  closeRequests.add(code to reason.orEmpty())
                  return socket.close(code, reason)
                }
              }
            },
          )
        try {
          connectSession(harness.session, server.port)
          val requestId = withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { connectRequestId.await() }
          val connection = readField<Any>(harness.session, "currentConnection")
          val listener = readField<WebSocketListener>(connection, "listener")
          val socket = readField<WebSocket>(connection, "socket")
          val block = """{"type":"event","event":"block","payload":{}}"""
          val response =
            """{"type":"res","id":"$requestId","ok":true,"payload":{"auth":{"deviceToken":"issued-token","role":"node","scopes":[]}}}"""
          val smallEvent = """{"type":"event","event":"queued","payload":{}}"""
          listener.onMessage(socket, block)
          assertTrue(blockEventStarted.await(LIFECYCLE_TEST_TIMEOUT_MS, TimeUnit.MILLISECONDS))
          listener.onMessage(socket, response)
          when (limit) {
            "count" -> {
              repeat(254) { listener.onMessage(socket, smallEvent) }
            }

            "bytes" -> {
              val firstBytes = 25 * 1024 * 1024
              val secondBytes = firstBytes - block.length - response.length
              listener.onMessage(socket, inboundEventWithUtf8Size(firstBytes))
              listener.onMessage(socket, inboundEventWithUtf8Size(secondBytes))
            }
          }
          assertTrue("$limit: a full budget must remain usable", closeRequests.isEmpty())

          val overflow = if (limit == "frame") inboundEventWithUtf8Size(25 * 1024 * 1024 + 1) else smallEvent
          listener.onMessage(socket, overflow)
          assertEquals("$limit: overload must close the transport", 1013, closeRequests.single().first)
          assertTrue(closeRequests.single().second.contains("inbound", ignoreCase = true))
          repeat(3) { listener.onMessage(socket, overflow) }
          assertEquals(1, closeRequests.size)
          assertFalse(terminalCallback.isCompleted)

          allowBlockEvent.countDown()
          withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { terminalCallback.await() }
          assertEquals("issued-token", authStore.savedToken.await())
          assertEquals(0, retiredEventCount.get())
          assertEquals(1, terminalCount.get())
          allowTerminalCallback.countDown()
          withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { harness.session.disconnectAndJoin() }
        } finally {
          allowBlockEvent.countDown()
          allowTerminalCallback.countDown()
          shutdownReconnectHarness(harness, server)
        }
      }
    }

  @Test
  fun inboundByteBudgetIsReusableAfterAHandlerFails() =
    runBlocking {
      val ready = CompletableDeferred<Unit>()
      val delivered = Channel<Unit>(Channel.UNLIMITED)
      val server =
        startGatewayServer(json = Json { ignoreUnknownKeys = true }) { socket, id, _ ->
          socket.send(connectResponseFrame(id))
        }
      val harness =
        createReconnectHarness(
          onConnected = { ready.complete(Unit) },
          onEvent = { event, _ ->
            if (event == "queued") {
              delivered.trySend(Unit)
              error("Synthetic handler failure")
            }
          },
        )
      try {
        connectSession(harness.session, server.port)
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { ready.await() }
        val connection = readField<Any>(harness.session, "currentConnection")
        val listener = readField<WebSocketListener>(connection, "listener")
        val socket = readField<WebSocket>(connection, "socket")
        val frame = inboundEventWithUtf8Size(12 * 1024 * 1024)
        // Total processed bytes exceed the aggregate budget, but no more than two frames overlap.
        repeat(5) {
          listener.onMessage(socket, frame)
          withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { delivered.receive() }
        }
        assertTrue(harness.session.isReady())
      } finally {
        shutdownReconnectHarness(harness, server)
      }
    }

  private fun inboundEventWithUtf8Size(bytes: Int): String {
    val prefix = """{"type":"event","event":"queued","payload":""""
    val suffix = "\"}"
    val payloadBytes = bytes - prefix.length - suffix.length
    return prefix + "€".repeat(payloadBytes / 3) + "a".repeat(payloadBytes % 3) + suffix
  }

  @Test
  fun definitelyUnsentNodeEventRemainsQueued() =
    runBlocking {
      val json = Json { ignoreUnknownKeys = true }
      val connected = CompletableDeferred<Unit>()
      val rejectedNodeEvent = CompletableDeferred<Unit>()
      val receivedNodeEvent = CompletableDeferred<Unit>()
      val receivedNodeEventCount = AtomicInteger()
      val server =
        startGatewayServer(json = json) { webSocket, id, method ->
          when (method) {
            "connect" -> {
              webSocket.send(connectResponseFrame(id))
            }

            "node.event" -> {
              receivedNodeEventCount.incrementAndGet()
              receivedNodeEvent.complete(Unit)
              webSocket.send("""{"type":"res","id":"$id","ok":true,"payload":{}}""")
            }
          }
        }
      val harness = createReconnectHarness(onConnected = { connected.complete(Unit) })

      try {
        connectSession(harness.session, server.port)
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { connected.await() }
        val connection = readField<Any>(harness.session, "currentConnection")
        val socketField = connection.javaClass.getDeclaredField("socket").apply { isAccessible = true }
        val socket = socketField.get(connection) as WebSocket
        socketField.set(connection, RejectFirstSendWebSocket(socket) { rejectedNodeEvent.complete(Unit) })
        val outbox =
          NotificationNodeEventOutbox {
            harness.session.sendNodeEventWithOutcomeForEndpoint(null, it.event, it.payloadJson)
          }
        val deliveryJob = launch { outbox.deliver() }

        try {
          outbox.enqueue(PendingNotificationNodeEvent("notifications.changed", "{}"))
          withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { rejectedNodeEvent.await() }
          outbox.onConnected()
          withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { receivedNodeEvent.await() }
          delay(100)
          assertEquals(1, receivedNodeEventCount.get())
        } finally {
          deliveryJob.cancelAndJoin()
        }
      } finally {
        shutdownReconnectHarness(harness, server)
      }
    }

  @Test
  fun readyCallbackSkipsReentrantDisconnect() = assertReadyCallbackSkipsRetiredHello(replace = false)

  @Test
  fun readyCallbackSkipsReentrantReplacement() = assertReadyCallbackSkipsRetiredHello(replace = true)

  private fun assertReadyCallbackSkipsRetiredHello(replace: Boolean) =
    runBlocking {
      val json = Json { ignoreUnknownKeys = true }
      val retiredHello = CompletableDeferred<Unit>()
      val replacementReady = CompletableDeferred<GatewaySession.RequestLease>()
      val helloCount = AtomicInteger()
      val staleReadyCount = AtomicInteger()
      val server =
        startGatewayServer(json = json) { webSocket, id, method ->
          if (method == "connect") webSocket.send(connectResponseFrame(id))
        }
      lateinit var harness: ReconnectHarness
      harness =
        createReconnectHarness(onConnected = {
          if (helloCount.incrementAndGet() == 1) {
            if (replace) {
              connectSession(harness.session, server.port, onReady = {
                replacementReady.complete(requireNotNull(harness.session.captureRequestLease()))
              })
            } else {
              harness.session.disconnect()
            }
            retiredHello.complete(Unit)
          }
        })

      try {
        connectSession(harness.session, server.port, onReady = { staleReadyCount.incrementAndGet() })
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { retiredHello.await() }
        if (replace) {
          val ready = withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { replacementReady.await() }
          assertTrue(ready.isCurrent())
          assertEquals(2, helloCount.get())
        } else {
          withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { harness.session.disconnectAndJoin() }
          assertNull(harness.session.captureRequestLease())
          assertEquals(1, helloCount.get())
        }
        assertEquals("A hello callback that retires its connection must not publish old readiness", 0, staleReadyCount.get())
      } finally {
        shutdownReconnectHarness(harness, server)
      }
    }

  @Test
  fun connectedCallbackFailureClosesSocketBeforeRetry() =
    runBlocking {
      val json = Json { ignoreUnknownKeys = true }
      val firstClosed = CompletableDeferred<Unit>()
      val secondConnected = CompletableDeferred<Unit>()
      val callbackCount = AtomicInteger()
      val readyPublished = CompletableDeferred<Unit>()
      val readyCount = AtomicInteger()
      val server =
        startGatewayServer(
          json = json,
          onClosed = { firstClosed.complete(Unit) },
        ) { webSocket, id, method ->
          if (method == "connect") webSocket.send(connectResponseFrame(id))
        }
      val harness =
        createReconnectHarness(
          onConnected = {
            if (callbackCount.incrementAndGet() == 1) {
              throw IllegalStateException("callback failed")
            }
            secondConnected.complete(Unit)
          },
        )

      try {
        connectSession(harness.session, server.port, onReady = {
          readyCount.incrementAndGet()
          assertTrue(requireNotNull(harness.session.captureRequestLease()).isCurrent())
          readyPublished.complete(Unit)
        })
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { firstClosed.await() }
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { secondConnected.await() }
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { readyPublished.await() }
        assertEquals(2, callbackCount.get())
        assertEquals("The throwing hello callback must not publish readiness", 1, readyCount.get())
      } finally {
        shutdownReconnectHarness(harness, server)
      }
    }

  @OptIn(ExperimentalCoroutinesApi::class)
  @Test
  fun startupAdmissionWaitRetainsItsInputBeyondFiveMinutesAndStopsWithoutReplay() =
    runTest {
      val params = """{"message":"Keep this voice turn","idempotencyKey":"original-send"}"""
      val startup =
        ErrorShape(
          "UNAVAILABLE",
          "Synthetic preparation",
          GatewayErrorDetails(null, false, null, reason = "startup-sidecars", method = "chat.send"),
          retryable = true,
        )
      for (ending in listOf("ready", "cancel", "timeout")) {
        var preparing = true
        var attempts = 0
        val unknown = GatewayRequestOutcomeUnknown("request timeout")
        val lease =
          GatewaySession.RequestLease("captured-gateway") { method, payload, timeoutMs, enqueue ->
            assertEquals("chat.send", method)
            assertEquals(params, payload)
            assertEquals(321L, timeoutMs)
            enqueue { attempts += 1 }
            if (preparing) throw GatewayRequestRejected(startup)
            if (ending == "timeout") throw unknown
            "accepted"
          }
        val send = async { runCatching { lease.requestAwaitingStartup("chat.send", params, timeoutMs = 321) } }
        runCurrent()
        advanceTimeBy(300_001)
        runCurrent()
        assertFalse("Known startup refusals must retain the original caller beyond five minutes", send.isCompleted)
        val refusedAttempts = attempts
        assertTrue(refusedAttempts > 1)
        preparing = false
        if (ending == "cancel") send.cancel()
        advanceUntilIdle()
        when (ending) {
          "cancel" -> assertTrue(send.isCancelled)
          "timeout" -> assertEquals(unknown, send.await().exceptionOrNull())
          else -> assertEquals("accepted", send.await().getOrThrow())
        }
        advanceTimeBy(300_001)
        runCurrent()
        assertEquals(refusedAttempts + if (ending == "cancel") 0 else 1, attempts)
      }
    }

  @Test
  fun startupAdmissionRetryRequiresTheClosedWireContract() {
    val details = GatewayErrorDetails(null, false, null, reason = "startup-sidecars", method = "chat.send", retryable = true)
    val startup = ErrorShape("UNAVAILABLE", "Any display text", details, retryable = true)
    assertEquals(500L, startup.startupRetryDelayMs("chat.send"))
    assertEquals(100L, startup.copy(details = details.copy(retryAfterMs = -1)).startupRetryDelayMs("chat.send"))
    assertEquals(2_000L, startup.copy(details = details.copy(retryAfterMs = Int.MAX_VALUE)).startupRetryDelayMs("chat.send"))
    val unrelatedErrors =
      listOf(
        startup.copy(code = "FORBIDDEN"),
        startup.copy(retryable = false),
        startup.copy(details = null),
        startup.copy(details = details.copy(reason = "other")),
        startup.copy(details = details.copy(method = null)),
        startup.copy(details = details.copy(method = "agent")),
      )
    for (error in unrelatedErrors) {
      assertNull(error.startupRetryDelayMs("chat.send"))
    }
    assertNull(startup.startupRetryDelayMs("agent"))
  }

  @OptIn(ExperimentalCoroutinesApi::class)
  @Test
  fun audioSendWaitsForAdmissionWithoutChangingExplicitRequestDeadlines() =
    runBlocking {
      val connected = CompletableDeferred<Unit>()
      val issued = Channel<Pair<WebSocket, String>>(Channel.UNLIMITED)
      val server =
        startGatewayServer(json = Json) { socket, id, method ->
          when (method) {
            "connect" -> socket.send(connectResponseFrame(id))
            "chat.send" -> issued.trySend(socket to id).getOrThrow()
          }
        }
      val harness = createReconnectHarness(onConnected = { connected.complete(Unit) })
      val scheduler = TestCoroutineScheduler()
      val dispatcher = StandardTestDispatcher(scheduler)
      val params = """{"attachments":[{"type":"file","mimeType":"audio/wav","fileName":"voice.wav","content":"abc"}]}"""
      try {
        connectSession(harness.session, server.port)
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { connected.await() }
        val send = async(dispatcher) { harness.session.requestDetailed("chat.send", params) }
        scheduler.runCurrent()
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { issued.receive() }
        scheduler.advanceTimeBy(60_000)
        scheduler.runCurrent()
        assertFalse("Slow transcription must retain the original request", send.isCompleted)
        send.cancel()
        scheduler.runCurrent()
        send.join()
        assertTrue(send.isCancelled)

        val bounded =
          async(dispatcher) {
            runCatching { harness.session.requestDetailed("chat.send", params, timeoutMs = 1200) }
          }
        scheduler.runCurrent()
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { issued.receive() }
        scheduler.advanceTimeBy(1200)
        scheduler.runCurrent()
        assertTrue(bounded.await().exceptionOrNull() is GatewayRequestOutcomeUnknown)
      } finally {
        shutdownReconnectHarness(harness, server)
      }
    }

  @Test
  fun staleConnectionDrainCannotCancelReplacementRpc() =
    runBlocking {
      val json = Json { ignoreUnknownKeys = true }
      val firstConnected = CompletableDeferred<Unit>()
      val secondConnected = CompletableDeferred<Unit>()
      val replacementRequest = CompletableDeferred<Pair<WebSocket, String>>()
      val connectionCount = AtomicInteger(0)
      val firstServer =
        startGatewayServer(json = json) { webSocket, id, method ->
          if (method == "connect") webSocket.send(connectResponseFrame(id))
        }
      val secondServer =
        startGatewayServer(json = json) { webSocket, id, method ->
          when (method) {
            "connect" -> webSocket.send(connectResponseFrame(id))
            "slow.method" -> replacementRequest.complete(webSocket to id)
          }
        }
      val harness =
        createReconnectHarness(
          onConnected = {
            when (connectionCount.incrementAndGet()) {
              1 -> firstConnected.complete(Unit)
              2 -> secondConnected.complete(Unit)
            }
          },
        )

      try {
        connectSession(harness.session, firstServer.port)
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { firstConnected.await() }
        val oldConnection = readField<Any>(harness.session, "currentConnection")

        connectSession(harness.session, secondServer.port)
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { secondConnected.await() }
        val newRequest =
          async {
            harness.session.requestDetailed("slow.method", null, timeoutMs = 30_000)
          }
        val (replacementSocket, requestId) =
          withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { replacementRequest.await() }

        val failPending = oldConnection.javaClass.getDeclaredMethod("failPending")
        failPending.isAccessible = true
        failPending.invoke(oldConnection)

        assertNull(withTimeoutOrNull(200) { newRequest.await() })
        replacementSocket.send(
          """{"type":"res","id":"$requestId","ok":true,"payload":{"connection":2}}""",
        )
        val newResult = withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { newRequest.await() }
        assertTrue(newResult.ok)
        assertEquals("""{"connection":2}""", newResult.payloadJson)
      } finally {
        shutdownReconnectHarness(harness, firstServer, secondServer)
      }
    }

  @Suppress("UNCHECKED_CAST")
  private fun <T> readField(
    target: Any,
    name: String,
  ): T {
    val field = target.javaClass.getDeclaredField(name)
    field.isAccessible = true
    return field.get(target) as T
  }

  @Test
  fun connectToNewGatewayClosesActiveConnectionAndStartsReplacement() =
    runBlocking {
      val json = Json { ignoreUnknownKeys = true }
      val firstConnect = CompletableDeferred<Unit>()
      val firstClosed = CompletableDeferred<Unit>()
      val secondConnect = CompletableDeferred<Unit>()
      val secondClosed = CompletableDeferred<Unit>()
      val firstServer =
        startGatewayServer(
          json = json,
          onClosed = { firstClosed.complete(Unit) },
        ) { webSocket, id, method ->
          if (method == "connect") {
            firstConnect.complete(Unit)
            webSocket.send(connectResponseFrame(id))
          }
        }
      val secondServer =
        startGatewayServer(
          json = json,
          onClosed = { secondClosed.complete(Unit) },
        ) { webSocket, id, method ->
          if (method == "connect") {
            secondConnect.complete(Unit)
            webSocket.send(connectResponseFrame(id))
          }
        }
      val harness = createReconnectHarness()

      try {
        connectSession(harness.session, firstServer.port)
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { firstConnect.await() }

        connectSession(harness.session, secondServer.port)

        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { firstClosed.await() }
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { secondConnect.await() }
        assertEquals(1, secondServer.requestCount)
        harness.session.disconnect()
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { secondClosed.await() }
      } finally {
        shutdownReconnectHarness(harness, firstServer, secondServer)
      }
    }

  @Test
  fun bootstrapNodePairingRequiredKeepsReconnectActive() {
    val error =
      ErrorShape(
        code = "NOT_PAIRED",
        message = "pairing required",
        details =
          GatewayErrorDetails(
            code = "PAIRING_REQUIRED",
            canRetryWithDeviceToken = false,
            recommendedNextStep = "wait_then_retry",
            pauseReconnect = false,
            reason = "not-paired",
          ),
      )

    assertFalse(
      shouldPauseGatewayReconnectAfterAuthFailure(
        error = error,
        hasBootstrapToken = true,
        role = "node",
        scopes = emptyList(),
        pendingDeviceTokenRetry = false,
      ),
    )
  }

  @Test
  fun bootstrapNodePairingRequiredWithoutRetryHintPausesReconnect() {
    val error =
      ErrorShape(
        code = "NOT_PAIRED",
        message = "pairing required",
        details =
          GatewayErrorDetails(
            code = "PAIRING_REQUIRED",
            canRetryWithDeviceToken = false,
            recommendedNextStep = null,
            reason = "not-paired",
          ),
      )

    assertTrue(
      shouldPauseGatewayReconnectAfterAuthFailure(
        error = error,
        hasBootstrapToken = true,
        role = "node",
        scopes = emptyList(),
        pendingDeviceTokenRetry = false,
      ),
    )
  }

  @Test
  fun nonBootstrapPairingRequiredStillPausesReconnect() {
    val error =
      ErrorShape(
        code = "NOT_PAIRED",
        message = "pairing required",
        details =
          GatewayErrorDetails(
            code = "PAIRING_REQUIRED",
            canRetryWithDeviceToken = false,
            recommendedNextStep = "wait_then_retry",
            reason = "not-paired",
          ),
      )

    assertTrue(
      shouldPauseGatewayReconnectAfterAuthFailure(
        error = error,
        hasBootstrapToken = false,
        role = "node",
        scopes = emptyList(),
        pendingDeviceTokenRetry = false,
      ),
    )
  }

  @Test
  fun tokenFailuresPauseUnlessOneDeviceTokenRetryIsPending() {
    val cases =
      listOf(
        Triple("AUTH_TOKEN_MISMATCH", false, true),
        Triple("AUTH_TOKEN_MISMATCH", true, false),
        Triple("AUTH_DEVICE_TOKEN_MISMATCH", false, true),
        Triple("AUTH_DEVICE_TOKEN_STALE", false, true),
        Triple("AUTH_DEVICE_TOKEN_LEGACY", false, true),
        Triple("AUTH_TOKEN_NOT_CONFIGURED", false, true),
        Triple("AUTH_PASSWORD_MISSING", false, true),
        Triple("AUTH_PASSWORD_NOT_CONFIGURED", false, true),
        Triple("AUTH_SCOPE_MISMATCH", false, true),
        Triple("AUTH_VERIFIED_USER_REQUIRED", false, true),
      )

    for ((code, pendingDeviceTokenRetry, expected) in cases) {
      val error =
        ErrorShape(
          code = "INVALID_REQUEST",
          message = "authentication failed",
          details =
            GatewayErrorDetails(
              code = code,
              canRetryWithDeviceToken = false,
              recommendedNextStep = null,
            ),
        )
      val actual =
        shouldPauseGatewayReconnectAfterAuthFailure(
          error = error,
          hasBootstrapToken = false,
          role = "operator",
          scopes = listOf("operator.read"),
          pendingDeviceTokenRetry = pendingDeviceTokenRetry,
        )

      assertEquals("$code pending=$pendingDeviceTokenRetry", expected, actual)
    }
  }

  @Test
  fun structuredRecoveryAdviceControlsReconnectPause() {
    val cases =
      listOf(
        Triple("wait_then_retry", false, false),
        Triple("retry_with_device_token", true, false),
        Triple("retry_with_device_token", false, true),
        Triple("update_auth_configuration", false, true),
        Triple("update_auth_credentials", false, true),
        Triple("review_auth_configuration", false, true),
      )

    for ((nextStep, pendingDeviceTokenRetry, expected) in cases) {
      val error =
        ErrorShape(
          code = "INVALID_REQUEST",
          message = "authentication failed",
          details =
            GatewayErrorDetails(
              code = "AUTH_UNAUTHORIZED",
              canRetryWithDeviceToken = nextStep == "retry_with_device_token",
              recommendedNextStep = nextStep,
            ),
        )
      val actual =
        shouldPauseGatewayReconnectAfterAuthFailure(
          error = error,
          hasBootstrapToken = false,
          role = "operator",
          scopes = listOf("operator.read"),
          pendingDeviceTokenRetry = pendingDeviceTokenRetry,
        )

      assertEquals("$nextStep pending=$pendingDeviceTokenRetry", expected, actual)
    }
  }

  @Test
  fun authRateLimitPausesDespiteRetryAdvice() {
    val error =
      ErrorShape(
        code = "INVALID_REQUEST",
        message = "authentication rate limited",
        details =
          GatewayErrorDetails(
            code = "AUTH_RATE_LIMITED",
            canRetryWithDeviceToken = false,
            recommendedNextStep = "wait_then_retry",
          ),
      )

    assertTrue(
      shouldPauseGatewayReconnectAfterAuthFailure(
        error = error,
        hasBootstrapToken = false,
        role = "operator",
        scopes = listOf("operator.read"),
        pendingDeviceTokenRetry = false,
      ),
    )
  }

  @Test
  fun protocolMismatchPausesReconnect() {
    val error =
      ErrorShape(
        code = "INVALID_REQUEST",
        message = "protocol mismatch",
        details =
          GatewayErrorDetails(
            code = "PROTOCOL_MISMATCH",
            canRetryWithDeviceToken = false,
            recommendedNextStep = null,
            clientMinProtocol = 4,
            clientMaxProtocol = 4,
            expectedProtocol = 5,
            minimumProbeProtocol = 4,
          ),
      )

    assertTrue(
      shouldPauseGatewayReconnectAfterAuthFailure(
        error = error,
        hasBootstrapToken = false,
        role = "node",
        scopes = emptyList(),
        pendingDeviceTokenRetry = false,
      ),
    )
  }

  @Test
  fun bootstrapRoleUpgradeStillPausesReconnect() {
    val error =
      ErrorShape(
        code = "NOT_PAIRED",
        message = "pairing required",
        details =
          GatewayErrorDetails(
            code = "PAIRING_REQUIRED",
            canRetryWithDeviceToken = false,
            recommendedNextStep = null,
            reason = "role-upgrade",
          ),
      )

    assertTrue(
      shouldPauseGatewayReconnectAfterAuthFailure(
        error = error,
        hasBootstrapToken = true,
        role = "node",
        scopes = emptyList(),
        pendingDeviceTokenRetry = false,
      ),
    )
  }

  @Test
  fun pairingRequiredFailureNotifiesPauseReconnectProblem() =
    runBlocking {
      val json = Json { ignoreUnknownKeys = true }
      val connectFailure = CompletableDeferred<Pair<ErrorShape, Boolean>>()
      val server =
        startGatewayServer(json = json) { webSocket, id, method ->
          if (method == "connect") {
            webSocket.send(
              """
              {"type":"res","id":"$id","ok":false,"error":{"code":"NOT_PAIRED","message":"pairing required: device approval is required","details":{"code":"PAIRING_REQUIRED","reason":"not-paired","requestId":"request-1"}}}
              """.trimIndent(),
            )
          }
        }
      val harness =
        createReconnectHarness { error, pauseReconnect ->
          connectFailure.complete(error to pauseReconnect)
        }

      try {
        connectSession(harness.session, server.port)
        val (error, pauseReconnect) = withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { connectFailure.await() }

        assertEquals("PAIRING_REQUIRED", error.details?.code)
        assertEquals("not-paired", error.details?.reason)
        assertEquals("request-1", error.details?.requestId)
        assertTrue(pauseReconnect)
      } finally {
        shutdownReconnectHarness(harness, server)
      }
    }

  @Test
  fun pairingRequiredFailureDropsUnsafeRequestId() =
    runBlocking {
      val json = Json { ignoreUnknownKeys = true }
      val connectFailure = CompletableDeferred<Pair<ErrorShape, Boolean>>()
      val server =
        startGatewayServer(json = json) { webSocket, id, method ->
          if (method == "connect") {
            webSocket.send(
              """
              {"type":"res","id":"$id","ok":false,"error":{"code":"NOT_PAIRED","message":"pairing required: device approval is required","details":{"code":"PAIRING_REQUIRED","reason":"not-paired","requestId":"request-1;echo unsafe"}}}
              """.trimIndent(),
            )
          }
        }
      val harness =
        createReconnectHarness { error, pauseReconnect ->
          connectFailure.complete(error to pauseReconnect)
        }

      try {
        connectSession(harness.session, server.port)
        val (error, pauseReconnect) = withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { connectFailure.await() }

        assertEquals("PAIRING_REQUIRED", error.details?.code)
        assertEquals("not-paired", error.details?.reason)
        assertNull(error.details?.requestId)
        assertTrue(pauseReconnect)
      } finally {
        shutdownReconnectHarness(harness, server)
      }
    }

  @Test
  fun protocolMismatchFailurePreservesProtocolDetailsAndPausesReconnect() =
    runBlocking {
      val json = Json { ignoreUnknownKeys = true }
      val connectFailure = CompletableDeferred<Pair<ErrorShape, Boolean>>()
      val server =
        startGatewayServer(json = json) { webSocket, id, method ->
          if (method == "connect") {
            webSocket.send(
              """
              {"type":"res","id":"$id","ok":false,"error":{"code":"INVALID_REQUEST","message":"protocol mismatch","details":{"code":"PROTOCOL_MISMATCH","clientMinProtocol":4,"clientMaxProtocol":4,"expectedProtocol":5,"minimumProbeProtocol":4}}}
              """.trimIndent(),
            )
          }
        }
      val harness =
        createReconnectHarness { error, pauseReconnect ->
          connectFailure.complete(error to pauseReconnect)
        }

      try {
        connectSession(harness.session, server.port)
        val (error, pauseReconnect) = withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { connectFailure.await() }

        assertEquals("PROTOCOL_MISMATCH", error.details?.code)
        assertEquals(4, error.details?.clientMinProtocol)
        assertEquals(4, error.details?.clientMaxProtocol)
        assertEquals(5, error.details?.expectedProtocol)
        assertEquals(4, error.details?.minimumProbeProtocol)
        assertTrue(pauseReconnect)
      } finally {
        shutdownReconnectHarness(harness, server)
      }
    }

  @Test
  fun methodFailurePreservesMissingScopeDetails() =
    runBlocking {
      val json = Json { ignoreUnknownKeys = true }
      val connected = CompletableDeferred<Unit>()
      val server =
        startGatewayServer(json = json) { webSocket, id, method ->
          when (method) {
            "connect" -> {
              webSocket.send(connectResponseFrame(id))
            }

            "question.list" -> {
              webSocket.send(
                """
                {"type":"res","id":"$id","ok":false,"error":{"code":"FORBIDDEN","message":"permission denied","details":{"code":"MISSING_SCOPE","missingScope":"operator.questions","requiredScopes":["operator.questions"]}}}
                """.trimIndent(),
              )
            }
          }
        }
      val harness = createReconnectHarness(onConnected = { connected.complete(Unit) })

      try {
        connectSession(harness.session, server.port)
        withTimeout(LIFECYCLE_TEST_TIMEOUT_MS) { connected.await() }

        val result = harness.session.requestDetailed("question.list", "{}")

        assertFalse(result.ok)
        assertEquals("MISSING_SCOPE", result.error?.details?.code)
        assertEquals("operator.questions", result.error?.details?.missingScope)
        assertEquals(listOf("operator.questions"), result.error?.details?.requiredScopes)
        assertEquals("operator.questions", result.error?.missingScope())
      } finally {
        shutdownReconnectHarness(harness, server)
      }
    }

  private fun createReconnectHarness(
    onConnected: () -> Unit = {},
    onHello: (GatewayHelloSummary) -> Unit = {},
    onDisconnected: (String) -> Unit = {},
    deviceAuthStore: DeviceAuthTokenStore = ReconnectDeviceAuthStore(),
    onEvent: (String, String?) -> Unit = { _, _ -> },
    onInvoke: suspend (GatewayNodeInvokeRequest) -> InvokeResult = {
      InvokeResult.ok("""{"handled":true}""")
    },
    connectTimeoutMs: Long = 20_000,
    webSocketFactory: ((OkHttpClient, Request, WebSocketListener) -> WebSocket)? = null,
    lifecycleDispatcher: CoroutineDispatcher = Dispatchers.IO,
    isForeground: () -> Boolean = { false },
    ingressAuthorizationProvider: ((GatewayEndpoint) -> GatewayIngressAuthorization?)? = null,
    onConnectFailure: (ErrorShape, Boolean) -> Unit = { _, _ -> },
  ): ReconnectHarness {
    val app = RuntimeEnvironment.getApplication()
    val sessionJob = SupervisorJob()
    val session =
      GatewaySession(
        scope = CoroutineScope(sessionJob + Dispatchers.Default),
        identityStore = testDeviceIdentityStore(app),
        deviceAuthStore = deviceAuthStore,
        onConnected = { summary ->
          onConnected()
          onHello(summary)
        },
        onDisconnected = onDisconnected,
        onConnectFailure = onConnectFailure,
        onEvent = onEvent,
        onInvoke = onInvoke,
        connectTimeoutMs = connectTimeoutMs,
        webSocketFactory = webSocketFactory,
        lifecycleDispatcher = lifecycleDispatcher,
        isForeground = isForeground,
        ingressAuthorizationProvider = ingressAuthorizationProvider,
      )
    return ReconnectHarness(session = session, sessionJob = sessionJob)
  }

  private fun connectSession(
    session: GatewaySession,
    port: Int,
    token: String? = "test-token",
    onReady: (() -> Unit)? = null,
    role: String = "node",
    scopes: List<String> = listOf("node:invoke"),
    caps: List<String> = emptyList(),
    tls: GatewayTlsParams? = null,
  ) {
    val host = if (tls == null) "127.0.0.1" else "localhost"
    session.connect(
      endpoint =
        GatewayEndpoint(
          stableId = "manual|$host|$port",
          name = "test",
          host = host,
          port = port,
          tlsEnabled = tls != null,
        ),
      token = token,
      bootstrapToken = null,
      password = null,
      options =
        GatewayConnectOptions(
          role = role,
          scopes = scopes,
          caps = caps,
          commands = emptyList(),
          permissions = emptyMap(),
          client =
            GatewayClientInfo(
              id = "openclaw-android-test",
              displayName = "Android Test",
              version = "1.0.0-test",
              platform = "android",
              mode = if (role == "operator") "ui" else "node",
              instanceId = "android-test-instance",
              deviceFamily = "android",
              modelIdentifier = "test",
            ),
        ),
      tls = tls,
      onReady = onReady,
    )
  }

  private suspend fun shutdownReconnectHarness(
    harness: ReconnectHarness,
    vararg servers: ReconnectServer,
  ) {
    val failures = mutableListOf<Throwable>()
    runCatching { harness.session.disconnectAndJoin() }.exceptionOrNull()?.let(failures::add)
    runCatching { harness.sessionJob.cancelAndJoin() }.exceptionOrNull()?.let(failures::add)
    servers.forEach { server ->
      runCatching { server.shutdown() }.exceptionOrNull()?.let(failures::add)
    }
    failures.firstOrNull()?.let { failure ->
      failures.drop(1).forEach(failure::addSuppressed)
      throw failure
    }
  }

  private fun connectResponseFrame(
    id: String,
    methods: Set<String>? = emptySet(),
    capabilities: Set<String> = emptySet(),
    mainSessionKey: String = "main",
    mainKey: String = "main",
    auth: JsonObject? = null,
  ): String {
    val encodedMainSessionKey = JsonPrimitive(mainSessionKey)
    val encodedMainKey = JsonPrimitive(mainKey)
    val encodedAuth = auth?.let { ",\"auth\":$it" }.orEmpty()
    if (methods == null) {
      return """{"type":"res","id":"$id","ok":true,"payload":{"snapshot":{"sessionDefaults":{"mainSessionKey":$encodedMainSessionKey,"mainKey":$encodedMainKey}}$encodedAuth}}"""
    }
    val encodedMethods = methods.joinToString(",") { JsonPrimitive(it).toString() }
    val encodedCapabilities = capabilities.joinToString(",") { JsonPrimitive(it).toString() }
    return """{"type":"res","id":"$id","ok":true,"payload":{"features":{"methods":[$encodedMethods],"capabilities":[$encodedCapabilities]},"snapshot":{"sessionDefaults":{"mainSessionKey":$encodedMainSessionKey,"mainKey":$encodedMainKey}}$encodedAuth}}"""
  }

  private fun startGatewayServer(
    json: Json,
    onClosed: () -> Unit = {},
    challengeFrame: String = LIFECYCLE_CONNECT_CHALLENGE_FRAME,
    socketFactory: SSLSocketFactory? = null,
    onRequestFrame: (webSocket: WebSocket, id: String, method: String) -> Unit,
  ): ReconnectServer {
    val sockets = ConcurrentLinkedQueue<WebSocket>()
    val requestFrames = ConcurrentLinkedQueue<JsonObject>()
    val server =
      MockWebServer().apply {
        if (socketFactory != null) useHttps(socketFactory, false)
        dispatcher =
          object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse =
              MockResponse().withWebSocketUpgrade(
                object : WebSocketListener() {
                  override fun onOpen(
                    webSocket: WebSocket,
                    response: Response,
                  ) {
                    sockets += webSocket
                    webSocket.send(challengeFrame)
                  }

                  override fun onMessage(
                    webSocket: WebSocket,
                    text: String,
                  ) {
                    val frame = json.parseToJsonElement(text).jsonObject
                    requestFrames += frame
                    if (frame["type"]?.jsonPrimitive?.content != "req") return
                    val id = frame["id"]?.jsonPrimitive?.content ?: return
                    val method = frame["method"]?.jsonPrimitive?.content ?: return
                    onRequestFrame(webSocket, id, method)
                  }

                  override fun onClosing(
                    webSocket: WebSocket,
                    code: Int,
                    reason: String,
                  ) {
                    // Acknowledge the peer so MockWebServer can close both streams and drain its queue.
                    webSocket.close(code, reason)
                  }

                  override fun onClosed(
                    webSocket: WebSocket,
                    code: Int,
                    reason: String,
                  ) {
                    onClosed()
                  }

                  override fun onFailure(
                    webSocket: WebSocket,
                    t: Throwable,
                    response: Response?,
                  ) {
                    onClosed()
                  }
                },
              )
          }
        start()
      }
    return ReconnectServer(
      server = server,
      sockets = sockets,
      requestFrames = requestFrames,
    )
  }
}

private class RejectFirstSendWebSocket(
  private val delegate: WebSocket,
  private val onReject: () -> Unit,
) : WebSocket by delegate {
  private var rejectNext = true

  override fun send(text: String): Boolean {
    if (rejectNext) {
      rejectNext = false
      onReject()
      return false
    }
    return delegate.send(text)
  }

  override fun send(bytes: ByteString): Boolean = delegate.send(bytes)

  override fun request(): Request = delegate.request()
}
