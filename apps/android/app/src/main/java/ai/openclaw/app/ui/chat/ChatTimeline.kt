package ai.openclaw.app.ui.chat

import ai.openclaw.app.GatewayExecApprovalRecord
import ai.openclaw.app.chat.ChatCommandReviewStatus
import ai.openclaw.app.chat.ChatConnectorSignInRequest
import ai.openclaw.app.chat.ChatDeliveryMirror
import ai.openclaw.app.chat.ChatDisplayOptions
import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.chat.ChatMessageOrigin
import ai.openclaw.app.chat.ChatNodePermission
import ai.openclaw.app.chat.ChatOutboxItem
import ai.openclaw.app.chat.ChatOutboxStatus
import ai.openclaw.app.chat.ChatPendingToolCall
import ai.openclaw.app.chat.ChatQuestionPrompt
import ai.openclaw.app.chat.ChatQuestionStatus
import ai.openclaw.app.chat.ChatSubagentCompletion
import ai.openclaw.app.chat.ChatToolActivity
import ai.openclaw.app.chat.ChatWorkspaceConflict
import ai.openclaw.app.chat.OUTBOX_OWNER_CHANGED_ERROR
import ai.openclaw.app.gateway.QuestionRecord
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.providerDisplayName
import ai.openclaw.app.resolveAgentIdFromMainSessionKey

internal data class ChatTimelineTool(
  val key: String,
  val activity: ChatToolActivity,
  val recordedResultFailed: Boolean? = if (activity.result != null) activity.isError else null,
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
    /** The run is still inside this stretch, so its line replaces the working indicator. */
    val live: Boolean = false,
  ) : ChatTimelineItem()

  /** Messages that arrived in a row from the same chat, oldest first. */
  data class IncomingMessages(
    val origin: ChatMessageOrigin,
    val messages: List<Message>,
  ) : ChatTimelineItem() {
    /** The first message keeps its row, so a second one never moves the line being read. */
    val key: String get() = chatTimelineItemKey(messages.first())
  }

  data class QuestionPrompt(
    val prompt: ChatQuestionPrompt,
    val inHistory: Boolean = false,
  ) : ChatTimelineItem()

  data class ConnectorSignIn(
    val request: ChatConnectorSignInRequest,
  ) : ChatTimelineItem()

  data class WorkspaceConflict(
    val key: String,
    val conflict: ChatWorkspaceConflict,
  ) : ChatTimelineItem()

  data class CommandReceipt(
    val receipt: ChatCommandReceipt,
  ) : ChatTimelineItem()

  data class WorkedSummary(
    val key: String,
    val durationMs: Long?,
    val outcomes: Map<WorkedToolOutcome, Int>,
    /** Tool calls and notes, oldest first. They open in Activity. */
    val work: List<ChatTimelineItem> = emptyList(),
  ) : ChatTimelineItem() {
    /** Null when notes sit between the steps; the time worked describes that stretch better. */
    val tools: ToolActivity?
      get() {
        val groups = work.filterIsInstance<ToolActivity>()
        return if (groups.size == work.size) groups.firstOrNull()?.copy(tools = groups.flatMap { it.tools }) else null
      }
  }

  /** The source keeps only part of a long reply. This is not a message the app can expand. */
  data class CatalogLimit(
    val messageId: String,
  ) : ChatTimelineItem()

  data class NodePermission(
    val permission: ChatNodePermission,
  ) : ChatTimelineItem()

  /** Children that finished and brought the turn back. It stays visible above the reply. */
  data class DelegationReceipt(
    val key: String,
    val children: List<ChatSubagentCompletion>,
    val waitedMs: Long?,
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
    val timestampMs: Long? = null,
  ) : ChatTimelineItem()

  /** Messages between two loaded ranges that the reader can still request. */
  object HistoryGap : ChatTimelineItem()

  object Thinking : ChatTimelineItem()

  data class ResultWait(
    val forSubagents: Boolean,
  ) : ChatTimelineItem()
}

internal enum class SystemDividerKind {
  Compaction,
  Reset,
  Resumed,
  ProjectMove,
  ModelChange,
  GatewayRestart,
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
  val latestUserMessageId: String?,
  val latestUserMessageVersion: String?,
  val rawHistoryVersionPrefix: String,
  val workSpans: List<PreparedChatWorkSpan>,
  val toolScope: String,
  val toolScopesByRun: Map<String, String>,
  val liveDisclosureKeys: Map<String, String>,
  val nodePermission: ChatNodePermission? = null,
)

internal fun prepareChatHistory(
  messages: List<ChatMessage>,
  sessionKey: String,
  mainSessionKey: String,
  gapAfterEntryId: String? = null,
): PreparedChatHistory {
  val toolScopes = toolScopes(messages)
  val rows = buildTranscriptTimeline(messages, toolScopes, gapAfterEntryId)
  val workSpans = prepareCompletedWorkSpans(rows, messages, sessionKey, mainSessionKey)
  val toolScopesByRun = messages.mapIndexedNotNull { index, message -> message.runId?.let { it to toolScopes[index] } }.distinctBy { it.first }.toMap()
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
    toolScope = messages.indexOfLast { it.startsToolScope() }.takeIf { it >= 0 }?.let { toolScopes[it] } ?: "root",
    toolScopesByRun = toolScopesByRun,
    liveDisclosureKeys = liveDisclosureKeys,
    nodePermission = currentNodePermission(messages),
  )
}

/** Newest rows come first, so a decision goes just below the last message sent before it. */
private fun List<ChatTimelineItem>.decisionIndex(created: Long): Int = indexOfFirst { item -> ((item as? ChatTimelineItem.Message)?.message?.timestampMs ?: Long.MAX_VALUE) <= created }.takeIf { it >= 0 } ?: size

private fun List<ChatTimelineItem>.questionIndex(prompt: ChatQuestionPrompt): Int {
  val run = prompt.record.runId
  val created = prompt.record.createdAtMs
  var byTime: Int? = null
  var beforeRun: Int? = null
  forEachIndexed { index, item ->
    val timestamp =
      when (item) {
        is ChatTimelineItem.Message -> item.message.timestampMs
        is ChatTimelineItem.SystemDivider -> item.timestampMs
        else -> null
      }
    val preceding = timestamp != null && timestamp <= created
    if (preceding && byTime == null) byTime = index
    val sameRun =
      when (item) {
        is ChatTimelineItem.Message -> run != null && run in item.knownRunIds
        is ChatTimelineItem.ToolActivity -> run != null && run in item.knownRunIds
        else -> false
      }
    if (sameRun) {
      if (preceding) return index
      beforeRun = index + 1
    }
  }
  return beforeRun ?: byTime ?: size
}

internal fun PreparedChatHistory.buildTimeline(
  pendingRunCount: Int,
  pendingToolCalls: List<ChatPendingToolCall>,
  streamingAssistantText: String?,
  outboxItems: List<ChatOutboxItem> = emptyList(),
  recoveryOutboxItems: List<ChatOutboxItem> = emptyList(),
  questions: List<ChatQuestionPrompt> = emptyList(),
  connectorSignIns: List<ChatConnectorSignInRequest> = emptyList(),
  approvals: List<GatewayExecApprovalRecord> = emptyList(),
  activeRunId: String? = null,
  subagentRunning: Boolean = false,
  commandWaiting: Boolean = false,
  display: ChatDisplayOptions = ChatDisplayOptions(),
): ChatTimeline {
  val stream = streamingAssistantText?.trim()?.takeIf { it.isNotEmpty() }
  val latestTurnLive = pendingRunCount > 0 || pendingToolCalls.any { !it.isComplete } || stream != null
  val resultWait =
    when {
      latestTurnLive -> null
      subagentRunning -> ChatTimelineItem.ResultWait(forSubagents = true)
      commandWaiting -> ChatTimelineItem.ResultWait(forSubagents = false)
      else -> null
    }
  val (active, finished) =
    questions.partition {
      when (it.status()) {
        ChatQuestionStatus.Pending, ChatQuestionStatus.Submitting -> true
        else -> false
      }
    }
  val sourceItems =
    buildList<ChatTimelineItem> {
      // reverseLayout: index 0 renders bottom-most; queued commands are the newest user input.
      active.asReversed().forEach { prompt -> add(ChatTimelineItem.QuestionPrompt(prompt)) }
      connectorSignIns.asReversed().forEach { request -> add(ChatTimelineItem.ConnectorSignIn(request)) }
      outboxItems.asReversed().forEach { item -> add(ChatTimelineItem.OutboxCommand(item)) }
      recoveryOutboxItems.asReversed().forEach { item -> add(ChatTimelineItem.RecoveryOutboxCommand(item)) }
      if (recoveryOutboxItems.isNotEmpty()) add(ChatTimelineItem.OutboxRecoveryHeader(recoveryOutboxItems.size))
      if (stream != null) add(ChatTimelineItem.StreamingAssistant(stream))
      if (pendingRunCount > 0 && stream == null) add(ChatTimelineItem.Thinking)
      resultWait?.let { add(it) }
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
            val work = span.workRowIndexes.map { rows[it] }
            addAll(work.asReversed().flatMap { it.decisions(questions) })
            add(ChatTimelineItem.WorkedSummary(span.key, span.durationMs, span.outcomes, work))
          }
          rowIndex = span.start - 1
          spanIndex--
        } else {
          add(rows[rowIndex--])
        }
      }
      approvals
        .sortedBy { it.request.createdAtMs ?: it.resolvedAtMs }
        .map { decisionIndex(it.request.createdAtMs ?: it.resolvedAtMs) to ChatTimelineItem.CommandReceipt(ChatCommandReceipt.Approval(it)) }
        .sortedByDescending { it.first }
        .forEach { (index, receipt) -> add(index, receipt) }
      if (finished.isNotEmpty()) {
        finished
          .sortedBy { it.record.createdAtMs }
          .map { questionIndex(it) to it }
          .sortedByDescending { it.first }
          .forEach { (index, prompt) -> add(index, ChatTimelineItem.QuestionPrompt(prompt, inHistory = true)) }
      }
    }
  // A queued message already answers the refusal, so it retires the notice before the Gateway accepts it.
  val permissionNotice = nodePermission?.takeIf { outboxItems.isEmpty() }?.let(ChatTimelineItem::NodePermission)
  val activity =
    projectToolActivity(sourceItems, pendingToolCalls)
      .flatMap { it.decisions(questions) + it }
      .withDisplayOptions(display)
      .withLiveActivity()
      .withIncomingGroups()
      .withCatalogLimits()
  val items = listOfNotNull(permissionNotice) + activity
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
          resultWait != null,
        ) + (items.first() as? ChatTimelineItem.CommandReceipt)?.let { ":decision=${it.receipt.key}" }.orEmpty()
      },
  )
}

/** Steps in progress and the working indicator share one line. */
private fun List<ChatTimelineItem>.withLiveActivity(): List<ChatTimelineItem> {
  val index = indexOfFirst { it is ChatTimelineItem.Message || it is ChatTimelineItem.ToolActivity || it is ChatTimelineItem.WorkedSummary }
  val sharesLine = ChatTimelineItem.Thinking in this && getOrNull(index) is ChatTimelineItem.ToolActivity
  return mapIndexedNotNull { position, item ->
    when {
      sharesLine && item === ChatTimelineItem.Thinking -> null
      item is ChatTimelineItem.ToolActivity && ((sharesLine && position == index) || item.liveTools.values.any { !it.isComplete }) -> item.copy(live = true)
      else -> item
    }
  }
}

/** Whether this row shows the saved message, alone or among messages from the same chat. */
internal fun ChatTimelineItem.holds(entryId: String): Boolean =
  when (this) {
    is ChatTimelineItem.Message -> message.entryId == entryId
    is ChatTimelineItem.IncomingMessages -> messages.any { it.message.entryId == entryId }
    else -> false
  }

/** Only the source session joins messages: two chats can share one title. */
private fun List<ChatTimelineItem>.withIncomingGroups(): List<ChatTimelineItem> {
  fun source(item: ChatTimelineItem?) =
    (item as? ChatTimelineItem.Message)
      ?.message
      ?.origin
      ?.takeIf { !it.automation }
      ?.sessionKey
  if (indices.none { source(this[it]) != null && source(getOrNull(it + 1)) == source(this[it]) }) return this
  val result = mutableListOf<ChatTimelineItem>()
  var index = 0
  while (index < size) {
    val key = source(this[index])
    var end = index + 1
    while (key != null && end < size && source(this[end]) == key) end++
    if (end - index > 1) {
      val messages = subList(index, end).asReversed().map { it as ChatTimelineItem.Message }
      result += ChatTimelineItem.IncomingMessages(checkNotNull(messages.first().message.origin), messages)
    } else {
      result += this[index]
    }
    index = end
  }
  return result
}

private fun List<ChatTimelineItem>.withCatalogLimits(): List<ChatTimelineItem> =
  flatMap { item ->
    val message = (item as? ChatTimelineItem.Message)?.message
    if (message?.catalogTruncated == true) listOf(ChatTimelineItem.CatalogLimit(message.id), item) else listOf(item)
  }

/** Stopped commands and finished questions stay under the work they belong to, even when it is folded. */
private fun ChatTimelineItem.decisions(questions: List<ChatQuestionPrompt>): List<ChatTimelineItem> = finishedQuestions(questions) + stoppedReviews()

/** The transcript keeps a finished question after the Gateway or the app forgets the live one. */
private fun ChatTimelineItem.finishedQuestions(live: List<ChatQuestionPrompt>): List<ChatTimelineItem.QuestionPrompt> =
  (this as? ChatTimelineItem.ToolActivity)
    ?.tools
    .orEmpty()
    .mapNotNull { tool ->
      val asked = tool.activity.askedQuestions.ifEmpty { return@mapNotNull null }
      val outcome = tool.activity.questionOutcome ?: return@mapNotNull null
      val runId = tool.key.removeSuffix(":${tool.activity.toolCallId}")
      val shown =
        live.any { prompt ->
          (runId.isEmpty() || prompt.record.runId == null || prompt.record.runId == runId) &&
            prompt.record.questions.map { it.questionId to it.question } == asked.map { it.questionId to it.question }
        }
      if (shown) return@mapNotNull null
      val record = QuestionRecord(id = tool.key, questions = asked, createdAtMs = 0, expiresAtMs = 0, status = outcome.status, answers = outcome.answers)
      ChatTimelineItem.QuestionPrompt(ChatQuestionPrompt(record, answeredLocally = true), inHistory = true)
    }.asReversed()

private fun ChatTimelineItem.stoppedReviews(): List<ChatTimelineItem.CommandReceipt> =
  (this as? ChatTimelineItem.ToolActivity)
    ?.tools
    .orEmpty()
    .mapNotNull { tool ->
      val review =
        tool.activity.reviews
          .lastOrNull()
          ?.takeUnless { it.status == ChatCommandReviewStatus.Allowed || it.status == ChatCommandReviewStatus.Reviewing } ?: return@mapNotNull null
      val command = completedCommandText(tool.activity) ?: readableToolName(tool.activity.name)
      ChatTimelineItem.CommandReceipt(ChatCommandReceipt.Automatic("${tool.identity.first}:${tool.identity.second}:${review.id}", command, review))
    }.asReversed()

// Gateway projects sessions_send user inputs as assistant rows; they still start a new turn.
internal fun ChatMessage.isForwardedBoundary(): Boolean =
  role.trim().equals("assistant", ignoreCase = true) &&
    provenance?.kind == "inter_session" && provenance.sourceTool == "sessions_send"

internal fun ChatMessage.isHiddenHarnessContext(): Boolean =
  role == "user" &&
    provenance?.kind == "internal_system" &&
    provenance.sourceTool == "cli_harness_context"

/** Known only when children woke the turn and both ends of the wait carry a time. */
private fun waitedForSubagents(
  messages: List<ChatMessage>,
  index: Int,
): Long? {
  val resumedAt = messages[index].takeIf { it.continuation == "subagent" }?.timestampMs ?: return null
  val stoppedAt =
    messages
      .subList(0, index)
      .takeLastWhile { it.role != "user" && !it.turnBoundary && !it.isForwardedBoundary() }
      .lastOrNull { it.completedSubagents.isEmpty() }
      ?.timestampMs ?: return null
  return (resumedAt - stoppedAt).takeIf { it > 0 }
}

/** Build transcript rows in source order so hidden turn boundaries fence tool groups. */
private fun buildTranscriptTimeline(
  messages: List<ChatMessage>,
  toolScopes: List<String>,
  gapAfterEntryId: String?,
): MutableList<ChatTimelineItem> {
  val toolsByMessage = projectTranscriptToolActivity(messages)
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
      if (gapAfterEntryId != null && messages.getOrNull(index - 1)?.entryId == gapAfterEntryId) {
        flushToolActivity()
        add(ChatTimelineItem.HistoryGap)
        pendingTurnBoundary = true
      }
      if (toolScope != toolScopes[index] || message.startsToolScope()) {
        flushToolActivity()
        toolScope = toolScopes[index]
      }
      if (message.turnBoundary || message.isForwardedBoundary() || message.isHiddenHarnessContext()) {
        flushToolActivity()
        pendingTurnBoundary = true
      }
      if (message.completedSubagents.isNotEmpty()) {
        flushToolActivity()
        val earlier = lastOrNull() as? ChatTimelineItem.DelegationReceipt
        if (earlier != null) removeAt(lastIndex)
        add(
          ChatTimelineItem.DelegationReceipt(
            key = earlier?.key ?: message.entryId ?: message.id,
            children = (earlier?.children.orEmpty() + message.completedSubagents).associateBy { it.sessionKey to it.runId }.values.toList(),
            waitedMs = earlier?.waitedMs ?: waitedForSubagents(messages, index),
          ),
        )
        return@forEachIndexed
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
    is ChatTimelineItem.IncomingMessages -> item.key
    is ChatTimelineItem.OutboxCommand -> "outbox:${item.item.id}"
    is ChatTimelineItem.RecoveryOutboxCommand -> "outbox-recovery:${item.item.id}"
    is ChatTimelineItem.OutboxRecoveryHeader -> "outbox-recovery-header"
    is ChatTimelineItem.ToolActivity -> "tools:${item.disclosureKey}"
    is ChatTimelineItem.QuestionPrompt -> if (item.inHistory) "question-history:${item.prompt.record.id}" else "question:${item.prompt.record.id}"
    is ChatTimelineItem.ConnectorSignIn -> "connector-signin:${item.request.serverName}"
    is ChatTimelineItem.WorkspaceConflict -> item.key
    is ChatTimelineItem.CommandReceipt -> "command-review:${item.receipt.key}"
    is ChatTimelineItem.WorkedSummary -> "worked:${item.key}"
    is ChatTimelineItem.NodePermission -> "node-permission:${item.permission.nodeId}:${item.permission.command}"
    is ChatTimelineItem.CatalogLimit -> "catalog-limit:${item.messageId}"
    is ChatTimelineItem.DelegationReceipt -> "delegation:${item.key}"
    is ChatTimelineItem.SystemNotice -> item.key
    is ChatTimelineItem.SystemDivider -> item.key
    is ChatTimelineItem.StreamingAssistant -> "stream"
    ChatTimelineItem.HistoryGap -> "history-gap"
    ChatTimelineItem.Thinking -> "thinking"
    is ChatTimelineItem.ResultWait -> "subagent-wait"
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
          label = nativeString("Context compacted"),
          metric = saved?.let { nativeString("saved \$count tokens", formatCompactTokenCount(it)) },
        )
      }

      "reset" -> {
        ChatTimelineItem.SystemDivider(
          key = "divider:reset:$keySuffix",
          kind = SystemDividerKind.Reset,
          label = nativeString("Session reset"),
          secondary = nativeString("The earlier conversation was cleared."),
          timestampMs = message.timestampMs,
        )
      }

      "workspace-conflict" -> {
        marker.conflict?.let { ChatTimelineItem.WorkspaceConflict("workspace-conflict:$keySuffix", it) }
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
    val keySuffix = message.entryId ?: message.idempotencyKey ?: "${message.timestampMs ?: "missing"}:$index"
    if (provenance.sourceTool == "main_session_restart_recovery") {
      return ChatTimelineItem.SystemDivider(key = "resumed:$keySuffix", kind = SystemDividerKind.Resumed, label = nativeString("Resumed after reconnecting"))
    }
    val body = chatMessagePlainText(message.content).removePrefix("[System] ")
    if (provenance.sourceTool == "restart-sentinel") {
      return ChatTimelineItem.SystemDivider(
        key = "divider:gateway-restart:$keySuffix",
        kind = SystemDividerKind.GatewayRestart,
        label = nativeString("Gateway restarted"),
        // The Gateway sends this exact sentence when it has no reason to give.
        secondary = body.takeIf { it.isNotBlank() && it != "Gateway restarted." },
      )
    }
    if (body.isBlank()) return null
    return ChatTimelineItem.SystemNotice(
      key = "system-notice:$keySuffix",
      label = nativeString("System"),
      body = body,
    )
  }

  if (message.role == "assistant" && message.deliveryMirror?.kind == "model-fallback") {
    val keySuffix = message.entryId ?: message.idempotencyKey ?: "${message.timestampMs ?: "missing"}:$index"
    message.deliveryMirror.modelChangeLabel()?.let {
      return ChatTimelineItem.SystemDivider(key = "divider:model:$keySuffix", kind = SystemDividerKind.ModelChange, label = it)
    }
    val body = chatMessagePlainText(message.content)
    if (body.isBlank()) return null
    return ChatTimelineItem.SystemNotice(
      key = "system-notice:model-fallback:$keySuffix",
      label = nativeString("System"),
      body = body,
    )
  }

  return message.takeIf { it.content.isNotEmpty() }?.let(ChatTimelineItem::Message)
}

/** Null when the Gateway did not record both models, or recorded a speed or retry notice instead. */
private fun ChatDeliveryMirror.modelChangeLabel(): String? {
  val from = fromModel ?: return null
  val to = toModel ?: return null
  if (phase != null && phase != "restored") return null
  // The same model on another provider is a route change, so name the provider.
  val sameModel = from.substringAfterLast('/') == to.substringAfterLast('/')
  val name = if (sameModel && '/' in to) providerDisplayName(to.substringBefore('/')) else to.substringAfterLast('/')
  return if (phase == "restored") nativeString("Back to \$name", name) else nativeString("Switched to \$name", name)
}

// Results belong to their invocation even when commentary separates the two.
// Keep their display at the original call instead of manufacturing a second Tool row.
private class TranscriptTool(
  var activity: ChatToolActivity,
  var runId: String?,
  var pending: Boolean,
  var lastFailureMessageIndex: Int,
  var hasRecordedResult: Boolean,
)

private class TranscriptMessageTools {
  val displayedTools = mutableListOf<TranscriptTool>()

  // A mixed result carrier shares ownership with the call displayed earlier.
  val relatedTools = mutableListOf<TranscriptTool>()
}

private val ChatToolActivity.requiresReply: Boolean
  get() = hasFailedOutcome || activity?.status == "blocked"

private fun projectTranscriptToolActivity(messages: List<ChatMessage>): List<TranscriptMessageTools> {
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
      val tool = content.toolActivity?.let { raw -> raw.copy(activity = message.activity?.firstOrNull { it.toolCallId == raw.toolCallId }, activityPrepared = message.activity != null) } ?: return@forEach
      val result = content.type.equals("toolResult", ignoreCase = true)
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
        owner.activity = mergeToolActivity(owner.activity, tool)
        // A received result settles the call even when its display text is empty.
        owner.pending = false
        owner.hasRecordedResult = true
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
            tool.result.isNullOrBlank() && !tool.isError && tool.arguments.isNullOrEmpty()
        if (!emptyOrphan) {
          val preparedStatus = tool.activity?.takeIf { it.phase == "end" }?.status
          val settled = result || tool.result != null || preparedStatus in setOf("completed", "failed", "blocked", "skipped")
          val projection = TranscriptTool(tool, message.runId, !settled, if (tool.requiresReply) messageIndex else -1, result || tool.result != null)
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
    name = previous.name.takeUnless { it == "tool" } ?: next.name,
    detail = previous.detail ?: next.detail,
    result = next.result ?: previous.result,
    isError = previous.isError || next.isError,
    arguments = previous.arguments ?: next.arguments,
    exitCode = next.exitCode ?: previous.exitCode,
    durationMs = next.durationMs ?: previous.durationMs,
    catalogTruncated = next.catalogTruncated || previous.catalogTruncated,
    reviews = next.reviews.ifEmpty { previous.reviews },
    askedQuestions = previous.askedQuestions.ifEmpty { next.askedQuestions },
    questionOutcome = next.questionOutcome ?: previous.questionOutcome,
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
        ChatTimelineTool(part.presentationKey(source, index), part.activity, if (part.hasRecordedResult) part.activity.isError else null)
      } else {
        val activity = mergeToolActivity(previous.activity, part.activity)
        previous.copy(activity = activity, recordedResultFailed = if (previous.recordedResultFailed != null || part.hasRecordedResult) activity.isError else null)
      }
  }
  return merged.values.toList()
}

internal fun ChatMessage.startsUserTurn(): Boolean =
  role.equals("user", ignoreCase = true) &&
    (content.isEmpty() || content.any { it.toolActivity == null || !it.type.equals("toolResult", ignoreCase = true) })

private fun ChatMessage.startsToolScope(): Boolean = startsUserTurn() || turnBoundary || isForwardedBoundary() || transcriptMarker != null

internal fun ChatMessage.toolScopeKey(): String = idempotencyKey ?: entryId ?: id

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

private fun toolScopes(messages: List<ChatMessage>): List<String> {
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
