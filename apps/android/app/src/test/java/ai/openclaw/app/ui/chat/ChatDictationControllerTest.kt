package ai.openclaw.app.ui.chat

import android.speech.SpeechRecognizer
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class ChatDictationControllerTest {
  private class FakeRecognizer(
    override var isAvailable: Boolean = true,
    private val onCancel: () -> Unit = {},
  ) : ChatDictationRecognizer {
    var listener: ((ChatDictationRecognitionEvent) -> Unit)? = null
    var startCount = 0
    var finishCount = 0
    var cancelCount = 0
    var destroyCount = 0

    override fun start(onEvent: (ChatDictationRecognitionEvent) -> Unit) {
      startCount += 1
      listener = onEvent
    }

    override fun finish() {
      finishCount += 1
    }

    override fun cancel() {
      cancelCount += 1
      onCancel()
      listener = null
    }

    override fun destroy() {
      destroyCount += 1
      listener = null
    }

    fun emit(event: ChatDictationRecognitionEvent) {
      listener?.invoke(event)
    }
  }

  private class FakeTimeouts {
    val pending = mutableListOf<Pair<Long, () -> Unit>>()
    var cancelled = 0

    val scheduler: ChatDictationTimeoutScheduler = { delayMillis, action ->
      val entry = delayMillis to action
      pending += entry
      val cancel: () -> Unit = { if (pending.remove(entry)) cancelled += 1 }
      cancel
    }

    fun fireAll() {
      val due = pending.toList()
      pending.clear()
      due.forEach { (_, action) -> action() }
    }
  }

  @Test
  fun finalTranscriptCompletesAndReleasesTheMicrophone() =
    runTest {
      val recognizer = FakeRecognizer()
      var acquired = 0
      var released = 0
      val controller =
        controller(
          recognizer = recognizer,
          acquireMic = {
            acquired += 1
            true
          },
          releaseMic = { released += 1 },
        )

      val result = async { controller.start() }
      runCurrent()
      assertEquals(ChatDictationState.Starting, controller.state.value)
      recognizer.emit(ChatDictationRecognitionEvent.Ready)
      assertEquals(ChatDictationState.Listening, controller.state.value)
      recognizer.emit(ChatDictationRecognitionEvent.PartialTranscript(" hello "))
      assertEquals("hello", controller.partialTranscript.value)
      assertFalse(result.isCompleted)
      recognizer.emit(ChatDictationRecognitionEvent.EndOfSpeech)
      assertEquals(ChatDictationState.Transcribing, controller.state.value)
      recognizer.emit(ChatDictationRecognitionEvent.Ready)
      assertEquals(ChatDictationState.Transcribing, controller.state.value)
      assertEquals(0, released)

      recognizer.emit(ChatDictationRecognitionEvent.Transcript("  hello world  "))

      assertEquals("hello world", result.await())
      assertEquals(ChatDictationState.Idle, controller.state.value)
      assertEquals("", controller.partialTranscript.value)
      assertEquals(1, acquired)
      assertEquals(1, released)
    }

  @Test
  fun finalTranscriptRetiresTheRecognizerBeforeReleasingTheMicrophone() =
    runTest {
      val terminalOrder = mutableListOf<String>()
      val recognizer = FakeRecognizer(onCancel = { terminalOrder += "recognizer" })
      val controller =
        controller(
          recognizer = recognizer,
          releaseMic = { terminalOrder += "microphone" },
        )
      val result = async { controller.start() }
      runCurrent()

      recognizer.emit(ChatDictationRecognitionEvent.Transcript("done"))

      assertEquals("done", result.await())
      assertEquals(listOf("recognizer", "microphone"), terminalOrder)
    }

  @Test
  fun finishRequestsAPlatformFinalResult() =
    runTest {
      val recognizer = FakeRecognizer()
      val controller = controller(recognizer)
      val result = async { controller.start() }
      runCurrent()

      recognizer.emit(ChatDictationRecognitionEvent.Ready)
      controller.finish()
      assertEquals(ChatDictationState.Transcribing, controller.state.value)
      recognizer.emit(ChatDictationRecognitionEvent.Transcript("done"))

      assertEquals(1, recognizer.finishCount)
      assertEquals("done", result.await())
    }

  @Test
  fun cancellingFinalizationClearsPreviewAndRejectsLateCallbacksAfterRestart() =
    runTest {
      val recognizer = FakeRecognizer()
      var released = 0
      val controller = controller(recognizer, releaseMic = { released += 1 })
      val cancelled = async { controller.start() }
      runCurrent()
      val oldListener = requireNotNull(recognizer.listener)
      recognizer.emit(ChatDictationRecognitionEvent.Ready)
      recognizer.emit(ChatDictationRecognitionEvent.PartialTranscript("old draft"))
      controller.finish()
      assertNull(controller.start())
      assertEquals(1, recognizer.startCount)
      controller.finish()
      assertNull(cancelled.await())
      assertEquals("", controller.partialTranscript.value)
      assertEquals(1, released)

      val restarted = async { controller.start() }
      runCurrent()
      oldListener(ChatDictationRecognitionEvent.Ready)
      oldListener(ChatDictationRecognitionEvent.PartialTranscript("stale draft"))
      oldListener(ChatDictationRecognitionEvent.Transcript("stale result"))
      assertEquals(ChatDictationState.Starting, controller.state.value)
      assertEquals("", controller.partialTranscript.value)
      recognizer.emit(ChatDictationRecognitionEvent.Transcript("new result"))
      assertEquals("new result", restarted.await())
      assertEquals(2, released)
    }

  @Test
  fun finishDuringPermissionRequestCancelsBeforeRecognitionStarts() =
    runTest {
      val recognizer = FakeRecognizer()
      val permission = CompletableDeferred<Boolean>()
      val controller =
        controller(
          recognizer = recognizer,
          requestPermission = { permission.await() },
        )
      val result = async { controller.start() }
      runCurrent()

      controller.finish()
      permission.complete(true)
      runCurrent()

      assertNull(result.await())
      assertEquals(0, recognizer.startCount)
      assertEquals(ChatDictationState.Idle, controller.state.value)
    }

  @Test
  fun cancelCompletesWithoutTranscriptAndReleasesTheMicrophone() =
    runTest {
      val recognizer = FakeRecognizer()
      var released = 0
      val controller = controller(recognizer = recognizer, releaseMic = { released += 1 })
      val result = async { controller.start() }
      runCurrent()

      controller.cancel()

      assertNull(result.await())
      assertEquals(ChatDictationState.Idle, controller.state.value)
      assertEquals(1, released)
    }

  @Test
  fun ownerCancellationDuringPermissionRequestCannotStartRecognition() =
    runTest {
      val recognizer = FakeRecognizer()
      val permission = CompletableDeferred<Boolean>()
      val controller =
        ChatDictationController(
          recognizer = recognizer,
          requestPermission = { permission.await() },
          acquireMic = { true },
          releaseMic = {},
          scheduleTimeout = FakeTimeouts().scheduler,
        )
      val result = async { controller.start() }
      runCurrent()

      controller.cancel()
      permission.complete(true)
      runCurrent()

      assertNull(result.await())
      assertEquals(0, recognizer.startCount)
      assertEquals(ChatDictationState.Idle, controller.state.value)
    }

  @Test
  fun cancelledPermissionRequestCannotTakeOverARestartedAttempt() =
    runTest {
      val recognizer = FakeRecognizer()
      val firstPermission = CompletableDeferred<Boolean>()
      val secondPermission = CompletableDeferred<Boolean>()
      var permissionRequestCount = 0
      val controller =
        ChatDictationController(
          recognizer = recognizer,
          requestPermission = {
            permissionRequestCount += 1
            if (permissionRequestCount == 1) firstPermission.await() else secondPermission.await()
          },
          acquireMic = { true },
          releaseMic = {},
          scheduleTimeout = FakeTimeouts().scheduler,
        )

      val cancelledAttempt = async { controller.start() }
      runCurrent()
      controller.cancel()
      val replacementAttempt = async { controller.start() }
      runCurrent()

      assertTrue(cancelledAttempt.isCompleted)
      firstPermission.complete(true)
      runCurrent()
      assertNull(cancelledAttempt.await())
      assertEquals(0, recognizer.startCount)
      assertEquals(ChatDictationState.Starting, controller.state.value)

      secondPermission.complete(true)
      runCurrent()
      assertEquals(1, recognizer.startCount)
      recognizer.emit(ChatDictationRecognitionEvent.Transcript("replacement"))

      assertEquals("replacement", replacementAttempt.await())
      assertEquals(ChatDictationState.Idle, controller.state.value)
    }

  @Test
  fun lateCoroutineCancellationCannotStopReplacementDictation() =
    runTest {
      for (waitingForPermission in listOf(true, false)) {
        val recognizer = FakeRecognizer()
        val permission = CompletableDeferred<Boolean>()
        var permissionRequests = 0
        var released = 0
        val controller =
          controller(
            recognizer = recognizer,
            requestPermission = {
              permissionRequests += 1
              if (waitingForPermission && permissionRequests == 1) permission.await() else true
            },
            releaseMic = { released += 1 },
          )
        try {
          val retired = async { controller.start() }
          runCurrent()
          controller.cancel()
          retired.cancel()

          // Admit the replacement before dispatching the old coroutine's cancellation.
          val replacement = async(start = CoroutineStart.UNDISPATCHED) { controller.start() }
          recognizer.emit(ChatDictationRecognitionEvent.Ready)
          runCurrent()

          assertTrue(retired.isCancelled)
          assertEquals(ChatDictationState.Listening, controller.state.value)
          assertFalse(replacement.isCompleted)
          assertEquals(if (waitingForPermission) 0 else 1, released)
          recognizer.emit(ChatDictationRecognitionEvent.Transcript("replacement"))
          assertEquals("replacement", replacement.await())
          assertEquals(if (waitingForPermission) 1 else 2, released)
        } finally {
          controller.destroy()
        }
      }
    }

  @Test
  fun unavailableRecognizerFailsBeforeRequestingPermission() =
    runTest {
      val recognizer = FakeRecognizer(isAvailable = false)
      var permissionRequests = 0
      val controller =
        controller(
          recognizer = recognizer,
          requestPermission = {
            permissionRequests += 1
            true
          },
        )

      assertNull(controller.start())
      assertEquals(ChatDictationState.Failure(ChatDictationFailure.Unavailable), controller.state.value)
      assertEquals(0, permissionRequests)
      assertEquals(0, recognizer.startCount)
    }

  @Test
  fun permissionDenialIsVisibleAndDoesNotAcquireTheMicrophone() =
    runTest {
      val recognizer = FakeRecognizer()
      var acquireCount = 0
      val controller =
        controller(
          recognizer = recognizer,
          requestPermission = { false },
          acquireMic = {
            acquireCount += 1
            true
          },
        )

      assertNull(controller.start())
      assertEquals(ChatDictationState.Failure(ChatDictationFailure.PermissionRequired), controller.state.value)
      assertEquals(0, acquireCount)
    }

  @Test
  fun microphoneContentionIsVisibleAndDoesNotStartRecognition() =
    runTest {
      val recognizer = FakeRecognizer()
      val controller = controller(recognizer = recognizer, acquireMic = { false })

      assertNull(controller.start())
      assertEquals(ChatDictationState.Failure(ChatDictationFailure.Busy), controller.state.value)
      assertEquals(0, recognizer.startCount)
    }

  @Test
  fun platformErrorReleasesTheMicrophoneAndMapsTheFailure() =
    runTest {
      val recognizer = FakeRecognizer()
      var released = 0
      val controller = controller(recognizer = recognizer, releaseMic = { released += 1 })
      val result = async { controller.start() }
      runCurrent()

      recognizer.emit(ChatDictationRecognitionEvent.Error(SpeechRecognizer.ERROR_NETWORK))

      assertNull(result.await())
      assertEquals(ChatDictationState.Failure(ChatDictationFailure.Network), controller.state.value)
      assertEquals(1, released)
    }

  @Test
  fun destroyCancelsCaptureAndDestroysThePlatformRecognizer() =
    runTest {
      val recognizer = FakeRecognizer()
      val controller = controller(recognizer)
      val result = async { controller.start() }
      runCurrent()

      controller.destroy()

      assertNull(result.await())
      assertTrue(recognizer.cancelCount > 0)
      assertEquals(1, recognizer.destroyCount)
    }

  @Test
  fun stoppedDictationWithoutAFinalResultKeepsWhatWasHeard() =
    runTest {
      val recognizer = FakeRecognizer()
      val timeouts = FakeTimeouts()
      var released = 0
      val controller = controller(recognizer, releaseMic = { released += 1 }, timeouts = timeouts)
      val result = async { controller.start() }
      runCurrent()

      recognizer.emit(ChatDictationRecognitionEvent.Ready)
      recognizer.emit(ChatDictationRecognitionEvent.PartialTranscript("remind me tomorrow"))
      controller.finish()
      assertEquals(ChatDictationState.Transcribing, controller.state.value)
      assertEquals(listOf(CHAT_DICTATION_FINAL_RESULT_TIMEOUT_MS), timeouts.pending.map { it.first })

      timeouts.fireAll()

      assertEquals("remind me tomorrow", result.await())
      assertEquals(ChatDictationState.Idle, controller.state.value)
      assertEquals(1, released)
    }

  @Test
  fun stoppedDictationWithNothingHeardFailsVisiblyAfterTheTimeout() =
    runTest {
      val recognizer = FakeRecognizer()
      val timeouts = FakeTimeouts()
      val controller = controller(recognizer, timeouts = timeouts)
      val result = async { controller.start() }
      runCurrent()

      recognizer.emit(ChatDictationRecognitionEvent.Ready)
      recognizer.emit(ChatDictationRecognitionEvent.EndOfSpeech)
      assertEquals(1, timeouts.pending.size)

      timeouts.fireAll()

      assertNull(result.await())
      assertEquals(ChatDictationState.Failure(ChatDictationFailure.TimedOut), controller.state.value)
      assertTrue(recognizer.cancelCount > 0)
    }

  @Test
  fun aFinalResultCancelsTheTimeoutAndALateTimeoutIsIgnored() =
    runTest {
      val recognizer = FakeRecognizer()
      val timeouts = FakeTimeouts()
      val controller = controller(recognizer, timeouts = timeouts)
      val result = async { controller.start() }
      runCurrent()

      recognizer.emit(ChatDictationRecognitionEvent.Ready)
      recognizer.emit(ChatDictationRecognitionEvent.EndOfSpeech)
      val armed = timeouts.pending.single().second
      recognizer.emit(ChatDictationRecognitionEvent.Transcript("done"))

      assertEquals("done", result.await())
      assertEquals(0, timeouts.pending.size)
      assertEquals(1, timeouts.cancelled)

      armed()
      assertEquals(ChatDictationState.Idle, controller.state.value)
    }

  @Test
  fun languageErrorsAreReportedSeparatelyFromAMissingRecognizer() {
    assertEquals(ChatDictationFailure.LanguageNotInstalled, dictationFailureForError(SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE))
    assertEquals(ChatDictationFailure.LanguageUnsupported, dictationFailureForError(SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED))
    assertEquals(ChatDictationFailure.Generic, dictationFailureForError(SpeechRecognizer.ERROR_SERVER_DISCONNECTED))
  }

  @Test
  fun missingLanguageReportsDownloadingOnlyWhenThePlatformSaysSo() =
    runTest {
      val expected =
        mapOf(
          ChatDictationLanguageDownload.Pending to ChatDictationFailure.LanguageDownloading,
          ChatDictationLanguageDownload.Requested to ChatDictationFailure.LanguageDownloadRequested,
          ChatDictationLanguageDownload.NotRequested to ChatDictationFailure.LanguageNotInstalled,
        )
      for ((download, failure) in expected) {
        val recognizer = FakeRecognizer()
        var released = 0
        val controller = controller(recognizer, releaseMic = { released += 1 })
        val result = async { controller.start() }
        runCurrent()

        recognizer.emit(ChatDictationRecognitionEvent.LanguageNotInstalled(download))

        assertNull(result.await())
        assertEquals(ChatDictationState.Failure(failure), controller.state.value)
        assertTrue(failure in VOICE_NOTE_FALLBACK_FAILURES)
        assertEquals(1, released)
      }
    }

  @Test
  fun installedRequestedLanguageIsUsedAsIs() {
    assertEquals(
      OnDeviceDictationLanguage.Listen("en-GB"),
      chooseOnDeviceDictationLanguage("en-GB", installed = listOf("en-US", "en-GB"), pending = emptyList(), supported = listOf("en-GB")),
    )
  }

  @Test
  fun missingRegionalVariantFallsBackToAnInstalledVariantAndRequestsTheDownload() {
    assertEquals(
      OnDeviceDictationLanguage.Listen("en-US", downloadRequestedTag = "en-GB"),
      chooseOnDeviceDictationLanguage("en-GB", installed = listOf("en-US"), pending = emptyList(), supported = listOf("en-US", "en-GB", "de-DE")),
    )
    assertEquals(
      OnDeviceDictationLanguage.Listen("en-US"),
      chooseOnDeviceDictationLanguage("en-GB", installed = listOf("en-US"), pending = listOf("en-GB"), supported = listOf("en-GB")),
    )
  }

  @Test
  fun languageWithoutAnInstalledVariantReportsTheDownload() {
    assertEquals(
      OnDeviceDictationLanguage.Downloading("de-DE", requestDownload = true),
      chooseOnDeviceDictationLanguage("de-DE", installed = listOf("en-US"), pending = emptyList(), supported = listOf("en-US", "de-DE")),
    )
    assertEquals(
      OnDeviceDictationLanguage.Downloading("de-DE", requestDownload = false),
      chooseOnDeviceDictationLanguage("de-AT", installed = listOf("en-US"), pending = listOf("de-DE"), supported = listOf("de-DE")),
    )
  }

  @Test
  fun unsupportedLanguageAndEmptySupportListsAreDistinguished() {
    assertEquals(
      OnDeviceDictationLanguage.Unsupported,
      chooseOnDeviceDictationLanguage("ga-IE", installed = listOf("en-US"), pending = emptyList(), supported = listOf("en-US", "de-DE")),
    )
    assertEquals(
      OnDeviceDictationLanguage.Listen("en-GB"),
      chooseOnDeviceDictationLanguage("en-GB", installed = emptyList(), pending = emptyList(), supported = emptyList()),
    )
  }

  @Test
  fun platformTagsWithUnderscoresMatch() {
    assertEquals(
      OnDeviceDictationLanguage.Listen("en_GB"),
      chooseOnDeviceDictationLanguage("en-GB", installed = listOf("en_GB"), pending = emptyList(), supported = emptyList()),
    )
  }

  private fun controller(
    recognizer: FakeRecognizer,
    requestPermission: suspend () -> Boolean = { true },
    acquireMic: () -> Boolean = { true },
    releaseMic: () -> Unit = {},
    timeouts: FakeTimeouts = FakeTimeouts(),
  ): ChatDictationController =
    ChatDictationController(
      recognizer = recognizer,
      requestPermission = requestPermission,
      acquireMic = acquireMic,
      releaseMic = releaseMic,
      scheduleTimeout = timeouts.scheduler,
    )
}
