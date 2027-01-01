package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawEmptyState
import ai.openclaw.app.ui.design.ClawPill
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawReaderSheet
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawSpinner
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.selection.DisableSelection
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.toggleableState
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.coerceAtMost
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.max
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import java.util.Locale

/** Zero-based lines of the source, in reading order. */
internal data class ChatLineRange(
  val first: Int,
  val last: Int = first,
) {
  operator fun contains(line: Int): Boolean = line in first..last

  /** The second tap closes the range in either direction. A third starts over. */
  fun tap(line: Int): ChatLineRange = if (first == last && line != first) ChatLineRange(minOf(first, line), maxOf(first, line)) else ChatLineRange(line)

  fun textOf(code: String): String =
    code
      .split('\n')
      .subList(first, last + 1)
      .joinToString("\n") { it.removeSuffix("\r") }
}

/** What goes into the draft when lines are quoted: where they come from, the lines, and the comment. */
internal fun quoteCodeLines(
  language: String,
  lines: ChatLineRange,
  code: String,
  comment: String,
): String {
  val place = codeRangeTitle(lines)
  val quoted = lines.textOf(code).lineSequence().joinToString("\n") { "> $it" }
  return listOf("$language · $place", quoted, comment.trim()).filter(String::isNotEmpty).joinToString("\n")
}

private fun codeRangeTitle(lines: ChatLineRange): String {
  val first = lines.first + 1
  val last = lines.last + 1
  return if (first == last) nativeString("Line \$number", first) else nativeString("Lines \$first–\$last", first, last)
}

/** A drawn form of a source, offered beside the source itself. */
private class RenderedSource(
  val label: String,
  val sourceLabel: String,
  val content: @Composable (Modifier) -> Unit,
)

/** JSON opens as a tree and Mermaid as a diagram. Anything that cannot be drawn stays as source. */
@Composable
private fun rememberRenderedSource(
  code: String,
  language: String?,
): RenderedSource? {
  val hint = language?.trim()?.takeWhile { !it.isWhitespace() }?.lowercase(Locale.US)
  val json by produceState<JsonElement?>(null, code, hint) {
    if (hint == "json") value = withContext(Dispatchers.Default) { parseChatJson(code) }
  }
  val tree = json
  return when {
    tree != null -> RenderedSource(nativeString("Tree"), nativeString("Raw")) { modifier -> ChatJsonTree(tree, modifier) }
    hint == "mermaid" -> rememberDiagramSource(code)
    else -> null
  }
}

/** All of a code block with numbered lines. Lines picked by number can be copied or quoted in the draft. */
@Composable
internal fun ChatCodeReader(
  code: String,
  language: String?,
  onQuote: ((String) -> Unit)?,
  onDismiss: () -> Unit,
  renders: Boolean = true,
) {
  val context = LocalContext.current
  val rendered = if (renders) rememberRenderedSource(code, language) else null
  // Code opened while it was still arriving stays as code when it can be drawn.
  var showSource by remember { mutableStateOf(!renders) }
  val source = showSource || rendered == null
  val places = rememberSaveableStateHolder()
  val title = codeLanguageName(language)
  val wrapByDefault = LocalChatWrapCode.current
  var wrap by remember { mutableStateOf(wrapByDefault) }
  var selecting by remember { mutableStateOf(false) }
  var lines by remember { mutableStateOf<ChatLineRange?>(null) }
  var comment by remember { mutableStateOf("") }
  ClawReaderSheet(
    title = title,
    onDismissRequest = onDismiss,
    actions = {
      if (source) {
        ReaderToggle(R.drawable.ic_symbol_checklist, nativeString("Select lines"), selecting) {
          selecting = !selecting
          if (!selecting) lines = null
        }
        ReaderToggle(R.drawable.ic_symbol_wrap_text, nativeString("Wrap lines"), wrap) { wrap = !wrap }
      }
      ClawPlainIconButton(
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_content_copy),
        contentDescription = if (lines == null || !source) nativeString("Copy code") else nativeString("Copy selection"),
        onClick = { copyChatText(context, lines?.takeIf { source }?.textOf(code) ?: code) },
        iconSize = 20.dp,
      )
    },
    footer =
      lines?.takeIf { source }?.let { picked ->
        {
          PickedLines(
            title = codeRangeTitle(picked),
            comment = comment,
            onCommentChange = { comment = it },
            onClear = { lines = null },
            onQuote =
              onQuote?.let { quote ->
                {
                  quote(quoteCodeLines(title, picked, code, comment))
                  onDismiss()
                }
              },
          )
        }
      },
  ) {
    rendered?.let {
      Row(Modifier.padding(start = 20.dp, end = 20.dp, bottom = 8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        ClawPill(it.label, selected = !source, onClick = { showSource = false })
        ClawPill(it.sourceLabel, selected = source, onClick = { showSource = true })
      }
    }
    places.SaveableStateProvider(source) {
      if (showSource || rendered == null) {
        ChatCodeLines(
          code = code,
          language = language,
          wrap = wrap,
          picked = lines,
          onPick = if (selecting) ({ line -> lines = lines?.tap(line) ?: ChatLineRange(line) }) else null,
          modifier = Modifier.weight(1f).fillMaxWidth(),
          contentPadding = PaddingValues(start = 8.dp, end = 8.dp, bottom = 12.dp),
        )
      } else {
        rendered.content(Modifier.weight(1f).fillMaxWidth())
      }
    }
  }
}

/** The drawing is kept while the person switches to its source and back. */
@Composable
private fun rememberDiagramSource(code: String): RenderedSource {
  val background = ClawTheme.colors.surfaceRaised
  val widthPx =
    with(LocalDensity.current) {
      (
        LocalConfiguration.current.screenWidthDp.dp
          .coerceAtMost(640.dp) - 40.dp
      ).roundToPx()
    }
  var attempt by remember { mutableIntStateOf(0) }
  val result = rememberChatDiagram(code, widthPx, background, attempt)
  return RenderedSource(nativeString("Diagram"), nativeString("Source")) { modifier ->
    Box(modifier, contentAlignment = Alignment.Center) {
      when (result) {
        null -> {
          ClawSpinner(nativeString("Rendering diagram…"))
        }

        is ChatRichBlockResult.Success -> {
          result.value.svg?.let { ChatMermaidPreview(it, background) }
        }

        ChatRichBlockResult.Failure, ChatRichBlockResult.TransientFailure -> {
          ClawEmptyState(
            title = nativeString("Couldn’t draw this diagram"),
            icon = ImageVector.vectorResource(R.drawable.ic_symbol_broken_image),
            action = if (result == ChatRichBlockResult.TransientFailure) ({ ClawSecondaryButton(nativeString("Retry"), { attempt += 1 }) }) else null,
          )
        }
      }
    }
  }
}

/** A mode that stays on, drawn as a filled icon button. */
@Composable
internal fun ReaderToggle(
  icon: Int,
  label: String,
  on: Boolean,
  onClick: () -> Unit,
) {
  ClawPlainIconButton(
    icon = ImageVector.vectorResource(icon),
    contentDescription = label,
    onClick = onClick,
    modifier =
      Modifier
        .semantics { toggleableState = ToggleableState(on) }
        .background(if (on) ClawTheme.colors.text.copy(alpha = 0.08f) else ClawTheme.colors.surfaceRaised, CircleShape),
    iconSize = 20.dp,
  )
}

@Composable
private fun PickedLines(
  title: String,
  comment: String,
  onCommentChange: (String) -> Unit,
  onClear: () -> Unit,
  onQuote: (() -> Unit)?,
) {
  FlowRow(
    modifier = Modifier.fillMaxWidth().padding(start = 12.dp, top = 4.dp, end = 12.dp, bottom = 8.dp),
    horizontalArrangement = Arrangement.spacedBy(4.dp),
    verticalArrangement = Arrangement.spacedBy(4.dp),
    itemVerticalAlignment = Alignment.CenterVertically,
  ) {
    Row(verticalAlignment = Alignment.CenterVertically) {
      Text(title, Modifier.padding(start = 8.dp), style = ClawTheme.type.label.copy(fontWeight = FontWeight.Medium), color = ClawTheme.colors.textMuted)
      ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_close), nativeString("Clear selection"), onClear, iconSize = 20.dp)
    }
    onQuote?.let { quote ->
      Row(
        modifier =
          Modifier
            .weight(1f)
            .widthIn(min = 158.dp)
            .background(ClawTheme.colors.surface, RoundedCornerShape(ClawTheme.radii.editor))
            .padding(4.dp),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        BasicTextField(
          value = comment,
          onValueChange = onCommentChange,
          modifier = Modifier.weight(1f).heightIn(min = 48.dp, max = 118.dp),
          textStyle = ClawTheme.type.body.copy(color = ClawTheme.colors.text),
          cursorBrush = SolidColor(ClawTheme.colors.accent),
          decorationBox = { field ->
            Box(Modifier.padding(start = 14.dp, top = 10.dp, end = 8.dp, bottom = 10.dp), contentAlignment = Alignment.CenterStart) {
              if (comment.isEmpty()) Text(nativeString("Comment"), style = ClawTheme.type.body, color = ClawTheme.colors.textMuted, maxLines = 1)
              field()
            }
          },
        )
        ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_add_comment), nativeString("Add selection to chat"), quote)
      }
    }
  }
}

/** One visual row. Very long lines continue in rows without a number. */
private class CodeRow(
  val line: Int,
  val range: IntRange,
  val startsLine: Boolean,
)

private fun codeRows(text: String): List<CodeRow> {
  var start = 0
  return text.split('\n').flatMapIndexed { index, line ->
    val offset = start
    start += line.length + 1
    chatTextLayoutRanges(line.removeSuffix("\r")).mapIndexed { part, range -> CodeRow(index, range.first + offset..range.last + offset, startsLine = part == 0) }
  }
}

/** Numbered, highlighted source. Without [wrap] it scrolls sideways as one page. */
@Composable
internal fun ChatCodeLines(
  code: String,
  language: String?,
  wrap: Boolean,
  modifier: Modifier = Modifier,
  picked: ChatLineRange? = null,
  onPick: ((Int) -> Unit)? = null,
  contentPadding: PaddingValues = PaddingValues(),
) {
  val display = remember(code) { code.trimEnd() }
  val rows = remember(display) { codeRows(display) }
  val colors = codeTokenColors()
  val highlighted by produceState(AnnotatedString(display), display, language, colors) {
    value = withContext(Dispatchers.Default) { buildHighlightedCode(display, language, colors) }
  }
  val style = ClawTheme.type.mono.copy(fontWeight = FontWeight.Normal, lineHeight = CODE_LINE_HEIGHT)
  val numberWidth = if (onPick == null) 48.dp else 52.dp
  val sideways = rememberScrollState()
  LeftToRight {
    BoxWithConstraints(modifier) {
      val viewport = maxWidth
      val widest =
        if (wrap) {
          viewport
        } else {
          val measurer = rememberTextMeasurer()
          // Chinese, Japanese and Korean characters take about two columns each.
          val longest = remember(rows) { rows.maxByOrNull { row -> row.range.sumOf { if (display[it].code < 0x1100) 1L else 2L } }?.let { display.substring(it.range) }.orEmpty() }
          val textWidth = with(LocalDensity.current) { remember(longest, style) { measurer.measure(longest, style, softWrap = false).size.width }.toDp() }
          max(viewport, numberWidth + textWidth + 36.dp)
        }
      SelectionContainer(if (wrap) Modifier else Modifier.fadeHiddenEdges(sideways).horizontalScroll(sideways)) {
        LazyColumn(Modifier.width(widest).fillMaxHeight(), contentPadding = contentPadding) {
          items(rows.size) { index ->
            val row = rows[index]
            val chosen = picked != null && row.line in picked
            Row(
              modifier =
                Modifier
                  .fillMaxWidth()
                  .background(ClawTheme.colors.codeBg)
                  .padding(top = if (index == 0) 4.dp else 0.dp, bottom = if (index == rows.lastIndex) 12.dp else 0.dp)
                  .clip(RoundedCornerShape(8.dp))
                  .background(if (chosen) ClawTheme.colors.accentSoft else ClawTheme.colors.codeBg),
              verticalAlignment = if (onPick == null) Alignment.Top else Alignment.CenterVertically,
            ) {
              DisableSelection { LineNumber(row, chosen, onPick, Modifier.width(numberWidth).align(Alignment.Top)) }
              val end = (row.range.last + 1).coerceAtMost(highlighted.length)
              Text(
                text = highlighted.subSequence(row.range.first.coerceAtMost(end), end),
                modifier = Modifier.weight(1f).padding(horizontal = 6.dp, vertical = 3.dp),
                style = style,
                color = ClawTheme.colors.codeText,
                softWrap = wrap,
              )
            }
          }
        }
      }
    }
  }
}

@Composable
private fun LineNumber(
  row: CodeRow,
  chosen: Boolean,
  onPick: ((Int) -> Unit)?,
  modifier: Modifier,
) {
  val number = (row.line + 1).toString()
  val label = nativeString("Select line \$number", number)
  Box(
    modifier =
      if (onPick == null || !row.startsLine) {
        modifier
      } else {
        modifier
          .heightIn(min = 52.dp)
          .clip(CircleShape)
          .clickable(role = Role.Button) { onPick(row.line) }
          .semantics {
            contentDescription = label
            selected = chosen
          }
      },
    contentAlignment = Alignment.Center,
  ) {
    Text(
      text = if (row.startsLine) number else "",
      modifier = Modifier.padding(vertical = 3.dp),
      style = ClawTheme.type.mono.copy(fontWeight = FontWeight.Normal, lineHeight = CODE_LINE_HEIGHT),
      color = ClawTheme.colors.textMuted,
      textAlign = TextAlign.Center,
      maxLines = 1,
    )
  }
}
