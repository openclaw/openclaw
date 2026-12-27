package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatPendingToolCall
import ai.openclaw.app.chat.ChatToolActivity
import ai.openclaw.app.chat.toolDetail
import ai.openclaw.app.chat.unwrapToolCallForDisplay

/** A presentation-only bridge: history remains the owner of output and reconnect recovery. */
internal class LiveToolActivityBridge {
  private var scope: String? = null
  private val calls = linkedMapOf<Pair<String, String?>, ChatPendingToolCall>()
  var hadParallelRuns = false
    private set

  fun update(
    toolScope: String,
    live: List<ChatPendingToolCall>,
    activeRunCount: Int = 0,
  ): List<ChatPendingToolCall> {
    if (scope != toolScope) {
      calls.clear()
      hadParallelRuns = false
      scope = toolScope
    }
    if (activeRunCount > 1) hadParallelRuns = true
    val current = live.associateBy { it.presentationKey() }
    // A terminal event can precede the history response. Keep the row, but never keep
    // claiming that a retired call is running. The next turn/session invalidates it.
    calls.replaceAll { key, call ->
      current[key] ?: call.copy(
        isComplete = true,
        activity =
          call.activity?.let {
            if (it.status == "running") it.copy(phase = "end", status = null) else it
          },
      )
    }
    live.sortedBy { it.startedAtMs }.forEach { calls[it.presentationKey()] = it }
    return calls.values.toList()
  }
}

internal fun ChatPendingToolCall.presentationKey(): Pair<String, String?> = (if (runId == null) "live" else presentationId ?: "$runId:$toolCallId") to toolCallId

/** Merge only presentation, after completed-work selection; do not rewrite transcript data. */
internal fun PreparedChatHistory.projectToolActivity(
  items: List<ChatTimelineItem>,
  live: List<ChatPendingToolCall>,
  parallelToolRuns: Boolean,
): List<ChatTimelineItem> {
  val groups = linkedMapOf<String, ChatTimelineItem.ToolActivity>()
  // Timeline order is reversed. Preserve invocation order within each disclosure.
  items.asReversed().filterIsInstance<ChatTimelineItem.ToolActivity>().forEach { group ->
    val previous = groups[group.disclosureKey]
    groups[group.disclosureKey] =
      if (previous == null) {
        group
      } else {
        previous.copy(
          tools = previous.tools + group.tools,
          knownRunIds = previous.knownRunIds + group.knownRunIds,
          settledToolKeys = previous.settledToolKeys + group.settledToolKeys,
        )
      }
  }
  val durable = rows.filterIsInstance<ChatTimelineItem.ToolActivity>()

  fun ChatPendingToolCall.historyScope() = runId?.let(toolScopesByRun::get) ?: toolScope
  val claimCounts = if (!parallelToolRuns && live.size > 1) live.groupingBy { it.historyScope() to it.toolCallId }.eachCount() else null
  live.sortedBy { it.startedAtMs }.forEach { call ->
    val scope = call.historyScope()
    val uniqueClaim = scope == toolScope && !parallelToolRuns && (claimCounts == null || claimCounts[scope to call.toolCallId] == 1)
    val qualifiedKey = call.runId?.let { "$it:${call.toolCallId}" }
    val matches =
      durable.filter { it.toolScope == scope }.flatMap { group ->
        group.tools.mapNotNull { entry ->
          val tool = entry.activity
          entry.identity.takeIf {
            tool.toolCallId == call.toolCallId &&
              (it.first == qualifiedKey || (uniqueClaim && (call.runId == null || it.first == ":${call.toolCallId}")))
          }
        }
      }
    val key = matches.singleOrNull() ?: call.presentationKey()
    // A row folded under Worked belongs there, not in a duplicate live disclosure.
    val visible = groups.values.firstOrNull { it.toolScope == scope && it.tools.any { tool -> tool.identity == key } }
    val folded = matches.size == 1 && visible == null
    val hiddenOwner = if (folded) durable.singleOrNull { it.toolScope == scope && it.tools.any { tool -> tool.identity == key } } else null
    if (folded) {
      val alert = if (call.activity != null) call.activity.status in setOf("blocked", "failed") else call.isError == true && key !in hiddenOwner?.settledToolKeys.orEmpty()
      if (!alert) return@forEach
    }
    val liveKey = liveDisclosureKeys[scope] ?: scope
    val group =
      visible ?: hiddenOwner?.let { owner ->
        groups[owner.disclosureKey] ?: owner.copy(tools = listOf(owner.tools.first { it.identity == key }))
      } ?: groups[liveKey] ?: ChatTimelineItem.ToolActivity(liveKey, emptyList(), toolScope = scope)
    var index = group.tools.indexOfFirst { it.identity == key }
    val tools = group.tools.toMutableList()
    val displayCall = unwrapToolCallForDisplay(call.name, call.args)
    if (index < 0) {
      tools.add(hiddenOwner?.let { it.tools.first { tool -> tool.identity == key } } ?: ChatTimelineTool(key.first, ChatToolActivity(call.toolCallId, displayCall.name, null, null, call.isError == true, displayCall.args, call.activity, activityPrepared = call.activity != null)))
      index = tools.lastIndex
    }
    val entry = tools[index]
    val tool = entry.activity
    val hasDurableResult = key in group.settledToolKeys
    tools[index] =
      entry.copy(
        activity =
          tool.copy(
            detail = tool.detail ?: toolDetail(displayCall.args),
            result = if (hasDurableResult) tool.result else call.result,
            arguments = tool.arguments ?: displayCall.args,
            isError = tool.isError || (!hasDurableResult && call.isError == true),
            activity =
              if (call.activity?.status in setOf("blocked", "failed", "skipped")) {
                call.activity
              } else if (tool.activityPrepared) {
                tool.activity
              } else {
                call.activity ?: tool.activity
              },
          ),
      )
    groups[group.disclosureKey] = group.copy(tools = tools, liveTools = group.liveTools + (key to if (hasDurableResult) call.copy(isComplete = true) else call))
  }
  groups.replaceAll { _, group ->
    val byStart = group.tools.filter { it.identity in group.liveTools }.sortedBy { group.liveTools.getValue(it.identity).startedAtMs }
    var liveIndex = 0
    group.copy(tools = group.tools.map { if (it.identity in group.liveTools) byStart[liveIndex++] else it })
  }
  val emitted = mutableSetOf<String>()
  val visibleScopes = items.filterIsInstance<ChatTimelineItem.ToolActivity>().map { it.disclosureKey }.toSet()
  val hiddenGroupsByScope = groups.values.filter { it.disclosureKey !in visibleScopes }.groupBy { it.toolScope }
  val anchors = items.filterIsInstance<ChatTimelineItem.Message>().map { it.message.toolScopeKey() }.toSet()
  val edgeScopes = groups.keys.filter { it !in visibleScopes && (groups.getValue(it).toolScope == toolScope || groups.getValue(it).toolScope !in anchors) }
  val prefix = items.takeWhile { it is ChatTimelineItem.StreamingAssistant || it is ChatTimelineItem.QuestionPrompt || it is ChatTimelineItem.OutboxCommand || it is ChatTimelineItem.RecoveryOutboxCommand || it is ChatTimelineItem.OutboxRecoveryHeader }
  return buildList {
    addAll(prefix)
    edgeScopes.forEach { scope ->
      add(groups.getValue(scope))
      emitted.add(scope)
    }
    items.drop(prefix.size).forEach { item ->
      if (item is ChatTimelineItem.Message) {
        val scope = item.message.toolScopeKey()
        hiddenGroupsByScope[scope]?.forEach { group ->
          if (emitted.add(group.disclosureKey)) add(group)
        }
      }
      if (item is ChatTimelineItem.ToolActivity) {
        if (emitted.add(item.disclosureKey)) add(groups.getValue(item.disclosureKey))
      } else {
        add(item)
      }
    }
  }
}
