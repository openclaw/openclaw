package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatPendingToolCall
import ai.openclaw.app.chat.ChatToolActivity
import ai.openclaw.app.chat.dispatcherTargetName
import ai.openclaw.app.chat.isToolDispatcher
import ai.openclaw.app.chat.retainsDispatcher
import ai.openclaw.app.chat.toolDetail
import ai.openclaw.app.chat.toolPresentationArguments
import ai.openclaw.app.chat.unwrapToolCallForDisplay

private typealias ToolKey = Pair<String, String?>

internal class ChatToolLinks(
  private val history: ChatToolLinks? = null,
) {
  private val dispatchers = mutableMapOf<ToolKey, ToolKey>()
  private val parents = mutableMapOf<ToolKey, ToolKey>()
  private val nested = mutableMapOf<ToolKey, ToolKey?>()
  private val retained = mutableMapOf<ToolKey, Boolean>()
  private val previews = mutableMapOf<ToolKey, String?>()
  private val legacyMarkers = mutableMapOf<ToolKey, String>()
  private val requests = mutableMapOf<ToolKey, String?>()

  fun record(
    runId: String?,
    id: String?,
    dispatcher: Boolean,
    parentId: String?,
    presentationKey: ToolKey? = null,
    savedDispatcher: ChatToolActivity? = null,
    legacyMarker: String? = null,
    retain: Boolean? = null,
  ) {
    if (runId == null || id == null || (!dispatcher && parentId == null)) return
    val key = toolIdentity(runId, id)
    if (dispatcher) {
      dispatchers[key] = presentationKey ?: key
      if (retain != null) retained[key] = retain
      if (savedDispatcher?.result != null) previews[key] = savedDispatcher.result.takeUnless { key in previews }
      if (savedDispatcher?.arguments != null) requests[key] = savedDispatcher.arguments.commandArgument()?.takeUnless { key in requests }
    }
    if (parentId != null) {
      val parent = toolIdentity(runId, parentId)
      parents[key] = parent
      if (legacyMarker != null) legacyMarkers[parent] = legacyMarker
      nested[parent] = key.takeIf { parent !in nested || nested[parent] == key }
    }
  }

  fun hidesDispatcher(key: ToolKey): Boolean {
    if (key !in nested && history?.nested?.containsKey(key) != true) return false
    val saved = history ?: this
    val marker = saved.legacyMarkers[key]
    val preview = saved.previews[key]
    if (marker != null && !preview.isNullOrBlank() && preview != marker) return false
    return (saved.retained[key] ?: retained[key]) != true
  }

  fun hasDispatcherOutcome(key: ToolKey): Boolean = key in retained

  private fun singleParent(key: ToolKey): ToolKey? = parents[key]?.takeIf { nested[it] == key }

  fun omittedResultPreview(key: ToolKey): String? = singleParent(key)?.takeUnless { retained[it] == true }?.let(previews::get)

  fun requestedCommand(
    key: ToolKey,
    name: String,
  ): String? = if (completedToolKind(name) == CompletedToolKind.Command) singleParent(key)?.let(requests::get) else null

  fun withLinkedCommand(
    row: ChatTimelineTool,
    call: ChatPendingToolCall?,
    live: List<ChatPendingToolCall>,
  ): ChatToolActivity {
    val tool = row.activity
    if (live.isEmpty() || completedToolKind(tool.name) != CompletedToolKind.Command) return tool
    val key = call?.let { toolIdentity(it.runId, it.toolCallId) } ?: row.identity
    val parent = singleParent(key) ?: history?.singleParent(row.identity) ?: return tool
    if (parent in nested && nested[parent] != key) return tool
    if (history != null && parent in history.nested && history.nested[parent] != row.identity) return tool
    val dispatcher = live.singleOrNull { it.dispatcher && toolIdentity(it.runId, it.toolCallId) == parent } ?: return tool
    val display = unwrapToolCallForDisplay(dispatcher.name, dispatcher.args, dispatcher.activity?.name)
    val requested =
      if (tool.parentToolCallId != null && tool.arguments == null && tool.detail == null && tool.requestedCommand == null) {
        toolPresentationArguments(display.args).commandArgument()
      } else {
        tool.requestedCommand
      }
    val output =
      when {
        !dispatcher.showsProgress || display.name != tool.name || !hidesDispatcher(parent) || history?.hasDispatcherOutcome(parent) == true -> null
        tool.activity?.isVisible == false || call?.showsProgress == false || call?.receivedEmptyResult == true || dispatcher.receivedEmptyResult -> null
        row.savedResult == null && !tool.hasTerminalOutcome && call?.isComplete == false && !dispatcher.isComplete && tool.result == null -> dispatcher.liveOutput
        tool.isOmittedChildResult && call?.result == null && dispatcher.isComplete -> dispatcher.result
        else -> null
      }
    return tool.copy(requestedCommand = requested, result = output ?: tool.result)
  }

  fun expansionOwner(key: ToolKey): ToolKey? {
    val owner = parents[key] ?: history?.parents?.get(key) ?: key
    return dispatchers[owner] ?: history?.dispatchers?.get(owner)
  }
}

internal fun ChatTimelineItem.ToolActivity.rowKey(entry: ChatTimelineTool): Pair<String, String?> {
  entry.expansionOwner?.let { owner -> if (tools.count { it.expansionOwner == owner } == 1) return owner }
  val id = entry.activity.toolCallId
  if (id != null && tools.count { it.activity.toolCallId == id } == 1) return id to id
  return liveTools[entry.identity]?.presentationKey() ?: entry.identity
}

internal fun ChatTimelineItem.ToolActivity.isQuietOnly(): Boolean =
  tools.all { entry ->
    val tool = entry.activity
    val quietReceipt = tool.activityPrepared && tool.activity == null && !tool.isError && (tool.name == "process" || tool.name == "message" || isToolDispatcher(tool.name))
    val quiet = quietReceipt || tool.activity?.isVisible == false || liveTools[entry.identity]?.showsProgress == false
    quiet && !tool.hasFailedOutcome && tool.activity?.status !in setOf("blocked", "skipped")
  }

/** Merge only presentation, after completed-work selection; do not rewrite transcript data. */
internal fun PreparedChatHistory.projectToolActivity(
  items: List<ChatTimelineItem>,
  live: List<ChatPendingToolCall>,
  parallelToolRuns: Boolean,
): List<ChatTimelineItem> {
  val links = if (live.isEmpty()) toolLinks else ChatToolLinks(toolLinks)
  for (call in live) {
    links.record(call.runId, call.toolCallId, call.dispatcher, call.parentToolCallId, if (call.dispatcher) call.presentationKey() else null, retain = call.retainsDispatcher)
  }
  val groups = linkedMapOf<String, ChatTimelineItem.ToolActivity>()
  // Timeline order is reversed. Preserve invocation order within each disclosure.
  items.asReversed().filterIsInstance<ChatTimelineItem.ToolActivity>().forEach { source ->
    val group = if (live.isEmpty()) source else source.copy(tools = source.tools.filterNot { it.activity.dispatcher && links.hidesDispatcher(it.identity) })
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
  val anchors = items.filterIsInstance<ChatTimelineItem.Message>().map { it.message.toolScopeKey() }.toSet()
  val rootAnchor = firstPrompt?.takeIf { toolScope != "root" && it in anchors }

  fun ChatPendingToolCall.historyScope(): String {
    if (originalScope != null && runId !in anchoredToolRuns) return originalScope
    return runId?.let(toolScopesByRun::get) ?: originalScope ?: toolScope
  }

  val claimCounts = if (live.size > 1) live.groupingBy { it.historyScope() to it.toolCallId }.eachCount() else null
  val pendingDispatchers = mutableMapOf<ToolKey, ChatPendingToolCall>()
  live.sortedBy { it.startedAtMs }.forEach { call ->
    if (call.dispatcher) {
      val dispatcher = toolIdentity(call.runId, call.toolCallId)
      if (links.hidesDispatcher(dispatcher)) {
        if (!call.isComplete && call.showsProgress && !toolLinks.hasDispatcherOutcome(dispatcher)) {
          pendingDispatchers[call.presentationKey()] = call
        }
        return@forEach
      }
    }
    val original = call.historyScope()
    val recorded = call.runId?.let(toolScopesByRun::get) ?: original
    val canClaim = if (original == toolScope) !parallelToolRuns else call.ownerlessReceiptScope == original
    val uniqueClaim = recorded == original && canClaim && (claimCounts == null || claimCounts[original to call.toolCallId] == 1)
    val qualifiedKey = call.runId?.let { "$it:${call.toolCallId}" }

    fun matchesCall(entry: ChatTimelineTool): Boolean =
      entry.activity.toolCallId == call.toolCallId &&
        (entry.key == qualifiedKey || (uniqueClaim && (call.runId == null || entry.key == ":${call.toolCallId}")))

    val matches = durable.filter { it.toolScope == recorded }.flatMap { it.tools.filter(::matchesCall) }
    val single = matches.singleOrNull()
    val key = single?.identity ?: call.presentationKey()
    val empty = if (matches.isEmpty()) emptyResults[recorded]?.singleOrNull(::matchesCall) else null
    val saved = empty?.activity ?: matches.firstOrNull { it.identity == key && it.savedResult != null }?.savedResult
    val scope =
      when {
        recorded == "root" && qualifiedKey != null && (single ?: empty)?.key == qualifiedKey && saved != null -> recorded
        original == toolScope || original in anchors || durable.any { it.toolScope == original } -> original
        original == "root" && rootAnchor != null && qualifiedKey != null -> original
        else -> return@forEach
      }
    val displayCall = unwrapToolCallForDisplay(call.name, call.args, call.activity?.name ?: saved?.activity?.name)
    val commandFailed = call.exitedNonzero && displayCall.name.lowercase() in setOf("exec", "bash", "process")
    val outcome = saved?.takeUnless { it.isOmittedChildResult && !it.isError && it.activity?.status == "completed" }
    val rawError = outcome?.let { it.isError && !it.activityPrepared } ?: (call.isError == true || commandFailed)
    val liveActivity = call.activity?.takeUnless { outcome?.hasTerminalOutcome == true || (outcome != null && rawError && it.status == "completed") }
    val rawFailure = rawError && liveActivity?.status !in setOf("blocked", "skipped") && (commandFailed || liveActivity?.status != "completed")
    // A row folded under Worked belongs there, not in a duplicate live disclosure.
    val visible = groups.values.firstOrNull { it.toolScope == recorded && it.tools.any { tool -> tool.identity == key } }
    val folded = matches.size == 1 && visible == null
    val hiddenOwner = if (folded && recorded == scope) durable.singleOrNull { it.toolScope == scope && it.tools.any { tool -> tool.identity == key } } else null
    if (folded && (saved != null || !rawFailure) && liveActivity?.status !in setOf("blocked", "failed")) return@forEach
    if (visible != null && recorded != scope) {
      groups[visible.disclosureKey] = visible.copy(tools = visible.tools.filterNot { it.identity == key }, settledToolKeys = visible.settledToolKeys - key)
    }
    val liveKey = liveDisclosureKeys[scope] ?: scope
    val group =
      visible?.takeIf { recorded == scope } ?: hiddenOwner?.let { owner ->
        groups[owner.disclosureKey] ?: owner.copy(tools = listOf(owner.tools.first { it.identity == key }))
      } ?: groups[liveKey] ?: ChatTimelineItem.ToolActivity(liveKey, emptyList(), toolScope = scope)
    var index = group.tools.indexOfFirst { it.identity == key }
    val tools = group.tools.toMutableList()
    if (index < 0) {
      val activity = saved ?: ChatToolActivity(call.toolCallId, displayCall.name, null, null, call.isError == true, activity = call.activity, activityPrepared = call.activity != null)
      tools.add(single ?: ChatTimelineTool(key.first, activity, saved))
      index = tools.lastIndex
    }
    val entry = tools[index]
    val tool = entry.activity
    val settled = saved != null || key in group.settledToolKeys
    val liveTarget =
      if (call.dispatcher && tool.dispatcher && !settled && !tool.hasTerminalOutcome) {
        liveActivity.dispatcherTargetName() ?: displayCall.name.takeIf { it == liveActivity?.name && !isToolDispatcher(it) }
      } else {
        null
      }
    val childRequest =
      if ((tool.parentToolCallId != null || call.parentToolCallId != null) && tool.arguments == null && tool.detail == null && completedToolKind(displayCall.name) == CompletedToolKind.Command) {
        toolPresentationArguments(displayCall.args).commandArgument()
      } else {
        null
      }
    val liveArgs = displayCall.args.takeIf { childRequest == null }
    val showRawFailure = rawFailure && tool.activity?.status !in setOf("blocked", "skipped")
    tools[index] =
      entry.copy(
        activity =
          tool.copy(
            name = liveTarget ?: if (tool.name == "tool" || isToolDispatcher(tool.name)) displayCall.name else tool.name,
            detail = tool.detail ?: toolDetail(liveArgs),
            dispatcher = tool.dispatcher || call.dispatcher,
            requestedCommand = tool.requestedCommand ?: childRequest,
            result =
              when {
                saved == null -> call.result ?: call.liveOutput.takeUnless { settled || call.isComplete || tool.hasTerminalOutcome }
                tool.isOmittedChildResult -> call.result ?: tool.result
                else -> tool.result
              },
            arguments = tool.arguments ?: liveArgs,
            isError = tool.isError || showRawFailure,
            activityPrepared = tool.activityPrepared && !showRawFailure,
            activity =
              when {
                liveActivity?.status in setOf("blocked", "failed", "skipped") -> liveActivity
                showRawFailure -> null
                tool.activityPrepared && liveTarget == null -> tool.activity
                else -> liveActivity ?: tool.activity
              },
          ),
      )
    groups[group.disclosureKey] = group.copy(tools = tools, liveTools = group.liveTools + (key to if (settled) call.copy(isComplete = true) else call))
  }
  val visibleScopes = items.filterIsInstance<ChatTimelineItem.ToolActivity>().map { it.disclosureKey }.toSet()
  groups.values.removeAll { it.isQuietOnly() }
  groups.replaceAll { _, group ->
    val byStart = group.tools.filter { it.identity in group.liveTools }.sortedBy { group.liveTools.getValue(it.identity).startedAtMs }
    var liveIndex = 0
    var liveTools = group.liveTools
    val ordered =
      group.tools.map { entry ->
        val row = if (entry.identity in group.liveTools) byStart[liveIndex++] else entry
        val call = group.liveTools[row.identity]
        val owner = links.expansionOwner(if (call == null) row.identity else toolIdentity(call.runId, call.toolCallId))
        if (owner == null) return@map row
        if (call?.isComplete == true || row.savedResult != null) {
          pendingDispatchers[owner]?.let { liveTools = liveTools + (owner to it) }
        }
        row.copy(expansionOwner = owner, activity = links.withLinkedCommand(row, call, live))
      }
    val priorDisclosure =
      if (group.disclosureKey == "root" && live.isNotEmpty()) {
        ordered
          .mapNotNull { row ->
            val call = group.liveTools[row.identity] ?: row.expansionOwner?.let { owner -> live.singleOrNull { it.presentationKey() == owner } }
            call?.originalScope?.takeIf { call.runId != null }
          }.distinct()
          .singleOrNull()
          ?.takeUnless { it in groups || it in anchors }
      } else {
        null
      }
    group.copy(tools = ordered, liveTools = liveTools, disclosureKey = priorDisclosure ?: group.disclosureKey)
  }
  val emitted = mutableSetOf<String>()
  val hiddenGroupsByScope = groups.entries.filter { it.key !in visibleScopes }.groupBy { it.value.toolScope }
  val edgeScopes =
    groups.keys.filter { key ->
      val scope = groups.getValue(key).toolScope
      key !in visibleScopes && (scope == toolScope || (scope !in anchors && (scope != "root" || rootAnchor == null)))
    }
  val prefix = items.takeWhile { it is ChatTimelineItem.StreamingAssistant || it is ChatTimelineItem.QuestionPrompt || it is ChatTimelineItem.OutboxCommand || it is ChatTimelineItem.RecoveryOutboxCommand || it is ChatTimelineItem.OutboxRecoveryHeader }
  return buildList {
    addAll(prefix)
    edgeScopes.forEach { scope ->
      add(groups.getValue(scope))
      emitted.add(scope)
    }

    fun emitAt(scope: String) {
      hiddenGroupsByScope[scope]?.forEach { (key, group) ->
        if (emitted.add(key)) add(group)
      }
    }
    items.drop(prefix.size).forEach { item ->
      if (item is ChatTimelineItem.Message) emitAt(item.message.toolScopeKey())
      if (item is ChatTimelineItem.ToolActivity) {
        if (emitted.add(item.disclosureKey)) groups[item.disclosureKey]?.let(::add)
      } else {
        add(item)
        if (item is ChatTimelineItem.Message && item.message.toolScopeKey() == rootAnchor) emitAt("root")
      }
    }
  }
}
