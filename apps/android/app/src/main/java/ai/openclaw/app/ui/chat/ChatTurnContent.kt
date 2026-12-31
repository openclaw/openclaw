package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.chat.ChatPluginResult
import ai.openclaw.app.chat.ChatReactionSummary
import ai.openclaw.app.chat.ChatWidgetResource
import ai.openclaw.app.chat.MessageSpeechPhase
import ai.openclaw.app.chat.MessageSpeechState
import ai.openclaw.app.gateway.GatewayLoadedImage
import ai.openclaw.app.gateway.GatewayLoadedMedia
import ai.openclaw.app.gateway.GatewayMediaKind
import ai.openclaw.app.gateway.GatewaySourcePreviewConfig
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawTheme
import android.icu.text.BreakIterator
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.VolumeUp
import androidx.compose.material.icons.filled.HourglassEmpty
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.autoSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.launch
import java.util.Locale

internal object ChatUserMessageDisclosurePolicy {
  const val collapsedLineLimit = 12
  const val collapsedCharacterLimit = 700
  private val loneCarriageReturn = Regex("""\r(?!\n)""")

  fun collapsedPreview(text: String): String? {
    var end = minOf(text.length, collapsedCharacterLimit)
    var lineCount = 1
    for (index in 0 until end) {
      val char = text[index]
      if (char != '\r' && char != '\n') continue
      if (char == '\n' && index > 0 && text[index - 1] == '\r') continue
      if (lineCount == collapsedLineLimit) {
        end = index
        break
      }
      lineCount += 1
    }
    if (end == text.length) return null
    // One code point beyond the cutoff lets ICU recognize a cluster that crosses it.
    val boundaries = BreakIterator.getCharacterInstance(Locale.ROOT)
    boundaries.setText(text.substring(0, text.offsetByCodePoints(end, 1)))
    if (!boundaries.isBoundary(end)) end = boundaries.preceding(end)
    // Compose Text needs LF to display a lone CR as a line break in the folded preview.
    return text.substring(0, end).trimEnd().replace(loneCarriageReturn, "\n") + "…"
  }
}

internal fun shouldUseUserMessageDisclosure(
  isUser: Boolean,
  content: List<ChatMessageContent>,
): Boolean =
  isUser &&
    content.isNotEmpty() &&
    content.all { it.type == "text" } &&
    ChatUserMessageDisclosurePolicy.collapsedPreview(chatMessagePlainText(content)) != null

@Composable
internal fun ChatBubble(
  messageId: String?,
  entryId: String?,
  role: String,
  live: Boolean,
  content: List<ChatMessageContent>,
  timestampMs: Long?,
  onReplyMessage: (String) -> Unit,
  sessionActionsEnabled: Boolean,
  onRewindMessage: (String) -> Unit,
  onForkMessage: (String) -> Unit,
  speechState: MessageSpeechState?,
  onToggleListen: (String, String) -> Unit,
  inlineMediaPlaybackBlocked: Boolean,
  inlineWidgetResolverReady: Boolean,
  resolveInlineWidgetResource: suspend (String, ChatWidgetResource?) -> ChatWidgetResource?,
  loadImageArtifact: suspend (String) -> GatewayLoadedImage?,
  loadMediaArtifact: suspend (String, GatewayMediaKind, Boolean) -> GatewayLoadedMedia?,
  codeReaders: ChatCodeReaderRow? = null,
  sourcePreviews: List<ChatSourcePreview> = emptyList(),
  sourcePreviewConfig: GatewaySourcePreviewConfig? = null,
  loadSourceFavicon: suspend (GatewaySourcePreviewConfig, String) -> GatewayLoadedImage? = { _, _ -> null },
  senderLabel: String? = null,
  metadata: List<Pair<String, String>> = emptyList(),
  interrupted: Boolean = false,
  reactions: List<ChatReactionSummary> = emptyList(),
  reactionViewerId: String? = null,
  onReact: ((String, String, Boolean) -> Unit)? = null,
  pluginResults: List<ChatPluginResult> = emptyList(),
  disclosure: @Composable () -> Unit = {},
) {
  val normalizedRole = role.trim().lowercase(Locale.US)
  val isUser = normalizedRole == "user"
  val peerSenderLabel = senderLabel?.trim()?.takeIf { isUser && it.isNotEmpty() }
  val speaker =
    when {
      isUser -> peerSenderLabel ?: nativeString("You")
      normalizedRole == "system" -> nativeString("System")
      else -> nativeString("OpenClaw")
    }
  val caption =
    when {
      live -> nativeString("OpenClaw · Live")
      normalizedRole == "system" -> nativeString("System")
      peerSenderLabel != null -> peerSenderLabel
      else -> null
    }
  val visibleContent =
    content.filter { part ->
      when (part.type) {
        "text" -> {
          !part.text.isNullOrBlank()
        }

        "image" -> {
          true
        }

        "canvas" -> {
          normalizedRole == "assistant" && part.widget != null
        }

        "clawhub" -> {
          normalizedRole == "assistant" && part.pluginRecommendation != null
        }

        "template_plugin_install" -> {
          normalizedRole == "assistant" && part.pluginInstall != null
        }

        else -> {
          part.type == "file" || part.isAudioAttachment() || part.isVideoAttachment()
        }
      }
    }
  // User turns keep one shape across composer, sent and transcribed states: attachments,
  // the author's text without the "See attached." placeholder, then the voice transcript.
  val attachmentMessage =
    remember(visibleContent, isUser) {
      if (isUser) splitChatAttachmentMessage(visibleContent) else ChatAttachmentMessageParts(visibleContent, null)
    }
  val displayableContent = attachmentMessage.content
  val transcript = attachmentMessage.transcript
  if (displayableContent.isEmpty() && transcript == null) return

  val messageText = chatMessagePlainText(displayableContent)
  // Copy, Select text, Share and Reply act on what the bubble shows, transcript included.
  val actionText = listOfNotNull(messageText.takeIf(String::isNotBlank), transcript).joinToString("\n\n")
  val reactionMessageId = entryId?.takeIf { !live && (isUser || normalizedRole == "assistant") }
  val canReact = reactionMessageId != null && onReact != null
  var reactionPickerOpen by remember(reactionMessageId, canReact) { mutableStateOf(false) }
  val addReaction: (() -> Unit)? = if (canReact) ({ reactionPickerOpen = true }) else null
  val collapsibleUserText = shouldUseUserMessageDisclosure(isUser, displayableContent)
  var userMessageExpanded by rememberSaveable(messageId, messageText) { mutableStateOf(false) }
  val messageSpeech = speechState?.takeIf { it.messageId == messageId }
  val canListen = !live && messageId != null && normalizedRole == "assistant" && messageText.isNotBlank()
  val toggleListen: (() -> Unit)? =
    if (canListen) {
      { onToggleListen(checkNotNull(messageId), messageText) }
    } else {
      null
    }

  ChatBubbleContainer(
    user = isUser,
    speaker = speaker,
    separateContent = true,
    messageActions = { modifier, body ->
      ChatMessageActionHost(
        text = actionText,
        onReply = onReplyMessage,
        showSessionActions = isUser && entryId != null && sessionActionsEnabled,
        onRewind = entryId?.let { value -> { onRewindMessage(value) } },
        onFork = entryId?.let { value -> { onForkMessage(value) } },
        enabled = !live,
        listenActive = messageSpeech?.isActive == true,
        onToggleListen = toggleListen,
        onAddReaction = addReaction,
        modifier = modifier,
        content = body,
      )
    },
  ) {
    // One image window for the whole message, including separated assistant runs.
    // Paging disposes previews instead of retaining every decoded bitmap in Compose.
    val imageCount = displayableContent.count { it.type == "image" && it.isDetachedChatAttachment() }
    // Keep the existing saved-state parcel shape when using primitive state at runtime.
    var imagePage by rememberSaveable(messageId, stateSaver = autoSaver<Int>()) { mutableIntStateOf(0) }
    val lastImagePage = ((imageCount - 1) / CHAT_MESSAGE_IMAGE_WINDOW).coerceAtLeast(0)
    val currentImagePage = imagePage.coerceIn(0, lastImagePage)
    val orderedContent =
      remember(displayableContent, isUser) {
        if (isUser) {
          displayableContent.filter { it.isDetachedChatAttachment() } + displayableContent.filterNot { it.isDetachedChatAttachment() }
        } else {
          displayableContent
        }
      }
    val groups = remember(orderedContent) { chatMessageContentGroups(orderedContent) }
    var imageOffset = 0
    var transcriptShown = false
    val firstTextGroup = if (codeReaders == null) -1 else groups.indexOfFirst { parts -> parts.any { it.type == "text" } }
    caption?.let {
      Text(it, modifier = Modifier.padding(horizontal = CHAT_MESSAGE_TEXT_INSET_DP.dp), style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
    }
    groups.forEachIndexed { groupIndex, parts ->
      if (parts.first().isPluginPart()) {
        ChatPluginParts(parts)
      } else if (parts.first().isDetachedChatAttachment()) {
        val groupImageOffset = imageOffset
        imageOffset += parts.count { it.type == "image" }
        ChatMessageAttachmentGroup(
          parts = parts,
          user = isUser,
          firstImageIndex = groupImageOffset,
          imagePage = currentImagePage,
          resolverReady = inlineWidgetResolverReady,
          inboundMediaBasePath = sourcePreviewConfig?.basePath,
          loadImage = loadImageArtifact,
          loadMedia = loadMediaArtifact,
        )
      } else {
        ChatMessageTextSurface(isUser) {
          if (collapsibleUserText && messageText.isNotBlank()) {
            ChatUserMessageText(
              textParts = displayableContent.mapNotNull { it.text },
              plainText = messageText,
              expanded = userMessageExpanded,
              onExpandedChange = { userMessageExpanded = it },
            )
          }
          val firstTextIndex = if (groupIndex == firstTextGroup) parts.indexOfFirst { it.type == "text" } else -1
          parts.forEachIndexed { partIndex, part ->
            when {
              part.type == "text" && !collapsibleUserText -> {
                CompositionLocalProvider(LocalChatCodeReaderHandoff provides codeReaders.takeIf { partIndex == firstTextIndex }) {
                  ChatMarkdown(
                    text = part.text.orEmpty(),
                    textColor = ClawTheme.colors.text,
                    isStreaming = live,
                    bodyStyle = ClawTheme.type.body.copy(fontWeight = FontWeight.Normal),
                  )
                }
              }

              part.type == "text" -> {}

              (part.isAudioAttachment() || part.isVideoAttachment()) && part.hasPlayableMediaArtifact() -> {
                ChatMediaPlayerCard(
                  content = part,
                  kind = if (part.isAudioAttachment()) GatewayMediaKind.Audio else GatewayMediaKind.Video,
                  playbackBlocked = inlineMediaPlaybackBlocked,
                  loadMedia = loadMediaArtifact,
                )
              }

              part.isAudioAttachment() || part.isVideoAttachment() -> {
                ChatMediaAttachmentLabel(content = part)
              }

              part.type == "canvas" && normalizedRole == "assistant" -> {
                ChatInlineWidget(
                  preview = checkNotNull(part.widget),
                  resolverReady = inlineWidgetResolverReady,
                  resolveResource = resolveInlineWidgetResource,
                )
              }

              else -> {
                Text(text = part.fileName ?: nativeString("Attachment"), style = ClawTheme.type.body, color = ClawTheme.colors.textMuted)
              }
            }
          }
          if (transcript != null && !transcriptShown) {
            transcriptShown = true
            ChatVoiceTranscriptBlock(transcript = transcript, stateKey = messageId)
          }
        }
      }
    }
    if (transcript != null && !transcriptShown) {
      ChatMessageTextSurface(isUser) {
        ChatVoiceTranscriptBlock(transcript = transcript, stateKey = messageId)
      }
    }
    ChatPluginResults(pluginResults)
    ChatImagePageControls(
      imageCount = imageCount,
      currentPage = currentImagePage,
      lastPage = lastImagePage,
      onPageChange = { imagePage = it },
    )
    Column(Modifier.padding(horizontal = CHAT_MESSAGE_TEXT_INSET_DP.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
      if (messageId != null) {
        ChatSourcePreviews(sourcePreviews, sourcePreviewConfig, loadSourceFavicon)
        ChatMessageLinkPreview(messageId = messageId, role = normalizedRole, content = attachmentMessage.linkPreviewContent, excludedUrls = sourcePreviews.flatMap { it.aliases }.toSet())
      }
      disclosure()
      if (interrupted) {
        Text(text = nativeString("Interrupted"), style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
      }
      messageSpeech?.let { speech ->
        FullChatSpeechIndicator(
          phase = speech.phase,
          onToggle = { onToggleListen(checkNotNull(messageId), messageText) },
        )
      }
      timestampMs?.let {
        ChatMessageTimestamp(
          timestampMs = it,
          metadata = if (normalizedRole == "assistant" && !live) metadata else emptyList(),
          modifier = Modifier.align(if (isUser) Alignment.End else Alignment.Start),
        )
      }
      if (reactionMessageId != null) {
        ChatMessageReactions(
          reactions = reactions,
          viewerId = reactionViewerId,
          onReact = onReact?.let { react -> { emoji, remove -> react(reactionMessageId, emoji, remove) } },
          onAddReaction = addReaction,
        )
      }
    }
  }
  if (reactionPickerOpen && canReact) {
    ChatReactionPicker(
      reactions = reactions,
      viewerId = reactionViewerId,
      onDismiss = { reactionPickerOpen = false },
      onSelect = { emoji, remove ->
        onReact(checkNotNull(reactionMessageId), emoji, remove)
        reactionPickerOpen = false
      },
    )
  }
}

@Composable
private fun FullChatSpeechIndicator(
  phase: MessageSpeechPhase,
  onToggle: () -> Unit,
) {
  val (icon, label) =
    when (phase) {
      MessageSpeechPhase.Preparing -> Icons.Default.HourglassEmpty to nativeString("Preparing audio…")
      MessageSpeechPhase.Speaking -> Icons.AutoMirrored.Filled.VolumeUp to nativeString("Speaking…")
      MessageSpeechPhase.Failed -> Icons.Default.Refresh to nativeString("Audio error · Retry")
    }
  Surface(
    onClick = onToggle,
    shape = RoundedCornerShape(999.dp),
    color = ClawTheme.colors.surfacePressed,
  ) {
    Row(
      modifier = Modifier.padding(horizontal = 9.dp, vertical = 5.dp),
      horizontalArrangement = Arrangement.spacedBy(6.dp),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      Icon(
        imageVector = icon,
        contentDescription = null,
        modifier = Modifier.size(14.dp),
        tint = ClawTheme.colors.textMuted,
      )
      Text(
        text = label,
        style = ClawTheme.type.caption,
        color = ClawTheme.colors.textMuted,
      )
    }
  }
}

/** Transcript of a voice note: a light quote under the voice row, collapsed only when tall. */
@Composable
internal fun ChatVoiceTranscriptBlock(
  transcript: String,
  stateKey: String?,
) {
  var expanded by rememberSaveable(stateKey, transcript) { mutableStateOf(false) }
  val barColor = ClawTheme.colors.textMuted.copy(alpha = 0.35f)
  Column(
    modifier =
      Modifier
        .fillMaxWidth()
        .testTag("chat-voice-transcript")
        .drawBehind { drawRect(barColor, size = Size(2.dp.toPx(), size.height)) }
        .padding(start = 10.dp),
    verticalArrangement = Arrangement.spacedBy(4.dp),
  ) {
    ChatUserMessageText(
      textParts = listOf(transcript),
      plainText = transcript,
      expanded = expanded,
      onExpandedChange = { expanded = it },
    )
  }
}

@Composable
private fun ChatUserMessageText(
  textParts: List<String>,
  plainText: String,
  expanded: Boolean,
  onExpandedChange: (Boolean) -> Unit,
) {
  val preview = ChatUserMessageDisclosurePolicy.collapsedPreview(plainText)
  val action = key(plainText) { rememberChatReaderAction() }
  val requester = remember(action) { BringIntoViewRequester() }
  var pendingPlacement by remember(action) { mutableStateOf<CompletableDeferred<IntSize>?>(null) }
  if (preview != null && !expanded) {
    val anchor = rememberChatReaderAnchor(plainText)
    Text(
      text = preview,
      modifier = anchor?.modifier ?: Modifier,
      onTextLayout = anchor?.onTextLayout,
      style = ClawTheme.type.body.copy(fontWeight = FontWeight.Normal),
      color = ClawTheme.colors.text,
    )
  } else {
    Column(
      modifier =
        Modifier.bringIntoViewRequester(requester).onGloballyPositioned { coordinates ->
          pendingPlacement?.let { pending ->
            pendingPlacement = null
            pending.complete(coordinates.size)
          }
        },
      verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
      textParts.forEach { text ->
        ChatMarkdown(
          text = text,
          textColor = ClawTheme.colors.text,
          isStreaming = false,
          bodyStyle = ClawTheme.type.body.copy(fontWeight = FontWeight.Normal),
        )
      }
    }
  }

  if (preview != null) {
    val toggleLabel = if (expanded) nativeString("Close") else nativeString("View all")
    ChatMessageDisclosureButton(toggleLabel) {
      // Repeated actions from one render keep the same open/close intent.
      onExpandedChange(!expanded)
      if (expanded) {
        pendingPlacement = null
        action.pause()
      } else {
        // Only this tap requests a reveal. Restored expansion and ordinary re-layout
        // keep their reading position; placement, not a guessed frame delay, admits it.
        val placement = CompletableDeferred<IntSize>()
        pendingPlacement = placement
        action.launch {
          val size = placement.await()
          requester.bringIntoView(Rect(0f, 0f, size.width.toFloat(), action.viewportHeight(size.height).toFloat()))
        }
      }
    }
  }
}

/** Previous/next controls for one message's image window; shown only past a single window. */
@Composable
internal fun ChatImagePageControls(
  imageCount: Int,
  currentPage: Int,
  lastPage: Int,
  onPageChange: (Int) -> Unit,
) {
  if (imageCount <= CHAT_MESSAGE_IMAGE_WINDOW) return
  val imageNavigation = rememberChatReaderAction()
  FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
    TextButton(onClick = {
      imageNavigation.pause()
      onPageChange(currentPage - 1)
    }, enabled = currentPage > 0) { Text(nativeString("Previous images")) }
    TextButton(onClick = {
      imageNavigation.pause()
      onPageChange(currentPage + 1)
    }, enabled = currentPage < lastPage) { Text(nativeString("Next images")) }
    Text(
      nativeString("Images \$first–\$last of \$count", currentPage * CHAT_MESSAGE_IMAGE_WINDOW + 1, minOf((currentPage + 1) * CHAT_MESSAGE_IMAGE_WINDOW, imageCount), imageCount),
      style = ClawTheme.type.caption,
      color = ClawTheme.colors.textMuted,
    )
  }
}
