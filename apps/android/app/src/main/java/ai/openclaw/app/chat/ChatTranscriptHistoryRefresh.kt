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

/** Preserves independent history reads and coalesces recovery after worker refusals. */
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

  private var pending: Pending? = null

  fun request(
    owner: Owner,
    isCurrent: () -> Boolean,
    refresh: suspend () -> Unit,
  ) {
    if (!isCurrent()) return
    scope.launch {
      if (!isCurrent()) return@launch
      runCatchingCancellable { refresh() }.onFailure { err ->
        if (isRetryableRefusal(err)) queueRecovery(owner, isCurrent, refresh)
      }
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
