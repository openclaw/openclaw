package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSheet
import ai.openclaw.app.ui.design.ClawSpinner
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.loadImageBitmap
import androidx.annotation.DrawableRes
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.FirstBaseline
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil3.size.Scale
import kotlinx.coroutines.flow.first
import java.util.Locale
import kotlin.math.roundToInt
import kotlin.math.roundToLong

// Photos carry fixed white over black in every theme, like the media viewer.
private val photoVeil = Color.Black.copy(alpha = 0.54f)

/** The files that leave with this message, in picked order, each with its own state and actions. */
@Composable
internal fun ChatDraftAttachments(
  attachments: List<PendingAttachment>,
  onRemove: (String) -> Unit,
  onRetry: (String) -> Unit,
  loadPreview: (suspend (String, Int) -> ImageBitmap?)? = null,
) {
  val scroll = rememberScrollState()
  var shown by remember { mutableIntStateOf(attachments.size) }
  LaunchedEffect(attachments.size) {
    // Follow a new file to the end; removing one keeps the reading position.
    if (attachments.size > shown) {
      val previous = scroll.maxValue
      snapshotFlow { scroll.maxValue }.first { it != previous || it == 0 }
      scroll.scrollTo(scroll.maxValue)
    }
    shown = attachments.size
  }
  val label = nativeString("Attachments: \$count", attachments.size)
  BoxWithConstraints(Modifier.fillMaxWidth()) {
    val available = maxWidth - 34.dp
    Row(
      Modifier
        .fillMaxWidth()
        .semantics { contentDescription = label }
        .horizontalScroll(scroll)
        .padding(start = 14.dp),
    ) {
      attachments.forEachIndexed { index, attachment ->
        key(attachment.id) {
          val peek = if (attachments.size > 1 && index != attachments.lastIndex) 48.dp else 0.dp
          DraftAttachment(attachment, maximumWidth = available - peek, minimumWidth = minOf(available, 158.dp), onRemove = { onRemove(attachment.id) }, onRetry = { onRetry(attachment.id) }, loadPreview = loadPreview)
        }
      }
    }
  }
}

@Composable
private fun DraftAttachment(
  attachment: PendingAttachment,
  maximumWidth: Dp,
  minimumWidth: Dp,
  onRemove: () -> Unit,
  onRetry: () -> Unit,
  loadPreview: (suspend (String, Int) -> ImageBitmap?)?,
) {
  val fontScale = LocalDensity.current.fontScale
  val height = maxOf(76.dp, 34.dp * fontScale + 14.dp)
  val name = attachment.displayName()
  // The remove target hangs over the corner, so the item reserves its overhang.
  Box {
    val tile = Modifier.padding(top = 20.dp, end = 20.dp).height(height)
    if (attachment.isVisual) {
      PhotoTile(attachment, name, onRetry, tile.width(height), loadPreview)
    } else {
      FileTile(attachment, name, onRetry, tile.width(IntrinsicSize.Max).widthIn(min = minimumWidth, max = maxOf(minimumWidth, minOf(maximumWidth, 218.dp * fontScale))))
    }
    Box(
      Modifier
        .align(Alignment.TopEnd)
        .size(ClawTheme.spacing.touchTarget)
        .clip(CircleShape)
        .clickable(role = Role.Button, onClick = onRemove),
      contentAlignment = Alignment.Center,
    ) {
      Box(
        Modifier.size(24.dp).background(ClawTheme.colors.surfaceRaised, CircleShape).border(1.dp, ClawTheme.colors.border, CircleShape),
        contentAlignment = Alignment.Center,
      ) {
        Icon(ImageVector.vectorResource(R.drawable.ic_symbol_close), nativeString("Remove \$name", name), Modifier.size(15.dp), tint = ClawTheme.colors.text)
      }
    }
  }
}

@Composable
private fun PhotoTile(
  attachment: PendingAttachment,
  name: String,
  onRetry: () -> Unit,
  modifier: Modifier,
  loadPreview: (suspend (String, Int) -> ImageBitmap?)? = null,
) {
  val ready = attachment.preparation == AttachmentPreparation.Ready
  val failed = attachment.preparation == AttachmentPreparation.Failed
  val video = attachment.mimeType.startsWith("video/", ignoreCase = true)
  val base64State = if (ready && !video && attachment.base64.isNotEmpty()) rememberBase64ImageState(attachment.base64, Base64ImageSource.Composer) else null
  val image =
    when {
      !ready -> null
      video -> remember(attachment.videoThumbnailBase64) { attachment.videoThumbnailBase64?.let(::decodeBase64Bitmap)?.asImageBitmap() }
      else -> base64State?.image
    }
  val context = LocalContext.current
  val previewPixels = with(LocalDensity.current) { 152.dp.roundToPx() }
  val waitingUri = attachment.previewUri.takeIf { image == null }
  var retainedPreview by remember(attachment.id) { mutableStateOf<ImageBitmap?>(null) }
  val preview by produceState<ImageBitmap?>(retainedPreview, attachment.id, waitingUri) {
    if (waitingUri != null) {
      val loaded = loadPreview?.invoke(waitingUri, previewPixels) ?: loadImageBitmap(context, waitingUri, previewPixels, Scale.FILL)
      loaded?.let {
        retainedPreview = it
        value = it
      }
    }
  }
  val waiting = preview ?: retainedPreview
  var viewing by remember { mutableStateOf(false) }
  var details by remember { mutableStateOf(false) }
  val description =
    when {
      failed -> nativeString("Retry \$name. Could not prepare this file", name)
      !ready -> nativeString("Preparing \$name", name)
      else -> nativeString("View \$name", name)
    }
  Box(
    modifier
      .clip(RoundedCornerShape(ClawTheme.radii.card))
      .background(ClawTheme.colors.surfacePressed)
      .semantics { contentDescription = description }
      .clickable(enabled = ready || failed, role = Role.Button) {
        when {
          failed -> onRetry()
          image != null && !video -> viewing = true
          else -> details = true
        }
      },
    contentAlignment = Alignment.Center,
  ) {
    val showFallbackIcon = ready && (video || attachment.base64.isEmpty() || base64State?.failed == true)
    if (image != null) {
      Image(image, contentDescription = null, modifier = Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
    } else if (waiting != null && !showFallbackIcon) {
      Image(waiting, contentDescription = null, modifier = Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
    } else if (showFallbackIcon) {
      Icon(
        ImageVector.vectorResource(if (video) R.drawable.ic_symbol_videocam else R.drawable.ic_symbol_photo),
        contentDescription = null,
        modifier = Modifier.size(26.dp),
        tint = ClawTheme.colors.textMuted,
      )
    }
    if (!ready) PhotoVeil(failed)
    if (ready && video && image != null) {
      Icon(ImageVector.vectorResource(R.drawable.ic_symbol_play_arrow), contentDescription = null, tint = Color.White)
    }
  }
  if (viewing && image != null) ChatImageViewer(image, onDismiss = { viewing = false })
  if (details) AttachmentDetails(attachment, name, onDismiss = { details = false })
}

@Composable
private fun BoxScope.PhotoVeil(failed: Boolean) {
  Column(
    Modifier.matchParentSize().background(photoVeil),
    horizontalAlignment = Alignment.CenterHorizontally,
    verticalArrangement = Arrangement.Center,
  ) {
    if (failed) {
      Icon(ImageVector.vectorResource(R.drawable.ic_symbol_refresh), contentDescription = null, modifier = Modifier.size(23.dp), tint = Color.White)
      Text(
        nativeString("Retry"),
        modifier = Modifier.clearAndSetSemantics {}.tightLine(ClawTheme.type.captionSmall.fontSize, baseline = 11.sp),
        style = ClawTheme.type.captionSmall.copy(fontWeight = FontWeight.Bold),
        color = Color.White,
      )
    } else {
      ClawSpinner(contentDescription = null, color = Color.White)
    }
  }
}

@Composable
private fun FileTile(
  attachment: PendingAttachment,
  name: String,
  onRetry: () -> Unit,
  modifier: Modifier,
) {
  val preparing = attachment.preparation == AttachmentPreparation.Preparing
  val failed = attachment.preparation == AttachmentPreparation.Failed
  val detail = attachment.detail()
  var details by remember { mutableStateOf(false) }
  val description =
    when {
      failed -> nativeString("Retry \$name. Could not prepare this file", name)
      preparing -> nativeString("Preparing \$name", name)
      else -> listOf(name, detail).filter(String::isNotEmpty).joinToString(", ")
    }
  Row(
    modifier
      .clip(RoundedCornerShape(ClawTheme.radii.card))
      .background(ClawTheme.colors.surfacePressed)
      .semantics { contentDescription = description }
      .clickable(enabled = !preparing, role = Role.Button) { if (failed) onRetry() else details = true }
      .padding(start = 2.dp, end = 28.dp),
    horizontalArrangement = Arrangement.spacedBy(4.dp),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    Box(Modifier.width(44.dp), contentAlignment = Alignment.Center) {
      when {
        preparing -> ClawSpinner(contentDescription = null)
        failed -> Icon(ImageVector.vectorResource(R.drawable.ic_symbol_refresh), contentDescription = null, modifier = Modifier.size(23.dp), tint = ClawTheme.colors.danger)
        else -> Icon(ImageVector.vectorResource(attachment.symbol), contentDescription = null, modifier = Modifier.size(26.dp), tint = ClawTheme.colors.textMuted)
      }
    }
    Column(Modifier.weight(1f, fill = false), verticalArrangement = Arrangement.spacedBy(2.dp)) {
      // The end of the name tells versions and formats apart, so only the middle gives way.
      val split = name.lastIndexOf('.').let { dot -> if (dot > 0) maxOf(1, dot - 3) else name.length }
      val style = ClawTheme.type.label
      Row(Modifier.tightLine(style.fontSize)) {
        Text(name.take(split), Modifier.weight(1f, fill = false), style = style, color = ClawTheme.colors.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
        if (split < name.length) Text(name.drop(split), style = style, color = ClawTheme.colors.text, maxLines = 1, softWrap = false)
      }
      Text(
        text = if (failed) nativeString("Retry") else detail,
        modifier = Modifier.tightLine(ClawTheme.type.captionSmall.fontSize, baseline = 11.sp),
        style = ClawTheme.type.captionSmall.copy(fontWeight = if (failed) FontWeight.Bold else FontWeight.Medium),
        color = if (failed) ClawTheme.colors.danger else ClawTheme.colors.textMuted,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
      )
    }
  }
  if (details) AttachmentDetails(attachment, name, onDismiss = { details = false })
}

private fun Modifier.tightLine(
  fontSize: TextUnit,
  baseline: TextUnit = fontSize,
): Modifier =
  layout { measurable, constraints ->
    val text = measurable.measure(constraints)
    layout(text.width, (fontSize.toPx() * 1.24f).roundToInt()) { text.place(0, baseline.roundToPx() - text[FirstBaseline]) }
  }

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun AttachmentDetails(
  attachment: PendingAttachment,
  name: String,
  onDismiss: () -> Unit,
) {
  ClawSheet(title = nativeString("File details"), onDismissRequest = onDismiss) {
    ClawRow(name, detail = attachment.detail(), icon = ImageVector.vectorResource(attachment.symbol), horizontalPadding = 16.dp)
  }
}

/** How many files leave with the message, on the Add button once there is more than one. */
@Composable
internal fun BoxScope.ChatAttachmentTotal(count: Int) {
  Text(
    text = count.toString(),
    modifier =
      Modifier
        .align(Alignment.TopEnd)
        .padding(top = 1.dp)
        .clearAndSetSemantics {}
        .background(ClawTheme.colors.text, CircleShape)
        .padding(horizontal = 5.5.dp, vertical = 1.dp),
    style = ClawTheme.type.captionSmall.copy(fontWeight = FontWeight.Bold),
    color = ClawTheme.colors.canvas,
  )
}

private val PendingAttachment.isVisual: Boolean
  get() = mimeType.startsWith("image/", ignoreCase = true) || mimeType.startsWith("video/", ignoreCase = true)

private val PendingAttachment.symbol: Int
  @DrawableRes get() =
    when {
      mimeType.startsWith("video/", ignoreCase = true) -> R.drawable.ic_symbol_videocam
      mimeType.startsWith("image/", ignoreCase = true) -> R.drawable.ic_symbol_photo
      mimeType.startsWith("audio/", ignoreCase = true) -> R.drawable.ic_symbol_graphic_eq
      mimeType.equals("application/pdf", ignoreCase = true) -> R.drawable.ic_symbol_picture_as_pdf
      mimeType.equals("text/plain", ignoreCase = true) -> R.drawable.ic_symbol_article
      else -> R.drawable.ic_symbol_description
    }

@Composable
private fun PendingAttachment.displayName(): String = if (durationMs != null) nativeString("Voice note") else fileName.ifBlank { nativeString("Attachment") }

private fun PendingAttachment.detail(): String {
  durationMs?.let { return formatVoiceNoteDuration(it) }
  val type = fileName.substringAfterLast('.', "").uppercase(Locale.ROOT)
  val bytes = if (base64.isEmpty()) declaredBytes else decodedBase64ByteCount(base64)
  return listOfNotNull(type.ifEmpty { null }, bytes?.let(::attachmentSizeText)).joinToString(" · ")
}

internal fun attachmentSizeText(bytes: Long): String =
  if (bytes < 1_000_000) {
    nativeString("\$size KB", maxOf(1, (bytes / 1_000.0).roundToLong()))
  } else {
    nativeString("\$size MB", String.format(Locale.getDefault(), "%.1f", bytes / 1_000_000.0))
  }
