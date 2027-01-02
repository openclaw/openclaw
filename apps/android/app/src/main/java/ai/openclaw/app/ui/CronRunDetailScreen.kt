package ai.openclaw.app.ui

import ai.openclaw.app.GatewayCronRunSummary
import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawTextButton
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.unit.dp

@Composable
internal fun CronRunDetailScreen(
  run: GatewayCronRunSummary,
  jobName: String,
  agentName: String?,
  onOpenFiles: () -> Unit,
  onBack: () -> Unit,
) {
  val completed = run.status == "ok"
  val icon =
    when (run.status) {
      "ok" -> R.drawable.ic_symbol_check_circle
      "error" -> R.drawable.ic_symbol_error_outline
      "skipped" -> R.drawable.ic_symbol_do_not_disturb_on
      else -> R.drawable.ic_symbol_help_outline
    }
  WorkPage(title = nativeString("Run details"), onNavigate = onBack) {
    item {
      WorkBox {
        WorkRow(
          title = cronRunStatusLabel(run.status),
          detail = formatCronRunTime(run.startedAtMs),
          icon = ImageVector.vectorResource(icon),
          value = run.durationMs?.let(::cronDurationLabel),
        )
      }
      if (!completed) {
        WorkSectionLabel(nativeString("Reason"), top = 8.dp)
        SelectionContainer { WorkBodyText(run.error ?: nativeString("No reason reported")) }
      }
      if (completed || (run.summary != null && run.summary != run.error)) {
        WorkSectionLabel(nativeString("Result"), top = if (completed) 8.dp else 20.dp)
        SelectionContainer { WorkBodyText(run.summary ?: nativeString("No result reported")) }
      }
      if (run.fileProblem) {
        ClawTextButton(nativeString("Open Files"), onOpenFiles, Modifier.padding(12.dp), icon = ImageVector.vectorResource(R.drawable.ic_symbol_folder))
      }
      WorkSectionLabel(nativeString("Details"))
      WorkRow(nativeString("Automation"), value = jobName)
      agentName?.let { WorkRow(nativeString("Agent"), value = it) }
      WorkRow(nativeString("Delivery"), detail = run.deliveryError, value = cronRunDeliveryText(run))
    }
  }
}

internal fun cronRunDeliveryText(run: GatewayCronRunSummary): String {
  val status = run.deliveryStatus?.let(::cronDeliveryStatusLabel) ?: nativeString("Unknown")
  val channel = run.deliveryChannel ?: return status
  val target = if (channel == "last") nativeString("Last used channel") else channel
  return listOf(status, target).joinToString(" · ")
}
