package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.chat.ChatOutboxItem
import ai.openclaw.app.chat.ChatOutboxStatus
import ai.openclaw.app.chat.ChatPendingToolCall
import ai.openclaw.app.chat.ChatQuestionPrompt
import ai.openclaw.app.chat.ChatToolActivity
import ai.openclaw.app.chat.OUTBOX_OWNER_CHANGED_ERROR
import ai.openclaw.app.chat.currentToolScope
import ai.openclaw.app.chat.dispatcherTargetName
import ai.openclaw.app.chat.isToolDispatcher
import ai.openclaw.app.chat.retainsDispatcher
import ai.openclaw.app.chat.toolScopes
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.resolveAgentIdFromMainSessionKey

internal data class ChatTimelineTool(
  val key: String,
  val activity: ChatToolActivity,
  val savedResult: ChatToolActivity? = null,
  val expansionOwner: Pair<String, String?>? = null,
) {
  val identity: Pair<String, String?> get() = key to activity.toolCallId
}

internal sealed class ChatTimelineItem {
  data class Message(
    val message: ChatMessage,
    val turnBoundary: Boolean = message.turnBoundary,
    /** Resolved separately so full-message reads retain the original call blocks. */
    val hasUnresolvedTools: Boolean = false,
    val knownRunIds: Set<String> = message.runId?.let { setOf(it) }.orEmpty(),
  ) : ChatTimelineItem()

  /** Durable queued/failed offline command shown below the transcript until acked or deleted. */
  data class OutboxCommand(
    val item: ChatOutboxItem,
  ) : ChatTimelineItem()

  /** Gateway-level recovery row that cannot be placed in the visible owner/session. */
  data class RecoveryOutboxCommand(
    val item: ChatOutboxItem,
  ) : ChatTimelineItem()

  data class OutboxRecoveryHeader(
    val count: Int,
  ) : ChatTimelineItem()

  data class StreamingAssistant(
    val text: String,
  ) : ChatTimelineItem()

  data class ToolActivity(
    val key: String,
    val tools: List<ChatTimelineTool>,
    val turnBoundary: Boolean = false,
    /** Results render at the call, but only a later source answer can cover a failure. */
    val lastFailureMessageIndex: Int = -1,
    val hasUnresolvedTools: Boolean = false,
    val knownRunIds: Set<String> = emptySet(),
    val disclosureKey: String = key,
    val liveTools: Map<Pair<String, String?>, ChatPendingToolCall> = emptyMap(),
    val settledToolKeys: Set<Pair<String, String?>> = emptySet(),
    /** Live calls keep their transcript scope when completed replies split disclosures. */
    val toolScope: String = disclosureKey,
  ) : ChatTimelineItem()

  data class QuestionPrompt(
    val prompt: ChatQuestionPrompt,
  ) : ChatTimelineItem()

  data class WorkedSummary(
    val key: String,
    val durationMs: Long?,
    val expanded: Boolean,
    val outcomes: Map<WorkedToolOutcome, Int>,
  ) : ChatTimelineItem()

  data class TurnRecapSummary(
    val recap: TurnRecap,
  ) : ChatTimelineItem()

  data class SystemNotice(
    val key: String,
    val label: String,
    val body: String,
  ) : ChatTimelineItem()

  data class SystemDivider(
    val key: String,
    val kind: SystemDividerKind,
    val label: String,
    val metric: String? = null,
    val secondary: String? = null,
  ) : ChatTimelineItem()

  object Thinking : ChatTimelineItem()

  object SubagentWait : ChatTimelineItem()
}

internal enum class SystemDividerKind {
  Compaction,
  Reset,
  ProjectMove,
}

internal data class ChatTimeline(
  val items: List<ChatTimelineItem>,
  val readAnchorIndex: Int?,
  val latestContentIndex: Int?,
  val latestUserMessageId: String?,
  val latestUserMessageVersion: String?,
  val latestContentVersion: String,
)

internal data class PreparedChatHistory(
  val rows: List<ChatTimelineItem>,
  val toolLinks: ChatToolLinks,
  val latestUserMessageId: String?,
  val latestUserMessageVersion: String?,
  val rawHistoryVersionPrefix: String,
  val workSpans: List<PreparedChatWorkSpan>,
  val toolScope: String,
  val toolScopesByRun: Map<String, String>,
  val anchoredToolRuns: Set<String>,
  val liveDisclosureKeys: Map<String, String>,
  val emptyResults: Map<String, List<ChatTimelineTool>>,
  val firstPrompt: String?,
)

internal fun prepareChatHistory(
  messages: List<ChatMessage>,
  sessionKey: String,
  mainSessionKey: String,
): PreparedChatHistory {
  val toolScopes = toolScopes(messages)
  val toolLinks = ChatToolLinks()
  for (message in messages) {
    val runId = message.runId ?: continue
    for (part in message.content) {
      val tool = part.toolActivity ?: continue
      val result = part.type.equals("toolResult", ignoreCase = true)
      val parent = tool.parentToolCallId.takeIf { message.role == "custom" }
      val prepared = if (tool.dispatcher || parent != null) message.activity?.firstOrNull { it.toolCallId == tool.toolCallId } else null
      val unpairedResult = result && prepared?.unpairedCall == true
      toolLinks.record(
        runId,
        tool.toolCallId,
        tool.dispatcher,
        parent.takeIf { message.activity == null || prepared?.isVisible == true },
        savedDispatcher = tool.takeIf { it.dispatcher && !unpairedResult },
        legacyMarker = tool.result.takeIf { tool.legacyResultMarker && !unpairedResult },
        retain =
          when {
            prepared?.unpairedCall == true -> null
            result && tool.dispatchedCommandFailure && prepared?.status == "failed" -> false
            result || prepared?.phase == "end" -> prepared.retainsDispatcher(tool.isError)
            else -> null
          },
      )
    }
  }
  val emptyResults = mutableMapOf<String, MutableList<ChatTimelineTool>>()
  val tools =
    projectTranscriptToolActivity(messages, toolLinks) { index, result ->
      emptyResults.getOrPut(toolScopes[index]) { mutableListOf() }.add(result)
    }
  val rows = buildTranscriptTimeline(messages, toolScopes, tools)
  val workSpans = prepareCompletedWorkSpans(rows, messages, sessionKey, mainSessionKey)
  val toolScopesByRun = mutableMapOf<String, String>()
  val anchoredToolRuns = mutableSetOf<String>()
  messages.forEachIndexed { index, message ->
    val run = message.runId ?: return@forEachIndexed
    toolScopesByRun.putIfAbsent(run, toolScopes[index])
    if (message.startsToolScope() || message.content.any { it.toolActivity != null && !it.type.equals("toolResult", ignoreCase = true) }) {
      anchoredToolRuns.add(run)
    }
  }
  val liveDisclosureKeys = mutableMapOf<String, String>()
  var spanIndex = 0
  rows.forEachIndexed { index, row ->
    if (row is ChatTimelineItem.ToolActivity) {
      liveDisclosureKeys[row.toolScope]?.let { rows[index] = row.copy(disclosureKey = it) }
    }
    val span = workSpans.getOrNull(spanIndex) ?: return@forEachIndexed
    if (index + 1 != span.endExclusive) return@forEachIndexed
    spanIndex++
    val run = span.completedRunId ?: return@forEachIndexed
    val scope = toolScopesByRun[run] ?: return@forEachIndexed
    liveDisclosureKeys[scope] = "$scope:after:$run"
  }
  val latestUser =
    rows.asReversed().firstNotNullOfOrNull { item ->
      (item as? ChatTimelineItem.Message)?.message?.takeIf {
        it.role.trim().equals("user", ignoreCase = true)
      }
    }
  val latest = messages.lastOrNull()
  return PreparedChatHistory(
    rows = rows,
    toolLinks = toolLinks,
    latestUserMessageId = latestUser?.id,
    latestUserMessageVersion = latestUser?.let(::stableMessageVersion),
    rawHistoryVersionPrefix =
      buildString {
        append(latest?.id.orEmpty())
        append(':')
        append(latest?.role.orEmpty())
        append(':')
        append(latest?.timestampMs ?: "")
        latest?.content?.forEach { appendContentVersion(it) }
        append(latest?.activity)
        append(":turnBoundary=")
        append(latest?.turnBoundary ?: false)
      },
    workSpans = workSpans,
    toolScope = messages.currentToolScope(toolScopes),
    toolScopesByRun = toolScopesByRun,
    anchoredToolRuns = anchoredToolRuns,
    liveDisclosureKeys = liveDisclosureKeys,
    emptyResults = emptyResults,
    firstPrompt =
      if (messages.any { it.turnBoundary || it.transcriptMarker != null || it.isForwardedBoundary() || it.isHiddenHarnessContext() }) {
        null
      } else {
        messages.firstOrNull { it.startsUserTurn() }?.toolScopeKey()
      },
  )
}

internal fun PreparedChatHistory.buildTimeline(
  pendingRunCount: Int,
  pendingToolCalls: List<ChatPendingToolCall>,
  streamingAssistantText: String?,
  outboxItems: List<ChatOutboxItem> = emptyList(),
  recoveryOutboxItems: List<ChatOutboxItem> = emptyList(),
  questions: List<ChatQuestionPrompt> = emptyList(),
  expandedWorkKeys: Set<String> = emptySet(),
  activeRunId: String? = null,
  subagentRunning: Boolean = false,
  parallelToolRuns: Boolean = pendingRunCount > 1,
): ChatTimeline {
  val stream = streamingAssistantText?.trim()?.takeIf { it.isNotEmpty() }
  val latestTurnLive = pendingRunCount > 0 || pendingToolCalls.any { !it.isComplete } || stream != null
  val waitingForSubagents = subagentRunning && !latestTurnLive
  val sourceItems =
    buildList {
      // reverseLayout: index 0 renders bottom-most; queued commands are the newest user input.
      questions.asReversed().forEach { prompt -> add(ChatTimelineItem.QuestionPrompt(prompt)) }
      outboxItems.asReversed().forEach { item -> add(ChatTimelineItem.OutboxCommand(item)) }
      recoveryOutboxItems.asReversed().forEach { item -> add(ChatTimelineItem.RecoveryOutboxCommand(item)) }
      if (recoveryOutboxItems.isNotEmpty()) add(ChatTimelineItem.OutboxRecoveryHeader(recoveryOutboxItems.size))
      if (stream != null) add(ChatTimelineItem.StreamingAssistant(stream))
      if (pendingRunCount > 0) add(ChatTimelineItem.Thinking)
      if (waitingForSubagents) add(ChatTimelineItem.SubagentWait)
      var rowIndex = rows.lastIndex
      var spanIndex = workSpans.lastIndex
      while (rowIndex >= 0) {
        val span = workSpans.getOrNull(spanIndex)
        if (span != null && rowIndex == span.endExclusive - 1) {
          val live =
            (span.inLatestTurn && latestTurnLive) || (span.inLatestRunChain && pendingRunCount > 0) ||
              activeRunId?.let { (span.runLastTurnIndexes[it] ?: -1) >= span.turnIndex } == true
          if (live) {
            for (index in rowIndex downTo span.start) add(rows[index])
          } else {
            span.preservedRowIndexes.asReversed().forEach { add(rows[it]) }
            if (span.key in expandedWorkKeys) span.workRowIndexes.asReversed().forEach { add(rows[it]) }
            add(ChatTimelineItem.WorkedSummary(span.key, span.durationMs, span.key in expandedWorkKeys, span.outcomes))
          }
          rowIndex = span.start - 1
          spanIndex--
        } else {
          add(rows[rowIndex--])
        }
      }
    }
  val items = projectToolActivity(sourceItems, pendingToolCalls, parallelToolRuns)
  val latestUserIndex = items.indexOfFirst { it is ChatTimelineItem.Message && it.message.id == latestUserMessageId }.takeIf { it >= 0 }
  val latestContentIndex = 0.takeIf { items.isNotEmpty() }
  // In reverseLayout, index 0 is bottom-most. Keep the latest prompt as a stable
  // reader anchor even after streaming rows collapse into a finished reply.
  val readAnchorIndex = latestUserIndex ?: latestContentIndex

  return ChatTimeline(
    items = items,
    readAnchorIndex = readAnchorIndex,
    latestContentIndex = latestContentIndex,
    latestUserMessageId = latestUserMessageId.takeIf { latestContentIndex != null },
    latestUserMessageVersion = latestUserMessageVersion.takeIf { latestContentIndex != null },
    latestContentVersion =
      if (latestContentIndex == null) {
        ""
      } else {
        latestContentVersion(
          rawHistoryVersionPrefix,
          pendingRunCount,
          pendingToolCalls,
          stream,
          outboxItems + recoveryOutboxItems,
          questions,
          waitingForSubagents,
        )
      },
  )
}

internal fun ChatMessage.isHiddenHarnessContext(): Boolean =
  role == "user" &&
    provenance?.kind == "internal_system" &&
    provenance.sourceTool == "cli_harness_context"

/** Build transcript rows in source order so hidden turn boundaries fence tool groups. */
private fun buildTranscriptTimeline(
  messages: List<ChatMessage>,
  toolScopes: List<String>,
  toolsByMessage: List<TranscriptMessageTools>,
): MutableList<ChatTimelineItem> {
  return mutableListOf<ChatTimelineItem>().apply {
    val completedTools = mutableListOf<TranscriptTool>()
    var completedToolsKey: String? = null
    var completedToolsTurnBoundary = false
    var completedToolsRunIds: Set<String> = emptySet()
    var lastFailureMessageIndex = -1
    var hasUnresolvedTools = false
    var pendingTurnBoundary = false
    var toolScope = "root"

    fun flushToolActivity() {
      if (completedTools.isEmpty()) return
      add(ChatTimelineItem.ToolActivity(checkNotNull(completedToolsKey), coalesceToolActivity(completedTools, checkNotNull(completedToolsKey)), completedToolsTurnBoundary, lastFailureMessageIndex, hasUnresolvedTools, completedToolsRunIds, toolScope, settledToolKeys = settledToolKeys(completedTools, checkNotNull(completedToolsKey))))
      completedTools.clear()
      completedToolsKey = null
      completedToolsTurnBoundary = false
      completedToolsRunIds = emptySet()
      lastFailureMessageIndex = -1
      hasUnresolvedTools = false
    }

    messages.forEachIndexed { index, message ->
      if (toolScope != toolScopes[index] || message.startsToolScope()) {
        flushToolActivity()
        toolScope = toolScopes[index]
      }
      if (message.turnBoundary || message.isForwardedBoundary() || message.isHiddenHarnessContext()) {
        flushToolActivity()
        pendingTurnBoundary = true
      }
      val projection = toolsByMessage[index]
      val tools = projection.displayedTools
      val knownRunIds = tools.mapNotNull { it.runId }.toSet()
      val unresolvedTools = tools.any { it.pending || it.activity.requiresReply }
      val lastFailure = tools.maxOfOrNull { it.lastFailureMessageIndex } ?: -1
      val hasVisibleContent = message.content.any { it.toolActivity == null }
      // Empty or consumed result envelopes must not erase a pending turn boundary.
      if (tools.isEmpty() && !hasVisibleContent && message.transcriptMarker == null) return@forEachIndexed
      val key = message.entryId ?: message.idempotencyKey ?: message.id
      if (tools.isNotEmpty() && !hasVisibleContent && message.transcriptMarker == null) {
        if (completedTools.isNotEmpty() && completedToolsRunIds != knownRunIds) flushToolActivity()
        if (completedTools.isEmpty()) {
          completedToolsKey = key
          completedToolsTurnBoundary = pendingTurnBoundary
          completedToolsRunIds = knownRunIds
          pendingTurnBoundary = false
        }
        completedTools.addAll(tools)
        lastFailureMessageIndex = maxOf(lastFailureMessageIndex, lastFailure)
        hasUnresolvedTools = hasUnresolvedTools || unresolvedTools
      } else {
        flushToolActivity()
        val classified = classifyTranscriptMessage(message, index)
        if (classified is ChatTimelineItem.Message) {
          add(
            classified.copy(
              turnBoundary = pendingTurnBoundary || classified.turnBoundary,
              hasUnresolvedTools = projection.relatedTools.any { it.pending || it.activity.requiresReply },
              knownRunIds = projection.relatedTools.mapNotNull { it.runId }.toSet() + listOfNotNull(message.runId),
            ),
          )
          pendingTurnBoundary = false
        } else {
          classified?.let(::add)
        }
        if (tools.isNotEmpty()) {
          add(ChatTimelineItem.ToolActivity(key, coalesceToolActivity(tools, key), pendingTurnBoundary, lastFailure, unresolvedTools, knownRunIds, toolScope, settledToolKeys = settledToolKeys(tools, key)))
          pendingTurnBoundary = false
        }
      }
    }
    flushToolActivity()
  }
}

/**
 * Outbox rows for the visible session owner. Rows enqueued under the "main" alias still belong to the
 * canonical main session once the gateway hello rewrites the current key. Rows whose user turn
 * is already visible as a message (optimistic while a live run owns it, or the canonical history
 * copy right before the row retires) are hidden so one send never renders as two bubbles. Migrated
 * ownerless and unreachable legacy-main rows are excluded here and rendered only in the
 * gateway-level recovery section.
 */
internal fun outboxItemsForSession(
  items: List<ChatOutboxItem>,
  sessionKey: String,
  mainSessionKey: String,
  ownerAgentId: String,
  messages: List<ChatMessage> = emptyList(),
): List<ChatOutboxItem> {
  val mainKey = mainSessionKey.trim().ifEmpty { "main" }
  val current = sessionKey.trim().let { if (it == "main") mainKey else it }
  val visibleUserKeys =
    messages
      .mapNotNull { message -> message.idempotencyKey?.trim()?.takeIf { it.isNotEmpty() } }
      .toSet()
  return items.filter { item ->
    val itemKey = item.sessionKey.let { if (it == "main") mainKey else it }
    val ownerMatches = item.ownerAgentId == ownerAgentId
    ownerMatches &&
      itemKey == current &&
      "${item.id}:user" !in visibleUserKeys &&
      !isRecoveryOutboxItem(item)
  }
}

/** Rows with missing or internally contradictory ownership still need neutral controls. */
internal fun outboxItemsForRecovery(items: List<ChatOutboxItem>): List<ChatOutboxItem> = items.filter(::isRecoveryOutboxItem)

private fun isRecoveryOutboxItem(item: ChatOutboxItem): Boolean {
  val keyOwner = resolveAgentIdFromMainSessionKey(item.sessionKey)
  val parkedMainAlias =
    item.sessionKey.trim() == "main" &&
      item.status == ChatOutboxStatus.Failed &&
      item.lastError == OUTBOX_OWNER_CHANGED_ERROR
  return item.ownerAgentId == null ||
    (keyOwner != null && keyOwner != item.ownerAgentId) ||
    parkedMainAlias
}

private fun stableMessageVersion(message: ChatMessage): String {
  val role = message.role.trim().lowercase()
  val idempotencyKey = message.idempotencyKey?.trim().orEmpty()
  if (idempotencyKey.isNotEmpty()) return "$role:idempotency:$idempotencyKey"
  message.entryId?.let { return "$role:entry:$it" }

  return buildString {
    append(role)
    append(':')
    append(message.timestampMs ?: "")
    message.content.forEach { appendContentVersion(it) }
  }
}

private fun StringBuilder.appendContentVersion(content: ChatMessageContent) {
  append(':')
  append(content.type)
  append('=')
  append(content.text?.hashCode() ?: 0)
  append(',')
  append(content.mimeType.orEmpty())
  append(',')
  append(content.fileName.orEmpty())
  append(',')
  append(content.base64?.length ?: 0)
  append(',')
  append(content.durationMs ?: "")
  append(',')
  append(content.toolActivity?.toolCallId.orEmpty())
  append(',')
  append(content.toolActivity?.detail?.hashCode() ?: 0)
  append(',')
  append(content.toolActivity?.result?.hashCode() ?: 0)
  append(',')
  append(content.toolActivity?.isError ?: false)
  append(',')
  append(content.toolActivity?.arguments?.hashCode() ?: 0)
}

internal fun ChatTimeline.containsUserMessageVersion(version: String): Boolean =
  items.any { item ->
    val message = (item as? ChatTimelineItem.Message)?.message ?: return@any false
    message.role.trim().equals("user", ignoreCase = true) && stableMessageVersion(message) == version
  }

internal fun ChatTimeline.withTurnRecap(recap: TurnRecap?): ChatTimeline {
  if (recap == null) return this
  // reverseLayout makes index 0 the newest visual edge. The recap replaces the terminal
  // thinking slot there, while shifting the saved user-message anchor to the same row.
  return copy(
    items = listOf(ChatTimelineItem.TurnRecapSummary(recap)) + items,
    readAnchorIndex = readAnchorIndex?.plus(1),
    latestContentIndex = 0,
    latestContentVersion = "$latestContentVersion:recap=${recap.runtimeMs}:${recap.outputTokens ?: ""}",
  )
}

// Reader restoration only needs to detect changes at the live edge. Avoid hashing
// the full transcript whenever a streamed response updates.
private fun latestContentVersion(
  rawHistoryVersionPrefix: String,
  pendingRunCount: Int,
  pendingToolCalls: List<ChatPendingToolCall>,
  stream: String?,
  outboxItems: List<ChatOutboxItem> = emptyList(),
  questions: List<ChatQuestionPrompt> = emptyList(),
  waitingForSubagents: Boolean = false,
): String =
  buildString {
    append(rawHistoryVersionPrefix)
    append(":runs=")
    append(pendingRunCount)
    append(":subagents=")
    append(waitingForSubagents)
    append(":tools=")
    pendingToolCalls.forEach { call ->
      append(call.toolCallId)
      append(',')
      append(call.name)
      append(',')
      append(call.isError)
      append(',')
      append(call.liveDiff)
      append(',')
      append(call.isComplete)
      append(',')
      append(call.activity)
      append(';')
    }
    append(":stream=")
    append(stream?.hashCode() ?: 0)
    append(":outbox=")
    outboxItems.forEach { item ->
      append(item.id)
      append(',')
      append(item.status)
      append(';')
    }
    append(":questions=")
    questions.forEach { prompt ->
      append(prompt.record.id)
      append(',')
      append(prompt.status())
      append(',')
      append(prompt.submitting)
      append(',')
      append(prompt.skipping)
      append(',')
      append(prompt.errorText?.hashCode() ?: 0)
      append(',')
      append(prompt.record.answers.hashCode())
      append(';')
    }
  }

internal fun chatTimelineItemKey(item: ChatTimelineItem): String =
  when (item) {
    is ChatTimelineItem.Message -> "message:${item.message.id}"
    is ChatTimelineItem.OutboxCommand -> "outbox:${item.item.id}"
    is ChatTimelineItem.RecoveryOutboxCommand -> "outbox-recovery:${item.item.id}"
    is ChatTimelineItem.OutboxRecoveryHeader -> "outbox-recovery-header"
    is ChatTimelineItem.ToolActivity -> "tools:${item.disclosureKey}"
    is ChatTimelineItem.QuestionPrompt -> "question:${item.prompt.record.id}"
    is ChatTimelineItem.WorkedSummary -> "worked:${item.key}"
    is ChatTimelineItem.TurnRecapSummary -> "turn-recap"
    is ChatTimelineItem.SystemNotice -> item.key
    is ChatTimelineItem.SystemDivider -> item.key
    is ChatTimelineItem.StreamingAssistant -> "stream"
    ChatTimelineItem.Thinking -> "thinking"
    ChatTimelineItem.SubagentWait -> "subagent-wait"
  }

private fun classifyTranscriptMessage(
  message: ChatMessage,
  index: Int,
): ChatTimelineItem? {
  message.transcriptMarker?.let { marker ->
    val keySuffix = marker.id ?: "${message.timestampMs ?: "missing"}:$index"
    return when (marker.kind) {
      "compaction" -> {
        val before = marker.tokensBefore
        val after = marker.tokensAfter
        val saved =
          if (before != null && before.isFinite() && after != null && after.isFinite() && before > after) {
            (before - after).toLong()
          } else {
            null
          }
        ChatTimelineItem.SystemDivider(
          key = "divider:compaction:$keySuffix",
          kind = SystemDividerKind.Compaction,
          label = nativeString("Compacted history"),
          metric = saved?.let { nativeString("saved \$count tokens", formatCompactTokenCount(it)) },
        )
      }

      "reset" -> {
        ChatTimelineItem.SystemDivider(
          key = "divider:reset:$keySuffix",
          kind = SystemDividerKind.Reset,
          label = nativeString("Session reset"),
          secondary = nativeString("The earlier conversation was cleared."),
        )
      }

      "project-move" -> {
        ChatTimelineItem.SystemDivider(
          key = "divider:project-move:$keySuffix",
          kind = SystemDividerKind.ProjectMove,
          label = nativeString("Moved to the \$project project", marker.projectName.orEmpty()),
        )
      }

      else -> {
        null
      }
    }
  }

  val provenance = message.provenance
  if (message.role == "user" && provenance?.kind == "internal_system") {
    if (message.isHiddenHarnessContext()) return null
    val rawBody = chatMessagePlainText(message.content).removePrefix("[System] ")
    val (label, body) =
      when (provenance.sourceTool) {
        "main_session_restart_recovery" -> {
          nativeString("System · restart recovery") to
            nativeString("Turn interrupted by a gateway restart — asked the agent to resume and finish the response.")
        }

        "restart-sentinel" -> {
          nativeString("System · gateway restarted") to rawBody
        }

        else -> {
          nativeString("System") to rawBody
        }
      }
    if (body.isBlank()) return null
    val keySuffix = message.entryId ?: message.idempotencyKey ?: "${message.timestampMs ?: "missing"}:$index"
    return ChatTimelineItem.SystemNotice(
      key = "system-notice:$keySuffix",
      label = label,
      body = body,
    )
  }

  if (message.role == "assistant" && message.deliveryMirror?.kind == "model-fallback") {
    val body = chatMessagePlainText(message.content)
    if (body.isBlank()) return null
    val keySuffix = message.entryId ?: message.idempotencyKey ?: "${message.timestampMs ?: "missing"}:$index"
    return ChatTimelineItem.SystemNotice(
      key = "system-notice:model-fallback:$keySuffix",
      label = nativeString("System"),
      body = body,
    )
  }

  return message.takeIf { it.content.isNotEmpty() }?.let(ChatTimelineItem::Message)
}

// Results belong to their invocation even when commentary separates the two.
// Keep their display at the original call instead of manufacturing a second Tool row.
private class TranscriptTool(
  var activity: ChatToolActivity,
  var runId: String?,
  var savedResult: ChatToolActivity?,
  var lastFailureMessageIndex: Int,
) {
  val pending: Boolean
    get() = savedResult == null && !activity.hasTerminalOutcome
}

internal val ChatToolActivity.isOmittedChildResult: Boolean
  get() = parentToolCallId != null && resultOmitted

internal val ChatToolActivity.hasTerminalOutcome: Boolean
  get() = activity?.takeIf { it.phase == "end" }?.status in setOf("completed", "failed", "blocked", "skipped")

private class TranscriptMessageTools {
  val displayedTools = mutableListOf<TranscriptTool>()

  // A mixed result carrier shares ownership with the call displayed earlier.
  val relatedTools = mutableListOf<TranscriptTool>()
}

private val ChatToolActivity.requiresReply: Boolean
  get() = hasFailedOutcome || activity?.status == "blocked"

internal fun toolIdentity(
  runId: String?,
  toolCallId: String?,
): Pair<String, String?> = "${runId.orEmpty()}:$toolCallId" to toolCallId

private fun projectTranscriptToolActivity(
  messages: List<ChatMessage>,
  toolLinks: ChatToolLinks,
  onEmptyResult: (Int, ChatTimelineTool) -> Unit,
): List<TranscriptMessageTools> {
  val projected = messages.map { TranscriptMessageTools() }
  val calls = mutableMapOf<String, MutableMap<String?, TranscriptTool>>()
  var turnRunId: String? = null
  messages.forEachIndexed { messageIndex, message ->
    // A later turn may reuse a harness-local call ID.
    if (message.turnBoundary || message.isForwardedBoundary() || message.transcriptMarker != null) {
      calls.clear()
      turnRunId = null
    }
    if (message.transcriptMarker == null && message.startsUserTurn()) {
      val continuesRun = turnRunId != null && message.steerTargetRunId == turnRunId
      if (!continuesRun) {
        // Known runs can finish after a newer prompt. Only unattributed calls are
        // fenced by an ordinary user turn; explicit reset/hidden boundaries clear all.
        calls.values.forEach { it.remove(null) }
        turnRunId = message.runId
      }
    }
    message.content.forEach { content ->
      val raw = content.toolActivity ?: return@forEach
      val result = content.type.equals("toolResult", ignoreCase = true)
      if (raw.dispatcher && toolLinks.hidesDispatcher(toolIdentity(message.runId, raw.toolCallId))) return@forEach
      val requested =
        if (!result && raw.parentToolCallId != null && raw.arguments == null && raw.detail == null) {
          toolLinks.requestedCommand(toolIdentity(message.runId, raw.toolCallId), raw.name)
        } else {
          null
        }
      val prepared = message.activity?.firstOrNull { it.toolCallId == raw.toolCallId }
      val tool =
        raw.copy(
          name = if (raw.dispatcher || isToolDispatcher(raw.name)) prepared.dispatcherTargetName() ?: raw.name else raw.name,
          requestedCommand = requested,
          hasRecordedCommand = !result && message.role == "custom" && raw.parentToolCallId != null && raw.arguments.commandArgument() != null,
          activity = prepared,
          activityPrepared = message.activity != null,
        )
      if (result && tool.activity?.unpairedCall == true) return@forEach
      val candidates = if (result) tool.toolCallId?.let(calls::get) else null
      val owner =
        if (message.runId != null) {
          candidates?.get(message.runId) ?: candidates
            ?.entries
            ?.singleOrNull()
            ?.takeIf { it.key == null }
            ?.value
        } else {
          candidates?.values?.singleOrNull()
        }
      if (owner != null) {
        if (owner.runId == null && message.runId != null) {
          val lookup = checkNotNull(candidates)
          lookup.remove(null)
          owner.runId = message.runId
          lookup[message.runId] = owner
        }
        val preview = if (tool.isOmittedChildResult) toolLinks.omittedResultPreview(toolIdentity(message.runId, tool.toolCallId)) else null
        val display = if (preview == null) tool else tool.copy(result = preview.takeIf(String::isNotEmpty) ?: tool.result, resultOmitted = false)
        owner.activity = mergeToolActivity(owner.activity, display)
        // A received result settles the call even when its display text is empty.
        owner.savedResult = tool
        if (tool.activityPrepared) {
          owner.lastFailureMessageIndex = if (owner.activity.requiresReply) messageIndex else -1
        } else if (!owner.activity.activityPrepared && tool.isError) {
          owner.lastFailureMessageIndex = messageIndex
        }
        projected[messageIndex].relatedTools.add(owner)
      } else {
        // ID-only result envelopes have no standalone UI. Keep meaningful unnamed
        // output and failures, and keep empty named calls (they may still be running).
        val emptyOrphan =
          result && tool.name == "tool" && tool.detail.isNullOrBlank() &&
            tool.result.isNullOrBlank() && !tool.isError && !tool.requiresReply && tool.arguments.isNullOrEmpty()
        if (emptyOrphan) {
          tool.toolCallId?.let { id -> onEmptyResult(messageIndex, ChatTimelineTool("${message.runId.orEmpty()}:$id", tool)) }
        } else {
          val projection = TranscriptTool(tool, message.runId, tool.takeIf { result || it.result != null }, if (tool.requiresReply) messageIndex else -1)
          projected[messageIndex].displayedTools.add(projection)
          projected[messageIndex].relatedTools.add(projection)
          if (!result) tool.toolCallId?.let { calls.getOrPut(it) { mutableMapOf() }[message.runId] = projection }
        }
      }
    }
  }
  return projected
}

private fun mergeToolActivity(
  previous: ChatToolActivity,
  next: ChatToolActivity,
): ChatToolActivity =
  previous.copy(
    name = (if (previous.dispatcher) next.activity.dispatcherTargetName() else null) ?: previous.name.takeUnless { it == "tool" } ?: next.name,
    detail = previous.detail ?: next.detail,
    result = next.result ?: previous.result,
    resultOmitted = next.resultOmitted,
    isError = previous.isError || next.isError,
    arguments = previous.arguments ?: next.arguments,
    activity = if (next.activityPrepared) next.activity else previous.activity,
    activityPrepared = next.activityPrepared || previous.activityPrepared,
  )

private fun coalesceToolActivity(
  parts: List<TranscriptTool>,
  source: String,
): List<ChatTimelineTool> {
  val merged = linkedMapOf<Triple<String?, String?, Int>, ChatTimelineTool>()
  parts.forEachIndexed { index, part ->
    val key = Triple(part.runId, part.activity.toolCallId, if (part.activity.toolCallId == null) index else -1)
    val previous = merged[key]
    merged[key] =
      if (previous == null) {
        ChatTimelineTool(part.presentationKey(source, index), part.activity, part.savedResult)
      } else {
        previous.copy(
          activity = mergeToolActivity(previous.activity, part.activity),
          savedResult = part.savedResult ?: previous.savedResult,
        )
      }
  }
  return merged.values.toList()
}

private fun TranscriptTool.presentationKey(
  source: String,
  index: Int,
): String = "${runId.orEmpty()}:${activity.toolCallId ?: "anonymous:$source:$index"}"

private fun settledToolKeys(
  parts: List<TranscriptTool>,
  source: String,
): Set<Pair<String, String?>> =
  parts
    .mapIndexedNotNull { index, part ->
      if (part.pending) null else part.presentationKey(source, index) to part.activity.toolCallId
    }.toSet()
