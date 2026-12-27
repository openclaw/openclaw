package ai.openclaw.app.chat

internal data class ChatToolPresentation(
  val owner: ChatComposerOwner,
  val selectionGeneration: Long,
  val sessionId: String?,
  val scope: String,
  val calls: List<ChatPendingToolCall>,
  val hadParallelRuns: Boolean,
)

internal class LiveToolActivityBridge(
  private var scope: String = "root",
) {
  private val calls = linkedMapOf<Pair<String, String?>, ChatPendingToolCall>()
  var hadParallelRuns = false
    private set

  fun remember(call: ChatPendingToolCall) {
    calls[call.presentationKey()] = call
  }

  fun update(
    toolScope: String,
    live: List<ChatPendingToolCall>,
    activeRunCount: Int = 0,
    promptRunId: String? = null,
  ): List<ChatPendingToolCall> {
    if (scope != toolScope) {
      calls.values.removeAll { promptRunId == null || it.runId != promptRunId }
      if (calls.isEmpty()) hadParallelRuns = false
      scope = toolScope
    }
    if (activeRunCount > 1) hadParallelRuns = true
    val current = live.associateBy { it.presentationKey() }
    calls.replaceAll { key, call ->
      current[key] ?: call.copy(
        isComplete = true,
        activity =
          call.activity?.let {
            if (it.status == "running") it.copy(phase = "end", status = null) else it
          },
      )
    }
    live.sortedBy { it.startedAtMs }.forEach(::remember)
    return calls.values.toList()
  }
}

internal fun toolScopes(messages: List<ChatMessage>): List<String> {
  var scope = "root"
  val runs = mutableMapOf<String, String>()
  return messages.map { message ->
    if (message.startsToolScope()) {
      scope = message.steerTargetRunId?.let(runs::get) ?: message.toolScopeKey()
      if (message.transcriptMarker != null || message.turnBoundary || message.isForwardedBoundary()) runs.clear()
    }
    message.runId?.let { runs.getOrPut(it) { scope } } ?: scope
  }
}

internal fun List<ChatMessage>.currentToolScope(scopes: List<String>? = null): String {
  val index = indexOfLast { it.startsToolScope() }
  if (index < 0) return "root"
  if (scopes != null) return scopes[index]
  val message = get(index)
  if (message.runId == null && message.steerTargetRunId == null) return message.toolScopeKey()
  return toolScopes(this)[index]
}
