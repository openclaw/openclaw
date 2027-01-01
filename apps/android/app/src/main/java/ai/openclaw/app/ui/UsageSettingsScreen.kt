package ai.openclaw.app.ui

import ai.openclaw.app.GatewayUsageProviderSummary
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawListItem
import ai.openclaw.app.ui.design.ClawListPanel
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawStatusPill
import ai.openclaw.app.ui.design.ClawTextBadge
import ai.openclaw.app.uppercaseFirstGraphemeOrNull
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue

@Composable
internal fun UsageSettingsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
) {
  val usageState by viewModel.usageState.collectAsState()
  val isConnected by viewModel.isConnected.collectAsState()
  val usageConverging = usageRefreshVisible(usageState.refreshing, usageState.summary?.refreshing == true)

  SettingsRefreshOnConnect(isConnected) { viewModel.refreshUsage() }

  SettingsDetailFrame(subtitle = nativeString("Provider limits and quota health."), route = SettingsRoute.Usage, onBack = onBack) {
    SettingsRefreshControls(isConnected, usageConverging, usageState.errorText, viewModel::refreshUsage)
    SettingsSummaryContent(usageState, isConnected, nativeString("Connect the gateway to load usage.")) { usageSummary ->
      SettingsMetricPanel(
        rows =
          listOf(
            SettingsMetric(nativeString("Providers"), usageSummary.providers.size.toString()),
            SettingsMetric(nativeString("Issues"), usageSummary.providers.count { it.error != null }.toString()),
            SettingsMetric(nativeString("Updated"), formatUsageUpdated(usageSummary.updatedAtMs)),
          ),
      )
      if (usageSummary.providers.isNotEmpty()) {
        ClawListPanel(items = usageSummary.providers) { provider ->
          UsageProviderListRow(provider = provider)
        }
      } else if (usageState.errorText == null) {
        SettingsMessagePanel(
          title = if (usageConverging) nativeString("Refreshing") else nativeString("No usage data yet."),
          text = nativeString("Provider limits will appear here when your gateway reports them."),
        )
      }
    }
  }
}

internal fun usageRefreshVisible(
  requestRefreshing: Boolean,
  summaryRefreshing: Boolean,
): Boolean = requestRefreshing || summaryRefreshing

@Composable
private fun UsageProviderListRow(provider: GatewayUsageProviderSummary) {
  val hasIssue = provider.error != null
  ClawListItem(
    title = provider.displayName,
    subtitle = usageProviderSubtitle(provider),
    leading = { ClawTextBadge(text = provider.displayName.uppercaseFirstGraphemeOrNull() ?: "U") },
    trailing = { ClawStatusPill(text = if (hasIssue) nativeString("Issue") else "OK", status = if (hasIssue) ClawStatus.Warning else ClawStatus.Success) },
  )
}

internal fun usageProviderSubtitle(provider: GatewayUsageProviderSummary): String {
  provider.error?.let { return it }
  val window = provider.windows.maxByOrNull { it.usedPercent }
  val quota =
    window?.let {
      val remaining = (100.0 - it.usedPercent).coerceIn(0.0, 100.0).toInt()
      nativeString("\${remaining}% left \${label}", remaining, it.label)
    }
  return listOfNotNull(provider.plan, quota).joinToString(" · ").ifBlank {
    nativeString("No limits reported")
  }
}

internal fun formatUsageUpdated(
  updatedAtMs: Long?,
  nowMs: Long = System.currentTimeMillis(),
): String {
  val updated = updatedAtMs ?: return nativeString("Never")
  val deltaMs = (nowMs - updated).coerceAtLeast(0L)
  val minutes = deltaMs / 60_000L
  val hours = minutes / 60L
  val days = hours / 24L
  return when {
    minutes < 1 -> nativeString("Now")
    hours < 1 -> nativeString("\${minutes}m", minutes)
    hours < 24 -> nativeString("\${hours}h", hours)
    else -> nativeString("\${days}d", days)
  }
}
