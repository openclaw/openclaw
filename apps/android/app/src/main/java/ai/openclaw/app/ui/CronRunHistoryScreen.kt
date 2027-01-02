package ai.openclaw.app.ui

import ai.openclaw.app.GatewayCronRunHistoryState
import ai.openclaw.app.GatewayCronRunSummary
import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.key
import ai.openclaw.app.ui.design.ClawEmptyState
import ai.openclaw.app.ui.design.ClawLoadingState
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawSpinner
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp

@Composable
internal fun CronRunHistoryScreen(
  jobName: String,
  state: GatewayCronRunHistoryState,
  connected: Boolean,
  listState: LazyListState,
  onRefresh: () -> Unit,
  onLoadOlder: () -> Unit,
  onOpenRun: (GatewayCronRunSummary) -> Unit,
  onBack: () -> Unit,
) {
  val loaded = state as? GatewayCronRunHistoryState.Loaded
  WorkPage(
    title = nativeString("Run history"),
    onNavigate = onBack,
    listState = listState,
    actions = {
      ClawPlainIconButton(
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_refresh),
        contentDescription = nativeString("Refresh runs"),
        onClick = onRefresh,
        enabled = connected && state !is GatewayCronRunHistoryState.Loading && loaded?.busy != true,
      )
    },
  ) {
    item(key = "title") {
      Text(jobName, Modifier.fillMaxWidth().padding(12.dp).semantics { heading() }, style = ClawTheme.type.section, color = ClawTheme.colors.text)
    }
    when {
      state is GatewayCronRunHistoryState.Error -> {
        item { WorkLoadFailure(nativeString("Couldn’t load run history"), onRefresh) }
      }

      loaded == null -> {
        item { ClawLoadingState(nativeString("Loading run history")) }
      }

      loaded.runs.isEmpty() -> {
        item { ClawEmptyState(nativeString("No runs yet")) }
      }

      else -> {
        if (loaded.refreshFailed) item(key = "refresh-failed") { CronRunsFailure(nativeString("Couldn’t refresh runs"), onRefresh) }
        items(loaded.runs, key = GatewayCronRunSummary::key) { run -> CronRunRow(run) { onOpenRun(run) } }
        if (loaded.nextOffset != null) {
          item(key = "older") {
            when {
              loaded.loadingOlder -> Box(Modifier.fillMaxWidth().heightIn(min = 72.dp), contentAlignment = Alignment.Center) { ClawSpinner(nativeString("Loading older runs")) }
              loaded.olderFailed -> CronRunsFailure(nativeString("Couldn’t load older runs"), onLoadOlder)
              else -> ClawTextButton(nativeString("Show older runs"), onLoadOlder, Modifier.padding(12.dp), enabled = connected && !loaded.refreshing)
            }
          }
        }
      }
    }
  }
}

@Composable
private fun CronRunsFailure(
  text: String,
  onRetry: () -> Unit,
) {
  ClawStatusStrip(
    text = text,
    modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
    icon = ImageVector.vectorResource(R.drawable.ic_symbol_error_outline),
    status = ClawStatus.Danger,
    actionLabel = nativeString("Retry"),
    onAction = onRetry,
  )
}

@Composable
internal fun CronRunRow(
  run: GatewayCronRunSummary,
  onClick: () -> Unit,
) {
  val failed = run.status == "error"
  WorkRow(
    title = formatCronRunTime(run.startedAtMs),
    detail = run.error ?: run.summary ?: run.durationMs?.let(::cronDurationLabel),
    value = cronRunStatusLabel(run.status),
    valueColor = if (failed) ClawTheme.colors.warning else ClawTheme.colors.textMuted,
    valueWeight = if (failed) FontWeight.SemiBold else FontWeight.Medium,
    verticalAlignment = Alignment.Top,
    onClick = onClick,
  )
}
