package ai.openclaw.app.idv2

import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlin.coroutines.coroutineContext

internal suspend fun <T> awaitV2Native(
  cancel: suspend () -> Unit,
  discard: suspend (T) -> Unit = {},
  operation: suspend () -> T,
): T {
  var delivered: Result<T>? = null
  try {
    return coroutineScope {
      val caller = coroutineContext
      val cancellation =
        launch(start = CoroutineStart.UNDISPATCHED) {
          try {
            awaitCancellation()
          } finally {
            if (!caller[kotlinx.coroutines.Job]!!.isActive) {
              withContext(NonCancellable) { runCatching { cancel() } }
            }
          }
        }
      try {
        withContext(NonCancellable) {
          operation().also { delivered = Result.success(it) }
        }
        caller.ensureActive()
        checkNotNull(delivered).getOrThrow()
      } finally {
        withContext(NonCancellable) { cancellation.cancelAndJoin() }
      }
    }
  } catch (error: Throwable) {
    withContext(NonCancellable) { delivered?.onSuccess { discard(it) } }
    coroutineContext.ensureActive()
    throw error
  }
}
