package ai.openclaw.app.chat

import ai.openclaw.app.asJsonStringOrNull
import ai.openclaw.app.gateway.GatewayRequestDefinitiveFailure
import ai.openclaw.app.gateway.GatewayRequestRejected
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull
import java.util.UUID

enum class ChatGoalStatus(
  val wireValue: String,
  internal val stoppedAtField: String?,
) {
  Active("active", null),
  Paused("paused", "pausedAt"),
  Blocked("blocked", "blockedAt"),
  UsageLimited("usage_limited", "usageLimitedAt"),
  BudgetLimited("budget_limited", "budgetLimitedAt"),
  Complete("complete", "completedAt"),
}

data class ChatGoal(
  val id: String,
  val objective: String,
  val status: ChatGoalStatus,
  val createdAtMs: Long,
  val updatedAtMs: Long,
  val tokensUsed: Long = 0,
  val tokenBudget: Long? = null,
  val latestNote: String? = null,
  val stoppedAtMs: Long? = null,
) {
  fun elapsedMs(nowMs: Long): Long = ((stoppedAtMs ?: nowMs) - createdAtMs).coerceAtLeast(0)
}

/** A goal shape this build does not know hides the goal, never the session row. */
internal fun parseChatGoal(element: JsonElement?): ChatGoal? {
  val goal = element as? JsonObject ?: return null

  fun number(key: String): Long? = (goal[key] as? JsonPrimitive)?.takeUnless { it.isString }?.doubleOrNull?.toLong()

  fun text(key: String): String? = goal[key].asJsonStringOrNull()?.trim()?.takeIf(String::isNotEmpty)
  val status = ChatGoalStatus.entries.firstOrNull { it.wireValue == text("status") } ?: return null
  val updatedAt = number("updatedAt") ?: return null
  return ChatGoal(
    id = text("id") ?: return null,
    objective = text("objective") ?: return null,
    status = status,
    createdAtMs = number("createdAt") ?: return null,
    updatedAtMs = updatedAt,
    tokensUsed = number("tokensUsed") ?: 0,
    tokenBudget = number("tokenBudget")?.takeIf { it > 0 },
    latestNote = text("lastStatusNote"),
    stoppedAtMs = status.stoppedAtField?.let { number(it) ?: updatedAt },
  )
}

sealed interface ChatGoalAction {
  data class Edit(
    val objective: String,
  ) : ChatGoalAction

  data object Pause : ChatGoalAction

  data object Resume : ChatGoalAction

  data object Delete : ChatGoalAction
}

enum class ChatGoalChangeState { Sending, Checking, Unconfirmed, NotSaved, Rejected }

/** A change the Gateway has not confirmed yet. The session row always keeps the confirmed goal. */
data class ChatGoalChange(
  val goalId: String,
  val action: ChatGoalAction,
  val state: ChatGoalChangeState,
  internal val operationId: String = UUID.randomUUID().toString(),
  internal val issuedAtMs: Long = System.currentTimeMillis(),
) {
  val busy: Boolean get() = state == ChatGoalChangeState.Sending || state == ChatGoalChangeState.Checking
}

internal data class ChatSessionTarget(
  val sessionKey: String,
  val sessionId: String,
  val agentId: String?,
  val gatewayScope: ChatCacheScope?,
)

/** Changes goals by session. Checking only reads; repeating a change reuses its operation. */
internal class ChatGoalChanges(
  private val scope: CoroutineScope,
  private val request: suspend (ChatSessionTarget, String, JsonObject) -> JsonObject,
  private val readGoal: suspend (ChatSessionTarget) -> ChatGoal?,
  private val publish: (ChatSessionTarget, ChatGoal?, String) -> Unit,
) {
  private val _bySession = MutableStateFlow(emptyMap<String, ChatGoalChange>())
  val bySession: StateFlow<Map<String, ChatGoalChange>> = _bySession.asStateFlow()

  fun submit(
    target: ChatSessionTarget,
    goalId: String,
    action: ChatGoalAction,
  ) {
    val previous = _bySession.value[target.sessionId]?.takeIf { it.goalId == goalId }
    if (previous?.busy == true) return
    val change =
      if (previous?.action == action && previous.state != ChatGoalChangeState.Rejected) {
        previous.copy(state = ChatGoalChangeState.Sending)
      } else {
        ChatGoalChange(goalId, action, ChatGoalChangeState.Sending)
      }
    set(target, change)
    scope.launch {
      try {
        val receipt = request(target, if (action == ChatGoalAction.Delete) "sessions.goal.clear" else "sessions.goal.update", params(target, change))
        check(receipt["operationId"].asJsonStringOrNull() == change.operationId && receipt["goalId"].asJsonStringOrNull() == goalId) { "Goal receipt belongs to another change" }
        // A replayed receipt describes the old decision. Read the live goal instead.
        val replayed = (receipt["replayed"] as? JsonPrimitive)?.content == "true"
        val goal = if (replayed) readGoal(target) else parseChatGoal(receipt["goal"])
        check(replayed || action == ChatGoalAction.Delete || goal?.id == goalId) { "Goal receipt has no goal" }
        publish(target, goal, goalId)
        finish(target, change, null)
      } catch (err: CancellationException) {
        finish(target, change, ChatGoalChangeState.Unconfirmed)
        throw err
      } catch (err: Throwable) {
        val refused = err is GatewayRequestDefinitiveFailure && (err as? GatewayRequestRejected)?.gatewayError?.code != "UNAVAILABLE"
        finish(target, change, if (refused) ChatGoalChangeState.Rejected else ChatGoalChangeState.Unconfirmed)
      }
    }
  }

  fun check(target: ChatSessionTarget) {
    val change = _bySession.value[target.sessionId]?.takeUnless { it.busy } ?: return
    val checking = change.copy(state = ChatGoalChangeState.Checking)
    set(target, checking)
    scope.launch {
      try {
        val goal = readGoal(target)
        publish(target, goal, change.goalId)
        val current = goal?.takeIf { it.id == change.goalId }
        val saved =
          when (val action = change.action) {
            is ChatGoalAction.Edit -> current?.objective == action.objective
            ChatGoalAction.Pause -> current?.status == ChatGoalStatus.Paused
            ChatGoalAction.Resume -> current?.status == ChatGoalStatus.Active
            ChatGoalAction.Delete -> current == null
          }
        finish(target, checking, if (saved || current == null) null else ChatGoalChangeState.NotSaved)
      } catch (err: CancellationException) {
        finish(target, checking, ChatGoalChangeState.Unconfirmed)
        throw err
      } catch (_: Throwable) {
        finish(target, checking, ChatGoalChangeState.Unconfirmed)
      }
    }
  }

  fun dismiss(sessionId: String) = _bySession.update { changes -> if (changes[sessionId]?.busy == true) changes else changes - sessionId }

  private fun params(
    target: ChatSessionTarget,
    change: ChatGoalChange,
  ): JsonObject =
    buildJsonObject {
      put("sessionKey", JsonPrimitive(target.sessionKey))
      put("sessionId", JsonPrimitive(target.sessionId))
      target.agentId?.let { put("agentId", JsonPrimitive(it)) }
      put("goalId", JsonPrimitive(change.goalId))
      put("operationId", JsonPrimitive(change.operationId))
      put("issuedAtMs", JsonPrimitive(change.issuedAtMs))
      when (val action = change.action) {
        is ChatGoalAction.Edit -> {
          put("action", JsonPrimitive("edit"))
          put("objective", JsonPrimitive(action.objective))
        }

        ChatGoalAction.Pause -> {
          put("action", JsonPrimitive("pause"))
        }

        ChatGoalAction.Resume -> {
          put("action", JsonPrimitive("resume"))
        }

        ChatGoalAction.Delete -> {}
      }
    }

  private fun set(
    target: ChatSessionTarget,
    change: ChatGoalChange,
  ) = _bySession.update { it + (target.sessionId to change) }

  private fun finish(
    target: ChatSessionTarget,
    change: ChatGoalChange,
    state: ChatGoalChangeState?,
  ) = _bySession.update { changes ->
    when {
      changes[target.sessionId]?.operationId != change.operationId -> changes
      state == null -> changes - target.sessionId
      else -> changes + (target.sessionId to change.copy(state = state))
    }
  }
}
