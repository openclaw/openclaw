package ai.openclaw.app.ui

import ai.openclaw.app.GatewayCronJobDetail
import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawRowIcon
import ai.openclaw.app.ui.design.ClawSheet
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp

@Composable
internal fun CronMoreActionsSheet(
  job: GatewayCronJobDetail,
  running: Boolean,
  onDelete: () -> Unit,
  onDismiss: () -> Unit,
) {
  val title =
    when {
      running -> nativeString("\${name} · Running", job.name)
      !job.enabled -> nativeString("\${name} · Paused", job.name)
      else -> job.name
    }
  ClawSheet(title = title, onDismissRequest = onDismiss) {
    if (running) {
      WorkNote(nativeString("Wait for the run to finish before deleting this automation."))
    } else {
      Row(
        Modifier
          .fillMaxWidth()
          .clip(RoundedCornerShape(ClawTheme.radii.card))
          .clickable(role = Role.Button, onClick = onDelete)
          .heightIn(min = ClawTheme.spacing.row)
          .padding(horizontal = 16.dp, vertical = 12.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        ClawRowIcon(ImageVector.vectorResource(R.drawable.ic_symbol_delete), tint = ClawTheme.colors.danger)
        Text(nativeString("Delete automation"), style = ClawTheme.type.body.copy(fontWeight = FontWeight.SemiBold), color = ClawTheme.colors.danger)
      }
    }
  }
}

@Composable
internal fun CronDeleteDialog(
  job: GatewayCronJobDetail,
  running: Boolean,
  nameRepeats: Boolean,
  gatewayName: String,
  onDelete: () -> Unit,
  onDismiss: () -> Unit,
) {
  if (running) {
    WorkDialog(
      title = nativeString("\${name} is running", job.name),
      text = nativeString("Wait for this run to finish before deleting the automation."),
      dismissLabel = nativeString("Close"),
      onDismiss = onDismiss,
    )
    return
  }
  val watched = job.scheduleCommand?.takeIf { job.scheduleKind == "on-exit" }
  WorkDialog(
    title = nativeString("Delete \${name}?", job.name),
    text =
      if (watched == null) {
        nativeString("This permanently removes the automation and its schedule from \${gateway}.", gatewayName)
      } else {
        nativeString("This permanently removes the automation triggered when \${command} exits.", watched)
      },
    dismissLabel = nativeString("Cancel"),
    onDismiss = onDismiss,
    detail = job.id.takeIf { nameRepeats },
    confirmLabel = nativeString("Delete"),
    onConfirm = onDelete,
  )
}
