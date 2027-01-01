package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.chat.ChatController
import ai.openclaw.app.chat.ChatHistoryAccess
import ai.openclaw.app.chat.ChatHistoryPaging
import ai.openclaw.app.chat.ChatHistoryPart
import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.chat.ChatMessageReply
import ai.openclaw.app.chat.ChatOutboxAttachment
import ai.openclaw.app.chat.ChatOutboxItem
import ai.openclaw.app.chat.ChatPeer
import ai.openclaw.app.chat.ChatPendingToolCall
import ai.openclaw.app.chat.ChatQuestionDraft
import ai.openclaw.app.chat.ChatQuestionPrompt
import ai.openclaw.app.chat.ChatReactionSummary
import ai.openclaw.app.chat.ChatReplyTarget
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.chat.ChatWidgetResource
import ai.openclaw.app.chat.MessageSpeechState
import ai.openclaw.app.gateway.GatewayLoadedImage
import ai.openclaw.app.gateway.GatewayLoadedMedia
import ai.openclaw.app.gateway.GatewayMediaKind
import ai.openclaw.app.gateway.GatewaySourcePreviewConfig
import ai.openclaw.app.i18n.NativeText
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.nativeText
import ai.openclaw.app.i18n.resolveNativeTextResource
import ai.openclaw.app.ui.TabletopPaneBounds
import ai.openclaw.app.ui.design.ClawPanel
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawSpinner
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.window.layout.DisplayFeature

@Composable
internal fun ChatMessageList(
  sessionKey: String,
  mainSessionKey: String,
  fullMessageOwner: ChatComposerOwner,
  agentName: String,
  selectionGeneration: Long,
  gatewayCatalogRevision: Long,
  prepareFullMessageRead: (ChatMessage) -> ChatController.FullMessageRead?,
  session: ChatSessionEntry?,
  messages: List<ChatMessage>,
  sideAnswers: Map<String, String>,
  messageReactions: Map<String, List<ChatReactionSummary>>,
  reactionViewerId: String?,
  peers: Map<String, ChatPeer>,
  origins: ChatOriginNavigation,
  onReact: ((String, String, Boolean) -> Unit)?,
  historyLoading: Boolean,
  historyAccess: ChatHistoryAccess,
  historyPaging: ChatHistoryPaging,
  onRefresh: () -> Unit,
  onLoadHistoryPage: (ChatHistoryPart) -> Unit,
  onReviewChanges: ((path: String?) -> Unit)?,
  localSendAdmission: String?,
  activeRunCount: Int,
  waitingForApproval: Boolean,
  replyPhase: ChatReplyPhase,
  messageDelivery: (ChatMessage) -> (@Composable () -> Unit)?,
  activeRunId: String?,
  activeRunThinking: Boolean,
  pendingToolCalls: List<ChatPendingToolCall>,
  questions: List<ChatQuestionPrompt>,
  streamingAssistant: ChatController.StreamingAssistant?,
  refreshingReplies: List<ChatController.ReplyRefresh>,
  healthOk: Boolean,
  gatewayOffline: Boolean,
  showRecovery: Boolean,
  outboxItems: List<ChatOutboxItem>,
  recoveryOutboxItems: List<ChatOutboxItem>,
  onRetryOutbox: (String) -> Unit,
  onDeleteOutbox: (String) -> Unit,
  onResolveQuestion: (ChatQuestionPrompt, Map<String, List<String>>) -> Unit,
  onQuestionDraftChanged: (ChatQuestionPrompt, (ChatQuestionDraft) -> ChatQuestionDraft) -> Unit,
  onSkipQuestion: (ChatQuestionPrompt) -> Unit,
  onOpenDesktop: (ChatQuestionPrompt) -> Unit,
  onStarterPrompt: (String) -> Unit,
  onReplyMessage: (ChatReplyTarget) -> Unit,
  onReplyInNewChat: ((ChatReplyTarget) -> Unit)? = null,
  originalRequest: ChatOriginalRequest? = null,
  onQuoteText: (String) -> Unit,
  sessionActionsEnabled: Boolean,
  onRewindMessage: (String) -> Unit,
  onForkMessage: (String) -> Unit,
  speechState: MessageSpeechState?,
  onToggleListen: (String, String) -> Unit,
  inlineMediaPlaybackBlocked: Boolean,
  resolveInlineWidgetResource: suspend (String, ChatWidgetResource?) -> ChatWidgetResource?,
  sourcePreviewConfig: GatewaySourcePreviewConfig?,
  loadSourceFavicon: suspend (GatewaySourcePreviewConfig, String) -> GatewayLoadedImage?,
  loadImageArtifact: suspend (String) -> GatewayLoadedImage?,
  loadMediaArtifact: suspend (String, GatewayMediaKind, Boolean) -> GatewayLoadedMedia?,
  loadOutboxImagePreview: suspend (ChatOutboxAttachment) -> ByteArray?,
  modifier: Modifier = Modifier,
  tabletopPanes: TabletopPaneBounds?,
  features: List<DisplayFeature>,
  conversationStatus: @Composable () -> Unit,
  browser: @Composable (Dp) -> Unit,
  header: @Composable ((() -> Unit)?, Boolean, Boolean) -> Unit,
  composer: @Composable ((() -> Unit)?, Boolean, Boolean) -> Unit,
) {
  val readerKey = listOf(fullMessageOwner.gatewayStableId, fullMessageOwner.agentId, sessionKey).joinToString("|")
  val history = remember(messages, sessionKey, mainSessionKey, historyPaging.gapAfterEntryId) { prepareChatHistory(messages, sessionKey, mainSessionKey, historyPaging.gapAfterEntryId) }
  val anchors = rememberChatReaderAnchors(readerKey)
  val reply =
    key(fullMessageOwner, selectionGeneration) {
      anchors.rememberReaderReply(fullMessageOwner, streamingAssistant, history, refreshingReplies)
    }
  val streamingAssistantText = reply?.text
  val subagentRunning = session?.hasActiveSubagentRun == true
  val toolBridge = remember(sessionKey) { LiveToolActivityBridge() }
  val presentedTools = remember(toolBridge, history.toolScope, pendingToolCalls) { toolBridge.update(history.toolScope, pendingToolCalls) }
  var openActivity by rememberSaveable(fullMessageOwner, selectionGeneration) { mutableStateOf<String?>(null) }
  val timeline =
    remember(history, activeRunCount, activeRunId, subagentRunning, gatewayOffline, healthOk, presentedTools, questions, streamingAssistantText, outboxItems, recoveryOutboxItems) {
      history
        .buildTimeline(
          pendingRunCount = activeRunCount,
          pendingToolCalls = presentedTools,
          streamingAssistantText = streamingAssistantText,
          outboxItems = outboxItems,
          recoveryOutboxItems = recoveryOutboxItems,
          questions = questions,
          activeRunId = activeRunId,
          subagentRunning = subagentRunning && !gatewayOffline && healthOk,
        )
    }
  val readerScroll =
    rememberChatReaderScrollController(
      sessionKey = readerKey,
      anchors = anchors,
      timeline = timeline,
      historyLoading = historyLoading,
      localSendAdmission = localSendAdmission,
      historyPaging = historyPaging,
      arriving = origins.arriving,
      onArrived = origins.onArrived,
      onLoadOlderHistory = { if (!gatewayOffline) onLoadHistoryPage(ChatHistoryPart.Older) },
    )

  val onJumpToLatest = readerScroll.jumpToLatest.takeIf { readerScroll.showJumpToLatest }
  val density = LocalDensity.current
  val listState = readerScroll.listState

  fun peerOf(item: ChatTimelineItem?): ChatPeer? = (item as? ChatTimelineItem.Message)?.let { peers[it.message.id] }

  fun returnPoint(item: ChatTimelineItem): ChatReturnPoint {
    val row = listState.layoutInfo.visibleItemsInfo.firstOrNull { it.key == chatTimelineItemKey(item) }
    return ChatReturnPoint(sessionKey, fullMessageOwner.agentId, item.sourceEntryId, row?.offset ?: 0)
  }
  val headerTextHeight = minimumChatLineHeight(chatProjectStyle()) + minimumChatLineHeight(chatTitleStyle())
  val readerLineHeight = minimumChatLineHeight(ClawTheme.type.body)
  val minimumHeaderHeight =
    with(density) {
      maxOf(ClawTheme.spacing.touchTarget.roundToPx(), headerTextHeight).toDp()
    }
  val minimumReaderHeight =
    with(density) {
      maxOf(ClawTheme.spacing.touchTarget.roundToPx(), readerLineHeight).toDp()
    }
  ChatActivityHost(openActivity, timeline.items, waitingForApproval, onReviewChanges) { openActivity = null }
  ChatPaneLayout(
    tabletopPanes = tabletopPanes,
    features = features,
    minimumInputHeight = minimumChatInputHeight(),
    minimumHeaderHeight = minimumHeaderHeight,
    minimumReaderHeight = minimumReaderHeight,
    touchTarget = ClawTheme.spacing.touchTarget,
    modifier = modifier,
    header = { compact, tabletop -> header(onJumpToLatest, compact, tabletop) },
    status = conversationStatus,
    composer = { compact, tabletop -> composer(onJumpToLatest, compact, tabletop) },
    transcript = { headerInset ->
      SideEffect { anchors.readingTop = { with(density) { headerInset().toPx() } } }
      val context = LocalContext.current
      val scope = rememberCoroutineScope()
      var original by remember(fullMessageOwner) { mutableStateOf<String?>(null) }
      val openOriginal: (String) -> Unit = { entryId ->
        val index = timeline.items.indexOfFirst { it.holds(entryId) }
        if (index < 0) {
          Toast.makeText(context, nativeString("Original message unavailable"), Toast.LENGTH_SHORT).show()
        } else {
          original = entryId
          readerScroll.navigation.launch(scope) { readerScroll.listState.animateScrollToItem(index + if (historyPaging.hasNewer) 1 else 0) }
        }
      }
      val outboxReference = @Composable { item: ChatOutboxItem ->
        item.delivery.replyToId?.let { ChatReplyReference(ChatMessageReply(it).withOriginal(messages, peers), agentName, openOriginal) }
        Unit
      }
      LaunchedEffect(originalRequest) { originalRequest?.let { openOriginal(it.entryId) } }
      val readers = remember(fullMessageOwner) { ChatReaders(onQuoteText) }
      CompositionLocalProvider(LocalChatReaderNavigation provides readerScroll.navigation, LocalChatReaders provides readers) {
        readers.Sheet()
        ChatMessageDisclosure(
          messages = messages,
          owner = fullMessageOwner,
          selectionGeneration = selectionGeneration,
          catalogRevision = gatewayCatalogRevision,
          prepareRead = prepareFullMessageRead,
          quotes = { message ->
            ChatPassageQuotes(
              here = { onReplyMessage(ChatReplyTarget(agentName, it, message.entryId, excerpt = true)) },
              newChat = onReplyInNewChat?.let { open -> { open(ChatReplyTarget(agentName, it, excerpt = true)) } },
            )
          },
        ) { openFullMessage, loadedMessage ->
          // Decided once at opening, so nothing collapses while it is being read, not even the first reply of a new chat.
          val newestAtOpening = remember(fullMessageOwner, messages.isNotEmpty()) { messages.lastOrNull { it.role == "assistant" }?.timestampMs }
          val messageBubble: @Composable (ChatTimelineItem.Message) -> Unit = { item ->
            val longReply = item.message.role == "assistant" && isLongChatReply(item.message.content)
            ChatBubble(
              messageId = item.message.id,
              entryId = item.message.entryId,
              role = item.message.role,
              live = false,
              content = item.message.content.filter { it.toolActivity == null },
              agentName = agentName,
              onReplyInNewChat = onReplyInNewChat,
              repliesTo = item.message.replyTo?.withOriginal(messages, peers),
              onOpenOriginal = openOriginal,
              found = original != null && item.message.entryId == original,
              onFoundShown = { original = null },
              details = chatMessageDetails(item.message),
              interrupted = item.message.interrupted,
              delivery = messageDelivery(item.message),
              reactions = messageReactions[item.message.entryId].orEmpty(),
              reactionViewerId = reactionViewerId,
              onReact = onReact,
              onReplyMessage = onReplyMessage,
              sessionActionsEnabled = sessionActionsEnabled,
              onRewindMessage = onRewindMessage,
              onForkMessage = onForkMessage,
              speechState = speechState,
              onToggleListen = onToggleListen,
              inlineMediaPlaybackBlocked = inlineMediaPlaybackBlocked,
              inlineWidgetResolverReady = healthOk,
              resolveInlineWidgetResource = resolveInlineWidgetResource,
              loadImageArtifact = loadImageArtifact,
              loadMediaArtifact = loadMediaArtifact,
              sourcePreviews =
                remember(messages, item.message, sourcePreviewConfig, activeRunId) {
                  if (item.message.runId == activeRunId || item.hasUnresolvedTools) {
                    emptyList()
                  } else {
                    extractChatSourcePreviews(
                      messages,
                      item.message,
                      ChatSourceLinkContext(sourcePreviewConfig?.gatewayUrl, sourcePreviewConfig?.basePath.orEmpty(), sourcePreviewConfig?.publicOrigin),
                    )
                  }
                },
              sourcePreviewConfig = sourcePreviewConfig,
              loadSourceFavicon = loadSourceFavicon,
              peer = peers[item.message.id],
              onReadFull = { openFullMessage(item.message) }.takeIf { item.message.canReadFullMessage || longReply },
              fullContent = if (item.message.canReadFullMessage) loadedMessage(item.message) else item.message.content,
              truncated = item.message.canReadFullMessage,
              folded = isFoldedReply(item.message, longReply, newestAtOpening),
            )
          }
          ChatBrowserLayout(browser = browser, modifier = Modifier.fillMaxSize()) {
            LazyColumn(
              modifier = Modifier.fillMaxSize().nestedScroll(readerScroll.nestedScrollConnection).onGloballyPositioned(readerScroll.navigation.anchors::viewportPlaced),
              state = readerScroll.listState,
              reverseLayout = true,
              verticalArrangement = Arrangement.Top,
              contentPadding = remember(headerInset) { TranscriptPadding(headerInset) },
            ) {
              if (historyPaging.hasNewer) {
                item(key = "history-newer") {
                  HistoryRangeControl(historyPaging, ChatHistoryPart.Newer, enabled = !gatewayOffline) {
                    readerScroll.navigation.pause()
                    onLoadHistoryPage(ChatHistoryPart.Newer)
                  }
                }
              }
              itemsIndexed(items = timeline.items, key = { _, item -> chatTimelineItemKey(item) }) { index, item ->
                val spacing = chatRowSpacing(timeline.items.getOrNull(index + 1), item, startsList = !historyPaging.hasOlder && !historyPaging.olderComplete, peer = peerOf(item) != null)
                ChatTimelineRow(chatTimelineItemKey(item), spacing) {
                  when (item) {
                    is ChatTimelineItem.Message -> {
                      val message: @Composable () -> Unit = {
                        val origin = item.message.origin
                        val peer = peerOf(item)
                        when {
                          origin != null -> {
                            Column(verticalArrangement = Arrangement.spacedBy((-2).dp)) {
                              ChatOriginLine(origin, origins) { returnPoint(item) }
                              messageBubble(item)
                            }
                          }

                          peer != null && peer.key != peerOf(timeline.items.getOrNull(index + 1))?.key -> {
                            Column {
                              ChatPeerName(peer, origins)
                              messageBubble(item)
                            }
                          }

                          else -> {
                            messageBubble(item)
                          }
                        }
                      }
                      key(fullMessageOwner, selectionGeneration) {
                        val answer = sideAnswers[item.message.id]
                        if (answer == null) {
                          message()
                        } else {
                          Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                            message()
                            val label = nativeString("Side answer")
                            ChatBubbleContainer(
                              user = false,
                              speaker = label,
                              messageActions = { modifier, body -> ChatMessageActionHost(answer, onReplyMessage, modifier, author = agentName, content = body) },
                            ) {
                              Text(label, style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
                              ChatMarkdown(text = answer, textColor = ClawTheme.colors.text)
                            }
                          }
                        }
                      }
                    }

                    is ChatTimelineItem.IncomingMessages -> {
                      key(fullMessageOwner, selectionGeneration) { ChatIncomingMessages(item, origins, { returnPoint(item) }, found = original?.let(item::holds) == true, messageBubble) }
                    }

                    is ChatTimelineItem.OutboxCommand -> {
                      ChatOutboxBubble(
                        item = item.item,
                        loadImagePreview = loadOutboxImagePreview,
                        reference = { outboxReference(item.item) },
                        onRetry = { onRetryOutbox(item.item.id) },
                        onDelete = { onDeleteOutbox(item.item.id) },
                      )
                    }

                    is ChatTimelineItem.RecoveryOutboxCommand -> {
                      ChatOutboxBubble(
                        item = item.item,
                        loadImagePreview = loadOutboxImagePreview,
                        reference = { outboxReference(item.item) },
                        retryEnabled = false,
                        onRetry = { onRetryOutbox(item.item.id) },
                        onDelete = { onDeleteOutbox(item.item.id) },
                      )
                    }

                    is ChatTimelineItem.OutboxRecoveryHeader -> {
                      ChatNotice(
                        title = nativeString("Messages to recover"),
                        body =
                          nativeString(
                            "\${item.count} message(s) need recovery. Re-enter anything you want to keep, then delete these rows.",
                            item.count,
                          ),
                      )
                    }

                    is ChatTimelineItem.ToolActivity -> {
                      ChatToolActivityLine(item, waitingForApproval, activeRunThinking) { openActivity = it }
                    }

                    is ChatTimelineItem.QuestionPrompt -> {
                      ChatQuestionCard(prompt = item.prompt, onDraftChanged = onQuestionDraftChanged, onSubmit = onResolveQuestion, onSkip = onSkipQuestion, onOpenDesktop = onOpenDesktop)
                    }

                    is ChatTimelineItem.WorkedSummary -> {
                      ChatWorkedSummary(item) { openActivity = it }
                    }

                    is ChatTimelineItem.CatalogLimit -> {
                      ChatEventLine(nativeString("Output truncated"))
                    }

                    is ChatTimelineItem.SystemNotice -> {
                      ChatSystemNoticeRow(item)
                    }

                    is ChatTimelineItem.SystemDivider -> {
                      ChatSystemDividerRow(item)
                    }

                    is ChatTimelineItem.StreamingAssistant -> {
                      ChatBubble(
                        messageId = null,
                        entryId = null,
                        role = "assistant",
                        live = true,
                        content = listOf(ChatMessageContent(text = item.text)),
                        onReplyMessage = onReplyMessage,
                        sessionActionsEnabled = false,
                        onRewindMessage = onRewindMessage,
                        onForkMessage = onForkMessage,
                        speechState = null,
                        onToggleListen = onToggleListen,
                        inlineMediaPlaybackBlocked = inlineMediaPlaybackBlocked,
                        inlineWidgetResolverReady = healthOk,
                        resolveInlineWidgetResource = resolveInlineWidgetResource,
                        loadImageArtifact = loadImageArtifact,
                        loadMediaArtifact = loadMediaArtifact,
                      )
                    }

                    ChatTimelineItem.HistoryGap -> {
                      HistoryRangeControl(historyPaging, ChatHistoryPart.Gap, enabled = !gatewayOffline) {
                        readerScroll.navigation.pause()
                        onLoadHistoryPage(ChatHistoryPart.Gap)
                      }
                    }

                    ChatTimelineItem.SubagentWait -> {
                      Text(
                        text = nativeString("Waiting for subagents"),
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 4.dp),
                        style = ClawTheme.type.caption,
                        color = ClawTheme.colors.textMuted,
                      )
                    }

                    ChatTimelineItem.Thinking -> {
                      if (replyPhase == ChatReplyPhase.Stopping) {
                        ChatStoppingLabel()
                      } else if (replyPhase == ChatReplyPhase.Working && !waitingForApproval) {
                        ChatWorkingLine(activeRunThinking)
                      }
                    }
                  }
                }
              }
              item(key = "history-older") {
                // Hiding a confirmed boundary during a refresh shifts the oldest visible row.
                ChatHistoryOlderBoundary(historyPaging, enabled = !gatewayOffline, showBoundary = timeline.items.isNotEmpty()) {
                  readerScroll.navigation.pause()
                  onLoadHistoryPage(ChatHistoryPart.Older)
                }
              }
            }

            if (timeline.items.isEmpty() && !historyPaging.hasOlder && !historyPaging.hasNewer) {
              val empty = emptyChatState(historyLoading = historyLoading, historyAccess = historyAccess, healthOk = healthOk, gatewayOffline = gatewayOffline)
              if (empty != EmptyChatState.GatewayOffline || showRecovery) {
                EmptyChatBody(
                  state = empty,
                  onStarterPrompt = onStarterPrompt,
                  onRefresh = onRefresh,
                  modifier = if (empty == EmptyChatState.Loading) Modifier.align(Alignment.TopCenter).padding(TranscriptPadding(headerInset)) else Modifier.align(Alignment.Center),
                )
              }
            }
          }
        }
      }
    },
  )
}

@Composable
private fun ChatTimelineRow(
  key: String,
  spacing: Dp,
  content: @Composable () -> Unit,
) {
  Box(Modifier.padding(top = spacing)) { ChatReaderItem(key, content) }
}

/** Read while measuring, because the floating header is measured just before the transcript. */
private class TranscriptPadding(
  private val headerInset: () -> Dp,
) : PaddingValues {
  override fun calculateTopPadding(): Dp = headerInset() + 14.dp

  override fun calculateBottomPadding(): Dp = 22.dp

  override fun calculateLeftPadding(layoutDirection: LayoutDirection): Dp = 0.dp

  override fun calculateRightPadding(layoutDirection: LayoutDirection): Dp = 0.dp
}

@Composable
internal fun ChatHistoryOlderBoundary(
  paging: ChatHistoryPaging,
  enabled: Boolean,
  showBoundary: Boolean,
  onLoad: () -> Unit,
) {
  if (paging.hasOlder) {
    HistoryRangeControl(paging, ChatHistoryPart.Older, enabled = enabled, onClick = onLoad)
  } else if (showBoundary && paging.olderComplete) {
    HistoryRangeRow { HistoryRangeLabel(nativeString("Beginning of conversation")) }
  }
}

/** Every state keeps the same height, so a slow or failed page never moves the line being read. */
@Composable
private fun HistoryRangeControl(
  paging: ChatHistoryPaging,
  part: ChatHistoryPart,
  enabled: Boolean,
  onClick: () -> Unit,
) {
  val active = paging.part == part
  HistoryRangeRow {
    when {
      active && paging.loading -> {
        ClawSpinner(contentDescription = null, strokeWidth = 2.dp)
        HistoryRangeLabel(
          when (part) {
            ChatHistoryPart.Older -> nativeString("Earlier messages")
            ChatHistoryPart.Newer -> nativeString("Newer messages")
            ChatHistoryPart.Gap -> nativeString("Missing messages")
          },
          Modifier.semantics { liveRegion = LiveRegionMode.Polite },
        )
      }

      active && paging.failed -> {
        HistoryRangeLabel(nativeString("Couldn’t load messages"), Modifier.weight(1f, fill = false))
        ClawTextButton(nativeString("Try again"), onClick, enabled = enabled && !paging.loading)
      }

      else -> {
        ClawTextButton(
          when (part) {
            ChatHistoryPart.Older -> nativeString("Load earlier messages")
            ChatHistoryPart.Newer -> nativeString("Load newer messages")
            ChatHistoryPart.Gap -> nativeString("Load missing messages")
          },
          onClick,
          enabled = enabled && !paging.loading,
        )
      }
    }
  }
}

@Composable
private fun HistoryRangeRow(content: @Composable RowScope.() -> Unit) {
  Row(
    modifier = Modifier.fillMaxWidth().heightIn(min = ClawTheme.spacing.touchTarget),
    horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally),
    verticalAlignment = Alignment.CenterVertically,
    content = content,
  )
}

@Composable
private fun HistoryRangeLabel(
  text: String,
  modifier: Modifier = Modifier,
) {
  Text(text, modifier, style = ClawTheme.type.label.copy(fontWeight = FontWeight.Medium, lineHeight = 21.sp), color = ClawTheme.colors.textMuted)
}

/** Holds the shape of one request and its reply while a saved conversation loads. */
@Composable
internal fun ChatHistorySkeleton(modifier: Modifier = Modifier) {
  val label = nativeString("Loading messages")
  Column(
    modifier = modifier.fillMaxWidth().clearAndSetSemantics { contentDescription = label },
    verticalArrangement = Arrangement.spacedBy(12.dp),
  ) {
    SkeletonBlock(0.6f, 52.dp, 20.dp, Modifier.align(Alignment.End).padding(bottom = 16.dp))
    listOf(1f, 0.92f, 1f, 0.42f).forEach { SkeletonBlock(it, 14.dp, 8.dp) }
  }
}

@Composable
private fun SkeletonBlock(
  fraction: Float,
  height: Dp,
  radius: Dp,
  modifier: Modifier = Modifier,
) {
  Box(modifier.fillMaxWidth(fraction).height(height).background(ClawTheme.colors.surface, RoundedCornerShape(radius)))
}

internal enum class EmptyChatState { Loading, Ready, HistoryUnavailable, GatewayOffline, NotReady }

internal fun emptyChatState(
  historyLoading: Boolean,
  historyAccess: ChatHistoryAccess,
  healthOk: Boolean,
  gatewayOffline: Boolean,
): EmptyChatState =
  when {
    healthOk && historyAccess == ChatHistoryAccess.Loaded -> EmptyChatState.Ready
    gatewayOffline -> EmptyChatState.GatewayOffline
    historyLoading -> EmptyChatState.Loading
    healthOk || historyAccess == ChatHistoryAccess.Refused -> EmptyChatState.HistoryUnavailable
    else -> EmptyChatState.NotReady
  }

@Composable
private fun EmptyChatBody(
  state: EmptyChatState,
  onStarterPrompt: (String) -> Unit,
  onRefresh: () -> Unit,
  modifier: Modifier = Modifier,
) {
  val (title, body) =
    when (state) {
      EmptyChatState.Loading -> {
        ChatHistorySkeleton(modifier)
        return
      }

      EmptyChatState.HistoryUnavailable -> {
        Column(modifier = modifier, horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp)) {
          Text(nativeString("Could not load messages. Try again."), style = ClawTheme.type.body, color = ClawTheme.colors.text)
          ClawSecondaryButton(text = nativeString("Refresh chat"), onClick = onRefresh)
        }
        return
      }

      EmptyChatState.Ready -> {
        nativeString("Ready when you are") to nativeString("Start with a prompt, or use voice.")
      }

      EmptyChatState.GatewayOffline -> {
        nativeString("Gateway offline") to nativeString("Use the recovery options below to reconnect.")
      }

      EmptyChatState.NotReady -> {
        nativeString("Chat not ready") to nativeString("Use Refresh chat to check Gateway health.")
      }
    }
  Column(
    modifier = modifier.fillMaxWidth().padding(horizontal = 2.dp),
    horizontalAlignment = Alignment.CenterHorizontally,
    verticalArrangement = Arrangement.spacedBy(12.dp),
  ) {
    Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(5.dp)) {
      Text(
        text = title,
        style = ClawTheme.type.title.copy(lineHeight = 23.sp),
        color = ClawTheme.colors.text,
      )
      Text(
        text = body,
        style = ClawTheme.type.body,
        color = ClawTheme.colors.textMuted,
        textAlign = TextAlign.Center,
      )
    }
    if (state == EmptyChatState.Ready) {
      StarterPromptList(onStarterPrompt = onStarterPrompt)
    }
  }
}

@Composable
private fun StarterPromptList(onStarterPrompt: (String) -> Unit) {
  ClawPanel(contentPadding = PaddingValues(horizontal = 0.dp, vertical = 0.dp)) {
    Column {
      starterPrompts.forEachIndexed { index, prompt ->
        val message = prompt.message.resolveNativeTextResource()
        StarterPromptRow(prompt = prompt, onClick = { onStarterPrompt(message) })
        if (index != starterPrompts.lastIndex) {
          HorizontalDivider(color = ClawTheme.colors.border, thickness = 1.dp)
        }
      }
    }
  }
}

@Composable
private fun StarterPromptRow(
  prompt: StarterPrompt,
  onClick: () -> Unit,
) {
  Surface(onClick = onClick, color = Color.Transparent, contentColor = ClawTheme.colors.text) {
    Row(
      modifier = Modifier.fillMaxWidth().heightIn(min = 54.dp).padding(horizontal = 10.dp, vertical = 6.dp),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
      Box(
        modifier =
          Modifier
            .size(30.dp)
            .background(ClawTheme.colors.surfacePressed, RoundedCornerShape(ClawTheme.radii.row)),
        contentAlignment = Alignment.Center,
      ) {
        Text(text = prompt.mark, style = ClawTheme.type.label, color = ClawTheme.colors.text)
      }
      Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
        Text(text = prompt.title.resolveNativeTextResource(), style = ClawTheme.type.body, color = ClawTheme.colors.text, maxLines = 1)
        Text(text = prompt.subtitle.resolveNativeTextResource(), style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted, maxLines = 1, overflow = TextOverflow.Ellipsis)
      }
    }
  }
}

internal data class StarterPrompt(
  val mark: String,
  val title: NativeText,
  val subtitle: NativeText,
  val message: NativeText,
)

/** Default prompts shown only for an empty, connected session. */
internal val starterPrompts =
  listOf(
    StarterPrompt(
      mark = "1",
      title = nativeText("Catch me up"),
      subtitle = nativeText("Summarize recent threads and next steps."),
      message = nativeText("Catch me up on my recent OpenClaw threads and suggest next steps."),
    ),
    StarterPrompt(
      mark = "2",
      title = nativeText("Plan the work"),
      subtitle = nativeText("Turn a goal into an actionable checklist."),
      message = nativeText("Help me turn this goal into a practical checklist: "),
    ),
    StarterPrompt(
      mark = "3",
      title = nativeText("Use this phone"),
      subtitle = nativeText("Ask OpenClaw to use Android capabilities."),
      message = nativeText("What can you help me do from this phone right now?"),
    ),
  )
