package ai.openclaw.app.ui.chat

import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

internal data class ChatTableRow(
  val isHeader: Boolean,
  val cells: List<ChatTableCell>,
)

internal data class ChatTableCell(
  val text: AnnotatedString,
  val alignment: TextAlign?,
)

/** A table in a reply. It scrolls on its own and fades the side that hides more columns. */
@Composable
internal fun ChatMarkdownTable(
  rows: List<ChatTableRow>,
  textColor: Color,
) {
  val scroll = rememberScrollState()
  ChatBlock {
    ChatTableGrid(
      rows = rows,
      textColor = textColor,
      modifier =
        Modifier
          .padding(vertical = 6.dp)
          .fillMaxWidth()
          .fadeHiddenEdges(scroll)
          .horizontalScroll(scroll)
          .padding(start = 5.dp, end = 20.dp),
    )
  }
}

/** Columns are as wide as their content, up to a limit where long text wraps, and share any space left over. */
@Composable
internal fun ChatTableGrid(
  rows: List<ChatTableRow>,
  textColor: Color,
  modifier: Modifier = Modifier,
) {
  val columnCount = rows.maxOf { it.cells.size }.coerceAtLeast(1)
  val alignments = remember(rows) { List(columnCount) { column -> columnAlignment(rows, column) } }
  val line = ClawTheme.colors.border
  val style = ClawTheme.type.label.copy(fontWeight = FontWeight.Medium, lineHeight = 19.6.sp, fontFeatureSettings = "tnum")
  var rowEnds by remember { mutableStateOf(emptyList<Int>()) }

  Layout(
    content = {
      rows.forEach { row ->
        repeat(columnCount) { column ->
          val anchor = rememberChatReaderAnchor()
          Text(
            text = row.cells.getOrNull(column)?.text ?: AnnotatedString(""),
            textAlign = alignments[column],
            style = if (row.isHeader) style.copy(fontWeight = FontWeight.Bold) else style,
            color = textColor,
            onTextLayout = anchor?.onTextLayout ?: {},
            modifier = (anchor?.modifier ?: Modifier).padding(horizontal = 11.dp, vertical = 8.dp),
          )
        }
      }
    },
    modifier =
      modifier.drawBehind {
        rowEnds.forEach { end ->
          val y = end - 0.5.dp.toPx()
          drawLine(line, Offset(0f, y), Offset(size.width, y), strokeWidth = 1.dp.toPx())
        }
      },
  ) { cells, constraints ->
    val cellRows = cells.chunked(columnCount)
    val columnLimit = minOf(150.dp * fontScale, 176.dp).roundToPx()
    val contentWidths = List(columnCount) { column -> cellRows.maxOf { it[column].maxIntrinsicWidth(Constraints.Infinity) }.coerceAtMost(columnLimit) }
    val contentWidth = contentWidths.sum()
    val spare = (constraints.minWidth - contentWidth).coerceAtLeast(0)
    val widths = contentWidths.map { if (contentWidth == 0) it else it + spare * it / contentWidth }
    val placeables = cellRows.map { row -> row.mapIndexed { column, cell -> cell.measure(Constraints.fixedWidth(widths[column])) } }
    val rowLine = 1.dp.roundToPx()
    val ends = placeables.runningFold(0) { y, row -> y + row.maxOf { it.height } + rowLine }.drop(1)
    rowEnds = ends
    layout(widths.sum(), ends.last()) {
      placeables.forEachIndexed { index, row ->
        val y = if (index == 0) 0 else ends[index - 1]
        var x = 0
        row.forEachIndexed { column, cell ->
          cell.placeRelative(x, y + (ends[index] - y - rowLine - cell.height) / 2)
          x += widths[column]
        }
      }
    }
  }
}

/** Follows the alignment written in the table. Without one, columns of figures line up at the end. */
private fun columnAlignment(
  rows: List<ChatTableRow>,
  column: Int,
): TextAlign {
  rows.firstNotNullOfOrNull { it.cells.getOrNull(column)?.alignment }?.let { return it }
  val values =
    rows.filterNot { it.isHeader }.mapNotNull { row ->
      row.cells
        .getOrNull(column)
        ?.text
        ?.text
        ?.takeIf(String::isNotBlank)
    }
  val figures = values.isNotEmpty() && values.all { value -> value.any(Char::isDigit) && value.none(Char::isLetter) }
  return if (figures) TextAlign.End else TextAlign.Start
}

/** Fades only the sides where scrolling reveals more. */
internal fun Modifier.fadeHiddenEdges(scroll: ScrollState): Modifier =
  graphicsLayer {
    compositingStrategy = if (scroll.canScrollBackward || scroll.canScrollForward) CompositingStrategy.Offscreen else CompositingStrategy.Auto
  }.drawWithContent {
    drawContent()
    val fade = Size(28.dp.toPx(), size.height)
    val ltr = layoutDirection == LayoutDirection.Ltr
    if (if (ltr) scroll.canScrollBackward else scroll.canScrollForward) {
      drawRect(Brush.horizontalGradient(listOf(Color.Transparent, Color.Black), endX = fade.width), size = fade, blendMode = BlendMode.DstIn)
    }
    if (if (ltr) scroll.canScrollForward else scroll.canScrollBackward) {
      val left = size.width - fade.width
      drawRect(Brush.horizontalGradient(listOf(Color.Black, Color.Transparent), startX = left, endX = size.width), Offset(left, 0f), fade, blendMode = BlendMode.DstIn)
    }
  }
