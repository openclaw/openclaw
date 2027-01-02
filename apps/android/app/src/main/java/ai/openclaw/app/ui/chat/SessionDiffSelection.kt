package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.SessionDiffLine
import ai.openclaw.app.chat.SessionDiffLineKind

/** A reference names one side of one hunk, never omitted source or mixed coordinates. */
internal data class SessionDiffSelection(
  val view: SessionDiffFileView,
  val anchor: Int,
  val extent: Int,
  val bounds: IntRange,
  val before: Boolean,
) {
  private fun number(line: SessionDiffLine) = if (before) line.oldLine else line.newLine

  private val path: String
    get() = if (before) view.file.oldPath ?: view.file.path else view.file.path

  fun contains(index: Int): Boolean = index in minOf(anchor, extent)..maxOf(anchor, extent) && number(view.lines[index]) != null

  /** Moves the end of the range. A line on the other side or in another hunk starts a new range instead. */
  fun select(index: Int): SessionDiffSelection? = if (index in bounds && number(view.lines[index]) != null) copy(extent = index) else start(view, index)

  private val lines: List<SessionDiffLine>
    get() = view.lines.slice(minOf(anchor, extent)..maxOf(anchor, extent)).filter { number(it) != null }

  val firstLine: Int
    get() = checkNotNull(number(lines.first()))

  val lastLine: Int
    get() = checkNotNull(number(lines.last()))

  /** [source] tells the agent which version these lines come from. */
  fun chatReference(source: String): String {
    val side = if (before) "Before" else "After"
    val code = text
    // A selected Markdown fence must not close the surrounding code block.
    val fence = "`".repeat(maxOf(3, (Regex("`+").findAll(code).maxOfOrNull { it.value.length } ?: 0) + 1))
    val language =
      path
        .substringAfterLast('/')
        .substringAfterLast('.', "")
        .lowercase()
        .takeIf { it.matches(Regex("[a-z0-9]+")) }
        .orEmpty()
    return "$path:$firstLine-$lastLine ($side | $source)\n$fence$language\n$code\n$fence"
  }

  val text: String
    get() = lines.joinToString("\n") { it.text }

  companion object {
    fun start(
      view: SessionDiffFileView,
      index: Int,
    ): SessionDiffSelection? {
      val line = view.lines[index]
      if (line.oldLine == null && line.newLine == null) return null
      val first = (index downTo 0).firstOrNull { view.lines[it].kind == SessionDiffLineKind.Hunk }?.plus(1) ?: 0
      val last =
        (index + 1 until view.lines.size)
          .firstOrNull { view.lines[it].kind == SessionDiffLineKind.Hunk }
          ?.minus(1) ?: view.lines.lastIndex
      return SessionDiffSelection(view, index, index, first..last, line.kind == SessionDiffLineKind.Deletion)
    }
  }
}
