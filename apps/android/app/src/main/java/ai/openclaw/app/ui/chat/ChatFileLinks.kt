package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.ui.design.ClawTheme
import android.content.Context
import androidx.compose.runtime.Composable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ColorFilter
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.rememberVectorPainter
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextGeometricTransform
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import java.net.URLDecoder
import java.util.Locale

private const val FILE_LABEL = "chat-file-label"

// Holds the icon and the name together, so a label that does not fit moves to the next line whole.
private const val NO_BREAK_SPACE = "\u00A0"

// The space is widened to hold the icon and the end margin. Letter spacing would shrink at the start of a line on Android 15.
private const val ICON_SPACE_SCALE = 9.3f
private const val END_SPACE_SCALE = 1.7f

private val filePath = Regex("""(?:~/|\.{1,2}/|/(?!/)|[A-Za-z]:/)?(?:[^/\\:?#\p{Cc}]+/)*[^/\\:?#\p{Cc}]+\.[A-Za-z0-9]{1,8}""")
private val rootedPath = Regex("""^(?:~/|\.{1,2}/|/|[A-Za-z]:/)""")
private val lineSuffix = Regex(""":\d{1,6}(?:[-:]\d{1,6})?$""")
private val domainName = Regex("""[\p{L}\p{M}\p{N}-]+(?:\.[\p{L}\p{M}\p{N}-]+)*\.(?:[\p{L}\p{M}]{2,}|[xX][nN]--[A-Za-z0-9-]+)""")
private val documentExtensions =
  (
    "astro bash c cc cfg cjs conf cpp cs css csv diff fish go h hpp htm html ini java js json jsonc jsx kt kts less lock log markdown md mdx mjs " +
      "patch plist proto py rb rs scss sh sql svelte svg swift toml ts tsx txt vue xml yaml yml zsh"
  ).split(' ').toSet()

/** Opens a file the conversation mentions. Null where files cannot be read, so links to them stay plain text. */
internal val LocalChatFileLinks = staticCompositionLocalOf<((path: String) -> Unit)?> { null }

/**
 * The file path an authored link points at, by the same rules as the web chat. A name on its own must have a
 * known extension and a first folder must not look like a domain, because either could be a web address.
 */
internal fun chatFileLinkPath(destination: String): String? {
  val decoded = runCatching { URLDecoder.decode(destination.replace("+", "%2B"), "UTF-8") }.getOrNull() ?: return null
  val path = decoded.trim().replace(lineSuffix, "")
  if (!filePath.matches(path)) return null
  return path.takeIf {
    when {
      rootedPath.containsMatchIn(path) -> true
      '/' in path -> !domainName.matches(path.substringBefore('/'))
      else -> path.substringAfterLast('.').lowercase(Locale.ROOT) in documentExtensions
    }
  }
}

internal fun AnnotatedString.Builder.appendChatFileLink(
  path: String,
  label: String,
  color: Color,
  onOpen: (String) -> Unit,
) {
  pushStringAnnotation(FILE_LABEL, "")
  withLink(LinkAnnotation.Clickable(FILE_LABEL, TextLinkStyles(SpanStyle(color = color, textDecoration = TextDecoration.None))) { onOpen(path) }) {
    withStyle(SpanStyle(fontSize = 14.sp, fontWeight = FontWeight.SemiBold)) {
      withStyle(SpanStyle(textGeometricTransform = TextGeometricTransform(scaleX = ICON_SPACE_SCALE))) { append(NO_BREAK_SPACE) }
      append(label.ifBlank { path.substringAfterLast('/') }.replace(" ", NO_BREAK_SPACE))
      withStyle(SpanStyle(textGeometricTransform = TextGeometricTransform(scaleX = END_SPACE_SCALE))) { append(NO_BREAK_SPACE) }
    }
  }
  pop()
}

internal fun AnnotatedString.hasChatFileLinks(): Boolean = hasStringAnnotations(FILE_LABEL, 0, length)

/** Draws the file icon and one rounded label behind each line of a file name. */
@Composable
internal fun Modifier.chatFileLinkLabels(
  text: AnnotatedString,
  color: Color,
  layout: () -> TextLayoutResult?,
): Modifier {
  val icon = rememberVectorPainter(ImageVector.vectorResource(R.drawable.ic_symbol_description))
  val fill = ClawTheme.colors.text.copy(alpha = 0.07f)
  return drawBehind {
    val result = layout()?.takeIf { it.layoutInput.text.text == text.text } ?: return@drawBehind
    val height = 24.sp.toPx()
    text.getStringAnnotations(FILE_LABEL, 0, text.length).forEach { label ->
      val first = result.getLineForOffset(label.start)
      val last = result.getLineForOffset(label.end - 1)
      for (line in first..last) {
        val start = if (line == first) result.getBoundingBox(label.start) else null
        val end = if (line == last) result.getBoundingBox(label.end - 1) else null
        val edges = listOf(start?.left ?: result.getLineLeft(line), start?.right, end?.left, end?.right ?: result.getLineRight(line)).filterNotNull()
        val center = (result.getLineTop(line) + result.getLineBottom(line)) / 2
        drawRoundRect(fill, Offset(edges.min(), center - height / 2), Size(edges.max() - edges.min(), height), CornerRadius(7.dp.toPx()))
        if (start != null) {
          val side = 16.sp.toPx()
          translate(start.right - side - 4.sp.toPx(), center - side / 2) { with(icon) { draw(Size(side, side), colorFilter = ColorFilter.tint(color)) } }
        }
      }
    }
  }
}

/** Reads a mentioned file in the same sheet as a received one. */
internal fun ChatReaders.openSessionFile(
  context: Context,
  export: ChatAttachmentExportUi,
  path: String,
) {
  val name = path.substringAfterLast('/')
  val mimeType = chatAttachmentMimeType(null, name)
  val attachment = ChatAttachmentDescriptor("session-file:$path", chatAttachmentFileName(name, mimeType, "attachment"), mimeType, ChatAttachmentSource.SessionFile(path))
  openChatFile(export, attachment, chatFileDetail(context, attachment, null), sizeBytes = null)
}
