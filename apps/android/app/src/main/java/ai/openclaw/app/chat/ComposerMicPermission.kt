package ai.openclaw.app.chat

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.selects.select

internal class ComposerMicPermission {
  private val cancelled = CompletableDeferred<Unit>()

  suspend fun await(requestPermission: suspend () -> Boolean): Boolean =
    coroutineScope {
      if (cancelled.isCompleted) return@coroutineScope false
      val request = async(start = CoroutineStart.UNDISPATCHED) { requestPermission() }
      select {
        cancelled.onAwait {
          request.cancel()
          false
        }
        request.onAwait { it }
      }
    }

  fun cancel() {
    cancelled.complete(Unit)
  }
}
