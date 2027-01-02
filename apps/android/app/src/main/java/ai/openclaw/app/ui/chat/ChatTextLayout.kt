package ai.openclaw.app.ui.chat

import android.icu.text.BreakIterator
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
    chunks.add(buffer.toString())
    buffer.setLength(0)
    linesInChunk = 0
  }

  while (lineStart <= text.length) {
    val newline = text.indexOf('\n', lineStart)
    val lineEnd = if (newline < 0) text.length else newline
    val rawLine = text.substring(lineStart, lineEnd)
    if (rawLine.length > READABLE_TEXT_CHUNK_MAX_CHARS) {
      flush()
      for (range in chatTextLayoutRanges(rawLine, READABLE_TEXT_CHUNK_MAX_CHARS)) {
        chunks.add(rawLine.substring(range))
      }
    } else {
      val separatorLen = if (linesInChunk == 0) 0 else 1
      if (linesInChunk > 0 && (linesInChunk >= READABLE_TEXT_CHUNK_LINES || buffer.length + separatorLen + rawLine.length > READABLE_TEXT_CHUNK_MAX_CHARS)) {
        flush()
      }
      if (linesInChunk > 0) buffer.append('\n')
      buffer.append(rawLine)
      linesInChunk += 1
    }
    if (newline < 0) break
    lineStart = newline + 1
  }
  flush()
  return chunks
}
