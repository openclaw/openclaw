package ai.openclaw.app.chat

import ai.openclaw.app.asArrayOrNull
import ai.openclaw.app.asObjectOrNull
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.nonBlankString
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject

enum class ChatSubagentState(
  val finished: Boolean,
) {
  Working(false),
  Waiting(false),
  Queued(false),
  Done(true),
  Failed(true),
  Stopped(true),
  TimedOut(true),
}

data class ChatSubagent(
  val key: String,
  val name: String,
  val state: ChatSubagentState,
  val runId: String? = null,
  val startedAt: Long? = null,
  val runtimeMs: Long? = null,
  val model: String? = null,
  val modelProvider: String? = null,
)

/** Children of one chat, in launch order. Swarm members stay in their own group. */
internal data class ChatSubagentRoster(
  val owner: ChatComposerOwner,
  val children: List<ChatSubagent>,
  /** False from a disconnect until the Gateway lists the children again. */
  val current: Boolean = true,
)

/** One child the Gateway recorded as finished when the turn resumed. No outcome means it finished normally. */
@Serializable
data class ChatSubagentCompletion(
  val runId: String,
  val sessionKey: String,
  val label: String? = null,
  val outcome: String? = null,
) {
  internal fun subagent(row: ChatSubagent?): ChatSubagent {
    val current = row?.takeIf { it.key == sessionKey && it.runId == runId }
    val state =
      when (outcome) {
        null -> ChatSubagentState.Done
        "failed" -> ChatSubagentState.Failed
        "timeout" -> ChatSubagentState.TimedOut
        "killed", "interrupted" -> ChatSubagentState.Stopped
        else -> ChatSubagentState.Done
      }
    return ChatSubagent(sessionKey, label ?: current?.name ?: nativeString("Unnamed subagent"), state, runId, current?.startedAt, current?.runtimeMs, current?.model, current?.modelProvider)
  }
}

internal fun parseChatSubagentCompletions(message: JsonObject): List<ChatSubagentCompletion> {
  if (message["content"].asArrayOrNull()?.any { it.asObjectOrNull().nonBlankString("type") == "subagent_completion" } != true) return emptyList()
  return message["subagentCompletions"].asArrayOrNull().orEmpty().mapNotNull { entry ->
    val child = entry.asObjectOrNull()
    ChatSubagentCompletion(
      runId = child.nonBlankString("runId") ?: return@mapNotNull null,
      sessionKey = child.nonBlankString("sessionKey") ?: return@mapNotNull null,
      label = child.nonBlankString("label"),
      outcome = child.nonBlankString("outcome"),
    )
  }
}

internal fun chatSubagents(rows: List<ChatSessionEntry>): List<ChatSubagent> =
  rows
    .filter { it.archived != true && it.swarmGroupId == null && ":subagent:" in it.key && it.createdVia != "operator" }
    .sortedWith(compareBy<ChatSessionEntry> { it.startedAt ?: Long.MAX_VALUE }.thenBy { it.key })
    .map { row ->
      val state = row.subagentState()
      ChatSubagent(
        key = row.key,
        name = row.subagentName(),
        state = state,
        runId = if (state.finished) row.lastRunId else row.activeRunIds?.singleOrNull(),
        startedAt = row.startedAt,
        runtimeMs = row.runtimeMs ?: row.endedAt?.let { end -> row.startedAt?.let { end - it } }.takeIf { state.finished },
        model = row.model,
        modelProvider = row.modelProvider,
      )
    }

/** A child whose turn ended is still at work while it owns running children or was not released. */
internal fun ChatSessionEntry.subagentState(): ChatSubagentState {
  val running = hasActiveRun == true
  return when (status) {
    "failed", "error" -> {
      ChatSubagentState.Failed
    }

    "killed", "aborted", "stopped", "cancelled" -> {
      ChatSubagentState.Stopped
    }

    "timeout", "timed_out" -> {
      ChatSubagentState.TimedOut
    }

    "queued" -> {
      if (running) ChatSubagentState.Working else ChatSubagentState.Queued
    }

    "waiting", "paused" -> {
      if (running) ChatSubagentState.Working else ChatSubagentState.Waiting
    }

    "done", "completed" -> {
      when {
        running || subagentRunState == "active" -> ChatSubagentState.Working
        hasActiveSubagentRun == true || subagentRunState == "paused" -> ChatSubagentState.Waiting
        subagentRunState == null || subagentRunState == "historical" -> ChatSubagentState.Done
        else -> ChatSubagentState.Working
      }
    }

    else -> {
      val interrupted = status == "interrupted" || subagentRunState == "interrupted"
      when {
        running -> ChatSubagentState.Working
        subagentRunState == "paused" || (interrupted && hasActiveSubagentRun == true) -> ChatSubagentState.Waiting
        interrupted -> ChatSubagentState.Stopped
        else -> ChatSubagentState.Working
      }
    }
  }
}

private fun ChatSessionEntry.subagentName(): String {
  val shortKey = key.split(':', limit = 3).let { if (it.size == 3 && it[0] == "agent") it[2] else key }
  return listOf(label, displayName, derivedTitle, subject, autoLabel).firstNotNullOfOrNull { name ->
    name?.trim()?.takeIf { it.isNotEmpty() && !it.equals(key, ignoreCase = true) && !it.equals(shortKey, ignoreCase = true) && it != sessionId }
  } ?: nativeString("Unnamed subagent")
}
