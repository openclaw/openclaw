package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatPlacementNotice
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.chat.ChatWorkspaceStart
import ai.openclaw.app.chat.chatPlacementNotice
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawStatusStrip
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.unit.dp

internal enum class ChatBlock { Archived, WorkspaceUnavailable }

internal fun chatBlock(
  session: ChatSessionEntry?,
  start: ChatWorkspaceStart? = null,
): ChatBlock? =
  when {
    session?.archived == true -> ChatBlock.Archived
    session?.worktreeState == "unavailable" || chatPlacementNotice(session?.placement, start) == ChatPlacementNotice.Unavailable -> ChatBlock.WorkspaceUnavailable
    else -> null
  }

@Composable
internal fun ChatBlockedStrip(
  block: ChatBlock,
  notices: @Composable () -> Unit,
  canRestore: Boolean,
  onRestore: () -> Unit,
  onOpenSessions: () -> Unit,
) {
  Column(Modifier.padding(horizontal = 10.dp, vertical = 8.dp)) {
    notices()
    when (block) {
      ChatBlock.Archived -> {
        ClawStatusStrip(
          text = nativeString("Chat archived"),
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_archive),
          actionLabel = nativeString("Restore").takeIf { canRestore },
          onAction = onRestore,
        )
      }

      ChatBlock.WorkspaceUnavailable -> {
        ClawStatusStrip(
          text = nativeString("Workspace unavailable"),
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_folder_off),
          actionLabel = nativeString("Sessions"),
          onAction = onOpenSessions,
        )
      }
    }
  }
}
