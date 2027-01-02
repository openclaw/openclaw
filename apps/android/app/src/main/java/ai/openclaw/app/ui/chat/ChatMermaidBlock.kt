package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawSpinner
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.Image
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.wrapContentHeight
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import org.commonmark.node.FencedCodeBlock
import org.json.JSONObject

internal fun isChatMermaidFence(
  block: FencedCodeBlock,
  isStreaming: Boolean,
): Boolean =
  block.info
    .orEmpty()
    .trim()
    .takeWhile { !it.isWhitespace() }
    .equals("mermaid", ignoreCase = true) &&
    (!isStreaming || block.closingFenceLength != null)

internal data class ChatMermaidTheme(
  val background: String,
  val foreground: String,
  val muted: String,
  val border: String,
  val accent: String,
  val darkMode: Boolean,
) {
  fun payload(): JSONObject =
    JSONObject()
      .put("background", background)
      .put("foreground", foreground)
      .put("muted", muted)
      .put("border", border)
      .put("accent", accent)
      .put("fontFamily", "sans-serif")
      .put("darkMode", darkMode)
}

internal data class ChatMermaidRequest(
  override val source: String,
  override val widthPx: Int,
  override val density: Float,
  val theme: ChatMermaidTheme,
) : ChatRichBlockRequest {
  override val kind get() = ChatRichBlockKind.Mermaid

  override fun payload(id: String): JSONObject =
    JSONObject()
      .put("id", id)
      .put("source", source)
      .put("widthCssPx", widthPx / density)
      .put("theme", theme.payload())
}

/** A drawn diagram, or null while it renders. The drawing paints its own [background]. */
@Composable
internal fun rememberChatDiagram(
  source: String,
  widthPx: Int,
  background: Color,
  attempt: Int = 0,
): ChatRichBlockResult<ChatRichBlockImage>? {
  val colors = ClawTheme.colors
  val density = LocalDensity.current.density
  val request =
    remember(source, widthPx, density, background, colors) {
      val theme =
        ChatMermaidTheme(
          background = chatRenderCssColor(background.toArgb()),
          foreground = chatRenderCssColor(colors.text.toArgb()),
          muted = chatRenderCssColor(colors.textMuted.toArgb()),
          border =
            chatRenderCssColor(
              colors.text
                .copy(alpha = 0.15f)
                .compositeOver(background)
                .toArgb(),
            ),
          accent = chatRenderCssColor(colors.accent.toArgb()),
          darkMode = background.luminance() < 0.5f,
        )
      ChatMermaidRequest(source, widthPx, density, theme)
    }
  return rememberChatRichBlockRender(request, attempt)
}

/** A diagram in a reply. It opens in a reader that also holds its source. */
@Composable
internal fun ChatMermaidBlock(source: String) {
  val readers = rememberChatReaders()
  var attempt by remember(source) { mutableIntStateOf(0) }
  BoxWithConstraints(Modifier.widthIn(max = 540.dp).fillMaxWidth()) {
    val widthPx = with(LocalDensity.current) { (maxWidth - 24.dp).roundToPx().coerceAtLeast(1) }
    val result = rememberChatDiagram(source, widthPx, ClawTheme.colors.block, attempt)
    val open = { readers.open { onDismiss -> ChatCodeReader(source, "mermaid", readers.quote, onDismiss) } }
    when (result) {
      null -> {
        ChatBlock {
          Box(Modifier.fillMaxWidth().heightIn(min = 96.dp), contentAlignment = Alignment.Center) { ClawSpinner(nativeString("Rendering diagram…")) }
        }
      }

      is ChatRichBlockResult.Success -> {
        val anchor = rememberChatReaderAnchor(source)
        ChatBlock(Modifier.clickable(role = Role.Button, onClickLabel = nativeString("Show full diagram"), onClick = open)) {
          FadedPreview(maxHeight = 190.dp) {
            Image(
              bitmap = result.value.bitmap.asImageBitmap(),
              contentDescription = nativeString("Mermaid diagram"),
              contentScale = ContentScale.FillWidth,
              modifier =
                Modifier
                  .fillMaxWidth()
                  .wrapContentHeight(Alignment.Top, unbounded = true)
                  .padding(start = 12.dp, top = 16.dp, end = 12.dp)
                  .then(anchor?.modifier ?: Modifier),
            )
          }
          ChatMoreButton(nativeString("Show full diagram"), Modifier.fillMaxWidth(), onClick = open)
        }
      }

      ChatRichBlockResult.Failure, ChatRichBlockResult.TransientFailure -> {
        // The source stays readable. Trying again only helps when the diagram itself was not the problem.
        Column(verticalArrangement = Arrangement.spacedBy(9.dp)) {
          ClawStatusStrip(
            text = nativeString("Couldn’t draw this diagram"),
            icon = ImageVector.vectorResource(R.drawable.ic_symbol_broken_image),
            inline = true,
            actionLabel = nativeString("Retry").takeIf { result == ChatRichBlockResult.TransientFailure },
            onAction = { attempt += 1 },
          )
          ChatCodeBlock(source, language = "mermaid", renders = false)
        }
      }
    }
  }
}
