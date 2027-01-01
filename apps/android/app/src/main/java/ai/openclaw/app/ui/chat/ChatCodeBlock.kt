package ai.openclaw.app.ui.chat

import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.interaction.DragInteraction
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.style.LineHeightStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import java.util.Locale

/** Shared code block renderer used by chat Markdown. */
@Composable
fun ChatCodeBlock(
  code: String,
  language: String?,
  isComplete: Boolean = true,
  showHeader: Boolean = true,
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
  ChatBlock {
    if (showHeader) ChatBlockHeader(title = codeLanguageName(language), copyLabel = nativeString("Copy code"), copyText = code)
    Column(modifier = Modifier.padding(start = 16.dp, top = if (showHeader) 0.dp else 14.dp, end = 16.dp, bottom = 14.dp)) {
      if (ranges.size == 1) {
        SelectableCode {
          ChatCodeText(highlighted, rememberChatReaderAnchor())
        }
      } else {
        val scroll = readerState()
        val action = key(display) { rememberChatReaderAction() }
        val requester = remember { BringIntoViewRequester() }
        val viewportAnchor = rememberChatReaderAnchor(display)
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
    // Every layout is part of the same code block; trimming each fragment's first
    // and last line would change spacing at otherwise invisible boundaries.
    style = ClawTheme.type.mono.copy(lineHeight = 20.3.sp, lineHeightStyle = LineHeightStyle(LineHeightStyle.Alignment.Proportional, LineHeightStyle.Trim.None)),
    color = ClawTheme.colors.codeText,
    modifier = anchor?.modifier ?: Modifier,
    onTextLayout = anchor?.onTextLayout ?: {},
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
