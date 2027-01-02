package ai.openclaw.app.ui

import ai.openclaw.app.CronNewJob
import ai.openclaw.app.GatewayCronActionState
import ai.openclaw.app.GatewayCronJobSummary
import ai.openclaw.app.GatewayCronNoticeKind
import ai.openclaw.app.GatewayCronStatus
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.NEW_CRON_JOB_ID
import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.resolveNativeText
import ai.openclaw.app.ui.design.ClawEmptyState
import ai.openclaw.app.ui.design.ClawLoadingState
import ai.openclaw.app.ui.design.ClawPill
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawSearchField
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawStatusStrip
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.unit.dp

@Composable
internal fun CronJobsSettingsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
) {
  val links = LocalShellLinks.current
  val listState = rememberLazyListState()
  var query by rememberSaveable { mutableStateOf("") }
  var filter by rememberSaveable { mutableStateOf(CronJobsListFilter.All) }
  var schedulerOpen by rememberSaveable { mutableStateOf(false) }
  var creating by rememberSaveable { mutableStateOf(false) }
  var draftGatewayId by rememberSaveable { mutableStateOf<String?>(null) }
  var example by rememberSaveable { mutableStateOf<CronExample?>(null) }
  links.automationJobId?.let { jobId ->
    CronJobDetailScreen(viewModel = viewModel, jobId = jobId, links = links, onBack = onBack)
    return
  }

  val status by viewModel.cronStatus.collectAsState()
  val jobs by viewModel.cronJobs.collectAsState()
  val refreshing by viewModel.cronRefreshing.collectAsState()
  val errorText by viewModel.cronErrorText.collectAsState()
  val connection by viewModel.gatewayConnectionDisplay.collectAsState()
  val gatewayName by viewModel.serverName.collectAsState()
  val activeGatewayId by viewModel.activeGatewayStableId.collectAsState()
  val connected = connection.isConnected

  SettingsRefreshOnConnect(connected) { viewModel.refreshCronJobs() }

  val canEdit by viewModel.operatorAdminScopeAvailable.collectAsState()
  val actionState by viewModel.cronActionState.collectAsState()
  val agents by viewModel.gatewayAgents.collectAsState()
  val selectedAgentId by viewModel.chatSessionOwnerAgentId.collectAsState()
  val defaultAgentId by viewModel.gatewayDefaultAgentId.collectAsState()
  val agentId = selectedAgentId ?: defaultAgentId
  val context = LocalContext.current
  val created = (actionState as? GatewayCronActionState.Notice)?.takeIf { it.id == NEW_CRON_JOB_ID && it.kind == GatewayCronNoticeKind.Success }

  fun openEditor(from: CronExample?) {
    viewModel.dismissCronActionNotice(NEW_CRON_JOB_ID)
    example = from
    draftGatewayId = activeGatewayId
    creating = true
  }

  fun closeEditor() {
    viewModel.dismissCronActionNotice(NEW_CRON_JOB_ID)
    creating = false
  }

  LaunchedEffect(created) {
    if (created != null) {
      Toast.makeText(context, created.message.resolveNativeText(), Toast.LENGTH_SHORT).show()
      closeEditor()
    }
  }

  LaunchedEffect(activeGatewayId) {
    if (creating && draftGatewayId != activeGatewayId) closeEditor()
  }

  if (creating && draftGatewayId == activeGatewayId) {
    CronCreateScreen(
      initial = example?.newJob() ?: CronNewJob(),
      agentName = agents.firstOrNull { it.id == agentId }?.name ?: agentId ?: nativeString("the agent"),
      actionState = actionState,
      connected = connected,
      canCreate = canEdit,
      onCreate = { viewModel.createCronJob(it, agentId) },
      onReconnect = viewModel::refreshGatewayConnection,
      onBack = ::closeEditor,
    )
    return
  }

  if (schedulerOpen) {
    BackHandler { schedulerOpen = false }
    CronSchedulerPage(
      gatewayName = gatewayName,
      status = status,
      connected = connected,
      refreshing = refreshing,
      failed = errorText != null,
      onRefresh = viewModel::refreshCronJobs,
      onReconnect = viewModel::refreshGatewayConnection,
      onBack = { schedulerOpen = false },
    )
    return
  }

  val visibleJobs = filterCronJobs(jobs, query, filter)
  WorkPage(
    title = nativeString("Automations"),
    navigation = links.rootNavigation(),
    onNavigate = { links.openMenu?.invoke() },
    listState = listState,
    floatingAction =
      if (connected && canEdit && jobs.isNotEmpty()) {
        { WorkFab(nativeString("New automation"), ImageVector.vectorResource(R.drawable.ic_symbol_add)) { openEditor(null) } }
      } else {
        null
      },
    actions = {
      ClawPlainIconButton(
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_refresh),
        contentDescription = nativeString("Refresh automations"),
        onClick = viewModel::refreshCronJobs,
        enabled = connected && !refreshing,
      )
      ClawPlainIconButton(
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_calendar_clock),
        contentDescription = nativeString("Scheduler"),
        onClick = { schedulerOpen = true },
      )
    },
  ) {
    when {
      !connected -> {
        workOfflineItems(gatewayName, viewModel::refreshGatewayConnection, links.openGateway)
      }

      !status.loaded && errorText != null -> {
        item { WorkLoadFailure(nativeString("Couldn’t load automations"), viewModel::refreshCronJobs) }
      }

      !status.loaded -> {
        item { ClawLoadingState(nativeString("Loading automations")) }
      }

      jobs.isEmpty() -> {
        item {
          if (canEdit) {
            val tools by produceState<List<String>?>(null, agentId) { value = viewModel.loadEffectiveToolNames(agentId) }
            CronExampleList(tools = tools, onCreate = { openEditor(null) }, onOpenExample = ::openEditor)
          } else {
            ClawEmptyState(title = nativeString("No automations yet"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_schedule))
          }
        }
      }

      else -> {
        if (errorText != null) {
          item {
            ClawStatusStrip(
              text = nativeString("Couldn’t refresh automations"),
              modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
              icon = ImageVector.vectorResource(R.drawable.ic_symbol_error_outline),
              status = ClawStatus.Danger,
              actionLabel = nativeString("Retry"),
              onAction = viewModel::refreshCronJobs,
            )
          }
        }
        item(key = "search") { ClawSearchField(query, { query = it }, nativeString("Search automations"), Modifier.padding(8.dp)) }
        item(key = "filters") { CronFilters(filter) { filter = it } }
        if (visibleJobs.isEmpty()) {
          item {
            CronNoMatches(
              filter = filter,
              searching = query.isNotBlank(),
              onClearSearch = { query = "" },
              onShowAll = { filter = CronJobsListFilter.All },
            )
          }
        } else {
          items(visibleJobs, key = GatewayCronJobSummary::id) { job -> CronJobRow(job) { links.openAutomationFromList(job.id) } }
        }
      }
    }
  }
}

internal fun LazyListScope.workOfflineItems(
  gatewayName: String?,
  onRetry: () -> Unit,
  onOpenGateway: () -> Unit,
) {
  item {
    ClawStatusStrip(
      text = nativeString("Offline"),
      modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_cloud_off),
      actionLabel = nativeString("Retry"),
      onAction = onRetry,
    )
    WorkRow(
      title = gatewayName ?: nativeString("Gateway"),
      detail = nativeString("Gateway settings"),
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_dns),
      onClick = onOpenGateway,
    )
  }
}

@Composable
internal fun WorkLoadFailure(
  title: String,
  onRetry: () -> Unit,
) {
  ClawEmptyState(
    title = title,
    icon = ImageVector.vectorResource(R.drawable.ic_symbol_error),
    action = { ClawSecondaryButton(nativeString("Try again"), onRetry) },
  )
}

@Composable
private fun CronFilters(
  selected: CronJobsListFilter,
  onSelect: (CronJobsListFilter) -> Unit,
) {
  Row(
    Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(start = 8.dp, end = 8.dp, bottom = 2.dp),
    horizontalArrangement = Arrangement.spacedBy(8.dp),
  ) {
    CronJobsListFilter.entries.forEach { option ->
      ClawPill(text = option.label, selected = option == selected, onClick = { onSelect(option) })
    }
  }
}

@Composable
private fun CronNoMatches(
  filter: CronJobsListFilter,
  searching: Boolean,
  onClearSearch: () -> Unit,
  onShowAll: () -> Unit,
) {
  ClawEmptyState(
    title =
      when {
        searching -> nativeString("No matching automations")
        filter == CronJobsListFilter.Active -> nativeString("No active automations")
        else -> nativeString("No paused automations")
      },
    modifier = Modifier.heightIn(min = 350.dp),
    icon = ImageVector.vectorResource(R.drawable.ic_symbol_search_off),
    action = {
      if (searching) {
        ClawSecondaryButton(nativeString("Clear search"), onClearSearch)
      } else {
        ClawSecondaryButton(nativeString("Show all"), onShowAll)
      }
    },
  )
}

@Composable
private fun CronJobRow(
  job: GatewayCronJobSummary,
  onClick: () -> Unit,
) {
  val schedule = job.scheduleLabel.resolveNativeText()
  WorkRow(
    title = job.name,
    detail =
      when (cronJobListState(job)) {
        CronJobListState.Running -> workDetail("$schedule · ${nativeString("Running")}")
        CronJobListState.Paused -> workDetail("$schedule · ${nativeString("Paused")}")
        CronJobListState.LastRunFailed -> workDetail(schedule, warning = nativeString("Run failed"))
        CronJobListState.Idle -> workDetail(schedule)
      },
    onClick = onClick,
  )
}

@Composable
private fun CronSchedulerPage(
  gatewayName: String?,
  status: GatewayCronStatus,
  connected: Boolean,
  refreshing: Boolean,
  failed: Boolean,
  onRefresh: () -> Unit,
  onReconnect: () -> Unit,
  onBack: () -> Unit,
) {
  WorkPage(
    title = nativeString("Scheduler"),
    onNavigate = onBack,
    actions = {
      ClawPlainIconButton(
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_refresh),
        contentDescription = nativeString("Refresh scheduler"),
        onClick = onRefresh,
        enabled = connected && !refreshing,
      )
    },
  ) {
    item {
      when {
        !connected -> {
          ClawStatusStrip(
            text = nativeString("Offline"),
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
            icon = ImageVector.vectorResource(R.drawable.ic_symbol_cloud_off),
            actionLabel = nativeString("Retry"),
            onAction = onReconnect,
          )
        }

        failed && !status.loaded -> {
          WorkLoadFailure(nativeString("Couldn’t load scheduler"), onRefresh)
        }

        !status.loaded -> {
          ClawLoadingState(nativeString("Loading scheduler"))
        }

        else -> {
          WorkRow(
            title = gatewayName ?: nativeString("Gateway"),
            icon = ImageVector.vectorResource(R.drawable.ic_symbol_calendar_clock),
            value = if (status.enabled) nativeString("Enabled") else nativeString("Off"),
          )
          WorkRow(title = nativeString("Automations"), value = status.jobs.toString())
          status.nextWakeAtMs?.takeIf { status.enabled && status.jobs > 0 }?.let {
            WorkRow(title = nativeString("Next wake"), value = formatCronMoment(it, weekday = false))
          }
        }
      }
    }
  }
}
