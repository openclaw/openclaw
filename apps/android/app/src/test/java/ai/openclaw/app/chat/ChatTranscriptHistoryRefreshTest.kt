package ai.openclaw.app.chat

import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.gateway.GatewayErrorDetails
import ai.openclaw.app.gateway.GatewayRequestRejected
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.cancel
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

@OptIn(ExperimentalCoroutinesApi::class)
class ChatTranscriptHistoryRefreshTest {
  private fun refusal() =
    GatewayRequestRejected(
      ErrorShape("UNAVAILABLE", "busy", GatewayErrorDetails(null, false, null, retryable = true)),
    )

  @Test
  fun obsoleteInvalidationCannotCancelTheCurrentOwnersRecovery() =
    runTest {
      val refresh = ChatTranscriptHistoryRefresh(backgroundScope, 750)
      val current = ChatTranscriptHistoryRefresh.Owner("current", 2, ChatCacheScope("gateway", 1), "main")
      val obsolete = current.copy(sessionKey = "old", generation = 1)
      var reads = 0
      refresh.request(current, isCurrent = { true }, refresh = { if (++reads == 1) throw refusal() })
      runCurrent()
      refresh.request(obsolete, isCurrent = { false }, refresh = { error("obsolete owner read") })
      advanceTimeBy(750)
      runCurrent()
      assertEquals(2, reads)
    }

  @Test
  fun refusalsDuringRecoveryRequireOneTrailingRead() =
    runTest {
      val refresh = ChatTranscriptHistoryRefresh(backgroundScope, 750)
      val owner = ChatTranscriptHistoryRefresh.Owner("main", 1, ChatCacheScope("gateway", 1), "main")
      val firstRecovery = CompletableDeferred<Unit>()
      var recoveryReads = 0
      var first = true
      refresh.request(owner, isCurrent = { true }, refresh = {
        if (first) {
          first = false
          throw refusal()
        }
        recoveryReads += 1
        if (recoveryReads == 1) firstRecovery.await()
      })
      runCurrent()
      advanceTimeBy(750)
      runCurrent()
      assertEquals(1, recoveryReads)
      repeat(3) { refresh.request(owner, isCurrent = { true }, refresh = { throw refusal() }) }
      runCurrent()
      assertEquals(1, recoveryReads)
      firstRecovery.complete(Unit)
      runCurrent()
      advanceTimeBy(750)
      runCurrent()
      assertEquals(2, recoveryReads)
      advanceTimeBy(750)
      runCurrent()
      assertEquals(2, recoveryReads)
    }

  @Test
  fun overlappingNormalSuccessDoesNotDiscardQueuedRecovery() =
    runTest {
      val refresh = ChatTranscriptHistoryRefresh(backgroundScope, 750)
      val owner = ChatTranscriptHistoryRefresh.Owner("main", 1, ChatCacheScope("gateway", 1), "main")
      var refusedReads = 0
      var successfulReads = 0
      refresh.request(owner, isCurrent = { true }, refresh = { if (++refusedReads == 1) throw refusal() })
      runCurrent()
      refresh.request(owner, isCurrent = { true }, refresh = { successfulReads += 1 })
      runCurrent()
      assertEquals(1, successfulReads)
      assertEquals(1, refusedReads)
      advanceTimeBy(750)
      runCurrent()
      assertEquals(2, refusedReads)
    }

  @Test
  fun eventsDuringAReadShareOneTrailingRead() =
    runTest {
      val refresh = ChatTranscriptHistoryRefresh(backgroundScope, 750)
      val owner = ChatTranscriptHistoryRefresh.Owner("main", 1, ChatCacheScope("gateway", 1), "main")
      val firstRead = CompletableDeferred<Unit>()
      var reads = 0

      fun messageEvent() = refresh.request(owner, isCurrent = { true }, refresh = { if (++reads == 1) firstRead.await() })
      messageEvent()
      runCurrent()
      repeat(5) { messageEvent() }
      runCurrent()
      assertEquals(1, reads)
      firstRead.complete(Unit)
      runCurrent()
      assertEquals(2, reads)
      messageEvent()
      runCurrent()
      assertEquals(3, reads)
    }

  @Test
  fun aPublishedReadLetsTheNextOneStartWhileItSettles() =
    runTest {
      val refresh = ChatTranscriptHistoryRefresh(backgroundScope, 750)
      val owner = ChatTranscriptHistoryRefresh.Owner("main", 1, ChatCacheScope("gateway", 1), "main")
      val publish = CompletableDeferred<Unit>()
      val sessionList = CompletableDeferred<Unit>()
      var reads = 0

      fun messageEvent() =
        refresh.request(owner, isCurrent = { true }, refresh = { published ->
          if (++reads == 1) {
            publish.await()
            published()
            sessionList.await()
          }
        })
      messageEvent()
      runCurrent()
      messageEvent()
      runCurrent()
      assertEquals(1, reads)
      publish.complete(Unit)
      runCurrent()
      assertEquals(2, reads)
    }

  @Test
  fun aNewOwnerReadsWithoutWaitingForTheOldOne() =
    runTest {
      val refresh = ChatTranscriptHistoryRefresh(backgroundScope, 750)
      val old = ChatTranscriptHistoryRefresh.Owner("old", 1, ChatCacheScope("gateway", 1), "main")
      val current = old.copy(sessionKey = "current", generation = 2)
      val oldRead = CompletableDeferred<Unit>()
      var currentReads = 0
      refresh.request(old, isCurrent = { true }, refresh = { oldRead.await() })
      runCurrent()
      refresh.request(current, isCurrent = { true }, refresh = { currentReads += 1 })
      runCurrent()
      assertEquals(1, currentReads)
    }

  @Test
  fun anEventHoldingTheControllerLockCannotDeadlockWithARefusedRead() {
    val scope = CoroutineScope(Dispatchers.Default)
    val refresh = ChatTranscriptHistoryRefresh(scope, 750)
    val owner = ChatTranscriptHistoryRefresh.Owner("main", 1, ChatCacheScope("gateway", 1), "main")
    val controllerLock = Any()
    val readStarted = CountDownLatch(1)
    val eventHoldsLock = CountDownLatch(1)
    val recoveryWantsLock = CountDownLatch(1)
    var refused = false
    val isCurrent = {
      if (refused) recoveryWantsLock.countDown()
      synchronized(controllerLock) { true }
    }
    try {
      refresh.request(owner, isCurrent, refresh = {
        readStarted.countDown()
        eventHoldsLock.await(5, TimeUnit.SECONDS)
        refused = true
        throw refusal()
      })
      assertTrue(readStarted.await(5, TimeUnit.SECONDS))
      val eventFinished = CountDownLatch(1)
      thread(isDaemon = true) {
        synchronized(controllerLock) {
          eventHoldsLock.countDown()
          if (recoveryWantsLock.await(5, TimeUnit.SECONDS)) {
            refresh.request(owner, isCurrent = { true }, refresh = {})
            eventFinished.countDown()
          }
        }
      }
      assertTrue("the event is still waiting for the refused read", eventFinished.await(10, TimeUnit.SECONDS))
    } finally {
      scope.cancel()
    }
  }
}
