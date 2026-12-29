package ai.openclaw.app.chat

import ai.openclaw.app.gateway.GatewayRequestRejected
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject

/**
 * Keeps one exact `sessions.messages.subscribe` for the visible chat session.
 *
 * Roster `session.message` frames omit bodies the client did not subscribe to (custom-role
 * records in particular), so the open chat subscribes before each history read. The Gateway
 * drops subscriptions with the connection; [reset] forgets them on disconnect so the next read
 * subscribes again.
 */
internal class ChatSessionMessageSubscription(
  private val request: suspend (gatewayId: String?, method: String, paramsJson: String) -> String,
  private val methodAdvertised: (method: String) -> Boolean?,
) {
  private data class Target(
    val gatewayId: String?,
    val sessionKey: String,
    val agentId: String,
  )

  private val lane = Mutex()
  private val stateLock = Any()
  private var connection = 0L
  private var current: Target? = null

  suspend fun ensure(
    gatewayId: String?,
    sessionKey: String,
    agentId: String,
  ) {
    if (methodAdvertised(SUBSCRIBE) == false) return
    val target = Target(gatewayId, sessionKey, agentId)
    lane.withLock {
      val (epoch, previous) =
        synchronized(stateLock) {
          if (current == target) return
          connection to current.also { current = null }
        }
      if (previous != null && previous.gatewayId == gatewayId) {
        // Best effort: a stale observer only keeps delivering bodies until the connection ends.
        call(previous, UNSUBSCRIBE)
      }
      if (call(target, SUBSCRIBE)) {
        synchronized(stateLock) { if (connection == epoch) current = target }
      }
    }
  }

  /** The Gateway dropped every subscription with the connection. */
  fun reset() {
    synchronized(stateLock) {
      connection += 1
      current = null
    }
  }

  private suspend fun call(
    target: Target,
    method: String,
    includeLiveToolOutput: Boolean = method == SUBSCRIBE,
  ): Boolean {
    val params =
      buildJsonObject {
        put("key", JsonPrimitive(target.sessionKey))
        put("agentId", JsonPrimitive(target.agentId))
        put("subscriptionId", JsonPrimitive(SUBSCRIPTION_ID))
        if (includeLiveToolOutput) put("includeLiveToolOutput", JsonPrimitive(true))
      }
    return try {
      request(target.gatewayId, method, params.toString())
      true
    } catch (err: CancellationException) {
      throw err
    } catch (err: GatewayRequestRejected) {
      if (
        !includeLiveToolOutput || err.gatewayError.code != "INVALID_REQUEST" ||
        err.gatewayError.message != "invalid sessions.messages.subscribe params: at root: unexpected property 'includeLiveToolOutput'"
      ) {
        return false
      }
      call(target, method, includeLiveToolOutput = false)
    } catch (_: Throwable) {
      // History still loads; live custom rows appear on the next history read.
      false
    }
  }

  private companion object {
    const val SUBSCRIBE = "sessions.messages.subscribe"
    const val UNSUBSCRIBE = "sessions.messages.unsubscribe"
    const val SUBSCRIPTION_ID = "android-chat"
  }
}
