package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatPendingToolCall
import ai.openclaw.app.chat.ChatToolActivity
import ai.openclaw.app.chat.dispatcherNames
import ai.openclaw.app.chat.normalizedToolName
import ai.openclaw.app.chat.unwrapToolCallForDisplay
import kotlinx.serialization.json.JsonObject

/** A presentation-only bridge: history remains the owner of output and reconnect recovery. */
internal class LiveToolActivityBridge {
  private var scope: String? = null
  private val calls = linkedMapOf<Pair<String, String?>, ChatPendingToolCall>()

  fun update(
    toolScope: String,
    live: List<ChatPendingToolCall>,
  ): List<ChatPendingToolCall> {
    if (scope != toolScope) {
      calls.clear()
      scope = toolScope
    }
    val current = live.associateBy { it.presentationKey() }
    // A terminal event can precede the history response. Keep the row, but never keep
    // claiming that a retired call is running. The next turn/session invalidates it.
    calls.replaceAll { key, call -> current[key] ?: call.copy(isComplete = true) }
    live.sortedBy { it.startedAtMs }.forEach { calls[it.presentationKey()] = it }
    return calls.values.toList()
  }
}

private fun ChatPendingToolCall.presentationKey(): Pair<String, String?> = (presentationId ?: "${runId.orEmpty()}:$toolCallId") to toolCallId

/** Merge only presentation, after completed-work selection; do not rewrite transcript data. */
internal fun PreparedChatHistory.projectToolActivity(
  items: List<ChatTimelineItem>,
  live: List<ChatPendingToolCall>,
  waitingForApproval: Boolean = false,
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
  if (live.isEmpty()) return placeToolActivity(items, groups, waitingForApproval)
  val durable = rows.filterIsInstance<ChatTimelineItem.ToolActivity>()
  live.sortedBy { it.startedAtMs }.forEach { call ->
    val scope = call.runId?.let(toolScopesByRun::get) ?: toolScope
    val matches =
      durable.filter { it.toolScope == scope }.flatMap { group ->
        group.tools.mapNotNull { entry ->
          val tool = entry.activity
          entry.identity.takeIf {
            tool.toolCallId == call.toolCallId &&
              (call.runId == null || it.first.startsWith(":") || it.first.startsWith("${call.runId}:"))
          }
        }
      }
    val key = matches.singleOrNull() ?: call.presentationKey()
    // A row folded under Worked belongs there, not in a duplicate live disclosure.
    val visible = groups.values.firstOrNull { it.toolScope == scope && it.tools.any { tool -> tool.identity == key } }
    val folded = matches.size == 1 && visible == null
    val explicitUnknown = call.activity?.let { it.phase == "end" && it.status == null && !it.unpairedCall && it.isVisible && !it.summary.isNullOrBlank() } == true
    val alert = if (call.activity != null) call.activity.status in setOf("blocked", "failed") else call.isError == true
    if (folded && !alert && !explicitUnknown) return@forEach
    val hiddenOwner = if (folded) durable.singleOrNull { it.toolScope == scope && it.tools.any { tool -> tool.identity == key } } else null
    if (folded && !alert) {
      val history = hiddenOwner?.tools?.firstOrNull { it.identity == key }?.activity
      if (history?.activityPrepared != false && history?.activity?.let { it.unpairedCall && it.status == null && it.isVisible } != true) return@forEach
    }
    val liveKey = liveDisclosureKeys[scope] ?: scope
    val group =
      visible ?: hiddenOwner?.let { owner ->
        groups[owner.disclosureKey] ?: owner.copy(tools = listOf(owner.tools.first { it.identity == key }))
      } ?: groups[liveKey] ?: ChatTimelineItem.ToolActivity(liveKey, emptyList(), toolScope = scope)
    var index = group.tools.indexOfFirst { it.identity == key }
    val tools = group.tools.toMutableList()
    val displayCall = unwrapToolCallForDisplay(call.name, call.args)
    val displayArgs =
      displayCall.args?.let { args ->
        if (args.containsKey("scriptInputPresent") && normalizedToolName(displayCall.name) == "exec") JsonObject(args - "scriptInputPresent") else args
      }
    if (index < 0) {
      tools.add(hiddenOwner?.let { it.tools.first { tool -> tool.identity == key } } ?: ChatTimelineTool(key.first, ChatToolActivity(call.toolCallId, displayCall.name, null, null, call.isError == true, displayArgs, call.activity, call.activity != null)))
      index = tools.lastIndex
    }
    val entry = tools[index]
    val tool = entry.activity
    val name = normalizedToolName(tool.name)
    val resolvedName =
      if (name == "tool" || name in dispatcherNames) {
        normalizedToolName(displayCall.name).takeUnless { it.isEmpty() || it == "tool" || it in dispatcherNames }
      } else {
        null
      }
    val argumentName = resolvedName ?: name
    val provisional = tool.activity?.takeIf { it.unpairedCall && it.status == null }
    val completed =
      provisional != null && call.activity?.phase == "end" && call.activity.status == "completed" &&
        (tool.result == null || tool.isSyntheticMissingResult)
    tools[index] =
      entry.copy(
        activity =
          tool.copy(
            name = if (resolvedName != null) displayCall.name else tool.name,
            arguments = tool.arguments?.takeUnless { it.isEmpty() && argumentName != "progress_card" && argumentName != "update_plan" } ?: displayArgs,
            result = if (completed && tool.isSyntheticMissingResult) null else tool.result,
            isError = tool.isError || call.isError == true,
            activityPrepared = tool.activityPrepared || call.activity != null,
            activity =
              if (call.activity?.status in setOf("blocked", "failed", "skipped")) {
                call.activity
              } else if (provisional != null && (completed || explicitUnknown)) {
                provisional.copy(phase = "end", status = call.activity.status, summary = call.activity.summary, unpairedCall = false)
              } else if (tool.activityPrepared) {
                tool.activity
              } else {
                call.activity ?: tool.activity
              },
          ),
      )
    groups[group.disclosureKey] = group.copy(tools = tools, liveTools = group.liveTools + (key to if (key in group.settledToolKeys) call.copy(isComplete = true) else call))
  }
  groups.replaceAll { _, group ->
    val byStart = group.tools.filter { it.identity in group.liveTools }.sortedBy { group.liveTools.getValue(it.identity).startedAtMs }
    var liveIndex = 0
    group.copy(tools = group.tools.map { if (it.identity in group.liveTools) byStart[liveIndex++] else it })
  }
  return placeToolActivity(items, groups, waitingForApproval)
}

private fun PreparedChatHistory.placeToolActivity(
  items: List<ChatTimelineItem>,
  groups: MutableMap<String, ChatTimelineItem.ToolActivity>,
  waitingForApproval: Boolean,
): List<ChatTimelineItem> {
  groups.entries.removeAll { !hasToolActivityPresentation(it.value, waitingForApproval) }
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
        groups[item.disclosureKey]?.let { group -> if (emitted.add(item.disclosureKey)) add(group) }
      } else {
        add(item)
      }
    }
  }
}
