package ai.openclaw.app.ui.chat

import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import java.util.Locale

/** Whether code breaks long lines or scrolls sideways. Copying always uses the original text. */
internal val LocalChatWrapCode = staticCompositionLocalOf { true }

internal val CODE_LINE_HEIGHT = 20.3.sp
private const val PREVIEW_LINES = 8
private const val PREVIEW_CHARS = 1_000

/** Code in a reply. A long block shows its first lines and opens in a reader. */
@Composable
fun ChatCodeBlock(
  code: String,
  language: String?,
  isComplete: Boolean = true,
  showHeader: Boolean = true,
  renders: Boolean = true,
) {
  val display = code.trimEnd()
  val lineCount = remember(display) { display.count { it == '\n' } + 1 }
  val short = lineCount <= PREVIEW_LINES && display.length <= PREVIEW_CHARS
  val shown =
    remember(display, short) {
      if (short) {
        display
      } else {
        display
          .lineSequence()
          .take(PREVIEW_LINES)
          .joinToString("\n")
          .take(PREVIEW_CHARS)
      }
    }
  val colors = codeTokenColors()
  // Still-open fences stay plain until the closing fence arrives.
  val highlighted = remember(shown, language, isComplete, colors) { if (isComplete) buildHighlightedCode(shown, language, colors) else AnnotatedString(shown) }
  val wrap = LocalChatWrapCode.current
  val sideways = rememberScrollState()
  val anchor = rememberChatReaderAnchor()
  val source =
    @Composable {
      Text(
        text = highlighted,
        modifier = (if (wrap) Modifier else Modifier.fadeHiddenEdges(sideways).horizontalScroll(sideways)).then(anchor?.modifier ?: Modifier),
        style = ClawTheme.type.mono.copy(lineHeight = CODE_LINE_HEIGHT),
        color = ClawTheme.colors.codeText,
        softWrap = wrap,
        onTextLayout = anchor?.onTextLayout ?: {},
      )
    }
  ChatBlock {
    if (showHeader) ChatBlockHeader(title = codeLanguageName(language), copyLabel = nativeString("Copy code"), copyText = code)
    LeftToRight {
      Box(Modifier.fillMaxWidth().padding(start = 16.dp, top = if (showHeader) 0.dp else 14.dp, end = 16.dp, bottom = if (short) 14.dp else 0.dp)) {
        if (short) SelectableCode(source) else FadedPreview(content = source)
      }
    }
    if (!short) {
      val readers = rememberChatReaders()
      val latestCode by rememberUpdatedState(code)
      val latestRenders by rememberUpdatedState(renders && isComplete)
      val label = if (lineCount > PREVIEW_LINES) nativeString("Show all \$count lines", lineCount) else nativeString("Show all code")
      ChatMoreButton(label, Modifier.fillMaxWidth()) { readers.open { onDismiss -> ChatCodeReader(latestCode, language, readers.quote, onDismiss, renders = latestRenders) } }
    }
  }
}

/** Code reads left to right in every language. */
@Composable
internal fun LeftToRight(content: @Composable () -> Unit) = CompositionLocalProvider(LocalLayoutDirection provides LayoutDirection.Ltr, content = content)

/** The first lines of something longer, fading into the action that opens the rest. */
@Composable
internal fun FadedPreview(
  maxHeight: Dp = with(LocalDensity.current) { (CODE_LINE_HEIGHT * PREVIEW_LINES).toDp() },
  content: @Composable () -> Unit,
) {
  Box(
    Modifier
      .heightIn(max = maxHeight)
      .clipToBounds()
      .graphicsLayer { compositingStrategy = CompositingStrategy.Offscreen }
      .drawWithContent {
        drawContent()
        drawRect(Brush.verticalGradient(listOf(Color.Black, Color.Transparent), startY = size.height - 52.dp.toPx(), endY = size.height), blendMode = BlendMode.DstIn)
      },
  ) {
    content()
  }
}

@Composable
internal fun codeTokenColors(): CodeTokenColors =
  // A custom accent may be too light for keywords on the code surface.
  CodeTokenColors(
    keyword = ClawTheme.colors.codeText,
    string = ClawTheme.colors.success,
    comment = ClawTheme.colors.textMuted,
    number = ClawTheme.colors.danger,
  )

@Composable
private fun SelectableCode(content: @Composable () -> Unit) {
  SelectionContainer(
    modifier = Modifier.pointerInput(Unit) { awaitEachGesture { awaitFirstDown(requireUnconsumed = false).consume() } },
    content = content,
  )
}

/** Names the language written on the fence the way people write it. */
internal fun codeLanguageName(hint: String?): String {
  val name = hint?.trim()?.takeWhile { !it.isWhitespace() }.orEmpty()
  return when (name.lowercase(Locale.US)) {
    "" -> nativeString("Code")
    "md" -> "Markdown"
    "js", "jsx", "javascript" -> "JavaScript"
    "ts", "tsx", "typescript" -> "TypeScript"
    "sh", "bash", "zsh", "shell" -> "Shell"
    "py" -> "Python"
    "kt", "kts" -> "Kotlin"
    "rb" -> "Ruby"
    "rs" -> "Rust"
    "cpp", "c++" -> "C++"
    "cs", "csharp" -> "C#"
    "yml" -> "YAML"
    "json", "jsonc", "yaml", "xml", "html", "css", "sql", "toml", "php" -> name.uppercase(Locale.US)
    else -> name.replaceFirstChar { it.titlecase(Locale.US) }
  }
}
