package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.chat.SessionBranch
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSheet
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.foldAwareSheet
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.runtime.Composable
import androidx.compose.runtime.key
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp

@Composable
internal fun BranchSwitcherSheet(
  opening: ChatModelPickerSession,
  branches: List<SessionBranch>,
  selectionEnabled: Boolean,
  onDismiss: () -> Unit,
  onSelect: (String) -> Unit,
) {
  ClawSheet(
    title = nativeString("Branches"),
    onDismissRequest = onDismiss,
    modifier = Modifier.foldAwareSheet(opening.geometry),
  ) {
    branches.forEach { branch ->
      key(branch.leafEntryId) {
        ClawRow(
          title = branch.headline.trim().takeIf(String::isNotEmpty) ?: nativeString("Untitled branch"),
          modifier = Modifier.semantics(mergeDescendants = true) { selected = branch.active },
          detail = branchMessageCountText(branch.messageCount),
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_account_tree),
          enabled = selectionEnabled || branch.active,
          horizontalPadding = 16.dp,
          trailing =
            if (branch.active) {
              {
                Icon(
                  ImageVector.vectorResource(R.drawable.ic_symbol_check),
                  contentDescription = nativeString("Current branch"),
                  modifier = Modifier.size(20.dp),
                  tint = ClawTheme.colors.textMuted,
                )
              }
            } else {
              null
            },
          onClick = { onSelect(branch.leafEntryId) }.takeUnless { branch.active },
        )
      }
    }
  }
}

internal fun branchMessageCountText(count: Int): String = if (count == 1) nativeString("1 message") else nativeString("\$count messages", count)
