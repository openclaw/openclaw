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
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject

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
  /** A Gateway refuses the whole subscription when this person may not receive approvals. */
  private val approvalsAllowed: () -> Boolean = { false },
  private val onApprovalReplay: (JsonObject) -> Unit = {},
) {
  private data class Target(
    val gatewayId: String?,
    val sessionKey: String,
    val agentId: String?,
    val approvals: Boolean = false,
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
    val target = Target(gatewayId, sessionKey, agentId, approvals = approvalsAllowed())
    synchronized(stateLock) { wanted = target }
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

  /** Who may receive approvals is known only after the profile loads, when the chat may already be subscribed. */
  suspend fun refreshApprovals() {
    val target = synchronized(stateLock) { wanted } ?: return
    if (target.approvals != approvalsAllowed()) ensure(target.gatewayId, target.sessionKey, target.agentId)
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
      val sameChat = target != null && previous == target.copy(approvals = previous?.approvals == true)
      if (previous != null && !sameChat && (target == null || previous.gatewayId == target.gatewayId)) {
        // Best effort: a stale observer only keeps delivering bodies until the connection ends.
        call(previous, UNSUBSCRIBE)
      }
      if (target == null) return@withLock true
      var failure = call(target, SUBSCRIBE)
      // Reading the chat matters more than its approval notices.
      if (failure is GatewayRequestRejected && target.approvals) failure = call(target.copy(approvals = false), SUBSCRIBE)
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
        if (method == SUBSCRIBE && target.approvals) put("includeApprovals", JsonPrimitive(true))
      }
    return try {
      val response = request(target.gatewayId, method, params.toString())
      if (method == SUBSCRIBE && target.approvals) {
        runCatching { Json.parseToJsonElement(response).jsonObject["approvalReplay"] as? JsonObject }.getOrNull()?.let(onApprovalReplay)
      }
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
