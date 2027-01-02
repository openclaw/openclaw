package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatController
import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.chat.ChatMessageReply
import ai.openclaw.app.chat.ChatPeer
import ai.openclaw.app.chat.ChatPluginResult
import ai.openclaw.app.chat.ChatReactionSummary
import ai.openclaw.app.chat.ChatReplyTarget
import ai.openclaw.app.chat.ChatWidgetResource
import ai.openclaw.app.chat.MessageSpeechState
import ai.openclaw.app.chat.parseYouTubeVideo
import ai.openclaw.app.gateway.GatewayLoadedImage
import ai.openclaw.app.gateway.GatewayLoadedMedia
import ai.openclaw.app.gateway.GatewayMediaKind
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawTheme
import android.icu.text.BreakIterator
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Semaphore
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
  onReplyMessage: (ChatReplyTarget) -> Unit,
  sessionActionsEnabled: Boolean,
  onRewindMessage: (String) -> Unit,
  onForkMessage: (String) -> Unit,
  speechState: MessageSpeechState?,
  onToggleListen: (String, String) -> Unit,
  inlineMediaPlaybackBlocked: Boolean,
  inlineWidgetResolverReady: Boolean,
  photoHealthState: ChatController.PhotoHealthState =
    if (inlineWidgetResolverReady) ChatController.PhotoHealthState.Ready else ChatController.PhotoHealthState.Unready,
  resolveInlineWidgetResource: suspend (String, ChatWidgetResource?) -> ChatWidgetResource?,
  loadImageArtifact: suspend (String) -> GatewayLoadedImage?,
  loadMediaArtifact: suspend (String, GatewayMediaKind, Boolean) -> GatewayLoadedMedia?,
  inboundMediaBasePath: String? = null,
  embedScriptsAllowed: Boolean = false,
  agentName: String = nativeString("OpenClaw"),
  onReplyInNewChat: ((ChatReplyTarget) -> Unit)? = null,
  repliesTo: ChatMessageReply? = null,
  onOpenOriginal: (String) -> Unit = {},
  found: Boolean = false,
  onFoundShown: () -> Unit = {},
  details: ChatMessageDetails? = null,
  /** Set when someone else wrote this request. */
  peer: ChatPeer? = null,
  interrupted: Boolean = false,
  delivery: ChatMessageDelivery? = null,
  reactions: List<ChatReactionSummary> = emptyList(),
  reactionViewerId: String? = null,
  onReact: ((String, String, Boolean) -> Unit)? = null,
  onReadFull: (() -> Unit)? = null,
  /** Null while the Gateway holds more of this reply than the chat has loaded. */
  fullContent: List<ChatMessageContent>? = content,
  truncated: Boolean = false,
  folded: Boolean = false,
  pluginResults: List<ChatPluginResult> = emptyList(),
) {
  val normalizedRole = role.trim().lowercase(Locale.US)
  val isUser = normalizedRole == "user"
  val speaker =
    when {
      isUser -> if (peer == null) nativeString("You") else peer.name ?: nativeString("Unknown sender")
      normalizedRole == "system" -> nativeString("System")
      else -> nativeString("OpenClaw")
    }
  val caption = if (normalizedRole == "system") nativeString("System") else null
  val shownContent = remember(content, normalizedRole) { if (normalizedRole == "assistant") projectYouTubeEmbeds(content) else content }
  val visibleContent =
    shownContent.filter { part ->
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

  val messageText = chatMessagePlainText(if (isUser) displayableContent else fullContent.orEmpty())
  // Copy, Select text, Share and Reply act on what the bubble shows, transcript included.
  val actionText = listOfNotNull(messageText.takeIf(String::isNotBlank), transcript).joinToString("\n\n")
  val reactionMessageId = entryId?.takeIf { !live && (isUser || normalizedRole == "assistant") }
  val collapsibleUserText = shouldUseUserMessageDisclosure(isUser, displayableContent)
  var userMessageExpanded by rememberSaveable(messageId, messageText) { mutableStateOf(false) }
  val heldPhoto = displayableContent.firstOrNull { it.type == "image" }
  val attachmentExport = LocalChatAttachmentExport.current
  val attachments = remember(displayableContent) { displayableContent.toAttachmentDescriptors() }
  // Files carry their own Download button; photos, audio and video are saved from the message menu.
  val savable = remember(displayableContent) { displayableContent.filter { it.type != "file" || it.isAudioAttachment() || it.isVideoAttachment() }.toAttachmentDescriptors() }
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
    peer = peer != null,
    messageActions = { modifier, body ->
      ChatMessageActionHost(
        text = actionText,
        preview = actionText.ifBlank { chatMessagePlainText(displayableContent) },
        onReply = onReplyMessage,
        author = if (normalizedRole == "assistant") agentName else speaker,
        photo = heldPhoto?.let { photo -> { ChatExcerptPhoto(photo, loadImageArtifact) } },
        details = details,
        entryId = entryId,
        onReplyInNewChat = onReplyInNewChat,
        showSessionActions = isUser && peer == null && entryId != null && sessionActionsEnabled,
        peer = peer != null,
        onRewind = entryId?.let { value -> { onRewindMessage(value) } },
        onFork = entryId?.let { value -> { onForkMessage(value) } },
        enabled = !live,
        speechPhase = messageSpeech?.phase,
        onToggleListen = toggleListen,
        reactions =
          reactionMessageId?.let { id ->
            ChatMessageReactionState(reactions, reactionViewerId, onReact?.let { react -> { emoji, remove -> react(id, emoji, remove) } })
          },
        user = isUser,
        onReadFull = onReadFull,
        mediaActions =
          if (attachmentExport == null || savable.isEmpty()) {
            emptyList()
          } else {
            listOf(ChatMessageAction(R.drawable.ic_symbol_download, nativeString("Save to device")) { attachmentExport.save(savable) })
          },
        onShareMedia = attachmentExport?.takeIf { attachments.isNotEmpty() }?.let { export -> { export.share(attachments) } },
        modifier = modifier.foundMessage(found, onFoundShown),
        content = { CompositionLocalProvider(LocalMessageAttachments provides attachments) { body() } },
      )
    },
    footer = {
      delivery?.let { it.label() }
      if (onReadFull != null && (folded || truncated)) {
        ChatMoreButton(nativeString("Show full message"), Modifier, PaddingValues(vertical = 14.dp), onReadFull)
      }
      if (interrupted) {
        Text(text = nativeString("Interrupted"), style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
      }
      messageSpeech?.let { speech ->
        ChatSpeechControl(
          phase = speech.phase,
          onToggle = { onToggleListen(checkNotNull(messageId), messageText) },
        )
      }
    },
  ) {
    val orderedContent =
      remember(displayableContent, isUser) {
        if (isUser) {
          displayableContent.filter { it.isDetachedChatAttachment() } + displayableContent.filterNot { it.isDetachedChatAttachment() }
        } else {
          displayableContent
        }
      }
    val groups = remember(orderedContent) { chatMessageContentGroups(orderedContent) }
    val photoSlots = remember { Semaphore(CHAT_PHOTO_LOAD_LIMIT) }
    var transcriptShown = false
    caption?.let {
      Text(it, style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
    }
    val firstText = groups.firstOrNull { !it.first().isDetachedChatAttachment() }
    val reference = @Composable { repliesTo?.let { ChatReplyReference(it, agentName, onOpenOriginal) } }
    if (repliesTo != null && firstText == null) ChatMessageTextSurface(isUser, peer != null) { reference() }
    groups.forEach { parts ->
      if (parts.first().isPluginPart()) {
        ChatPluginParts(parts)
      } else if (parts.first().isDetachedChatAttachment()) {
        ChatMessageAttachmentGroup(
          modifier = if (delivery?.mediaPending == true) Modifier.alpha(CHAT_PENDING_MEDIA_ALPHA) else Modifier,
          parts = parts,
          user = isUser && peer == null,
          resolverReady = photoHealthState == ChatController.PhotoHealthState.Ready,
          waitingForHealth = photoHealthState == ChatController.PhotoHealthState.Pending,
          inboundMediaBasePath = inboundMediaBasePath,
          loadImage = loadImageArtifact,
          photoSlots = photoSlots,
        )
      } else {
        ChatMessageTextSurface(isUser, peer != null) {
          if (parts === firstText) reference()
          if (collapsibleUserText && messageText.isNotBlank()) {
            ChatUserMessageText(
              textParts = displayableContent.mapNotNull { it.text },
              plainText = messageText,
              expanded = userMessageExpanded,
              onExpandedChange = { userMessageExpanded = it },
            )
          }
          parts.forEach { part ->
            when {
              part.type == "text" && !collapsibleUserText -> {
                ChatMarkdown(
                  text = if (folded) chatReplyPreview(part.text.orEmpty()) else part.text.orEmpty(),
                  textColor = if (isUser) ClawTheme.colors.selectedText else ClawTheme.colors.text,
                  isStreaming = live,
                  bodyStyle = ClawTheme.type.body.copy(fontWeight = FontWeight.Normal),
                  linkColor = if (isUser) ClawTheme.colors.selectedAccent else ClawTheme.colors.accent,
                )
              }

              part.type == "text" -> {}

              (part.isAudioAttachment() || part.isVideoAttachment()) && part.hasPlayableMediaArtifact() -> {
                ChatMediaPlayerCard(
                  content = part,
                  kind = if (part.isAudioAttachment()) GatewayMediaKind.Audio else GatewayMediaKind.Video,
                  playbackBlocked = inlineMediaPlaybackBlocked,
                  loadMedia = loadMediaArtifact,
                  resolverReady = inlineWidgetResolverReady,
                )
                part.toAttachmentDescriptor()?.let { ChatAttachmentStatus(it) }
              }

              part.isAudioAttachment() || part.isVideoAttachment() -> {
                ChatMediaAttachmentLabel(content = part)
              }

              part.type == "canvas" && normalizedRole == "assistant" -> {
                val preview = checkNotNull(part.widget)
                val video = remember(preview.path) { parseYouTubeVideo(preview.path) }
                if (video == null) {
                  ChatInlineWidget(
                    preview = preview,
                    resolverReady = inlineWidgetResolverReady,
                    resolveResource = resolveInlineWidgetResource,
                  )
                } else {
                  ChatYouTubeCard(
                    video = video,
                    title = preview.title?.trim()?.takeIf(String::isNotEmpty),
                    playbackAllowed = embedScriptsAllowed && preview.sandbox == "scripts",
                    playbackBlocked = inlineMediaPlaybackBlocked,
                  )
                }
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
      ChatMessageTextSurface(isUser, peer != null) {
        ChatVoiceTranscriptBlock(transcript = transcript, stateKey = messageId)
      }
    }
    ChatPluginResults(pluginResults)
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
      style = ClawTheme.type.body,
      color = ClawTheme.colors.selectedText,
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
          textColor = ClawTheme.colors.selectedText,
          isStreaming = false,
          bodyStyle = ClawTheme.type.body,
          linkColor = ClawTheme.colors.selectedAccent,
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
