package ai.openclaw.app.ui

import ai.openclaw.app.CronEditorDraftState
import ai.openclaw.app.GatewayCronActionState
import ai.openclaw.app.GatewayCronJobDetail
import ai.openclaw.app.GatewayCronJobDetailState
import ai.openclaw.app.GatewayCronJobSummary
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.resolveNativeText
import ai.openclaw.app.i18n.resolveNativeTextResource
import ai.openclaw.app.reconcileRestoredAction
import ai.openclaw.app.ui.design.ClawIconBadge
import ai.openclaw.app.ui.design.ClawListItem
import ai.openclaw.app.ui.design.ClawListPanel
import ai.openclaw.app.ui.design.ClawPanel
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawSegmentedControl
import ai.openclaw.app.ui.design.ClawSeparatedColumn
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawStatusPill
import ai.openclaw.app.ui.design.ClawTextField
import ai.openclaw.app.ui.design.ClawTheme
import androidx.activity.compose.BackHandler
import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.ContentCopy
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import java.text.DateFormat
import java.util.Date

@Composable
internal fun CronJobsSettingsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
) {
  val cronStatus by viewModel.cronStatus.collectAsState()
  val cronJobs by viewModel.cronJobs.collectAsState()
  val cronRefreshing by viewModel.cronRefreshing.collectAsState()
  val cronErrorText by viewModel.cronErrorText.collectAsState()
  val isConnected by viewModel.isConnected.collectAsState()
  var selectedJobId by rememberSaveable { mutableStateOf<String?>(null) }
  var query by rememberSaveable { mutableStateOf("") }
  var filterName by rememberSaveable { mutableStateOf(CronJobsListFilter.All.name) }
  val filter = CronJobsListFilter.valueOf(filterName)
  val visibleJobs = filterCronJobs(cronJobs, query, filter)
  selectedJobId?.let { jobId ->
    CronJobDetailSettingsScreen(
      viewModel = viewModel,
      jobId = jobId,
      jobName = cronJobs.firstOrNull { it.id == jobId }?.name,
      onBack = { selectedJobId = null },
    )
    return
  }

  SettingsRefreshOnConnect(isConnected) { viewModel.refreshCronJobs() }

  SettingsDetailFrame(
    subtitle = nativeString("Scheduled OpenClaw work from your gateway."),
    route = SettingsRoute.CronJobs,
    onBack = onBack,
    trailingAction = {
      ClawPlainIconButton(
        icon = Icons.Default.Refresh,
        contentDescription = if (cronRefreshing) nativeString("Refreshing") else nativeString("Refresh"),
        onClick = viewModel::refreshCronJobs,
        enabled = isConnected && !cronRefreshing,
      )
    },
  ) {
    CronSummaryStrip(
      rows =
        listOf(
          SettingsMetric(nativeString("Status"), if (cronStatus.enabled) nativeString("Enabled") else nativeString("Off")),
          SettingsMetric(nativeString("Automations"), cronStatus.jobs.toString()),
          SettingsMetric(nativeString("Next Wake"), formatCronWake(cronStatus.nextWakeAtMs)),
        ),
    )
    ClawTextField(
      value = query,
      onValueChange = { query = it },
      placeholder = nativeString("Search automations"),
      label = nativeString("Search"),
      enabled = isConnected,
    )
    ClawSegmentedControl(
      options = CronJobsListFilter.entries,
      selected = filter,
      onSelect = { filterName = it.name },
      modifier = Modifier.fillMaxWidth(),
      enabledOptions = if (isConnected) CronJobsListFilter.entries.toSet() else emptySet(),
      optionLabel = CronJobsListFilter::label,
    )
    Text(
      text = nativeString("Open an automation to inspect its configuration and run history. Admin-scoped connections can also run, edit, enable, disable, or delete it."),
      style = ClawTheme.type.caption,
      color = ClawTheme.colors.textMuted,
    )
    cronErrorText?.let { errorText ->
      SettingsMessagePanel(text = errorText, color = ClawTheme.colors.warning)
    }
    when {
      !isConnected -> {
        SettingsMessagePanel(text = nativeString("Connect the gateway to load automations."))
      }

      cronJobs.isEmpty() -> {
        SettingsMessagePanel(
          title = nativeString("No automations yet."),
          text = nativeString("Scheduled work created on the gateway will appear here."),
        )
      }

      visibleJobs.isEmpty() -> {
        SettingsMessagePanel(text = nativeString("No matching automations."))
      }

      else -> {
        ClawListPanel(items = visibleJobs) { job ->
          CronJobListRow(job = job, onClick = { selectedJobId = job.id })
        }
      }
    }
  }
}

@Composable
private fun CronSummaryStrip(rows: List<SettingsMetric>) {
  ClawPanel {
    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xs)) {
      rows.forEach { row ->
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
          Text(text = row.title, style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted, maxLines = 1)
          Text(text = row.value, style = ClawTheme.type.label, color = ClawTheme.colors.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
      }
    }
  }
}

@Composable
internal fun CronJobDetailSettingsScreen(
  viewModel: MainViewModel,
  jobId: String,
  jobName: String?,
  onBack: () -> Unit,
) {
  fun leaveDetail() {
    viewModel.cronEditorDraftMemory.clear(jobId)
    viewModel.dismissCronActionNotice(jobId)
    onBack()
  }
  BackHandler(onBack = ::leaveDetail)

  val detailState by viewModel.cronJobDetailState.collectAsState()
  val historyState by viewModel.cronRunHistoryState.collectAsState()
  val actionState by viewModel.cronActionState.collectAsState()
  val pendingCronRunJobIds by viewModel.pendingCronRunJobIds.collectAsState()
  val operatorAdminScopeAvailable by viewModel.operatorAdminScopeAvailable.collectAsState()
  val isConnected by viewModel.isConnected.collectAsState()
  val activity = LocalActivity.current

  DisposableEffect(activity, viewModel, jobId) {
    onDispose {
      viewModel.clearCronJobDetail()
      if (cronDetailDisposalClearsTransientState(activity?.isChangingConfigurations == true)) {
        viewModel.cronEditorDraftMemory.clear(jobId)
        viewModel.dismissCronActionNotice(jobId)
      }
    }
  }

  LaunchedEffect(isConnected, jobId) {
    if (isConnected) {
      viewModel.loadCronJobDetail(jobId)
    }
  }

  val current = (detailState as? GatewayCronJobDetailState.Loaded)?.job?.takeIf { it.id == jobId }
  var editorDraft by remember(viewModel, jobId) {
    mutableStateOf(viewModel.cronEditorDraftMemory.get(jobId))
  }
  var restoredDraftNeedsActionCheck by remember(viewModel, jobId) {
    mutableStateOf(editorDraft?.savePending == true)
  }

  fun updateEditorDraft(value: CronEditorDraftState?) {
    editorDraft = value
    viewModel.cronEditorDraftMemory.set(jobId, value)
  }
  LaunchedEffect(isConnected, actionState, restoredDraftNeedsActionCheck) {
    if (restoredDraftNeedsActionCheck) {
      updateEditorDraft(
        editorDraft?.reconcileRestoredAction(
          isConnected = isConnected,
          jobId = jobId,
          actionState = actionState,
        ),
      )
      restoredDraftNeedsActionCheck = false
    }
  }
  LaunchedEffect(isConnected) {
    if (!isConnected) updateEditorDraft(editorDraft?.saveAborted())
  }
  LaunchedEffect(current) {
    current?.let { job ->
      updateEditorDraft(editorDraft?.observeJob(job) ?: CronEditorDraftState.from(job))
    }
  }
  LaunchedEffect(actionState, current) {
    val notice = actionState as? GatewayCronActionState.Notice
    if (notice?.id == jobId) {
      val observed = editorDraft?.observeSaveNotice(notice.kind)
      updateEditorDraft(
        current?.let { job ->
          observed?.observeJob(job) ?: CronEditorDraftState.from(job)
        } ?: observed,
      )
    }
  }
  val loading = (detailState as? GatewayCronJobDetailState.Loading)?.id == jobId
  val errorText = (detailState as? GatewayCronJobDetailState.Error)?.takeIf { it.id == jobId }?.message
  val deleted =
    (actionState as? GatewayCronActionState.Notice)
      ?.takeIf { it.id == jobId }
      ?.deleted == true

  LaunchedEffect(deleted) {
    if (deleted) leaveDetail()
  }
  SettingsDetailFrame(
    title = current?.name ?: jobName ?: nativeString("Automation"),
    subtitle = nativeString("Inspect and manage scheduled gateway work."),
    route = SettingsRoute.CronJobs,
    onBack = ::leaveDetail,
  ) {
    ClawSecondaryButton(
      text = if (loading) nativeString("Refreshing") else nativeString("Refresh"),
      onClick = { viewModel.loadCronJobDetail(jobId) },
      enabled =
        cronDetailRefreshEnabled(
          isConnected = isConnected,
          loading = loading,
          hasCurrentJob = current != null,
          draftRequiresResolution = editorDraft?.requiresResolution == true,
          saveSucceeded = editorDraft?.saveSucceeded == true,
        ),
      modifier = Modifier.fillMaxWidth(),
    )

    when {
      !isConnected -> {
        SettingsMessagePanel(text = nativeString("Connect the gateway to inspect automations."))
      }

      errorText != null -> {
        SettingsMessagePanel(text = errorText.resolveNativeTextResource(), color = ClawTheme.colors.warning)
      }

      current == null -> {
        SettingsMessagePanel(text = if (loading) nativeString("Loading automation…") else nativeString("Automation not loaded."))
      }

      else -> {
        CronJobManagementPanel(
          job = current,
          editorDraft = editorDraft ?: CronEditorDraftState.from(current),
          onEditorDraftChange = ::updateEditorDraft,
          historyState = historyState,
          actionState = actionState,
          runPending = jobId in pendingCronRunJobIds,
          operatorAdminScopeAvailable = operatorAdminScopeAvailable,
          onRun = { viewModel.runCronJob(current.id) },
          onToggleEnabled = {
            viewModel.setCronJobEnabled(id = current.id, enabled = !current.enabled)
          },
          onSave = { edit -> viewModel.updateCronJob(original = current, edit = edit) },
          onRefreshHistory = { viewModel.refreshCronRunHistory(current.id) },
          onDelete = { viewModel.deleteCronJob(current.id) },
        )
        CronJobDetailPanel(job = current)
      }
    }
  }
}

internal fun cronDetailRefreshEnabled(
  isConnected: Boolean,
  loading: Boolean,
  hasCurrentJob: Boolean,
  draftRequiresResolution: Boolean,
  saveSucceeded: Boolean,
): Boolean =
  isConnected &&
    !loading &&
    (!hasCurrentJob || !draftRequiresResolution || saveSucceeded)

internal fun cronDetailDisposalClearsTransientState(isChangingConfigurations: Boolean): Boolean = !isChangingConfigurations

@Composable
private fun CronJobListRow(
  job: GatewayCronJobSummary,
  onClick: () -> Unit,
) {
  ClawListItem(
    title = job.name,
    subtitle = cronJobSubtitle(job),
    modifier = Modifier.clickable(onClickLabel = nativeString("Open automation detail"), onClick = onClick),
    leading = { ClawIconBadge(icon = SettingsRoute.CronJobs.icon) },
    trailing = {
      Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        ClawStatusPill(text = cronJobStatusText(job.enabled, job.lastRunStatus), status = cronJobStatus(job))
        Icon(imageVector = Icons.AutoMirrored.Filled.KeyboardArrowRight, contentDescription = null, modifier = Modifier.size(17.dp), tint = ClawTheme.colors.textSubtle)
      }
    },
  )
}

@Composable
private fun CronJobDetailPanel(job: GatewayCronJobDetail) {
  SettingsMetricPanel(
    rows =
      listOf(
        SettingsMetric(nativeString("Status"), if (job.enabled) nativeString("Enabled") else nativeString("Off")),
        SettingsMetric(nativeString("Schedule"), job.scheduleLabel.resolveNativeTextResource()),
        SettingsMetric(nativeString("Next Wake"), formatCronWake(job.nextRunAtMs)),
        SettingsMetric(nativeString("Last Run"), formatCronTimestamp(job.lastRunAtMs)),
      ),
  )
  CronJobFieldsPanel(
    rows =
      listOf(
        SettingsMetric("ID", job.id, copyable = true),
        SettingsMetric(nativeString("Description"), job.description.ifBlank { nativeString("None") }),
        SettingsMetric(nativeString("Schedule Detail"), job.scheduleDetail.resolveNativeTextResource()),
        SettingsMetric(nativeString("Session Target"), cronSessionTargetLabel(job.sessionTarget)),
        SettingsMetric(nativeString("Wake Mode"), cronWakeModeLabel(job.wakeMode)),
        SettingsMetric(nativeString("Delete After Run"), if (job.deleteAfterRun) nativeString("Yes") else nativeString("No")),
        SettingsMetric(nativeString("Payload"), job.payloadLabel.resolveNativeTextResource()),
        SettingsMetric(nativeString("Delivery"), job.deliveryLabel.resolveNativeTextResource()),
        SettingsMetric(nativeString("Failure Alert"), job.failureAlertLabel.resolveNativeTextResource()),
        SettingsMetric(nativeString("Created"), formatCronTimestamp(job.createdAtMs)),
        SettingsMetric(nativeString("Updated"), formatCronTimestamp(job.updatedAtMs)),
        SettingsMetric(nativeString("Running Since"), formatCronTimestamp(job.runningAtMs)),
        SettingsMetric(nativeString("Last Status"), cronJobStatusText(job.enabled, job.lastRunStatus)),
        SettingsMetric(
          nativeString("Last Duration"),
          job.lastDurationMs?.let { durationMs -> nativeString("\${durationMs}ms", durationMs) } ?: nativeString("None"),
        ),
        SettingsMetric(nativeString("Consecutive Errors"), job.consecutiveErrors?.toString() ?: "0"),
        SettingsMetric(nativeString("Consecutive Skips"), job.consecutiveSkipped?.toString() ?: "0"),
        SettingsMetric(nativeString("Delivery Status"), cronJobDeliveryStatusText(job.lastDeliveryStatus)),
      ),
  )
  job.payloadText?.let { text ->
    CronJobTextPanel(title = cronPayloadTextTitle(job), text = text)
  }
  job.lastError?.let { text ->
    CronJobTextPanel(title = nativeString("Last Error"), text = text, warning = true)
  }
  job.lastDeliveryError?.let { text ->
    CronJobTextPanel(title = nativeString("Delivery Error"), text = text, warning = true)
  }
}

internal fun cronJobDeliveryStatusText(status: String?): String = status?.let(::cronDeliveryStatusLabel) ?: nativeString("None")

@Composable
private fun CronJobFieldsPanel(rows: List<SettingsMetric>) {
  val context = LocalContext.current
  ClawPanel(contentPadding = PaddingValues(horizontal = 14.dp, vertical = 4.dp)) {
    ClawSeparatedColumn(items = rows) { row ->
      val rowModifier =
        Modifier
          .fillMaxWidth()
          .heightIn(min = 46.dp)
          .copySettingsMetric(row, context)
          .padding(vertical = 6.dp)
      Row(modifier = rowModifier, horizontalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs), verticalAlignment = Alignment.Top) {
        Text(text = row.title, style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted, modifier = Modifier.weight(0.42f), maxLines = 2, overflow = TextOverflow.Ellipsis)
        Column(modifier = Modifier.weight(0.58f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
          Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(
              text = row.value,
              style = ClawTheme.type.caption,
              color = ClawTheme.colors.text,
              modifier = Modifier.weight(1f),
              maxLines = 3,
              overflow = TextOverflow.Ellipsis,
            )
            if (row.copyable) {
              Icon(imageVector = Icons.Default.ContentCopy, contentDescription = null, modifier = Modifier.size(14.dp), tint = ClawTheme.colors.text)
            }
          }
          if (row.copyable) {
            Text(text = nativeString("Tap to copy"), style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
          }
        }
      }
    }
  }
}

@Composable
private fun CronJobTextPanel(
  title: String,
  text: String,
  warning: Boolean = false,
) {
  ClawPanel(verticalArrangement = Arrangement.spacedBy(5.dp)) {
    Text(text = title, style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
    Text(
      text = text,
      style = ClawTheme.type.body,
      color = if (warning) ClawTheme.colors.warning else ClawTheme.colors.text,
    )
  }
}

internal fun cronSessionTargetLabel(target: String): String =
  when (target) {
    "main" -> nativeString("Main")
    "isolated" -> nativeString("Isolated")
    "current" -> nativeString("Current")
    else -> target
  }

private fun cronJobSubtitle(job: GatewayCronJobSummary): String =
  nativeString(
    "\${job.scheduleLabel} · \${formatCronWake(job.nextRunAtMs)} · \${job.promptPreview}",
    job.scheduleLabel.resolveNativeText(),
    formatCronWake(job.nextRunAtMs),
    job.promptPreview.resolveNativeText(),
  )

internal enum class CronJobsListFilter {
  All,
  Active,
  Paused,
  ;

  val label: String
    get() =
      when (this) {
        All -> nativeString("All")
        Active -> nativeString("Active")
        Paused -> nativeString("Paused")
      }
}

internal fun filterCronJobs(
  jobs: List<GatewayCronJobSummary>,
  rawQuery: String,
  filter: CronJobsListFilter,
): List<GatewayCronJobSummary> {
  val query = rawQuery.trim()
  return jobs.filter { job ->
    val statusMatches =
      when (filter) {
        CronJobsListFilter.All -> true
        CronJobsListFilter.Active -> job.enabled
        CronJobsListFilter.Paused -> !job.enabled
      }
    statusMatches &&
      (
        query.isEmpty() ||
          listOf(job.name, job.scheduleLabel.resolveNativeText(), job.promptPreview.resolveNativeText())
            .any { it.contains(query, ignoreCase = true) }
      )
  }
}

private fun cronJobStatusText(
  enabled: Boolean,
  lastRunStatus: String?,
): String {
  if (!enabled) return nativeString("Off")
  return when (lastRunStatus?.lowercase()) {
    "error" -> nativeString("Issue")
    "ok" -> "OK"
    "skipped" -> nativeString("Skipped")
    else -> nativeString("Ready")
  }
}

private fun cronJobStatus(job: GatewayCronJobSummary): ClawStatus {
  if (!job.enabled) return ClawStatus.Neutral
  return when (job.lastRunStatus?.lowercase()) {
    "error" -> ClawStatus.Danger
    "skipped" -> ClawStatus.Warning
    else -> ClawStatus.Success
  }
}

private fun cronPayloadTextTitle(job: GatewayCronJobDetail): String =
  when (job.payloadKind) {
    "systemEvent" -> nativeString("System Event Text")
    "agentTurn" -> nativeString("Agent Prompt")
    "command" -> nativeString("Command")
    "script" -> nativeString("Script")
    else -> nativeString("Payload Text")
  }

internal fun formatCronWake(
  timeMs: Long?,
  nowMs: Long = System.currentTimeMillis(),
): String {
  val target = timeMs ?: return nativeString("None")
  val deltaMs = target - nowMs
  if (deltaMs <= 0) return nativeString("Due")
  val minutes = deltaMs / 60_000L
  val hours = minutes / 60L
  val days = hours / 24L
  return when {
    days > 0 -> nativeString("\${days}d", days)
    hours > 0 -> nativeString("\${hours}h", hours)
    minutes > 0 -> nativeString("\${minutes}m", minutes)
    else -> nativeString("Soon")
  }
}

internal fun formatCronTimestamp(timeMs: Long?): String {
  val value = timeMs ?: return nativeString("None")
  return DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT).format(Date(value))
}
