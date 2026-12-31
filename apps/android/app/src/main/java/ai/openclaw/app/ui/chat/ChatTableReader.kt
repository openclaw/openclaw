package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawReaderSheet
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.unit.dp

/** Every row and column of a table from a reply, with room to scroll both ways. */
@Composable
internal fun ChatTableReader(
  rows: List<ChatTableRow>,
  onDismiss: () -> Unit,
) {
  val context = LocalContext.current
  ClawReaderSheet(
    title = nativeString("Table"),
    onDismissRequest = onDismiss,
    actions = {
      ClawPlainIconButton(
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_content_copy),
        contentDescription = nativeString("Copy table"),
        onClick = { copyChatText(context, chatTableText(rows)) },
        iconSize = 20.dp,
      )
    },
  ) {
    val columns = rememberScrollState()
    // The scrolling box passes on no minimum height, so a short table starts at the top.
    Box(Modifier.weight(1f).verticalScroll(rememberScrollState())) {
      SelectionContainer {
        ChatTableGrid(
          rows = rows,
          textColor = ClawTheme.colors.text,
          cellPadding = PaddingValues(horizontal = 12.dp, vertical = 9.dp),
          columnLimit = 280.dp,
          closingLine = false,
          modifier =
            Modifier
              .fillMaxWidth()
              .padding(start = 8.dp, end = 8.dp, bottom = 12.dp)
              .fadeHiddenEdges(columns)
              .horizontalScroll(columns),
        )
      }
    }
  }
}

/** Tab-separated, so it pastes into a spreadsheet as rows and columns. */
internal fun chatTableText(rows: List<ChatTableRow>): String = rows.joinToString("\n") { row -> row.cells.joinToString("\t") { it.text.text.trim() } }
