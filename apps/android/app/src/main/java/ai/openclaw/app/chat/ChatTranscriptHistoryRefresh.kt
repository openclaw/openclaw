package ai.openclaw.app.chat

import ai.openclaw.app.gateway.GatewayRequestRejected
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

private const val OPEN_HISTORY_MAX_RETRIES = 5
private const val DEFAULT_REFUSAL_RETRY_DELAY_MS = 250

internal enum class ChatHistoryAccess { Unknown, Loaded, Refused }

private fun isRetryableRefusal(err: Throwable): Boolean =
  err is GatewayRequestRejected &&
    err.gatewayError.code == "UNAVAILABLE" &&
    err.gatewayError.details?.retryable == true

internal class HistoryOpenRetries {
  private var remaining = OPEN_HISTORY_MAX_RETRIES

  suspend fun <T> read(
    first: suspend () -> T,
    again: suspend () -> T,
  ): T {
    var request = first
    while (true) {
      try {
        return request()
      } catch (err: GatewayRequestRejected) {
        if (remaining == 0 || !isRetryableRefusal(err)) throw err
        remaining -= 1
        delay((err.gatewayError.retryAfterMs ?: DEFAULT_REFUSAL_RETRY_DELAY_MS).coerceIn(100, 2_000).toLong())
        request = again
      }
    }
  }
}

/** Runs one transcript read per owner; events during a read share one trailing read. */
internal class ChatTranscriptHistoryRefresh(
  private val scope: CoroutineScope,
  private val retryDelayMs: Long,
) {
  data class Owner(
    val sessionKey: String,
    val generation: Long,
    val gatewayScope: ChatCacheScope?,
    val agentId: String?,
    val defaultAgentRevision: Long? = null,
  )

  private class Pending(
    val owner: Owner,
  ) {
    var requested = true
    var job: Job? = null
  }

  private class Reading(
    val owner: Owner,
  ) {
    var readAgain = false
  }

  private var pending: Pending? = null
  private var reading: Reading? = null

  fun request(
    owner: Owner,
    isCurrent: () -> Boolean,
    refresh: suspend () -> Unit,
  ) {
    if (!isCurrent()) return
    val read =
      synchronized(this) {
        reading?.takeIf { it.owner == owner }?.let {
          // The active read may have started before this message was saved.
          it.readAgain = true
          return
        }
        Reading(owner).also { reading = it }
      }
    scope
      .launch {
        while (isCurrent()) {
          var refused = false
          runCatchingCancellable { refresh() }.onFailure { err ->
            refused = isRetryableRefusal(err)
          }
          // Recovery reads later, so it also covers events that arrived during the refused read.
          if (refused) queueRecovery(owner, isCurrent, refresh)
          val finished =
            synchronized(this@ChatTranscriptHistoryRefresh) {
              if (refused || !read.readAgain) {
                if (reading === read) reading = null
                true
              } else {
                read.readAgain = false
                false
              }
            }
          if (finished) break
        }
      }.invokeOnCompletion {
        synchronized(this) { if (reading === read) reading = null }
      }
  }

  private fun queueRecovery(
    owner: Owner,
    isCurrent: () -> Boolean,
    refresh: suspend () -> Unit,
  ) {
    val job =
      synchronized(this) {
        if (!isCurrent()) return
        pending?.takeIf { it.owner == owner }?.let {
          it.requested = true
          return
        }
        pending?.job?.cancel()
        val request = Pending(owner)
        pending = request
        scope
          .launch(start = CoroutineStart.LAZY) {
            try {
              while (isCurrent()) {
                val shouldRead =
                  synchronized(this@ChatTranscriptHistoryRefresh) read@{
                    if (pending !== request) return@read false
                    if (!request.requested) {
                      // Retire atomically so an event arriving as we finish starts a new reader.
                      pending = null
                      return@read false
                    }
                    request.requested = false
                    true
                  }
                if (!shouldRead) break
                delay(retryDelayMs)
                if (!isCurrent()) break
                runCatchingCancellable { refresh() }.onFailure { err ->
                  if (isRetryableRefusal(err)) {
                    // A worker refusal does not discharge a committed transcript invalidation.
                    synchronized(this@ChatTranscriptHistoryRefresh) { request.requested = true }
                  }
                }
              }
            } finally {
              synchronized(this@ChatTranscriptHistoryRefresh) {
                if (pending === request) pending = null
              }
            }
          }.also { request.job = it }
      }
    job.start()
  }
}
