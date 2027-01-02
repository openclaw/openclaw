package ai.openclaw.app.ui

import ai.openclaw.app.GatewayUsageReport
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.UsageMetric
import ai.openclaw.app.UsagePeriod
import ai.openclaw.app.UsagePricing
import ai.openclaw.app.UsageQuery
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawSpinner
import ai.openclaw.app.ui.design.ClawTheme
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.clickable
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
import androidx.compose.foundation.layout.wrapContentHeight
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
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
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp

private enum class UsageTab {
  Report,
  PlanLimits,
}

private enum class UsagePage {
  Main,
  Period,
  DailyValues,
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
  var page by rememberSaveable { mutableStateOf(UsagePage.Main) }
  var agentId by rememberSaveable { mutableStateOf<String?>(null) }
  val agentReportState by viewModel.agentUsageReportState.collectAsState()
  val selection = viewModel.usageSelection
  val listState = rememberLazyListState()
  val connected = connection.isConnected
  val limitsRefreshing = usageRefreshVisible(limitsState.refreshing, limitsState.summary?.refreshing == true)
  val refreshing = if (tab == UsageTab.Report) reportState.refreshing else limitsRefreshing

  fun loadReport() = viewModel.loadUsageReport(viewModel.usageSelection.period.query())

  fun loadAgentReport(id: String) =
    viewModel.loadUsageReport(
      (reportState.report?.query ?: viewModel.usageSelection.period.query()).copy(agentId = id),
    )

  fun selectMetric(metric: UsageMetric) {
    viewModel.usageSelection = viewModel.usageSelection.copy(metric = metric)
  }

  SettingsRefreshOnConnect(connected) {
    loadReport()
    viewModel.refreshUsage()
    agentId?.let(::loadAgentReport)
  }

  if (page == UsagePage.Period) {
    UsagePeriodScreen(
      selected = selection.period,
      onSelect = {
        viewModel.usageSelection = selection.copy(period = it)
        page = UsagePage.Main
        loadReport()
      },
      onBack = { page = UsagePage.Main },
    )
    return
  }

  val openAgentId = agentId
  val shownReport = if (openAgentId == null) reportState.report else agentReportState.report?.takeIf { it.query.agentId == openAgentId }
  if (page == UsagePage.DailyValues && shownReport != null && shownReport.daily.isNotEmpty()) {
    BackHandler { page = UsagePage.Main }
    UsageDailyValuesScreen(
      series = UsageSeries(shownReport, shownReport.shownMetric(selection.metric)),
      scopeName = openAgentId?.let(names::agentName),
      onBack = { page = UsagePage.Main },
    )
    return
  }

  if (openAgentId != null) {
    val closeAgent = {
      agentId = null
      viewModel.clearAgentUsageReport()
    }
    BackHandler(onBack = closeAgent)
    WorkPage(
      title = names.agentName(openAgentId),
      onNavigate = closeAgent,
      actions = { UsageRefreshAction(agentReportState.refreshing, connected, nativeString("Refresh usage")) { loadAgentReport(openAgentId) } },
    ) {
      if (!connected) {
        workOfflineItems(gatewayName, viewModel::refreshGatewayConnection, links.openGateway)
        return@WorkPage
      }
      shownReport?.let { report -> item(key = "range") { WorkNote(formatUsageRange(report.query)) } }
      usageReportItems(
        state = agentReportState.copy(report = shownReport),
        metric = selection.metric,
        names = names,
        onSelectMetric = ::selectMetric,
        onRetry = { loadAgentReport(openAgentId) },
        onOpenDailyValues = { page = UsagePage.DailyValues },
      )
    }
    return
  }

  WorkPage(
    title = nativeString("Usage"),
    navigation = links.rootNavigation(),
    onNavigate = { links.openMenu?.invoke() },
    listState = listState,
    actions = {
      UsageRefreshAction(refreshing, connected, if (tab == UsageTab.Report) nativeString("Refresh usage") else nativeString("Refresh plan limits")) {
        if (tab == UsageTab.Report) loadReport() else viewModel.refreshUsage()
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
    item(key = "range") { UsageRange(selection.period, reportState.report?.query ?: selection.period.query()) { page = UsagePage.Period } }
    usageReportItems(
      state = reportState,
      metric = selection.metric,
      names = names,
      onSelectMetric = ::selectMetric,
      onRetry = ::loadReport,
      onOpenDailyValues = { page = UsagePage.DailyValues },
      onChangePeriod = { page = UsagePage.Period },
      onOpenAgent = { id ->
        viewModel.clearAgentUsageReport()
        agentId = id
        loadAgentReport(id)
      },
    )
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
private fun UsageRefreshAction(
  refreshing: Boolean,
  connected: Boolean,
  label: String,
  onRefresh: () -> Unit,
) {
  if (refreshing) {
    Box(Modifier.size(48.dp), contentAlignment = Alignment.Center) { ClawSpinner(nativeString("Updating usage")) }
  } else {
    ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_refresh), label, onRefresh, enabled = connected)
  }
}

@Composable
private fun UsageRange(
  period: UsagePeriod,
  reported: UsageQuery,
  onClick: () -> Unit,
) {
  FlowRow(
    Modifier
      .fillMaxWidth()
      .clip(RoundedCornerShape(ClawTheme.radii.card))
      .clickable(onClickLabel = nativeString("Change period"), role = Role.Button, onClick = onClick)
      .heightIn(min = 48.dp)
      .padding(horizontal = 12.dp, vertical = 8.dp)
      .wrapContentHeight(),
    horizontalArrangement = Arrangement.SpaceBetween,
    itemVerticalAlignment = Alignment.CenterVertically,
  ) {
    Row(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
      Text(
        if (period is UsagePeriod.Last) nativeString("Last \${days} days", period.days) else nativeString("Custom range"),
        style = ClawTheme.type.body.copy(fontWeight = FontWeight.Bold),
        color = ClawTheme.colors.text,
      )
      Icon(ImageVector.vectorResource(R.drawable.ic_symbol_expand_more), contentDescription = null, modifier = Modifier.size(20.dp), tint = ClawTheme.colors.text)
    }
    WorkNote(formatUsageRange(reported), Modifier)
  }
}

private fun GatewayUsageReport.shownMetric(metric: UsageMetric): UsageMetric = if (totals?.pricing == UsagePricing.Unknown) UsageMetric.Tokens else metric

internal fun usageRefreshVisible(
  requestRefreshing: Boolean,
  summaryRefreshing: Boolean,
): Boolean = requestRefreshing || summaryRefreshing
