package ai.openclaw.app.ui.chat

import android.content.ClipData
import android.icu.text.BreakIterator
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.text.selection.SelectionState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.ClipEntry
import androidx.compose.ui.platform.Clipboard
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.text.TextStyle
import java.util.Locale

// Bounding the viewport alone does not bound native text measurement allocations.
private const val CHAT_TEXT_LAYOUT_MAX_CHARS = 16_384
private const val READABLE_TEXT_CHUNK_LINES = 40
private const val READABLE_TEXT_CHUNK_MAX_CHARS = 4_096

internal fun chatTextLayoutRanges(
  text: String,
  maxChars: Int = CHAT_TEXT_LAYOUT_MAX_CHARS,
): List<IntRange> {
  val boundaries = BreakIterator.getCharacterInstance(Locale.ROOT).apply { setText(text) }
  return buildList {
    var start = 0
    do {
      var end = start + minOf(maxChars, text.length - start)
      if (end < text.length) {
        val boundary = boundaries.preceding(end + 1)
        if (boundary > start) {
          end = boundary
        } else if (text[end - 1].isHighSurrogate() && text[end].isLowSurrogate()) {
          // An over-budget grapheme must still respect the native allocation cap.
          end -= 1
        }
      }
      add(start until end)
      start = end
    } while (start < text.length)
  }
}

internal fun chatReadableTextChunks(text: String): List<String> {
  if (text.isEmpty()) return emptyList()
  val chunks = mutableListOf<String>()
  val buffer = StringBuilder()
  var linesInChunk = 0
  var lineStart = 0

  fun flush() {
    if (linesInChunk == 0) return
    if (buffer.isEmpty() && chunks.isNotEmpty()) {
      chunks[chunks.lastIndex] = chunks.last() + "\n"
    } else {
      chunks.add(buffer.toString())
    }
    buffer.setLength(0)
    linesInChunk = 0
  }

  while (lineStart <= text.length) {
    val newline = text.indexOf('\n', lineStart)
    val lineEnd = if (newline < 0) text.length else newline
    val lineLength = lineEnd - lineStart
    val separatorLen = if (linesInChunk == 0) 0 else 1
    val exceedsChunk =
      linesInChunk >= READABLE_TEXT_CHUNK_LINES ||
        buffer.length + separatorLen + lineLength > READABLE_TEXT_CHUNK_MAX_CHARS
    if (linesInChunk > 0 && buffer.isNotEmpty() && exceedsChunk) {
      flush()
    }
    if (linesInChunk > 0) buffer.append('\n')
    buffer.append(text, lineStart, lineEnd)
    linesInChunk += 1
    if (newline < 0) break
    lineStart = newline + 1
  }
  flush()
  return chunks
}

@Composable
internal fun ChatReadableTextBody(
  text: String,
  style: TextStyle,
  color: Color,
  modifier: Modifier = Modifier,
  contentModifier: Modifier = Modifier,
  contentPadding: PaddingValues = PaddingValues(),
  selectionState: SelectionState = remember(text) { SelectionState() },
) {
  val chunks = remember(text) { chatReadableTextChunks(text) }
  if (chunks.size <= 1) {
    SelectionContainer(selectionState, modifier.verticalScroll(rememberScrollState())) {
      Text(
        text = text,
        modifier = contentModifier.fillMaxWidth().padding(contentPadding),
        style = style,
        color = color,
      )
    }
    return
  }

  val baseClipboard = LocalClipboard.current
  val fullText by rememberUpdatedState(text)
  val fullDocumentClipboard =
    remember(baseClipboard, selectionState, chunks) {
      object : Clipboard by baseClipboard {
        override suspend fun setClipEntry(clipEntry: ClipEntry?) {
          val selectable = selectionState.getSelectableTexts()
          val allComposedSelected =
            selectable.isNotEmpty() &&
              selectable.size < chunks.size &&
              selectionState.selectedTexts == selectable
          val entry =
            if (clipEntry != null && allComposedSelected) {
              ClipEntry(ClipData.newPlainText(clipEntry.clipData.description.label, fullText))
            } else {
              clipEntry
            }
          baseClipboard.setClipEntry(entry)
        }
      }
    }

  CompositionLocalProvider(LocalClipboard provides fullDocumentClipboard) {
    SelectionContainer(selectionState, modifier.fillMaxSize()) {
      LazyColumn(
        modifier = contentModifier.fillMaxSize(),
        contentPadding = contentPadding,
      ) {
        itemsIndexed(chunks, key = { index, _ -> index }) { _, chunk ->
          Text(
            text = chunk,
            modifier = Modifier.fillMaxWidth(),
            style = style,
            color = color,
          )
        }
      }
    }
  }
}
