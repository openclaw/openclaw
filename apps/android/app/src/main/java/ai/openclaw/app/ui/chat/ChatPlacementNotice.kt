package ai.openclaw.app.ui.chat

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatPlacement
import ai.openclaw.app.chat.ChatPlacementNotice
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.chat.ChatWorkspaceConflict
import ai.openclaw.app.chat.chatPlacementNotice
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSheet
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import android.text.format.Formatter
import androidx.annotation.DrawableRes
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/** The one workspace problem that matters now, beside the draft it affects. */
@Composable
internal fun ChatWorkspaceNotice(
  viewModel: MainViewModel,
  session: ChatSessionEntry?,
  chatTitle: String,
  connected: Boolean,
  writable: Boolean,
  onReviewConflict: (ChatWorkspaceConflict) -> Unit,
) {
  val placement = session?.placement ?: return
  val sessionId = session.sessionId ?: return
  val starts by viewModel.chatWorkspaceStarts.collectAsState()
  val dismissed by viewModel.dismissedWorkspaceConflicts.collectAsState()
  val nodes by viewModel.nodesDevicesSummary.collectAsState()
  val machine =
    nodes.nodes
      .firstOrNull { it.id == placement.deviceId }
      ?.displayName
      ?.takeIf(String::isNotBlank) ?: placement.machineLabel
  val notice = chatPlacementNotice(placement, starts[sessionId])
  // The chat replaces its message field instead.
  if (notice == ChatPlacementNotice.Unavailable) return
  val conflict = placement.conflict?.takeIf { it.stagedResultRef !in dismissed }
  when {
    notice != null && notice != ChatPlacementNotice.Ready -> {
      PlacementStrip(notice, canRetry = connected && writable && viewModel.canRestartChatWorkspace(), onRetry = viewModel::restartChatWorkspace)
    }

    conflict != null -> {
      ConflictStrip(chatTitle, onReview = { onReviewConflict(conflict) }, onDismiss = { viewModel.dismissWorkspaceConflict(conflict.stagedResultRef) })
    }

    placement.disk?.low == true -> {
      DiskNotice(placement, machine)
    }

    notice != null -> {
      PlacementStrip(notice, onDismiss = { viewModel.dismissChatWorkspaceStart(sessionId) })
    }
  }
}

@Composable
internal fun PlacementStrip(
  notice: ChatPlacementNotice,
  canRetry: Boolean = false,
  onRetry: () -> Unit = {},
  onDismiss: () -> Unit = {},
  onOpenSessions: () -> Unit = {},
) {
  when (notice) {
    ChatPlacementNotice.Starting -> DockStrip(nativeString("Starting the workspace"), icon = null)
    ChatPlacementNotice.Ready -> DockStrip(nativeString("Workspace ready"), R.drawable.ic_symbol_check_circle, ClawStatus.Success, nativeString("Dismiss"), onDismiss)
    ChatPlacementNotice.Failed -> DockStrip(nativeString("Couldn’t start the workspace"), R.drawable.ic_symbol_error_outline, ClawStatus.Danger)
    ChatPlacementNotice.FailedWithRetry -> DockStrip(nativeString("Couldn’t start the workspace"), R.drawable.ic_symbol_error_outline, ClawStatus.Danger, nativeString("Retry").takeIf { canRetry }, onRetry)
    ChatPlacementNotice.Unavailable -> DockStrip(nativeString("Workspace unavailable"), R.drawable.ic_symbol_folder_off, actionLabel = nativeString("Sessions"), onAction = onOpenSessions)
  }
}

@Composable
internal fun DiskNotice(
  placement: ChatPlacement,
  machine: String?,
) {
  val disk = placement.disk ?: return
  var open by rememberSaveable { mutableStateOf(false) }
  val message = machine?.let { nativeString("\$machine is low on disk space", it) } ?: nativeString("This workspace is low on disk space")
  DockStrip(message, R.drawable.ic_symbol_storage, actionLabel = nativeString("Details")) { open = true }
  if (open) {
    val context = LocalContext.current
    ClawSheet(title = nativeString("Storage"), onDismissRequest = { open = false }) {
      ClawRow(
        title = machine ?: nativeString("Remote workspace"),
        detail = nativeString("\$available available of \$total", Formatter.formatShortFileSize(context, disk.availableBytes), Formatter.formatShortFileSize(context, disk.totalBytes)),
        icon = symbol(R.drawable.ic_symbol_computer),
      )
    }
  }
}

@Composable
private fun DockStrip(
  text: String,
  @DrawableRes icon: Int?,
  status: ClawStatus = ClawStatus.Neutral,
  actionLabel: String? = null,
  onAction: () -> Unit = {},
) = ClawStatusStrip(
  text,
  Modifier.border(1.dp, ClawTheme.colors.hairline, RoundedCornerShape(ClawTheme.radii.card)),
  icon = icon?.let { symbol(it) },
  status = status,
  actionLabel = actionLabel,
  onAction = onAction,
)

@Composable
internal fun ConflictStrip(
  chatTitle: String,
  onReview: () -> Unit,
  onDismiss: () -> Unit,
) {
  Surface(
    modifier = Modifier.fillMaxWidth().semantics { liveRegion = LiveRegionMode.Polite },
    shape = RoundedCornerShape(ClawTheme.radii.card),
    color = ClawTheme.colors.surface,
    contentColor = ClawTheme.colors.text,
    border = BorderStroke(1.dp, ClawTheme.colors.hairline),
  ) {
    Row(
      Modifier.heightIn(min = ClawTheme.spacing.touchTarget).padding(start = 12.dp, end = 2.dp),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
      Icon(symbol(R.drawable.ic_symbol_difference), contentDescription = null, modifier = Modifier.size(20.dp), tint = ClawTheme.colors.warning)
      Text(
        nativeString("Conflicts in \$chat", chatTitle),
        Modifier.weight(1f).padding(horizontal = 4.dp, vertical = 8.dp),
        style = ClawTheme.type.label.copy(fontWeight = FontWeight.Medium, lineHeight = 21.sp),
      )
      ClawTextButton(nativeString("Review"), onReview)
      ClawPlainIconButton(symbol(R.drawable.ic_symbol_close), nativeString("Dismiss conflict warning"), onDismiss, iconSize = 20.dp)
    }
  }
}

@Composable
private fun symbol(
  @DrawableRes id: Int,
): ImageVector = ImageVector.vectorResource(id)
