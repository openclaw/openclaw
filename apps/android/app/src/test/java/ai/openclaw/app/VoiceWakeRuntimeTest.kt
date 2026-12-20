package ai.openclaw.app

import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.gateway.GatewayEndpoint
import ai.openclaw.app.gateway.GatewayRequestRejected
import ai.openclaw.app.gateway.GatewaySession
import ai.openclaw.app.node.ConnectionManager
import ai.openclaw.app.voice.TalkChime
import ai.openclaw.app.voice.TalkModeManager
import android.Manifest
import android.content.Context
import android.os.Bundle
import android.os.Looper
import android.speech.SpeechRecognizer
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModelStore
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowMediaPlayer
import org.robolectric.shadows.ShadowSpeechRecognizer
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList

@RunWith(RobolectricTestRunner::class)
class VoiceWakeRuntimeTest {
  private var runtimeUnderTest: NodeRuntime? = null
  private var gatewayUnderTest: NodeRuntimeGatewayTestFixture? = null

  @After
  fun closeRuntime() {
    runBlocking {
      val gateway = gatewayUnderTest
      if (gateway != null) gateway.close() else runtimeUnderTest?.let(::closeNodeRuntimeTestFixture)
    }
  }

  @Test
  fun disconnectedSaveDoesNotCreateLocalOverride() {
    val runtime = createTestRuntime()

    runtime.setVoiceWakeWords(listOf("hey claw"))

    assertEquals(listOf("openclaw", "claude", "computer"), runtime.voiceWakeWords.value)
    assertEquals("Connect to a Gateway to save wake words", runtime.voiceWakeWordsNoticeText.value)
    assertFalse(runtime.voiceWakeWordsSaving.value)
  }

  @Test
  @Config(sdk = [34])
  fun acceptedWakeCommandsOpenTheirReplyChatAndRespectTheListeningChime() =
    drainWithMainLooper {
      val app = RuntimeEnvironment.getApplication() as NodeApp
      shadowOf(app).grantPermissions(Manifest.permission.RECORD_AUDIO)
      ShadowSpeechRecognizer.setIsOnDeviceRecognitionAvailable(true)
      val runtime = createTestRuntime()
      val gateway = NodeRuntimeGatewayTestFixture(runtime).also { gatewayUnderTest = it }
      val previousRuntime = app.peekRuntime()
      writeField(app, "runtimeInstance", runtime)
      val viewModel = MainViewModel(app, readField<SecurePrefs>(runtime, "prefs"), SavedStateHandle())
      val models = ViewModelStore().apply { put("wake", viewModel) }
      val players = CopyOnWriteArrayList<ShadowMediaPlayer>()
      ShadowMediaPlayer.setMediaInfoProvider { ShadowMediaPlayer.MediaInfo(60_000, 0) }
      ShadowMediaPlayer.setCreateListener { _, shadow -> players += shadow }
      try {
        withContext(Dispatchers.Main) {
          viewModel.setForeground(true)
          viewModel.setVoiceWakeEnabled(true)
        }
        gateway.respond = { request ->
          if (request.method == "connect" && request.params["role"]?.jsonPrimitive?.content == "node") {
            """{"server":{"host":"runtime-wire"},"auth":{"role":"node","scopes":[]}}"""
          } else {
            null
          }
        }
        gateway.connect(mainSessionKey = "agent:main:voice")
        val connectionManager = readField<ConnectionManager>(runtime, "connectionManager")
        readField<GatewaySession>(runtime, "nodeSession").connect(
          gateway.endpoint,
          "synthetic-runtime-proof",
          null,
          null,
          connectionManager.buildNodeConnectOptions(),
        )
        gateway.await {
          readField<MutableStateFlow<Boolean>>(runtime, "_nodeConnected").value &&
            readField<String?>(runtime, "voiceWakeWordsGatewayStableId") == gateway.endpoint.stableId
        }
        var previousRecognizer: SpeechRecognizer? = null
        for (chimeEnabled in listOf(false, true)) {
          withContext(Dispatchers.Main) {
            viewModel.setTalkChimeEnabled(TalkChime.Listening, chimeEnabled)
            viewModel.switchChatSession("agent:main:other")
            viewModel.requestHomeDestination(HomeDestination.Settings)
          }
          gateway.await {
            ShadowSpeechRecognizer.getLatestSpeechRecognizer()?.let { it !== previousRecognizer } == true
          }
          val platform = checkNotNull(ShadowSpeechRecognizer.getLatestSpeechRecognizer())
          val recognizer = shadowOf(platform)
          val earlierRequests = gateway.requests.toSet()
          withContext(Dispatchers.Main) {
            recognizer.triggerOnReadyForSpeech(Bundle())
            recognizer.triggerOnSegmentResults(
              Bundle().apply {
                putStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION, arrayListOf("computer show status"))
              },
            )
          }
          var request: GatewayWireRequest? = null
          gateway.await {
            request = gateway.requests.firstOrNull {
              it !in earlierRequests && it.method == "node.event" && it.params["event"]?.jsonPrimitive?.content == "voice.transcript"
            }
            request != null
          }
          val payload = Json.parseToJsonElement(checkNotNull(request).params.getValue("payloadJSON").jsonPrimitive.content).jsonObject
          val voiceSession = payload.getValue("sessionKey").jsonPrimitive.content
          assertEquals("show status", payload.getValue("text").jsonPrimitive.content)
          assertNotEquals("agent:main:other", voiceSession)
          var heardCue = false
          val presented = withTimeoutOrNull(5_000) {
            while (true) {
              heardCue = heardCue || players.any { it.state == ShadowMediaPlayer.State.STARTED }
              if (viewModel.requestedHomeDestination.value == HomeDestination.Chat &&
                runtime.chat.sessionKey.value == voiceSession && (!chimeEnabled || heardCue)
              ) {
                break
              }
              delay(1)
            }
            true
          } ?: false
          assertTrue("A wake command must open its own reply chat and play the enabled acknowledgement", presented)
          if (!chimeEnabled) {
            gateway.await { ShadowSpeechRecognizer.getLatestSpeechRecognizer() !== platform }
            assertTrue("Muting the listening chime must not prevent opening the reply chat", players.isEmpty())
          }
          previousRecognizer = platform
        }
      } finally {
        withContext(Dispatchers.Main) {
          viewModel.setVoiceWakeEnabled(false)
          models.clear()
        }
        gateway.await { players.all { it.state == ShadowMediaPlayer.State.END } }
        writeField(app, "runtimeInstance", previousRuntime)
        ShadowMediaPlayer.resetStaticState()
      }
    }

  @Test
  fun successfulSaveCommitsGatewayCanonicalWords() =
    runBlocking {
      val gateway = createGateway()
      val runtime = gateway.runtime
      gateway.respond = { request ->
        if (request.method == "voicewake.set") """{"triggers":[" gateway claw "]}""" else null
      }

      runtime.setVoiceWakeWords(listOf("local draft"))
      gateway.request("voicewake.set")
      withTimeout(5_000) {
        while (runtime.voiceWakeWordsSaving.value || runtime.voiceWakeWordsNoticeText.value == null) delay(10)
      }

      assertEquals(listOf("gateway claw"), runtime.voiceWakeWords.value)
      assertEquals("Wake words saved", runtime.voiceWakeWordsNoticeText.value)
    }

  @Test
  fun failedGatewaySaveKeepsAuthoritativeWords() =
    runBlocking {
      val gateway = createGateway()
      val runtime = gateway.runtime
      gateway.respond = { request ->
        if (request.method == "voicewake.set") throw GatewayRequestRejected(ErrorShape("UNAVAILABLE", "write rejected"))
        null
      }

      runtime.setVoiceWakeWords(listOf("local draft"))
      gateway.request("voicewake.set")
      withTimeout(5_000) {
        while (runtime.voiceWakeWordsSaving.value || runtime.voiceWakeWordsNoticeText.value == null) delay(10)
      }

      assertEquals(listOf("openclaw", "claude", "computer"), runtime.voiceWakeWords.value)
      assertEquals("Could not save wake words", runtime.voiceWakeWordsNoticeText.value)
    }

  @Test
  fun responseFromRetiredGatewayDoesNotPublish() =
    runBlocking {
      val gateway = createGateway()
      val runtime = gateway.runtime
      val response = CompletableDeferred<String>()
      gateway.respond = { request ->
        if (request.method == "voicewake.set") response.await() else null
      }

      runtime.setVoiceWakeWords(listOf("stale words"))
      gateway.request("voicewake.set")
      withTimeout(5_000) {
        while (!runtime.voiceWakeWordsSaving.value) delay(10)
      }
      writeField(runtime, "gatewayDataGeneration", readField<Long>(runtime, "gatewayDataGeneration") + 1)
      response.complete("""{"triggers":["stale words"]}""")
      withTimeout(5_000) {
        while (runtime.voiceWakeWordsSaving.value) delay(10)
      }

      assertEquals(listOf("openclaw", "claude", "computer"), runtime.voiceWakeWords.value)
      assertEquals(null, runtime.voiceWakeWordsNoticeText.value)
    }

  @Test
  fun delayedSaveResponseCannotOverwriteNewerGatewayEvent() =
    runBlocking {
      val gateway = createGateway()
      val runtime = gateway.runtime
      val endpoint = gateway.endpoint
      val response = CompletableDeferred<String>()
      gateway.respond = { request ->
        if (request.method == "voicewake.set") response.await() else null
      }

      runtime.setVoiceWakeWords(listOf("local draft"))
      gateway.request("voicewake.set")
      withTimeout(5_000) {
        while (!runtime.voiceWakeWordsSaving.value) delay(10)
      }
      runtime.applyNodeVoiceWakeWords(
        endpointStableId = endpoint.stableId,
        payloadJson = """{"triggers":["newer gateway words"]}""",
        isCurrentConnection = { true },
      )
      response.complete("""{"triggers":["local draft"]}""")
      withTimeout(5_000) {
        while (runtime.voiceWakeWordsSaving.value) delay(10)
      }

      assertEquals(listOf("newer gateway words"), runtime.voiceWakeWords.value)
    }

  @Test
  fun nodeOnlyVoiceWakeEventPublishesForCurrentGateway() {
    val runtime = createTestRuntime()
    val endpoint = seedConnectedRuntime(runtime)

    runtime.applyNodeVoiceWakeWords(
      endpointStableId = endpoint.stableId,
      payloadJson = """{"triggers":[" node claw "]}""",
      isCurrentConnection = { true },
    )

    assertEquals(listOf("node claw"), runtime.voiceWakeWords.value)
  }

  @Test
  fun nodeOnlyVoiceWakeEventIgnoresRetiredConnection() {
    val runtime = createTestRuntime()
    val endpoint = seedConnectedRuntime(runtime)

    runtime.applyNodeVoiceWakeWords(
      endpointStableId = endpoint.stableId,
      payloadJson = """{"triggers":[" stale claw "]}""",
      isCurrentConnection = { false },
    )

    assertEquals(listOf("openclaw", "claude", "computer"), runtime.voiceWakeWords.value)
  }

  @Test
  fun gatewaySwitchClearsWordsAndBlocksSaveUntilRefresh() {
    val runtime = createTestRuntime()
    val firstEndpoint = seedConnectedRuntime(runtime)
    runtime.applyNodeVoiceWakeWords(
      endpointStableId = firstEndpoint.stableId,
      payloadJson = """{"triggers":["gateway a"]}""",
      isCurrentConnection = { true },
    )
    assertEquals(listOf("gateway a"), runtime.voiceWakeWords.value)

    val secondEndpoint = GatewayEndpoint.manual("127.0.0.2", 18789)
    writeField(runtime, "connectedEndpoint", secondEndpoint)
    invokeNoArg(runtime, "invalidateVoiceWakeWordsForGateway")
    runtime.setVoiceWakeWords(listOf("stale overwrite"))

    assertEquals(listOf("openclaw", "claude", "computer"), runtime.voiceWakeWords.value)
    assertEquals("Connect to a Gateway to save wake words", runtime.voiceWakeWordsNoticeText.value)
  }

  @Test
  fun capabilityRefreshTracksGatewayWakeWordReadiness() {
    val app = RuntimeEnvironment.getApplication()
    shadowOf(app).grantPermissions(Manifest.permission.RECORD_AUDIO)
    val securePrefs =
      app.getSharedPreferences(
        "openclaw.node.voicewake.runtime.test.${UUID.randomUUID()}",
        Context.MODE_PRIVATE,
      )
    val prefs = SecurePrefs(app, securePrefsOverride = securePrefs)
    prefs.setVoiceWakeEnabled(true)
    val runtime = NodeRuntime(app, prefs, mode = NodeRuntimeMode.ScreenshotFixture).also { runtimeUnderTest = it }
    val endpoint = GatewayEndpoint.manual("127.0.0.1", 18789)
    writeField(runtime, "connectedEndpoint", endpoint)

    assertFalse(readField<Boolean>(runtime, "lastVoiceWakeCapabilityEnabled"))
    writeField(runtime, "voiceWakeWordsGatewayStableId", endpoint.stableId)
    readField<CoroutineScope>(runtime, "scope").coroutineContext[Job]?.cancel()
    invokeNoArg(runtime, "refreshVoiceWakeCapabilitySurfaceIfChanged")

    assertTrue(readField<Boolean>(runtime, "lastVoiceWakeCapabilityEnabled"))
  }

  @Test
  @Config(sdk = [34])
  fun permissionSurfaceRefreshUpdatesVoiceWakeAfterMicrophoneGrantAndRevoke() =
    runBlocking {
      val app = RuntimeEnvironment.getApplication()
      shadowOf(app).denyPermissions(Manifest.permission.RECORD_AUDIO)
      val runtime = createTestRuntime()
      // Retire background collectors so only the permission callback can refresh this state.
      readField<CoroutineScope>(runtime, "scope").coroutineContext[Job]?.cancelAndJoin()
      assertTrue(runtime.voiceWakeAvailable.value)
      runtime.setVoiceWakeEnabled(true)
      assertEquals("Microphone permission required", runtime.voiceWakeStatusText.value)

      shadowOf(app).grantPermissions(Manifest.permission.RECORD_AUDIO)
      runtime.refreshNodePermissionSurface()

      // No Gateway is connected, so permission recovery must still respect wake-word readiness.
      assertEquals("Paused", runtime.voiceWakeStatusText.value)
      assertFalse(runtime.voiceWakeIsListening.value)

      shadowOf(app).denyPermissions(Manifest.permission.RECORD_AUDIO)
      runtime.refreshNodePermissionSurface()

      assertEquals("Microphone permission required", runtime.voiceWakeStatusText.value)
      assertTrue(runtime.voiceWakeEnabled.value)
    }

  @Test
  fun cameraAudioOwnershipBlocksVoiceNoteUntilRelease() {
    val runtime = createTestRuntime()

    assertEquals(true, runtime.setCameraAudioCaptureActive(true))
    assertFalse(runtime.tryAcquireVoiceNoteMic())

    assertEquals(true, runtime.setCameraAudioCaptureActive(false))
    assertEquals(true, runtime.tryAcquireVoiceNoteMic())
    runtime.releaseVoiceNoteMic()
  }

  @Test
  fun dictationAndVoiceNoteCannotShareTheMicrophone() {
    val runtime = createTestRuntime()

    assertTrue(runtime.tryAcquireDictationMic())
    assertFalse(runtime.tryAcquireVoiceNoteMic())
    assertFalse(runtime.setCameraAudioCaptureActive(true))

    runtime.releaseDictationMic()
    assertTrue(runtime.tryAcquireVoiceNoteMic())
    assertFalse(runtime.tryAcquireDictationMic())

    runtime.releaseVoiceNoteMic()
    assertTrue(runtime.tryAcquireDictationMic())
    runtime.releaseDictationMic()

    assertTrue(runtime.setCameraAudioCaptureActive(true))
    assertFalse(runtime.tryAcquireDictationMic())
    assertTrue(runtime.setCameraAudioCaptureActive(false))
  }

  @Test
  fun reassertingActiveTalkDoesNotInvalidateItsTerminalOwner() {
    val runtime = createTestRuntime()
    shadowOf(RuntimeEnvironment.getApplication()).grantPermissions(Manifest.permission.RECORD_AUDIO)
    val manager = readField<Lazy<TalkModeManager>>(runtime, "talkMode\$delegate").value
    readField<MutableStateFlow<VoiceCaptureMode>>(runtime, "_voiceCaptureMode").value = VoiceCaptureMode.TalkMode
    readField<MutableStateFlow<Boolean>>(runtime, "externalAudioCaptureActive").value = true
    readField<MutableStateFlow<Boolean>>(manager, "_isEnabled").value = true
    val notification = readField<() -> ((() -> Boolean) -> Unit)>(manager, "captureRelayStopNotification").invoke()

    runtime.setTalkModeEnabled(true)
    readField<MutableStateFlow<Boolean>>(manager, "_isEnabled").value = false
    notification { true }

    assertEquals(VoiceCaptureMode.Off, runtime.voiceCaptureMode.value)
  }

  @Test
  fun stoppingNativePttKeepsMicOwnedUntilMainDestroysTheRetiredRecognizer() =
    runBlocking {
      val runtime = createTestRuntime()
      val manager = readField<Lazy<TalkModeManager>>(runtime, "talkMode\$delegate").value
      val recognizer = SpeechRecognizer.createSpeechRecognizer(RuntimeEnvironment.getApplication())
      writeField(manager, "recognizer", recognizer)
      writeField(manager, "activePttCaptureId", "native-ptt")

      withContext(Dispatchers.Default) { runtime.setTalkModeEnabled(false) }
      assertFalse(shadowOf(recognizer).isDestroyed)
      assertFalse("Off must retain the native recognizer while Main cleanup is queued", runtime.tryAcquireVoiceNoteMic())
      shadowOf(Looper.getMainLooper()).idle()
      withTimeout(5_000) {
        while (!runtime.tryAcquireVoiceNoteMic()) delay(10)
      }
      assertTrue(shadowOf(recognizer).isDestroyed)
      runtime.releaseVoiceNoteMic()
    }

  private fun createTestRuntime(): NodeRuntime {
    val app = RuntimeEnvironment.getApplication()
    val securePrefs =
      app.getSharedPreferences(
        "openclaw.node.voicewake.runtime.test.${UUID.randomUUID()}",
        Context.MODE_PRIVATE,
      )
    return NodeRuntime(app, SecurePrefs(app, securePrefsOverride = securePrefs)).also { runtimeUnderTest = it }
  }

  private suspend fun createGateway(): NodeRuntimeGatewayTestFixture {
    val runtime = createTestRuntime()
    return NodeRuntimeGatewayTestFixture(runtime).also {
      gatewayUnderTest = it
      it.connect()
      it.await { readField<String?>(runtime, "voiceWakeWordsGatewayStableId") == it.endpoint.stableId }
    }
  }

  private fun seedConnectedRuntime(runtime: NodeRuntime): GatewayEndpoint {
    val endpoint = GatewayEndpoint.manual("127.0.0.1", 18789)
    writeField(runtime, "connectedEndpoint", endpoint)
    runtime.applyNodeVoiceWakeWords(
      endpointStableId = endpoint.stableId,
      payloadJson = """{"triggers":["openclaw","claude","computer"]}""",
      isCurrentConnection = { true },
    )
    return endpoint
  }

  private fun invokeNoArg(
    target: Any,
    name: String,
  ) {
    val method = target.javaClass.getDeclaredMethod(name)
    method.isAccessible = true
    method.invoke(target)
  }

  private fun writeField(
    target: Any,
    name: String,
    value: Any?,
  ) {
    var type: Class<*>? = target.javaClass
    while (type != null) {
      val field = runCatching { type.getDeclaredField(name) }.getOrNull()
      if (field != null) {
        field.isAccessible = true
        field.set(target, value)
        return
      }
      type = type.superclass
    }
    error("missing field $name")
  }

  @Suppress("UNCHECKED_CAST")
  private fun <T> readField(
    target: Any,
    name: String,
  ): T {
    var type: Class<*>? = target.javaClass
    while (type != null) {
      val field = runCatching { type.getDeclaredField(name) }.getOrNull()
      if (field != null) {
        field.isAccessible = true
        return field.get(target) as T
      }
      type = type.superclass
    }
    error("missing field $name")
  }
}
