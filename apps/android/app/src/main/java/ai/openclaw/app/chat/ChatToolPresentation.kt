package ai.openclaw.app.chat

internal data class ChatToolPresentation(
  val owner: ChatComposerOwner,
  val selectionGeneration: Long,
  val sessionId: String?,
  val scope: String,
  val calls: List<ChatPendingToolCall>,
  val hadParallelRuns: Boolean,
)

internal fun ChatAgentActivity?.retainsDispatcher(rawError: Boolean): Boolean = if (this?.phase == "end") isVisible else rawError

internal val ChatPendingToolCall.retainsDispatcher: Boolean
  get() = dispatcher && activity?.status != "completed" && activity.retainsDispatcher(isError == true)

internal class LiveToolActivityBridge(
  private var scope: String = "root",
) {
  private val calls = linkedMapOf<Pair<String, String?>, ChatPendingToolCall>()
  private var rootAnchor: String? = null
  var hadParallelRuns = false
    private set

  fun remember(call: ChatPendingToolCall) {
    val key = call.presentationKey()
    val claim = calls[key]?.ownerlessReceiptScope
    calls[key] = if (claim == null) call else call.copy(ownerlessReceiptScope = claim)
  }

  fun update(
    toolScope: String,
    live: List<ChatPendingToolCall>,
    activeRunCount: Int = 0,
    messages: List<ChatMessage> = emptyList(),
  ): List<ChatPendingToolCall> {
    if (scope != toolScope) {
      val promptRunId = messages.lastOrNull { it.startsToolScope() }?.runId
      if (calls.isNotEmpty()) retainAnchoredCalls(messages, promptRunId)
      if (promptRunId == null || calls.values.none { it.runId == promptRunId }) hadParallelRuns = false
      scope = toolScope
    }
    if (activeRunCount > 1) hadParallelRuns = true
    val current = live.mapTo(mutableSetOf()) { it.presentationKey() }
    calls.replaceAll { key, call ->
      if (key in current) {
        call
      } else {
        call.copy(
          isComplete = true,
          activity =
            call.activity?.let {
              if (it.status == "running") it.copy(phase = "end", status = null) else it
            },
        )
      }
    }
    live.sortedBy { it.startedAtMs }.forEach(::remember)
    return calls.values.toList()
  }

  private fun retainAnchoredCalls(
    messages: List<ChatMessage>,
    promptRunId: String?,
  ) {
    val prompts = mutableMapOf<String, String>()
    val visiblePrompts = mutableSetOf<String>()
    val saved = mutableMapOf<Pair<String, String>, ChatToolActivity>()
    val linkedParents = mutableSetOf<Pair<String, String>>()
    val ownerless = mutableSetOf<Pair<String, String>>()
    val scopes by lazy(LazyThreadSafetyMode.NONE) { toolScopes(messages) }
    for (index in messages.indices.reversed()) {
      val message = messages[index]
      if (message.turnBoundary || message.transcriptMarker != null || message.isForwardedBoundary()) break
      val run = message.runId
      if (message.startsUserTurn()) {
        val key = message.toolScopeKey()
        visiblePrompts.add(key)
        if (run != null) prompts[run] = key
      }
      for (part in message.content) {
        val tool = part.toolActivity ?: continue
        val id = tool.toolCallId ?: continue
        if (run != null && message.role == "custom" && tool.parentToolCallId != null && part.type.equals("toolCall", ignoreCase = true)) {
          linkedParents.add(run to tool.parentToolCallId)
        }
        if (!part.type.equals("toolResult", ignoreCase = true)) continue
        val prepared = message.activity?.firstOrNull { it.toolCallId == id }
        if (prepared?.unpairedCall == true) continue
        if (run != null) {
          saved.putIfAbsent(run to id, if (tool.dispatcher) tool.copy(activity = prepared) else tool)
        } else {
          ownerless.add(scopes[index] to id)
        }
      }
    }
    if (scope == "root") rootAnchor = messages.firstOrNull { it.startsToolScope() }?.toolScopeKey()
    if (rootAnchor in visiblePrompts) visiblePrompts.add("root")
    val claims =
      calls.values
        .filter { !hadParallelRuns && (prompts[it.runId] ?: it.originalScope) == scope }
        .groupingBy { it.toolCallId }
        .eachCount()
    calls.entries.removeAll { entry ->
      val call = entry.value
      val run = call.runId ?: return@removeAll true
      val key = run to call.toolCallId
      val receipt = saved[key]
      val linkedDispatcher = call.dispatcher && key in linkedParents
      if (receipt == null && !linkedDispatcher && run !in prompts && call.originalScope !in visiblePrompts) return@removeAll true
      if (run == promptRunId) return@removeAll false
      val claim = if (prompts[run] == scope && claims[call.toolCallId] == 1) scope else call.ownerlessReceiptScope
      val matched = claim != null && (claim to call.toolCallId) in ownerless
      if (matched || receipt != null || linkedDispatcher) {
        val display = unwrapToolCallForDisplay(call.name, call.args, call.activity?.name)
        val args = toolPresentationArguments(display.args)
        val pendingFailure = linkedDispatcher && receipt == null && !matched && call.retainsDispatcher
        val outcome = call.activity?.takeIf { it.phase == "end" && (pendingFailure || it.status in setOf("failed", "blocked", "skipped")) }
        val preview =
          when {
            pendingFailure -> {
              call.result
            }

            receipt?.resultOmitted == true && receipt.parentToolCallId != null -> {
              val parent = saved[run to receipt.parentToolCallId]
              call.result.takeUnless { parent?.dispatcher == true && parent.result != null && !parent.activity.retainsDispatcher(parent.isError) }
            }

            else -> {
              null
            }
          }
        if (!matched && !linkedDispatcher && args == null && outcome == null && preview == null && call.commandSummary == null) return@removeAll true
        entry.setValue(
          call.copy(
            name = display.name,
            args = args,
            result = preview,
            isError = call.isError.takeIf { pendingFailure },
            exitedNonzero = false,
            activity = outcome,
            liveDiff = null,
            isComplete = true,
            ownerlessReceiptScope = claim,
          ),
        )
      } else if (claim != call.ownerlessReceiptScope) {
        entry.setValue(call.copy(ownerlessReceiptScope = claim))
      }
      false
    }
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
