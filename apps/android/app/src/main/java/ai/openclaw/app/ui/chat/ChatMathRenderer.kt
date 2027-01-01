package ai.openclaw.app.ui.chat

import androidx.compose.foundation.Image
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.sp
import org.json.JSONObject

private const val MATH_WIDTH_BUCKET_PX = 64

internal data class ChatMathRenderRequest(
  override val source: String,
  override val widthPx: Int,
  val textColor: Int,
  val fontSizePx: Float,
  override val density: Float,
) : ChatRichBlockRequest {
  override val kind get() = ChatRichBlockKind.Math

  override fun payload(id: String): JSONObject =
    JSONObject()
      .put("id", id)
      .put("latex", source)
      .put("widthCssPx", widthPx / density)
      .put("fontSizeCssPx", fontSizePx / density)
      .put("color", chatRenderCssColor(textColor))

  companion object {
    fun create(
      latex: String,
      widthPx: Int,
      textColor: Int,
      fontSizePx: Float,
      density: Float,
    ): ChatMathRenderRequest {
      val boundedWidth = widthPx.coerceAtLeast(1)
      val widthBucket = ((boundedWidth / MATH_WIDTH_BUCKET_PX) * MATH_WIDTH_BUCKET_PX).coerceAtLeast(MATH_WIDTH_BUCKET_PX)
      return ChatMathRenderRequest(
        source = latex,
        widthPx = widthBucket,
        textColor = textColor,
        fontSizePx = fontSizePx,
        density = density,
      )
    }
  }
}

@Composable
internal fun ChatMathBlock(
  latex: String,
  textColor: Color,
) {
  val density = LocalDensity.current
  BoxWithConstraints(modifier = Modifier.fillMaxWidth()) {
    val widthPx = with(density) { maxWidth.roundToPx() }
    val fontSizePx = with(density) { 16.sp.toPx() }
    val densityScale = density.density
    val request =
      remember(latex, widthPx, textColor, fontSizePx, densityScale) {
        ChatMathRenderRequest.create(
          latex = latex,
          widthPx = widthPx,
          textColor = textColor.toArgb(),
          fontSizePx = fontSizePx,
          density = densityScale,
        )
      }
    val result = rememberChatRichBlockRender(request)
    val rendered = (result as? ChatRichBlockResult.Success)?.value?.bitmap
    if (rendered == null) {
      ChatCodeBlock(code = latex, language = null)
    } else {
      val scroll = rememberScrollState()
      val anchor = rememberChatReaderAnchor(request)
      // Formulas read left to right in every language, so a long one starts at its first term.
      CompositionLocalProvider(LocalLayoutDirection provides LayoutDirection.Ltr) {
        Box(
          modifier =
            Modifier
              .fillMaxWidth()
              .fadeHiddenEdges(scroll)
              .horizontalScroll(scroll),
          contentAlignment = Alignment.Center,
        ) {
          Image(
            bitmap = rendered.asImageBitmap(),
            contentDescription = latex,
            modifier =
              Modifier
                .width(with(density) { rendered.width.toDp() })
                .height(with(density) { rendered.height.toDp() })
                .then(anchor?.modifier ?: Modifier),
          )
        }
      }
    }
  }
}
