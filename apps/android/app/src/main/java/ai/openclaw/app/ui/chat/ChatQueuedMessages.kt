package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.CHAT_ATTACHMENT_PLACEHOLDER_TEXT
import ai.openclaw.app.chat.ChatOutboxAttachment
import ai.openclaw.app.chat.ChatOutboxItem
import ai.openclaw.app.chat.ChatOutboxStatus
import ai.openclaw.app.chat.isOutboxPreviewImage
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.AppPopup
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.scale
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.paneTitle
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.PopupProperties
import kotlinx.coroutines.withContext

private val queueInset = 14.dp
private val queueListInset = 10.dp
private const val QUEUED_PHOTO_LIMIT = 3
private const val QUEUED_BUBBLE_WIDTH = 0.82f

/** Messages of this chat that have not started leaving the phone, oldest first. */
internal fun chatWaitingMessages(
  items: List<ChatOutboxItem>,
  admittingMessageId: String?,
): List<ChatOutboxItem> = items.filter { it.status == ChatOutboxStatus.Queued && it.id != admittingMessageId }

/** What the person wrote, without the text that stands in for an empty caption on the wire. */
internal val ChatOutboxItem.authoredText: String
  get() = if (attachments.isNotEmpty() && text.trim() == CHAT_ATTACHMENT_PLACEHOLDER_TEXT) "" else text

@Composable
internal fun ChatOutboxItem.attachmentLabel(): String = if (attachments.size > 1) nativeString("Attachments") else nativeString("Attachment")

/** The queue above the message field: the newest waiting message, stacked over the ones ahead of it. */
@Composable
internal fun ChatQueuedMessages(
  messages: List<ChatOutboxItem>,
  steering: List<ChatOutboxItem>,
  chatTitle: String,
  loadImagePreview: suspend (ChatOutboxAttachment) -> ByteArray?,
  onEdit: suspend (id: String, text: String) -> Boolean,
  onDiscard: suspend (id: String) -> Boolean,
  modifier: Modifier = Modifier,
) {
  var openMessageId by rememberSaveable { mutableStateOf<String?>(null) }
  var listOpen by rememberSaveable { mutableStateOf(false) }
  val shown = steering + messages
  val newest = shown.lastOrNull()
  if (shown.size < 2) listOpen = false

  if (newest != null) {
    val stacked = shown.size > 1
    BoxWithConstraints(modifier.fillMaxWidth().testTag("chat-queued-messages")) {
      Column(
        modifier = Modifier.fillMaxWidth().padding(start = queueInset, top = 8.dp, end = queueInset, bottom = 6.dp),
        horizontalAlignment = Alignment.End,
        verticalArrangement = Arrangement.spacedBy(4.dp),
      ) {
        ChatQueuedBubble(
          message = newest,
          steering = newest in steering,
          queuedCount = shown.size,
          maxWidth = (this@BoxWithConstraints.maxWidth - queueInset * 2) * QUEUED_BUBBLE_WIDTH,
          loadImagePreview = loadImagePreview,
          onClick = { if (stacked) listOpen = true else openMessageId = newest.id },
        )
        Text(
          text =
            when {
              stacked -> nativeString("\$count queued", shown.size)
              newest in steering -> nativeString("Steering…")
              else -> nativeString("Queued")
            },
          modifier = Modifier.padding(end = 4.dp).clearAndSetSemantics {},
          style = ClawTheme.type.captionSmall,
          color = ClawTheme.colors.textMuted,
        )
      }
      if (listOpen) {
        ChatQueuedMessageList(
          messages = shown,
          steering = steering,
          loadImagePreview = loadImagePreview,
          onOpen = { openMessageId = it },
          onDismiss = { listOpen = false },
        )
      }
    }
  }

  openMessageId?.let { id ->
    key(id) {
      ChatQueuedMessageSheet(
        message = messages.firstOrNull { it.id == id },
        chatTitle = chatTitle,
        loadImagePreview = loadImagePreview,
        onEdit = { onEdit(id, it) },
        onDiscard = { onDiscard(id) },
        onDismiss = {
          openMessageId = null
          listOpen = false
        },
      )
    }
  }
}

@Composable
private fun ChatQueuedMessageList(
  messages: List<ChatOutboxItem>,
  steering: List<ChatOutboxItem>,
  loadImagePreview: suspend (ChatOutboxAttachment) -> ByteArray?,
  onOpen: (String) -> Unit,
  onDismiss: () -> Unit,
) {
  val density = LocalDensity.current
  // The list starts above the message field, over the stacked bubble that opened it.
  val offset = with(density) { IntOffset(-queueListInset.roundToPx(), -(queueInset + 20.dp * fontScale).roundToPx()) }
  val listTitle = nativeString("Queued messages")
  AppPopup(Alignment.BottomEnd, offset, onDismiss, PopupProperties(focusable = true)) {
    Surface(
      modifier = Modifier.widthIn(max = 300.dp).heightIn(max = 360.dp).semantics { paneTitle = listTitle },
      shape = RoundedCornerShape(ClawTheme.radii.panel),
      color = ClawTheme.colors.surfaceRaised,
      contentColor = ClawTheme.colors.text,
      shadowElevation = 6.dp,
    ) {
      Column(Modifier.width(300.dp).verticalScroll(rememberScrollState()).padding(queueInset)) {
        Text(
          text = nativeString("\$count queued", messages.size),
          modifier = Modifier.padding(start = 4.dp, end = 4.dp, bottom = 10.dp).semantics { heading() },
          style = ClawTheme.type.label.copy(fontWeight = FontWeight.Normal),
          color = ClawTheme.colors.textMuted,
        )
        Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(8.dp)) {
          messages.forEach { message ->
            key(message.id) {
              ChatQueuedBubble(
                message = message,
                steering = message in steering,
                queuedCount = 1,
                maxWidth = 300.dp - queueInset * 2,
                loadImagePreview = loadImagePreview,
                onClick = { onOpen(message.id) },
              )
            }
          }
        }
      }
    }
  }
}

@Composable
private fun ChatQueuedBubble(
  message: ChatOutboxItem,
  steering: Boolean,
  queuedCount: Int,
  maxWidth: Dp,
  loadImagePreview: suspend (ChatOutboxAttachment) -> ByteArray?,
  onClick: () -> Unit,
) {
  val stacked = queuedCount > 1
  val photos = message.attachments.filter { it.isOutboxPreviewImage() }.take(QUEUED_PHOTO_LIMIT)
  val caption = message.authoredText
  val text = caption.ifBlank { if (photos.isEmpty() || stacked) message.attachmentLabel() else "" }
  val description =
    when {
      stacked -> nativeString("\$count queued. Show messages", queuedCount)
      steering -> nativeString("Steering: \$message", caption.ifBlank { message.attachmentLabel() })
      else -> nativeString("Queued: \$message", caption.ifBlank { message.attachmentLabel() })
    }
  val interactions = remember { MutableInteractionSource() }
  val pressed by interactions.collectIsPressedAsState()
  val pressScale by animateFloatAsState(if (pressed) 0.97f else 1f, tween(150))
  Column(
    modifier =
      Modifier
        .widthIn(max = maxWidth)
        .heightIn(min = ClawTheme.spacing.touchTarget)
        .graphicsLayer {
          scaleX = pressScale
          scaleY = pressScale
          transformOrigin = TransformOrigin(1f, 1f)
        }.combinedClickable(
          interactions,
          indication = null,
          // A message already on its way can no longer be edited or dropped.
          enabled = stacked || !steering,
          role = Role.Button,
          onClick = onClick,
          onLongClick = onClick.takeUnless { stacked },
        ).semantics(mergeDescendants = true) { contentDescription = description },
    horizontalAlignment = Alignment.End,
    verticalArrangement = Arrangement.spacedBy(8.dp, Alignment.Bottom),
  ) {
    if (photos.isNotEmpty()) {
      Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
        photos.forEach { photo ->
          ChatOutboxThumbnail(photo, loadImagePreview, Modifier.size(44.dp).clip(RoundedCornerShape(10.dp)).background(ClawTheme.colors.canvas), imageAlpha = 0.55f)
        }
      }
    }
    if (text.isNotEmpty()) ChatQueuedFace(text, stacked)
  }
}

@Composable
private fun ChatQueuedFace(
  text: String,
  stacked: Boolean,
) {
  val colors = ClawTheme.colors
  val bubble = colors.userMessageSurface.compositeOver(colors.canvas)
  Column(Modifier.width(IntrinsicSize.Max).clearAndSetSemantics {}) {
    if (stacked) {
      Box(
        Modifier
          .fillMaxWidth()
          .padding(horizontal = 10.dp)
          .height(5.dp)
          .background(bubble.over(colors.canvas, 0.32f), RoundedCornerShape(topStart = 16.dp, topEnd = 16.dp)),
      )
    }
    Text(
      text = text,
      modifier =
        Modifier
          .background(bubble.over(colors.canvas, 0.5f), RoundedCornerShape(topStart = 22.dp, topEnd = 22.dp, bottomEnd = 6.dp, bottomStart = 22.dp))
          .padding(horizontal = 16.dp, vertical = 12.dp),
      style = ClawTheme.type.body,
      color = colors.selectedText.over(colors.canvas, 0.66f),
      maxLines = if (stacked) 1 else 3,
      overflow = TextOverflow.Ellipsis,
    )
  }
}

/** Dims a color over the chat canvas, so nothing scrolling behind the queue shows through it. */
private fun Color.over(
  canvas: Color,
  amount: Float,
): Color = copy(alpha = amount).compositeOver(canvas)

/** A stored photo at thumbnail size. It keeps its space while the bytes load. */
@Composable
internal fun ChatOutboxThumbnail(
  attachment: ChatOutboxAttachment,
  loadImagePreview: suspend (ChatOutboxAttachment) -> ByteArray?,
  modifier: Modifier = Modifier,
  imageAlpha: Float = 1f,
) {
  var image by remember(attachment.id) { mutableStateOf<ImageBitmap?>(null) }
  val decodeDispatcher = LocalChatImageDecodeDispatcher.current
  LaunchedEffect(attachment.id, decodeDispatcher) {
    image =
      withContext(decodeDispatcher) {
        runCatching { loadImagePreview(attachment) }.getOrNull()?.let(::decodeImageBytes)?.asImageBitmap()
      }
  }
  Box(modifier) {
    image?.let { Image(it, contentDescription = null, Modifier.matchParentSize().alpha(imageAlpha), contentScale = ContentScale.Crop) }
  }
}
