package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatPendingToolCall
import ai.openclaw.app.chat.ChatToolActivity
import ai.openclaw.app.chat.unwrapToolCallForDisplay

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

private data class ToolOccurrence(
  val row: Int,
  val tool: Int,
)

private data class LocatedTool(
  val entry: ChatTimelineTool,
  val source: ToolOccurrence?,
)

private data class LocatedGroup(
  val item: ChatTimelineItem.ToolActivity,
  val tools: List<LocatedTool>,
) {
  fun materialize(): ChatTimelineItem.ToolActivity = item.copy(tools = tools.map { it.entry })
}

private data class EffectiveTool(
  val entry: ChatTimelineTool,
  val live: ChatPendingToolCall,
)

private data class PendingWorked(
  val offset: Int,
  val span: PreparedChatWorkSpan,
)

private fun PreparedChatWorkSpan.structuralWorkRows(): List<Int> {
  if (workRowIndexes.isNotEmpty()) return workRowIndexes
  var preserved = 0
  return buildList {
    for (row in start until endExclusive) {
      if (preservedRowIndexes.getOrNull(preserved) == row) preserved++ else add(row)
    }
  }
}

private inline fun PreparedChatHistory.selectWorkRows(
  pendingRunCount: Int,
  latestTurnLive: Boolean,
  activeRunId: String?,
  expandedWorkKeys: Set<String>,
  row: (Int) -> Unit,
  worked: (PreparedChatWorkSpan) -> Unit,
) {
  var rowIndex = rows.lastIndex
  var spanIndex = workSpans.lastIndex
  while (rowIndex >= 0) {
    val span = workSpans.getOrNull(spanIndex)
    if (span != null && rowIndex == span.endExclusive - 1) {
      val live =
        (span.inLatestTurn && latestTurnLive) || (span.inLatestRunChain && pendingRunCount > 0) ||
          activeRunId?.let { (span.runLastTurnIndexes[it] ?: -1) >= span.turnIndex } == true
      if (live) {
        for (index in rowIndex downTo span.start) row(index)
      } else {
        span.preservedRowIndexes.asReversed().forEach(row)
        if (span.key in expandedWorkKeys) span.structuralWorkRows().asReversed().forEach(row)
        worked(span)
      }
      rowIndex = span.start - 1
      spanIndex--
    } else {
      row(rowIndex--)
    }
  }
}

private fun mergeToolGroups(
  previous: ChatTimelineItem.ToolActivity?,
  group: ChatTimelineItem.ToolActivity,
): ChatTimelineItem.ToolActivity =
  previous?.copy(
    tools = previous.tools + group.tools,
    knownRunIds = previous.knownRunIds + group.knownRunIds,
    settledToolKeys = previous.settledToolKeys + group.settledToolKeys,
    liveTools = previous.liveTools + group.liveTools,
  ) ?: group

internal fun hasCompletedToolWork(
  work: List<ChatTimelineItem.ToolActivity>,
  context: List<ChatTimelineItem.ToolActivity>,
): Boolean {
  val identities = work.flatMap { group -> group.tools.map { group.disclosureKey to it.identity } }.toSet()
  val groups = linkedMapOf<String, ChatTimelineItem.ToolActivity>()
  context.forEach { group ->
    val tools = group.tools.filter { (group.disclosureKey to it.identity) in identities }
    if (tools.isNotEmpty()) groups[group.disclosureKey] = mergeToolGroups(groups[group.disclosureKey], group.copy(tools = tools))
  }
  return groups.values.any { hasToolActivityPresentation(it) }
}

internal fun PreparedChatHistory.projectToolActivity(
  prefix: List<ChatTimelineItem>,
  live: List<ChatPendingToolCall>,
  pendingRunCount: Int,
  latestTurnLive: Boolean,
  activeRunId: String?,
  expandedWorkKeys: Set<String>,
): List<ChatTimelineItem> {
  if (live.isEmpty()) {
    val items =
      buildList {
        addAll(prefix)
        selectWorkRows(pendingRunCount, latestTurnLive, activeRunId, expandedWorkKeys, { add(rows[it]) }) { span ->
          if (span.workRowIndexes.isNotEmpty()) add(ChatTimelineItem.WorkedSummary(span.key, span.durationMs, span.key in expandedWorkKeys, span.outcomes))
        }
      }
    val groups = linkedMapOf<String, ChatTimelineItem.ToolActivity>()
    items.asReversed().filterIsInstance<ChatTimelineItem.ToolActivity>().forEach { group -> groups[group.disclosureKey] = mergeToolGroups(groups[group.disclosureKey], group) }
    return placeToolActivity(items, groups)
  }
  val selected = mutableListOf<Int>()
  val pending = mutableListOf<PendingWorked>()
  selectWorkRows(pendingRunCount, latestTurnLive, activeRunId, expandedWorkKeys, { selected.add(it) }) { pending.add(PendingWorked(selected.size, it)) }
  val groups = linkedMapOf<String, LocatedGroup>()
  selected.asReversed().forEach { row ->
    val item = rows[row] as? ChatTimelineItem.ToolActivity ?: return@forEach
    val located = item.tools.mapIndexed { index, entry -> LocatedTool(entry, ToolOccurrence(row, index)) }
    val previous = groups[item.disclosureKey]
    groups[item.disclosureKey] = LocatedGroup(mergeToolGroups(previous?.item, item), previous?.tools.orEmpty() + located)
  }
  val durable = rows.withIndex().filter { it.value is ChatTimelineItem.ToolActivity }
  val effective = mutableMapOf<ToolOccurrence, EffectiveTool>()
  live.sortedBy { it.startedAtMs }.forEach { call ->
    val scope = call.runId?.let(toolScopesByRun::get) ?: toolScope
    val matches =
      durable.flatMap { indexed ->
        val group = indexed.value as ChatTimelineItem.ToolActivity
        if (group.toolScope != scope) {
          emptyList()
        } else {
          group.tools.mapIndexedNotNull { index, entry ->
            ToolOccurrence(indexed.index, index).takeIf {
              entry.activity.toolCallId == call.toolCallId &&
                (call.runId == null || entry.key.startsWith(":") || entry.key.startsWith("${call.runId}:"))
            }
          }
        }
      }

    fun raw(location: ToolOccurrence) = (rows[location.row] as ChatTimelineItem.ToolActivity).tools[location.tool]
    val unique = matches.singleOrNull()
    val key = unique?.let { raw(it).identity } ?: call.presentationKey()
    val visible = groups.values.firstOrNull { it.item.toolScope == scope && it.tools.any { tool -> tool.entry.identity == key } }
    val folded = unique != null && visible == null
    val alert = if (call.activity != null) call.activity.status in setOf("blocked", "failed") else call.isError == true
    val displayCall = unwrapToolCallForDisplay(call.name, call.args)

    fun enrich(entry: ChatTimelineTool): ChatTimelineTool {
      val tool = entry.activity
      return entry.copy(
        activity =
          tool.copy(
            arguments = tool.arguments ?: displayCall.args,
            isError = tool.isError || call.isError == true,
            activityPrepared = tool.activityPrepared || call.activity != null,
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
    }
    if (folded && !alert) {
      val location = checkNotNull(unique)
      val owner = rows[location.row] as ChatTimelineItem.ToolActivity
      effective[location] = EffectiveTool(enrich(effective[location]?.entry ?: raw(location)), if (key in owner.settledToolKeys) call.copy(isComplete = true) else call)
      return@forEach
    }
    val hiddenOwner = if (folded) rows[checkNotNull(unique).row] as ChatTimelineItem.ToolActivity else null
    val liveKey = liveDisclosureKeys[scope] ?: scope
    val group =
      visible ?: hiddenOwner?.let { owner ->
        groups[owner.disclosureKey] ?: LocatedGroup(owner, listOf(LocatedTool(raw(checkNotNull(unique)), unique)))
      } ?: groups[liveKey] ?: LocatedGroup(ChatTimelineItem.ToolActivity(liveKey, emptyList(), toolScope = scope), emptyList())
    val tools = group.tools.toMutableList()
    var index = tools.indexOfFirst { it.entry.identity == key }
    if (index < 0) {
      tools.add(hiddenOwner?.let { LocatedTool(raw(checkNotNull(unique)), unique) } ?: LocatedTool(ChatTimelineTool(key.first, ChatToolActivity(call.toolCallId, displayCall.name, null, null, call.isError == true, displayCall.args, call.activity, call.activity != null)), null))
      index = tools.lastIndex
    }
    val entry = tools[index]
    val updated = entry.copy(entry = enrich(entry.entry))
    val settled = if (key in group.item.settledToolKeys) call.copy(isComplete = true) else call
    tools[index] = updated
    updated.source?.let { effective[it] = EffectiveTool(updated.entry, settled) }
    groups[group.item.disclosureKey] = group.copy(item = group.item.copy(liveTools = group.item.liveTools + (key to settled)), tools = tools)
  }
  groups.replaceAll { _, group ->
    val byStart =
      group.tools.filter { it.entry.identity in group.item.liveTools }.sortedBy {
        group.item.liveTools
          .getValue(it.entry.identity)
          .startedAtMs
      }
    var liveIndex = 0
    group.copy(tools = group.tools.map { if (it.entry.identity in group.item.liveTools) byStart[liveIndex++] else it })
  }

  fun hasWork(candidate: PendingWorked): Boolean {
    val work = candidate.span.structuralWorkRows()
    if (work.any { rows[it] !is ChatTimelineItem.ToolActivity }) return true
    val identities =
      work
        .flatMap { row ->
          val group = rows[row] as ChatTimelineItem.ToolActivity
          group.tools.map { group.disclosureKey to it.identity }
        }.toSet()
    val touched =
      effective.keys.any { location ->
        val group = rows[location.row] as ChatTimelineItem.ToolActivity
        (group.disclosureKey to group.tools[location.tool].identity) in identities
      }
    if (!touched) return candidate.span.workRowIndexes.isNotEmpty()
    val expanded = if (candidate.span.key in expandedWorkKeys) selected else selected.take(candidate.offset) + work.asReversed() + selected.drop(candidate.offset)
    val context =
      expanded.asReversed().mapNotNull { row ->
        val group = rows[row] as? ChatTimelineItem.ToolActivity ?: return@mapNotNull null
        val tools = group.tools.mapIndexed { index, entry -> effective[ToolOccurrence(row, index)]?.entry ?: entry }
        val calls = group.tools.mapIndexedNotNull { index, _ -> effective[ToolOccurrence(row, index)]?.let { it.entry.identity to it.live } }.toMap()
        group.copy(tools = tools, liveTools = group.liveTools + calls)
      }
    return hasCompletedToolWork(work.map { rows[it] as ChatTimelineItem.ToolActivity }, context)
  }
  val items =
    buildList {
      addAll(prefix)
      var summaryIndex = 0
      for (offset in 0..selected.size) {
        while (summaryIndex < pending.size && pending[summaryIndex].offset == offset) {
          val candidate = pending[summaryIndex++]
          if (hasWork(candidate)) {
            val span = candidate.span
            add(ChatTimelineItem.WorkedSummary(span.key, span.durationMs, span.key in expandedWorkKeys, span.outcomes))
          }
        }
        if (offset < selected.size) add(rows[selected[offset]])
      }
    }
  return placeToolActivity(items, groups.mapValues { it.value.materialize() })
}

private fun PreparedChatHistory.placeToolActivity(
  items: List<ChatTimelineItem>,
  groups: Map<String, ChatTimelineItem.ToolActivity>,
): List<ChatTimelineItem> {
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
