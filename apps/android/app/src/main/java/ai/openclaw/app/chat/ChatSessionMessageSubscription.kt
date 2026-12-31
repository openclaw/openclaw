package ai.openclaw.app.chat

import ai.openclaw.app.gateway.GatewayRequestOutcomeUnknown
import ai.openclaw.app.gateway.GatewayRequestRejected
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject

/**
 * Keeps one exact `sessions.messages.subscribe` for a chat session.
 *
 * Roster `session.message` frames omit bodies the client did not subscribe to (custom-role
 * records in particular), and live reply text only reaches subscribed sessions, so the open chat
 * subscribes before each history read. The Gateway drops subscriptions with the connection;
 * [reset] forgets them on disconnect so the next read subscribes again.
 */
internal class ChatSessionMessageSubscription(
  private val scope: CoroutineScope,
  private val subscriptionId: String,
  private val request: suspend (gatewayId: String?, method: String, paramsJson: String) -> String,
  private val methodAdvertised: (method: String) -> Boolean?,
) {
  private data class Target(
    val gatewayId: String?,
    val sessionKey: String,
    val agentId: String?,
  )

  private val lane = Mutex()
  private val stateLock = Any()
  private var connection = 0L
  private var wanted: Target? = null
  private var current: Target? = null
  private var retry: Job? = null

  suspend fun ensure(
    gatewayId: String?,
    sessionKey: String,
    agentId: String?,
  ) {
    if (methodAdvertised(SUBSCRIBE) == false) return
    synchronized(stateLock) { wanted = Target(gatewayId, sessionKey, agentId) }
    if (settle()) return
    synchronized(stateLock) {
      retry?.cancel()
      retry =
        scope.launch {
          for (waitMs in RETRY_DELAYS_MS) {
            delay(waitMs)
            if (settle()) return@launch
          }
        }
    }
  }

  suspend fun release() {
    synchronized(stateLock) { wanted = null }
    settle()
  }

  /** The Gateway dropped every subscription with the connection. */
  fun reset() {
    synchronized(stateLock) {
      connection += 1
      wanted = null
      current = null
    }
  }

  private suspend fun settle(): Boolean =
    lane.withLock {
      val (epoch, target, previous) =
        synchronized(stateLock) {
          if (current == wanted) return@withLock true
          Triple(connection, wanted, current.also { current = null })
        }
      if (previous != null && (target == null || previous.gatewayId == target.gatewayId)) {
        // Best effort: a stale observer only keeps delivering bodies until the connection ends.
        call(previous, UNSUBSCRIBE)
      }
      if (target == null) return@withLock true
      val failure = call(target, SUBSCRIBE)
      synchronized(stateLock) {
        if (failure == null && connection == epoch) current = target
        val reachedGateway = failure is GatewayRequestRejected || failure is GatewayRequestOutcomeUnknown
        connection != epoch || !reachedGateway
      }
    }

  private suspend fun call(
    target: Target,
    method: String,
  ): Throwable? {
    val params =
      buildJsonObject {
        put("key", JsonPrimitive(target.sessionKey))
        target.agentId?.let { put("agentId", JsonPrimitive(it)) }
        put("subscriptionId", JsonPrimitive(subscriptionId))
      }
    return try {
      request(target.gatewayId, method, params.toString())
      null
    } catch (err: CancellationException) {
      throw err
    } catch (err: Throwable) {
      err
    }
  }

  private companion object {
    const val SUBSCRIBE = "sessions.messages.subscribe"
    const val UNSUBSCRIBE = "sessions.messages.unsubscribe"
    val RETRY_DELAYS_MS = longArrayOf(1_000, 2_000, 4_000, 8_000, 16_000)
  }
}
