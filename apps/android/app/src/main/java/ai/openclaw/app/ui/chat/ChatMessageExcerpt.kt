package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.chat.imageLoadKey
import ai.openclaw.app.gateway.GatewayLoadedImage
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.withContext

/** Shows which message a sheet is about: its author, two lines of it, and its photo. */
@Composable
internal fun ChatMessageExcerpt(
  author: String,
  text: String,
  photo: (@Composable () -> Unit)? = null,
) {
  val excerpt = remember(text) { text.replace(Regex("\\s+"), " ").trim() }
  val style = ClawTheme.type.label.copy(fontWeight = FontWeight.Medium, lineHeight = 21.sp)
  Row(
    modifier = Modifier.fillMaxWidth().padding(start = 16.dp, top = 8.dp, end = 16.dp, bottom = 14.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(12.dp),
  ) {
    photo?.let { Box(Modifier.size(36.dp).clip(RoundedCornerShape(9.dp))) { it() } }
    Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
      if (author.isNotEmpty()) Text(author, style = style.copy(fontWeight = FontWeight.Bold, lineHeight = 20.3.sp), color = ClawTheme.colors.textMuted)
      if (excerpt.isNotEmpty()) Text(excerpt, style = style, color = ClawTheme.colors.textMuted, maxLines = 2, overflow = TextOverflow.Ellipsis)
    }
  }
}

/** The message's first photo, cropped to fill an excerpt. */
@Composable
internal fun ChatExcerptPhoto(
  part: ChatMessageContent,
  loadImage: suspend (String) -> GatewayLoadedImage?,
) {
  val inline = part.base64?.takeIf { it.isNotBlank() }
  val image = if (inline != null) rememberBase64ImageState(inline).image else rememberManagedPhoto(part.imageLoadKey(), loadImage)
  image?.let { Image(it, contentDescription = null, modifier = Modifier.fillMaxSize(), contentScale = ContentScale.Crop) }
}

@Composable
private fun rememberManagedPhoto(
  key: String?,
  loadImage: suspend (String) -> GatewayLoadedImage?,
): ImageBitmap? {
  val dispatcher = LocalChatImageDecodeDispatcher.current
  val image by produceState<ImageBitmap?>(null, key) {
    val loaded = key?.let { runCatching { loadImage(it) }.getOrNull() } ?: return@produceState
    value = withContext(dispatcher) { decodeImageBytes(loaded.bytes)?.asImageBitmap() }
  }
  return image
}
