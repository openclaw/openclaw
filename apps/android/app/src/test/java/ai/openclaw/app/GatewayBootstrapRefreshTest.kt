package ai.openclaw.app

import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.gateway.GatewayErrorDetails
import ai.openclaw.app.gateway.GatewayRegistryEntry
import ai.openclaw.app.gateway.GatewayRegistryEntryKind
import ai.openclaw.app.gateway.GatewaySession
import ai.openclaw.app.protocol.OpenClawCameraCommand
import ai.openclaw.app.voice.TalkModeManager
import android.Manifest
import android.content.Context
import android.media.AudioRecord
import android.net.ConnectivityManager
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.job
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowAudioRecord
import org.robolectric.shadows.ShadowNetwork
import org.robolectric.util.ReflectionHelpers
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class GatewayBootstrapRefreshTest {
  @Test
  fun microphoneGrantDuringTalkStartupPreservesOperatorAndStartsOnce() =
    runBlocking {
      val app = RuntimeEnvironment.getApplication()
      app
        .getSharedPreferences("openclaw.node", Context.MODE_PRIVATE)
        .edit()
        .clear()
        .commit()
      shadowOf(app).denyPermissions(Manifest.permission.RECORD_AUDIO)
      val prefs = SecurePrefs(app, app.getSharedPreferences("talk-refresh-${UUID.randomUUID()}", Context.MODE_PRIVATE))
      prefs.setManualTls(false)
      val configRequest = CompletableDeferred<GatewayWireRequest>()
      val refreshedNode = CompletableDeferred<GatewayWireRequest>()
      val closedSession = CompletableDeferred<JsonObject>()
      val captureStarted = CompletableDeferred<AudioRecord>()
      val finishCaptureRead = CountDownLatch(1)
      val operatorConnects = AtomicInteger()
      val creates = AtomicInteger()
      val refreshing = AtomicBoolean()
      val talkConfig = """{"config":{"clientHints":{"realtime":{"gatewayRelaySupported":true}}}}"""
      val gateway =
        ConsumedBootstrapGateway(sharedToken = "test-token", interceptRequest = { request ->
          when (request.method) {
            "connect" -> {
              when (
                request.params
                  .getValue("role")
                  .jsonPrimitive.content
              ) {
                "operator" -> {
                  operatorConnects.incrementAndGet() > 1
                }

                "node" -> {
                  if (refreshing.get()) {
                    refreshedNode.complete(request)
                    true
                  } else {
                    false
                  }
                }

                else -> {
                  false
                }
              }
            }

            "talk.config" -> {
              // Startup and the explicit refresh can invalidate the first read concurrently.
              if (!configRequest.complete(request)) request.reply(talkConfig)
              true
            }

            "talk.session.create" -> {
              creates.incrementAndGet()
              request.reply("""{"relaySessionId":"permission-talk"}""")
              true
            }

            "talk.session.close" -> {
              closedSession.complete(request.params)
              false
            }

            else -> {
              false
            }
          }
        })
      ShadowAudioRecord.setSourceProvider { recorder ->
        object : ShadowAudioRecord.AudioRecordSource {
          override fun readInByteArray(
            buffer: ByteArray,
            offset: Int,
            size: Int,
            blocking: Boolean,
          ): Int {
            captureStarted.complete(recorder)
            check(finishCaptureRead.await(5, TimeUnit.SECONDS)) { "Talk capture was not stopped" }
            return 0
          }
        }
      }
      val runtime = createRuntime(app, prefs)
      try {
        val endpoint = gateway.endpoint
        runtime.connect(endpoint, NodeRuntime.GatewayConnectAuth("test-token", null, null))
        withTimeout(5_000) { runtime.gatewayConnectionDisplay.first { it.statusText == "Connected" } }
        withTimeout(5_000) { runtime.gatewayConnectionHandoff.first { !it.pending } }
        val initialNode = withTimeout(5_000) { gateway.nodeConnects.receive() }
        assertEquals(
          "false",
          initialNode
            .getValue("permissions")
            .jsonObject
            .getValue("microphone")
            .jsonPrimitive.content,
        )
        val operator = ReflectionHelpers.getField<GatewaySession>(runtime, "operatorSession")
        val originalLease = checkNotNull(operator.captureRequestLease(endpoint.stableId))

        // ActivityResult starts Talk before MainActivity refreshes the changed permission surface.
        shadowOf(app).grantPermissions(Manifest.permission.RECORD_AUDIO)
        runtime.setTalkModeEnabled(true)
        val heldConfig = withTimeout(5_000) { configRequest.await() }
        refreshing.set(true)
        runtime.refreshNodePermissionSurface()
        assertTrue("A node permission grant must preserve the in-flight operator request", originalLease.isCurrent())
        val nodeRequest = withTimeout(5_000) { refreshedNode.await() }
        val nodeParams = nodeRequest.params
        assertEquals(
          "true",
          nodeParams
            .getValue("permissions")
            .jsonObject
            .getValue("microphone")
            .jsonPrimitive.content,
        )
        assertFalse(runtime.nodeConnected.value)

        heldConfig.reply(talkConfig)
        withTimeout(5_000) { runtime.talkModeListening.first { it } }
        val recorder = withTimeout(5_000) { captureStarted.await() }
        assertNull(runtime.talkFailureNotice.value)
        assertEquals(1, operatorConnects.get())
        assertEquals(1, creates.get())
        assertEquals(AudioRecord.RECORDSTATE_RECORDING, recorder.recordingState)

        runtime.setTalkModeEnabled(false)
        finishCaptureRead.countDown()
        assertEquals("permission-talk", withTimeout(5_000) { closedSession.await() }.getValue("sessionId").jsonPrimitive.content)
        val talkMode = ReflectionHelpers.getField<Lazy<TalkModeManager>>(runtime, "talkMode\$delegate").value
        withTimeout(5_000) { talkMode.audioRetirement.await() }
        assertEquals(AudioRecord.STATE_UNINITIALIZED, recorder.state)
        nodeRequest.reply(gateway.hello("node"))
        withTimeout(5_000) { runtime.nodeConnected.first { it } }
        assertFalse(runtime.talkModeEnabled.value)
        assertFalse(runtime.talkModeListening.value)
        assertEquals(1, creates.get())
        assertTrue(originalLease.isCurrent())
      } finally {
        try {
          runtime.setTalkModeEnabled(false)
          finishCaptureRead.countDown()
          closeNodeRuntimeTestFixture(runtime)
        } finally {
          ShadowAudioRecord.clearSource()
          gateway.close()
        }
      }
    }

  @Test
  fun capabilityChangeDuringSetupPreservesHandoffAndRelaunchAccess() = assertSetupHandoffSurvivesRefresh(networkAttachment = false)

  @Test
  fun networkAttachmentDuringSetupPreservesHandoffAndRelaunchAccess() = assertSetupHandoffSurvivesRefresh(networkAttachment = true)

  private fun assertSetupHandoffSurvivesRefresh(networkAttachment: Boolean) =
    runBlocking {
      val app = RuntimeEnvironment.getApplication()
      // Robolectric owns this application's preference directory; no live app state is used.
      app
        .getSharedPreferences("openclaw.node", Context.MODE_PRIVATE)
        .edit()
        .clear()
        .commit()
      val secure = app.getSharedPreferences("bootstrap-refresh-${UUID.randomUUID()}", Context.MODE_PRIVATE)
      val prefs =
        SecurePrefs(app, secure).apply {
          setManualTls(false)
          setCameraEnabled(false)
        }
      val gateway = ConsumedBootstrapGateway()
      val endpoint = gateway.endpoint
      // Start without cold-start auto-connect, then use the normal setup admission boundary.
      var runtime = createRuntime(app, prefs)
      try {
        val operation = checkNotNull(runtime.beginGatewayConnectionOperation { true })
        assertTrue(
          runtime.configureGatewayAndConnect(
            endpoint = endpoint,
            explicitAuth = NodeRuntime.GatewayConnectAuth(null, "setup-token", null),
            operation = operation,
            replaceAuth = true,
            clearComposer = {},
          ) {
            prefs.saveGatewayCredentials(endpoint.stableId, bootstrapToken = "setup-token")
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
          },
        )
        val initial = withTimeout(5_000) { gateway.nodeConnects.receive() }
        assertEquals("setup-token", initial.auth()["bootstrapToken"]?.jsonPrimitive?.content)
        val delayedHello = withTimeout(5_000) { gateway.consumedBootstrap.await() }

        // The Gateway has consumed the setup code, but Android has not received the role grants.
        // Changing an onboarding capability must not replace that in-flight handoff socket.
        runtime.setCameraEnabled(true)
        if (networkAttachment) {
          val network = ShadowNetwork.newInstance(321)
          shadowOf(app.getSystemService(ConnectivityManager::class.java)).networkCallbacks.toList().forEach { callback ->
            callback.onAvailable(network)
          }
        }
        delayedHello.reply(gateway.hello("node", bootstrap = true))

        val refreshed = withTimeout(5_000) { gateway.nodeConnects.receive() }
        assertEquals("node-token", refreshed.auth()["token"]?.jsonPrimitive?.content)
        assertNull(refreshed.auth()["bootstrapToken"])
        assertTrue(refreshed["commands"]!!.jsonArray.any { it.jsonPrimitive.content == OpenClawCameraCommand.Snap.rawValue })
        withTimeout(5_000) { runtime.gatewayConnectionDisplay.first { it.isConnected } }
        assertNull(prefs.loadGatewayCredentials(endpoint.stableId).bootstrapToken)

        closeNodeRuntimeTestFixture(runtime)
        val reopenedPrefs = SecurePrefs(app, secure)
        runtime = createRuntime(app, reopenedPrefs)
        assertTrue(runtime.connectSwitchingGateway(endpoint))
        val relaunched = withTimeout(5_000) { gateway.nodeConnects.receive() }
        assertEquals("node-token", relaunched.auth()["token"]?.jsonPrimitive?.content)
        assertNull(relaunched.auth()["bootstrapToken"])
        withTimeout(5_000) { runtime.gatewayConnectionDisplay.first { it.isConnected } }
        assertNull(reopenedPrefs.loadGatewayCredentials(endpoint.stableId).bootstrapToken)
      } finally {
        try {
          closeNodeRuntimeTestFixture(runtime)
        } finally {
          gateway.close()
        }
      }
    }

  private fun JsonObject.auth(): JsonObject = getValue("auth").jsonObject

  private suspend fun createRuntime(
    context: Context,
    prefs: SecurePrefs,
  ): NodeRuntime =
    NodeRuntime.forGatewayAuthReset(context, prefs).also { runtime ->
      // Retire discovery/fleet producers before arming the saved gateway. Keep the runtime's
      // parent alive for actual setup, socket IO, capability refresh and readiness callbacks.
      val startupJobs =
        ReflectionHelpers
          .getField<CoroutineScope>(runtime, "scope")
          .coroutineContext.job.children
          .toList()
      startupJobs.forEach { it.cancel() }
      startupJobs.joinAll()
    }

  private class ConsumedBootstrapGateway(
    private val sharedToken: String? = null,
    private val interceptRequest: (GatewayWireRequest) -> Boolean = { false },
  ) {
    val nodeConnects = Channel<JsonObject>(Channel.UNLIMITED)
    val consumedBootstrap = CompletableDeferred<GatewayWireRequest>()
    private val bootstrapConsumed = AtomicBoolean()
    private val server = GatewayWireTestServer(prepareResponse = ::response)
    val endpoint get() = server.endpoint

    private fun response(request: GatewayWireRequest): suspend () -> Unit {
      if (interceptRequest(request)) return {}
      if (request.method != "connect") {
        val payload =
          if (request.method == "agents.list") {
            """{"defaultId":"main","mainKey":"main","agents":[{"id":"main"}]}"""
          } else {
            "{}"
          }
        return { request.reply(payload) }
      }
      val params = request.params
      val role = params.getValue("role").jsonPrimitive.content
      val auth = params["auth"]?.jsonObject
      if (role == "node") nodeConnects.trySend(params)
      if (auth?.get("bootstrapToken")?.jsonPrimitive?.content == "setup-token") {
        if (bootstrapConsumed.compareAndSet(false, true)) {
          consumedBootstrap.complete(request)
        } else {
          request.reject(
            ErrorShape("UNAUTHORIZED", "bootstrap token invalid or expired", GatewayErrorDetails("AUTH_BOOTSTRAP_TOKEN_INVALID", false, null)),
          )
        }
        return {}
      }
      val token = auth?.get("token")?.jsonPrimitive?.content
      if (token != "$role-token" && (sharedToken == null || token != sharedToken)) {
        request.reject(ErrorShape("UNAUTHORIZED", "device token mismatch", GatewayErrorDetails("AUTH_DEVICE_TOKEN_MISMATCH", false, null)))
        return {}
      }
      request.reply(hello(role))
      return {}
    }

    fun hello(
      role: String,
      bootstrap: Boolean = false,
    ): String {
      val handoff = if (bootstrap) ""","deviceTokens":[{"deviceToken":"operator-token","role":"operator","scopes":["operator.read","operator.write"]}]""" else ""
      return """{"auth":{"deviceToken":"$role-token","role":"$role","scopes":[]$handoff},"features":{"methods":["agents.list"]},"snapshot":{"sessionDefaults":{"mainSessionKey":"main"}}}"""
    }

    suspend fun close() {
      try {
        server.close()
      } finally {
        nodeConnects.close()
      }
    }
  }
}
