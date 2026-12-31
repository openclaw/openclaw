package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.chat.ChatOutboxAttachment
import ai.openclaw.app.chat.ChatOutboxItem
import ai.openclaw.app.chat.ChatOutboxStatus
import ai.openclaw.app.chat.OUTBOX_BRANCH_CHANGED_ERROR
import ai.openclaw.app.chat.chatOutboxDisplayError
import ai.openclaw.app.chat.imageLoadKey
import ai.openclaw.app.chat.normalizeVisibleChatMessageRole
import ai.openclaw.app.gateway.GatewayLoadedImage
import ai.openclaw.app.gateway.GatewayLoadedMedia
import ai.openclaw.app.gateway.GatewayMediaKind
import ai.openclaw.app.gateway.isInboundMediaSource
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.nativeStringResource
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.image.RemoteImageResult
import ai.openclaw.app.ui.image.safeRemoteImageStore
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.interaction.DragInteraction
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ExpandLess
import androidx.compose.material.icons.filled.ExpandMore
import androidx.compose.material.icons.filled.Image
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.RectangleShape
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.LineHeightStyle
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import java.util.Locale
import kotlin.math.roundToInt

/** Role owns alignment; text surfaces and detached media share this action boundary. */
@Composable
internal fun ChatBubbleContainer(
  user: Boolean,
  speaker: String,
  separateContent: Boolean = false,
  messageActions: @Composable (Modifier, @Composable () -> Unit) -> Unit = { modifier, body ->
    Box(modifier = modifier) { body() }
  },
  footer: (@Composable ColumnScope.() -> Unit)? = null,
  content: @Composable ColumnScope.() -> Unit,
) {
  Row(
    modifier = Modifier.fillMaxWidth(),
    horizontalArrangement = if (user) Arrangement.End else Arrangement.Start,
  ) {
    // Measure the action host around actual content, never the empty row gutter.
    // Text keeps its own width budget; media can use a wider wrapping envelope.
    messageActions(
      Modifier
        .semantics(mergeDescendants = true) { contentDescription = speaker },
    ) {
      if (separateContent) {
        val alignment = if (user) Alignment.End else Alignment.Start
        Column(horizontalAlignment = alignment) {
          Column(horizontalAlignment = alignment, verticalArrangement = Arrangement.spacedBy(8.dp), content = content)
          footer?.let { Column(Modifier.spaceAboveContent(8.dp), horizontalAlignment = alignment, verticalArrangement = Arrangement.spacedBy(4.dp), content = it) }
        }
      } else {
        ChatMessageTextSurface(user, content)
      }
    }
  }
}

@Composable
internal fun ChatMessageTextSurface(
  user: Boolean,
  content: @Composable ColumnScope.() -> Unit,
) {
  Surface(
    modifier =
      Modifier.layout { measurable, constraints ->
        val placeable = measurable.measure(constraints.copy(minWidth = 0, maxWidth = (constraints.maxWidth * chatBubbleWidthFraction(user, wide = constraints.maxWidth >= CHAT_WIDE_COLUMN.roundToPx())).roundToInt()))
        layout(placeable.width, placeable.height) { placeable.placeRelative(0, 0) }
      },
    shape = if (user) userBubbleShape else RectangleShape,
    color = if (user) ClawTheme.colors.userMessageSurface else Color.Transparent,
    contentColor = if (user) ClawTheme.colors.selectedText else ClawTheme.colors.text,
    tonalElevation = 0.dp,
    shadowElevation = 0.dp,
  ) {
    Column(
      modifier = if (user) Modifier.padding(horizontal = 16.dp, vertical = 12.dp) else Modifier,
      verticalArrangement = Arrangement.spacedBy(if (user) 4.dp else 12.dp),
      content = content,
    )
  }
}

/** Leaves a gutter beside a request, so the reading order stays clear without a label. */
internal fun chatBubbleWidthFraction(
  isUser: Boolean,
  wide: Boolean = false,
): Float =
  when {
    !isUser -> 1f
    wide -> 0.68f
    else -> 0.82f
  }

private val CHAT_WIDE_COLUMN = 564.dp

private val userBubbleShape = RoundedCornerShape(topStart = 22.dp, topEnd = 22.dp, bottomEnd = 6.dp, bottomStart = 22.dp)

/** An empty footer must not leave a gap under the message. */
private fun Modifier.spaceAboveContent(space: Dp): Modifier =
  layout { measurable, constraints ->
    val placeable = measurable.measure(constraints)
    val offset = if (placeable.height > 0) space.roundToPx() else 0
    layout(placeable.width, placeable.height + offset) { placeable.placeRelative(0, offset) }
  }

@Composable
internal fun ChatMessageLinkPreview(
  messageId: String,
  role: String,
  content: List<ChatMessageContent>,
  excludedUrls: Set<String> = emptySet(),
) {
  val normalizedRole = normalizeVisibleChatMessageRole(role) ?: return
  if (normalizedRole != "user" && normalizedRole != "assistant") return
  val previewUrl =
    remember(messageId, normalizedRole, content, excludedUrls) {
      content
        .asSequence()
        .filter { it.type == "text" }
        .mapNotNull { it.text?.let(::extractFirstBareUrl) }
        .firstOrNull()
        ?.takeUnless { chatSourceKey(it) in excludedUrls }
    }
  if (previewUrl != null) {
    ChatLinkPreview(messageId = messageId, url = previewUrl)
  }
}

@Composable
private fun ChatLinkPreview(
  messageId: String,
  url: String,
) {
  var expanded by rememberSaveable(messageId, url) { mutableStateOf(false) }
  var result by remember(messageId, url) { mutableStateOf<LinkPreviewResult?>(null) }
  val domain = remember(url) { linkPreviewDomain(url) }

  if (!expanded) {
    Surface(
      onClick = { expanded = true },
      shape = RoundedCornerShape(8.dp),
      color = ClawTheme.colors.surfaceRaised,
      border = BorderStroke(1.dp, ClawTheme.colors.border),
    ) {
      Row(
        modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        Text(
          text = nativeString("Preview · \$domain", domain),
          style = ClawTheme.type.caption.copy(fontWeight = FontWeight.SemiBold),
          color = ClawTheme.colors.textMuted,
          modifier = Modifier.weight(1f),
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
        )
        androidx.compose.material3.Icon(
          imageVector = Icons.Default.ExpandMore,
          contentDescription = nativeString("Expand link preview"),
          tint = ClawTheme.colors.textMuted,
        )
      }
    }
    return
  }

  LaunchedEffect(messageId, url) {
    result = chatLinkPreviewStore.get(url)
  }
  val imageUrl = (result as? LinkPreviewResult.Loaded)?.metadata?.imageUrl
  var previewImage by remember(messageId, url, imageUrl) { mutableStateOf<ImageBitmap?>(null) }
  LaunchedEffect(imageUrl) {
    previewImage =
      when (val image = imageUrl?.let { safeRemoteImageStore.get(it) }) {
        is RemoteImageResult.Raster -> image.bitmap.asImageBitmap()
        is RemoteImageResult.Svg, RemoteImageResult.Failed, null -> null
      }
  }
  val uriHandler = LocalUriHandler.current
  val cardShape = RoundedCornerShape(ClawTheme.radii.sheet)
  val metadataAnchor = rememberChatReaderAnchor(result)
  Surface(
    onClick = { uriHandler.openUri(url) },
    shape = cardShape,
    color = ClawTheme.colors.surfaceRaised,
    border = BorderStroke(1.dp, ClawTheme.colors.border),
  ) {
    Column(modifier = Modifier.fillMaxWidth()) {
      previewImage?.let { image ->
        val imageAnchor = rememberChatReaderAnchor(imageUrl)
        Image(
          bitmap = image,
          contentDescription = null,
          contentScale = ContentScale.Crop,
          modifier =
            Modifier
              .fillMaxWidth()
              .heightIn(max = 120.dp)
              .clip(cardShape)
              .then(imageAnchor?.modifier ?: Modifier),
        )
      }
      Column(
        modifier = Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 8.dp).then(metadataAnchor?.modifier ?: Modifier),
        verticalArrangement = Arrangement.spacedBy(3.dp),
      ) {
        Row(
          modifier = Modifier.fillMaxWidth(),
          horizontalArrangement = Arrangement.spacedBy(6.dp),
          verticalAlignment = Alignment.CenterVertically,
        ) {
          Text(
            text = domain,
            style = ClawTheme.type.captionSmall,
            color = ClawTheme.colors.textMuted,
            modifier = Modifier.weight(1f),
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
          )
          Surface(
            onClick = { expanded = false },
            shape = CircleShape,
            color = Color.Transparent,
          ) {
            Icon(
              imageVector = Icons.Default.ExpandLess,
              contentDescription = nativeString("Collapse link preview"),
              tint = ClawTheme.colors.textMuted,
            )
          }
        }
        when (val preview = result) {
          null -> {
            Text(nativeString("Loading preview…"), style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
          }

          LinkPreviewResult.Failed -> {
            Text(nativeString("No preview available"), style = ClawTheme.type.body, color = ClawTheme.colors.textMuted)
          }

          is LinkPreviewResult.Loaded -> {
            preview.metadata.title?.let { title ->
              Text(
                text = title,
                style = ClawTheme.type.body.copy(fontWeight = FontWeight.SemiBold),
                color = ClawTheme.colors.text,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
              )
            }
            preview.metadata.description?.let { description ->
              Text(
                text = description,
                style = ClawTheme.type.caption,
                color = ClawTheme.colors.textMuted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
              )
            }
          }
        }
      }
    }
  }
}

private fun linkPreviewDomain(url: String): String =
  runCatching { java.net.URI(url).host }
    .getOrNull()
    ?.removePrefix("www.")
    ?.takeIf(String::isNotBlank)
    ?: url

/** Assistant placeholder shown while a run is active but no text has streamed yet. */
@Composable
fun ChatTypingIndicatorBubble(
  runKey: String,
  observedAtElapsedMs: Long,
  outputTokens: Long? = null,
) {
  val elapsedMs = rememberWorkingElapsedMs(observedAtElapsedMs)
  val phrase = workingPhraseText(seed = runKey, elapsedMs = elapsedMs)
  val tokens = outputTokens?.let { localizedChatOutputTokens(it) }
  ChatBubbleContainer(
    user = false,
    speaker = nativeString("OpenClaw"),
  ) {
    Row(
      modifier = Modifier.semantics(mergeDescendants = true) { contentDescription = nativeString("Working") },
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
      WorkingClawIcon(runKey = runKey, color = ClawTheme.colors.accent)
      Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
      ) {
        Text(formatLocalizedChatDurationCompact(elapsedMs), style = ClawTheme.type.body, color = ClawTheme.colors.textMuted)
        tokens?.let {
          Text(nativeStringResource("·"), style = ClawTheme.type.body, color = ClawTheme.colors.textMuted)
          Text(it, style = ClawTheme.type.body, color = ClawTheme.colors.textMuted)
        }
        phrase?.let { Text(nativeStringResource("· \$phrase", it), style = ClawTheme.type.body, color = ClawTheme.colors.textMuted) }
      }
    }
  }
}

/** Queued/failed offline command with inline retry/delete controls; rendered as a user bubble. */
@Composable
fun ChatOutboxBubble(
  item: ChatOutboxItem,
  retryEnabled: Boolean = true,
  loadImagePreview: suspend (ChatOutboxAttachment) -> ByteArray? = { null },
  onRetry: () -> Unit,
  onDelete: () -> Unit,
) {
  val statusColor =
    when (item.status) {
      ChatOutboxStatus.Stopped -> ClawTheme.colors.textMuted
      ChatOutboxStatus.Failed -> ClawTheme.colors.danger
      else -> ClawTheme.colors.warning
    }
  val statusLabel =
    when (item.status) {
      ChatOutboxStatus.Queued -> {
        nativeString("Queued")
      }

      ChatOutboxStatus.Sending -> {
        nativeString("Sending…")
      }

      ChatOutboxStatus.Accepted -> {
        nativeString("Sent — confirming delivery…")
      }

      ChatOutboxStatus.Stopped -> {
        nativeString("Aborted")
      }

      ChatOutboxStatus.Failed -> {
        chatOutboxDisplayError(item.lastError)
          ?.trim()
          ?.takeIf { it.isNotEmpty() }
          ?.let { error ->
            val localized =
              if (error == OUTBOX_BRANCH_CHANGED_ERROR) {
                nativeString("Session branch changed; review and retry this message.")
              } else {
                error
              }
            nativeString("Failed — \$it", localized)
          } ?: nativeString("Failed")
      }
    }

  ChatBubbleContainer(
    user = true,
    speaker = nativeString("You"),
  ) {
    // Same shape as the sent bubble: photo, the author's text (no "See attached."), voice row.
    val parts = remember(item.text, item.attachments) { chatOutboxBubbleParts(item.text, item.attachments) }
    // Page queued photos like the sent bubble so only one window of stored previews is decoded at once.
    val imageCount = parts.count { it.attachment != null && it.content.type == "image" }
    var imagePage by rememberSaveable(item.id) { mutableIntStateOf(0) }
    val lastImagePage = ((imageCount - 1) / CHAT_MESSAGE_IMAGE_WINDOW).coerceAtLeast(0)
    val currentImagePage = imagePage.coerceIn(0, lastImagePage)
    var imageIndex = 0
    parts.forEach { part ->
      val content = part.content
      val attachment = part.attachment
      if (attachment != null && content.type == "image" && imageIndex++ / CHAT_MESSAGE_IMAGE_WINDOW != currentImagePage) {
        return@forEach
      }
      when {
        content.type == "text" -> {
          ChatMarkdown(text = content.text.orEmpty(), textColor = ClawTheme.colors.text)
        }

        attachment != null && content.type == "image" -> {
          ChatOutboxImage(attachment = attachment, loadImagePreview = loadImagePreview)
        }

        content.isAudioAttachment() || content.isVideoAttachment() -> {
          ChatMediaAttachmentLabel(content = content)
        }

        else -> {
          Text(
            text = nativeString("📎 \${attachment.fileName}", content.fileName.orEmpty()),
            style = ClawTheme.type.caption,
            color = ClawTheme.colors.textMuted,
          )
        }
      }
    }
    ChatImagePageControls(
      imageCount = imageCount,
      currentPage = currentImagePage,
      lastPage = lastImagePage,
      onPageChange = { imagePage = it },
    )
    Row(
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
      Text(
        text = statusLabel,
        style = ClawTheme.type.caption,
        color = statusColor,
        modifier = Modifier.weight(1f),
      )
      if (item.canRetry && retryEnabled) {
        ChatOutboxAction(label = nativeString("Retry"), borderColor = ClawTheme.colors.accent, onClick = onRetry)
      }
      // Sending rows are mid-dispatch and accepted rows may already be delivered; both stay
      // action-free until reconciliation resolves them, so a delete can never race a send.
      if (item.status == ChatOutboxStatus.Queued || !item.status.isPending) {
        ChatOutboxAction(label = nativeString("Delete"), borderColor = ClawTheme.colors.textMuted, onClick = onDelete)
      }
    }
  }
}

/** Queued photo: a thumbnail from the stored outbox bytes when available, otherwise a "Photo" row. */
@Composable
private fun ChatOutboxImage(
  attachment: ChatOutboxAttachment,
  loadImagePreview: suspend (ChatOutboxAttachment) -> ByteArray?,
) {
  var image by remember(attachment.id) { mutableStateOf<ImageBitmap?>(null) }
  val decodeDispatcher = LocalChatImageDecodeDispatcher.current
  LaunchedEffect(attachment.id, decodeDispatcher) {
    // Reassembling stored chunks can copy several MiB per photo, so it stays off Main with the decode.
    val loaded =
      withContext(decodeDispatcher) {
        val bytes = runCatching { loadImagePreview(attachment) }.getOrNull() ?: return@withContext null
        decodeImageBytes(bytes)?.asImageBitmap()
      } ?: return@LaunchedEffect
    image = loaded
  }
  val loaded = image
  if (loaded != null) {
    ChatImagePreview(image = loaded, description = nativeString("Photo"), stateKey = "outbox:${attachment.id}", compact = false)
  } else {
    ChatOutboxPhotoRow()
  }
}

@Composable
private fun ChatOutboxPhotoRow() {
  Row(
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(8.dp),
  ) {
    Icon(
      imageVector = Icons.Default.Image,
      contentDescription = null,
      modifier = Modifier.size(16.dp),
      tint = ClawTheme.colors.textMuted,
    )
    Text(text = nativeString("Photo"), style = ClawTheme.type.body, color = ClawTheme.colors.text)
  }
}

@Composable
private fun ChatOutboxAction(
  label: String,
  borderColor: Color,
  onClick: () -> Unit,
) {
  Surface(
    onClick = onClick,
    shape = RoundedCornerShape(8.dp),
    color = Color.Transparent,
    contentColor = ClawTheme.colors.text,
    border = BorderStroke(1.dp, borderColor.copy(alpha = 0.5f)),
  ) {
    Text(
      text = label,
      style = ClawTheme.type.caption.copy(fontWeight = FontWeight.SemiBold),
      modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp),
    )
  }
}

internal const val CHAT_MESSAGE_IMAGE_WINDOW = 4

/** Players remain in their existing playback owner; only passive attachments detach. */
internal fun ChatMessageContent.isDetachedChatAttachment(): Boolean = (type == "image" || type == "file") && !isAudioAttachment() && !isVideoAttachment()

/** Adjacent runs only: authored assistant text/image order must not change. */
internal fun chatMessageContentGroups(content: List<ChatMessageContent>): List<List<ChatMessageContent>> {
  val groups = mutableListOf<MutableList<ChatMessageContent>>()
  content.forEach { part ->
    if (groups.lastOrNull()?.last()?.isDetachedChatAttachment() != part.isDetachedChatAttachment()) groups.add(mutableListOf())
    groups.last().add(part)
  }
  return groups
}

@Composable
internal fun ChatMessageAttachmentGroup(
  parts: List<ChatMessageContent>,
  user: Boolean,
  firstImageIndex: Int,
  imagePage: Int,
  resolverReady: Boolean,
  inboundMediaBasePath: String?,
  loadImage: suspend (String) -> GatewayLoadedImage?,
  loadMedia: suspend (String, GatewayMediaKind, Boolean) -> GatewayLoadedMedia?,
) {
  val compact = parts.count { it.type == "image" } > 1
  var imageIndex = firstImageIndex
  FlowRow(
    horizontalArrangement = Arrangement.spacedBy(8.dp, if (user) Alignment.End else Alignment.Start),
    verticalArrangement = Arrangement.spacedBy(8.dp),
  ) {
    parts.forEachIndexed { index, part ->
      val visible = part.type != "image" || imageIndex++ / CHAT_MESSAGE_IMAGE_WINDOW == imagePage
      if (visible) {
        val imageLoadKey = part.imageLoadKey().takeIf { part.type == "image" }
        key(index, imageLoadKey, part.base64) {
          Box(Modifier.widthIn(max = if (compact && part.type == "image") 136.dp else 360.dp)) {
            when {
              part.type == "image" && !part.base64.isNullOrBlank() -> {
                ChatBase64Image(part.base64, part.mimeType, compact = compact)
              }

              imageLoadKey != null -> {
                ChatManagedImage(
                  artifactId = imageLoadKey,
                  historyWidth = part.width ?: 0,
                  historyHeight = part.height ?: 0,
                  label = part.alt?.takeIf(String::isNotBlank) ?: part.fileName ?: nativeString("Image"),
                  resolverReady = resolverReady,
                  inboundMediaBasePath = inboundMediaBasePath,
                  loadImage = loadImage,
                  compact = compact,
                )
              }

              part.type == "file" -> {
                ChatFileAttachment(content = part, resolverReady = resolverReady, loadMedia = loadMedia)
              }

              else -> {
                Text(part.fileName ?: nativeString("Attachment"), style = ClawTheme.type.body, color = ClawTheme.colors.textMuted)
              }
            }
          }
        }
      }
    }
  }
}

@Composable
internal fun ChatBase64Image(
  base64: String,
  mimeType: String?,
  source: Base64ImageSource = Base64ImageSource.Inline,
  compact: Boolean = false,
) {
  val imageState = rememberBase64ImageState(base64, source)
  val image = imageState.image

  if (image != null) {
    ChatImagePreview(image = image, description = mimeType ?: nativeString("Attachment"), stateKey = base64, compact = compact)
  } else if (imageState.failed) {
    Text(nativeString("Unsupported attachment"), style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
  }
}

@Composable
internal fun ChatManagedImage(
  artifactId: String,
  label: String,
  resolverReady: Boolean,
  inboundMediaBasePath: String? = null,
  compact: Boolean = false,
  historyWidth: Int = 0,
  historyHeight: Int = 0,
  loadImage: suspend (String) -> GatewayLoadedImage?,
) {
  val reloadPath = if (isInboundMediaSource(artifactId)) inboundMediaBasePath else null
  var image by remember(artifactId) { mutableStateOf<ImageBitmap?>(null) }
  var loadedPath by remember(artifactId) { mutableStateOf<String?>(null) }
  var failed by remember(artifactId) { mutableStateOf(false) }
  var retryGeneration by rememberSaveable(artifactId) { mutableStateOf(0) }
  val decodeDispatcher = LocalChatImageDecodeDispatcher.current
  var imageWidth by rememberSaveable(artifactId, reloadPath) { mutableIntStateOf(0) }
  var imageHeight by rememberSaveable(artifactId, reloadPath) { mutableIntStateOf(0) }

  LaunchedEffect(artifactId, resolverReady, retryGeneration, decodeDispatcher, reloadPath) {
    if (image != null && (reloadPath == null || reloadPath == loadedPath)) return@LaunchedEffect
    image = null
    if (!resolverReady) {
      failed = true
      return@LaunchedEffect
    }
    failed = false
    val loaded = runCatching { loadImage(artifactId) }.getOrNull()
    // A path change cancels the previous load; its late result must not replace the new image.
    currentCoroutineContext().ensureActive()
    image =
      loaded?.let { value ->
        withContext(decodeDispatcher) { decodeImageBytes(value.bytes)?.asImageBitmap() }
      }
    image?.let {
      loadedPath = reloadPath
      imageWidth = it.width
      imageHeight = it.height
    }
    failed = image == null
  }

  when {
    image != null -> {
      ChatImagePreview(image = checkNotNull(image), description = label, stateKey = artifactId, compact = compact)
    }

    failed -> {
      Surface(
        onClick = { retryGeneration += 1 },
        shape = RoundedCornerShape(10.dp),
        border = BorderStroke(1.dp, ClawTheme.colors.border),
        color = ClawTheme.colors.surfaceRaised,
        modifier = Modifier.fillMaxWidth(),
      ) {
        ChatImageStatus(nativeString("Image unavailable · Tap to retry"))
      }
    }

    imageWidth == 0 && imageHeight == 0 && historyWidth > 0 && historyHeight > 0 -> {
      val loadingLabel = nativeString("Loading image…")
      Box(Modifier.chatImagePreviewSize(historyWidth, historyHeight, compact), contentAlignment = Alignment.Center) {
        CircularProgressIndicator(
          modifier = Modifier.size(18.dp).semantics { contentDescription = loadingLabel },
          strokeWidth = 2.dp,
          color = ClawTheme.colors.textMuted,
        )
      }
    }

    else -> {
      val size = if (imageWidth > 0 && imageHeight > 0) Modifier.chatImagePreviewSize(imageWidth, imageHeight, compact) else Modifier
      Box(size) {
        ChatImageStatus(nativeString("Loading image…"))
      }
    }
  }
}

@Composable
private fun ChatImageStatus(text: String) {
  Text(text, modifier = Modifier.padding(12.dp), style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
}

@Composable
private fun ChatImagePreview(
  image: ImageBitmap,
  description: String,
  stateKey: String,
  compact: Boolean,
) {
  val anchor = rememberChatReaderAnchor(stateKey)
  var previewVisible by rememberSaveable(stateKey) { mutableStateOf(false) }
  Surface(
    shape = RoundedCornerShape(10.dp),
    border = BorderStroke(1.dp, ClawTheme.colors.border),
    color = ClawTheme.colors.surfaceRaised,
    modifier =
      Modifier
        .chatImagePreviewSize(image.width, image.height, compact)
        .clickable(role = Role.Button, onClickLabel = nativeString("Open image preview")) { previewVisible = true },
  ) {
    Box {
      Image(
        bitmap = image,
        contentDescription = description,
        contentScale = ContentScale.Fit,
        modifier = Modifier.matchParentSize().then(anchor?.modifier ?: Modifier),
      )
    }
  }
  if (previewVisible) {
    ChatImageViewer(image = image, onDismiss = { previewVisible = false })
  }
}

private fun Modifier.chatImagePreviewSize(
  imageWidth: Int,
  imageHeight: Int,
  compact: Boolean,
): Modifier =
  widthIn(min = 48.dp, max = if (compact) 136.dp else 360.dp)
    .heightIn(min = 48.dp, max = if (compact) 144.dp else 320.dp)
    .layout { measurable, constraints ->
      val scale = minOf(constraints.maxWidth.toFloat() / imageWidth, constraints.maxHeight.toFloat() / imageHeight)
      val width = (imageWidth * scale).roundToInt().coerceIn(constraints.minWidth, constraints.maxWidth)
      val height = (imageHeight * scale).roundToInt().coerceIn(constraints.minHeight, constraints.maxHeight)
      val placeable = measurable.measure(constraints.copy(minWidth = width, maxWidth = width, minHeight = height, maxHeight = height))
      layout(width, height) { placeable.placeRelative(0, 0) }
    }

/** Shared code block renderer used by chat Markdown. */
@Composable
fun ChatCodeBlock(
  code: String,
  language: String?,
  isComplete: Boolean = true,
  readerState: @Composable () -> LazyListState = { rememberLazyListState() },
) {
  val display = code.trimEnd()
  // A custom accent may be too light for keywords on the code surface.
  val tokenColors =
    CodeTokenColors(
      keyword = ClawTheme.colors.codeText,
      string = ClawTheme.colors.success,
      comment = ClawTheme.colors.textMuted,
      number = ClawTheme.colors.danger,
    )
  // Keyed on content: streaming re-renders of unchanged blocks reuse the tokenized result,
  // and still-open fences stay plain until the closing fence arrives.
  val highlighted =
    remember(display, language, isComplete, tokenColors) {
      if (isComplete) buildHighlightedCode(display, language, tokenColors) else AnnotatedString(display)
    }
  val ranges = remember(display) { chatTextLayoutRanges(display, maxLines = 256) }
  Surface(
    shape = RoundedCornerShape(8.dp),
    color = ClawTheme.colors.codeBg,
    border = BorderStroke(1.dp, ClawTheme.colors.codeBorder),
    modifier = Modifier.fillMaxWidth(),
  ) {
    Column(modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
      if (!language.isNullOrBlank()) {
        Text(
          text = language.uppercase(Locale.US),
          style = ClawTheme.type.captionSmall,
          color = ClawTheme.colors.textMuted,
        )
      }
      if (ranges.size == 1) {
        SelectableCode {
          ChatCodeText(highlighted, rememberChatReaderAnchor())
        }
      } else {
        val scroll = readerState()
        val action = key(display) { rememberChatReaderAction() }
        val requester = remember { BringIntoViewRequester() }
        val viewportAnchor = rememberChatReaderAnchor(display)
        val context = LocalContext.current
        LaunchedEffect(scroll, action) {
          scroll.interactionSource.interactions.collect { interaction ->
            if (interaction is DragInteraction.Start) action.pause()
          }
        }
        Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
          TextButton(onClick = {
            action.launch {
              scroll.scrollToItem(0)
              val size = scroll.layoutInfo.viewportSize
              requester.bringIntoView(Rect(0f, 0f, size.width.toFloat(), action.viewportHeight(size.height).toFloat()))
            }
          }) { Text(nativeString("Start of code")) }
          TextButton(onClick = {
            action.launch {
              scroll.scrollToItem(ranges.size)
              val layout = scroll.layoutInfo
              // The measured terminal item follows the text. An oversized request can
              // satisfy a short scroll parent while leaving the last line clipped.
              val terminal = layout.visibleItemsInfo.first { it.index == ranges.size }
              val top = terminal.offset.toFloat()
              requester.bringIntoView(Rect(0f, top, layout.viewportSize.width.toFloat(), top + terminal.size))
            }
          }) { Text(nativeString("End of code")) }
        }
        TextButton(onClick = { copyChatText(context, code) }) { Text(nativeString("Copy code")) }
        // Quoted Markdown asks for intrinsic height; the fixed viewport answers that
        // without forwarding an unsupported intrinsic query into the lazy layout.
        LazyColumn(
          state = scroll,
          modifier =
            Modifier
              .fillMaxWidth()
              .height(400.dp)
              .bringIntoViewRequester(requester)
              .then(viewportAnchor?.modifier ?: Modifier),
        ) {
          items(ranges.size) { index ->
            val range = ranges[index]
            val end = range.last + 1
            // A forced character boundary can fall immediately before a line break.
            // The new layout already starts a line; account for that one separator only.
            val visibleStart =
              when {
                index > 0 && display[range.first - 1] != '\n' && display.startsWith("\r\n", range.first) -> range.first + 2
                index > 0 && display[range.first - 1] != '\n' && display[range.first] == '\n' -> range.first + 1
                else -> range.first
              }
            // The next layout starts the next line. Do not render the boundary line
            // break twice; source ranges and full-message actions still retain it.
            val visibleEnd =
              if (end < display.length && display[end - 1] == '\n') {
                if (end > range.first + 1 && display[end - 2] == '\r') end - 2 else end - 1
              } else {
                end
              }
            // Selection cannot span recycled layouts. Copy code retains the full
            // source even in workspace previews, which have no message-action menu.
            // A separator-only range before an over-budget grapheme is already
            // represented by its neighbors; an empty Text would add a blank line.
            if (visibleStart <= visibleEnd) {
              SelectableCode {
                ChatCodeText(highlighted.subSequence(visibleStart, visibleEnd))
              }
            }
          }
          // A terminal anchor lets End reveal the bottom of even a tall final layout.
          item { Spacer(Modifier.height(1.dp)) }
        }
      }
    }
  }
}

@Composable
private fun SelectableCode(content: @Composable () -> Unit) {
  SelectionContainer(
    modifier = Modifier.pointerInput(Unit) { awaitEachGesture { awaitFirstDown(requireUnconsumed = false).consume() } },
    content = content,
  )
}

@Composable
private fun ChatCodeText(
  text: AnnotatedString,
  anchor: ChatReaderAnchor? = null,
) {
  Text(
    text = text,
    fontFamily = FontFamily.Monospace,
    // Every layout is part of the same code block; trimming each fragment's first
    // and last line would change spacing at otherwise invisible boundaries.
    style = ClawTheme.type.body.copy(lineHeightStyle = LineHeightStyle(LineHeightStyle.Alignment.Proportional, LineHeightStyle.Trim.None)),
    color = ClawTheme.colors.codeText,
    modifier = anchor?.modifier ?: Modifier,
    onTextLayout = anchor?.onTextLayout ?: {},
  )
}
