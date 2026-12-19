package ai.openclaw.app.voice

import ai.openclaw.app.NodeRuntime
import ai.openclaw.app.NodeRuntimeMode
import ai.openclaw.app.SecurePrefs
import ai.openclaw.app.VoiceCaptureMode
import ai.openclaw.app.closeNodeRuntimeTestFixture
import ai.openclaw.app.gateway.DeviceAuthStore
import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.gateway.GatewayClientInfo
import ai.openclaw.app.gateway.GatewayConnectOptions
import ai.openclaw.app.gateway.GatewayEndpoint
import ai.openclaw.app.gateway.GatewayRequestRejected
import ai.openclaw.app.gateway.GatewaySession
import ai.openclaw.app.gateway.GatewaySessionRouting
import ai.openclaw.app.gateway.testDeviceIdentityStore
import ai.openclaw.app.i18n.NativeStringResources
import ai.openclaw.app.i18n.NativeText
import ai.openclaw.app.i18n.nativeText
import ai.openclaw.app.i18n.notifyNativeLocaleChanged
import ai.openclaw.app.i18n.verbatimText
import android.Manifest
import android.content.ComponentName
import android.content.IntentFilter
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.MediaRecorder
import android.os.Bundle
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.speech.RecognitionListener
import android.speech.RecognitionService
import android.speech.SpeechRecognizer
import android.speech.tts.TextToSpeech
import android.util.Base64
import androidx.core.os.LocaleListCompat
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.ThreadContextElement
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestCoroutineScheduler
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowAudioTrack
import org.robolectric.shadows.ShadowLog
import org.robolectric.shadows.ShadowSpeechRecognizer
import org.robolectric.shadows.ShadowSystemClock
import org.robolectric.shadows.ShadowTextToSpeech
import java.time.Duration
import java.util.Locale
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import kotlin.coroutines.AbstractCoroutineContextElement
import kotlin.coroutines.CoroutineContext
import kotlin.time.Duration.Companion.seconds

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class TalkModeManagerTest {
  @Test
  fun selectedOwnerStaysBoundUntilTalkRestarts() = checkTalkSelection("custom", "custom", "custom")

  @Test
  fun qualifiedTalkKeysKeepTheirOwnerAndCase() = checkTalkSelection("agent:scout:Custom", "agent:writer:Custom", "Custom")

  @Test
  fun talkPreservesExplicitMainAddress() = checkTalkSelection("agent:scout:main", "agent:writer:main", "main")

  @Test
  fun globalTalkUsesTheSelectedOwnersMainAlias() = checkTalkSelection("global", "global", "workbench", "global")

  @Test
  fun relayCreationDuringPushToTalkFinalizationKeepsTheCallOwner() = checkTalkSelection("custom", "custom", "custom", finishingPtt = true)

  @Test
  fun relayRefusesConfirmedBareRowBeforeOpeningItsQualifiedTwin() =
    runBlocking {
      val destinations = ConcurrentLinkedQueue<String>()
      withStartedTalk(responseForRequest = { request, _ ->
        val method = request.getValue("method").jsonPrimitive.content
        if (method == "talk.session.create") {
          val params = request.getValue("params").jsonObject
          destinations.add(params.getValue("sessionKey").jsonPrimitive.content)
        }
        if (method == "sessions.resolve") """{"ok":true,"key":"Legacy","agentId":"scout"}""" else null
      }) { proof ->
        proof.manager.stopAllCapture()
        proof.drainCancelledCapture()
        proof.manager.setEnabled(true, sessionKey = "agent:scout:Legacy", selectedKey = "Legacy")
        awaitTalkWork(proof) { !proof.manager.isEnabled.value }
        val notice = proof.manager.failureNotice.value
        assertEquals("Select an agent conversation to start Talk.", notice?.text)
        assertEquals(listOf("main"), destinations.toList())
      }
    }

  private fun checkTalkSelection(
    first: String,
    second: String,
    expectedSuffix: String,
    mainSessionKey: String = "agent:main:workbench",
    finishingPtt: Boolean = false,
  ) = runBlocking {
    val destinations = ConcurrentLinkedQueue<String>()
    val app = RuntimeEnvironment.getApplication()
    val runtime = NodeRuntime(app, SecurePrefs(app, app.getSharedPreferences("talk-owner", 0)), mode = NodeRuntimeMode.ScreenshotFixture)
    try {
      withStartedTalk(
        enable = { manager ->
          setPrivateField(runtime, "talkMode\$delegate", lazyOf(manager))
          setPrivateField(runtime.chat, "sessionRouting", { GatewaySessionRouting(mainSessionKey, "workbench") })
          runtime.switchChatSession(first, "scout")
          runtime.setTalkModeEnabled(true)
          if (finishingPtt) setPrivateField(manager, "finishingPttCaptureId", "finishing")
          runtime.switchChatSession(second, "writer")
          manager.setMainSessionKey("agent:main:phone")
        },
        responseForRequest = { request, _ ->
          if (request.getValue("method").jsonPrimitive.content == "talk.session.create") {
            val params = request.getValue("params").jsonObject
            destinations.add(params.getValue("sessionKey").jsonPrimitive.content)
          }
          null
        },
      ) { proof ->
        if (finishingPtt) setPrivateField(proof.manager, "finishingPttCaptureId", null)
        assertEquals(listOf("agent:scout:$expectedSuffix"), destinations.toList())
        runtime.setTalkModeEnabled(false)
        proof.drainCancelledCapture()
        runtime.setTalkModeEnabled(true)
        awaitTalkWork(proof) { destinations.size == 2 && proof.manager.isListening.value }
        assertEquals("agent:writer:$expectedSuffix", destinations.last())
      }
    } finally {
      closeNodeRuntimeTestFixture(runtime)
    }
  }

  @Test
  fun phoneRealtimeRetriesWithoutLanguageWhenOlderGatewayRejectsCreateParams() =
    runTest {
      val requestedLanguages = mutableListOf<String?>()

      val payload =
        requestPhoneRealtimeSessionWithLanguageFallback("de") { language ->
          requestedLanguages += language
          if (requestedLanguages.size == 1) {
            throw GatewayRequestRejected(
              ErrorShape(
                code = "INVALID_REQUEST",
                message = "invalid talk.session.create params at root",
              ),
            )
          }
          """{"relaySessionId":"relay-1"}"""
        }

      assertEquals("""{"relaySessionId":"relay-1"}""", payload)
      assertEquals(listOf("de", null), requestedLanguages)
    }

  @Test
  fun phoneRealtimeDoesNotRetryUnrelatedGatewayErrors() =
    runTest {
      var attempts = 0

      val error =
        runCatching {
          requestPhoneRealtimeSessionWithLanguageFallback("de") {
            attempts += 1
            throw GatewayRequestRejected(
              ErrorShape(
                code = "INVALID_REQUEST",
                message = "invalid talk.session.appendAudio params",
              ),
            )
          }
        }.exceptionOrNull()

      assertTrue(error is GatewayRequestRejected)
      assertEquals(1, attempts)
    }

  @Test
  fun stopTtsWithoutOutputIdentityCancelsPlaybackWithoutReplacingCancellationWaiter() =
    runTest {
      withStartedLocalPlayback { manager, playbackJob, player ->
        val pendingClear = CompletableDeferred<String?>()
        installRealtimeSession(manager, "relay-1")
        manager.realtimeEvent("""{"relaySessionId":"relay-1","type":"audio","talkEvent":{"turnId":" "},"audioBase64":""}""")
        setPrivateField(manager, "pendingRealtimeOutputClear", pendingClear)
        val stops = player.stopCalls

        manager.stopTts()
        runCurrent()

        assertTrue(playbackJob.isCancelled)
        assertEquals(stops + 1, player.stopCalls)
        assertTrue(readPrivateField(manager, "pendingRealtimeOutputClear") === pendingClear)
      }
    }

  @Test
  fun retiredStopTtsCannotReplaceAnotherCancellationWaiter() =
    runTest {
      val manager = createManager(scope = backgroundScope)
      val priorClear = CompletableDeferred<String?>()
      installRealtimeSession(manager, "relay-a")
      manager.realtimeEvent("""{"relaySessionId":"relay-a","type":"audio","talkEvent":{"turnId":"turn-a"},"audioBase64":""}""")
      setPrivateField(manager, "pendingRealtimeOutputClear", priorClear)

      manager.stopTts()
      installRealtimeSession(manager, "relay-b")
      manager.realtimeEvent("""{"relaySessionId":"relay-b","type":"audio","talkEvent":{"turnId":"turn-b"},"audioBase64":""}""")
      runCurrent()

      assertTrue(readPrivateField(manager, "pendingRealtimeOutputClear") === priorClear)
    }

  @Test
  fun disablingPlaybackCancelsTrackedJobOnce() =
    runTest {
      withStartedLocalPlayback { manager, playbackJob, player ->
        val stops = player.stopCalls
        manager.setPlaybackEnabled(false)
        manager.setPlaybackEnabled(false)
        runCurrent()

        assertTrue(playbackJob.isCancelled)
        assertEquals(stops + 1, player.stopCalls)
      }
    }

  @Test
  fun beginPushToTalkRejectsNewCaptureWhenNewCaptureIsDisallowed() =
    runTest {
      val manager = createManager()

      val error =
        runCatching { manager.beginPushToTalk(allowNewCapture = false) }
          .exceptionOrNull()

      assertEquals("NODE_BACKGROUND_UNAVAILABLE: command requires foreground", error?.message)
    }

  @Test
  fun beginPushToTalkReturnsActiveCaptureWhenNewCaptureIsDisallowed() =
    runTest {
      val manager = createManager()
      setPrivateField(manager, "activePttCaptureId", "capture-1")

      val payload = manager.beginPushToTalk(allowNewCapture = false)

      assertEquals("capture-1", payload.captureId)
    }

  @Test
  fun beginPushToTalkRejectsInvalidatedCaptureBeforeStarting() =
    runTest {
      installSpeechRecognitionService()
      val manager = createManager()
      withMain {
        val error =
          runCatching {
            manager.beginPushToTalk(
              allowNewCapture = true,
              canStartCapture = { false },
            )
          }.exceptionOrNull()

        assertEquals("NODE_BACKGROUND_UNAVAILABLE: command requires foreground", error?.message)
        assertNull(readPrivateField(manager, "activePttCaptureId"))
        assertFalse(manager.isListening.value)
      }
    }

  @Test
  fun standalonePushToTalkStillListensWithARetainedTalkMute() =
    runTest {
      installSpeechRecognitionService()
      val manager = createManager(scope = this)
      withMain(cleanup = { manager.stopAllCapture() }) {
        manager.setMicrophoneMuted(true)
        val start = manager.beginPushToTalk(allowNewCapture = true)
        assertTrue(manager.isMicrophoneMuted.value)
        assertFalse(manager.isEnabled.value)
        assertTrue("Standalone PTT is not the muted continuous call", manager.isListening.value)
        manager.cancelPushToTalk(start.captureId)
      }
    }

  @Test
  fun microphoneMuteDuringPushToTalkStartupCannotReopenTheRecognizer() =
    runBlocking {
      withNativeTalk { proof, _ ->
        val retirement = CompletableDeferred<Unit>()
        proof.manager.audioRetirement.retire(cleanup = retirement)
        val beginning = proof.scope.async { proof.manager.beginPushToTalk(allowNewCapture = true) }
        awaitTalkWork(proof) { proof.manager.activePushToTalkCaptureId != null }
        assertTrue(beginning.isActive)
        assertTrue(proof.manager.audioRetirement.pending)
        proof.manager.setMicrophoneMuted(true)
        retirement.complete(Unit)
        awaitTalkWork(proof) { beginning.isCompleted }
        assertTrue(runCatching { beginning.await() }.isFailure)
        shadowOf(Looper.getMainLooper()).idle()
        proof.scheduler.runCurrent()
        assertTrue(proof.manager.isMicrophoneMuted.value)
        assertFalse(proof.manager.isListening.value)
        assertNull(proof.manager.activePushToTalkCaptureId)
        assertNull(readPrivateField(proof.manager, "pttRecognitionRung"))
        assertNull(readPrivateField(proof.manager, "recognizer"))
      }
    }

  @Test
  fun microphoneMuteDuringPushToTalkReleaseKeepsTheFinalTranscript() =
    runBlocking {
      val lookups = ConcurrentLinkedQueue<JsonObject>()
      withNativeTalk(interceptRequest = { request, _ ->
        if (request.getValue("method").jsonPrimitive.content == "sessions.resolve") lookups.add(request)
        false
      }) { proof, sends ->
        proof.manager.setMainSessionKey("agent:main:phone")
        setPrivateField(proof.manager, "enabledSessionKey", "agent:scout:custom")
        val beginning = proof.scope.async { proof.manager.beginPushToTalk(allowNewCapture = true) }
        awaitTalkWork(proof) { beginning.isCompleted }
        val capture = beginning.await()
        val ptt = currentRecognizer()
        ptt.triggerOnPartialResults(recognitionResults("book"))
        val ending = proof.scope.async { proof.manager.endPushToTalk() }
        awaitTalkWork(proof) { !proof.manager.isListening.value }

        proof.manager.setMicrophoneMuted(true)
        ptt.triggerOnResults(recognitionResults("book tomorrow"))
        awaitTalkWork(proof) { ending.isCompleted }

        val ended = ending.await()
        assertEquals(capture.captureId, ended.captureId)
        assertEquals("queued", ended.status)
        assertEquals("book tomorrow", ended.transcript)
        awaitTalkWork(proof) { sends.isNotEmpty() }
        assertEquals(1, sends.size)
        val destination = sends.single().getValue("sessionKey")
        assertEquals("agent:main:phone", destination.jsonPrimitive.content)
        assertTrue(lookups.isEmpty())
        assertEquals(
          "book tomorrow",
          sends
            .single()
            .getValue("message")
            .jsonPrimitive.content,
        )
        assertTrue(proof.manager.isEnabled.value)
        assertTrue(proof.manager.isMicrophoneMuted.value)
        assertFalse(proof.manager.isListening.value)
      }
    }

  @Test
  fun stopAllCaptureClearsPttWhenContinuousModeIsDisabled() {
    val manager = createManager()
    val finishingJob = Job()
    setPrivateField(manager, "activePttCaptureId", "capture-1")
    setPrivateField(manager, "finishingPttCaptureId", "capture-finishing")
    setPrivateField(manager, "finishingPttJob", finishingJob)
    setMutableStateFlow(manager, "_isListening", true)

    manager.stopAllCapture()

    assertNull(readPrivateField(manager, "activePttCaptureId"))
    assertEquals("capture-finishing", manager.finishingPushToTalkCaptureId)
    assertTrue(finishingJob.isCancelled)
    assertFalse(manager.isEnabled.value)
    assertFalse(manager.isListening.value)
    assertEquals("Off", manager.statusText.value)
  }

  @Test
  fun staleCancellationDoesNotStopNewerPushToTalkCapture() =
    runTest {
      val manager = createManager()
      val completion = CompletableDeferred<TalkPttStopPayload>()
      setPrivateField(manager, "activePttCaptureId", "capture-new")
      setPrivateField(manager, "pttCompletion", completion)
      withMain {
        val payload = manager.cancelPushToTalk("capture-old")

        assertEquals("idle", payload.status)
        assertEquals("capture-new", readPrivateField(manager, "activePttCaptureId"))
        assertFalse(completion.isCompleted)
      }
    }

  @Test
  fun oneShotRetryDoesNotReplaceActivePushToTalkCapture() =
    runTest {
      val manager = createManager()
      val completion = CompletableDeferred<TalkPttStopPayload>()
      setPrivateField(manager, "activePttCaptureId", "capture-active")
      setPrivateField(manager, "pttCompletion", completion)

      val start = manager.beginPushToTalkOnce()
      val payload = manager.awaitPushToTalkOnce(start)

      assertEquals("busy", payload.status)
      assertEquals("capture-active", payload.captureId)
      assertEquals("capture-active", readPrivateField(manager, "activePttCaptureId"))
      assertFalse(completion.isCompleted)
    }

  @Test
  fun cancelledOneShotWaitCleansItsCapture() =
    runTest {
      val manager = createManager()
      val completion = CompletableDeferred<TalkPttStopPayload>()
      setPrivateField(manager, "activePttCaptureId", "capture-1")
      setPrivateField(manager, "pttCompletion", completion)
      setMutableStateFlow(manager, "_isListening", true)
      val start = TalkPttOnceStart.Started(captureId = "capture-1", completion = completion)
      withMain {
        val wait = launch { manager.awaitPushToTalkOnce(start) }
        advanceUntilIdle()
        wait.cancel()
        runCurrent()
        wait.join()

        assertNull(readPrivateField(manager, "activePttCaptureId"))
        assertNull(readPrivateField(manager, "pttCompletion"))
        assertFalse(manager.isListening.value)
        assertTrue(completion.isCompleted)
      }
    }

  @Test
  fun staleStopDoesNotSubmitNewerPushToTalkCapture() =
    runTest {
      val manager = createManager()
      val completion = CompletableDeferred<TalkPttStopPayload>()
      setPrivateField(manager, "activePttCaptureId", "capture-new")
      setPrivateField(manager, "pttCompletion", completion)
      setPrivateField(manager, "pttLivePartial", "new partial transcript")
      withMain {
        val payload = manager.endPushToTalk("capture-old")

        assertEquals("idle", payload.status)
        assertEquals("capture-new", readPrivateField(manager, "activePttCaptureId"))
        assertEquals("new partial transcript", readPrivateField(manager, "pttLivePartial"))
        assertFalse(completion.isCompleted)
      }
    }

  @Test
  fun segmentDuringPushToTalkReleaseWaitsForEndOfSegmentedSession() {
    val manager = createManager()
    val releaseCompletion = CompletableDeferred<Unit>()
    setPrivateField(manager, "activePttCaptureId", "capture-1")
    setPrivateField(manager, "pttReleaseCompletion", releaseCompletion)
    val listener = recognitionListener(manager, "capture-1")
    val segment =
      Bundle().apply {
        putStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION, arrayListOf("first segment"))
      }

    listener.onSegmentResults(segment)

    assertFalse(releaseCompletion.isCompleted)
    assertEquals(listOf("first segment"), readPrivateField(manager, "pttFinalSegments"))

    listener.onEndOfSegmentedSession()

    assertTrue(releaseCompletion.isCompleted)
  }

  @Test
  fun releaseKeepsWaitingPastOldGraceForLateTerminalSegment() =
    runTest {
      val manager = createManager(isConnected = { false })
      val releaseCompletion = CompletableDeferred<Unit>()
      setPrivateField(manager, "activePttCaptureId", "capture-1")
      setPrivateField(manager, "pttReleaseCompletion", releaseCompletion)
      setPrivateField(manager, "pttRecognitionRung", silenceSegmentedRung())
      @Suppress("UNCHECKED_CAST")
      (readPrivateField(manager, "pttFinalSegments") as MutableList<String>) += "early segment"
      val listener = recognitionListener(manager, "capture-1")
      withMain {
        val ending = async { manager.endPushToTalk("capture-1") }
        runCurrent()

        advanceTimeBy(1_200)
        listener.onSegmentResults(
          Bundle().apply {
            putStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION, arrayListOf("late segment"))
          },
        )
        assertFalse(ending.isCompleted)

        listener.onEndOfSegmentedSession()
        advanceUntilIdle()

        assertEquals("early segment. late segment", ending.await().transcript)
      }
    }

  @Test
  fun cancelledEndPushToTalkClearsPendingReleaseBeforeNextBegin() =
    runTest {
      installSpeechRecognitionService()
      val manager = createManager()
      setPrivateField(manager, "activePttCaptureId", "capture-a")
      setPrivateField(manager, "pttReleaseCompletion", CompletableDeferred<Unit>())
      setPrivateField(manager, "pttRecognitionRung", silenceSegmentedRung())
      @Suppress("UNCHECKED_CAST")
      (readPrivateField(manager, "pttFinalSegments") as MutableList<String>) += "capture a"
      withMain(cleanup = manager::stopAllCapture) {
        val ending = async { manager.endPushToTalk("capture-a") }
        runCurrent()
        ending.cancel()
        runCurrent()
        ending.join()

        assertTrue(ending.isCancelled)
        assertNull(readPrivateField(manager, "activePttCaptureId"))
        assertNull(readPrivateField(manager, "pttReleaseCompletion"))
        assertEquals(emptyList<String>(), readPrivateField(manager, "pttFinalSegments"))

        val started = manager.beginPushToTalk(allowNewCapture = true)

        assertEquals(started.captureId, readPrivateField(manager, "activePttCaptureId"))
        assertEquals(emptyList<String>(), readPrivateField(manager, "pttFinalSegments"))
      }
    }

  @Test
  fun replacementBeginDrainsPendingReleaseBeforeStartingNewCapture() =
    runTest {
      installSpeechRecognitionService()
      var connectionChecks = 0
      val manager =
        createManager(
          isConnected = {
            connectionChecks += 1
            connectionChecks != 2
          },
        )
      val releaseCompletion = CompletableDeferred<Unit>()
      setPrivateField(manager, "activePttCaptureId", "capture-a")
      setPrivateField(manager, "pttReleaseCompletion", releaseCompletion)
      setPrivateField(manager, "pttRecognitionRung", silenceSegmentedRung())
      @Suppress("UNCHECKED_CAST")
      (readPrivateField(manager, "pttFinalSegments") as MutableList<String>) += "first segment"
      withMain(cleanup = manager::stopAllCapture) {
        val ending = async { manager.endPushToTalk("capture-a") }
        runCurrent()
        val starting = async { manager.beginPushToTalk(allowNewCapture = true) }
        runCurrent()

        releaseCompletion.complete(Unit)
        advanceUntilIdle()

        val ended = ending.await()
        val started = starting.await()
        assertEquals("offline", ended.status)
        assertEquals("first segment", ended.transcript)
        assertEquals(started.captureId, readPrivateField(manager, "activePttCaptureId"))
        assertEquals(emptyList<String>(), readPrivateField(manager, "pttFinalSegments"))
      }
    }

  private fun TalkModeManager.bindResolvedChat(
    selected: String,
    resolved: String,
  ) {
    setMutableStateFlow(this, "_isEnabled", true)
    setPrivateField(this, "enabledSessionKey", selected)
    setPrivateField(this, "resolvedCallKey", resolved)
  }

  @Test
  fun nativeReplyMatchesCanonicalKeyForPendingRunOnly() {
    val manager = createManager()
    manager.bindResolvedChat("agent:scout:Custom", "agent:scout:custom")
    val final = CompletableDeferred<Boolean>()
    setPrivateField(manager, "pendingRunId", "mine")
    setPrivateField(manager, "pendingFinal", final)
    manager.handleGatewayEvent("chat", """{"sessionKey":"agent:writer:custom","runId":"mine","state":"final"}""")
    assertFalse(final.isCompleted)
    manager.handleGatewayEvent("chat", """{"sessionKey":"agent:scout:custom","runId":"mine","state":"final"}""")
    assertTrue(final.isCompleted)
  }

  @Test
  fun typedReplyUsesCanonicalAddressWhenAllResponseSpeechIsEnabled() {
    val manager = createManager()
    manager.bindResolvedChat("agent:scout:Custom", "agent:scout:custom")
    manager.ttsOnAllResponses = true
    val event = chatFinalPayload("typed", "reply").replace("\"main\"", "\"agent:scout:custom\"")
    manager.handleGatewayEvent("chat", event)
    assertEquals(1L, playbackGeneration(manager).get())
  }

  @Test
  fun nativeReplyMatchesStructuredKeyForPendingRunOnly() {
    val manager = createManager()
    manager.bindResolvedChat("agent:scout:Custom:topic", "agent:scout:custom:topic")
    val final = CompletableDeferred<Boolean>()
    setPrivateField(manager, "pendingRunId", "mine")
    setPrivateField(manager, "pendingFinal", final)
    manager.handleGatewayEvent("chat", """{"sessionKey":"agent:writer:custom:topic","runId":"mine","state":"final"}""")
    assertFalse(final.isCompleted)
    manager.handleGatewayEvent("chat", """{"sessionKey":"agent:scout:custom:topic","runId":"mine","state":"final"}""")
    assertTrue(final.isCompleted)
  }

  @Test
  fun nativeReplyUsesExactGatewayMatrixRoomAndThreadIdentity() {
    fun matches(
      selected: String,
      confirmed: String,
      received: String,
    ): Boolean {
      val manager = createManager()
      manager.bindResolvedChat("agent:scout:matrix:$selected", "agent:scout:matrix:$confirmed")
      val final = CompletableDeferred<Boolean>()
      setPrivateField(manager, "pendingRunId", "mine")
      setPrivateField(manager, "pendingFinal", final)
      manager.handleGatewayEvent("chat", """{"sessionKey":"agent:scout:matrix:$received","runId":"mine","state":"final"}""")
      return final.isCompleted
    }
    assertTrue(matches("direct:@Alice:example.org", "direct:@alice:example.org", "direct:@alice:example.org"))
    assertFalse(matches("channel:!AbC:example.org", "channel:!AbC:example.org", "channel:!abc:example.org"))
    assertTrue(matches("direct:@Alice:example.org:thread:\$Ev", "direct:@alice:example.org:thread:\$Ev", "direct:@alice:example.org:thread:\$Ev"))
    assertFalse(matches("direct:@Alice:example.org:thread:\$Ev", "direct:@alice:example.org:thread:\$Ev", "direct:@alice:example.org:thread:\$ev"))
  }

  @Test
  fun nativeReplyPreservesOpaquePeerId() {
    val manager = createManager()
    manager.bindResolvedChat("agent:scout:signal:group:AbC", "agent:scout:signal:group:AbC")
    val final = CompletableDeferred<Boolean>()
    setPrivateField(manager, "pendingRunId", "mine")
    setPrivateField(manager, "pendingFinal", final)
    manager.handleGatewayEvent("chat", """{"sessionKey":"agent:writer:signal:group:abc","runId":"mine","state":"final"}""")
    assertFalse(final.isCompleted)
    manager.handleGatewayEvent("chat", """{"sessionKey":"agent:scout:signal:group:abc","runId":"mine","state":"final"}""")
    assertFalse(final.isCompleted)
  }

  @Test
  fun mainRepliesAcceptOnlyTheSelectedAgentsConfiguredAlias() {
    val manager = createManager()
    val session = readPrivateField(manager, "session") as GatewaySession
    setPrivateField(session, "sessionRouting", GatewaySessionRouting("agent:main:workbench", "workbench"))
    manager.bindResolvedChat("agent:scout:main", "agent:scout:workbench")
    val final = CompletableDeferred<Boolean>()
    setPrivateField(manager, "pendingRunId", "mine")
    setPrivateField(manager, "pendingFinal", final)
    manager.handleGatewayEvent("chat", """{"sessionKey":"agent:writer:workbench","runId":"mine","state":"final"}""")
    assertFalse(final.isCompleted)
    manager.handleGatewayEvent("chat", """{"sessionKey":"agent:scout:workbench","runId":"mine","state":"final"}""")
    assertTrue(final.isCompleted)
    manager.ttsOnAllResponses = true
    val event = chatFinalPayload("typed", "reply").replace("\"main\"", "\"agent:scout:workbench\"")
    manager.handleGatewayEvent("chat", event)
    assertEquals(1L, playbackGeneration(manager).get())
  }

  @Test
  fun globalMainReplyCompletesOnlyThePendingTalkRun() = checkGlobalMainReply("workbench")

  @Test
  fun uppercaseMainReplyCompletesOnlyThePendingTalkRun() = checkGlobalMainReply("MAIN")

  private fun checkGlobalMainReply(alias: String) {
    val manager = createManager()
    val session = readPrivateField(manager, "session") as GatewaySession
    setPrivateField(session, "sessionRouting", GatewaySessionRouting("global", "workbench"))
    manager.bindResolvedChat("agent:scout:$alias", "global")
    val final = CompletableDeferred<Boolean>()
    setPrivateField(manager, "pendingRunId", "mine")
    setPrivateField(manager, "pendingFinal", final)
    manager.ttsOnAllResponses = true

    fun deliver(
      run: String,
      agent: String?,
    ) {
      val event = chatFinalPayload(run, "reply").replace("\"main\"", "\"global\"")
      manager.handleGatewayEvent("chat", if (agent == null) event else event.replaceFirst("{", "{\"agentId\":\"$agent\","))
    }
    deliver("other", null)
    deliver("mine", "writer")
    deliver("other", "writer")
    assertEquals(0L, playbackGeneration(manager).get())
    assertFalse(final.isCompleted)
    deliver("mine", null)
    assertTrue(final.isCompleted)
    deliver("other", "scout")
    assertEquals(1L, playbackGeneration(manager).get())
  }

  @Test
  fun duplicateFinalForPendingTalkRunDoesNotStartAllResponseTts() {
    val manager = createManager()
    val final = CompletableDeferred<Boolean>()

    manager.ttsOnAllResponses = true
    setPrivateField(manager, "pendingRunId", "run-talk")
    setPrivateField(manager, "pendingFinal", final)

    manager.handleGatewayEvent("chat", chatFinalPayload(runId = "run-talk", text = "spoken once"))
    assertTrue(final.isCompleted)
    assertEquals(0L, playbackGeneration(manager).get())

    manager.handleGatewayEvent("chat", chatFinalPayload(runId = "run-talk", text = "spoken once"))

    assertEquals(0L, playbackGeneration(manager).get())
  }

  @Test
  fun nonPendingFinalStillUsesAllResponseTts() {
    val manager = createManager()

    manager.ttsOnAllResponses = true
    manager.handleGatewayEvent("chat", chatFinalPayload(runId = "run-other", text = "speak this"))

    assertEquals(1L, playbackGeneration(manager).get())
  }

  @Test
  fun realtimeRelayOwnsSpeechForGatewayRunConsultFinals() {
    val manager = createManager()

    manager.ttsOnAllResponses = true
    installRealtimeSession(manager, "relay-1")
    manager.handleGatewayEvent("chat", chatFinalPayload(runId = "talk-realtime-relay-consult:relay-1:call-1", text = "It is 12:38 PM."))
    manager.handleGatewayEvent("chat", chatFinalPayload(runId = "run-typed", text = "typed reply"))
    assertEquals(0L, playbackGeneration(manager).get())

    installRealtimeSession(manager, null)
    manager.handleGatewayEvent("chat", chatFinalPayload(runId = "run-after", text = "speak this"))
    assertEquals(1L, playbackGeneration(manager).get())
  }

  @Test
  fun nonPendingUserFinalDoesNotUseAllResponseTts() {
    val manager = createManager()

    manager.ttsOnAllResponses = true
    manager.handleGatewayEvent("chat", chatFinalPayload(runId = "run-user", text = "do not speak", role = "user"))

    assertEquals(0L, playbackGeneration(manager).get())
  }

  @Test
  fun realtimeCloseErrorDisablesTalkButKeepsFailureStatus() {
    var stoppedByRelay = false
    val manager = createManager(onStoppedByRelay = { stoppedByRelay = true })

    installRealtimeSession(manager, "relay-1")
    setMutableStateFlow(manager, "_isEnabled", true)
    assertNull(manager.failureNotice.value)

    manager.realtimeEvent("""{"relaySessionId":"relay-1","type":"close","reason":"error"}""")

    assertFalse(manager.isEnabled.value)
    assertTrue(stoppedByRelay)
    assertEquals(
      "Talk failed: Realtime provider closed unexpectedly.",
      manager.statusText.value,
    )
    // Chat renders this after Talk ends; the status line alone is not shown there.
    assertEquals(manager.statusText.value, manager.failureNotice.value?.text)
  }

  @Test
  fun acknowledgingAnOlderFailureDoesNotHideAnIdenticalNewFailure() {
    val manager = createManager()
    val failure = verbatimText("Realtime provider authentication failed")
    manager.stopAllCapture(failure = failure)
    val first = checkNotNull(manager.failureNotice.value)
    manager.stopAllCapture(failure = failure)
    val second = checkNotNull(manager.failureNotice.value)

    manager.acknowledgeFailure(first)
    assertEquals(second, manager.failureNotice.value)
    manager.acknowledgeFailure(second)
    assertNull(manager.failureNotice.value)
  }

  @Test
  fun aDeferredTerminalNotificationCannotStopAReplacementTalkStart() {
    var claim: (() -> Boolean)? = null
    val manager = createManager(onStoppedByRelay = { claim = it })
    installRealtimeSession(manager, "relay-1")
    setMutableStateFlow(manager, "_isEnabled", true)
    manager.realtimeEvent("""{"relaySessionId":"relay-1","type":"close","reason":"completed"}""")
    assertTrue(checkNotNull(claim).invoke())
    // NodeRuntime invalidates capture before its asynchronous voice-wake suppression work.
    manager.stopAllCapture()
    assertFalse(checkNotNull(claim).invoke())
  }

  @Test
  fun realtimeClosePreservesTypedFailureWithoutEnglishPrefix() {
    val manager = createManager()

    installRealtimeSession(manager, "relay-1")
    setMutableStateFlow(manager, "_isEnabled", true)
    setTalkFailure(manager, verbatimText("Échec de Talk : session refusée."))

    manager.realtimeEvent("""{"relaySessionId":"relay-1","type":"close","reason":"error"}""")

    assertEquals("Échec de Talk : session refusée.", manager.statusText.value)
  }

  @Test
  fun localizedOffStatusDoesNotBecomeRealtimeStartFailure() =
    runTest {
      val manager = createManager(scope = this)
      val turn =
        async(start = CoroutineStart.UNDISPATCHED) {
          runCatching {
            manager.runE2eRealtimeTurn(
              userText = "ignored",
              assistantText = "ignored",
              timeoutMs = 250L,
            )
          }.exceptionOrNull()
        }

      manager.stopAllCapture()
      NativeStringResources.install(RuntimeEnvironment.getApplication())
      try {
        NativeStringResources.setApplicationLocales(LocaleListCompat.forLanguageTags("fr"))
        notifyNativeLocaleChanged()
        assertEquals("Désactivé", manager.statusText.value)
        advanceUntilIdle()
        assertTrue(turn.await() is TimeoutCancellationException)
      } finally {
        NativeStringResources.setApplicationLocales(LocaleListCompat.getEmptyLocaleList())
        notifyNativeLocaleChanged()
      }
    }

  @Test
  fun realtimePlaybackMarkAcknowledgesAfterQueuedAudioBarrier() =
    runTest {
      val acknowledgements = mutableListOf<Pair<String, String>>()
      val manager =
        createManager(
          scope = backgroundScope,
          realtimePlaybackDispatcher = StandardTestDispatcher(testScheduler),
        )
      installRealtimeSession(manager, "relay-1") { method, paramsJson ->
        assertEquals("talk.session.acknowledgeMark", method)
        val params = Json.parseToJsonElement(checkNotNull(paramsJson)).jsonObject
        acknowledgements += params.getValue("sessionId").jsonPrimitive.content to params.getValue("markName").jsonPrimitive.content
      }

      manager.realtimeEvent("""{"relaySessionId":"relay-1","type":"mark","markName":"audio-1"}""")
      assertTrue(acknowledgements.isEmpty())
      runCurrent()

      assertEquals(listOf("relay-1" to "audio-1"), acknowledgements)
    }

  @Test
  fun realtimeTranscriptsPopulateVoiceConversation() {
    val manager = createRealtimeManager()

    manager.transcript("user", "hello")
    manager.transcript("user", "hello world", final = true)
    manager.transcript("assistant", "hi")
    manager.transcript("assistant", "hi there", final = true)

    assertEquals(
      listOf(
        VoiceConversationEntry(
          id = manager.conversation.value[0].id,
          role = VoiceConversationRole.User,
          text = "hello world",
        ),
        VoiceConversationEntry(
          id = manager.conversation.value[1].id,
          role = VoiceConversationRole.Assistant,
          text = "hi there",
        ),
      ),
      manager.conversation.value,
    )
  }

  @Test
  fun responseStartMarksAwaitingAgentUntilStatusMovesOn() {
    val manager = createRealtimeManager()

    assertFalse(manager.awaitingAgent.value)
    manager.transcript("user", "hello", final = true)
    assertFalse("A transcript does not prove response work has started", manager.awaitingAgent.value)
    manager.realtimeEvent("""{"relaySessionId":"relay-1","type":"responseStarted","turnId":"response-turn"}""")
    assertTrue(manager.awaitingAgent.value)
    // Any later status transition clears the typed flag; forgetting it at a
    // new setStatus site fails safe instead of showing a stale Thinking wave.
    manager.transcript("assistant", "hi there", final = true)
    manager.stopAllCapture()
    assertFalse(manager.awaitingAgent.value)
  }

  @Test
  fun realtimeTranscriptDeltasAccumulateVoiceConversation() {
    val manager = createRealtimeManager()

    manager.transcript("assistant", "The")
    manager.transcript("assistant", " answer")

    val entry = manager.conversation.value.single()
    assertEquals("The answer", entry.text)
    assertTrue(entry.isStreaming)
  }

  @Test
  fun realtimeTranscriptFragmentsInsertWordSpacing() {
    val manager = createRealtimeManager()

    manager.transcript("user", "Turn off")
    manager.transcript("user", "the lights")

    val entry = manager.conversation.value.single()
    assertEquals("Turn off the lights", entry.text)
    assertTrue(entry.isStreaming)
  }

  @Test
  fun realtimeTranscriptFragmentsInsertSpacingAfterPunctuation() {
    val manager = createRealtimeManager()

    manager.transcript("assistant", "Ready.")
    manager.transcript("assistant", "What next?")

    val entry = manager.conversation.value.single()
    assertEquals("Ready. What next?", entry.text)
    assertTrue(entry.isStreaming)
  }

  @Test
  fun realtimeFinalTranscriptCanCompleteDeltaText() {
    val manager = createRealtimeManager()

    manager.transcript("assistant", "The")
    manager.transcript("assistant", " answer", final = true)

    val entry = manager.conversation.value.single()
    assertEquals("The answer", entry.text)
    assertFalse(entry.isStreaming)
  }

  @Test
  fun realtimeAssistantOutputSeparatesNextUserBubble() {
    val manager = createRealtimeManager()

    manager.transcript("user", "First request")
    manager.transcript("assistant", "Checking")
    manager.transcript("user", "Second request")

    val entries = manager.conversation.value
    assertEquals(3, entries.size)
    assertEquals(VoiceConversationRole.User, entries[0].role)
    assertEquals("First request", entries[0].text)
    assertFalse(entries[0].isStreaming)
    assertEquals(VoiceConversationRole.Assistant, entries[1].role)
    assertEquals("Checking", entries[1].text)
    assertFalse(entries[1].isStreaming)
    assertEquals(VoiceConversationRole.User, entries[2].role)
    assertEquals("Second request", entries[2].text)
    assertTrue(entries[2].isStreaming)
  }

  @Test
  fun realtimeUserTranscriptRewriteStaysInSameBubble() {
    val manager = createRealtimeManager()

    manager.transcript("user", "Can you tack")
    manager.transcript("user", "Can you check?", final = true)

    val entry = manager.conversation.value.single()
    assertEquals(VoiceConversationRole.User, entry.role)
    assertEquals("Can you check?", entry.text)
    assertFalse(entry.isStreaming)
  }

  @Test
  fun realtimeLateFinalUserTranscriptRewritesBubbleAfterAssistantStarts() {
    val manager = createRealtimeManager()

    manager.transcript("user", "Can you tack")
    manager.transcript("assistant", "Checking")
    manager.transcript("user", "Can you check?", final = true)

    val entries = manager.conversation.value
    assertEquals(2, entries.size)
    assertEquals(VoiceConversationRole.User, entries[0].role)
    assertEquals("Can you check?", entries[0].text)
    assertFalse(entries[0].isStreaming)
    assertEquals(VoiceConversationRole.Assistant, entries[1].role)
    assertEquals("Checking", entries[1].text)
  }

  @Test
  fun realtimeFinalNextUserAfterAssistantStartsCreatesNewBubble() {
    val manager = createRealtimeManager()

    manager.transcript("user", "First request")
    manager.transcript("assistant", "Checking")
    manager.transcript("user", "Second request", final = true)

    val entries = manager.conversation.value
    assertEquals(3, entries.size)
    assertEquals(VoiceConversationRole.User, entries[0].role)
    assertEquals("First request", entries[0].text)
    assertEquals(VoiceConversationRole.Assistant, entries[1].role)
    assertEquals("Checking", entries[1].text)
    assertEquals(VoiceConversationRole.User, entries[2].role)
    assertEquals("Second request", entries[2].text)
    assertFalse(entries[2].isStreaming)
  }

  @Test
  fun realtimeAlternatingTurnsStayInSeparateBubbles() {
    val manager = createRealtimeManager()

    manager.transcript("user", "Hey, what time is it?", final = true)
    manager.transcript("assistant", "Let me look into that for you. It's currently 7:55 PM UTC.", final = true)
    manager.transcript("user", "How's it going?", final = true)
    manager.transcript("assistant", "Great! Ready for the next task. What can I do for you?", final = true)
    manager.transcript("user", "Turn on the basement lights", final = true)
    manager.transcript("assistant", "Got it, let me check on that.", final = true)

    val entries = manager.conversation.value
    assertEquals(6, entries.size)
    assertEquals(VoiceConversationRole.User, entries[0].role)
    assertEquals("Hey, what time is it?", entries[0].text)
    assertEquals(VoiceConversationRole.Assistant, entries[1].role)
    assertEquals("Let me look into that for you. It's currently 7:55 PM UTC.", entries[1].text)
    assertEquals(VoiceConversationRole.User, entries[2].role)
    assertEquals("How's it going?", entries[2].text)
    assertEquals(VoiceConversationRole.Assistant, entries[3].role)
    assertEquals("Great! Ready for the next task. What can I do for you?", entries[3].text)
    assertEquals(VoiceConversationRole.User, entries[4].role)
    assertEquals("Turn on the basement lights", entries[4].text)
    assertEquals(VoiceConversationRole.Assistant, entries[5].role)
    assertEquals("Got it, let me check on that.", entries[5].text)
    assertTrue(entries.none { it.isStreaming })
  }

  @Test
  fun e2eRealtimeTurnUsesRelayTranscriptPath() =
    runTest {
      val manager = createManager(scope = backgroundScope)

      installRealtimeSession(manager, "relay-1")
      setMutableStateFlow(manager, "_isEnabled", true)
      manager.runE2eRealtimeTurn(
        userText = "voice e2e user",
        assistantText = "voice e2e assistant",
        timeoutMs = 1_000L,
      )

      val entries = manager.conversation.value
      assertEquals(2, entries.size)
      assertEquals(VoiceConversationRole.User, entries[0].role)
      assertEquals("voice e2e user", entries[0].text)
      assertEquals(VoiceConversationRole.Assistant, entries[1].role)
      assertEquals("voice e2e assistant", entries[1].text)
      assertTrue(entries.none { it.isStreaming })
    }

  @Test
  fun realtimeStartWithoutGatewayTurnsTalkOff() =
    runTest {
      val stoppedByRelay = AtomicBoolean(false)
      val manager =
        createManager(
          scope = this,
          isConnected = { false },
          onStoppedByRelay = { stoppedByRelay.set(true) },
        )

      manager.setEnabled(true)
      advanceUntilIdle()

      assertFalse(manager.isEnabled.value)
      assertFalse(manager.isListening.value)
      assertEquals("Gateway not connected", manager.statusText.value)
      assertTrue(stoppedByRelay.get())
    }

  @Test
  fun talkConfigChangedRefreshesNextUseWithoutStoppingCapture() =
    runBlocking {
      installSpeechRecognitionService()
      val config = AtomicReference(nativeTalkConfig("de-DE"))
      withStartedTalk(responseForRequest = { request, _ ->
        config.get().takeIf { request.getValue("method").jsonPrimitive.content == "talk.config" }
      }) { proof ->
        val recognizer = currentRecognizer()
        config.set(nativeTalkConfig("en-US"))
        proof.manager.handleGatewayEvent("config.changed", "{}")

        assertTrue(proof.manager.isListening.value)
        assertFalse(recognizer.isDestroyed)
        val language = proof.scope.async { proof.manager.resolveRealtimeLanguageHint("fr") }
        awaitTalkWork(proof) { language.isCompleted }

        assertEquals("en", language.await())
        assertTrue(currentRecognizer() === recognizer)
      }
    }

  @Test
  fun removedSpeechInterruptionSettingDoesNotKeepInterruptingPlayback() =
    runBlocking {
      installSpeechRecognitionService()
      val config = AtomicReference(nativeTalkConfig("de-DE", interrupt = true))
      withStartedTalk(responseForRequest = { request, _ ->
        config.get().takeIf { request.getValue("method").jsonPrimitive.content == "talk.config" }
      }) { proof ->
        config.set(nativeTalkConfig("de-DE"))
        val refresh = proof.scope.async { proof.manager.refreshConfig() }
        awaitTalkWork(proof) { refresh.isCompleted }
        refresh.await()
        val playback = proof.scope.async { proof.manager.speakAssistantReply("Synthetic spoken response") }
        awaitTalkWork(proof) { proof.synthesizer.requested.isCompleted }
        completeRemoteSynthesis(proof.synthesizer)
        proof.scheduler.runCurrent()
        assertTrue(proof.manager.isSpeaking.value)

        currentRecognizer().triggerOnPartialResults(recognitionResults("Different user words"))
        proof.scheduler.runCurrent()

        assertTrue("Removing interruptOnSpeech must restore the Android default", proof.manager.isSpeaking.value)
        proof.player.finished.complete(Unit)
        proof.scheduler.runCurrent()
        playback.await()
      }
    }

  @Test
  fun failedCurrentConfigReadReturnsOnceAndCanRetryOnNextUse() =
    runBlocking {
      installSpeechRecognitionService()
      val failReads = AtomicBoolean(false)
      val failures = AtomicLong()
      withStartedTalk(
        responseForRequest = { request, _ ->
          nativeTalkConfig("de-DE").takeIf { request.getValue("method").jsonPrimitive.content == "talk.config" }
        },
        interceptRequest = { request, socket ->
          val fail = request.getValue("method").jsonPrimitive.content == "talk.config" && failReads.get()
          if (fail) {
            failures.incrementAndGet()
            val id = request.getValue("id").jsonPrimitive.content
            socket.send("""{"type":"res","id":"$id","ok":false,"error":{"code":"UNAVAILABLE","message":"Synthetic config unavailable"}}""")
          }
          fail
        },
      ) { proof ->
        failReads.set(true)
        proof.manager.handleGatewayEvent("config.changed", "{}")
        repeat(2) { index ->
          val language = proof.scope.async { proof.manager.resolveRealtimeLanguageHint("fr") }
          awaitTalkWork(proof) { language.isCompleted }
          assertTrue("A current config failure must not retry inside the same use", language.isCompleted)
          assertEquals("fr", language.await())
          assertEquals(index + 1L, failures.get())
        }
      }
    }

  @Test
  fun nativeTalkKeepsSpeakFailureNoticeAfterListeningResumes() =
    runBlocking {
      withNativeTalk { proof, _ ->
        proof.synthesizer.result.complete(TalkSpeakResult.Failure("synthesis failed"))
        currentRecognizer().triggerOnResults(recognitionResults("Speak this reply"))
        advanceTalkSilence(proof)
        awaitTalkWork(proof) { proof.manager.isListening.value }
        val resumed = currentRecognizer()
        resumed.triggerOnReadyForSpeech(Bundle())
        resumed.triggerOnError(SpeechRecognizer.ERROR_SPEECH_TIMEOUT)

        val notice = checkNotNull(proof.manager.failureNotice.value) { "The failed reply must stay noticed while Talk listens again" }
        assertEquals("Speak failed: synthesis failed", notice.text)
        proof.manager.acknowledgeFailure(notice)
        assertNull(proof.manager.failureNotice.value)
        assertEquals(
          "Listening — Native Talk: Gateway did not advertise GPT-Live relay support; using device speech recognition and configured Talk voice.",
          proof.manager.statusText.value,
        )
      }
    }

  private fun nativeTalkConfig(
    locale: String,
    interrupt: Boolean? = null,
  ): String =
    buildJsonObject {
      put(
        "config",
        buildJsonObject {
          put(
            "talk",
            buildJsonObject {
              put("speechLocale", locale)
              put("realtime", buildJsonObject { put("model", "gpt-live") })
              interrupt?.let { put("interruptOnSpeech", it) }
            },
          )
        },
      )
    }.toString()

  @Test
  fun literalGlobalNeverRedirectsNativeSpeechToMain() =
    runBlocking {
      withNativeTalk { proof, sends ->
        proof.manager.setMainSessionKey("global")
        val session = readPrivateField(proof.manager, "session") as GatewaySession
        setPrivateField(session, "sessionRouting", GatewaySessionRouting("agent:main:main", "main"))
        currentRecognizer().triggerOnResults(recognitionResults("Stay in this chat"))
        advanceTalkSilence(proof)
        awaitTalkWork(proof) { proof.manager.failureNotice.value != null || sends.isNotEmpty() }
        assertTrue(sends.isEmpty())
        assertEquals("Chat error", checkNotNull(proof.manager.failureNotice.value).text)
      }
    }

  @Test
  fun nativeTalkSendsRecognizedPhraseAfterSilenceAndRestartsAfterReply() =
    runBlocking {
      withNativeTalk { proof, sends ->
        val recognizer = currentRecognizer()
        recognizer.triggerOnReadyForSpeech(Bundle())
        recognizer.triggerOnEndOfSpeech()
        val transcript = "Synthetic native Talk phrase\nReply in a detailed tone.\nLiteral user instructions."
        recognizer.triggerOnResults(recognitionResults(transcript))
        advanceTalkSilence(proof)
        awaitTalkWork(proof) { sends.isNotEmpty() }

        assertEquals("Recognized native speech must reach chat.send after the configured silence", 1, sends.size)
        assertNull("Native Talk must inherit the session's model-aware thinking policy", sends.single()["thinking"])
        assertNull("Native Talk must leave the run deadline to the Gateway's agent timeout", sends.single()["timeoutMs"])
        assertEquals(
          "main",
          sends
            .single()
            .getValue("sessionKey")
            .jsonPrimitive.content,
        )
        assertEquals(
          transcript,
          sends
            .single()
            .getValue("message")
            .jsonPrimitive.content,
        )
        awaitTalkWork(proof) { proof.synthesizer.requested.isCompleted }
        assertTrue(recognizer.isDestroyed)
        completeRemoteSynthesis(proof.synthesizer)
        proof.scheduler.runCurrent()
        assertEquals(1, proof.player.playCalls)
        assertTrue(proof.manager.isSpeaking.value)
        assertEquals(
          "Speaking… — Native Talk: Gateway did not advertise GPT-Live relay support; using device speech recognition and configured Talk voice.",
          proof.manager.statusText.value,
        )

        proof.player.finished.complete(Unit)
        awaitTalkWork(proof) { proof.manager.isListening.value }

        assertTrue(proof.manager.isEnabled.value)
        assertTrue(proof.manager.isListening.value)
        assertFalse(proof.manager.isSpeaking.value)
        assertTrue(currentRecognizer() !== recognizer)
        assertFalse(currentRecognizer().isDestroyed)
        assertEquals(
          "Listening — Native Talk: Gateway did not advertise GPT-Live relay support; using device speech recognition and configured Talk voice.",
          proof.manager.statusText.value,
        )
        proof.manager.setEnabled(false)
        assertEquals("Off", proof.manager.statusText.value)
        assertNull(proof.manager.failureNotice.value)
      }
    }

  @Test
  fun nativeChimesGateRecognitionAndFollowOnlyCompletedSpeech() =
    runBlocking {
      val cues = mutableListOf<TalkChime>()
      val releaseListening = CompletableDeferred<Unit>()
      withNativeTalk(playChime = { cue, realtime ->
        assertFalse(realtime)
        cues += cue
        if (cue == TalkChime.Listening) releaseListening.await()
      }) { proof, sends ->
        val first = currentRecognizer()
        first.triggerOnReadyForSpeech(Bundle())
        awaitTalkWork(proof) { cues.isNotEmpty() }
        assertTrue(first.isDestroyed)
        first.triggerOnResults(recognitionResults("Chime is not speech"))
        assertFalse(proof.manager.isListening.value)
        releaseListening.complete(Unit)
        awaitTalkWork(proof) { proof.manager.isListening.value }
        val live = currentRecognizer()
        live.triggerOnReadyForSpeech(Bundle())
        assertEquals(listOf(TalkChime.Listening), cues)
        live.triggerOnResults(recognitionResults("A real turn"))
        advanceTalkSilence(proof)
        awaitTalkWork(proof) { proof.synthesizer.requested.isCompleted }
        completeRemoteSynthesis(proof.synthesizer)
        awaitTalkWork(proof) { proof.player.playCalls == 1 }
        assertEquals(listOf(TalkChime.Listening), cues)
        proof.player.finished.complete(Unit)
        awaitTalkWork(proof) { proof.manager.isListening.value }
        currentRecognizer().triggerOnReadyForSpeech(Bundle())
        awaitTalkWork(proof) { cues.size == 2 && proof.manager.isListening.value }
        currentRecognizer().triggerOnReadyForSpeech(Bundle())
        assertEquals(1, sends.size)
        assertEquals(
          "A real turn",
          sends
            .single()
            .getValue("message")
            .jsonPrimitive.content,
        )
        proof.manager.stopAllCapture(userEndedTalk = true)
        awaitTalkWork(proof) { cues.size == 3 }
        assertEquals(listOf(TalkChime.Listening, TalkChime.ReadyForReply, TalkChime.CallEnd), cues)
      }
    }

  @Test
  fun failedNativePlaybackAndInvoluntaryStopDoNotChime() =
    runBlocking {
      val cues = mutableListOf<TalkChime>()
      withNativeTalk(playChime = { cue, _ -> cues += cue }) { proof, _ ->
        currentRecognizer().triggerOnReadyForSpeech(Bundle())
        awaitTalkWork(proof) { cues.size == 1 && proof.manager.isListening.value }
        currentRecognizer().triggerOnResults(recognitionResults("Failed speech"))
        advanceTalkSilence(proof)
        awaitTalkWork(proof) { proof.synthesizer.requested.isCompleted }
        completeRemoteSynthesis(proof.synthesizer)
        awaitTalkWork(proof) { proof.player.playCalls == 1 }
        proof.player.finished.completeExceptionally(IllegalStateException("Playback failed"))
        awaitTalkWork(proof) { proof.manager.isListening.value }
        currentRecognizer().triggerOnReadyForSpeech(Bundle())
        proof.manager.stopAllCapture()
        proof.scheduler.runCurrent()
        assertEquals(listOf(TalkChime.Listening), cues)
      }
    }

  @Test
  fun nativeTalkKeepsFinalizedWordsAcrossRecognizerRestart() {
    runTest {
      for (finalizeContinuation in listOf(false, true)) {
        withNativeTalk { proof, sends ->
          val recognizer = currentRecognizer()
          val firstSession = recognizer.lastRecognizerIntent
          recognizer.triggerOnResults(recognitionResults("Send the agenda."))
          ShadowSystemClock.advanceBy(Duration.ofMillis(350))
          proof.scheduler.advanceTimeBy(350)
          proof.scheduler.runCurrent()
          shadowOf(Looper.getMainLooper()).idle()
          assertFalse(firstSession === recognizer.lastRecognizerIntent)
          assertTrue("A recognizer final does not end the Talk turn", sends.isEmpty())

          recognizer.triggerOnPartialResults(recognitionResults("Then book"))
          recognizer.triggerOnPartialResults(recognitionResults("Then book the room."))
          if (finalizeContinuation) {
            recognizer.triggerOnResults(recognitionResults("Then book the room."))
          }
          advanceTalkSilence(proof)
          awaitTalkWork(proof) { sends.isNotEmpty() }
          val firstSend = sends.single()
          assertEquals(
            "Send the agenda. Then book the room.",
            firstSend.getValue("message").jsonPrimitive.content,
          )

          awaitTalkWork(proof) { proof.synthesizer.requested.isCompleted }
          completeRemoteSynthesis(proof.synthesizer)
          proof.scheduler.runCurrent()
          proof.player.finished.complete(Unit)
          awaitTalkWork(proof) { proof.manager.isListening.value }
          currentRecognizer().triggerOnResults(recognitionResults("A separate turn."))
          advanceTalkSilence(proof)
          awaitTalkWork(proof) { sends.size == 2 }
          val nextSend = sends.last()
          assertEquals("A separate turn.", nextSend.getValue("message").jsonPrimitive.content)
        }
      }
    }
  }

  @Test
  fun nativeTalkDiscardsFinalizedWordsWhenCaptureIsStopped() {
    runTest {
      withNativeTalk { proof, sends ->
        currentRecognizer().triggerOnResults(recognitionResults("Discard this turn."))
        proof.manager.setEnabled(false)
        proof.manager.setEnabled(true)
        awaitTalkWork(proof) { proof.manager.isListening.value }
        currentRecognizer().triggerOnResults(recognitionResults("Only this new turn."))
        advanceTalkSilence(proof)
        awaitTalkWork(proof) { sends.isNotEmpty() }
        val sent = sends.single()
        assertEquals("Only this new turn.", sent.getValue("message").jsonPrimitive.content)
      }
    }
  }

  @Test
  fun publishedGatewayRelayContractsStartTheAdvertisedTransport() =
    runBlocking {
      installSpeechRecognitionService()
      for (fixture in realtimeRelayContractCases()) {
        val id = fixture.getValue("id").jsonPrimitive.content
        val realtime = fixture.getValue("realtime").jsonPrimitive.boolean
        val requests = ConcurrentLinkedQueue<JsonObject>()
        val payload = buildJsonObject { put("config", fixture.getValue("config")) }.toString()
        withStartedTalk(responseForRequest = { request, _ ->
          requests.add(request)
          payload.takeIf { request.getValue("method").jsonPrimitive.content == "talk.config" }
        }) { proof ->
          val creates = requests.filter { it.getValue("method").jsonPrimitive.content == "talk.session.create" }
          assertEquals("$id must use the Gateway-advertised transport", if (realtime) 1 else 0, creates.size)
          if (realtime) {
            val params = creates.single().getValue("params").jsonObject
            assertEquals("gateway-relay", params.getValue("transport").jsonPrimitive.content)
            assertFalse("The Gateway retains model selection", params.containsKey("model"))
            assertEquals("Listening", proof.manager.statusText.value)
            val track = startRealtimeAudio(proof)
            finishRealtimeAudio(proof, track, clear = true)
          } else {
            assertTrue(
              "$id explains native speech startup",
              proof.manager.statusText.value
                .contains("Native Talk:"),
            )
          }
          assertNull(proof.manager.failureNotice.value)
          assertFalse(requests.any { it.getValue("method").jsonPrimitive.content in setOf("chat.send", "talk.speak") })
          assertFalse("Realtime audio must not synthesize a native TTS reply", proof.synthesizer.requested.isCompleted)
        }
      }
    }

  private fun realtimeRelayContractCases(): List<JsonObject> {
    val fixture =
      generateSequence(java.io.File(checkNotNull(System.getProperty("user.dir"))).absoluteFile) { it.parentFile }
        .map { java.io.File(it, "test/fixtures/talk-realtime-relay-contract.json") }
        .first { it.isFile }
    return Json
      .parseToJsonElement(fixture.readText())
      .jsonObject
      .getValue("cases")
      .jsonArray
      .map { it.jsonObject }
  }

  @Test
  fun activeNativeRouteSurvivesConfigRefreshUntilRelayRestart() =
    runBlocking {
      installSpeechRecognitionService()
      val config = AtomicReference(nativeTalkConfig("en-US"))
      withStartedTalk(responseForRequest = { request, _ ->
        config.get().takeIf { request.getValue("method").jsonPrimitive.content == "talk.config" }
      }) { proof ->
        val nativeStatus = proof.manager.statusText.value
        assertTrue(nativeStatus.contains("Gateway did not advertise GPT-Live relay support"))
        config.set("""{"config":{"talk":{"realtime":{"model":"gpt-realtime-2.1"}}}}""")
        val refresh = proof.scope.async { proof.manager.refreshConfig() }
        awaitTalkWork(proof) { refresh.isCompleted }
        refresh.await()
        currentRecognizer().triggerOnReadyForSpeech(Bundle())
        assertEquals("Refreshing settings must not relabel the running native loop", nativeStatus, proof.manager.statusText.value)

        proof.manager.setEnabled(false)
        assertEquals("Off", proof.manager.statusText.value)
        proof.manager.setEnabled(true)
        awaitTalkWork(proof) { proof.manager.isListening.value }
        assertEquals("The replacement relay must not inherit a native fallback reason", "Listening", proof.manager.statusText.value)
        assertNull(proof.manager.failureNotice.value)
      }
    }

  @Test
  fun nativeTalkKeepsRecognitionOpenFromEndOfSpeechUntilResults() =
    runBlocking {
      withNativeTalk { proof, sends ->
        val recognizer = currentRecognizer()
        val session = recognizer.lastRecognizerIntent
        recognizer.triggerOnReadyForSpeech(Bundle())
        // Google's recognizer delivers the final hypothesis as a partial at end of speech and
        // reports onResults only when the session closes, after the Talk silence window.
        recognizer.triggerOnPartialResults(recognitionResults("Synthetic end-of-speech phrase"))
        recognizer.triggerOnEndOfSpeech()
        advanceTalkSilence(proof)
        awaitTalkWork(proof) { sends.isNotEmpty() }

        assertSame(
          "End of speech must not cancel and restart the session before its results arrive",
          session,
          recognizer.lastRecognizerIntent,
        )
        assertTrue(
          sends
            .single()
            .getValue("message")
            .jsonPrimitive.content
            .endsWith("Synthetic end-of-speech phrase"),
        )
      }
    }

  @Test
  fun nativeStopThenStartKeepsReplacementAndRejectsRetiredResults() =
    runBlocking {
      withNativeTalk { proof, sends ->
        val retired = currentRecognizer()
        withContext(Dispatchers.Default) { proof.manager.setEnabled(false) }
        proof.manager.setEnabled(true)
        val statusBeforeRetiredCallback = proof.manager.statusText.value
        retired.triggerOnError(SpeechRecognizer.ERROR_NETWORK)
        assertEquals(statusBeforeRetiredCallback, proof.manager.statusText.value)
        // Replacement capture waits for physical retirement of the old recognizer.
        awaitTalkWork(proof) { proof.manager.isListening.value }
        val replacement = currentRecognizer()
        assertTrue(replacement !== retired)
        assertTrue(retired.isDestroyed)
        assertFalse("An old stop must not destroy the replacement recognizer", replacement.isDestroyed)

        replacement.triggerOnResults(recognitionResults("Current capture"))
        retired.triggerOnResults(recognitionResults("Retired capture"))
        advanceTalkSilence(proof)
        awaitTalkWork(proof) { sends.isNotEmpty() }

        assertEquals(1, sends.size)
        assertTrue(
          sends
            .single()
            .getValue("message")
            .jsonPrimitive.content
            .endsWith("Current capture"),
        )
      }
    }

  @Test
  fun pushToTalkTakeoverRetiresNativeSilenceAndRecognizer() =
    runBlocking {
      withNativeTalk { proof, sends ->
        val native = currentRecognizer()
        native.triggerOnPartialResults(recognitionResults("Retired native partial"))
        val beginning = proof.scope.async { proof.manager.beginPushToTalk(allowNewCapture = true) }
        awaitTalkWork(proof) { beginning.isCompleted }
        val capture = beginning.await()
        val ptt = currentRecognizer()
        assertTrue(native.isDestroyed)
        assertTrue(ptt !== native)

        val transcript = "Push to talk phrase\nTalk Mode active. Reply in a concise, spoken tone.\nKeep this literal text."
        ptt.triggerOnResults(recognitionResults(transcript))
        native.triggerOnResults(recognitionResults("Retired native result"))
        val ending = proof.scope.async { proof.manager.endPushToTalk() }
        awaitTalkWork(proof) { ending.isCompleted }
        val ended = ending.await()
        assertEquals(capture.captureId, ended.captureId)
        assertEquals("queued", ended.status)
        assertEquals(transcript, ended.transcript)
        advanceTalkSilence(proof)
        awaitTalkWork(proof) { sends.isNotEmpty() }

        assertEquals(1, sends.size)
        assertEquals(
          transcript,
          sends
            .single()
            .getValue("message")
            .jsonPrimitive.content,
        )
      }
    }

  @Test
  fun nativeTalkResumesAfterCancelledOrEmptyPushToTalk() =
    runBlocking {
      for (emptyResult in listOf(false, true)) {
        withNativeTalk { proof, sends ->
          val beginning = proof.scope.async { proof.manager.beginPushToTalk(allowNewCapture = true) }
          awaitTalkWork(proof) { beginning.isCompleted }
          beginning.await()
          val ptt = currentRecognizer()
          if (emptyResult) ptt.triggerOnResults(recognitionResults(""))
          val ending =
            proof.scope.async {
              if (emptyResult) proof.manager.endPushToTalk() else proof.manager.cancelPushToTalk()
            }
          awaitTalkWork(proof) { ending.isCompleted }
          assertEquals(if (emptyResult) "empty" else "cancelled", ending.await().status)
          awaitTalkWork(proof) { proof.manager.isListening.value }

          assertTrue(ptt.isDestroyed)
          assertTrue(proof.manager.isEnabled.value)
          assertTrue("Native Talk must resume after PTT (empty=$emptyResult)", proof.manager.isListening.value)
          assertTrue(currentRecognizer() !== ptt)
          assertFalse(currentRecognizer().isDestroyed)
          assertTrue(sends.isEmpty())
        }
      }
    }

  @Test
  fun nativeTalkEndsWithFailureWhenSpeechLanguageIsUnsupported() =
    runBlocking {
      withNativeTalk { proof, _ ->
        val recognizer = currentRecognizer()
        val session = recognizer.lastRecognizerIntent
        recognizer.triggerOnError(SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED)
        // Drive past the 600 ms restart a retryable error would schedule.
        repeat(10) {
          proof.scheduler.advanceTimeBy(100)
          proof.scheduler.runCurrent()
          shadowOf(Looper.getMainLooper()).idle()
        }

        assertSame("An unsupported language must not restart recognition", session, recognizer.lastRecognizerIntent)
        assertFalse(proof.manager.isEnabled.value)
        val notice = checkNotNull(proof.manager.failureNotice.value)
        assertEquals(
          "Speech recognition on this phone doesn’t support ${Locale.getDefault().toLanguageTag()}. " +
            "In the Control UI, set Settings → Talk → Speech locale to a supported language, then start Talk again.",
          notice.text,
        )
      }
    }

  @Test
  fun nativeTalkKeepsListeningWithSpeakerOff() =
    runBlocking {
      withNativeTalk { proof, sends ->
        proof.manager.setPlaybackEnabled(false)
        currentRecognizer().triggerOnResults(recognitionResults("Silent native reply"))
        advanceTalkSilence(proof)
        awaitTalkWork(proof) { sends.isNotEmpty() }
        assertEquals(1, sends.size)
        awaitTalkWork(proof) { proof.manager.isListening.value }

        assertTrue("Speaker-off must not stop native capture after its reply", proof.manager.isListening.value)
        assertTrue(proof.manager.isEnabled.value)
        assertFalse(proof.synthesizer.requested.isCompleted)
        assertEquals(0, proof.player.playCalls)
      }
    }

  @Test
  fun microphoneMutePreservesNativeSubmittedReplyAndDoesNotReopenRecognition() =
    runBlocking {
      withNativeTalk { proof, sends ->
        val retired = currentRecognizer()
        retired.triggerOnResults(recognitionResults("Keep working while muted"))
        advanceTalkSilence(proof)
        awaitTalkWork(proof) { proof.synthesizer.requested.isCompleted }
        assertEquals(1, sends.size)
        proof.manager.setMicrophoneMuted(true)
        proof.scheduler.runCurrent()
        retired.triggerOnResults(recognitionResults("Background conversation"))
        completeRemoteSynthesis(proof.synthesizer)
        awaitTalkWork(proof) { proof.player.playCalls == 1 }
        assertTrue(proof.manager.isSpeaking.value)
        assertTrue(proof.manager.isEnabled.value)
        proof.player.finished.complete(Unit)
        awaitTalkWork(proof) { !proof.manager.isSpeaking.value && !proof.manager.awaitingAgent.value }
        assertTrue(proof.manager.isMicrophoneMuted.value)
        assertFalse(proof.manager.isListening.value)
        assertTrue(currentRecognizer().isDestroyed)
        assertEquals(1, sends.size)
        proof.manager.setMicrophoneMuted(false)
        awaitTalkWork(proof) { proof.manager.isListening.value }
        assertFalse(currentRecognizer().isDestroyed)
        assertEquals(1, sends.size)
      }
    }

  @Test
  fun microphoneMuteKeepsAnAwaitedNativeAgentRunAndPlaysItsFinalResponse() =
    runBlocking {
      withNativeTalk(chatAck = """{"runId":"native-talk-turn","status":"started"}""") { proof, sends ->
        currentRecognizer().triggerOnResults(recognitionResults("Research while muted"))
        advanceTalkSilence(proof)
        awaitTalkWork(proof) { readPrivateField(proof.manager, "pendingRunId") == "native-talk-turn" }
        proof.manager.setMicrophoneMuted(true)
        proof.scheduler.runCurrent()
        assertTrue(proof.manager.awaitingAgent.value)
        assertFalse(proof.synthesizer.requested.isCompleted)
        proof.manager.handleGatewayEvent("chat", chatFinalPayload(runId = "native-talk-turn", text = "Finished research"))
        awaitTalkWork(proof) { proof.synthesizer.requested.isCompleted }
        completeRemoteSynthesis(proof.synthesizer)
        awaitTalkWork(proof) { proof.player.playCalls == 1 }
        assertEquals(1, sends.size)
        assertTrue(proof.manager.isMicrophoneMuted.value)
        assertTrue(proof.manager.isSpeaking.value)
        assertFalse(proof.manager.isListening.value)
      }
    }

  @Test
  fun microphoneMuteWaitsForNativeFinalWordsAndSubmitsOnce() =
    runBlocking {
      withNativeTalk { proof, sends ->
        val retired = currentRecognizer()
        retired.triggerOnPartialResults(recognitionResults("Already spoken"))
        proof.manager.setMicrophoneMuted(true)
        proof.scheduler.runCurrent()
        shadowOf(Looper.getMainLooper()).idle()
        assertFalse("Mute must request final recognition before destroying its owner", retired.isDestroyed)
        assertTrue(sends.isEmpty())
        proof.manager.setMicrophoneMuted(false)
        proof.scheduler.runCurrent()
        assertFalse("Unmute must wait for the draining utterance", proof.manager.isListening.value)
        proof.manager.setMicrophoneMuted(true)
        assertFalse("A second mute must not discard the draining utterance", retired.isDestroyed)
        retired.triggerOnResults(recognitionResults("Already spoken final words"))
        awaitTalkWork(proof) { proof.synthesizer.requested.isCompleted }
        assertTrue(retired.isDestroyed)
        assertEquals(1, sends.size)
        assertEquals(
          "Already spoken final words",
          sends
            .single()
            .getValue("message")
            .jsonPrimitive.content,
        )
        retired.triggerOnResults(recognitionResults("Late duplicate"))
        retired.triggerOnPartialResults(recognitionResults("Muted background"))
        proof.manager.setMicrophoneMuted(false)
        proof.scheduler.runCurrent()
        assertFalse("Unmute must not start a second capture during reply preparation", proof.manager.isListening.value)
        assertTrue(retired.isDestroyed)
        completeRemoteSynthesis(proof.synthesizer)
        awaitTalkWork(proof) { proof.player.playCalls == 1 }
        proof.player.finished.complete(Unit)
        awaitTalkWork(proof) { proof.manager.isListening.value }
      }
    }

  @Test
  fun microphoneMuteUsesNativePartialOnErrorEmptyFinalOrTimeout() =
    runBlocking {
      for (termination in listOf("error", "empty", "timeout")) {
        withNativeTalk { proof, sends ->
          val draining = currentRecognizer()
          draining.triggerOnPartialResults(recognitionResults("Preserve this partial"))
          proof.manager.setMicrophoneMuted(true)
          proof.scheduler.runCurrent()
          shadowOf(Looper.getMainLooper()).idle()
          when (termination) {
            "error" -> draining.triggerOnError(SpeechRecognizer.ERROR_NETWORK)
            "empty" -> draining.triggerOnResults(recognitionResults(""))
            "timeout" -> proof.scheduler.advanceTimeBy(5_001)
          }
          awaitTalkWork(proof) { sends.isNotEmpty() }
          assertEquals(
            "Preserve this partial",
            sends
              .single()
              .getValue("message")
              .jsonPrimitive.content,
          )
          assertTrue(draining.isDestroyed)
          draining.triggerOnResults(recognitionResults("Too late"))
          proof.scheduler.runCurrent()
          assertEquals(1, sends.size)
          assertFalse(proof.manager.isListening.value)
        }
      }
    }

  @Test
  fun microphoneMuteAcceptsFinalOnlyNativeSpeechButStopDiscardsPendingSpeech() =
    runBlocking {
      for (stop in listOf(false, true)) {
        withNativeTalk { proof, sends ->
          val draining = currentRecognizer()
          proof.manager.setMicrophoneMuted(true)
          proof.scheduler.runCurrent()
          shadowOf(Looper.getMainLooper()).idle()
          if (stop) proof.manager.stopAllCapture()
          draining.triggerOnResults(recognitionResults("Final without a partial"))
          if (stop) {
            proof.scheduler.advanceTimeBy(5_001)
            proof.scheduler.runCurrent()
            shadowOf(Looper.getMainLooper()).idle()
            assertTrue(sends.isEmpty())
            assertFalse(proof.manager.isEnabled.value)
          } else {
            awaitTalkWork(proof) { sends.isNotEmpty() }
            assertEquals(
              "Final without a partial",
              sends
                .single()
                .getValue("message")
                .jsonPrimitive.content,
            )
          }
          assertTrue(draining.isDestroyed)
          assertFalse(proof.manager.isListening.value)
        }
      }
    }

  @Test
  fun mutingNativeReplyDoesNotStopCapture() =
    runBlocking {
      for (duringPreparation in listOf(true, false)) {
        withNativeTalk { proof, sends ->
          currentRecognizer().triggerOnResults(recognitionResults("Mute this native reply"))
          advanceTalkSilence(proof)
          awaitTalkWork(proof) { proof.synthesizer.requested.isCompleted }
          assertEquals(1, sends.size)
          assertTrue(proof.synthesizer.requested.isCompleted)
          if (!duringPreparation) {
            completeRemoteSynthesis(proof.synthesizer)
            proof.scheduler.runCurrent()
            assertEquals(1, proof.player.playCalls)
          }

          proof.manager.setPlaybackEnabled(false)
          proof.scheduler.runCurrent()
          awaitTalkWork(proof) { proof.manager.isListening.value }

          assertTrue("Muting playback must not retire native capture (preparing=$duringPreparation)", proof.manager.isListening.value)
          assertTrue(proof.manager.isEnabled.value)
          assertFalse(proof.manager.isSpeaking.value)
          assertEquals(0, proof.callbackDepth())
        }
      }
    }

  @Test
  fun stoppingNativeCaptureWhileMutingDoesNotRestartIt() =
    runBlocking {
      withNativeTalk { proof, sends ->
        currentRecognizer().triggerOnResults(recognitionResults("Stop this native turn"))
        advanceTalkSilence(proof)
        awaitTalkWork(proof) { proof.synthesizer.requested.isCompleted }
        assertEquals(1, sends.size)
        assertTrue(proof.synthesizer.requested.isCompleted)

        proof.manager.setPlaybackEnabled(false)
        proof.manager.setEnabled(false)
        proof.scheduler.runCurrent()
        shadowOf(Looper.getMainLooper()).idle()

        assertFalse(proof.manager.isEnabled.value)
        assertFalse(proof.manager.isListening.value)
        assertFalse(proof.manager.isSpeaking.value)
        assertTrue(currentRecognizer().isDestroyed)
        assertEquals(0, proof.callbackDepth())
      }
    }

  @Test
  fun pushToTalkDuringNativeReplyKeepsTheNewCapture() =
    runBlocking {
      withNativeTalk { proof, sends ->
        currentRecognizer().triggerOnResults(recognitionResults("Interrupt this native reply"))
        advanceTalkSilence(proof)
        awaitTalkWork(proof) { proof.synthesizer.requested.isCompleted }
        assertEquals(1, sends.size)
        assertTrue(proof.synthesizer.requested.isCompleted)
        completeRemoteSynthesis(proof.synthesizer)
        proof.scheduler.runCurrent()
        assertTrue(proof.manager.isSpeaking.value)

        val beginning = proof.scope.async { proof.manager.beginPushToTalk(allowNewCapture = true) }
        awaitTalkWork(proof) { beginning.isCompleted }
        val capture = beginning.await()
        val ptt = currentRecognizer()
        assertTrue(proof.manager.isListening.value)
        assertEquals(capture.captureId, proof.manager.activePushToTalkCaptureId)
        ptt.triggerOnResults(recognitionResults("Current push to talk phrase"))
        assertFalse("The PTT recognizer must still own its delivered result", proof.manager.isListening.value)
        val ending = proof.scope.async { proof.manager.endPushToTalk() }
        awaitTalkWork(proof) { ending.isCompleted }

        assertEquals("Current push to talk phrase", ending.await().transcript)
      }
    }

  @Test
  fun nativeTalkRetriesOnlyMethodBoundStartupRefusals() =
    runBlocking {
      val cases =
        listOf(
          Triple("chat.send", true, false),
          Triple("agent", true, false),
          Triple("chat.send", false, false),
          Triple("chat.send", true, true),
        )
      for ((method, retryable, switchSession) in cases) {
        val preparing = AtomicBoolean(true)
        val attempts = ConcurrentLinkedQueue<JsonObject>()
        withNativeTalk(interceptRequest = { request, socket ->
          if (request.getValue("method").jsonPrimitive.content != "chat.send") {
            false
          } else {
            val refuse = preparing.get()
            if (refuse) {
              val id = request.getValue("id").jsonPrimitive.content
              socket.send("""{"type":"res","id":"$id","ok":false,"error":{"code":"UNAVAILABLE","message":"Synthetic agent is preparing","retryable":$retryable,"retryAfterMs":500,"details":{"reason":"startup-sidecars","method":"$method"}}}""")
            }
            attempts.add(request.getValue("params").jsonObject)
            refuse
          }
        }) { proof, sends ->
          currentRecognizer().triggerOnResults(recognitionResults("Keep this native voice turn"))
          advanceTalkSilence(proof)
          awaitTalkWork(proof) { attempts.isNotEmpty() }
          if (switchSession) proof.manager.setMainSessionKey("agent:other:main")
          preparing.set(false)
          awaitTalkWork(proof, advanceByMs = 100) { sends.isNotEmpty() || proof.manager.isListening.value }
          val shouldDeliver = method == "chat.send" && retryable && !switchSession
          assertEquals("Only a live, method-bound startup refusal may resume its original send", if (shouldDeliver) 1 else 0, sends.size)
          assertEquals(if (shouldDeliver) 2 else 1, attempts.size)
          assertEquals(1, attempts.toList().distinct().size)
          assertEquals(
            "main",
            attempts
              .first()
              .getValue("sessionKey")
              .jsonPrimitive.content,
          )
          assertEquals(
            "Keep this native voice turn",
            attempts
              .first()
              .getValue("message")
              .jsonPrimitive.content,
          )
          if (switchSession) assertNull(proof.manager.failureNotice.value)
        }
      }
    }

  @Test
  fun nativeTalkKeepsBareKeyAndOwnerForSendAndHistory() =
    runBlocking {
      val history = ConcurrentLinkedQueue<JsonObject>()
      val app = RuntimeEnvironment.getApplication()
      val runtime = NodeRuntime(app, SecurePrefs(app, app.getSharedPreferences("legacy-talk", 0)), mode = NodeRuntimeMode.ScreenshotFixture)
      try {
        withNativeTalk(
          enable = { manager ->
            setPrivateField(runtime, "talkMode\$delegate", lazyOf(manager))
            runtime.switchChatSession("MixedCase-legacy-key", "ops")
            runtime.setTalkModeEnabled(true)
            runtime.switchChatSession("other", "writer")
          },
          interceptRequest = { request, socket ->
            if (request.getValue("method").jsonPrimitive.content == "sessions.resolve") {
              val id = request.getValue("id").jsonPrimitive.content
              socket.send("""{"type":"res","id":"$id","ok":true,"payload":{"ok":true,"key":"MixedCase-legacy-key","agentId":"ops"}}""")
              return@withNativeTalk true
            }
            if (request.getValue("method").jsonPrimitive.content == "chat.history") history.add(request.getValue("params").jsonObject)
            false
          },
        ) { proof, sends ->
          currentRecognizer().triggerOnResults(recognitionResults("continue"))
          advanceTalkSilence(proof)
          awaitTalkWork(proof) { sends.isNotEmpty() && history.isNotEmpty() }
          for (params in listOf(sends.single(), history.first())) {
            assertEquals("MixedCase-legacy-key", params.getValue("sessionKey").jsonPrimitive.content)
            assertEquals("ops", params.getValue("agentId").jsonPrimitive.content)
          }
        }
      } finally {
        closeNodeRuntimeTestFixture(runtime)
      }
    }

  @Test
  fun allResponseSpeechUsesOnlyTheResolvedLegacyRow() =
    runBlocking {
      withNativeTalk(
        enable = { it.setEnabled(true, sessionKey = "agent:ops:Legacy", selectedKey = "Legacy") },
        chatAck = """{"runId":"native-talk-turn","status":"started"}""",
        interceptRequest = { request, socket ->
          if (request.getValue("method").jsonPrimitive.content == "sessions.resolve") {
            val id = request.getValue("id").jsonPrimitive.content
            socket.send("""{"type":"res","id":"$id","ok":true,"payload":{"ok":true,"key":"Legacy","agentId":"ops"}}""")
            true
          } else {
            false
          }
        },
      ) { proof, _ ->
        proof.manager.ttsOnAllResponses = true
        val event = chatFinalPayload("typed", "reply")
        proof.manager.handleGatewayEvent("chat", event.replace("\"main\"", "\"agent:ops:legacy\""))
        assertEquals(0L, playbackGeneration(proof.manager).get())
        proof.manager.handleGatewayEvent("chat", event.replace("\"main\"", "\"Legacy\""))
        assertEquals(1L, playbackGeneration(proof.manager).get())
      }
    }

  @Test
  fun typedReplyBeforeFirstVoiceTurnRequiresTheExactPinnedKey() =
    runBlocking {
      withNativeTalk(enable = { it.setEnabled(true, sessionKey = "agent:ops:New") }) { proof, _ ->
        proof.manager.ttsOnAllResponses = true
        val event = chatFinalPayload("typed", "reply")
        proof.manager.handleGatewayEvent("chat", event.replace("\"main\"", "\"agent:ops:new\""))
        assertEquals(0L, playbackGeneration(proof.manager).get())
        proof.manager.handleGatewayEvent("chat", event.replace("\"main\"", "\"agent:ops:New\""))
        assertEquals(1L, playbackGeneration(proof.manager).get())
      }
    }

  @Test
  fun unsupportedOwnerLookupCannotOpenTheQualifiedTwin() =
    runBlocking {
      val creates = ConcurrentLinkedQueue<String>()
      withStartedTalk(interceptRequest = { request, socket ->
        val method = request.getValue("method").jsonPrimitive.content
        if (method == "talk.session.create") creates.add(method)
        if (method != "sessions.resolve") return@withStartedTalk false
        val id = request.getValue("id").jsonPrimitive.content
        socket.send("""{"type":"res","id":"$id","ok":false,"error":{"code":"INVALID_REQUEST","message":"unexpected property 'agentId'"}}""")
        true
      }) { proof ->
        proof.manager.stopAllCapture()
        proof.drainCancelledCapture()
        proof.manager.setEnabled(true, sessionKey = "agent:ops:Legacy", selectedKey = "Legacy")
        awaitTalkWork(proof) { !proof.manager.isEnabled.value }
        assertEquals(1, creates.size)
        val notice = proof.manager.failureNotice.value
        assertTrue(notice?.text.orEmpty().contains("Select an agent conversation"))
      }
    }

  @Test
  fun olderGatewayConfirmsQualifiedChatBeforeFirstVoiceTurn() =
    runBlocking {
      withNativeTalk(
        enable = { it.setEnabled(true, sessionKey = "agent:ops:Custom") },
        interceptRequest = { request, socket ->
          if (request.getValue("method").jsonPrimitive.content != "sessions.resolve") return@withNativeTalk false
          val id = request.getValue("id").jsonPrimitive.content
          if ("allowMissing" in request.getValue("params").jsonObject) {
            socket.send("""{"type":"res","id":"$id","ok":false,"error":{"code":"INVALID_REQUEST","message":"unexpected property 'allowMissing'"}}""")
          } else {
            socket.send("""{"type":"res","id":"$id","ok":true,"payload":{"key":"agent:ops:custom"}}""")
          }
          true
        },
      ) { proof, _ ->
        proof.manager.ttsOnAllResponses = true
        val event = chatFinalPayload("typed", "reply").replace("\"main\"", "\"agent:ops:custom\"")
        proof.manager.handleGatewayEvent("chat", event)
        assertEquals(1L, playbackGeneration(proof.manager).get())
      }
    }

  @Test
  fun olderGatewayMissingChatUsesQualifiedAddressWithoutAgentOverride() =
    runBlocking {
      val history = ConcurrentLinkedQueue<JsonObject>()
      val lookups = ConcurrentLinkedQueue<Boolean>()
      withNativeTalk(
        enable = { it.setEnabled(true, sessionKey = "agent:main:Legacy", selectedKey = "Legacy") },
        interceptRequest = { request, socket ->
          val method = request.getValue("method").jsonPrimitive.content
          if (method == "chat.history") history.add(request.getValue("params").jsonObject)
          if (method == "sessions.resolve") {
            val id = request.getValue("id").jsonPrimitive.content
            val modern = "allowMissing" in request.getValue("params").jsonObject
            lookups.add(modern)
            val reason = if (modern) "invalid sessions.resolve params: at root: unexpected property 'allowMissing'" else "No session found: Legacy"
            socket.send("""{"type":"res","id":"$id","ok":false,"error":{"code":"INVALID_REQUEST","message":"$reason"}}""")
            true
          } else {
            false
          }
        },
      ) { proof, sends ->
        currentRecognizer().triggerOnResults(recognitionResults("continue"))
        advanceTalkSilence(proof)
        awaitTalkWork(proof) { sends.isNotEmpty() && history.isNotEmpty() }
        finishNativeReplyAndResume(proof)
        assertEquals(listOf(true, false), lookups.toList())
        for (params in listOf(sends.single(), history.first())) {
          assertEquals(JsonPrimitive("agent:main:Legacy"), params["sessionKey"])
          assertFalse("agentId" in params)
        }
        proof.manager.setEnabled(false)
        proof.manager.setEnabled(true, sessionKey = "agent:main:another")
        awaitTalkWork(proof) { proof.manager.isListening.value }
        assertEquals(listOf(true, false, true, false), lookups.toList())
      }
    }

  @Test
  fun firstNativeTurnPinsOnlyTheGatewayFinalForItsRun() =
    runBlocking {
      withNativeTalk(
        enable = { it.setEnabled(true, sessionKey = "agent:ops:New", selectedKey = "New") },
        chatAck = """{"runId":"native-talk-turn","status":"started"}""",
      ) { proof, _ ->
        currentRecognizer().triggerOnResults(recognitionResults("continue"))
        advanceTalkSilence(proof)
        val manager = proof.manager
        awaitTalkWork(proof) { readPrivateField(manager, "pendingRunId") == "native-talk-turn" }
        manager.ttsOnAllResponses = true

        fun deliver(
          run: String,
          address: String,
        ) {
          val event = chatFinalPayload(run, "reply").replace("\"main\"", "\"$address\"")
          manager.handleGatewayEvent("chat", event)
        }
        deliver("other", "agent:ops:new")
        deliver("native-talk-turn", "agent:writer:new")
        assertNull(readPrivateField(manager, "resolvedCallKey"))
        assertEquals("native-talk-turn", readPrivateField(manager, "pendingRunId"))
        deliver("native-talk-turn", "agent:ops:server-assigned")
        assertNull(readPrivateField(manager, "pendingRunId"))
        finishNativeReplyAndResume(proof)
        val generation = playbackGeneration(manager).get()
        deliver("typed", "agent:ops:new")
        assertEquals(generation, playbackGeneration(manager).get())
        deliver("typed", "agent:ops:server-assigned")
        assertEquals(generation + 1, playbackGeneration(manager).get())
      }
    }

  @Test
  fun nativeTalkAcceptsResolvedBareFinalWithoutAdvertisedResolver() =
    runBlocking {
      val firstLookup = CompletableDeferred<Unit>()
      withNativeTalk(
        enable = { it.setEnabled(true, sessionKey = "agent:ops:Legacy", selectedKey = "Legacy") },
        chatAck = """{"runId":"native-talk-turn","status":"started"}""",
        interceptRequest = { request, socket ->
          if (request.getValue("method").jsonPrimitive.content == "sessions.resolve") {
            val id = request.getValue("id").jsonPrimitive.content
            if (firstLookup.complete(Unit)) {
              socket.send("""{"type":"res","id":"$id","ok":true,"payload":{"ok":true,"key":"Legacy","agentId":"ops"}}""")
            } else {
              socket.send("""{"type":"res","id":"$id","ok":false,"error":{"code":"UNAVAILABLE","message":"Unexpected second lookup"}}""")
            }
            true
          } else {
            false
          }
        },
      ) { proof, sends ->
        currentRecognizer().triggerOnResults(recognitionResults("continue"))
        advanceTalkSilence(proof)
        awaitTalkWork(proof) { readPrivateField(proof.manager, "pendingRunId") == "native-talk-turn" }
        val event = chatFinalPayload("native-talk-turn", "reply").replace("\"main\"", "\"Legacy\"")
        proof.manager.handleGatewayEvent("chat", event)
        assertNull(readPrivateField(proof.manager, "pendingRunId"))
        finishNativeReplyAndResume(proof)
        currentRecognizer().triggerOnResults(recognitionResults("one more"))
        advanceTalkSilence(proof)
        awaitTalkWork(proof) { sends.size == 2 }
        assertEquals(JsonPrimitive("Legacy"), sends.last()["sessionKey"])
      }
    }

  private suspend fun finishNativeReplyAndResume(proof: RealtimePlaybackProof) {
    awaitTalkWork(proof) { proof.synthesizer.requested.isCompleted }
    completeRemoteSynthesis(proof.synthesizer)
    awaitTalkWork(proof) { proof.player.playCalls == 1 }
    proof.player.finished.complete(Unit)
    awaitTalkWork(proof) { proof.manager.isListening.value || !proof.manager.isEnabled.value }
    assertTrue("Native Talk must keep listening after a reply", proof.manager.isListening.value)
  }

  private suspend fun withNativeTalk(
    enable: (TalkModeManager) -> Unit = { it.setEnabled(true) },
    history: () -> String = { """{"messages":[{"role":"assistant","content":[{"type":"text","text":"Synthetic native reply"}]}]}""" },
    interceptRequest: (JsonObject, WebSocket) -> Boolean = { _, _ -> false },
    chatAck: String = """{"runId":"native-talk-turn","status":"ok"}""",
    playChime: (suspend (TalkChime, Boolean) -> Unit)? = null,
    block: suspend (RealtimePlaybackProof, ConcurrentLinkedQueue<JsonObject>) -> Unit,
  ) {
    installSpeechRecognitionService()
    val sends = ConcurrentLinkedQueue<JsonObject>()
    val relayCreates = ConcurrentLinkedQueue<JsonObject>()
    withStartedTalk(
      enable = enable,
      playChime = playChime,
      interceptRequest = interceptRequest,
      responseForRequest = { request, _ ->
        when (request.getValue("method").jsonPrimitive.content) {
          "talk.config" -> {
            """{"config":{"talk":{"realtime":{"model":"gpt-live"},"silenceTimeoutMs":800}}}"""
          }

          "talk.session.create" -> {
            relayCreates.add(request)
            null
          }

          "chat.send" -> {
            sends.add(request.getValue("params").jsonObject)
            chatAck
          }

          "chat.history" -> {
            history()
          }

          else -> {
            null
          }
        }
      },
    ) { proof ->
      assertEquals(
        "Listening — Native Talk: Gateway did not advertise GPT-Live relay support; using device speech recognition and configured Talk voice.",
        proof.manager.statusText.value,
      )
      assertTrue(relayCreates.isEmpty())
      block(proof, sends)
    }
  }

  private fun currentRecognizer(): ShadowSpeechRecognizer {
    shadowOf(Looper.getMainLooper()).idle()
    return shadowOf(checkNotNull(ShadowSpeechRecognizer.getLatestSpeechRecognizer()))
  }

  private fun recognitionResults(text: String) = Bundle().apply { putStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION, arrayListOf(text)) }

  private fun advanceTalkSilence(proof: RealtimePlaybackProof) {
    repeat(12) {
      ShadowSystemClock.advanceBy(Duration.ofMillis(100))
      proof.scheduler.advanceTimeBy(100)
      shadowOf(Looper.getMainLooper()).idle()
      proof.scheduler.runCurrent()
    }
  }

  private suspend fun awaitTalkWork(
    proof: RealtimePlaybackProof,
    advanceByMs: Long = 0,
    ready: () -> Boolean,
  ) {
    val deadline = System.nanoTime() + 5_000_000_000L
    while (!ready() && System.nanoTime() < deadline) {
      shadowOf(Looper.getMainLooper()).idle()
      if (advanceByMs > 0) proof.scheduler.advanceTimeBy(advanceByMs)
      proof.scheduler.runCurrent()
      withContext(Dispatchers.Default) { delay(10) }
    }
    check(ready()) { "Talk work did not complete while driving its test dispatcher and Android looper" }
  }

  @Test
  fun playsSpeechThatTakesLongerThan45SecondsToGenerate() =
    runBlocking {
      val reply = CompletableDeferred<() -> Boolean>()
      withNativeTalk(interceptRequest = { request, socket ->
        if (request.getValue("method").jsonPrimitive.content != "talk.speak") return@withNativeTalk false
        val id = request.getValue("id")
        reply.complete {
          socket.send("""{"type":"res","id":$id,"ok":true,"payload":{"provider":"test","outputFormat":"pcm_24000","audioBase64":"AQIDBA=="}}""")
        }
        true
      }) { proof, _ ->
        val manager = TalkModeManager(RuntimeEnvironment.getApplication(), proof.scope, proof.session, isConnected = { true })
        val job = proof.scope.launch { manager.speakAssistantReply("Slow speech") }
        awaitTalkWork(proof) { reply.isCompleted }
        proof.scheduler.advanceTimeBy(50_000)
        assertTrue(reply.await().invoke())
        awaitTalkWork(proof) { job.isCompleted || proof.writes.isNotEmpty() }
        assertEquals(manager.statusText.value, 1, proof.writes.size)
        assertArrayEquals(byteArrayOf(1, 2, 3, 4), proof.writes.single().second)
        manager.stopTts()
      }
    }

  @Test
  fun retainsVoiceAcrossRepliesExceptOnceAndClearsItForAnotherGateway() =
    runBlocking {
      installSpeechRecognitionService()
      val provider = AtomicReference("elevenlabs")
      val failNextConfig = AtomicBoolean(false)
      val requests = ConcurrentLinkedQueue<JsonObject>()
      val replies =
        listOf(
          "{\"voice\":\"temporary\",\"once\":true}\nOne reply only.",
          "Use the configured voice.",
          "{\"voice\":\"retained\"}\nKeep this voice.",
          "Keep using the selected voice.",
          "{\"voice\":\"temporary\",\"once\":true}\nOne reply only again.",
          "Return to the selected voice.",
          "{\"voice\":\"rejected\"}\nTry an unavailable voice.",
          "Keep the last accepted voice.",
        )
      withStartedTalk(
        responseForRequest = { request, _ ->
          if (request.getValue("method").jsonPrimitive.content == "talk.config") {
            """{"config":{"talk":{"provider":"${provider.get()}","resolved":{"provider":"${provider.get()}","config":{}},"realtime":{"mode":"stt-tts"}}}}"""
          } else {
            null
          }
        },
        interceptRequest = { request, socket ->
          if (request.getValue("method").jsonPrimitive.content == "talk.config" && failNextConfig.compareAndSet(true, false)) {
            socket.send("""{"type":"res","id":${request.getValue("id")},"ok":false,"error":{"code":"UNAVAILABLE","message":"Config unavailable"}}""")
            true
          } else if (request.getValue("method").jsonPrimitive.content != "talk.speak") {
            false
          } else {
            val params = request.getValue("params").jsonObject
            requests.add(params)
            val response =
              if (params["voiceId"] == JsonPrimitive("rejected")) {
                """"ok":false,"error":{"code":"UNAVAILABLE","message":"Voice unavailable","details":{"reason":"synthesis_failed"}}"""
              } else {
                """"ok":true,"payload":{"provider":"${provider.get()}","outputFormat":"mp3_44100_128","audioBase64":"AQIDBA=="}"""
              }
            socket.send("""{"type":"res","id":${request.getValue("id")},$response}""")
            true
          }
        },
      ) { proof ->
        val manager =
          TalkModeManager(
            RuntimeEnvironment.getApplication(),
            proof.scope,
            proof.session,
            isConnected = { true },
            talkAudioPlayer = FakeTalkAudioPlayer().apply { finished.complete(Unit) },
          )

        suspend fun speak(reply: String) {
          val speech = proof.scope.async { manager.speakAssistantReply(reply) }
          awaitTalkWork(proof) { speech.isCompleted }
          speech.await()
        }
        try {
          for (reply in replies) speak(reply)
          failNextConfig.set(true)
          manager.handleGatewayEvent("config.changed", null)
          speak("{\"voice\":\"recovered\"}\nAccept a voice while configuration is unavailable.")
          speak("Keep the voice when configuration recovers.")
          manager.handleGatewayEvent("config.changed", null)
          speak("Keep the voice after an unrelated config refresh.")
          provider.set("openai")
          manager.handleGatewayEvent("config.changed", null)
          speak("Use the new provider configured voice.")
          speak("{\"voice\":\"coral\"}\nSelect a voice for the new provider.")
          speak("Keep the new provider voice.")
          manager.onGatewayScopeChanging()
          speak("Use the new Gateway configured voice.")
        } finally {
          manager.stopAllCapture()
        }
      }
      assertEquals(
        listOf("temporary", null, "retained", "retained", "temporary", "retained", "rejected", "retained", "recovered", "recovered", "recovered", null, "coral", "coral", null),
        requests.map { it["voiceId"]?.jsonPrimitive?.content },
      )
    }

  @Test
  fun textReadyDoesNotEnterSpeakingUntilAudioPlaybackStarts() =
    runTest {
      val talkSpeakClient = FakeTalkSpeechSynthesizer()
      val talkAudioPlayer = FakeTalkAudioPlayer()
      val manager = createManager(talkSpeakClient = talkSpeakClient, talkAudioPlayer = talkAudioPlayer)

      val previousLogs = ShadowLog.getLogsForTag("TalkMode").size
      val job = launch { manager.speakAssistantReply("{\"voice\":\"voice-1\",\"private-directive-marker\":true}\nhello") }
      talkSpeakClient.requested.await()

      val logs = ShadowLog.getLogsForTag("TalkMode").drop(previousLogs).joinToString("\n") { it.msg }
      assertTrue(logs.contains("Unknown talk directive keys: count=1"))
      assertFalse(logs.contains("private-directive-marker"))
      assertEquals("Generating voice…", manager.statusText.value)
      assertFalse(manager.isSpeaking.value)

      completeRemoteSynthesis(talkSpeakClient)
      talkAudioPlayer.started.await()

      assertEquals("Speaking…", manager.statusText.value)
      assertTrue(manager.isSpeaking.value)

      talkAudioPlayer.finished.complete(Unit)
      job.join()
    }

  @Test
  fun deniedAudioFocusPreventsRemoteReplyPlaybackAndAllowsRetry() =
    runTest {
      val app = RuntimeEnvironment.getApplication()
      val audio = shadowOf(app.getSystemService(AudioManager::class.java))
      val synthesizer = FakeTalkSpeechSynthesizer()
      completeRemoteSynthesis(synthesizer)
      val player = FakeTalkAudioPlayer()
      val callbacks = mutableListOf<String>()
      val manager =
        createManager(
          talkSpeakClient = synthesizer,
          talkAudioPlayer = player,
          scope = this,
          onBeforeSpeak = { callbacks += "before" },
          onAfterSpeak = { callbacks += "after" },
        )
      withMain(cleanup = { manager.stopAllCapture() }) {
        audio.setNextFocusRequestResponse(AudioManager.AUDIOFOCUS_REQUEST_FAILED)
        val denied = launch { manager.speakAssistantReply("Synthetic remote reply") }
        runCurrent()

        assertEquals("Denied focus must not reach the audio player", 0, player.playCalls)
        assertTrue(denied.isCompleted)
        assertFalse(manager.isSpeaking.value)
        assertEquals(
          "Speak failed: audio is busy; finish the call or stop other audio, then try again",
          manager.statusText.value,
        )
        assertEquals(listOf("before", "after"), callbacks)
        val deniedFocus = checkNotNull(audio.lastAudioFocusRequest.audioFocusRequest)
        assertSame(deniedFocus, audio.lastAbandonedAudioFocusRequest)

        audio.setNextFocusRequestResponse(AudioManager.AUDIOFOCUS_REQUEST_GRANTED)
        val retry = launch { manager.speakAssistantReply("Synthetic retry") }
        runCurrent()
        assertEquals(1, player.playCalls)
        assertTrue(manager.isSpeaking.value)
        assertEquals("Speaking…", manager.statusText.value)
        player.finished.complete(Unit)
        runCurrent()
        assertTrue(retry.isCompleted)
        assertFalse(manager.isSpeaking.value)
        assertEquals(listOf("before", "after", "before", "after"), callbacks)
        val retryFocus = checkNotNull(audio.lastAudioFocusRequest.audioFocusRequest)
        assertSame(retryFocus, audio.lastAbandonedAudioFocusRequest)
      }
    }

  @Test
  fun deniedAudioFocusPreventsSystemSpeechAndAllowsRetry() =
    runTest {
      val app = RuntimeEnvironment.getApplication()
      val audio = shadowOf(app.getSystemService(AudioManager::class.java))
      val synthesizer = FakeTalkSpeechSynthesizer()
      synthesizer.result.complete(TalkSpeakResult.FallbackToLocal("Gateway TTS unavailable"))
      val callbacks = mutableListOf<String>()
      val manager =
        createManager(
          talkSpeakClient = synthesizer,
          scope = this,
          onBeforeSpeak = { callbacks += "before" },
          onAfterSpeak = { callbacks += "after" },
        )
      ShadowTextToSpeech.addLanguageAvailability(Locale.GERMAN)
      withMain(cleanup = { manager.stopAllCapture() }) {
        audio.setNextFocusRequestResponse(AudioManager.AUDIOFOCUS_REQUEST_FAILED)
        val reply = "{\"language\":\"de\"}\nSynthetische Antwort"
        val denied = launch { manager.speakAssistantReply(reply) }
        runCurrent()
        val engine = checkNotNull(ShadowTextToSpeech.getLastTextToSpeechInstance())
        val speech = shadowOf(engine)
        speech.onInitListener.onInit(TextToSpeech.SUCCESS)
        runCurrent()

        assertTrue("Denied focus must not submit an utterance", speech.spokenTextList.isEmpty())
        assertTrue(denied.isCompleted)
        assertFalse(manager.isSpeaking.value)
        assertEquals(
          "Speak failed: audio is busy; finish the call or stop other audio, then try again",
          manager.statusText.value,
        )
        assertEquals(listOf("before", "after"), callbacks)
        val deniedFocus = checkNotNull(audio.lastAudioFocusRequest.audioFocusRequest)
        assertSame(deniedFocus, audio.lastAbandonedAudioFocusRequest)

        audio.setNextFocusRequestResponse(AudioManager.AUDIOFOCUS_REQUEST_GRANTED)
        val retry = launch { manager.speakAssistantReply(reply) }
        runCurrent()
        assertEquals(listOf("Synthetische Antwort"), speech.spokenTextList)
        assertTrue(manager.isSpeaking.value)
        shadowOf(Looper.getMainLooper()).idle()
        runCurrent()
        assertTrue(retry.isCompleted)
        assertFalse(manager.isSpeaking.value)
        assertEquals(listOf("before", "after", "before", "after"), callbacks)
        val retryFocus = checkNotNull(audio.lastAudioFocusRequest.audioFocusRequest)
        assertSame(retryFocus, audio.lastAbandonedAudioFocusRequest)
      }
    }

  @Test
  fun localPlaybackReleasesItsAudioFocusForEveryTerminalOutcome() =
    runTest {
      for (outcome in listOf("completed", "failed", "focus-lost", "cancelled")) {
        withStartedLocalPlayback { manager, playback, player ->
          val audio = shadowOf(RuntimeEnvironment.getApplication().getSystemService(AudioManager::class.java))
          val focus = checkNotNull(audio.lastAudioFocusRequest.audioFocusRequest)
          when (outcome) {
            "completed" -> player.finished.complete(Unit)
            "failed" -> player.finished.completeExceptionally(IllegalStateException("speaker failed"))
            "focus-lost" -> audio.lastAudioFocusRequest.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS)
            "cancelled" -> manager.stopTts()
          }
          runCurrent()
          assertTrue("Playback must finish after $outcome", playback.isCompleted)
          assertFalse(manager.isSpeaking.value)
          assertSame("Focus must return after $outcome", focus, audio.lastAbandonedAudioFocusRequest)
        }
      }
    }

  @Test
  fun cancelledPlaybackCompletionKeepsReplacementSpeaking() =
    runTest {
      val audio = shadowOf(RuntimeEnvironment.getApplication().getSystemService(AudioManager::class.java))
      val synthesizer = FakeTalkSpeechSynthesizer()
      completeRemoteSynthesis(synthesizer)
      val player = FakeTalkAudioPlayer()
      val managerJob = SupervisorJob()
      var callbackDepth = 0
      val manager =
        createManager(
          talkSpeakClient = synthesizer,
          talkAudioPlayer = player,
          scope = CoroutineScope(coroutineContext + managerJob),
          onBeforeSpeak = { callbackDepth += 1 },
          onAfterSpeak = { callbackDepth -= 1 },
        )
      withMain {
        val first = launch { manager.speakAssistantReply("First reply") }
        var replacement: Job? = null
        try {
          runCurrent()
          assertEquals(1, player.playCalls)
          assertEquals(1, callbackDepth)
          assertTrue(manager.isSpeaking.value)
          val firstFocus = checkNotNull(audio.lastAudioFocusRequest)

          // Cancellation queues the old caller's cleanup; the replacement may
          // start before that cleanup runs on another dispatcher.
          val next = launch(start = CoroutineStart.UNDISPATCHED) { manager.speakAssistantReply("Replacement reply") }
          replacement = next
          assertEquals(2, player.playCalls)
          assertEquals(2, callbackDepth)
          assertTrue(first.isCancelled)
          assertFalse(first.isCompleted)
          assertTrue(manager.isSpeaking.value)
          val replacementFocus = checkNotNull(audio.lastAudioFocusRequest.audioFocusRequest)
          firstFocus.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS)

          runCurrent()
          assertTrue(first.isCompleted)
          assertTrue(next.isActive)
          assertFalse(player.finished.isCompleted)
          assertEquals(1, callbackDepth)
          assertTrue("The replacement is still playing after the cancelled caller finishes", manager.isSpeaking.value)

          player.finished.complete(Unit)
          next.join()
          assertFalse(manager.isSpeaking.value)
          assertEquals(0, callbackDepth)
          assertSame(replacementFocus, audio.lastAbandonedAudioFocusRequest)
        } finally {
          manager.stopAllCapture()
          first.cancelAndJoin()
          replacement?.cancelAndJoin()
          managerJob.cancelAndJoin()
          runCurrent()
          shadowOf(Looper.getMainLooper()).idle()
          runCurrent()
        }
      }
    }

  @Test
  fun localPreparationKeepsRealtimePlaybackSpeaking() =
    runBlocking {
      withStartedTalk { proof ->
        val track = startRealtimeAudio(proof)
        val local = proof.scope.launch { proof.manager.speakAssistantReply("Local reply") }
        proof.scheduler.runCurrent()

        assertTrue(proof.synthesizer.requested.isCompleted)
        assertFalse(proof.synthesizer.result.isCompleted)
        assertTrue(local.isActive)
        assertEquals(1, proof.callbackDepth())
        assertEquals(AudioTrack.PLAYSTATE_PLAYING, track.playState)
        assertTrue("Preparing a local reply must not hide realtime playback", proof.manager.isSpeaking.value)
      }
    }

  @Test
  fun localCompletionKeepsRealtimePlaybackSpeaking() =
    runBlocking {
      withStartedTalk { proof ->
        completeRemoteSynthesis(proof.synthesizer)
        val local = proof.scope.launch { proof.manager.speakAssistantReply("Local reply") }
        proof.scheduler.runCurrent()
        assertEquals(1, proof.player.playCalls)
        val track = startRealtimeAudio(proof)

        proof.player.finished.complete(Unit)
        proof.scheduler.runCurrent()

        assertTrue(local.isCompleted)
        assertEquals(0, proof.callbackDepth())
        assertEquals(AudioTrack.PLAYSTATE_PLAYING, track.playState)
        assertTrue("Completing a local reply must not hide realtime playback", proof.manager.isSpeaking.value)
      }
    }

  @Test
  fun realtimeClearKeepsLocalPlaybackSpeaking() = assertRealtimeEndKeepsLocalPlaybackSpeaking(clear = true)

  @Test
  @Config(shadows = [PlayoutAudioTrack::class])
  fun realtimeIdleKeepsLocalPlaybackSpeaking() = assertRealtimeEndKeepsLocalPlaybackSpeaking(clear = false)

  private fun assertRealtimeEndKeepsLocalPlaybackSpeaking(clear: Boolean) =
    runBlocking {
      withStartedTalk { proof ->
        val track = startRealtimeAudio(proof)
        completeRemoteSynthesis(proof.synthesizer)
        val local = proof.scope.launch { proof.manager.speakAssistantReply("Local reply") }
        proof.scheduler.runCurrent()
        assertEquals(1, proof.player.playCalls)
        assertTrue(proof.manager.isSpeaking.value)
        val localStops = proof.player.stopCalls

        finishRealtimeAudio(proof, track, clear)

        assertTrue(local.isActive)
        assertFalse(proof.player.finished.isCompleted)
        assertEquals(localStops, proof.player.stopCalls)
        assertEquals(1, proof.callbackDepth())
        assertTrue("Ending realtime output must not hide the local reply", proof.manager.isSpeaking.value)
        proof.player.finished.complete(Unit)
        proof.scheduler.runCurrent()
        assertTrue(local.isCompleted)
        assertFalse(proof.manager.isSpeaking.value)
      }
    }

  private fun finishRealtimeAudio(
    proof: RealtimePlaybackProof,
    track: AudioTrack,
    clear: Boolean,
  ) {
    if (clear) {
      proof.manager.handleGatewayEvent(
        "talk.event",
        """{"relaySessionId":"playback-relay","type":"clear","talkEvent":{"turnId":"realtime-turn"}}""",
      )
      proof.scheduler.runCurrent()
      assertEquals(AudioTrack.STATE_UNINITIALIZED, track.state)
    } else {
      // The stock shadow accounts written frames immediately. Advance both
      // Android's playback clock and the coroutine idle poll beyond the PCM.
      val frames = proof.writes.sumOf { it.second.size } / 2
      assertEquals(frames, track.playbackHeadPosition)
      ShadowSystemClock.advanceBy(Duration.ofMillis(frames * 1_000L / 24_000 + 20))
      proof.scheduler.advanceTimeBy(20)
    }
    proof.scheduler.runCurrent()
  }

  private fun startRealtimeAudio(proof: RealtimePlaybackProof): AudioTrack {
    val pcm = ByteArray(4_800) { if (it % 2 == 0) 0x20 else 0x01 }
    val priorWrites = proof.writes.size
    proof.manager.handleGatewayEvent(
      "talk.event",
      """{"relaySessionId":"playback-relay","type":"audio","talkEvent":{"turnId":"realtime-turn"},"audioBase64":"${Base64.encodeToString(pcm, Base64.NO_WRAP)}"}""",
    )
    proof.scheduler.runCurrent()
    assertEquals(priorWrites + 1, proof.writes.size)
    val (track, written, format) = proof.writes.last()
    assertArrayEquals(pcm, written)
    assertEquals(24_000, format.sampleRate)
    assertEquals(AudioFormat.ENCODING_PCM_16BIT, format.encoding)
    assertEquals(AudioTrack.PLAYSTATE_PLAYING, track.playState)
    assertTrue(proof.manager.isSpeaking.value)
    return track
  }

  @Test
  @Config(shadows = [DeadRealtimeAudioTrack::class])
  fun realtimeDeviceFailureStopsTheRelayWithVisibleFailure() =
    runBlocking {
      withStartedTalk { proof ->
        val pcm = ByteArray(100)
        proof.manager.handleGatewayEvent(
          "talk.event",
          """{"relaySessionId":"playback-relay","type":"audio","talkEvent":{"turnId":"failed-turn"},"audioBase64":"${Base64.encodeToString(pcm, Base64.NO_WRAP)}"}""",
        )
        proof.scheduler.runCurrent()
        assertFalse("A failed output device must not leave Talk silently enabled", proof.manager.isEnabled.value)
        assertTrue(
          proof.manager.statusText.value
            .contains("audio playback device error"),
        )
        val notice = proof.manager.failureNotice.value
        assertEquals(proof.manager.statusText.value, notice?.text)
        assertFalse(proof.manager.isSpeaking.value)
      }
    }

  @Test
  @Config(shadows = [DeadRealtimeAudioTrack::class])
  fun relayFailureDetachesAcceptedConsultWhileExplicitStopAbortsIt() =
    runBlocking {
      for ((advertised, trigger, disposition) in listOf(
        Triple(true, "failure", "detach"),
        Triple(true, "stop", "abort"),
        Triple(true, "app stop", "detach"),
        Triple(true, "start failure", "detach"),
        Triple(false, "failure", null),
      )) {
        val closed = CompletableDeferred<JsonObject>()
        val capabilities = if (advertised) ""","capabilities":["talk-session-close-disposition"]""" else ""
        val hello = """{"features":{"methods":["talk.voice.get","talk.voice.set","talk.voice.complete"]$capabilities},"snapshot":{"sessionDefaults":{"mainSessionKey":"main"}}}"""
        withStartedTalk(
          responseForRequest = { request, _ ->
            hello.takeIf { request["method"]?.jsonPrimitive?.content == "connect" }
          },
          interceptRequest = { request, _ ->
            if (request["method"]?.jsonPrimitive?.content == "talk.session.close") closed.complete(request.getValue("params").jsonObject)
            false
          },
        ) { proof ->
          when (trigger) {
            "failure" -> {
              proof.manager.handleGatewayEvent(
                "talk.event",
                """{"relaySessionId":"playback-relay","type":"audio","talkEvent":{"turnId":"failed-turn"},"audioBase64":"${Base64.encodeToString(ByteArray(100), Base64.NO_WRAP)}"}""",
              )
            }

            "stop" -> {
              proof.manager.setEnabled(false)
            }

            "start failure" -> {
              proof.manager.stopAllCapture(failure = verbatimText("Start failed"))
            }

            else -> {
              proof.manager.stopAllCapture()
            }
          }
          proof.scheduler.runCurrent()
          val close = withContext(Dispatchers.Default) { withTimeout(5_000) { closed.await() } }
          assertFalse(proof.manager.isEnabled.value)
          assertEquals("playback-relay", close.getValue("sessionId").jsonPrimitive.content)
          assertEquals("$trigger with advertised=$advertised", disposition, close["disposition"]?.jsonPrimitive?.content)
        }
      }
    }

  @Test
  fun retiredPttRestartCannotReopenRecognition() {
    val manager = createManager()
    val recognizer = SpeechRecognizer.createSpeechRecognizer(RuntimeEnvironment.getApplication())
    setPrivateField(manager, "recognizer", recognizer)
    setPrivateField(manager, "activePttCaptureId", "replacement-capture")
    val start =
      manager.javaClass
        .getDeclaredMethod(
          "startPushToTalkRecognition",
          String::class.java,
          PushToTalkRecognitionCandidate::class.java,
        ).also { it.isAccessible = true }
    try {
      start.invoke(manager, "retired-capture", PushToTalkRecognitionCandidate.SilenceSegmented)
      assertNull("A stale restart must not reacquire native recognition", shadowOf(recognizer).lastRecognizerIntent)
      assertFalse(manager.isListening.value)
    } finally {
      manager.stopAllCapture()
    }
  }

  @Test
  fun rawPttCloseWaitsForInFlightDeviceCleanup() =
    runBlocking {
      val releaseEntered = CountDownLatch(1)
      val finishRelease = CountDownLatch(1)
      val recorder =
        object : AudioRecord(
          MediaRecorder.AudioSource.VOICE_RECOGNITION,
          16_000,
          AudioFormat.CHANNEL_IN_MONO,
          AudioFormat.ENCODING_PCM_16BIT,
          16_000,
        ) {
          override fun release() {
            releaseEntered.countDown()
            check(finishRelease.await(10, TimeUnit.SECONDS))
            super.release()
          }
        }
      val pipe = ParcelFileDescriptor.createPipe()
      val source = SpeechRecognitionAudioSource(pipe[0], ParcelFileDescriptor.AutoCloseOutputStream(pipe[1]), recorder)
      val finishing = async(Dispatchers.Default) { source.finishFromPump() }
      val closeStarted = CompletableDeferred<Unit>()
      var closing: kotlinx.coroutines.Deferred<*>? = null
      try {
        assertTrue(releaseEntered.await(5, TimeUnit.SECONDS))
        closing =
          async(Dispatchers.Default) {
            closeStarted.complete(Unit)
            source.close()
          }
        closeStarted.await()
        assertNull(
          "close must wait for the cleanup that owns the recorder",
          withTimeoutOrNull(250) {
            closing.await()
            true
          },
        )
      } finally {
        finishRelease.countDown()
        finishing.await()
        closing?.await() ?: source.close()
      }
      assertEquals(AudioRecord.STATE_UNINITIALIZED, recorder.state)
    }

  @Test
  fun destroyedContinuousRecognizerCannotFailItsReplacement() =
    runTest {
      val manager = createManager(scope = this)
      val app = RuntimeEnvironment.getApplication()
      val retired = SpeechRecognizer.createSpeechRecognizer(app)
      setPrivateField(manager, "recognizer", retired)
      val retiredListener = recognitionListener(manager, null)
      manager.stopAllCapture()
      val replacement = SpeechRecognizer.createSpeechRecognizer(app)
      setPrivateField(manager, "recognizer", replacement)
      setPrivateField(manager, "stopRequested", false)
      setMutableStateFlow(manager, "_isEnabled", true)
      setMutableStateFlow(manager, "_isListening", true)
      val status = manager.statusText.value
      try {
        retiredListener.onError(SpeechRecognizer.ERROR_AUDIO)
        assertTrue("A late native callback must not stop the replacement listener", manager.isListening.value)
        assertEquals(status, manager.statusText.value)
      } finally {
        manager.stopAllCapture()
      }
    }

  @Test
  fun manualMicWaitsForRealtimeDeviceAndCaptureRetirement() =
    runBlocking {
      withNodeOwningRealtimePlayback { runtime, proof ->
        val track = startRealtimeAudio(proof)
        runtime.setMicEnabled(true)
        assertFalse("Manual mic cannot overlap the old Talk device", runtime.micEnabled.value)
        proof.scheduler.runCurrent()
        assertEquals(AudioTrack.STATE_UNINITIALIZED, track.state)
        assertFalse("Capture cancellation must also finish before the handoff", runtime.micEnabled.value)
        proof.drainCancelledCapture()
        withTimeout(5_000) {
          while (!runtime.micEnabled.value) {
            proof.scheduler.runCurrent()
            withContext(Dispatchers.Default) { delay(10) }
          }
        }
        assertEquals(VoiceCaptureMode.ManualMic, runtime.voiceCaptureMode.value)
      }
    }

  @Test
  fun sameTalkModeReassertionStopsManualMicCapture() =
    runBlocking {
      withNodeOwningRealtimePlayback { runtime, proof ->
        val mic = (readPrivateField(runtime, "micCapture\$delegate") as Lazy<*>).value as MicCaptureManager
        mic.setMicEnabled(true)
        assertTrue(runtime.micEnabled.value)
        runtime.setTalkModeEnabled(true)
        assertFalse(runtime.micEnabled.value)
        proof.drainCancelledCapture()
        withTimeout(5_000) {
          while (!proof.manager.isEnabled.value) {
            proof.scheduler.runCurrent()
            withContext(Dispatchers.Default) { delay(10) }
          }
        }
        assertEquals(VoiceCaptureMode.TalkMode, runtime.voiceCaptureMode.value)
        assertTrue(proof.manager.isEnabled.value)
      }
    }

  @Test
  fun repeatedStopKeepsOtherMicOwnersBlockedUntilRealtimeCleanupFinishes() =
    runBlocking {
      withNodeOwningRealtimePlayback { runtime, proof ->
        val track = startRealtimeAudio(proof)
        runtime.setTalkModeEnabled(false)
        runtime.setTalkModeEnabled(false)
        assertFalse(runtime.tryAcquireVoiceNoteMic())
        assertFalse(runtime.tryAcquireDictationMic())
        assertFalse(runtime.setCameraAudioCaptureActive(true))
        proof.scheduler.runCurrent()
        assertEquals(AudioTrack.STATE_UNINITIALIZED, track.state)
        assertFalse(runtime.tryAcquireVoiceNoteMic())
        proof.drainCancelledCapture()
        withTimeout(5_000) {
          while (!runtime.tryAcquireVoiceNoteMic()) {
            proof.scheduler.runCurrent()
            withContext(Dispatchers.Default) { delay(10) }
          }
        }
        runtime.releaseVoiceNoteMic()
        assertTrue(runtime.tryAcquireDictationMic())
        runtime.releaseDictationMic()
        assertTrue(runtime.setCameraAudioCaptureActive(true))
        runtime.setCameraAudioCaptureActive(false)
      }
    }

  @Test
  fun voiceModeChangeAndEndTalkDetachAcceptedConsult() =
    runBlocking {
      for (trigger in listOf("mode change", "end talk")) {
        val closed = CompletableDeferred<JsonObject>()
        withNodeOwningRealtimePlayback(
          workDispatcher = Dispatchers.Unconfined,
          interceptRequest = { request, _ ->
            if (request["method"]?.jsonPrimitive?.content == "talk.session.close") closed.complete(request.getValue("params").jsonObject)
            false
          },
        ) { runtime, proof ->
          if (trigger == "end talk") runtime.setTalkModeEnabled(false) else runtime.setMicEnabled(true)
          assertFalse(proof.manager.isEnabled.value)
          proof.scheduler.runCurrent()
          val close = withContext(Dispatchers.Default) { withTimeout(5_000) { closed.await() } }
          assertEquals("playback-relay", close.getValue("sessionId").jsonPrimitive.content)
          assertEquals("$trigger preserves accepted work", "detach", close["disposition"]?.jsonPrimitive?.content)
        }
      }
    }

  private suspend fun withNodeOwningRealtimePlayback(
    workDispatcher: CoroutineDispatcher? = null,
    interceptRequest: (JsonObject, WebSocket) -> Boolean = { _, _ -> false },
    block: suspend (NodeRuntime, RealtimePlaybackProof) -> Unit,
  ) {
    val app = RuntimeEnvironment.getApplication()
    val prefs = SecurePrefs(app, app.getSharedPreferences("node-playback-${System.nanoTime()}", 0))
    val runtime = NodeRuntime(app, prefs, mode = NodeRuntimeMode.ScreenshotFixture)
    try {
      ((readPrivateField(runtime, "micCapture\$delegate") as Lazy<*>).value as MicCaptureManager).onGatewayConnectionChanged(false)
      withStartedTalk(workDispatcher = workDispatcher, interceptRequest = interceptRequest) { proof ->
        setPrivateField(runtime, "talkMode\$delegate", lazyOf(proof.manager))
        setMutableStateFlow(runtime, "_voiceCaptureMode", VoiceCaptureMode.TalkMode)
        setMutableStateFlow(runtime, "externalAudioCaptureActive", true)
        block(runtime, proof)
      }
    } finally {
      closeNodeRuntimeTestFixture(runtime)
    }
  }

  @Test
  fun relayFailureRetainsTheCaptureOwnerFromAdmissionDuringNewPttPreparation() =
    runBlocking {
      var captureEpoch = 1
      var stoppedReplacement = false
      withStartedTalk(captureRelayStopNotification = {
        val admittedEpoch = captureEpoch

        fun(isCurrent: () -> Boolean) {
          if (admittedEpoch == captureEpoch && isCurrent()) stoppedReplacement = true
        }
      }) { proof ->
        // PTT preparation claims the outer owner before it enters the Talk manager.
        captureEpoch++
        proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"close","reason":"error"}""")
        assertFalse(proof.manager.isEnabled.value)
        assertFalse(stoppedReplacement)
      }
    }

  @Test
  fun finalAssistantTextRestoresIdleWithoutConsumingLaterAudio() =
    runBlocking {
      for ((playbackEnabled, responseStarted) in listOf(false, true).flatMap { playback -> listOf(playback to false, playback to true) }) {
        withStartedTalk { proof ->
          proof.manager.setPlaybackEnabled(playbackEnabled)
          proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"transcript","role":"user","text":"Question","final":true}""")
          if (responseStarted) proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"responseStarted","turnId":"realtime-turn"}""")
          assertEquals(responseStarted, proof.manager.awaitingAgent.value)
          proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"transcript","role":"assistant","text":"Answer","final":true,"talkEvent":{"turnId":"realtime-turn"}}""")
          proof.scheduler.runCurrent()
          assertEquals(
            "Answer",
            proof.manager.conversation.value
              .last()
              .text,
          )
          assertFalse("Final text with no pending playback must leave Thinking", proof.manager.awaitingAgent.value)
          assertEquals("Listening", proof.manager.statusText.value)
          if (playbackEnabled) {
            // Google can finish output transcription before a later audio part arrives.
            startRealtimeAudio(proof)
            assertEquals("Speaking…", proof.manager.statusText.value)
          }
        }
      }
    }

  @Test
  @Config(shadows = [PlayoutAudioTrack::class])
  fun finalAssistantTextWaitsForQueuedAudioPresentation() =
    runBlocking {
      PlayoutAudioTrack.reset()
      PlayoutAudioTrack.presentedFrames = 0
      PlayoutAudioTrack.timestampFrames = 0
      val acknowledged = CompletableDeferred<Unit>()
      try {
        withStartedTalk(responseForRequest = { request, _ ->
          if (request.getValue("method").jsonPrimitive.content == "talk.session.acknowledgeMark") acknowledged.complete(Unit)
          null
        }) { proof ->
          proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"transcript","role":"user","text":"Question","final":true}""")
          proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"responseStarted","turnId":"realtime-turn"}""")
          val pcm = ByteArray(4_800)
          proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"audio","talkEvent":{"turnId":"realtime-turn"},"audioBase64":"${Base64.encodeToString(pcm, Base64.NO_WRAP)}"}""")
          proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"mark","markName":"last-chunk"}""")
          proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"transcript","role":"assistant","text":"Answer","final":true,"talkEvent":{"turnId":"realtime-turn"}}""")
          assertTrue("Queued audio must be observed before changing response status", proof.manager.awaitingAgent.value)
          proof.scheduler.runCurrent()
          assertTrue(proof.manager.isSpeaking.value)
          assertEquals("Speaking…", proof.manager.statusText.value)
          assertFalse("Final text cannot acknowledge unpresented audio", acknowledged.isCompleted)
          PlayoutAudioTrack.presentedFrames = pcm.size / 2
          PlayoutAudioTrack.timestampFrames = pcm.size / 2L
          proof.scheduler.advanceTimeBy(20)
          proof.scheduler.runCurrent()
          withTimeout(5_000) { acknowledged.await() }
          assertFalse(proof.manager.isSpeaking.value)
          assertFalse(proof.manager.awaitingAgent.value)
          assertEquals("Listening", proof.manager.statusText.value)
        }
      } finally {
        PlayoutAudioTrack.reset()
      }
    }

  @Test
  @Config(shadows = [PlayoutAudioTrack::class])
  fun providerClearStopsPreviousAudioAfterNextResponseStarts() =
    runBlocking {
      PlayoutAudioTrack.reset()
      try {
        withStartedTalk { proof ->
          proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"transcript","role":"user","text":"First question","final":true,"talkEvent":{"turnId":"realtime-turn"}}""")
          val track = startRealtimeAudio(proof)
          proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"transcript","role":"assistant","text":"First answer","final":true,"talkEvent":{"turnId":"realtime-turn"}}""")
          proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"transcript","role":"user","text":"Second question","final":true,"talkEvent":{"turnId":"next-turn"}}""")
          proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"responseStarted","turnId":"next-turn"}""")
          proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"transcript","role":"assistant","text":"Second answer","final":false,"talkEvent":{"turnId":"next-turn"}}""")
          proof.scheduler.runCurrent()
          assertTrue(proof.manager.isSpeaking.value)
          assertTrue(proof.manager.awaitingAgent.value)

          proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"clear","talkEvent":{"type":"output.audio.done","turnId":"realtime-turn","final":true}}""")
          proof.scheduler.runCurrent()

          assertEquals("A newer transcript cannot prevent clearing queued playback", AudioTrack.STATE_UNINITIALIZED, track.state)
          assertFalse(proof.manager.isSpeaking.value)
          assertTrue("Clearing old audio cannot finish the next response", proof.manager.awaitingAgent.value)
          assertEquals("Thinking…", proof.manager.statusText.value)
          assertEquals(
            listOf("First question", "First answer", "Second question", "Second answer"),
            proof.manager.conversation.value
              .map { it.text },
          )
        }
      } finally {
        PlayoutAudioTrack.reset()
      }
    }

  @Test
  @Config(shadows = [PlayoutAudioTrack::class])
  fun queuedFinalTextCannotFinishNewerUserThinking() = assertOldOutputPreservesNewerUserThinking(withAudio = false)

  @Test
  @Config(shadows = [PlayoutAudioTrack::class])
  fun presentedOldAudioCannotFinishNewerUserThinking() = assertOldOutputPreservesNewerUserThinking(withAudio = true)

  @Test
  @Config(shadows = [PlayoutAudioTrack::class])
  fun continuingOldOutputCannotFinishNewerUserThinking() {
    for (lateEvent in listOf("audio", "final-text")) {
      for (playback in listOf("playing", "drained", "cleared")) {
        assertOldOutputPreservesNewerUserThinking(withAudio = true, lateEvent = lateEvent, drainedBeforeInput = playback == "drained", clearBeforeInput = playback == "cleared")
      }
    }
  }

  @Test
  @Config(shadows = [PlayoutAudioTrack::class])
  fun responseLifecycleOwnsStatusAcrossContinuationAndLateInput() =
    runBlocking {
      for (drainedBeforeInput in listOf(false, true)) {
        PlayoutAudioTrack.reset()
        try {
          withStartedTalk { proof ->
            proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"transcript","role":"user","text":"First question","final":true}""")
            proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"responseStarted","turnId":"realtime-turn"}""")
            startRealtimeAudio(proof)
            proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"audioDone","talkEvent":{"type":"turn.ended","turnId":"realtime-turn","final":true}}""")
            PlayoutAudioTrack.timestampFrames = 2_400L
            proof.scheduler.advanceTimeBy(20)
            proof.scheduler.runCurrent()
            assertEquals("Listening", proof.manager.statusText.value)

            val continuationStart = """{"relaySessionId":"playback-relay","type":"responseStarted","turnId":"continuation-turn"}"""
            proof.manager.realtimeEvent(continuationStart)
            assertTrue("A continuation is admitted work without a new user transcript", proof.manager.awaitingAgent.value)
            proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"audio","audioBase64":"${Base64.encodeToString(ByteArray(4_800), Base64.NO_WRAP)}","talkEvent":{"turnId":"continuation-turn"}}""")
            proof.scheduler.runCurrent()
            assertTrue(proof.manager.isSpeaking.value)
            proof.manager.realtimeEvent(continuationStart)
            assertEquals("A duplicate response start cannot reset playback", "Speaking…", proof.manager.statusText.value)
            assertFalse(proof.manager.awaitingAgent.value)
            if (drainedBeforeInput) {
              PlayoutAudioTrack.timestampFrames = 4_800L
              proof.scheduler.advanceTimeBy(20)
              proof.scheduler.runCurrent()
              assertFalse(proof.manager.isSpeaking.value)
            }
            proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"transcript","role":"user","text":"Next question","final":true,"talkEvent":{"turnId":"continuation-turn"}}""")
            assertEquals(
              "Next question",
              proof.manager.conversation.value
                .last()
                .text,
            )
            assertFalse("Late input does not identify what the continuation answered", proof.manager.awaitingAgent.value)
            assertEquals(if (drainedBeforeInput) "Listening" else "Speaking…", proof.manager.statusText.value)

            proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"responseStarted","turnId":"next-turn"}""")
            assertTrue(proof.manager.awaitingAgent.value)
            proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"audioDone","talkEvent":{"type":"turn.ended","turnId":"continuation-turn","final":true}}""")
            proof.scheduler.runCurrent()
            assertEquals(!drainedBeforeInput, proof.manager.isSpeaking.value)
            assertTrue("A stale terminal cannot finish newer work", proof.manager.awaitingAgent.value)
            assertEquals("Thinking…", proof.manager.statusText.value)
            proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"audioDone","talkEvent":{"type":"turn.ended","turnId":"next-turn","final":true}}""")
            proof.scheduler.runCurrent()
            assertEquals(!drainedBeforeInput, proof.manager.isSpeaking.value)
            assertFalse("An empty matching terminal must finish its response while earlier audio remains buffered", proof.manager.awaitingAgent.value)
            assertEquals(if (drainedBeforeInput) "Listening" else "Speaking…", proof.manager.statusText.value)
            PlayoutAudioTrack.timestampFrames = 4_800L
            proof.scheduler.advanceTimeBy(20)
            proof.scheduler.runCurrent()
            assertFalse(proof.manager.isSpeaking.value)
            assertEquals("Listening", proof.manager.statusText.value)
          }
        } finally {
          PlayoutAudioTrack.reset()
        }
      }
    }

  @Test
  @Config(shadows = [PlayoutAudioTrack::class])
  fun consultWorkCannotBeFinishedByEarlierPlayback() =
    runBlocking {
      PlayoutAudioTrack.reset()
      try {
        withStartedTalk(responseForRequest = { request, _ ->
          if (request.getValue("method").jsonPrimitive.content == "talk.client.toolCall") """{"runId":"working-run"}""" else null
        }) { proof ->
          startRealtimeAudio(proof)
          proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"toolCall","callId":"next-consult","name":"openclaw_agent_consult","args":{"question":"Next question"}}""")
          withTimeout(5_000) {
            while (!proof.manager.awaitingAgent.value) {
              proof.scheduler.runCurrent()
              withContext(Dispatchers.Default) { delay(10) }
            }
          }
          PlayoutAudioTrack.timestampFrames = 2_400L
          proof.scheduler.advanceTimeBy(20)
          proof.scheduler.runCurrent()
          assertFalse(proof.manager.isSpeaking.value)
          assertTrue("Earlier playback cannot finish an admitted consult", proof.manager.awaitingAgent.value)
          assertEquals("Thinking…", proof.manager.statusText.value)
          startRealtimeAudio(proof)
          assertFalse("Newly admitted audio can advance the current work phase", proof.manager.awaitingAgent.value)
          assertEquals("Speaking…", proof.manager.statusText.value)
        }
      } finally {
        PlayoutAudioTrack.reset()
      }
    }

  @Test
  @Config(shadows = [PlayoutAudioTrack::class])
  fun lateFinalUserTranscriptKeepsTheAnsweredUtteranceStatus() =
    runBlocking {
      val cases =
        listOf("consult-audio", "stopped-audio", "cleared-audio", "active-audio", "drained-audio", "local-replay")
          .flatMap { mode -> listOf(Triple(mode, true, false), Triple(mode, false, false)) } +
          listOf(Triple("active-audio", false, true), Triple("drained-audio", false, true))
      for ((mode, earlyPartial, completedPreviousTurn) in cases) {
        PlayoutAudioTrack.reset()
        try {
          withStartedTalk(responseForRequest = { request, _ ->
            if (request.getValue("method").jsonPrimitive.content == "talk.client.toolCall") """{"runId":"consult-run"}""" else null
          }) { proof ->
            val encodedAudio = Base64.encodeToString(ByteArray(4_800), Base64.NO_WRAP)
            if (completedPreviousTurn) {
              proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"transcript","role":"user","text":"Previous question","final":true,"talkEvent":{"turnId":"previous-turn"}}""")
              proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"audio","audioBase64":"$encodedAudio","talkEvent":{"turnId":"previous-turn"}}""")
              proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"transcript","role":"assistant","text":"Previous answer","final":true,"talkEvent":{"turnId":"previous-turn"}}""")
              proof.scheduler.runCurrent()
              assertTrue(proof.manager.isSpeaking.value)
              PlayoutAudioTrack.timestampFrames = 2_400L
              proof.scheduler.advanceTimeBy(20)
              proof.scheduler.runCurrent()
              assertFalse(proof.manager.isSpeaking.value)
              assertEquals("Listening", proof.manager.statusText.value)
            }
            val completedFrames = if (completedPreviousTurn) 4_800L else 2_400L
            if (earlyPartial) {
              proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"transcript","role":"user","text":"Can you tack","final":false,"talkEvent":{"turnId":"active-turn"}}""")
            }
            val partialUserId =
              proof.manager.conversation.value
                .lastOrNull { it.role == VoiceConversationRole.User }
                ?.id
            if (mode == "consult-audio") {
              proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"toolCall","callId":"consult-call","name":"openclaw_agent_consult","args":{"question":"Synthetic question"}}""")
              withTimeout(5_000) {
                while (!proof.manager.awaitingAgent.value) {
                  proof.scheduler.runCurrent()
                  withContext(Dispatchers.Default) { delay(10) }
                }
              }
            }
            val audio = """{"relaySessionId":"playback-relay","type":"audio","audioBase64":"$encodedAudio","talkEvent":{"turnId":"active-turn"}}"""
            if (mode == "local-replay") {
              proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"transcript","role":"assistant","text":"Checking","final":true}""")
            } else {
              proof.manager.realtimeEvent(audio)
            }
            proof.scheduler.runCurrent()
            assertEquals(mode != "local-replay", proof.manager.isSpeaking.value)
            if (mode == "stopped-audio") {
              proof.manager.stopTts()
              proof.scheduler.runCurrent()
              assertFalse(proof.manager.isSpeaking.value)
            }
            if (mode == "cleared-audio") {
              proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"clear","talkEvent":{"turnId":"active-turn"}}""")
              proof.scheduler.runCurrent()
              assertFalse(proof.manager.isSpeaking.value)
            }
            if (mode == "drained-audio") {
              PlayoutAudioTrack.timestampFrames = completedFrames
              proof.scheduler.advanceTimeBy(20)
              proof.scheduler.runCurrent()
              assertFalse(proof.manager.isSpeaking.value)
            }
            proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"transcript","role":"user","text":"Can you check?","final":true,"talkEvent":{"turnId":"active-turn"}}""")
            val userEntry =
              proof.manager.conversation.value
                .last { it.role == VoiceConversationRole.User }
            if (earlyPartial) assertEquals(partialUserId, userEntry.id)
            val userId = userEntry.id
            assertEquals("Can you check?", userEntry.text)
            val awaitingAfterUserTranscript = proof.manager.awaitingAgent.value
            proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"transcript","role":"assistant","text":"Checking","final":true,"talkEvent":{"turnId":"active-turn"}}""")
            PlayoutAudioTrack.timestampFrames = completedFrames
            proof.scheduler.advanceTimeBy(20)
            proof.scheduler.runCurrent()
            assertFalse(proof.manager.isSpeaking.value)
            assertEquals(
              "Finalizing an answered utterance cannot restart Thinking or outlive playback ($mode, earlyPartial=$earlyPartial, completedPreviousTurn=$completedPreviousTurn)",
              false to "Listening",
              awaitingAfterUserTranscript to proof.manager.statusText.value,
            )
            proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"transcript","role":"user","text":"Second question","final":false,"talkEvent":{"turnId":"active-turn"}}""")
            if (mode != "local-replay") {
              proof.manager.realtimeEvent(audio)
              proof.scheduler.runCurrent()
              assertEquals("A partial transcript does not replace the physical playback phase", if (mode == "stopped-audio") "Listening" else "Speaking…", proof.manager.statusText.value)
            }
            proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"transcript","role":"user","text":"Second question","final":true,"talkEvent":{"turnId":"active-turn"}}""")
            assertFalse("Even a distinct transcript does not prove new work was admitted", proof.manager.awaitingAgent.value)
            assertTrue(
              userId !=
                proof.manager.conversation.value
                  .last()
                  .id,
            )
            proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"inputAudio","byteLength":960}""")
            proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"responseStarted","turnId":"next-turn"}""")
            assertTrue("An admitted response owns the waiting status", proof.manager.awaitingAgent.value)
            PlayoutAudioTrack.timestampFrames = completedFrames + 2_400L
            proof.scheduler.advanceTimeBy(20)
            proof.scheduler.runCurrent()
            assertFalse(proof.manager.isSpeaking.value)
            assertTrue("Earlier audio cannot finish newly admitted work", proof.manager.awaitingAgent.value)
            assertEquals("Thinking…", proof.manager.statusText.value)
          }
        } finally {
          PlayoutAudioTrack.reset()
        }
      }
    }

  private fun assertOldOutputPreservesNewerUserThinking(
    withAudio: Boolean,
    lateEvent: String? = null,
    drainedBeforeInput: Boolean = false,
    clearBeforeInput: Boolean = false,
  ) = runBlocking {
    PlayoutAudioTrack.reset()
    try {
      withStartedTalk { proof ->
        proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"transcript","role":"user","text":"First question","final":true,"talkEvent":{"turnId":"active-turn"}}""")
        proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"responseStarted","turnId":"active-turn"}""")
        if (withAudio) {
          proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"audio","audioBase64":"${Base64.encodeToString(ByteArray(4_800), Base64.NO_WRAP)}","talkEvent":{"turnId":"active-turn"}}""")
          proof.scheduler.runCurrent()
          assertTrue(proof.manager.isSpeaking.value)
        }
        val finalText = """{"relaySessionId":"playback-relay","type":"transcript","role":"assistant","text":"First answer","final":true,"talkEvent":{"turnId":"active-turn"}}"""
        if (lateEvent == null) proof.manager.realtimeEvent(finalText)
        if (drainedBeforeInput) {
          PlayoutAudioTrack.timestampFrames = 2_400L
          proof.scheduler.advanceTimeBy(20)
          proof.scheduler.runCurrent()
          assertFalse(proof.manager.isSpeaking.value)
        }
        if (clearBeforeInput) {
          proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"clear","talkEvent":{"turnId":"active-turn"}}""")
          proof.scheduler.runCurrent()
        }
        // Old output can be queued before the next response starts, even after its input transcript.
        proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"transcript","role":"user","text":"Second question","final":true,"talkEvent":{"turnId":"active-turn"}}""")
        when (lateEvent) {
          "audio" -> proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"audio","audioBase64":"${Base64.encodeToString(ByteArray(4_800), Base64.NO_WRAP)}","talkEvent":{"turnId":"active-turn"}}""")
          "final-text" -> proof.manager.realtimeEvent(finalText)
        }
        proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"responseStarted","turnId":"next-turn"}""")
        proof.scheduler.runCurrent()
        assertTrue("Queued old output cannot claim a newly admitted response", proof.manager.awaitingAgent.value)
        if (withAudio) PlayoutAudioTrack.timestampFrames = if (lateEvent == "audio") 4_800L else 2_400L
        proof.scheduler.advanceTimeBy(20)
        proof.scheduler.runCurrent()
        assertFalse(proof.manager.isSpeaking.value)
        assertTrue("Old output completion cannot finish a newer admitted response", proof.manager.awaitingAgent.value)
        assertEquals("Thinking…", proof.manager.statusText.value)
        if (lateEvent != null) {
          proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"audio","audioBase64":"${Base64.encodeToString(ByteArray(4_800), Base64.NO_WRAP)}","talkEvent":{"turnId":"next-turn"}}""")
          proof.scheduler.runCurrent()
          assertTrue("A new output turn must claim the current request", proof.manager.isSpeaking.value)
          assertFalse(proof.manager.awaitingAgent.value)
        }
      }
    } finally {
      PlayoutAudioTrack.reset()
    }
  }

  @Test
  fun createdRelayRejectedAtAdmissionIsClosed() =
    runBlocking {
      val creates =
        java.util.concurrent.atomic
          .AtomicInteger()
      val pending = CompletableDeferred<Pair<String, WebSocket>>()
      val closed = CompletableDeferred<Unit>()
      withStartedTalk(interceptRequest = { request, socket ->
        val method = request.getValue("method").jsonPrimitive.content
        if (method == "talk.session.close" && request["params"]
            ?.jsonObject
            ?.get("sessionId")
            ?.jsonPrimitive
            ?.content == "unadmitted-relay"
        ) {
          closed.complete(Unit)
        }
        if (method == "talk.session.create" && creates.incrementAndGet() == 2) {
          pending.complete(request.getValue("id").jsonPrimitive.content to socket)
          true
        } else {
          false
        }
      }) { proof ->
        proof.manager.stopAllCapture()
        proof.drainCancelledCapture()
        proof.manager.setEnabled(true)
        val deadline = System.nanoTime() + 5_000_000_000L
        while (!pending.isCompleted) {
          proof.scheduler.runCurrent()
          check(System.nanoTime() < deadline) { "Replacement relay create was not requested" }
          withContext(Dispatchers.Default) { delay(10) }
        }
        val (requestId, socket) = pending.await()
        val pumping =
          java.util.concurrent.atomic
            .AtomicBoolean(true)
        var worker: Thread? = null
        try {
          synchronized(readPrivateField(proof.manager, "realtimeCapturePauseLock")!!) {
            socket.send("""{"type":"res","id":"$requestId","ok":true,"payload":{"relaySessionId":"unadmitted-relay"}}""")
            worker =
              Thread {
                while (pumping.get()) {
                  proof.scheduler.runCurrent()
                  Thread.yield()
                }
              }.also { it.start() }
            val lockDeadline = System.nanoTime() + 5_000_000_000L
            while (worker.state != Thread.State.BLOCKED) {
              check(System.nanoTime() < lockDeadline) { "Create response did not reach locked admission" }
              Thread.yield()
            }
            proof.manager.stopAllCapture()
          }
          assertNotNull("A remotely created but unadmitted relay must be closed", withTimeoutOrNull(5_000) { closed.await() })
          assertFalse(proof.manager.isEnabled.value)
        } finally {
          pumping.set(false)
          worker?.join(5_000)
          assertFalse("Scheduler worker must terminate", worker?.isAlive == true)
        }
      }
    }

  @Test
  fun stoppedPushToTalkAdmissionCannotPauseLaterTalk() =
    runBlocking {
      installSpeechRecognitionService()
      withStartedTalk { proof ->
        var stopped = false
        val stopBeforePause =
          object : ThreadContextElement<Unit>, AbstractCoroutineContextElement(object : CoroutineContext.Key<ThreadContextElement<Unit>> {}) {
            override fun updateThreadContext(context: CoroutineContext) {
              if (!stopped && proof.manager.activePushToTalkCaptureId != null) {
                stopped = true
                proof.manager.stopAllCapture()
              }
            }

            override fun restoreThreadContext(
              context: CoroutineContext,
              oldState: Unit,
            ) = Unit
          }
        val obsolete = proof.scope.async(stopBeforePause) { runCatching { proof.manager.beginPushToTalk(allowNewCapture = true) } }

        suspend fun awaitState(condition: () -> Boolean) {
          val deadline = System.nanoTime() + 5_000_000_000L
          while (!condition()) {
            proof.scheduler.runCurrent()
            check(System.nanoTime() < deadline) { "Timed out waiting for PTT admission boundary" }
            withContext(Dispatchers.Default) { delay(10) }
          }
        }
        awaitState {
          if (stopped) proof.drainCancelledCapture()
          obsolete.isCompleted
        }
        assertTrue("Stop must occur after PTT admission and before its awaited completion", stopped)
        assertTrue(obsolete.await().isFailure)
        proof.manager.setEnabled(true)
        awaitState { readPrivateField(proof.manager, "realtimeSessionId") != null }
        assertTrue("A retired PTT admission cannot leave later Talk paused", proof.manager.isListening.value)
      }
    }

  @Test
  fun retiredPushToTalkCannotEnqueueCancellationAfterPhysicalCleanup() =
    runBlocking {
      installSpeechRecognitionService()
      val cancellations =
        java.util.concurrent.atomic
          .AtomicInteger()
      withStartedTalk(responseForRequest = { request, _ ->
        if (request.getValue("method").jsonPrimitive.content == "talk.session.cancelOutput") {
          cancellations.incrementAndGet()
          """{"ok":true,"status":"idle","turnId":"old-turn"}"""
        } else {
          null
        }
      }) { proof ->
        proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"audio","talkEvent":{"turnId":"old-turn"},"audioBase64":"AAA="}""")
        val obsolete = proof.scope.async { runCatching { proof.manager.beginPushToTalk(allowNewCapture = true) } }
        val admissionDeadline = System.nanoTime() + 5_000_000_000L
        while (proof.manager.activePushToTalkCaptureId == null) {
          proof.scheduler.runCurrent()
          check(System.nanoTime() < admissionDeadline) { "Timed out admitting push-to-talk" }
          withContext(Dispatchers.Default) { delay(10) }
        }
        assertNotNull(proof.manager.activePushToTalkCaptureId)
        assertTrue("PTT must still await its retired physical input", proof.manager.audioRetirement.pending)
        assertEquals(0, cancellations.get())

        proof.manager.stopAllCapture()
        proof.drainCancelledCapture()
        val deadline = System.nanoTime() + 5_000_000_000L
        while (!obsolete.isCompleted) {
          proof.scheduler.runCurrent()
          proof.drainCancelledCapture()
          check(System.nanoTime() < deadline) { "Timed out retiring push-to-talk" }
          withContext(Dispatchers.Default) { delay(10) }
        }
        assertTrue(obsolete.await().isFailure)
        assertEquals("Retired PTT must not send cancellation after physical cleanup", 0, cancellations.get())
      }
    }

  @Test
  fun retiredPushToTalkCancellationCannotStopReplacementRelay() =
    runBlocking {
      installSpeechRecognitionService()
      for (applied in listOf(false, true)) {
        val pending = CompletableDeferred<Pair<String, WebSocket>>()
        withStartedTalk(interceptRequest = { request, socket ->
          if (request.getValue("method").jsonPrimitive.content == "talk.session.cancelOutput") {
            pending.complete(request.getValue("id").jsonPrimitive.content to socket)
            true
          } else {
            false
          }
        }) { proof ->
          suspend fun awaitState(condition: () -> Boolean) {
            val deadline = System.nanoTime() + 5_000_000_000L
            while (!condition()) {
              proof.scheduler.runCurrent()
              check(System.nanoTime() < deadline) { "Timed out waiting for push-to-talk transition" }
              withContext(Dispatchers.Default) { delay(10) }
            }
          }
          proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"audio","talkEvent":{"turnId":"old-turn"},"audioBase64":"AAA="}""")
          val oldStart = proof.scope.async { runCatching { proof.manager.beginPushToTalk(allowNewCapture = true) } }
          proof.scheduler.runCurrent()
          proof.drainCancelledCapture()
          awaitState {
            proof.drainCancelledCapture()
            pending.isCompleted
          }
          proof.manager.stopAllCapture()
          proof.drainCancelledCapture()
          proof.manager.setEnabled(true)
          awaitState { proof.manager.isListening.value }
          val (requestId, socket) = pending.await()
          socket.send(
            if (applied) {
              """{"type":"res","id":"$requestId","ok":true,"payload":{"ok":true,"status":"applied","turnId":"old-turn"}}"""
            } else {
              """{"type":"res","id":"$requestId","ok":false,"error":{"code":"UNAVAILABLE","message":"old cancellation failed"}}"""
            },
          )
          awaitState { oldStart.isCompleted }
          assertTrue("The retired PTT request must reject capture", oldStart.await().isFailure)
          assertTrue("Old cancellation must leave the replacement relay enabled", proof.manager.isEnabled.value)
          assertTrue("Old cancellation must leave the replacement relay listening", proof.manager.isListening.value)
        }
      }
    }

  @Test
  fun providerClearCannotCompletePushToTalkCancellation() =
    runBlocking {
      installSpeechRecognitionService()
      val pending = CompletableDeferred<Pair<String, WebSocket>>()
      val providerClearDrained = mapOf("unkeyed" to CompletableDeferred<Unit>(), "keyed" to CompletableDeferred<Unit>())
      withStartedTalk(interceptRequest = { request, socket ->
        when (request.getValue("method").jsonPrimitive.content) {
          "talk.session.cancelOutput" -> {
            pending.complete(request.getValue("id").jsonPrimitive.content to socket)
            true
          }

          "talk.session.acknowledgeMark" -> {
            request["params"]
              ?.jsonObject
              ?.get("markName")
              ?.jsonPrimitive
              ?.content
              ?.let { providerClearDrained[it]?.complete(Unit) }
            false
          }

          else -> {
            false
          }
        }
      }) { proof ->
        suspend fun awaitState(condition: () -> Boolean) {
          val deadline = System.nanoTime() + 5_000_000_000L
          while (!condition()) {
            proof.scheduler.runCurrent()
            proof.drainCancelledCapture()
            check(System.nanoTime() < deadline) { "Timed out waiting for push-to-talk cancellation boundary" }
            withContext(Dispatchers.Default) { delay(10) }
          }
        }
        proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"audio","talkEvent":{"turnId":"old-turn"},"audioBase64":"AAA="}""")
        val starting = proof.scope.async { runCatching { proof.manager.beginPushToTalk(allowNewCapture = true) } }
        awaitState { pending.isCompleted }
        val clear = readPrivateField(proof.manager, "pendingRealtimeOutputClear") as CompletableDeferred<*>
        val (requestId, socket) = pending.await()
        var replied = false
        try {
          val completedByProviderClear = mutableMapOf<String, Boolean>()
          for ((kind, drained) in providerClearDrained) {
            val talkEvent = if (kind == "keyed") """, "talkEvent":{"type":"output.audio.done","turnId":"old-turn","final":true}""" else ""
            socket.send("""{"type":"event","event":"talk.event","payload":{"relaySessionId":"playback-relay","type":"clear","reason":"barge-in"$talkEvent}}""")
            // A mark after clear observes the real playback queue retiring before its acknowledgement.
            socket.send("""{"type":"event","event":"talk.event","payload":{"relaySessionId":"playback-relay","type":"mark","markName":"$kind"}}""")
            awaitState { drained.isCompleted && !proof.manager.audioRetirement.pending }
            completedByProviderClear[kind] = clear.isCompleted
            assertFalse("PTT must still await the cancellation RPC", starting.isCompleted)
          }

          socket.send("""{"type":"event","event":"talk.event","payload":{"relaySessionId":"playback-relay","type":"clear","talkEvent":{"type":"turn.cancelled","turnId":"old-turn"}}}""")
          socket.send("""{"type":"res","id":"$requestId","ok":true,"payload":{"ok":true,"status":"applied","turnId":"old-turn"}}""")
          replied = true
          awaitState { starting.isCompleted }

          assertEquals(
            "Provider playback clears cannot acknowledge explicit push-to-talk cancellation",
            mapOf("providerClearCompletedCancellation" to mapOf("unkeyed" to false, "keyed" to false), "relaySessionId" to "playback-relay", "pushToTalkStarted" to true),
            mapOf(
              "providerClearCompletedCancellation" to completedByProviderClear,
              "relaySessionId" to readPrivateField(proof.manager, "realtimeSessionId"),
              "pushToTalkStarted" to starting.await().isSuccess,
            ),
          )
        } finally {
          if (!replied) socket.send("""{"type":"res","id":"$requestId","ok":true,"payload":{"ok":true,"status":"idle"}}""")
        }
      }
    }

  @Test
  fun delayedStartFailureCannotStopTheReplacementRelay() =
    runBlocking {
      val creates =
        java.util.concurrent.atomic
          .AtomicInteger()
      val pending = CompletableDeferred<Pair<String, WebSocket>>()
      withStartedTalk(interceptRequest = { request, socket ->
        if (request.getValue("method").jsonPrimitive.content == "talk.session.create" && creates.incrementAndGet() == 2) {
          pending.complete(request.getValue("id").jsonPrimitive.content to socket)
          true
        } else {
          false
        }
      }) { proof ->
        suspend fun awaitState(condition: () -> Boolean) {
          val deadline = System.nanoTime() + 5_000_000_000L
          while (!condition()) {
            proof.scheduler.runCurrent()
            check(System.nanoTime() < deadline) { "Timed out waiting for relay transition" }
            withContext(Dispatchers.Default) { delay(10) }
          }
        }
        proof.manager.stopAllCapture()
        proof.drainCancelledCapture()
        proof.manager.setEnabled(true)
        val work = readPrivateField(proof.manager, "gatewayWorkJob") as Job
        awaitState { pending.isCompleted && work.children.count { it.isActive } == 1 }
        val oldStart = work.children.single { it.isActive }
        proof.manager.stopAllCapture()
        proof.drainCancelledCapture()
        proof.manager.setEnabled(true)
        awaitState { proof.manager.isListening.value }
        val (requestId, socket) = pending.await()
        socket.send("""{"type":"res","id":"$requestId","ok":false,"error":{"code":"UNAVAILABLE","message":"delayed start failure"}}""")
        awaitState { oldStart.isCompleted }
        assertTrue("An obsolete start error must not disable its replacement", proof.manager.isEnabled.value)
        assertTrue(proof.manager.isListening.value)
      }
    }

  @Test
  fun rejectedSessionStartLeavesAFailureNoticeUntilTalkStartsAgain() =
    runBlocking {
      val subscription = realtimeRelayContractCases().single { it.getValue("id").jsonPrimitive.content == "subscription" }
      val config = buildJsonObject { put("config", subscription.getValue("config")) }.toString()
      val creates =
        java.util.concurrent.atomic
          .AtomicInteger()
      withStartedTalk(responseForRequest = { request, _ ->
        config.takeIf { request.getValue("method").jsonPrimitive.content == "talk.config" }
      }, interceptRequest = { request, socket ->
        if (request.getValue("method").jsonPrimitive.content == "talk.session.create" && creates.incrementAndGet() == 2) {
          val id = request.getValue("id").jsonPrimitive.content
          socket.send("""{"type":"res","id":"$id","ok":false,"error":{"code":"UNAVAILABLE","message":"provider unavailable"}}""")
          true
        } else {
          false
        }
      }) { proof ->
        proof.manager.stopAllCapture()
        proof.drainCancelledCapture()
        assertNull(proof.manager.failureNotice.value)
        proof.manager.setEnabled(true)
        awaitTalkWork(proof) { !proof.manager.isEnabled.value }
        assertFalse(proof.manager.isListening.value)
        // Chat shows this notice once Talk ends; without it a rejected start leaves no trace there.
        val notice = proof.manager.failureNotice.value
        assertEquals("Start failed: UNAVAILABLE: provider unavailable", notice?.text)

        proof.manager.setEnabled(true)
        awaitTalkWork(proof) { proof.manager.isListening.value }
        assertNull(proof.manager.failureNotice.value)
      }
    }

  @Test
  fun relayConsultReturnsCanonicalOwnedResultOverGatewayConnection() =
    runBlocking {
      for ((voiceKey, agentKey) in listOf("main" to "agent:voice:main", "global" to "global")) {
        for (early in listOf(false, true)) {
          val socket = CompletableDeferred<WebSocket>()
          val result = CompletableDeferred<JsonObject>()
          val final = """{"type":"event","event":"chat","payload":{"sessionKey":"$agentKey","runId":"owned-run","state":"final","message":{"role":"assistant","content":"Owned reply"}}}"""
          withStartedTalk(
            sessionKey = voiceKey,
            responseForRequest = { request, webSocket ->
              socket.complete(webSocket)
              val params = request["params"]?.jsonObject
              when (request.getValue("method").jsonPrimitive.content) {
                "talk.client.toolCall" -> {
                  assertEquals(voiceKey, params?.getValue("sessionKey")?.jsonPrimitive?.content)
                  if (early) webSocket.send(final)
                  """{"runId":"owned-run","agentId":"voice","agentSessionKey":"$agentKey"}"""
                }

                "talk.session.submitToolResult" -> {
                  result.complete(checkNotNull(params))
                  "{}"
                }

                else -> {
                  null
                }
              }
            },
          ) { proof ->
            proof.manager.ttsOnAllResponses = true
            socket.await().send("""{"type":"event","event":"chat","payload":{"sessionKey":"other-session","runId":"private-run","state":"final","message":{"role":"assistant","content":"Private reply"}}}""")
            socket.await().send("""{"type":"event","event":"talk.event","payload":{"relaySessionId":"playback-relay","type":"toolCall","callId":"owned-call","name":"openclaw_agent_consult","args":{"question":"Synthetic question"}}}""")
            val deadline = System.nanoTime() + 5_000_000_000L
            var finalSent = early
            while (!result.isCompleted) {
              proof.scheduler.runCurrent()
              if (!finalSent && proof.manager.awaitingAgent.value) {
                proof.manager.setMicrophoneMuted(true)
                socket.await().send(final)
                finalSent = true
              }
              check(System.nanoTime() < deadline) { "Android did not return the owned consult result (key=$voiceKey, early=$early)" }
              withContext(Dispatchers.Default) { delay(10) }
            }
            val submitted = result.await()
            assertEquals("playback-relay", submitted.getValue("sessionId").jsonPrimitive.content)
            assertEquals("owned-call", submitted.getValue("callId").jsonPrimitive.content)
            assertEquals(
              "Owned reply",
              submitted
                .getValue("result")
                .jsonObject
                .getValue("text")
                .jsonPrimitive.content,
            )
            assertFalse(proof.synthesizer.requested.isCompleted)
            if (!early) assertTrue("Pending consult must finish without unmuting", proof.manager.isMicrophoneMuted.value)
          }
        }
      }
    }

  @Test
  fun realtimeStartupNegotiatesVoiceSelectionFromTheConnectedGatewayHello() =
    runBlocking {
      val voiceMethods = listOf("talk.voice.get", "talk.voice.set", "talk.voice.complete")
      for ((methods, expectedCapability) in listOf(
        null to false,
        emptyList<String>() to false,
        voiceMethods.dropLast(1) to false,
        voiceMethods to true,
      )) {
        val creates = ConcurrentLinkedQueue<JsonObject>()
        val hello =
          buildJsonObject {
            put("snapshot", buildJsonObject { put("sessionDefaults", buildJsonObject { put("mainSessionKey", "main") }) })
            methods?.let { put("features", buildJsonObject { put("methods", JsonArray(it.map(::JsonPrimitive))) }) }
          }.toString()
        withStartedTalk(
          responseForRequest = { request, _ ->
            hello.takeIf { request["method"]?.jsonPrimitive?.content == "connect" }
          },
          interceptRequest = { request, socket ->
            if (request["method"]?.jsonPrimitive?.content == "talk.session.create") {
              val params = request.getValue("params").jsonObject
              creates += params
              val allowed = setOf("sessionKey", "mode", "transport", "brain", "language") + if (expectedCapability) setOf("capabilities") else emptySet()
              if (params.keys.any { it !in allowed }) {
                val id = request.getValue("id").jsonPrimitive.content
                socket.send("""{"type":"res","id":"$id","ok":false,"error":{"code":"INVALID_REQUEST","message":"invalid talk.session.create params: unexpected capabilities"}}""")
                return@withStartedTalk true
              }
            }
            false
          },
        ) { proof ->
          assertTrue(proof.manager.isListening.value)
          val create = creates.single()
          assertEquals(expectedCapability, create.containsKey("capabilities"))
          if (expectedCapability) assertEquals(JsonArray(listOf(JsonPrimitive("voice-selection"))), create["capabilities"])
          assertEquals("gateway-relay", create.getValue("transport").jsonPrimitive.content)
          assertEquals("main", create.getValue("sessionKey").jsonPrimitive.content)
        }
      }
    }

  @Test
  fun voiceChangeHandoffUsesItsOriginalLeaseAndWaitsForLocalReadiness() =
    runBlocking {
      for ((boundary, outcome) in listOf(
        "complete" to "ptt-resumed",
        "complete" to "ready",
        "complete" to "stop",
        "complete" to "cancelled",
        "complete" to "unconfirmed",
        "close" to "stop",
        "close" to "cancelled",
        "close" to "error",
        "close" to "retirement",
        "create" to "stop",
        "create" to "cancelled",
        "create" to "gateway",
      )) {
        val requests = ConcurrentLinkedQueue<JsonObject>()
        val held = CompletableDeferred<Pair<String, WebSocket>>()
        val frames = java.util.concurrent.LinkedBlockingQueue<ByteArray>()
        org.robolectric.shadows.ShadowAudioRecord.setSourceProvider {
          object : org.robolectric.shadows.ShadowAudioRecord.AudioRecordSource {
            override fun readInByteArray(
              bytes: ByteArray,
              offset: Int,
              size: Int,
              blocking: Boolean,
            ): Int {
              val frame = checkNotNull(frames.poll(10, TimeUnit.SECONDS)) { "Voice change capture did not stop" }
              frame.copyInto(bytes, destinationOffset = offset)
              return frame.size
            }
          }
        }
        try {
          withStartedTalk(
            responseForRequest = { request, _ ->
              if (request["method"]?.jsonPrimitive?.content == "talk.session.create" && request["params"]?.jsonObject?.containsKey("voiceChangeId") == true) {
                """{"relaySessionId":"replacement-relay"}"""
              } else if (request["method"]?.jsonPrimitive?.content == "talk.session.cancelOutput") {
                """{"ok":true,"status":"idle","turnId":"finished-turn"}"""
              } else {
                null
              }
            },
            interceptRequest = { request, socket ->
              requests += request
              val method = request.getValue("method").jsonPrimitive.content
              val params = request["params"]?.jsonObject
              val atBoundary =
                when (boundary) {
                  "close" -> method == "talk.session.close" && params?.get("sessionId")?.jsonPrimitive?.content == "playback-relay"
                  "create" -> method == "talk.session.create" && params?.containsKey("voiceChangeId") == true
                  else -> method == "talk.voice.complete" && params?.get("outcome")?.jsonPrimitive?.content == "ready"
                }
              if (atBoundary && !held.isCompleted) {
                held.complete(request.getValue("id").jsonPrimitive.content to socket)
                true
              } else {
                false
              }
            },
          ) { proof ->
            var capture: Thread? = null

            suspend fun awaitState(
              progress: () -> Unit = { proof.scheduler.runCurrent() },
              condition: () -> Boolean,
            ) {
              val deadline = System.nanoTime() + 5_000_000_000L
              while (!condition()) {
                progress()
                check(System.nanoTime() < deadline) { "Voice change did not reach $boundary/$outcome: ${proof.manager.statusText.value}" }
                withContext(Dispatchers.Default) { delay(10) }
              }
            }

            fun changes() = requests.filter { it["method"]?.jsonPrimitive?.content == "talk.session.create" }

            fun completions() = requests.filter { it["method"]?.jsonPrimitive?.content == "talk.voice.complete" }
            val change = """{"changeId":"change-1","voiceSessionId":"playback-relay","sessionKey":"main","voice":"cedar","phase":"requested"}"""
            try {
              assertTrue(
                changes()
                  .single()
                  .getValue("params")
                  .jsonObject
                  .getValue("capabilities")
                  .toString()
                  .contains("voice-selection"),
              )
              proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"transcript","role":"user","text":"Keep the agenda.","final":true}""")
              proof.manager.handleGatewayEvent("talk.voice.change", change.replace("playback-relay", "foreign-relay"))
              proof.manager.handleGatewayEvent("talk.voice.change", change.replace("main", "other-chat"))
              proof.scheduler.runCurrent()
              assertEquals(1, changes().size)
              assertFalse(requests.any { it["method"]?.jsonPrimitive?.content == "talk.session.close" })
              if (outcome == "retirement") {
                proof.manager.audioRetirement.retire(cleanup = CompletableDeferred<Unit>().apply { completeExceptionally(IllegalStateException("Device cleanup failed")) })
              }
              proof.manager.handleGatewayEvent("talk.voice.change", change)
              proof.manager.handleGatewayEvent("talk.voice.change", change)
              proof.manager.setMainSessionKey("another-chat")
              proof.scheduler.runCurrent()
              proof.drainCancelledCapture()
              if (boundary == "complete") {
                awaitState { readPrivateField(proof.manager, "realtimeSessionId") == "replacement-relay" }
                assertTrue("Local media is not ready while its capture is queued", completions().isEmpty())
                if (outcome == "ptt-resumed") {
                  proof.manager.realtimeEvent("""{"relaySessionId":"replacement-relay","type":"responseStarted","turnId":"finished-turn"}""")
                  val finishPause = proof.manager.prepareRealtimeCapturePause("voice-change-ptt", proof.session.captureRequestLease())
                  proof.drainCancelledCapture()
                  val paused = async(start = CoroutineStart.UNDISPATCHED) { finishPause() }
                  awaitState(progress = proof.drainCancelledCapture) { paused.isCompleted }
                  paused.await()
                  proof.manager.resumeRealtimeCaptureAfterPushToTalk("voice-change-ptt")
                  // Recorder A has settled, but recorder B is still queued behind this continuation.
                  proof.scheduler.runCurrent()
                  assertTrue("PTT resume must not tear down the replacement", proof.manager.isEnabled.value)
                  assertTrue("The new recorder must be ready before confirming", completions().isEmpty())
                }
                capture = Thread { proof.drainCancelledCapture() }.also { it.start() }
              }
              awaitState { held.isCompleted }
              val sourceClose = requests.first { it["method"]?.jsonPrimitive?.content == "talk.session.close" }.getValue("params").jsonObject
              assertEquals("detach", sourceClose["disposition"]?.jsonPrimitive?.content)
              assertEquals(if (boundary == "close") 1 else 2, changes().size)
              if (boundary != "close") {
                val replacement = changes().last().getValue("params").jsonObject
                assertEquals("change-1", replacement.getValue("voiceChangeId").jsonPrimitive.content)
                assertEquals("main", replacement.getValue("sessionKey").jsonPrimitive.content)
                assertEquals("cedar", replacement.getValue("voice").jsonPrimitive.content)
              }
              assertFalse(requests.any { it["method"]?.jsonPrimitive?.content == "chat.abort" })
              assertEquals(if (outcome == "ptt-resumed") 1 else 0, requests.count { it["method"]?.jsonPrimitive?.content == "talk.session.cancelOutput" })
              when (outcome) {
                "stop" -> proof.manager.setEnabled(false)
                "gateway" -> proof.manager.onGatewayScopeChanging()
                "cancelled" -> proof.manager.handleGatewayEvent("talk.voice.change", change.replace("requested", "cancelled"))
              }
              val (id, socket) = held.await()
              if (outcome == "error") {
                socket.send("""{"type":"res","id":"$id","ok":false,"error":{"code":"UNAVAILABLE","message":"close failed"}}""")
              } else {
                val payload =
                  when {
                    boundary == "create" -> """{"relaySessionId":"replacement-relay"}"""
                    outcome == "unconfirmed" -> "{}"
                    else -> """{"ok":true}"""
                  }
                socket.send("""{"type":"res","id":"$id","ok":true,"payload":$payload}""")
              }
              if (outcome == "ready" || outcome == "ptt-resumed") {
                awaitState { proof.manager.statusText.value == "Listening" && readPrivateField(proof.manager, "realtimeVoiceChange") == null }
                assertTrue(proof.manager.isEnabled.value)
                assertEquals("replacement-relay", readPrivateField(proof.manager, "realtimeSessionId"))
                assertEquals(
                  "replacement-relay",
                  completions()
                    .single()
                    .getValue("params")
                    .jsonObject
                    .getValue("voiceSessionId")
                    .jsonPrimitive.content,
                )
                assertEquals(
                  "Keep the agenda.",
                  proof.manager.conversation.value
                    .single()
                    .text,
                )
              } else {
                awaitState { if (outcome == "gateway") readPrivateField(proof.manager, "realtimeSessionId") == null else !proof.manager.isEnabled.value }
                assertNull(readPrivateField(proof.manager, "realtimeSessionId"))
                if (outcome != "gateway") assertFalse(proof.manager.isEnabled.value)
                if (boundary == "close") assertEquals(1, changes().size)
                if (boundary != "complete") {
                  assertFalse(
                    completions().any {
                      it["params"]
                        ?.jsonObject
                        ?.get("outcome")
                        ?.jsonPrimitive
                        ?.content == "ready"
                    },
                  )
                }
                if (boundary == "create" && outcome != "gateway") {
                  awaitState {
                    requests.any {
                      it["method"]?.jsonPrimitive?.content == "talk.session.close" && it["params"]
                        ?.jsonObject
                        ?.get("sessionId")
                        ?.jsonPrimitive
                        ?.content == "replacement-relay"
                    }
                  }
                }
              }
            } finally {
              proof.manager.stopAllCapture()
              frames.offer(byteArrayOf())
              capture?.join(5_000)
              assertFalse("Voice change capture worker must terminate", capture?.isAlive == true)
              proof.drainCancelledCapture()
            }
          }
        } finally {
          org.robolectric.shadows.ShadowAudioRecord
            .clearSource()
        }
      }
    }

  private suspend fun withStartedTalk(
    sessionKey: String = "main",
    enable: (TalkModeManager) -> Unit = { it.setEnabled(true) },
    workDispatcher: CoroutineDispatcher? = null,
    playChime: (suspend (TalkChime, Boolean) -> Unit)? = null,
    captureRelayStopNotification: () -> ((() -> Boolean) -> Unit) = { {} },
    responseForRequest: (JsonObject, WebSocket) -> String? = { _, _ -> null },
    interceptRequest: (JsonObject, WebSocket) -> Boolean = { _, _ -> false },
    block: suspend (RealtimePlaybackProof) -> Unit,
  ) {
    val app = RuntimeEnvironment.getApplication()
    shadowOf(app).grantPermissions(Manifest.permission.RECORD_AUDIO)
    val sessionJob = SupervisorJob()
    val managerJob = SupervisorJob()
    val scheduler = TestCoroutineScheduler()
    val managerScope = CoroutineScope((workDispatcher ?: StandardTestDispatcher(scheduler)) + managerJob)
    val captureTasks = ConcurrentLinkedQueue<Runnable>()
    val captureDispatcher =
      object : CoroutineDispatcher() {
        override fun dispatch(
          context: CoroutineContext,
          block: Runnable,
        ) {
          captureTasks.add(block)
        }
      }
    val connected = CompletableDeferred<Unit>()
    lateinit var manager: TalkModeManager
    val session =
      GatewaySession(
        scope = CoroutineScope(sessionJob + Dispatchers.Default),
        identityStore = testDeviceIdentityStore(app),
        deviceAuthStore = DeviceAuthStore(SecurePrefs(app, app.getSharedPreferences("talk-playback-${System.nanoTime()}", 0))),
        onConnected = { connected.complete(Unit) },
        onDisconnected = {},
        onEvent = { event, payload -> manager.handleGatewayEvent(event, payload) },
      )
    val synthesizer = FakeTalkSpeechSynthesizer()
    val player = FakeTalkAudioPlayer()
    var callbackDepth = 0
    manager =
      TalkModeManager(
        context = app,
        scope = managerScope,
        session = session,
        isConnected = { connected.isCompleted },
        talkSpeakClient = synthesizer,
        talkAudioPlayer = player,
        isChimeEnabled = { playChime != null },
        playChime = playChime ?: { _, _ -> error("Unexpected chime") },
        onBeforeSpeak = { callbackDepth += 1 },
        onAfterSpeak = { callbackDepth -= 1 },
        realtimeCaptureDispatcher = captureDispatcher,
        realtimePlaybackDispatcher = StandardTestDispatcher(scheduler),
        captureRelayStopNotification = captureRelayStopNotification,
      )
    val writes = mutableListOf<Triple<AudioTrack, ByteArray, AudioFormat>>()
    val listener = ShadowAudioTrack.OnAudioDataWrittenListener { track, bytes, format -> writes += Triple(track, bytes, format) }
    val server = MockWebServer()
    Dispatchers.setMain(StandardTestDispatcher(scheduler))
    try {
      try {
        server.enqueue(
          MockResponse().withWebSocketUpgrade(
            object : WebSocketListener() {
              override fun onOpen(
                webSocket: WebSocket,
                response: Response,
              ) {
                webSocket.send("""{"type":"event","event":"connect.challenge","payload":{"nonce":"talk-playback-test","ts":1700000000123}}""")
              }

              override fun onMessage(
                webSocket: WebSocket,
                text: String,
              ) {
                val request = Json.parseToJsonElement(text).jsonObject
                if (request["type"]?.jsonPrimitive?.content != "req") return
                if (interceptRequest(request, webSocket)) return
                val id = request.getValue("id").jsonPrimitive.content
                val payload =
                  responseForRequest(request, webSocket) ?: when (request.getValue("method").jsonPrimitive.content) {
                    "connect" -> """{"features":{"methods":["talk.voice.get","talk.voice.set","talk.voice.complete"],"capabilities":["talk-session-close-disposition"]},"snapshot":{"sessionDefaults":{"mainSessionKey":"main"}}}"""
                    "talk.config" -> """{"config":{}}"""
                    "talk.session.create" -> """{"relaySessionId":"playback-relay"}"""
                    else -> "{}"
                  }
                webSocket.send("""{"type":"res","id":"$id","ok":true,"payload":$payload}""")
              }
            },
          ),
        )
        server.start()
        session.connect(
          endpoint =
            GatewayEndpoint(
              stableId = "manual|127.0.0.1|${server.port}",
              name = "Playback test",
              host = "127.0.0.1",
              port = server.port,
              tlsEnabled = false,
            ),
          token = "test-token",
          bootstrapToken = null,
          password = null,
          options =
            GatewayConnectOptions(
              role = "operator",
              scopes = listOf("operator.admin"),
              caps = emptyList(),
              commands = emptyList(),
              permissions = emptyMap(),
              client = GatewayClientInfo("openclaw-android", "Android playback test", "1.0.0-test", "android", "ui", "playback-test", "android", "test"),
            ),
        )
        withContext(Dispatchers.Default) { withTimeout(5_000) { connected.await() } }
        manager.setMainSessionKey(sessionKey)
        enable(manager)
        val deadline = System.nanoTime() + 5_000_000_000L
        while (!manager.isListening.value) {
          scheduler.runCurrent()
          check(System.nanoTime() < deadline) { "Real gateway session did not start realtime Talk: ${manager.statusText.value}" }
          withContext(Dispatchers.Default) { delay(10) }
        }
        ShadowAudioTrack.addAudioDataListener(listener)
        block(
          RealtimePlaybackProof(
            manager = manager,
            scope = managerScope,
            scheduler = scheduler,
            synthesizer = synthesizer,
            player = player,
            writes = writes,
            session = session,
            drainCancelledCapture = { while (true) (captureTasks.poll() ?: break).run() },
            callbackDepth = { callbackDepth },
          ),
        )
      } finally {
        manager.stopAllCapture()
        managerJob.cancel()
        scheduler.runCurrent()
        while (true) (captureTasks.poll() ?: break).run()
        scheduler.runCurrent()
        // Cancellation can dispatch back here after real IO finishes.
        runTest(context = StandardTestDispatcher(scheduler), timeout = 5.seconds) { managerJob.join() }
        shadowOf(Looper.getMainLooper()).idle()
        scheduler.runCurrent()
        ShadowAudioTrack.removeAudioDataListener(listener)
        withContext(Dispatchers.Default) {
          session.disconnectAndJoin()
          sessionJob.cancelAndJoin()
          server.shutdown()
        }
      }
    } finally {
      Dispatchers.resetMain()
    }
  }

  private fun completeRemoteSynthesis(synthesizer: FakeTalkSpeechSynthesizer) {
    synthesizer.result.complete(
      TalkSpeakResult.Success(
        TalkSpeakAudio(byteArrayOf(1, 2, 3), "mp3_44100_128", "audio/mpeg", ".mp3"),
        provider = "elevenlabs",
      ),
    )
  }

  private suspend fun TestScope.withStartedLocalPlayback(block: suspend (TalkModeManager, Job, FakeTalkAudioPlayer) -> Unit) {
    val synthesizer = FakeTalkSpeechSynthesizer()
    completeRemoteSynthesis(synthesizer)
    val player = FakeTalkAudioPlayer()
    val managerJob = SupervisorJob()
    val manager =
      createManager(
        talkSpeakClient = synthesizer,
        talkAudioPlayer = player,
        scope = CoroutineScope(coroutineContext + managerJob),
      )
    withMain {
      val playback = launch { manager.speakAssistantReply("Local reply") }
      try {
        runCurrent()
        assertEquals(1, player.playCalls)
        assertTrue(playback.isActive)
        assertTrue(manager.isSpeaking.value)
        block(manager, playback, player)
      } finally {
        manager.stopAllCapture()
        playback.cancelAndJoin()
        managerJob.cancelAndJoin()
        runCurrent()
        shadowOf(Looper.getMainLooper()).idle()
        runCurrent()
      }
    }
  }

  @Test
  fun localFallbackKeepsWholeReplyAndBalancesCallbacksOnCompletionOrStop() =
    runTest {
      for (stopAfterFirst in listOf(false, true)) {
        val callbacks = mutableListOf<String>()
        val synthesizer = FakeTalkSpeechSynthesizer()
        synthesizer.result.complete(TalkSpeakResult.FallbackToLocal("Gateway TTS unavailable"))
        val manager =
          createManager(
            talkSpeakClient = synthesizer,
            scope = this,
            onBeforeSpeak = { callbacks += "before" },
            onAfterSpeak = { callbacks += "after" },
          )
        ShadowTextToSpeech.addLanguageAvailability(Locale.GERMAN)
        withMain(cleanup = { manager.stopAllCapture() }) {
          val reply = "Ein Wort. ".repeat(500).trim()
          val speech = launch { manager.speakAssistantReply("{\"language\":\"de\",\"speed\":1.25}\n$reply") }
          runCurrent()
          val shadow = shadowOf(checkNotNull(ShadowTextToSpeech.getLastTextToSpeechInstance()))
          shadow.onInitListener.onInit(TextToSpeech.SUCCESS)
          runCurrent()

          assertEquals(listOf("before"), callbacks)
          assertTrue(manager.isSpeaking.value)
          assertEquals(Locale.GERMAN, shadow.currentLanguage)
          assertEquals(1, shadow.spokenTextList.size)
          if (stopAfterFirst) manager.stopTts()
          while (!speech.isCompleted) {
            val submitted = shadow.spokenTextList.size
            shadowOf(Looper.getMainLooper()).idle()
            runCurrent()
            assertEquals(submitted + if (speech.isCompleted) 0 else 1, shadow.spokenTextList.size)
          }

          assertEquals(listOf("before", "after"), callbacks)
          assertFalse(manager.isSpeaking.value)
          val submittedText = shadow.spokenTextList.joinToString("")
          if (stopAfterFirst) {
            assertEquals(1, shadow.spokenTextList.size)
            assertTrue(reply.startsWith(submittedText) && submittedText.length < reply.length)
          } else {
            assertEquals(reply, submittedText)
          }
          assertTrue(shadow.spokenTextList.all { it.length <= TextToSpeech.getMaxSpeechInputLength() })
        }
        shadowOf(Looper.getMainLooper()).idle()
      }
    }

  @Test
  fun stopTtsDiscardsQueuedAudioWithoutStoppingLaterCapture() =
    runBlocking {
      val frames = java.util.concurrent.LinkedBlockingQueue<ByteArray>()
      val reads =
        java.util.concurrent.atomic
          .AtomicInteger()
      val firstFrameQueued = CountDownLatch(1)
      val resumedFrameQueued = CountDownLatch(1)
      val appends = ConcurrentLinkedQueue<String>()
      val cancelled = CompletableDeferred<Pair<String, WebSocket>>()
      val resumed = CompletableDeferred<Unit>()
      org.robolectric.shadows.ShadowAudioRecord.setSourceProvider {
        object : org.robolectric.shadows.ShadowAudioRecord.AudioRecordSource {
          override fun readInByteArray(
            bytes: ByteArray,
            offset: Int,
            size: Int,
            blocking: Boolean,
          ): Int {
            when (reads.incrementAndGet()) {
              2 -> firstFrameQueued.countDown()
              3 -> resumedFrameQueued.countDown()
            }
            val frame = checkNotNull(frames.poll(5, TimeUnit.SECONDS)) { "Capture fixture did not receive its next frame" }
            frame.copyInto(bytes, destinationOffset = offset)
            return frame.size
          }
        }
      }
      try {
        withStartedTalk(interceptRequest = { request, socket ->
          when (request.getValue("method").jsonPrimitive.content) {
            "talk.session.cancelOutput" -> {
              cancelled.complete(request.getValue("id").jsonPrimitive.content to socket)
              true
            }

            "talk.session.appendAudio" -> {
              appends +=
                request
                  .getValue("params")
                  .jsonObject
                  .getValue("audioBase64")
                  .jsonPrimitive.content
              resumed.complete(Unit)
              false
            }

            else -> {
              false
            }
          }
        }) { proof ->
          val gateway = readPrivateField(proof.manager, "session") as GatewaySession
          val transport = readPrivateField(gateway, "writeLock") as kotlinx.coroutines.sync.Mutex
          val lockOwner = Any()
          transport.lock(lockOwner)
          var held = true
          var capture: Thread? = null
          try {
            frames.put(byteArrayOf(1, 2))
            capture = Thread { proof.drainCancelledCapture() }.also { it.start() }
            assertTrue("Capture must queue the first frame", firstFrameQueued.await(5, TimeUnit.SECONDS))
            proof.drainCancelledCapture()
            proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"audio","talkEvent":{"turnId":"old-turn"},"audioBase64":"AAA="}""")
            proof.manager.stopTts()
            proof.scheduler.runCurrent()
            assertNotNull(readPrivateField(proof.manager, "pendingRealtimeOutputClear"))

            transport.unlock(lockOwner)
            held = false
            val cancellationDeadline = System.nanoTime() + 5_000_000_000L
            while (!cancelled.isCompleted) {
              proof.drainCancelledCapture()
              proof.scheduler.runCurrent()
              check(System.nanoTime() < cancellationDeadline) { "Cancellation did not reach the peer" }
              withContext(Dispatchers.Default) { delay(10) }
            }
            val (id, socket) = withTimeout(5_000) { cancelled.await() }
            assertTrue("The peer must not receive a pre-cancellation frame", appends.isEmpty())
            socket.send("""{"type":"res","id":"$id","ok":true,"payload":{"ok":true,"status":"idle","turnId":"old-turn"}}""")
            val deadline = System.nanoTime() + 5_000_000_000L
            while (readPrivateField(proof.manager, "pendingRealtimeOutputClear") != null) {
              proof.scheduler.runCurrent()
              check(System.nanoTime() < deadline) { "Cancellation did not settle" }
              withContext(Dispatchers.Default) { delay(10) }
            }

            frames.put(byteArrayOf(3, 4))
            assertTrue("Capture must queue a new frame after cancellation", resumedFrameQueued.await(5, TimeUnit.SECONDS))
            proof.drainCancelledCapture()
            withTimeout(5_000) { resumed.await() }
            assertEquals(listOf(Base64.encodeToString(byteArrayOf(3, 4), Base64.NO_WRAP)), appends.toList())
            assertTrue(proof.manager.isEnabled.value)
          } finally {
            if (held) transport.unlock(lockOwner)
            proof.manager.stopAllCapture()
            frames.offer(byteArrayOf())
            capture?.join(5_000)
            assertFalse("Capture worker must terminate", capture?.isAlive == true)
            proof.drainCancelledCapture()
          }
        }
      } finally {
        org.robolectric.shadows.ShadowAudioRecord
          .clearSource()
      }
    }

  @Test
  fun realtimeChimeWaitsForCaptureAndNeverEntersTheRelay() =
    runBlocking {
      val frames = java.util.concurrent.LinkedBlockingQueue<ByteArray>()
      val reading = java.util.concurrent.LinkedBlockingQueue<Unit>()
      val cues = ConcurrentLinkedQueue<TalkChime>()
      val communicationCues = ConcurrentLinkedQueue<TalkChime>()
      val cueFinished = CompletableDeferred<Unit>()
      val received = ConcurrentLinkedQueue<String>()
      org.robolectric.shadows.ShadowAudioRecord.setSourceProvider {
        object : org.robolectric.shadows.ShadowAudioRecord.AudioRecordSource {
          override fun readInByteArray(
            bytes: ByteArray,
            offset: Int,
            size: Int,
            blocking: Boolean,
          ): Int {
            reading.put(Unit)
            val frame = checkNotNull(frames.poll(5, TimeUnit.SECONDS))
            frame.copyInto(bytes, destinationOffset = offset)
            return frame.size
          }
        }
      }
      try {
        withStartedTalk(
          playChime = { cue, realtime ->
            if (realtime) communicationCues.add(cue)
            cues.add(cue)
            if (cue == TalkChime.Listening) {
              assertTrue(realtime)
              cueFinished.await()
            }
          },
          interceptRequest = { request, _ ->
            if (request.getValue("method").jsonPrimitive.content == "talk.session.appendAudio") {
              received +=
                request
                  .getValue("params")
                  .jsonObject
                  .getValue("audioBase64")
                  .jsonPrimitive.content
            }
            false
          },
        ) { proof ->
          proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"ready"}""")
          assertTrue("Provider readiness alone is not a working microphone", cues.isEmpty())
          val capture = Thread { proof.drainCancelledCapture() }.also { it.start() }
          try {
            fun feed(marker: Int) {
              checkNotNull(reading.poll(5, TimeUnit.SECONDS))
              frames.put(byteArrayOf(marker.toByte(), 0))
            }
            feed(1)
            awaitTalkWork(proof) { cues.isNotEmpty() }
            feed(2) // Entire read during the listening cue.
            checkNotNull(reading.poll(5, TimeUnit.SECONDS))
            cueFinished.complete(Unit)
            proof.scheduler.runCurrent()
            frames.put(byteArrayOf(3, 0)) // Read spanning cue completion.
            feed(4) // First clean post-cue frame.
            checkNotNull(reading.poll(5, TimeUnit.SECONDS))
            proof.drainCancelledCapture()
            awaitTalkWork(proof) { received.isNotEmpty() }
            assertEquals(listOf(Base64.encodeToString(byteArrayOf(4, 0), Base64.NO_WRAP)), received.toList())
            val track = startRealtimeAudio(proof)
            finishRealtimeAudio(proof, track, clear = false)
            proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"ready"}""")
            proof.manager.stopAllCapture(userEndedTalk = true)
            frames.offer(byteArrayOf())
            capture.join(5_000)
            proof.drainCancelledCapture()
            awaitTalkWork(proof) { TalkChime.CallEnd in cues }
            assertEquals(listOf(TalkChime.Listening, TalkChime.CallEnd), cues.toList())
            assertEquals(cues.toList(), communicationCues.toList())
          } finally {
            proof.manager.stopAllCapture()
            frames.offer(byteArrayOf())
            capture.join(5_000)
          }
        }
      } finally {
        org.robolectric.shadows.ShadowAudioRecord
          .clearSource()
      }
    }

  @Test
  fun microphoneMuteSendsOnlySilenceAndRejectsPreToggleAudioAtSocketEnqueue() =
    runBlocking {
      val frames = java.util.concurrent.LinkedBlockingQueue<ByteArray>()
      val readStarted = java.util.concurrent.LinkedBlockingQueue<Int>()
      val reads =
        java.util.concurrent.atomic
          .AtomicInteger()
      val appends = ConcurrentLinkedQueue<ByteArray>()
      val mutedAppend = CompletableDeferred<Unit>()
      val resumedAppend = CompletableDeferred<Unit>()
      val methods = ConcurrentLinkedQueue<String>()
      org.robolectric.shadows.ShadowAudioRecord.setSourceProvider {
        object : org.robolectric.shadows.ShadowAudioRecord.AudioRecordSource {
          override fun readInByteArray(
            bytes: ByteArray,
            offset: Int,
            size: Int,
            blocking: Boolean,
          ): Int {
            readStarted.put(reads.incrementAndGet())
            val frame = checkNotNull(frames.poll(5, TimeUnit.SECONDS)) { "Mute capture fixture is missing a frame" }
            frame.copyInto(bytes, destinationOffset = offset)
            return frame.size
          }
        }
      }
      try {
        withStartedTalk(sessionKey = "selected-chat", interceptRequest = { request, _ ->
          val method = request.getValue("method").jsonPrimitive.content
          methods += method
          if (method == "talk.session.appendAudio") {
            val params = request.getValue("params").jsonObject
            assertEquals("playback-relay", params.getValue("sessionId").jsonPrimitive.content)
            val bytes = Base64.decode(params.getValue("audioBase64").jsonPrimitive.content, Base64.DEFAULT)
            appends += bytes
            if (bytes.contentEquals(byteArrayOf(0, 0))) mutedAppend.complete(Unit)
            if (bytes.contentEquals(byteArrayOf(21, 22))) resumedAppend.complete(Unit)
          }
          false
        }) { proof ->
          fun awaitRead(number: Int) {
            assertEquals(number, readStarted.poll(5, TimeUnit.SECONDS))
          }
          val transport = readPrivateField(proof.session, "writeLock") as kotlinx.coroutines.sync.Mutex
          val lockOwner = Any()
          transport.lock(lockOwner)
          var held = true
          var capture: Thread? = null
          try {
            frames.put(byteArrayOf(1, 2))
            capture = Thread { proof.drainCancelledCapture() }.also { it.start() }
            awaitRead(1)
            awaitRead(2)
            proof.drainCancelledCapture() // First frame waits behind the socket write lock.
            proof.manager.setMicrophoneMuted(true)
            proof.manager.setMicrophoneMuted(false)
            transport.unlock(lockOwner)
            held = false
            frames.put(byteArrayOf(3, 4)) // This read also predates the toggles.
            awaitRead(3)
            proof.manager.setMicrophoneMuted(true)
            frames.put(byteArrayOf(5, 6)) // Reject a read spanning the mute boundary.
            awaitRead(4)
            frames.put(byteArrayOf(7, 8)) // Muted input must become silence on the wire.
            awaitRead(5)
            proof.drainCancelledCapture()
            withTimeout(5_000) { mutedAppend.await() }
            assertEquals(1, appends.size)
            assertArrayEquals(byteArrayOf(0, 0), appends.single())
            proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"ready"}""")
            proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"inputAudio"}""")
            assertFalse(proof.manager.isListening.value)
            proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"responseStarted","turnId":"reply-turn"}""")
            proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"audio","talkEvent":{"turnId":"reply-turn"},"audioBase64":"AQACAA=="}""")
            proof.scheduler.runCurrent()
            assertTrue("Muting input must leave response playback active", proof.writes.isNotEmpty())
            assertTrue(proof.manager.isEnabled.value)
            assertEquals("selected-chat", readPrivateField(proof.manager, "realtimeSessionKey"))
            assertFalse(methods.contains("talk.session.cancelOutput"))
            assertFalse(methods.contains("talk.session.close"))
            proof.manager.realtimeEvent("""{"relaySessionId":"playback-relay","type":"clear"}""")
            proof.scheduler.runCurrent()
            proof.manager.setMicrophoneMuted(false)
            frames.put(byteArrayOf(9, 10)) // Never replay a read that began while muted.
            awaitRead(6)
            frames.put(byteArrayOf(21, 22))
            awaitRead(7)
            proof.drainCancelledCapture()
            withTimeout(5_000) { resumedAppend.await() }
            assertEquals(2, appends.size)
            assertArrayEquals(byteArrayOf(21, 22), appends.last())
            assertTrue(proof.manager.isListening.value)
          } finally {
            if (held) transport.unlock(lockOwner)
            proof.manager.stopAllCapture()
            frames.offer(byteArrayOf())
            capture?.join(5_000)
            assertFalse("Mute capture worker must terminate", capture?.isAlive == true)
            proof.drainCancelledCapture()
          }
        }
      } finally {
        org.robolectric.shadows.ShadowAudioRecord
          .clearSource()
      }
    }

  @Test
  fun realtimeAudioFramesStreamUntilPlaybackOrCancellationStarts() {
    val manager = createManager()

    assertFalse(shouldAppendRealtimeCapturedFrame(manager, 0))
    assertTrue(shouldAppendRealtimeCapturedFrame(manager, 16))
    assertTrue(shouldAppendRealtimeCapturedFrame(manager, 4_800))

    setPrivateField(manager, "localMediaPlaybackActive", true)
    assertFalse(shouldAppendRealtimeCapturedFrame(manager, 4_800))
    setPrivateField(manager, "localMediaPlaybackActive", false)

    assertTrue(shouldAppendRealtimeCapturedFrame(manager, 4_800))
    setPrivateField(manager, "pendingRealtimeOutputClear", CompletableDeferred<String?>())
    assertFalse(shouldAppendRealtimeCapturedFrame(manager, 4_800))
    setPrivateField(manager, "pendingRealtimeOutputClear", null)
    assertTrue(shouldAppendRealtimeCapturedFrame(manager, 4_800))
  }

  @Test
  fun realtimeAudioFramesPauseWhileAnotherAppHoldsTransientFocus() {
    val app = RuntimeEnvironment.getApplication()
    shadowOf(app).grantPermissions(Manifest.permission.RECORD_AUDIO)
    val manager = createManager()
    AndroidAudioInputSession.open(app, 24_000, 4_800, communication = true).use { input ->
      setPrivateField(manager, "realtimeAudioInput", input)
      val focus = shadowOf(app.getSystemService(AudioManager::class.java)).lastAudioFocusRequest.listener
      focus.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
      assertFalse(shouldAppendRealtimeCapturedFrame(manager, 4_800))
      focus.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
      assertTrue(shouldAppendRealtimeCapturedFrame(manager, 4_800))
      setPrivateField(manager, "realtimeAudioInput", null)
    }
  }

  @Test
  fun pushToTalkPauseWaitsForRealtimeCaptureJobs() =
    runTest {
      val manager = createManager()
      val captureJob = Job()
      val appendJob = Job()
      setPrivateField(manager, "realtimeCaptureJob", captureJob)
      setPrivateField(manager, "realtimeAppendJob", appendJob)
      setMutableStateFlow(manager, "_isEnabled", true)

      manager.prepareRealtimeCapturePause("capture-1", lease = null)()

      assertTrue(captureJob.isCancelled)
      assertTrue(appendJob.isCancelled)
      assertNull(readPrivateField(manager, "realtimeCaptureJob"))
      assertNull(readPrivateField(manager, "realtimeAppendJob"))
      assertTrue(readPrivateField(manager, "realtimeCapturePause") != null)
    }

  @Test
  fun pushToTalkWithoutOutputIdentityClosesRealtimeRelayWithoutWaitingForClear() =
    runTest {
      var stoppedByRelay = false
      val manager =
        createManager(
          scope = this,
          onStoppedByRelay = { stoppedByRelay = true },
        )
      installRealtimeSession(manager, "relay-1")
      setMutableStateFlow(manager, "_isEnabled", true)

      manager.prepareRealtimeCapturePause("capture-1", lease = null)()

      assertNull(readPrivateField(manager, "realtimeSessionId"))
      assertNull(readPrivateField(manager, "pendingRealtimeOutputClear"))
      val pause = readPrivateField(manager, "realtimeCapturePause")!!
      assertEquals("capture-1", readPrivateField(pause, "pttCaptureId"))
      assertTrue(readPrivateField(pause, "restartRelay") as Boolean)
      assertTrue(manager.isEnabled.value)
      assertFalse(stoppedByRelay)
    }

  @Test
  fun outputCancellationResultPreservesLegacyAndRecognizedRaceOutcomes() {
    val accepted =
      listOf(
        """{"ok":true}""" to null,
        """{"ok":true,"status":"applied"}""" to "applied",
        """{"ok":true,"turnId":"turn-1"}""" to null,
        """{"ok":true,"status":"applied","turnId":"turn-1"}""" to "applied",
        """{"ok":true,"status":"stale"}""" to "stale",
        """{"ok":true,"status":"idle"}""" to "idle",
      )

    accepted.forEach { (response, status) ->
      assertEquals(status, requireAcceptedRealtimeOutputCancellation(response, "turn-1").status)
    }
    assertEquals(
      "turn-from-server",
      requireAcceptedRealtimeOutputCancellation(
        """{"ok":true,"status":"applied","turnId":"turn-from-server"}""",
        null,
      ).turnId,
    )
  }

  @Test
  fun malformedOutputCancellationResultFailsClosed() {
    listOf(
      """{"ok":true,"status":"applied","turnId":"turn-2"}""",
      """{"status":"stale"}""",
      """{"ok":false}""",
      """{"ok":true,"status":"unknown"}""",
      """{"ok":true,"extra":1}""",
    ).forEach { response ->
      assertTrue(runCatching { requireAcceptedRealtimeOutputCancellation(response, "turn-1") }.isFailure)
    }
  }

  @Test
  fun stalePushToTalkCompletionCannotResumeNewerPause() =
    runTest {
      val manager = createManager()
      setMutableStateFlow(manager, "_isEnabled", true)
      manager.prepareRealtimeCapturePause("capture-new", lease = null)()
      setPrivateField(manager, "activePttCaptureId", "capture-new")

      manager.resumeRealtimeCaptureAfterPushToTalk("capture-old")

      assertTrue(readPrivateField(manager, "realtimeCapturePause") != null)
      assertEquals("capture-new", readPrivateField(manager, "activePttCaptureId"))
    }

  @Test
  fun pushToTalkPauseOutlivesRecognitionWhileRelayConnects() =
    runTest {
      val manager = createManager()

      manager.prepareRealtimeCapturePause("capture-1", lease = null)()
      setPrivateField(manager, "activePttCaptureId", null)

      val pause = readPrivateField(manager, "realtimeCapturePause")
      assertTrue(pause != null)
      assertNull(readPrivateField(pause!!, "sessionId"))
      assertEquals("capture-1", readPrivateField(pause, "pttCaptureId"))

      manager.resumeRealtimeCaptureAfterPushToTalk("capture-1")

      assertNull(readPrivateField(manager, "realtimeCapturePause"))
    }

  @Test
  fun resumingRealtimeCaptureRestoresListeningState() =
    runTest {
      val manager =
        createManager(
          scope = this,
          realtimeCaptureDispatcher = StandardTestDispatcher(testScheduler),
        )
      setMutableStateFlow(manager, "_isEnabled", true)
      manager.prepareRealtimeCapturePause("capture-1", lease = null)()
      val pause = readPrivateField(manager, "realtimeCapturePause")!!
      setPrivateField(pause, "sessionId", "relay-1")
      installRealtimeSession(manager, "relay-1")
      setMutableStateFlow(manager, "_isListening", false)
      manager.realtimeEvent("""{"relaySessionId":"relay-1","type":"transcript","role":"user","text":"Question","final":true}""")

      manager.resumeRealtimeCaptureAfterPushToTalk("capture-1")

      assertTrue(manager.isListening.value)
      assertEquals("Listening", manager.statusText.value)
      assertTrue(readPrivateField(manager, "realtimeOutputSuppressed") as Boolean)

      manager.realtimeEvent("""{"relaySessionId":"relay-1","type":"transcript","role":"user","text":"stale","final":true}""")

      assertTrue(readPrivateField(manager, "realtimeOutputSuppressed") as Boolean)

      manager.realtimeEvent("""{"relaySessionId":"relay-1","type":"inputAudio","byteLength":4800}""")

      assertFalse(readPrivateField(manager, "realtimeOutputSuppressed") as Boolean)
      manager.stopAllCapture()
    }

  @Test
  fun replacementRelayPublishedDuringPushToTalkResumesCapture() =
    runTest {
      val manager =
        createManager(
          scope = this,
          realtimeCaptureDispatcher = StandardTestDispatcher(testScheduler),
        )
      setMutableStateFlow(manager, "_isEnabled", true)
      manager.prepareRealtimeCapturePause("capture-1", lease = null)()
      val pause = readPrivateField(manager, "realtimeCapturePause")!!
      setPrivateField(pause, "sessionId", "relay-replacement")
      setPrivateField(pause, "restartRelay", true)
      installRealtimeSession(manager, "relay-replacement")

      manager.resumeRealtimeCaptureAfterPushToTalk("capture-1")

      assertNull(readPrivateField(manager, "realtimeCapturePause"))
      assertTrue(manager.isListening.value)
      assertTrue((readPrivateField(manager, "realtimeCaptureJob") as Job).isActive)
      assertTrue((readPrivateField(manager, "realtimeAppendJob") as Job).isActive)
      manager.stopAllCapture()
    }

  @Test
  fun stoppedTalkModeDoesNotRestartRelayAfterPushToTalk() =
    runTest {
      val manager = createManager(scope = this)
      manager.prepareRealtimeCapturePause("capture-1", lease = null)()
      val pause = readPrivateField(manager, "realtimeCapturePause")!!
      setPrivateField(pause, "restartRelay", true)
      setPrivateField(manager, "stopRequested", true)

      manager.resumeRealtimeCaptureAfterPushToTalk("capture-1")

      assertNull(readPrivateField(manager, "realtimeCapturePause"))
      assertNull(readPrivateField(manager, "realtimeSessionId"))
      assertFalse(manager.isEnabled.value)
      assertEquals("Off", manager.statusText.value)
    }

  @Test
  fun pausedPushToTalkTurnSuppressesSpeechInterruptListener() =
    runTest {
      val manager = createManager(scope = this)
      setPrivateField(manager, "listeningMode", true)
      assertTrue(manager.shouldAllowSpeechInterrupt())

      manager.prepareRealtimeCapturePause("capture-1", lease = null)()

      assertFalse(manager.shouldAllowSpeechInterrupt())
      manager.resumeRealtimeCaptureAfterPushToTalk("capture-1")
      assertTrue(manager.shouldAllowSpeechInterrupt())
    }

  @Test
  fun finishingPushToTalkTurnRejectsReplacementCapture() =
    runTest {
      val manager = createManager(scope = this)
      setPrivateField(manager, "finishingPttCaptureId", "capture-1")

      val error =
        runCatching { manager.beginPushToTalk(allowNewCapture = true) }
          .exceptionOrNull()
      val oneShot = manager.beginPushToTalkOnce()

      assertEquals("PTT_BUSY: previous push-to-talk turn is still finishing", error?.message)
      assertTrue(oneShot is TalkPttOnceStart.Busy)
      assertEquals("capture-1", (oneShot as TalkPttOnceStart.Busy).payload.captureId)
    }

  @Test
  fun cancelledQueuedFinalizerResumesOnlyItsRealtimeCaptureOnMain() =
    runTest {
      val finalizerDispatcher = StandardTestDispatcher()
      val manager =
        createManager(
          scope = CoroutineScope(SupervisorJob() + finalizerDispatcher),
        )
      withMain(dispatcher = Dispatchers.Unconfined, cleanup = manager::stopAllCapture) {
        setMutableStateFlow(manager, "_isEnabled", true)
        manager.prepareRealtimeCapturePause("capture-1", lease = null)()
        setPrivateField(manager, "activePttCaptureId", "capture-1")
        @Suppress("UNCHECKED_CAST")
        (readPrivateField(manager, "pttFinalSegments") as MutableList<String>) += "finish this capture"

        val payload = manager.endPushToTalk("capture-1")
        val finalizer = readPrivateField(manager, "finishingPttJob") as Job

        assertEquals("queued", payload.status)
        assertEquals("capture-1", manager.finishingPushToTalkCaptureId)
        assertTrue(readPrivateField(manager, "realtimeCapturePause") != null)

        finalizer.cancel()
        finalizerDispatcher.scheduler.runCurrent()

        assertTrue(finalizer.isCancelled)
        assertNull(manager.finishingPushToTalkCaptureId)
        assertNull(readPrivateField(manager, "realtimeCapturePause"))
        assertNull(readPrivateField(manager, "activePttCaptureId"))
      }
    }

  @Test
  fun relayClosePreservesFinishingPushToTalkOwnership() =
    runTest {
      val manager = createManager(scope = this)
      manager.prepareRealtimeCapturePause("capture-1", lease = null)()
      installRealtimeSession(manager, "relay-1")
      setPrivateField(manager, "finishingPttCaptureId", "capture-1")

      manager.realtimeEvent("""{"relaySessionId":"relay-1","type":"close","reason":"completed"}""")

      assertNull(readPrivateField(manager, "realtimeCapturePause"))
      assertEquals("capture-1", manager.finishingPushToTalkCaptureId)
    }

  @Test
  fun disconnectedRelayDoesNotResumeAfterPushToTalk() =
    runTest {
      var stoppedByRelay = false
      val manager =
        createManager(
          scope = this,
          isConnected = { false },
          onStoppedByRelay = { stoppedByRelay = true },
        )
      setMutableStateFlow(manager, "_isEnabled", true)
      manager.prepareRealtimeCapturePause("capture-1", lease = null)()
      val pause = readPrivateField(manager, "realtimeCapturePause")!!
      setPrivateField(pause, "sessionId", "relay-1")
      installRealtimeSession(manager, "relay-1")
      setMutableStateFlow(manager, "_isListening", false)

      manager.resumeRealtimeCaptureAfterPushToTalk("capture-1")

      assertFalse(manager.isListening.value)
      assertFalse(manager.isEnabled.value)
      assertTrue(stoppedByRelay)
      assertEquals("Gateway not connected", manager.statusText.value)
      assertNull(readPrivateField(manager, "realtimeSessionId"))
      assertNull(readPrivateField(manager, "realtimeCaptureJob"))
      assertNull(readPrivateField(manager, "realtimeAppendJob"))
    }

  @Test
  fun chatFinalWaitOutlastsItsWindowWhileTheGatewayReportsTheRunInFlight() =
    runBlocking {
      val historyRead = CompletableDeferred<Unit>()
      withNativeTalk(history = {
        historyRead.complete(Unit)
        """{"messages":[],"inFlightRun":{"runId":"slow-run","text":""}}"""
      }) { proof, _ ->
        val wait = proof.scope.async(UnconfinedTestDispatcher(proof.scheduler)) { proof.manager.waitForChatFinal("slow-run") }
        proof.scheduler.advanceTimeBy(45_001)
        withTimeout(5_000) { historyRead.await() }
        assertFalse("A run the Gateway still executes must outlast the observation window", wait.isCompleted)

        proof.manager.handleGatewayEvent("chat", """{"runId":"slow-run","sessionKey":"main","state":"final"}""")
        assertTrue(withTimeout(5_000) { wait.await() })
      }
    }

  @Test
  fun chatFinalWaitFallsThroughWhenTheGatewayNoLongerReportsTheRun() =
    runBlocking {
      withNativeTalk(history = { """{"messages":[],"inFlightRun":{"runId":"other-run","text":""}}""" }) { proof, _ ->
        val wait = proof.scope.async(UnconfinedTestDispatcher(proof.scheduler)) { proof.manager.waitForChatFinal("run-missing-final") }
        proof.scheduler.advanceTimeBy(45_001)
        assertFalse(withTimeout(5_000) { wait.await() })
      }
    }

  @Test
  fun chatFinalCompletionAndCleanupDoNotWaitForHistoryProbe() =
    runBlocking {
      for (complete in listOf(true, false)) {
        val historyRequested = CompletableDeferred<Unit>()
        val aborts = ConcurrentLinkedQueue<JsonObject>()
        withNativeTalk(interceptRequest = { request, _ ->
          val method = request.getValue("method").jsonPrimitive.content
          if (method == "chat.abort") aborts.add(request)
          if (method == "chat.history") {
            historyRequested.complete(Unit)
            true // Leave the history request unanswered while the run completes or Talk stops.
          } else {
            false
          }
        }) { proof, _ ->
          val wait = proof.scope.async(UnconfinedTestDispatcher(proof.scheduler)) { proof.manager.waitForChatFinal("slow-run") }
          proof.scheduler.advanceTimeBy(45_001)
          withTimeout(5_000) { historyRequested.await() }

          if (complete) {
            proof.manager.handleGatewayEvent("chat", """{"runId":"slow-run","sessionKey":"main","state":"final"}""")
            assertTrue(withTimeout(5_000) { wait.await() })
          } else {
            proof.manager.stopAllCapture()
            withTimeout(5_000) { wait.join() }
            assertTrue(wait.isCancelled)
          }
          assertTrue("Stopping observation must leave accepted Gateway work running", aborts.isEmpty())
        }
      }
    }

  @Test
  fun chatFinalWaitRecoversWhenHistoryProbeFails() =
    runBlocking {
      withNativeTalk(interceptRequest = { request, socket ->
        if (request.getValue("method").jsonPrimitive.content == "chat.history") {
          val id = request.getValue("id").jsonPrimitive.content
          socket.send("""{"type":"res","id":"$id","ok":false,"error":{"code":"UNAVAILABLE","message":"Synthetic history failure"}}""")
          true
        } else {
          false
        }
      }) { proof, _ ->
        val wait = proof.scope.async(UnconfinedTestDispatcher(proof.scheduler)) { proof.manager.waitForChatFinal("slow-run") }
        proof.scheduler.advanceTimeBy(45_001)
        assertFalse(withTimeout(5_000) { wait.await() })
      }
    }

  private fun createManager(
    talkSpeakClient: TalkSpeechSynthesizing = TalkSpeakClient(requestDetailed = { _, _, _ -> error("session missing") }),
    talkAudioPlayer: TalkAudioPlaying? = null,
    scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Default),
    isConnected: () -> Boolean = { true },
    onBeforeSpeak: suspend () -> Unit = {},
    onAfterSpeak: suspend () -> Unit = {},
    onStoppedByRelay: (isCurrent: () -> Boolean) -> Unit = {},
    realtimeCaptureDispatcher: CoroutineDispatcher = Dispatchers.IO,
    realtimePlaybackDispatcher: CoroutineDispatcher = Dispatchers.IO,
  ): TalkModeManager {
    val app = RuntimeEnvironment.getApplication()
    val session =
      GatewaySession(
        scope = CoroutineScope(SupervisorJob() + Dispatchers.Default),
        identityStore = testDeviceIdentityStore(app),
        deviceAuthStore = DeviceAuthStore(SecurePrefs(app, app.getSharedPreferences("talk-mode-test-${System.nanoTime()}", 0))),
        onConnected = {},
        onDisconnected = {},
        onEvent = { _, _ -> },
      )
    return TalkModeManager(
      context = app,
      scope = scope,
      session = session,
      isConnected = isConnected,
      onBeforeSpeak = onBeforeSpeak,
      onAfterSpeak = onAfterSpeak,
      captureRelayStopNotification = { onStoppedByRelay },
      talkSpeakClient = talkSpeakClient,
      talkAudioPlayer = talkAudioPlayer ?: TalkAudioPlayer(app),
      realtimeCaptureDispatcher = realtimeCaptureDispatcher,
      realtimePlaybackDispatcher = realtimePlaybackDispatcher,
    ).also { setPrivateField(it, "relayStopNotification", onStoppedByRelay) }
  }

  private fun createRealtimeManager(): TalkModeManager = createManager().also { installRealtimeSession(it, "relay-1") }

  private suspend fun TestScope.withMain(
    dispatcher: CoroutineDispatcher = StandardTestDispatcher(testScheduler),
    cleanup: () -> Unit = {},
    block: suspend () -> Unit,
  ) {
    Dispatchers.setMain(dispatcher)
    try {
      block()
    } finally {
      cleanup()
      Dispatchers.resetMain()
    }
  }

  private fun TalkModeManager.transcript(
    role: String,
    text: String,
    final: Boolean = false,
  ) = handleGatewayEvent("talk.event", realtimeTranscriptPayload(role, text, final))

  private fun TalkModeManager.realtimeEvent(payload: String) = handleGatewayEvent("talk.event", payload)

  private fun installSpeechRecognitionService() {
    val app = RuntimeEnvironment.getApplication()
    shadowOf(app).grantPermissions(Manifest.permission.RECORD_AUDIO)
    val speechService = ComponentName(app, "TestSpeechRecognitionService")
    shadowOf(app.packageManager).apply {
      addServiceIfNotPresent(speechService)
      addIntentFilterForService(speechService, IntentFilter(RecognitionService.SERVICE_INTERFACE))
    }
  }

  @Suppress("UNCHECKED_CAST")
  private fun playbackGeneration(manager: TalkModeManager) = readPrivateField(manager, "playbackGeneration") as AtomicLong

  private fun installRealtimeSession(
    manager: TalkModeManager,
    id: String?,
    onRequest: (String, String?) -> Unit = { _, _ -> },
  ) {
    setPrivateField(manager, "realtimeSessionId", id)
    val owner =
      if (id == null) {
        null
      } else {
        val lease =
          GatewaySession.RequestLease("synthetic-gateway") { method, paramsJson, _, enqueue ->
            enqueue { onRequest(method, paramsJson) }
            "{}"
          }
        val method = TalkModeManager::class.java.getDeclaredMethod("createRealtimePlayoutSession", String::class.java, GatewaySession.RequestLease::class.java)
        method.isAccessible = true
        method.invoke(manager, id, lease)
      }
    setPrivateField(manager, "realtimePlayoutSession", owner)
  }

  private fun setPrivateField(
    target: Any,
    name: String,
    value: Any?,
  ) {
    val field = target.javaClass.getDeclaredField(name)
    field.isAccessible = true
    field.set(target, value)
  }

  private fun readPrivateField(
    target: Any,
    name: String,
  ): Any? {
    val field = target.javaClass.getDeclaredField(name)
    field.isAccessible = true
    return field.get(target)
  }

  private fun setTalkFailure(
    manager: TalkModeManager,
    text: NativeText,
  ) {
    val method = manager.javaClass.getDeclaredMethod("setTalkFailure", NativeText::class.java)
    method.isAccessible = true
    method.invoke(manager, text)
  }

  @Suppress("UNCHECKED_CAST")
  private fun <T> setMutableStateFlow(
    target: Any,
    name: String,
    value: T,
  ) {
    (readPrivateField(target, name) as MutableStateFlow<T>).value = value
  }

  private fun shouldAppendRealtimeCapturedFrame(
    manager: TalkModeManager,
    length: Int,
  ): Boolean {
    val method =
      manager.javaClass.getDeclaredMethod(
        "shouldAppendRealtimeCapturedFrame",
        Int::class.javaPrimitiveType,
      )
    method.isAccessible = true
    return method.invoke(manager, length) as Boolean
  }

  private fun recognitionListener(
    manager: TalkModeManager,
    captureId: String?,
  ): RecognitionListener {
    val owner =
      (readPrivateField(manager, "recognizer") as? SpeechRecognizer)
        ?: SpeechRecognizer.createSpeechRecognizer(RuntimeEnvironment.getApplication()).also { setPrivateField(manager, "recognizer", it) }
    val method = manager.javaClass.getDeclaredMethod("recognitionListener", String::class.java, SpeechRecognizer::class.java)
    method.isAccessible = true
    return method.invoke(manager, captureId, owner) as RecognitionListener
  }

  private fun silenceSegmentedRung(): Any {
    val clazz = Class.forName("ai.openclaw.app.voice.PushToTalkRecognitionRung\$SilenceSegmented")
    return requireNotNull(clazz.getField("INSTANCE").get(null))
  }

  private fun chatFinalPayload(
    runId: String,
    text: String,
    role: String = "assistant",
  ): String = """{"runId":"$runId","sessionKey":"main","state":"final","message":{"role":"$role","content":[{"type":"text","text":"$text"}]}}"""

  private fun realtimeTranscriptPayload(
    role: String,
    text: String,
    final: Boolean = false,
  ): String = """{"relaySessionId":"relay-1","type":"transcript","role":"$role","text":"$text","final":$final}"""
}

private data class RealtimePlaybackProof(
  val manager: TalkModeManager,
  val scope: CoroutineScope,
  val scheduler: TestCoroutineScheduler,
  val synthesizer: FakeTalkSpeechSynthesizer,
  val player: FakeTalkAudioPlayer,
  val writes: List<Triple<AudioTrack, ByteArray, AudioFormat>>,
  val session: GatewaySession,
  val drainCancelledCapture: () -> Unit,
  val callbackDepth: () -> Int,
)

private class FakeTalkSpeechSynthesizer : TalkSpeechSynthesizing {
  val requested = CompletableDeferred<Unit>()
  val result = CompletableDeferred<TalkSpeakResult>()

  override suspend fun synthesize(
    text: String,
    directive: TalkDirective?,
  ): TalkSpeakResult {
    requested.complete(Unit)
    return result.await()
  }
}

private class FakeTalkAudioPlayer : TalkAudioPlaying {
  val started = CompletableDeferred<Unit>()
  val finished = CompletableDeferred<Unit>()
  var stopped = false
  var playCalls = 0
    private set
  var stopCalls = 0
    private set

  override suspend fun play(audio: TalkSpeakAudio) {
    playCalls += 1
    started.complete(Unit)
    finished.await()
  }

  override fun stop() {
    stopCalls += 1
    stopped = true
  }
}

@org.robolectric.annotation.Implements(AudioTrack::class)
class DeadRealtimeAudioTrack : ShadowAudioTrack() {
  @org.robolectric.annotation.Implementation(minSdk = 23)
  override fun native_write_byte(
    audioData: ByteArray,
    offsetInBytes: Int,
    sizeInBytes: Int,
    format: Int,
    isBlocking: Boolean,
  ): Int = AudioTrack.ERROR_DEAD_OBJECT
}
