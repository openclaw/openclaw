package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatWorkspaceConflict
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSectionLabel
import ai.openclaw.app.ui.design.ClawSheet
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import androidx.annotation.DrawableRes
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.unit.dp

/** The conflict stays in its turn after the warning is dismissed. */
@Composable
internal fun ChatWorkspaceConflictRow(
  conflict: ChatWorkspaceConflict,
  onReview: () -> Unit,
) {
  ClawRow(
    title = nativeString("Merge stopped"),
    detail = conflictTitle(conflict),
    icon = symbol(R.drawable.ic_symbol_difference),
    trailing = { Icon(symbol(R.drawable.ic_symbol_expand_more), nativeString("Review conflict"), Modifier.size(18.dp), tint = ClawTheme.colors.textMuted) },
    onClick = onReview,
  )
}

@Composable
internal fun ChatWorkspaceConflictSheet(
  conflict: ChatWorkspaceConflict,
  chatTitle: String,
  onDismissWarning: (() -> Unit)?,
  onDismiss: () -> Unit,
) {
  ClawSheet(
    title = conflictTitle(conflict),
    onDismissRequest = onDismiss,
    footer = onDismissWarning?.let { { ClawTextButton(nativeString("Dismiss warning"), it) } },
  ) {
    ClawSectionLabel(chatTitle, Modifier.padding(horizontal = 12.dp))
    SelectionContainer {
      Column {
        conflict.paths.forEach { path -> ClawRow(title = path.substringAfterLast('/'), detail = path, icon = symbol(R.drawable.ic_symbol_description)) }
      }
    }
    if (conflict.paths.size < conflict.totalCount) {
      Text(
        nativeString("\$shown of \$total paths reported", conflict.paths.size, conflict.totalCount),
        Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
        style = ClawTheme.type.caption,
        color = ClawTheme.colors.textMuted,
      )
    }
  }
}

private fun conflictTitle(conflict: ChatWorkspaceConflict): String =
  if (conflict.totalCount == 1) nativeString("1 file in conflict") else nativeString("\$count files in conflict", conflict.totalCount)

@Composable
private fun symbol(
  @DrawableRes id: Int,
): ImageVector = ImageVector.vectorResource(id)
