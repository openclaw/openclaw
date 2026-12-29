package ai.openclaw.app.voice

import ai.openclaw.wear.shared.OperationTimeoutSettings
import android.content.Context
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowSystemClock
import java.time.Duration

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class TalkHistoryPollingTest {
  @Test
  fun anAdmittedHistoryReadCanOutlastOnlyAnUnsetParent() =
    runTest {
      suspend fun checkRead(
        settings: String,
        atMs: Long,
        expectReply: Boolean,
        completed: Boolean = true,
      ) {
        withTimeoutPreferences(settings) {
          val reply = CompletableDeferred<String>()
          var reads = 0
          val result =
            async(start = CoroutineStart.UNDISPATCHED) {
              pollTalkHistory(completed) {
                reads++
                reply.await()
              }
            }
          advanceClocks(atMs - 1)
          assertFalse(settings, result.isCompleted)
          advanceClocks(1)
          assertEquals(settings, !expectReply, result.isCompleted)
          reply.complete("spoken reply")
          runCurrent()
          assertEquals(settings, if (expectReply) "spoken reply" else null, result.await())
          assertEquals(settings, 1, reads)
        }
      }

      checkRead("{}", 13_000, expectReply = true)
      checkRead("""{"voiceHistory":1000}""", 1_000, expectReply = false)
      checkRead("""{"voiceHistory":12000}""", 12_000, expectReply = false)
      checkRead("""{"voiceHistory":20000}""", 13_000, expectReply = true)
      checkRead("""{"voiceHistory":1000,"voiceHistoryRecovery":2000}""", 2_000, expectReply = false, completed = false)
    }

  @Test
  fun anEmptyLateReadDoesNotStartAnotherAfterTheDefaultWindow() =
    runTest {
      withTimeoutPreferences("{}") {
        val reply = CompletableDeferred<String?>()
        var reads = 0
        val result =
          async(start = CoroutineStart.UNDISPATCHED) {
            pollTalkHistory(true) {
              if (++reads == 1) reply.await() else "unexpected extra read"
            }
          }
        advanceClocks(13_000)
        assertFalse(result.isCompleted)
        reply.complete(null)
        runCurrent()
        assertTrue(result.isCompleted)
        assertEquals(null, result.await())
        assertEquals(1, reads)
      }
    }

  @Test
  fun retryUsesOnlyTheRestOfTheConfiguredParent() =
    runTest {
      withTimeoutPreferences("""{"voiceHistory":1000}""") {
        val first = CompletableDeferred<String?>()
        val second = CompletableDeferred<String?>()
        var reads = 0
        val result =
          async(start = CoroutineStart.UNDISPATCHED) {
            pollTalkHistory(true) {
              if (++reads == 1) first.await() else second.await()
            }
          }
        advanceClocks(500)
        first.complete(null)
        runCurrent()
        advanceClocks(300)
        assertEquals(2, reads)
        advanceClocks(199)
        assertFalse(result.isCompleted)
        advanceClocks(1)
        assertTrue(result.isCompleted)
        assertEquals(null, result.await())
      }
    }

  private fun TestScope.advanceClocks(ms: Long) {
    ShadowSystemClock.advanceBy(Duration.ofMillis(ms))
    advanceTimeBy(ms)
    runCurrent()
  }

  private suspend fun withTimeoutPreferences(
    settings: String,
    block: suspend () -> Unit,
  ) {
    val store = RuntimeEnvironment.getApplication().getSharedPreferences("talk-history-timeouts", Context.MODE_PRIVATE)
    OperationTimeoutSettings.install(store, watch = false)
    try {
      assertTrue(OperationTimeoutSettings.save(settings))
      block()
    } finally {
      OperationTimeoutSettings.save("{}")
    }
  }
}
