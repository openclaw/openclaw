package ai.openclaw.app.ui

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.UsageMetric
import ai.openclaw.app.UsageQuery
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawSpinner
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp

private const val DEFAULT_USAGE_DAYS = 30L

private enum class UsageTab {
  Report,
  PlanLimits,
}

@Composable
internal fun UsageSettingsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
) {
  val links = LocalShellLinks.current
  val reportState by viewModel.usageReportState.collectAsState()
  val limitsState by viewModel.usageState.collectAsState()
  val connection by viewModel.gatewayConnectionDisplay.collectAsState()
  val gatewayName by viewModel.serverName.collectAsState()
  val agents by viewModel.gatewayAgents.collectAsState()
  val models by viewModel.modelCatalog.collectAsState()
  val names = remember(agents, models) { UsageNames(agents, models) }
  var tab by rememberSaveable { mutableStateOf(UsageTab.Report) }
  var metric by rememberSaveable { mutableStateOf(UsageMetric.Tokens) }
  val listState = rememberLazyListState()
  val connected = connection.isConnected
  val limitsRefreshing = usageRefreshVisible(limitsState.refreshing, limitsState.summary?.refreshing == true)
  val refreshing = if (tab == UsageTab.Report) reportState.refreshing else limitsRefreshing

  fun loadReport() = viewModel.loadUsageReport(UsageQuery.last(DEFAULT_USAGE_DAYS))

  SettingsRefreshOnConnect(connected) {
    loadReport()
    viewModel.refreshUsage()
  }

  WorkPage(
    title = nativeString("Usage"),
    navigation = links.rootNavigation(),
    onNavigate = { links.openMenu?.invoke() },
    listState = listState,
    actions = {
      if (refreshing) {
        Box(Modifier.size(48.dp), contentAlignment = Alignment.Center) { ClawSpinner(nativeString("Updating usage")) }
      } else {
        ClawPlainIconButton(
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_refresh),
          contentDescription = if (tab == UsageTab.Report) nativeString("Refresh usage") else nativeString("Refresh plan limits"),
          onClick = { if (tab == UsageTab.Report) loadReport() else viewModel.refreshUsage() },
          enabled = connected,
        )
      }
    },
  ) {
    item(key = "tabs") { UsageTabs(tab) { tab = it } }
    if (!connected) {
      workOfflineItems(gatewayName, viewModel::refreshGatewayConnection, links.openGateway)
      return@WorkPage
    }
    if (tab == UsageTab.PlanLimits) {
      usagePlanLimitItems(limitsState.summary, limitsRefreshing, limitsState.errorText != null, viewModel::refreshUsage)
      return@WorkPage
    }
    reportState.report?.let { report -> item(key = "range") { UsageRange(report.query) } }
    usageReportItems(reportState, metric, names, onSelectMetric = { metric = it }, onRetry = ::loadReport)
  }
}

@Composable
private fun UsageTabs(
  selected: UsageTab,
  onSelect: (UsageTab) -> Unit,
) {
  Row(
    Modifier
      .fillMaxWidth()
      .selectableGroup()
      .horizontalScroll(rememberScrollState())
      .padding(start = 10.dp, end = 10.dp, bottom = 12.dp),
    horizontalArrangement = Arrangement.spacedBy(20.dp),
  ) {
    UsageTab.entries.forEach { tab ->
      val active = tab == selected
      Box(
        Modifier.selectable(selected = active, role = Role.Tab, onClick = { onSelect(tab) }).heightIn(min = 48.dp).widthIn(min = 48.dp),
        contentAlignment = Alignment.CenterStart,
      ) {
        Text(
          if (tab == UsageTab.Report) nativeString("Usage") else nativeString("Plan limits"),
          style = ClawTheme.type.label.copy(fontWeight = if (active) FontWeight.Bold else FontWeight.Medium),
          color = if (active) ClawTheme.colors.text else ClawTheme.colors.textMuted,
        )
      }
    }
  }
}

@Composable
private fun UsageRange(query: UsageQuery) {
  FlowRow(
    Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(horizontal = 12.dp, vertical = 8.dp),
    horizontalArrangement = Arrangement.SpaceBetween,
    itemVerticalAlignment = Alignment.CenterVertically,
  ) {
    Text(nativeString("Last \${days} days", query.days), style = ClawTheme.type.body.copy(fontWeight = FontWeight.Bold), color = ClawTheme.colors.text)
    WorkNote(formatUsageRange(query), Modifier)
  }
}

internal fun usageRefreshVisible(
  requestRefreshing: Boolean,
  summaryRefreshing: Boolean,
): Boolean = requestRefreshing || summaryRefreshing
