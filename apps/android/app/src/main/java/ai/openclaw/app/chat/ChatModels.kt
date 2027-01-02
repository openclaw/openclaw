package ai.openclaw.app.chat

import ai.openclaw.app.asJsonStringOrNull
import ai.openclaw.app.gateway.Question
import ai.openclaw.app.gateway.SessionObserverDigest
import ai.openclaw.app.gateway.isInboundMediaSource
import ai.openclaw.app.resolveAgentIdFromMainSessionKey
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.util.Locale

private val visibleChatMessageRoles = setOf("user", "assistant", "system", "custom", "toolresult")
internal const val CHAT_IMAGE_MAX_BASE64_CHARS = 300 * 1024
internal const val CHAT_COMPOSER_MAX_IMAGE_DECODED_BYTES = 6L * 1024L * 1024L

/** Wire text for an attachment-only send. */
internal const val CHAT_ATTACHMENT_PLACEHOLDER_TEXT = "See attached."

/** Keeps transcript rows limited to roles Android renders as user-visible chat. */
internal fun normalizeVisibleChatMessageRole(role: String?): String? =
  role
    ?.trim()
    ?.lowercase(Locale.US)
    ?.let { if (it == "tool" || it == "tool_result") "toolresult" else it }
    ?.takeIf(visibleChatMessageRoles::contains)

/** Shares the transcript tool error contract across activity display and source evidence. */
internal fun isChatToolError(value: JsonObject): Boolean = (value["isError"]?.takeUnless { it is JsonNull } ?: value["is_error"]) == JsonPrimitive(true)

internal fun normalizeChatToolContentType(type: String?): String? =
  when (type?.lowercase(Locale.US)) {
    "toolcall", "tool_call", "tooluse", "tool_use" -> "toolCall"
    "toolresult", "tool_result", "tool_result_block" -> "toolResult"
    else -> null
  }

/**
 * Chat transcript item as delivered by gateway chat history and live chat events.
 */
data class ChatMessage(
  val id: String,
  val role: String,
  val content: List<ChatMessageContent>,
  val timestampMs: Long?,
  val idempotencyKey: String? = null,
  val runId: String? = null,
  val steerTargetRunId: String? = null,
  /** Canonical transcript-tree identity supplied by chat.history. */
  val entryId: String? = null,
  val truncated: Boolean = false,
  val isSyntheticDisplay: Boolean = false,
  val provenance: ChatMessageProvenance? = null,
  val transcriptMarker: ChatTranscriptMarker? = null,
  val sender: ChatMessageSender? = null,
  val origin: ChatMessageOrigin? = null,
  val submittedContext: List<ChatSubmittedContext> = emptyList(),
  /** Children this receipt reports. Only the receipt itself carries them. */
  val completedSubagents: List<ChatSubagentCompletion> = emptyList(),
  /** What woke the turn again, such as "subagent". */
  val continuation: String? = null,
  val provider: String? = null,
  val model: String? = null,
  val deliveryMirror: ChatDeliveryMirror? = null,
  val asksQuestion: Boolean = false,
  val usage: ChatMessageUsage? = null,
  val cost: ChatMessageCost? = null,
  /** Starts a turn whose input was intentionally omitted from display history. */
  val turnBoundary: Boolean = false,
  /** Display phase supplied by the Gateway, including signed text blocks. */
  val phase: String? = null,
  val isError: Boolean = false,
  val interrupted: Boolean = false,
  val replyTo: ChatMessageReply? = null,
  /** An external session kept only part of this text. Nothing more can be requested. */
  val catalogTruncated: Boolean = false,
  @kotlinx.serialization.Transient val activity: List<ChatAgentActivity>? = null,
  @kotlinx.serialization.Transient val displayPosition: ChatHistoryPosition? = null,
  /** Canonical content for cache writes and connection retirement. */
  @kotlinx.serialization.Transient val privateCommandRedactedContent: List<ChatMessageContent>? = null,
) {
  internal fun retiringPrivateCommandDisplay(): ChatMessage = privateCommandRedactedContent?.let { copy(content = it, privateCommandRedactedContent = null) } ?: this

  // Synthetic mirrors and commentary borrow a transcript ID, not its canonical text.
  // Keep the ID for timeline actions, but never use it to recover or retain full text.
  internal val canReadFullMessage: Boolean
    get() = role == "assistant" && truncated && !isSyntheticDisplay && !entryId.isNullOrBlank()

  internal fun matchesFullRead(other: ChatMessage): Boolean = canReadFullMessage && other.canReadFullMessage && entryId == other.entryId && content == other.content
}

@Serializable
data class ChatDeliveryMirror(
  val kind: String,
  val phase: String? = null,
  val fromModel: String? = null,
  val toModel: String? = null,
)

private val transcriptOnlyOpenClawModels = setOf("delivery-mirror", "gateway-injected")
private val openClawDeliveryMirrorKinds =
  setOf(
    "channel-final",
    "channel-final-suppressed",
    "message-tool-source-reply",
    "cron-direct-delivery-context",
    "model-fallback",
  )

internal fun ChatMessage.isTranscriptOnlyOpenClawAssistant(): Boolean =
  role == "assistant" &&
    ((provider == "openclaw" && model in transcriptOnlyOpenClawModels) || deliveryMirror?.kind in openClawDeliveryMirrorKinds)

@Serializable
data class ChatMessageUsage(
  val input: Long? = null,
  val output: Long? = null,
  val cacheRead: Long? = null,
  val cacheWrite: Long? = null,
)

@Serializable
data class ChatMessageCost(
  val input: Double? = null,
  val output: Double? = null,
  val cacheRead: Double? = null,
  val cacheWrite: Double? = null,
  val total: Double? = null,
)

internal sealed interface ChatFullMessageState {
  data object Loading : ChatFullMessageState

  data class Loaded(
    val content: List<ChatMessageContent>,
  ) : ChatFullMessageState

  data class Unavailable(
    val reason: ChatFullMessageUnavailable,
  ) : ChatFullMessageState

  data object Failed : ChatFullMessageState
}

internal enum class ChatFullMessageUnavailable {
  GatewayUpdate,
  Disconnected,
  NotFound,
  TooLarge,
}

@Serializable
data class ChatMessageProvenance(
  val kind: String,
  val sourceTool: String? = null,
)

@Serializable
data class ChatTranscriptMarker(
  val kind: String,
  val id: String? = null,
  val tokensBefore: Double? = null,
  val tokensAfter: Double? = null,
  val projectName: String? = null,
  val conflict: ChatWorkspaceConflict? = null,
)

/** One selectable transcript branch returned by sessions.branches.list. */
data class SessionBranch(
  val leafEntryId: String,
  val headline: String,
  val messageCount: Int,
  val updatedAt: String?,
  val active: Boolean,
)

data class SessionRewindResult(
  val editorText: String?,
  val editorAttachments: List<SessionEditorAttachment>,
)

data class SessionForkResult(
  val sessionKey: String,
  val editorText: String?,
  val editorAttachments: List<SessionEditorAttachment>,
)

data class SessionEditorAttachment(
  val mimeType: String,
  val data: String,
  val fileName: String? = null,
)

/**
 * One content part in a chat message; media carries either bounded base64 or a managed artifact reference.
 */
data class ChatMessageContent(
  val type: String = "text",
  val text: String? = null,
  val mimeType: String? = null,
  val fileName: String? = null,
  val artifactId: String? = null,
  val url: String? = null,
  val openUrl: String? = null,
  val alt: String? = null,
  val width: Int? = null,
  val height: Int? = null,
  val sizeBytes: Long? = null,
  val base64: String? = null,
  val durationMs: Long? = null,
  val playback: String? = null,
  val widget: ChatWidgetPreview? = null,
  val toolActivity: ChatToolActivity? = null,
  /** True when the Gateway recorded that this audio attachment was transcribed for the turn. */
  val transcribed: Boolean = false,
  val pluginRecommendation: ChatPluginRecommendation? = null,
  val pluginInstall: ChatPluginInstallReceipt? = null,
)

/**
 * A plugin the Gateway attached to an assistant reply. It only names a catalog listing: whether it is
 * installed or can be installed is always read again from the Gateway.
 */
@Serializable
data class ChatPluginRecommendation(
  val id: String,
  val name: String,
  val official: Boolean = false,
  val pluginId: String? = null,
)

@Serializable
data class ChatPluginInstallReceipt(
  val pluginId: String,
  val name: String,
  val installed: Boolean,
  val error: String? = null,
)

@Serializable
data class ChatPluginResult(
  val pluginId: String,
  val summary: String,
)

/** Managed images load by artifact ID; sent uploads load by their canonical inbound reference. */
internal fun ChatMessageContent.imageLoadKey(): String? = artifactId?.takeIf(String::isNotBlank) ?: url?.takeIf(::isInboundMediaSource)

/** Bounded, display-safe projection of a transcript tool block. */
@Serializable
data class ChatToolActivity(
  val toolCallId: String?,
  val name: String,
  val detail: String?,
  val result: String?,
  val isError: Boolean,
  val arguments: kotlinx.serialization.json.JsonObject? = null,
  val exitCode: Int? = null,
  val durationMs: Long? = null,
  /** An external session kept only part of this output. */
  val catalogTruncated: Boolean = false,
  @kotlinx.serialization.Transient val activity: ChatAgentActivity? = null,
  @kotlinx.serialization.Transient val activityPrepared: Boolean = false,
  @kotlinx.serialization.Transient val browserTab: ChatBrowserTab? = null,
  @kotlinx.serialization.Transient val connectorSignIn: ChatConnectorSignInRequest? = null,
  @kotlinx.serialization.Transient val nodePermission: ChatNodePermission? = null,
  val reviews: List<ChatCommandReview> = emptyList(),
  /** Confirmed by the Gateway when this call saved an automation. */
  val createdAutomationId: String? = null,
  val pluginResult: ChatPluginResult? = null,
  val askedQuestions: List<Question> = emptyList(),
  val questionOutcome: ChatQuestionOutcome? = null,
)

@Serializable
data class ChatAgentActivity(
  val itemId: String,
  val kind: String,
  val phase: String,
  val title: String,
  val toolCallId: String? = null,
  val name: String? = null,
  val status: String? = null,
  val hideFromChannelProgress: Boolean = false,
  val suppressChannelProgress: Boolean = false,
) {
  val isVisible: Boolean get() = !hideFromChannelProgress && !suppressChannelProgress
}

@Serializable
data class ChatHistoryActivity(
  val messageId: String,
  val items: List<ChatAgentActivity>,
)

data class ChatWidgetPreview(
  val title: String?,
  val path: String,
  val preferredHeight: Int?,
  val sandbox: String,
) {
  val height: Int
    get() = (preferredHeight ?: 320).coerceIn(160, 1200)
}

/**
 * Tool call placeholder shown while a gateway run is still streaming.
 */
data class ChatPendingToolCall(
  val toolCallId: String,
  val name: String,
  val args: kotlinx.serialization.json.JsonObject? = null,
  val startedAtMs: Long,
  val isError: Boolean? = null,
  val liveDiff: ChatDiffStat? = null,
  val activity: ChatAgentActivity? = null,
  val isComplete: Boolean = false,
  val runId: String? = null,
  /** Stable across provisional-to-canonical run ownership changes. */
  val presentationId: String? = null,
  val reviews: List<ChatCommandReview> = emptyList(),
)

data class ChatDiffStat(
  val added: Int,
  val removed: Int,
  val files: Int? = null,
)

enum class ChatPlanStepStatus {
  Pending,
  InProgress,
  Completed,
}

data class ChatPlanStep(
  val step: String,
  val status: ChatPlanStepStatus,
)

data class ChatProgressCard(
  val revision: Int,
  val updatedAt: Long,
  val markdown: String?,
  val steps: List<ChatPlanStep>,
)

internal data class ChatProgressCardGetResult(
  val sessionKey: String?,
  val card: ChatProgressCard?,
)

/** Parses a complete gateway plan snapshot, including legacy string-only steps. */
internal fun parseChatPlanSteps(element: JsonElement?): List<ChatPlanStep> {
  val entries = element as? JsonArray ?: return emptyList()
  return entries.mapNotNull { entry ->
    val step =
      (if (entry is JsonObject) entry["step"] else entry)
        .asJsonStringOrNull()
        ?.trim()
        ?.takeIf { it.isNotEmpty() }
        ?: return@mapNotNull null
    val status =
      if (entry is JsonObject) {
        when (entry["status"].asJsonStringOrNull()) {
          "pending" -> ChatPlanStepStatus.Pending
          "in_progress" -> ChatPlanStepStatus.InProgress
          "completed" -> ChatPlanStepStatus.Completed
          else -> return@mapNotNull null
        }
      } else {
        ChatPlanStepStatus.Pending
      }
    ChatPlanStep(step = step, status = status)
  }
}

internal fun parseChatProgressCardGetResult(element: JsonElement): ChatProgressCardGetResult {
  val result = element as? JsonObject ?: error("Invalid progressCard.get response")
  val rawCard = result["card"] ?: error("Invalid progressCard.get response")
  if (rawCard is JsonNull) {
    return ChatProgressCardGetResult(sessionKey = null, card = null)
  }
  val card = rawCard as? JsonObject ?: error("Invalid progressCard.get response")

  fun integer(key: String): Long? = (card[key] as? JsonPrimitive)?.takeUnless { it.isString }?.content?.toLongOrNull()
  val sessionKey =
    card["sessionKey"]
      .asJsonStringOrNull()
      ?.trim()
      ?.takeIf { it.isNotEmpty() }
      ?: error("Invalid progress card session key")
  val revision =
    integer("revision")
      ?.takeIf { it in 1..Int.MAX_VALUE }
      ?.toInt()
      ?: error("Invalid progress card revision")
  val updatedAt = integer("updatedAt") ?: error("Invalid progress card update time")
  val markdown =
    if (card.containsKey("markdown")) {
      card["markdown"].asJsonStringOrNull()
        ?: error("Invalid progress card markdown")
    } else {
      null
    }?.takeIf { it.isNotBlank() }
  val steps = parseChatPlanSteps(card["steps"])
  val parsedCard =
    ChatProgressCard(
      revision = revision,
      updatedAt = updatedAt,
      markdown = markdown,
      steps = steps,
    ).takeUnless { markdown == null && steps.isEmpty() }
  return ChatProgressCardGetResult(sessionKey = sessionKey, card = parsedCard)
}

/** Gateway-advertised thinking choice for the active provider/model pair. */
data class ChatThinkingLevelOption(
  val id: String,
  val label: String,
)

/** Thinking choices currently shown by chat, including whether the Gateway supplied them. */
data class ChatThinkingLevelSelection(
  val options: List<ChatThinkingLevelOption>,
  val isGatewayProvided: Boolean,
)

/** Gateway wire values accepted by sessions.patch and returned as effectiveFastMode. */
enum class ChatFastMode {
  Off,
  On,
  Automatic,
  ;

  val isEnabled: Boolean
    get() = this != Off

  companion object {
    internal fun fromWireValue(value: String?): ChatFastMode? =
      when (value?.trim()?.lowercase(Locale.US)) {
        "false", "off" -> Off
        "true", "on" -> On
        "auto", "automatic" -> Automatic
        else -> null
      }
  }
}

internal fun ChatFastMode.toWireJson(): JsonPrimitive =
  when (this) {
    ChatFastMode.Off -> JsonPrimitive(false)
    ChatFastMode.On -> JsonPrimitive(true)
    ChatFastMode.Automatic -> JsonPrimitive("auto")
  }

/** Gateway wire values for the permissions applied to new runs in a session. */
enum class ChatPermissionMode(
  val wireValue: String,
) {
  ReadOnly("read-only"),
  Guarded("guarded"),
  Workspace("workspace"),
  Full("full"),
  ;

  companion object {
    internal fun fromWireValue(value: String?): ChatPermissionMode? =
      entries.firstOrNull { mode ->
        mode.wireValue == value?.trim()?.lowercase(Locale.US)
      }
  }
}

internal val defaultChatThinkingLevelSelection =
  ChatThinkingLevelSelection(
    options = emptyList(),
    isGatewayProvided = false,
  )

internal data class ChatActiveRunPresentation(
  val count: Int = 0,
  val runId: String? = null,
  val clockKey: String? = null,
  val outputTokens: Long? = null,
  val thinking: Boolean = false,
  /** Stop was requested for this run and the reply has not ended yet. */
  val stopping: Boolean = false,
)

internal data class ChatMessageHit(
  val sessionKey: String,
  val ownerAgentId: String,
  val sessionId: String,
  val messageId: String,
  val snippet: String,
  val session: ChatSessionEntry?,
)

internal data class ChatMessageTarget(
  val sessionKey: String,
  val agentId: String,
  val messageId: String,
)

/**
 * Stable session selector row; [key] is the gateway session key used in chat requests.
 */
data class ChatSessionEntry(
  val key: String,
  val updatedAtMs: Long?,
  val sessionId: String? = null,
  val ownerAgentId: String? = null,
  val createdActorType: String? = null,
  val createdVia: String? = null,
  val subject: String? = null,
  val classification: String? = null,
  val accountId: String? = null,
  val peerKind: String? = null,
  val isMain: Boolean? = null,
  val isBackground: Boolean? = null,
  val hasClassificationMetadata: Boolean =
    classification != null || accountId != null || peerKind != null || isMain != null || isBackground != null,
  val displayName: String? = null,
  val derivedTitle: String? = null,
  val label: String? = null,
  /** Automatic device label; explicit labels and generated display names take precedence. */
  val autoLabel: String? = null,
  /** In-memory presentation fallback; never server metadata or cached session state. */
  val localFallbackTitle: String? = null,
  val kind: String? = null,
  val category: String? = null,
  val color: String? = null,
  val hasColorMetadata: Boolean = color != null,
  val pinned: Boolean? = null,
  val archived: Boolean? = null,
  val worktreeState: String? = null,
  val sharingRole: String? = null,
  val visibility: String? = null,
  /** What an invited person may do here. Absent for the owner and for chats nobody was invited to. */
  val invitedAccess: String? = null,
  /** The person who decides here: an assigned owner, or whoever created the chat. */
  val ownerName: String? = null,
  val hasSharingRoleMetadata: Boolean = sharingRole != null,
  val hasVisibilityMetadata: Boolean = visibility != null,
  val unread: Boolean? = null,
  val createdAt: Long? = null,
  val lastReadAt: Long? = null,
  val markedUnreadAt: Long? = null,
  val hasMarkedUnreadMetadata: Boolean = markedUnreadAt != null,
  val snoozedUntil: Long? = null,
  val snoozedAt: Long? = null,
  // Gateway-to-handset offset at receipt. Local presentation only; never patch the wire deadline.
  val snoozeClockOffsetMs: Long = 0L,
  val hasSnoozedUntilMetadata: Boolean = snoozedUntil != null,
  val hasSnoozedAtMetadata: Boolean = snoozedAt != null,
  val agentStatus: ChatSessionAgentStatus? = null,
  val hasAgentStatusMetadata: Boolean = agentStatus != null,
  val observerDigest: SessionObserverDigest? = null,
  val hasObserverDigestMetadata: Boolean = observerDigest != null,
  val lastActivityAt: Long? = null,
  val lastMessagePreview: String? = null,
  val inputTokens: Long? = null,
  val totalTokens: Long? = null,
  val hasTotalTokensMetadata: Boolean = totalTokens != null,
  val totalTokensFresh: Boolean? = null,
  val modelProvider: String? = null,
  val model: String? = null,
  val modelSelectionLocked: Boolean? = null,
  val agentRuntimeId: String? = null,
  val thinkingLevel: String? = null,
  val thinkingLevels: List<ChatThinkingLevelOption>? = null,
  val thinkingDefault: String? = null,
  val permissionMode: ChatPermissionMode? = null,
  val hasPermissionModeMetadata: Boolean = permissionMode != null,
  val permissionModePending: Boolean? = null,
  val toolOverrides: kotlinx.serialization.json.JsonObject? = null,
  val hasToolOverridesMetadata: Boolean = toolOverrides != null,
  val fastMode: ChatFastMode? = null,
  val effectiveFastMode: ChatFastMode? = null,
  val hasFastModeMetadata: Boolean = fastMode != null,
  val hasEffectiveFastModeMetadata: Boolean = effectiveFastMode != null,
  val contextTokens: Long? = null,
  val estimatedCostUsd: Double? = null,
  val hasContextUsageMetadata: Boolean = totalTokens != null || totalTokensFresh != null || contextTokens != null,
  /** How the Gateway treats a message sent while a reply is running, unless the message says otherwise. */
  val effectiveQueueMode: String? = null,
  val hasActiveRun: Boolean? = null,
  val activeRunIds: List<String>? = null,
  val hasActiveRunMetadata: Boolean = hasActiveRun != null || activeRunIds != null,
  val hasActiveRunIdsMetadata: Boolean = activeRunIds != null,
  val parentSessionKey: String? = null,
  /** The Gateway keeps this row at the top level of navigation despite its parent link. */
  val sidebarRoot: Boolean? = null,
  val sidebarParentKey: String? = null,
  /** The chat is filed under a parent this account can't see, so the Gateway leaves out its key. */
  val sidebarParentHidden: Boolean? = null,
  val worktreeId: String? = null,
  val hasWorktreeMetadata: Boolean = worktreeId != null,
  val device: ChatSessionDevice? = null,
  val hasDeviceMetadata: Boolean = device != null,
  val spawnDepth: Int? = null,
  val forkedFromParent: Boolean? = null,
  val spawnedBy: String? = null,
  val hasActiveSubagentRun: Boolean? = null,
  val placement: ChatPlacement? = null,
  val hasPlacementMetadata: Boolean = placement != null,
  val goal: ChatGoal? = null,
  val hasGoalMetadata: Boolean = goal != null,
  val subagentRunState: String? = null,
  val swarmGroupId: String? = null,
  val swarmPhase: String? = null,
  val swarmPhaseRank: Int? = null,
  val swarmLog: String? = null,
  val status: String? = null,
  val lastRunError: String? = null,
  val startedAt: Long? = null,
  val endedAt: Long? = null,
  val runtimeMs: Long? = null,
  val outputTokens: Long? = null,
  val hasSessionUsageMetadata: Boolean =
    inputTokens != null || outputTokens != null || estimatedCostUsd != null,
  val hasRunMetadata: Boolean =
    status != null || startedAt != null || endedAt != null || runtimeMs != null || outputTokens != null,
  internal val snapshotAtMs: Long? = null,
  internal val lastRunId: String? = null,
) {
  val localSnoozeWakeMs: Long? get() = snoozedUntil?.let { it + snoozeClockOffsetMs }

  fun isSnoozed(nowMs: Long): Boolean = localSnoozeWakeMs?.let { it > nowMs } == true
}

/** Same rule as isPinnableSessionEntry in the Gateway, which refuses to pin child sessions. */
internal fun ChatSessionEntry.isPinnable(): Boolean {
  val agentId = resolveAgentIdFromMainSessionKey(key)
  if (key.removePrefix("agent:$agentId:").startsWith("subagent:") || sidebarParentHidden == true) return false
  if (sidebarRoot == true) return true
  if (sidebarParentKey != null || !spawnedBy.isNullOrBlank()) return false
  val parentKey = parentSessionKey?.trim().orEmpty()
  return parentKey.isEmpty() || parentKey == "agent:$agentId:main"
}

// Match Gateway precedence: terminal status wins; only missing live flags use historical status.
internal fun isSessionRunActive(
  hasActiveRun: Boolean?,
  status: String?,
): Boolean =
  when (status?.trim()?.lowercase()) {
    null, "" -> hasActiveRun == true
    "queued", "running" -> hasActiveRun ?: true
    else -> false
  }

internal data class ChatSessionPatch(
  val key: String,
  val ownerAgentId: String? = null,
  val expectedSessionId: String? = null,
  val expectedSidebarParentKey: String? = null,
  /** Stands in for [expectedSidebarParentKey] when the parent is hidden: the chat's `updatedAt` as last shown. */
  val expectedSidebarParentHiddenAt: Long? = null,
  /** With a parent expectation, null means the chat must still be ungrouped. */
  val expectedCategory: String? = null,
  val label: String? = null,
  val clearLabel: Boolean = false,
  val category: String? = null,
  val clearCategory: Boolean = false,
  val sidebarRoot: Boolean? = null,
  /** Handset-clock wake time; the controller converts it with the connection's Gateway clock sample. */
  val snoozedUntil: Long? = null,
  val clearSnooze: Boolean = false,
  val color: String? = null,
  val clearColor: Boolean = false,
  val pinned: Boolean? = null,
  val archived: Boolean? = null,
  val unread: Boolean? = null,
  val unreadExpectation: ChatSessionUnreadExpectation? = null,
)

data class ChatSessionUnreadExpectation(
  val markedUnreadAt: Long?,
)

data class ChatSessionAgentStatus(
  val note: String,
  val expiresAt: Long,
  val attention: String? = null,
)

/** Local fallback for server-side `sessions.list` search over presented entries. */
fun filterSessionEntries(
  sessions: List<ChatSessionEntry>,
  search: String,
): List<ChatSessionEntry> {
  val query = search.trim().lowercase()
  if (query.isEmpty()) return sessions
  return sessions.filter { session ->
    listOfNotNull(session.displayName, session.label, session.autoLabel, session.localFallbackTitle, session.category, session.key)
      .any { it.lowercase().contains(query) }
  }
}

/**
 * Slash command metadata exposed by the gateway for text-surface chat clients.
 */
data class ChatCommandEntry(
  val name: String,
  val description: String,
  val category: String? = null,
  val textAliases: List<String> = emptyList(),
  val acceptsArgs: Boolean = false,
  val isSkill: Boolean = false,
)

/**
 * Run still streaming on the gateway when a chat.history snapshot was captured;
 * [text] is the assistant text buffered so far (may be empty for runs without deltas).
 */
data class ChatInFlightRun(
  val runId: String,
  val text: String,
)

/** Gateway placement for nested task activity; the physical cursor never uses display order. */
@Serializable
data class ChatHistoryActivityPosition(
  val afterRawSeq: Long?,
  val scopeId: String,
  val startOrder: Long,
)

@Serializable
data class ChatHistoryPosition(
  val source: String,
  val rawSeq: Long,
  val activity: ChatHistoryActivityPosition? = null,
  val inherited: Boolean = false,
)

/**
 * Snapshot of one chat session, including optional thinking level selected on the gateway.
 */
data class ChatHistory(
  val sessionKey: String,
  val sessionId: String?,
  val thinkingLevel: String?,
  val messages: List<ChatMessage>,
  val sessionInfo: ChatSessionEntry? = null,
  internal val stoppedInputIds: Set<String> = emptySet(),
  val inFlightRun: ChatInFlightRun? = null,
  val defaultModelRef: String? = null,
  val deltaCursor: String? = null,
  val olderCursor: String? = null,
  val newerCursor: String? = null,
  val activeLeafEntryId: String? = null,
  val hasActiveLeafEntryId: Boolean = false,
  val isDelta: Boolean = false,
  val olderComplete: Boolean = false,
  // Local paging evidence belongs to the accepted rows, not to the session ID.
  internal val loadedOlder: Boolean = false,
  internal val gap: ChatHistoryGap? = null,
  internal val pendingInputIds: Set<String> = emptySet(),
  internal val pendingReceiptIds: Set<String> = emptySet(),
  internal val cancelledReceiptIds: Set<String> = emptySet(),
  internal val consumedInputEntries: Map<String, String> = emptyMap(),
  internal val knownInputIds: Set<String> = emptySet(),
) {
  internal fun oldestPagingRow(): ChatMessage? {
    val first = messages.firstOrNull() ?: return null
    val source = first.displayPosition?.source ?: return first
    // Activity can move within a same-source segment, but never across an imported row.
    return messages.asSequence().takeWhile { it.displayPosition?.source == source }.minBy { checkNotNull(it.displayPosition).rawSeq }
  }
}

/** Paging is independent of initial hydration and never blocks the composer. */
internal data class ChatHistoryPaging(
  val hasOlder: Boolean = false,
  val hasNewer: Boolean = false,
  val loading: Boolean = false,
  val failed: Boolean = false,
  val olderComplete: Boolean = false,
  val gapAfterEntryId: String? = null,
  /** Which range [loading] and [failed] describe. */
  val part: ChatHistoryPart = ChatHistoryPart.Older,
)

/**
 * User-selected attachment payload sent to the gateway as inline base64.
 */
data class OutgoingAttachment(
  val type: String,
  val mimeType: String,
  val fileName: String,
  val base64: String,
  val durationMs: Long? = null,
)
