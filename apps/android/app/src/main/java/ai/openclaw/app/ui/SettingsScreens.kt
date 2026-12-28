package ai.openclaw.app.ui

import ai.openclaw.app.AndroidLicenseNotice
import ai.openclaw.app.AppLanguage
import ai.openclaw.app.AppearanceTextScale
import ai.openclaw.app.AppearanceThemeFamily
import ai.openclaw.app.AppearanceThemeMode
import ai.openclaw.app.BuildConfig
import ai.openclaw.app.CronEditorDraftState
import ai.openclaw.app.GatewayAgentSummary
import ai.openclaw.app.GatewayApprovalKind
import ai.openclaw.app.GatewayCronActionState
import ai.openclaw.app.GatewayCronJobDetail
import ai.openclaw.app.GatewayCronJobDetailState
import ai.openclaw.app.GatewayCronJobSummary
import ai.openclaw.app.GatewayExecApprovalNotice
import ai.openclaw.app.GatewayExecApprovalSummary
import ai.openclaw.app.GatewaySummaryState
import ai.openclaw.app.GatewayTalkSetupReadiness
import ai.openclaw.app.GatewayTalkSetupState
import ai.openclaw.app.GatewayUsageProviderSummary
import ai.openclaw.app.LocationMode
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.NotificationPackageFilterMode
import ai.openclaw.app.SensitiveFeatureConfig
import ai.openclaw.app.TalkLaunchRoute
import ai.openclaw.app.VoiceCaptureMode
import ai.openclaw.app.appLanguageRowSubtitle
import ai.openclaw.app.appearanceAccentPalette
import ai.openclaw.app.appearanceAccentPreferenceValue
import ai.openclaw.app.chat.ChatPendingToolCall
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.currentAppLanguage
import ai.openclaw.app.currentSystemLanguageTag
import ai.openclaw.app.formatLocalHourMinute
import ai.openclaw.app.gateway.GatewayEndpoint
import ai.openclaw.app.gateway.GatewayProxyCredentials
import ai.openclaw.app.gateway.GatewayProxySaveResult
import ai.openclaw.app.gateway.browserOrigin
import ai.openclaw.app.gatewayExecApprovalTextForDisplay
import ai.openclaw.app.gatewayTalkSetupDescription
import ai.openclaw.app.gatewayTalkSetupStatusText
import ai.openclaw.app.hasPermission
import ai.openclaw.app.hasPhotoReadPermission
import ai.openclaw.app.i18n.NativeText
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.resolveNativeText
import ai.openclaw.app.i18n.resolveNativeTextResource
import ai.openclaw.app.isReady
import ai.openclaw.app.loadAndroidLicenseNotices
import ai.openclaw.app.locationModeAfterBackgroundSettings
import ai.openclaw.app.manualGatewayEndpoint
import ai.openclaw.app.node.DeviceNotificationListenerService
import ai.openclaw.app.parseLocalHourMinute
import ai.openclaw.app.photoReadPermissionsForRequest
import ai.openclaw.app.reconcileRestoredAction
import ai.openclaw.app.setAppLanguage
import ai.openclaw.app.ui.chat.isOnDeviceDictationAvailable
import ai.openclaw.app.ui.chat.questionCountdown
import ai.openclaw.app.ui.design.ClawAgentAvatar
import ai.openclaw.app.ui.design.ClawIconBadge
import ai.openclaw.app.ui.design.ClawListItem
import ai.openclaw.app.ui.design.ClawListPanel
import ai.openclaw.app.ui.design.ClawPanel
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawScaffold
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawSegmentedControl
import ai.openclaw.app.ui.design.ClawSeparatedColumn
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawStatusPill
import ai.openclaw.app.ui.design.ClawTextBadge
import ai.openclaw.app.ui.design.ClawTextField
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.OpenClawMascot
import ai.openclaw.app.ui.design.TalkWaveform
import ai.openclaw.app.ui.design.TalkWaveformPhase
import ai.openclaw.app.ui.design.agentAvatarSource
import ai.openclaw.app.ui.design.badgeInitials
import ai.openclaw.app.uppercaseFirstGraphemeOrNull
import ai.openclaw.app.voice.AudioInputDeviceOption
import ai.openclaw.app.voice.TalkChime
import ai.openclaw.app.voice.VoiceWakePreferences
import ai.openclaw.app.voice.audioInputDeviceOptionFromKey
import android.Manifest
import android.content.Context
import android.content.Intent
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.media.ToneGenerator
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import androidx.activity.compose.BackHandler
import androidx.activity.compose.LocalActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.automirrored.filled.OpenInNew
import androidx.compose.material.icons.automirrored.filled.VolumeUp
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Bolt
import androidx.compose.material.icons.filled.CameraAlt
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Cloud
import androidx.compose.material.icons.filled.ContentCopy
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.GraphicEq
import androidx.compose.material.icons.filled.Image
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material.icons.filled.Language
import androidx.compose.material.icons.filled.LocationOn
import androidx.compose.material.icons.filled.Mic
import androidx.compose.material.icons.filled.Notifications
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.QrCode2
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Schedule
import androidx.compose.material.icons.filled.Storage
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TimeInput
import androidx.compose.material3.TimePicker
import androidx.compose.material3.TimePickerDialog
import androidx.compose.material3.TimePickerDialogDefaults
import androidx.compose.material3.TimePickerDisplayMode
import androidx.compose.material3.minimumInteractiveComponentSize
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.material3.rememberTimePickerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.compose.LocalLifecycleOwner
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.text.DateFormat
import java.util.Date
import java.util.Locale
import android.text.format.DateFormat as AndroidDateFormat

@Composable
internal fun SettingsDetailScreen(
  viewModel: MainViewModel,
  route: SettingsRoute,
  onBack: () -> Unit,
) {
  when (route) {
    SettingsRoute.Home -> Unit
    SettingsRoute.Profile -> ProfileSettingsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.Voice -> VoiceSettingsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.Agents -> AgentsSettingsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.ProvidersModels -> ProvidersModelsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.Approvals -> ApprovalsSettingsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.CronJobs -> CronJobsSettingsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.Usage -> UsageSettingsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.Skills -> SkillsSettingsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.SystemAgent -> SystemAgentSettingsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.NodesDevices -> NodesDevicesSettingsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.Channels -> ChannelsSettingsScreen(state = viewModel.channelsState.collectAsState().value, isConnected = viewModel.isConnected.collectAsState().value, onRefresh = viewModel::refreshChannels, onBack = onBack)
    SettingsRoute.Terminal -> TerminalSettingsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.Desktop -> DesktopScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.Notifications -> NotificationSettingsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.PhoneCapabilities -> PhoneCapabilitiesScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.Gateway -> GatewaySettingsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.Appearance -> AppearanceSettingsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.Health -> HealthLogsSettingsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.About -> AboutSettingsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.Licenses -> LicensesSettingsScreen(onBack = onBack)
  }
}

@Composable
private fun UsageSettingsScreen(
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

@Composable
private fun CronJobsSettingsScreen(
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
private fun CronJobDetailSettingsScreen(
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
private fun AgentsSettingsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
) {
  val agents by viewModel.gatewayAgents.collectAsState()
  val defaultAgentId by viewModel.gatewayDefaultAgentId.collectAsState()
  val isConnected by viewModel.isConnected.collectAsState()

  SettingsRefreshOnConnect(isConnected) { viewModel.refreshAgents() }

  SettingsDetailFrame(subtitle = nativeString("Choose and inspect the assistants available on this gateway."), route = SettingsRoute.Agents, onBack = onBack) {
    SettingsMetricPanel(
      rows =
        listOf(
          SettingsMetric(nativeString("Available"), agents.size.toString()),
          SettingsMetric(nativeString("Default"), defaultAgentName(agents, defaultAgentId)),
        ),
    )
    when {
      !isConnected -> {
        SettingsMessagePanel(text = nativeString("Connect the gateway to load agents."))
      }

      agents.isEmpty() -> {
        SettingsMessagePanel(text = nativeString("No agents loaded yet."))
      }

      else -> {
        ClawListPanel(items = agents) { agent ->
          AgentListRow(agent = agent, isDefault = agent.id == defaultAgentId)
        }
      }
    }
  }
}

@Composable
private fun ApprovalsSettingsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
) {
  val isConnected by viewModel.isConnected.collectAsState()
  val inbox by viewModel.execApprovalInbox.collectAsState()
  val pendingToolCalls by viewModel.chatPendingToolCalls.collectAsState()
  val pendingRunCount by viewModel.pendingRunCount.collectAsState()
  val issueCount = inbox.approvals.count { it.errorText != null } + pendingToolCalls.count { it.isError == true }

  SettingsRefreshOnConnect(isConnected) { viewModel.refreshExecApprovals() }

  SettingsDetailFrame(subtitle = nativeString("Review actions that need your attention."), route = SettingsRoute.Approvals, onBack = onBack) {
    SettingsMetricPanel(
      rows =
        listOf(
          SettingsMetric(nativeString("Gateway Pending"), inbox.approvals.size.toString()),
          SettingsMetric(nativeString("Thread Activity"), pendingToolCalls.size.toString()),
          SettingsMetric(nativeString("Issues"), issueCount.toString()),
          SettingsMetric(nativeString("Active Runs"), pendingRunCount.toString()),
        ),
    )
    ClawSecondaryButton(
      text = if (inbox.refreshing) nativeString("Refreshing") else nativeString("Refresh"),
      onClick = viewModel::refreshExecApprovals,
      enabled = isConnected && !inbox.refreshing,
      modifier = Modifier.fillMaxWidth(),
    )
    inbox.errorText?.let { errorText ->
      SettingsMessagePanel(text = gatewayExecApprovalTextForDisplay(errorText), color = ClawTheme.colors.warning)
    }
    // The inbox publishes terminal notices with their cards retired in the same snapshot.
    // Keep the banner independent of remaining cards until the user dismisses it.
    inbox.notice?.let { notice ->
      ExecApprovalNotice(notice = notice, onDismiss = { viewModel.dismissExecApprovalsNotice(notice) })
    }
    if (!isConnected) {
      SettingsMessagePanel(
        title = nativeString("Gateway disconnected."),
        text = nativeString("Connect the gateway to load approval requests in the app."),
      )
    } else if (inbox.approvals.isEmpty()) {
      SettingsMessagePanel(
        title = nativeString("No gateway approvals."),
        text = nativeString("Approval requests will appear here while this phone is connected."),
      )
    } else {
      Column(verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs)) {
        inbox.approvals.forEach { approval ->
          ExecApprovalCard(approval = approval, onResolve = viewModel::resolveExecApproval)
        }
      }
    }
    if (pendingToolCalls.isNotEmpty()) {
      Text(text = nativeString("Thread activity"), style = ClawTheme.type.section, color = ClawTheme.colors.text)
      Text(text = nativeString("Chat tool calls waiting in the active thread remain visible here."), style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
      ClawListPanel(items = pendingToolCalls) { toolCall ->
        ApprovalListRow(toolCall = toolCall)
      }
    }
  }
}

@Composable
private fun ProfileSettingsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
) {
  val displayName by viewModel.displayName.collectAsState()
  var draft by remember(displayName) { mutableStateOf(displayName.ifBlank { "OpenClaw" }) }

  SettingsDetailFrame(subtitle = nativeString("How this phone appears to OpenClaw."), route = SettingsRoute.Profile, onBack = onBack) {
    ClawPanel(verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs)) {
      ClawTextField(value = draft, onValueChange = { draft = it }, placeholder = nativeString("Device name"))
      ClawPrimaryButton(text = nativeString("Save Profile"), onClick = { viewModel.setDisplayName(draft) }, enabled = draft.isNotBlank())
    }
  }
}

@Composable
private fun VoiceSettingsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
) {
  val context = LocalContext.current
  val dictationAvailable = remember(context) { isOnDeviceDictationAvailable(context) }
  val speakerEnabled by viewModel.speakerEnabled.collectAsState()
  val preferredAudioInputDevice by viewModel.preferredAudioInputDevice.collectAsState()
  val voiceCaptureMode by viewModel.voiceCaptureMode.collectAsState()
  val activeAudioInputDevicePreference by viewModel.activeAudioInputDevicePreference.collectAsState()
  val isConnected by viewModel.isConnected.collectAsState()
  val talkSetupReadiness by viewModel.talkSetupReadiness.collectAsState()
  val voiceWakeEnabled by viewModel.voiceWakeEnabled.collectAsState()
  val voiceWakeAvailable by viewModel.voiceWakeAvailable.collectAsState()
  val voiceWakeIsListening by viewModel.voiceWakeIsListening.collectAsState()
  val voiceWakeStatusText by viewModel.voiceWakeStatusText.collectAsState()
  val voiceWakeWords by viewModel.voiceWakeWords.collectAsState()
  val voiceWakeLastCommand by viewModel.voiceWakeLastTriggeredCommand.collectAsState()
  val voiceWakeWordsSaving by viewModel.voiceWakeWordsSaving.collectAsState()
  val voiceWakeWordsNoticeText by viewModel.voiceWakeWordsNoticeText.collectAsState()
  val activeGatewayStableId by viewModel.activeGatewayStableId.collectAsState()
  var wakeWordDrafts by remember(activeGatewayStableId, voiceWakeWords) {
    mutableStateOf(voiceWakeWords)
  }
  var audioInputDevices by remember { mutableStateOf<List<AudioInputDeviceOption>>(emptyList()) }
  val audioInputDevicePending =
    voiceCaptureMode != VoiceCaptureMode.Off && preferredAudioInputDevice != activeAudioInputDevicePreference

  val microphonePermissionLauncher =
    rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
      viewModel.refreshVoiceWakePermission()
      if (granted) viewModel.setVoiceWakeEnabled(true)
    }

  fun setVoiceWake(checked: Boolean) {
    if (!checked) {
      viewModel.setVoiceWakeEnabled(false)
    } else if (context.hasPermission(Manifest.permission.RECORD_AUDIO)) {
      viewModel.refreshVoiceWakePermission()
      viewModel.setVoiceWakeEnabled(true)
    } else {
      microphonePermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
    }
  }

  SettingsRefreshOnConnect(isConnected) { viewModel.refreshTalkSetupReadiness() }

  DisposableEffect(viewModel) {
    val observer = viewModel.observeAudioInputDevices { devices -> audioInputDevices = devices }
    onDispose { observer.close() }
  }

  SettingsDetailFrame(subtitle = nativeString("Configure wake words, talk, and playback."), route = SettingsRoute.Voice, onBack = onBack) {
    Column(verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs)) {
      Text(text = nativeString("Voice Wake"), style = ClawTheme.type.section, color = ClawTheme.colors.text)
      SettingsTogglePanel(
        rows =
          listOf(
            SettingsToggleRow(
              title = nativeString("Listen for wake words"),
              subtitle =
                if (voiceWakeAvailable) {
                  nativeString("Runs on-device, including in the background while the node service has microphone access.")
                } else {
                  nativeString("On-device speech recognition is unavailable.")
                },
              icon = Icons.Default.Mic,
              checked = voiceWakeEnabled,
              onCheckedChange = ::setVoiceWake,
              enabled = voiceWakeAvailable || voiceWakeEnabled,
            ),
          ),
      )
      VoiceSetupActionRow(
        title = nativeString("Wake listener"),
        subtitle =
          voiceWakeLastCommand?.let { command -> nativeString("Last command: \$command", command) }
            ?: nativeString("Pauses during other voice activity."),
        icon = Icons.Default.GraphicEq,
        statusText = voiceWakeStatusText,
        ready = voiceWakeIsListening,
      )
      ClawPanel(verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs)) {
        Text(text = nativeString("Wake words"), style = ClawTheme.type.section, color = ClawTheme.colors.text)
        Text(
          text = nativeString("Add one wake word or phrase per field. Then say one before your command."),
          style = ClawTheme.type.body,
          color = ClawTheme.colors.textMuted,
        )
        wakeWordDrafts.forEachIndexed { index, value ->
          Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
          ) {
            ClawTextField(
              value = value,
              onValueChange = { updated ->
                wakeWordDrafts = wakeWordDrafts.toMutableList().also { it[index] = updated }
              },
              placeholder = nativeString("Wake word or phrase"),
              enabled = voiceWakeAvailable && !voiceWakeWordsSaving,
              modifier = Modifier.weight(1f),
            )
            if (voiceWakeAvailable && !voiceWakeWordsSaving && wakeWordDrafts.size > 1) {
              ClawPlainIconButton(
                icon = Icons.Default.Delete,
                contentDescription = nativeString("Remove wake phrase"),
                onClick = {
                  wakeWordDrafts = wakeWordDrafts.filterIndexed { draftIndex, _ -> draftIndex != index }
                },
              )
            }
          }
        }
        ClawSecondaryButton(
          text = nativeString("Add wake phrase"),
          onClick = { wakeWordDrafts = wakeWordDrafts + "" },
          enabled = voiceWakeAvailable && !voiceWakeWordsSaving && wakeWordDrafts.size < VoiceWakePreferences.maxWords,
          icon = Icons.Default.Add,
          modifier = Modifier.fillMaxWidth(),
        )
        ClawSecondaryButton(
          text = if (voiceWakeWordsSaving) nativeString("Saving…") else nativeString("Save wake words"),
          onClick = { viewModel.setVoiceWakeWords(wakeWordDrafts) },
          enabled = voiceWakeAvailable && isConnected && !voiceWakeWordsSaving && wakeWordDrafts.any(String::isNotBlank),
          modifier = Modifier.fillMaxWidth(),
        )
        (voiceWakeWordsNoticeText ?: if (!isConnected) nativeString("Connect to a Gateway to save wake words") else null)?.let { notice ->
          Text(text = notice, style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
        }
      }
      Text(text = nativeString("Talk Provider Setup"), style = ClawTheme.type.section, color = ClawTheme.colors.text)
      VoiceSetupReadinessRow(title = nativeString("Realtime Talk"), state = talkSetupReadiness.realtimeTalk, icon = Icons.Default.GraphicEq)
      Text(text = nativeString("Status chimes"), style = ClawTheme.type.section, color = ClawTheme.colors.text)
      SettingsTogglePanel(
        rows =
          TalkChime.entries.map { cue ->
            val checked by viewModel.talkChimeEnabled(cue).collectAsState()
            val (title, subtitle) =
              when (cue) {
                TalkChime.Listening -> nativeString("Listening") to nativeString("When Talk starts listening or you say a wake word and a command.")
                TalkChime.CallEnd -> nativeString("Call end") to nativeString("When a call ends normally.")
                TalkChime.ReadyForReply -> nativeString("Ready for reply") to nativeString("After a spoken reply in turn-based Talk. Realtime Talk is always listening.")
              }
            SettingsToggleRow(
              title = title,
              subtitle = subtitle,
              icon = Icons.AutoMirrored.Filled.VolumeUp,
              checked = checked,
              onCheckedChange = { viewModel.setTalkChimeEnabled(cue, it) },
              enabled = cue != TalkChime.ReadyForReply || talkSetupReadiness.talkLaunchRoute != TalkLaunchRoute.Realtime,
            )
          },
      )
      Text(text = nativeString("Microphone"), style = ClawTheme.type.section, color = ClawTheme.colors.text)
      VoiceSetupActionRow(
        title = nativeString("Dictation"),
        subtitle =
          if (dictationAvailable) {
            nativeString("On-device speech recognition is available.")
          } else {
            nativeString("On-device speech recognition is unavailable.")
          },
        icon = Icons.Default.Mic,
        statusText = if (dictationAvailable) nativeString("Available") else nativeString("Unavailable"),
        ready = dictationAvailable,
      )
      AudioInputDevicePanel(
        devices = audioInputDevices,
        preferredDeviceKey = preferredAudioInputDevice,
        preferencePending = audioInputDevicePending,
        onSelect = viewModel::setPreferredAudioInputDevice,
      )
      Text(text = nativeString("Audio Test"), style = ClawTheme.type.section, color = ClawTheme.colors.text)
      Text(text = nativeString("Check that OpenClaw can speak clearly on this phone."), style = ClawTheme.type.body, color = ClawTheme.colors.textMuted)
      SettingsWaveformPanel(active = speakerEnabled, onClick = ::playVoiceSetupTone)
      VoiceSetupActionRow(
        title = if (speakerEnabled) nativeString("Mute speaker") else nativeString("Enable speaker"),
        subtitle = if (speakerEnabled) nativeString("Replies play aloud") else nativeString("Assistant speech muted"),
        icon = Icons.AutoMirrored.Filled.VolumeUp,
        statusText = if (speakerEnabled) nativeString("On") else nativeString("Muted"),
        ready = speakerEnabled,
        onClick = { viewModel.setSpeakerEnabled(!speakerEnabled) },
      )
      ClawPrimaryButton(text = nativeString("Done"), onClick = onBack, modifier = Modifier.fillMaxWidth(), icon = Icons.Default.GraphicEq)
    }
  }
}

@Composable
private fun AudioInputDevicePanel(
  devices: List<AudioInputDeviceOption>,
  preferredDeviceKey: String?,
  preferencePending: Boolean,
  onSelect: (String?) -> Unit,
) {
  val preferredAvailable = devices.any { it.key == preferredDeviceKey }
  val unavailablePreferredDevice =
    preferredDeviceKey?.takeUnless { preferredAvailable }?.let(::audioInputDeviceOptionFromKey)
  ClawPanel(
    modifier = Modifier.selectableGroup(),
    verticalArrangement = Arrangement.spacedBy(4.dp),
  ) {
    AudioInputDeviceRow(
      title = nativeString("Automatic"),
      subtitle =
        if (preferredDeviceKey != null && !preferredAvailable) {
          nativeString("Preferred microphone unavailable; using automatic routing.")
        } else {
          nativeString("Prioritizes connected Bluetooth microphones.")
        },
      selected = preferredDeviceKey == null || !preferredAvailable,
      pending = preferencePending && preferredDeviceKey == null,
      onClick = { onSelect(null) },
    )
    unavailablePreferredDevice?.let { device ->
      HorizontalDivider(color = ClawTheme.colors.border)
      AudioInputDeviceRow(
        title = device.productName.ifBlank { nativeString("Preferred microphone") },
        subtitle = nativeString("Unavailable"),
        selected = false,
        pending = preferencePending,
        onClick = null,
      )
    }
    devices.forEach { device ->
      HorizontalDivider(color = ClawTheme.colors.border)
      val typeLabel = audioInputDeviceTypeLabel(device.type)
      AudioInputDeviceRow(
        title = device.productName.ifBlank { typeLabel },
        subtitle = typeLabel,
        selected = device.key == preferredDeviceKey,
        pending = preferencePending && device.key == preferredDeviceKey,
        onClick = { onSelect(device.key) },
      )
    }
  }
}

@Composable
private fun AudioInputDeviceRow(
  title: String,
  subtitle: String,
  selected: Boolean,
  pending: Boolean,
  onClick: (() -> Unit)?,
) {
  ClawListItem(
    title = title,
    subtitle = subtitle,
    metadata = nativeString("Next session").takeIf { pending },
    modifier =
      Modifier.selectable(
        selected = selected,
        enabled = onClick != null,
        role = Role.RadioButton,
        onClick = onClick ?: {},
      ),
    leading = { ClawIconBadge(Icons.Default.Mic) },
    trailing = if (selected) ({ Box(Modifier.clearAndSetSemantics {}) { SettingsSelectionCheck() } }) else null,
  )
}

@Composable
private fun audioInputDeviceTypeLabel(type: Int): String =
  when (type) {
    AudioDeviceInfo.TYPE_BUILTIN_MIC -> nativeString("Built-in microphone")

    AudioDeviceInfo.TYPE_BLUETOOTH_SCO -> nativeString("Bluetooth microphone")

    AudioDeviceInfo.TYPE_BLE_HEADSET -> nativeString("Bluetooth LE microphone")

    AudioDeviceInfo.TYPE_WIRED_HEADSET -> nativeString("Wired headset microphone")

    AudioDeviceInfo.TYPE_USB_DEVICE,
    AudioDeviceInfo.TYPE_USB_ACCESSORY,
    AudioDeviceInfo.TYPE_USB_HEADSET,
    -> nativeString("USB microphone")

    else -> nativeString("External microphone")
  }

@Composable
private fun VoiceSetupReadinessRow(
  title: String,
  state: GatewayTalkSetupState,
  icon: ImageVector,
) {
  VoiceSetupActionRow(
    title = title,
    subtitle = gatewayTalkSetupDescription(state),
    icon = icon,
    statusText = gatewayTalkSetupStatusText(state),
    ready = state.isReady,
  )
}

@Composable
private fun VoiceSetupActionRow(
  title: String,
  subtitle: String,
  icon: ImageVector,
  statusText: String,
  ready: Boolean,
  onClick: (() -> Unit)? = null,
) {
  val rowModifier = Modifier.fillMaxWidth().heightIn(min = 60.dp)
  Surface(
    onClick = onClick ?: {},
    enabled = onClick != null,
    modifier = rowModifier,
    shape = RoundedCornerShape(ClawTheme.radii.panel),
    color = ClawTheme.colors.surface,
    contentColor = ClawTheme.colors.text,
    border = BorderStroke(1.dp, ClawTheme.colors.border),
  ) {
    ClawListItem(
      title = title,
      subtitle = subtitle,
      modifier = Modifier.padding(horizontal = ClawTheme.spacing.xs),
      leading = {
        ClawIconBadge(
          icon = icon,
          size = ClawTheme.spacing.iconSlot,
          iconSize = ClawTheme.spacing.icon,
          color = ClawTheme.colors.canvas,
          borderColor = ClawTheme.colors.borderStrong,
        )
      },
      trailing = {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs)) {
          Box(
            modifier =
              Modifier
                .size(6.dp)
                .background(if (ready) ClawTheme.colors.success else ClawTheme.colors.textSubtle, CircleShape),
          )
          Text(text = statusText, style = ClawTheme.type.body, color = ClawTheme.colors.textMuted)
          if (onClick != null) {
            Icon(imageVector = Icons.AutoMirrored.Filled.KeyboardArrowRight, contentDescription = null, modifier = Modifier.size(16.dp), tint = ClawTheme.colors.textMuted)
          }
        }
      },
    )
  }
}

@Composable
private fun SettingsWaveformPanel(
  active: Boolean,
  onClick: () -> Unit,
) {
  Surface(
    onClick = onClick,
    modifier = Modifier.fillMaxWidth().height(64.dp),
    shape = RoundedCornerShape(ClawTheme.radii.panel),
    color = ClawTheme.colors.surface,
    contentColor = ClawTheme.colors.text,
    border = BorderStroke(1.dp, ClawTheme.colors.border),
  ) {
    Row(
      modifier = Modifier.fillMaxWidth().padding(horizontal = ClawTheme.spacing.sm),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs),
    ) {
      Icon(imageVector = Icons.Default.PlayArrow, contentDescription = nativeString("Play audio"), modifier = Modifier.size(ClawTheme.spacing.icon), tint = ClawTheme.colors.text)
      // Thinking is the preview phase: no capture runs on this screen, so the
      // synthetic swell demonstrates the animation without touching the mic.
      TalkWaveform(
        phase = if (active) TalkWaveformPhase.Thinking else TalkWaveformPhase.Idle,
        modifier = Modifier.weight(1f).height(40.dp),
      )
    }
  }
}

private fun playVoiceSetupTone() {
  val tone = ToneGenerator(AudioManager.STREAM_MUSIC, 80)
  tone.startTone(ToneGenerator.TONE_PROP_BEEP, 250)
  Handler(Looper.getMainLooper()).postDelayed({ tone.release() }, 300L)
}

private const val NOTIFICATION_PICKER_RESULT_LIMIT = 40

@Composable
private fun NotificationSettingsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
) {
  val context = LocalContext.current
  val lifecycleOwner = LocalLifecycleOwner.current
  val enabled by viewModel.notificationForwardingEnabled.collectAsState()
  val mode by viewModel.notificationForwardingMode.collectAsState()
  val packages by viewModel.notificationForwardingPackages.collectAsState()
  val quietEnabled by viewModel.notificationForwardingQuietHoursEnabled.collectAsState()
  val quietStart by viewModel.notificationForwardingQuietStart.collectAsState()
  val quietEnd by viewModel.notificationForwardingQuietEnd.collectAsState()
  val maxEventsPerMinute by viewModel.notificationForwardingMaxEventsPerMinute.collectAsState()
  val modeLabel = if (mode == NotificationPackageFilterMode.Blocklist) nativeString("Blocklist") else nativeString("Allowlist")
  val installedApps = remember(context, packages) { queryInstalledApps(context, packages) }
  var notificationPickerExpanded by remember { mutableStateOf(false) }
  var notificationAppSearch by remember { mutableStateOf("") }
  var notificationShowSystemApps by remember { mutableStateOf(false) }
  val filteredApps =
    remember(installedApps, packages, notificationAppSearch, notificationShowSystemApps) {
      filterNotificationAppsForPicker(
        apps = installedApps,
        selectedPackages = packages,
        query = notificationAppSearch,
        showSystemApps = notificationShowSystemApps,
      )
    }
  var listenerEnabled by remember { mutableStateOf(DeviceNotificationListenerService.isAccessEnabled(context)) }
  val sessions by viewModel.chatSessions.collectAsState()
  val activeGatewayStableId by viewModel.activeGatewayStableId.collectAsState()
  var alertSessionKey by remember(activeGatewayStableId) { mutableStateOf(viewModel.notificationForwardingSessionKey()) }
  var quietTimeTarget by rememberSaveable { mutableStateOf<QuietHoursTimeTarget?>(null) }

  RefreshOnResume(lifecycleOwner, context) {
    listenerEnabled = DeviceNotificationListenerService.isAccessEnabled(context)
  }

  val notificationPermissionLauncher =
    rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
      viewModel.setNotificationForwardingEnabled(granted && DeviceNotificationListenerService.isAccessEnabled(context))
    }

  fun setForwarding(checked: Boolean) {
    if (!checked) {
      viewModel.setNotificationForwardingEnabled(false)
      return
    }
    listenerEnabled = DeviceNotificationListenerService.isAccessEnabled(context)
    if (!listenerEnabled) {
      openNotificationListenerSettings(context)
      return
    }
    if (Build.VERSION.SDK_INT >= 33 && !context.hasPermission(Manifest.permission.POST_NOTIFICATIONS)) {
      notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
    } else {
      viewModel.setNotificationForwardingEnabled(true)
    }
  }

  SettingsDetailFrame(subtitle = nativeString("Choose what reaches OpenClaw."), route = SettingsRoute.Notifications, onBack = onBack) {
    SettingsTogglePanel(
      rows =
        listOf(
          SettingsToggleRow(
            nativeString("Forward Notifications"),
            when (mode) {
              NotificationPackageFilterMode.Blocklist -> nativeString("Send alert previews from unblocked apps to OpenClaw.")
              NotificationPackageFilterMode.Allowlist -> nativeString("Send alert previews only from apps you choose.")
            },
            Icons.Default.Notifications,
            enabled,
            ::setForwarding,
          ),
          SettingsToggleRow(
            nativeString("Quiet Hours"),
            nativeString("\$quietStart to \$quietEnd", quietStart, quietEnd),
            Icons.Default.Bolt,
            quietEnabled,
            onCheckedChange = { checked ->
              viewModel.setNotificationForwardingQuietHours(enabled = checked, start = quietStart, end = quietEnd)
            },
          ),
        ),
    )
    if (quietEnabled) {
      ClawPanel(verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs)) {
        QuietHoursTimeRow(
          title = nativeString("Start Time"),
          value = quietStart,
          onClick = { quietTimeTarget = QuietHoursTimeTarget.Start },
        )
        HorizontalDivider(color = ClawTheme.colors.border)
        QuietHoursTimeRow(
          title = nativeString("End Time"),
          value = quietEnd,
          onClick = { quietTimeTarget = QuietHoursTimeTarget.End },
        )
      }
    }
    SettingsMetricPanel(
      rows =
        listOf(
          SettingsMetric(nativeString("Policy"), modeLabel),
          SettingsMetric(nativeString("Selected Apps"), packages.size.toString()),
          SettingsMetric(nativeString("Rate Limit"), "$maxEventsPerMinute/min"),
          SettingsMetric(nativeString("Access"), if (listenerEnabled) nativeString("Granted") else nativeString("Setup")),
        ),
    )
    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
      ClawSecondaryButton(
        text = if (listenerEnabled) nativeString("Check Access") else nativeString("Open System Access"),
        onClick = {
          openNotificationListenerSettings(context)
        },
        modifier = Modifier.weight(1f),
      )
    }
    ClawPanel(verticalArrangement = Arrangement.spacedBy(8.dp)) {
      Text(text = nativeString("Forwarding Mode"), style = ClawTheme.type.section, color = ClawTheme.colors.text)
      ClawSegmentedControl(
        options = listOf(NotificationPackageFilterMode.Blocklist, NotificationPackageFilterMode.Allowlist),
        selected = mode,
        onSelect = viewModel::setNotificationForwardingMode,
        optionLabel = { if (it == NotificationPackageFilterMode.Blocklist) nativeString("Blocklist") else nativeString("Allowlist") },
      )
    }
    NotificationPackagePickerPanel(
      mode = mode,
      selectedPackages = packages,
      apps = filteredApps,
      search = notificationAppSearch,
      showSystemApps = notificationShowSystemApps,
      expanded = notificationPickerExpanded,
      onSearchChange = { notificationAppSearch = it },
      onShowSystemAppsChange = { notificationShowSystemApps = it },
      onExpandedChange = { notificationPickerExpanded = it },
      onPackageSelectionChange = { packageName, selected ->
        viewModel.setNotificationForwardingPackages(
          (if (selected) packages + packageName else packages - packageName).toList(),
        )
      },
    )
    if (activeGatewayStableId != null) {
      NotificationDestinationPanel(
        sessions = sessions,
        selectedKey = alertSessionKey,
        onSelectedKeyChange = { key ->
          viewModel.setNotificationForwardingSessionKey(key)
          alertSessionKey = viewModel.notificationForwardingSessionKey()
        },
      )
    }
  }
  quietTimeTarget?.let { target ->
    QuietHoursTimePickerDialog(
      title =
        when (target) {
          QuietHoursTimeTarget.Start -> nativeString("Start Time")
          QuietHoursTimeTarget.End -> nativeString("End Time")
        },
      initialValue = if (target == QuietHoursTimeTarget.Start) quietStart else quietEnd,
      onDismiss = { quietTimeTarget = null },
      onConfirm = { value ->
        val nextStart = if (target == QuietHoursTimeTarget.Start) value else quietStart
        val nextEnd = if (target == QuietHoursTimeTarget.End) value else quietEnd
        viewModel.setNotificationForwardingQuietHours(enabled = quietEnabled, start = nextStart, end = nextEnd)
        quietTimeTarget = null
      },
    )
  }
}

private enum class QuietHoursTimeTarget {
  Start,
  End,
}

@Composable
private fun QuietHoursTimeRow(
  title: String,
  value: String,
  onClick: () -> Unit,
) {
  ClawListItem(
    title = title,
    subtitle = value,
    leading = { ClawIconBadge(Icons.Default.Schedule) },
    trailing = {
      Icon(
        imageVector = Icons.AutoMirrored.Filled.KeyboardArrowRight,
        contentDescription = null,
        modifier = Modifier.size(17.dp),
        tint = ClawTheme.colors.textSubtle,
      )
    },
    onClick = onClick,
  )
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun QuietHoursTimePickerDialog(
  title: String,
  initialValue: String,
  onDismiss: () -> Unit,
  onConfirm: (String) -> Unit,
) {
  val context = LocalContext.current
  val initialMinutes = parseLocalHourMinute(initialValue) ?: 0
  val state =
    rememberTimePickerState(
      initialHour = initialMinutes / 60,
      initialMinute = initialMinutes % 60,
      is24Hour = AndroidDateFormat.is24HourFormat(context),
    )
  var displayMode by remember { mutableStateOf(TimePickerDisplayMode.Picker) }
  TimePickerDialog(
    onDismissRequest = onDismiss,
    title = {
      Text(
        text = title,
        style = ClawTheme.type.title,
        color = ClawTheme.colors.text,
        modifier = Modifier.padding(bottom = 20.dp),
      )
    },
    modeToggleButton = {
      TimePickerDialogDefaults.DisplayModeToggle(
        onDisplayModeChange = {
          displayMode =
            if (displayMode == TimePickerDisplayMode.Picker) {
              TimePickerDisplayMode.Input
            } else {
              TimePickerDisplayMode.Picker
            }
        },
        displayMode = displayMode,
      )
    },
    dismissButton = {
      TextButton(onClick = onDismiss) {
        Text(text = nativeString("Cancel"))
      }
    },
    confirmButton = {
      TextButton(onClick = { onConfirm(formatLocalHourMinute(state.hour, state.minute)) }) {
        Text(text = nativeString("Save"))
      }
    },
  ) {
    if (displayMode == TimePickerDisplayMode.Picker) {
      TimePicker(state = state)
    } else {
      TimeInput(state = state)
    }
  }
}

private fun subagentTitle(key: String): String? {
  val token = key.substringAfterLast(':')
  if (":subagent:" !in key || !uuidPattern.matches(token)) return null
  val shortId = token.take(8).uppercase(Locale.ROOT)
  return nativeString("Subagent · \$shortId", shortId)
}

private val uuidPattern = Regex("[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")

@Composable
private fun NotificationDestinationPanel(
  sessions: List<ChatSessionEntry>,
  selectedKey: String?,
  onSelectedKeyChange: (String?) -> Unit,
) {
  var expanded by remember { mutableStateOf(false) }
  val mainThread = nativeString("Main thread")
  val threadTitle: (ChatSessionEntry) -> String = { session ->
    sessionPresentationTitle(session) {
      if (isHomeSession(session.key, session)) mainThread else subagentTitle(session.key) ?: session.key
    }
  }
  val selectedTitle = selectedKey?.let { key -> sessions.firstOrNull { it.key == key }?.let(threadTitle) ?: key }
  ClawPanel(verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs)) {
    Text(text = nativeString("Send Alerts To"), style = ClawTheme.type.section, color = ClawTheme.colors.text)
    Text(text = selectedTitle ?: mainThread, style = ClawTheme.type.body, color = ClawTheme.colors.textMuted)
    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
      Box(modifier = Modifier.weight(1f)) {
        ClawSecondaryButton(
          text = nativeString("Choose Thread"),
          onClick = { expanded = true },
          modifier = Modifier.fillMaxWidth(),
          enabled = sessions.isNotEmpty(),
        )
        FoldAwareDropdownMenu(
          expanded = expanded,
          onDismissRequest = { expanded = false },
          items =
            sessions.map { session ->
              FoldAwareMenuItem(session.key, threadTitle(session), {
                expanded = false
                onSelectedKeyChange(session.key)
              })
            },
        )
      }
      if (selectedKey != null) {
        ClawSecondaryButton(text = nativeString("Use Main Thread"), onClick = { onSelectedKeyChange(null) }, modifier = Modifier.weight(1f))
      }
    }
  }
}

@Composable
private fun NotificationPackagePickerPanel(
  mode: NotificationPackageFilterMode,
  selectedPackages: Set<String>,
  apps: List<InstalledApp>,
  search: String,
  showSystemApps: Boolean,
  expanded: Boolean,
  onSearchChange: (String) -> Unit,
  onShowSystemAppsChange: (Boolean) -> Unit,
  onExpandedChange: (Boolean) -> Unit,
  onPackageSelectionChange: (String, Boolean) -> Unit,
) {
  val visibleApps = apps.take(NOTIFICATION_PICKER_RESULT_LIMIT)
  ClawPanel(verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs)) {
    Text(text = nativeString("App Filter"), style = ClawTheme.type.section, color = ClawTheme.colors.text)
    Text(
      text = notificationPackageSelectionSummary(mode = mode, selectedCount = selectedPackages.size),
      style = ClawTheme.type.body,
      color = ClawTheme.colors.textMuted,
    )
    ClawSecondaryButton(
      text = if (expanded) nativeString("Close App Picker") else nativeString("Open App Picker"),
      onClick = { onExpandedChange(!expanded) },
      modifier = Modifier.fillMaxWidth(),
    )
    if (expanded) {
      ClawTextField(value = search, onValueChange = onSearchChange, placeholder = nativeString("Search apps"))
      SettingsToggleListRow(
        SettingsToggleRow(
          title = nativeString("Show System Apps"),
          subtitle = nativeString("Include Android and background packages."),
          icon = Icons.Default.Storage,
          checked = showSystemApps,
          onCheckedChange = onShowSystemAppsChange,
        ),
      )
      if (visibleApps.isEmpty()) {
        Text(text = nativeString("No matching apps."), style = ClawTheme.type.body, color = ClawTheme.colors.textMuted)
      } else {
        ClawSeparatedColumn(items = visibleApps) { app ->
          NotificationPackageAppRow(
            app = app,
            selected = selectedPackages.contains(app.packageName),
            onSelectedChange = { selected -> onPackageSelectionChange(app.packageName, selected) },
          )
        }
        if (apps.size > visibleApps.size) {
          Text(
            text = nativeString("Showing \${visibleApps.size} of \${apps.size}. Refine search for more.", visibleApps.size, apps.size),
            style = ClawTheme.type.caption,
            color = ClawTheme.colors.textMuted,
          )
        }
      }
    }
  }
}

@Composable
private fun NotificationPackageAppRow(
  app: InstalledApp,
  selected: Boolean,
  onSelectedChange: (Boolean) -> Unit,
) {
  Row(
    modifier =
      Modifier
        .fillMaxWidth()
        .heightIn(min = ClawTheme.spacing.row)
        .toggleable(value = selected, role = Role.Switch, onValueChange = onSelectedChange)
        .padding(vertical = 6.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs),
  ) {
    ClawTextBadge(text = notificationAppBadge(app.label), modifier = Modifier.clearAndSetSemantics {})
    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
      Text(
        text = app.label,
        style = ClawTheme.type.body,
        color = ClawTheme.colors.text,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
      )
      Text(
        text = app.packageName,
        style = ClawTheme.type.caption,
        color = ClawTheme.colors.textMuted,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
      )
    }
    Switch(checked = selected, onCheckedChange = null, modifier = Modifier.minimumInteractiveComponentSize())
  }
}

@Composable
private fun PhoneCapabilitiesScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
) {
  val context = LocalContext.current
  val lifecycleOwner = LocalLifecycleOwner.current
  val cameraEnabled by viewModel.cameraEnabled.collectAsState()
  val locationMode by viewModel.locationMode.collectAsState()
  val locationPreciseEnabled by viewModel.locationPreciseEnabled.collectAsState()
  val preventSleep by viewModel.preventSleep.collectAsState()
  val installedAppsSharingEnabled by viewModel.installedAppsSharingEnabled.collectAsState()
  val photosAvailable = remember { SensitiveFeatureConfig.photosEnabled }
  val backgroundLocationAvailable = remember { SensitiveFeatureConfig.backgroundLocationEnabled }
  val photoPermissions = remember { photoReadPermissionsForRequest() }
  var photosGranted by remember { mutableStateOf(photosAvailable && hasPhotoReadPermission(context)) }
  var pendingLocationModeRaw by rememberSaveable { mutableStateOf<String?>(null) }
  var pendingAlwaysPreviousModeRaw by rememberSaveable { mutableStateOf<String?>(null) }
  var awaitingBackgroundSettings by rememberSaveable { mutableStateOf(false) }
  var showBackgroundLocationExplanation by rememberSaveable { mutableStateOf(false) }
  var showInstalledAppsDisclosure by rememberSaveable { mutableStateOf(false) }
  var pendingPreciseLocation by rememberSaveable { mutableStateOf(false) }
  val platformBackgroundPermissionLabel =
    remember(context) {
      context.packageManager.backgroundPermissionOptionLabel.toString()
    }
  val backgroundPermissionLabel = resolvedBackgroundPermissionLabel(platformBackgroundPermissionLabel)
  val cameraPermissionLauncher =
    rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
      viewModel.setCameraEnabled(granted)
    }
  val locationPermissionLauncher =
    rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { _ ->
      val foregroundGranted = hasLocationPermission(context)
      val fineGranted = context.hasPermission(Manifest.permission.ACCESS_FINE_LOCATION)
      if (pendingPreciseLocation) {
        pendingPreciseLocation = false
        viewModel.setLocationPreciseEnabled(fineGranted)
        if (foregroundGranted && locationMode == LocationMode.Off) {
          viewModel.setLocationMode(LocationMode.WhileUsing)
        }
        return@rememberLauncherForActivityResult
      }

      val requestedMode = LocationMode.fromRawValue(pendingLocationModeRaw)
      pendingLocationModeRaw = null
      when (requestedMode) {
        LocationMode.WhileUsing -> {
          viewModel.setLocationMode(
            if (foregroundGranted) LocationMode.WhileUsing else LocationMode.Off,
          )
        }

        LocationMode.Always -> {
          if (foregroundGranted) {
            viewModel.setLocationMode(LocationMode.WhileUsing)
            showBackgroundLocationExplanation = true
          } else {
            viewModel.setLocationMode(LocationMode.Off)
            pendingAlwaysPreviousModeRaw = null
          }
        }

        LocationMode.Off -> {}
      }
      viewModel.setLocationPreciseEnabled(fineGranted)
    }
  val photoPermissionLauncher =
    rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
      photosGranted = photosAvailable && hasPhotoReadPermission(context)
    }

  RefreshOnResume(
    lifecycleOwner,
    context,
    photosAvailable,
    backgroundLocationAvailable,
    locationMode,
    awaitingBackgroundSettings,
    pendingAlwaysPreviousModeRaw,
  ) {
    photosGranted = photosAvailable && hasPhotoReadPermission(context)
    val foregroundGranted = hasLocationPermission(context)
    val backgroundGranted = hasBackgroundLocationPermission(context)
    if (awaitingBackgroundSettings && pendingAlwaysPreviousModeRaw != null) {
      val previousMode = LocationMode.fromRawValue(pendingAlwaysPreviousModeRaw)
      viewModel.setLocationMode(
        locationModeAfterBackgroundSettings(
          previousMode = previousMode,
          foregroundGranted = foregroundGranted,
          backgroundGranted = backgroundGranted,
        ),
      )
      awaitingBackgroundSettings = false
      pendingAlwaysPreviousModeRaw = null
    } else if (
      locationMode == LocationMode.Always &&
      (!backgroundLocationAvailable || !foregroundGranted || !backgroundGranted)
    ) {
      viewModel.setLocationMode(
        if (foregroundGranted) LocationMode.WhileUsing else LocationMode.Off,
      )
    } else if (locationMode == LocationMode.WhileUsing && !foregroundGranted) {
      viewModel.setLocationMode(LocationMode.Off)
    }
  }

  fun setCameraAccess(checked: Boolean) {
    if (!checked || context.hasPermission(Manifest.permission.CAMERA)) {
      viewModel.setCameraEnabled(checked)
    } else {
      cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
    }
  }

  fun requestLocationPermissions() {
    locationPermissionLauncher.launch(
      arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION),
    )
  }

  fun setLocationAccess(mode: LocationMode) {
    when (mode) {
      LocationMode.Off -> {
        viewModel.setLocationMode(LocationMode.Off)
      }

      LocationMode.WhileUsing -> {
        if (hasLocationPermission(context)) {
          viewModel.setLocationMode(LocationMode.WhileUsing)
        } else {
          pendingLocationModeRaw = mode.rawValue
          requestLocationPermissions()
        }
      }

      LocationMode.Always -> {
        if (!backgroundLocationAvailable) return
        if (hasLocationPermission(context) && hasBackgroundLocationPermission(context)) {
          viewModel.setLocationMode(LocationMode.Always)
          return
        }
        pendingAlwaysPreviousModeRaw = locationMode.rawValue
        if (hasLocationPermission(context)) {
          showBackgroundLocationExplanation = true
        } else {
          pendingLocationModeRaw = mode.rawValue
          requestLocationPermissions()
        }
      }
    }
  }

  fun setPreciseLocation(checked: Boolean) {
    if (!checked) {
      viewModel.setLocationPreciseEnabled(false)
      return
    }
    if (context.hasPermission(Manifest.permission.ACCESS_FINE_LOCATION)) {
      viewModel.setLocationPreciseEnabled(true)
      if (locationMode == LocationMode.Off) {
        viewModel.setLocationMode(LocationMode.WhileUsing)
      }
    } else {
      pendingPreciseLocation = true
      requestLocationPermissions()
    }
  }

  fun setPhotoAccess(checked: Boolean) {
    if (checked && !hasPhotoReadPermission(context)) {
      photoPermissionLauncher.launch(photoPermissions.toTypedArray())
    } else {
      openAppPermissionSettings(context)
    }
  }

  fun setInstalledAppsSharing(checked: Boolean) {
    if (checked) {
      showInstalledAppsDisclosure = true
    } else {
      viewModel.revokeInstalledAppsDisclosureConsent()
    }
  }

  SettingsDetailFrame(subtitle = nativeString("Choose what this phone can share."), route = SettingsRoute.PhoneCapabilities, onBack = onBack) {
    SettingsTogglePanel(
      rows =
        listOfNotNull(
          SettingsToggleRow(nativeString("Camera"), nativeString("Allow camera tools when requested."), Icons.Default.CameraAlt, cameraEnabled, ::setCameraAccess),
          SettingsToggleRow(nativeString("Precise Location"), nativeString("Share precise location while location is enabled."), Icons.Default.LocationOn, locationPreciseEnabled, ::setPreciseLocation),
          if (photosAvailable) {
            SettingsToggleRow(
              nativeString("Photos"),
              if (photosGranted) nativeString("Selected or full photo access granted.") else nativeString("Allow photo library access."),
              Icons.Default.Image,
              photosGranted,
              ::setPhotoAccess,
            )
          } else {
            null
          },
          SettingsToggleRow(
            nativeString("Installed Apps"),
            if (installedAppsSharingEnabled) nativeString("OpenClaw can list launcher-visible apps.") else nativeString("App list stays on this phone."),
            Icons.Default.Storage,
            installedAppsSharingEnabled,
            ::setInstalledAppsSharing,
          ),
          SettingsToggleRow(nativeString("Keep Awake"), nativeString("Keep the node available during active work."), Icons.Default.Bolt, preventSleep, viewModel::setPreventSleep),
        ),
    )
    if (SensitiveFeatureConfig.accessibilityControlEnabled) {
      FlavorPhoneCapabilitiesSettings(viewModel)
    }
    ClawPanel(verticalArrangement = Arrangement.spacedBy(8.dp)) {
      Text(text = nativeString("Location"), style = ClawTheme.type.section, color = ClawTheme.colors.text)
      ClawSegmentedControl(
        options = locationModeOptions(backgroundLocationAvailable),
        selected = locationMode,
        onSelect = ::setLocationAccess,
        optionLabel = { it.displayLabel },
      )
      if (backgroundLocationAvailable) {
        Text(
          text = nativeString("Always allows requested location checks while OpenClaw is in the background; Android shows this in the persistent node notification."),
          style = ClawTheme.type.caption,
          color = ClawTheme.colors.textMuted,
        )
      }
    }
  }

  if (showInstalledAppsDisclosure) {
    InstalledAppsDisclosureDialog(
      onDismiss = { showInstalledAppsDisclosure = false },
      onAgree = {
        showInstalledAppsDisclosure = false
        viewModel.grantInstalledAppsDisclosureConsent()
      },
    )
  }

  if (showBackgroundLocationExplanation) {
    fun cancelBackgroundLocationRequest() {
      val previousMode = LocationMode.fromRawValue(pendingAlwaysPreviousModeRaw)
      viewModel.setLocationMode(
        locationModeAfterBackgroundSettings(
          previousMode = previousMode,
          foregroundGranted = hasLocationPermission(context),
          backgroundGranted = hasBackgroundLocationPermission(context),
        ),
      )
      pendingAlwaysPreviousModeRaw = null
      showBackgroundLocationExplanation = false
    }

    AppConfirmationDialog(
      onDismiss = ::cancelBackgroundLocationRequest,
      title = nativeString("Allow background location?"),
      confirmLabel = nativeString("Open Settings"),
      dismissLabel = nativeString("Not Now"),
      onConfirm = {
        showBackgroundLocationExplanation = false
        awaitingBackgroundSettings = true
        openAppPermissionSettings(context)
      },
      text = {
        Text(
          nativeString(
            "OpenClaw only checks location when your paired Gateway requests it. On the next Android screen, choose \$backgroundPermissionLabel to allow checks while the app is in the background.",
            backgroundPermissionLabel,
          ),
        )
      },
    )
  }
}

@Composable
private fun InstalledAppsDisclosureDialog(
  onDismiss: () -> Unit,
  onAgree: () -> Unit,
) {
  AppConfirmationDialog(
    onDismiss = onDismiss,
    title = nativeString("Share installed app information?"),
    confirmLabel = nativeString("Agree and Enable"),
    dismissLabel = nativeString("Not Now"),
    onConfirm = onAgree,
    text = {
      Column(verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs)) {
        Text(
          nativeString("OpenClaw collects and sends the names, package IDs, and status of apps visible on this phone when your paired OpenClaw Gateway asks for them. This lets your assistant answer questions and take actions using installed apps."),
        )
        Text(
          nativeString("Your phone sends this information to your Gateway, not to a server run by OpenClaw. Your Gateway may include it in requests to the AI provider you chose."),
        )
      }
    },
  )
}

@Composable
private fun GatewaySettingsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
) {
  val context = LocalContext.current
  val uriHandler = LocalUriHandler.current
  val isNodeConnected by viewModel.isNodeConnected.collectAsState()
  val operatorAdminScopeAvailable by viewModel.operatorAdminScopeAvailable.collectAsState()
  val operatorRoleAllowsAdmin by viewModel.operatorRoleAllowsAdmin.collectAsState()
  val gatewayConnectionDisplay by viewModel.gatewayConnectionDisplay.collectAsState()
  val serverName by viewModel.serverName.collectAsState()
  val remoteAddress by viewModel.remoteAddress.collectAsState()
  val manualHost by viewModel.manualHost.collectAsState()
  val manualPort by viewModel.manualPort.collectAsState()
  val manualTls by viewModel.manualTls.collectAsState()
  val savedGateways by viewModel.pairedGateways.collectAsState()
  val signedInBrowserOrigins by viewModel.signedInBrowserOrigins.collectAsState()
  val activeGatewayStableId by viewModel.activeGatewayStableId.collectAsState()
  val connectedGatewayStableIds by viewModel.connectedGatewayStableIds.collectAsState()
  val discoveredGateways by viewModel.gateways.collectAsState()
  val pairedGateways = remember(savedGateways, discoveredGateways) { savedGateways.map { viewModel.gatewaySettingsEntry(it, discoveredGateways) } }
  val gatewayAgents by viewModel.gatewayAgents.collectAsState()
  val gatewayDefaultAgentId by viewModel.gatewayDefaultAgentId.collectAsState()
  val instanceId by viewModel.instanceId.collectAsState()
  var setupCode by remember { mutableStateOf("") }
  val savedAddress =
    pairedGateways
      .firstOrNull { it.stableId == activeGatewayStableId }
      ?.let(::manualGatewayEndpoint)
      ?.let { gatewayManualAddressForEditing(it.host, it.port.toString(), it.tlsEnabled) + it.contextPath }
      ?: gatewayManualAddressForEditing(manualHost.ifBlank { "127.0.0.1" }, manualPort.toString(), manualTls)
  var hostInput by remember(savedAddress) { mutableStateOf(savedAddress) }
  var tlsInput by remember(manualTls) { mutableStateOf(manualTls) }
  var tokenInput by remember { mutableStateOf("") }
  var bootstrapTokenInput by remember { mutableStateOf("") }
  var passwordInput by remember { mutableStateOf("") }
  var setupValidationText by remember { mutableStateOf<String?>(null) }
  var manualValidationText by remember { mutableStateOf<String?>(null) }
  var showDiagnostics by rememberSaveable { mutableStateOf(false) }
  var showDiscovery by rememberSaveable { mutableStateOf(false) }
  var showManual by rememberSaveable { mutableStateOf(false) }
  var showSetupCodeHelp by remember { mutableStateOf(false) }
  var pendingGatewayReview by remember { mutableStateOf<GatewayConnectPlan?>(null) }
  var pendingSetupResetPlan by remember { mutableStateOf<GatewayConnectPlan?>(null) }
  var pendingForgetStableId by remember { mutableStateOf<String?>(null) }
  var pendingProxyStableId by remember { mutableStateOf<String?>(null) }
  var proxySaving by remember { mutableStateOf(false) }
  var proxySaveFailure by remember { mutableStateOf<GatewayProxySaveResult?>(null) }
  var pendingRenameStableId by rememberSaveable { mutableStateOf<String?>(null) }
  val renameScope = rememberCoroutineScope()
  val transport =
    remember(hostInput, tlsInput) {
      gatewayManualTransportPresentation(
        hostInput = hostInput,
        requestedTls = tlsInput,
      )
    }

  pairedGateways.firstOrNull { it.stableId == pendingProxyStableId }?.let { entry ->
    val endpoint =
      GatewayEndpoint(
        stableId = entry.stableId,
        name = entry.displayName,
        host = entry.host.orEmpty(),
        port = entry.port ?: 443,
        tlsEnabled = entry.tls,
        contextPath = entry.contextPath,
      )

    fun saveProxyLogin(credentials: GatewayProxyCredentials?) {
      proxySaving = true
      proxySaveFailure = null
      renameScope.launch {
        val result = viewModel.saveGatewayProxyCredentials(endpoint, credentials)
        proxySaving = false
        if (result == GatewayProxySaveResult.SAVED) pendingProxyStableId = null else proxySaveFailure = result
      }
    }
    val principal = viewModel.gatewayProxyPrincipal(endpoint.stableId)
    GatewayProxyCredentialDialog(
      endpoint = endpoint,
      username = principal?.username.orEmpty(),
      configured = viewModel.hasGatewayProxyCredentials(endpoint.stableId),
      onCancel = { pendingProxyStableId = null },
      onSave = ::saveProxyLogin,
      onRemove = { saveProxyLogin(null) },
      leavingBrowser = viewModel.usesBrowserLogin(entry.stableId, entry.browserOrigin()),
      saveLabel = nativeString("Save"),
      saving = proxySaving,
      error =
        when (proxySaveFailure) {
          GatewayProxySaveResult.ACCOUNT_LOCKED -> gatewayProxyAccountLockedMessage()
          GatewayProxySaveResult.FAILED -> nativeString("Could not save proxy login. Try again.")
          GatewayProxySaveResult.SAVED, null -> null
        },
      usernameLocked = principal?.locked == true,
    )
  }

  fun saveAndConnect(plan: GatewayConnectPlan) {
    setupValidationText = null
    manualValidationText = null
    pendingGatewayReview = plan
  }

  pendingGatewayReview?.let { plan ->
    GatewayProxyConnectionReview(
      viewModel = viewModel,
      plan = plan,
      onCancel = { pendingGatewayReview = null },
      onConnect = { confirmed, browser ->
        pendingGatewayReview = null
        viewModel.saveGatewayConfigAndConnect(confirmed, launchBrowser = browser)
      },
    )
  }

  pendingSetupResetPlan?.let { plan ->
    FoldAwarePrompt(
      onDismissRequest = { pendingSetupResetPlan = null },
      title = nativeString("Replace gateway setup?"),
      text = {
        Text(
          gatewaySettingsSetupResetConfirmationText(),
          style = ClawTheme.type.body,
          color = ClawTheme.colors.text,
        )
      },
      actions = {
        TextButton(onClick = { pendingSetupResetPlan = null }) {
          Text(nativeString("Cancel"))
        }
        TextButton(
          onClick = {
            pendingSetupResetPlan = null
            saveAndConnect(plan)
          },
        ) {
          Text(nativeString("Replace setup"))
        }
      },
      containerColor = ClawTheme.colors.surface,
    )
  }

  pairedGateways.firstOrNull { it.stableId == pendingRenameStableId }?.let { entry ->
    var name by rememberSaveable(entry.stableId) { mutableStateOf(entry.localName.orEmpty()) }
    var saving by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    FoldAwarePrompt(
      onDismissRequest = { if (!saving) pendingRenameStableId = null },
      title = nativeString("Rename gateway"),
      text = {
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
          Text(entry.address, style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
          ClawTextField(
            value = name,
            onValueChange = {
              name = it
              failed = false
            },
            placeholder = entry.name,
            label = nativeString("Display name"),
            maxLines = 1,
            enabled = !saving,
          )
          Text(
            nativeString("Only on this phone. Leave empty to use the default name."),
            style = ClawTheme.type.caption,
            color = ClawTheme.colors.textMuted,
          )
          if (failed) {
            Text(nativeString("Could not save the name. Try again."), color = ClawTheme.colors.danger)
          }
        }
      },
      actions = {
        TextButton(enabled = !saving, onClick = { pendingRenameStableId = null }) { Text(nativeString("Cancel")) }
        TextButton(
          enabled = !saving,
          onClick = {
            saving = true
            renameScope.launch {
              if (viewModel.renameGateway(entry.stableId, name)) pendingRenameStableId = null else failed = true
              saving = false
            }
          },
        ) { Text(nativeString("Save")) }
      },
      containerColor = ClawTheme.colors.surface,
    )
  }

  pendingForgetStableId?.let { stableId ->
    val entry = pairedGateways.firstOrNull { it.stableId == stableId }
    val gatewayName = entry?.displayName ?: nativeString("this gateway")
    FoldAwarePrompt(
      onDismissRequest = { pendingForgetStableId = null },
      title = nativeString("Forget gateway?"),
      text = {
        Text(
          nativeString(
            "Remove \$gatewayName and its saved credentials from this phone?",
            gatewayName,
          ),
        )
      },
      actions = {
        TextButton(onClick = { pendingForgetStableId = null }) { Text(nativeString("Cancel")) }
        TextButton(
          onClick = {
            pendingForgetStableId = null
            viewModel.forgetGateway(stableId)
          },
        ) {
          Text(nativeString("Forget"))
        }
      },
      containerColor = ClawTheme.colors.surface,
    )
  }

  LaunchedEffect(viewModel) {
    viewModel.loadGatewaySettings()
  }

  fun connectGateway(useSetupCode: Boolean) {
    val plan =
      resolveGatewayConnectPlan(
        useSetupCode = useSetupCode,
        setupCode = if (useSetupCode) setupCode else "",
        savedManualHost = savedAddress,
        savedManualPort = manualPort.toString(),
        savedManualTls = manualTls,
        manualHostInput = hostInput,
        manualPortInput = manualPort.toString(),
        manualTlsInput = transport.effectiveTls,
        tokenInput = if (useSetupCode) "" else tokenInput,
        bootstrapTokenInput = if (useSetupCode) "" else bootstrapTokenInput,
        passwordInput = if (useSetupCode) "" else passwordInput,
      )
    if (plan == null) {
      val message = nativeString("Enter a valid setup code or gateway address.")
      if (useSetupCode) setupValidationText = message else manualValidationText = message
      return
    }
    if (plan.savedAuthAction == GatewaySavedAuthAction.REPLACE_SETUP) {
      pendingSetupResetPlan = plan
    } else {
      saveAndConnect(plan)
    }
  }

  SettingsDetailFrame(
    subtitle = nativeString("Connection between this phone and OpenClaw."),
    route = SettingsRoute.Gateway,
    onBack = onBack,
    trailingAction = {
      ClawPlainIconButton(
        icon = Icons.Default.QrCode2,
        contentDescription = nativeString("Scan QR"),
        onClick = viewModel::openGatewayAddition,
      )
    },
  ) {
    SettingsMetricPanel(
      rows =
        listOf(
          SettingsMetric(nativeString("Gateway"), pairedGateways.firstOrNull { it.stableId == activeGatewayStableId }?.localName ?: serverName?.takeIf { it.isNotBlank() } ?: nativeString("Home Gateway")),
          SettingsMetric(nativeString("Connection"), if (gatewayConnectionDisplay.isConnected) nativeString("Connected") else nativeString("Offline")),
          SettingsMetric(nativeString("Status"), gatewayStatusLabel(gatewayConnectionDisplay)),
        ),
    )
    // First-run hero: no paired gateways yet, so pairing is the primary action.
    if (gatewayShowsScanHero(pairedGateways.size)) {
      ClawPrimaryButton(
        text = nativeString("Scan QR to Pair"),
        onClick = viewModel::openGatewayAddition,
        modifier = Modifier.fillMaxWidth(),
        icon = Icons.Default.QrCode2,
      )
    }
    if (gatewayConnectionDisplay.isConnected && !operatorAdminScopeAvailable) {
      SettingsMessagePanel(
        title = nativeString("Limited Gateway access"),
        text = gatewayLimitedAccessUpgradeText(operatorRoleAllowsAdmin),
        spacing = 4.dp,
      )
    }
    gatewayConnectionDisplay.problem?.takeIf { it.isNetworkFailure }?.let { problem ->
      Text(
        text = recoveryGatewayAuthDetail(problem),
        style = ClawTheme.type.body,
        color = ClawTheme.colors.textMuted,
      )
      gatewayNetworkRecoveryHelpUrl(problem)?.let { url ->
        TextButton(onClick = { uriHandler.openUri(url) }) {
          Text(nativeString("Set up Tailscale"))
        }
      }
    }
    FlowRow(
      modifier = Modifier.fillMaxWidth(),
      horizontalArrangement = Arrangement.spacedBy(8.dp),
      verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
      ClawPrimaryButton(text = nativeString("Reconnect"), onClick = viewModel::refreshGatewayConnection, modifier = Modifier.weight(1f))
      ClawSecondaryButton(text = nativeString("Disconnect"), onClick = viewModel::disconnect, modifier = Modifier.weight(1f))
    }
    ClawPanel(verticalArrangement = Arrangement.spacedBy(4.dp)) {
      Text(text = nativeString("Gateways"), style = ClawTheme.type.section, color = ClawTheme.colors.text)
      if (pairedGateways.isEmpty()) {
        Text(text = nativeString("No paired gateways."), style = ClawTheme.type.body, color = ClawTheme.colors.textMuted)
      } else {
        pairedGateways.forEachIndexed { index, entry ->
          if (index > 0) HorizontalDivider(color = ClawTheme.colors.border)
          ClawListItem(
            title = entry.displayName,
            subtitle = entry.address,
            maxLines = 2,
            leading = {
              ClawIconBadge(if (entry.stableId == activeGatewayStableId) Icons.Default.Check else Icons.Default.Cloud)
            },
            trailing = {
              Switch(
                modifier = Modifier.semantics { contentDescription = entry.displayName },
                checked = entry.stableId == activeGatewayStableId || entry.stableId in connectedGatewayStableIds,
                onCheckedChange = { enabled ->
                  viewModel.setGatewayConnectionEnabled(entry.stableId, enabled)
                },
                enabled = entry.stableId != activeGatewayStableId,
              )
            },
            onClick =
              if (entry.stableId == activeGatewayStableId) {
                null
              } else {
                { viewModel.switchToGateway(entry.stableId) }
              },
          )
          val browserAvailable = entry.tls && viewModel.gatewayProxyPrincipal(entry.stableId) == null
          val origin = entry.browserOrigin()
          val browserConfigured = viewModel.usesBrowserLogin(entry.stableId, origin)
          val browserSignedIn = browserConfigured && origin in signedInBrowserOrigins
          Text(
            when {
              browserSignedIn -> nativeString("Proxy authentication: Browser sign-in")
              browserConfigured -> nativeString("Proxy authentication: Browser sign-in (signed out)")
              viewModel.hasGatewayProxyCredentials(entry.stableId) -> nativeString("Proxy authentication: HTTP Basic")
              else -> nativeString("Proxy authentication: None")
            },
            style = ClawTheme.type.caption,
            color = ClawTheme.colors.textMuted,
          )
          FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
            TextButton(onClick = {
              proxySaveFailure = null
              pendingProxyStableId = entry.stableId
            }) { Text(if (browserSignedIn) nativeString("Change login") else nativeString("Edit")) }
            TextButton(onClick = { pendingRenameStableId = entry.stableId }) { Text(nativeString("Rename")) }
            TextButton(onClick = { pendingForgetStableId = entry.stableId }) { Text(nativeString("Forget")) }
          }
          if (browserAvailable && entry.host != null && entry.port != null) {
            val endpoint = GatewayEndpoint(entry.stableId, entry.name, entry.host, entry.port, tlsEnabled = true, contextPath = entry.contextPath)
            BrowserSignInButton(viewModel, endpoint, signedIn = browserSignedIn) { viewModel.signInToGateway(endpoint, it) }
          }
        }
      }
    }
    if (!gatewayShowsScanHero(pairedGateways.size)) {
      ClawSecondaryButton(
        text = nativeString("Add Gateway"),
        onClick = viewModel::openGatewayAddition,
        modifier = Modifier.fillMaxWidth(),
        icon = Icons.Default.QrCode2,
      )
    }
    Text(
      text = nativeString("Scan or paste a setup code to add another gateway."),
      style = ClawTheme.type.body,
      color = ClawTheme.colors.textMuted,
    )
    SettingsDisclosureButton(text = nativeString("Discovered"), expanded = showDiscovery, onClick = { showDiscovery = !showDiscovery })
    if (showDiscovery) {
      DisposableEffect(viewModel) {
        val discovery = viewModel.startGatewayDiscovery()
        onDispose { discovery.cancel() }
      }
      ClawPanel(verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs)) {
        if (discoveredGateways.isEmpty()) {
          Text(
            text = nativeString("No gateways found yet. Use manual setup if discovery is blocked."),
            style = ClawTheme.type.caption,
            color = ClawTheme.colors.textMuted,
          )
        } else {
          discoveredGateways.forEachIndexed { index, endpoint ->
            if (index > 0) HorizontalDivider(color = ClawTheme.colors.border)
            ClawListItem(
              title = pairedGateways.firstOrNull { it.stableId == endpoint.stableId }?.displayName ?: endpoint.name,
              subtitle = gatewayDiscoveredRowSubtitle(endpoint),
              maxLines = 2,
              leading = { ClawIconBadge(Icons.Default.Cloud) },
              trailing = {
                TextButton(onClick = { viewModel.connect(endpoint) }) {
                  Text(nativeString("Connect"))
                }
              },
              onClick = null,
            )
          }
        }
      }
    }
    SettingsDisclosureButton(text = nativeString("Diagnostics"), expanded = showDiagnostics, onClick = { showDiagnostics = !showDiagnostics })
    if (showDiagnostics) {
      SettingsMetricPanel(
        rows =
          listOf(
            SettingsMetric(nativeString("Node"), if (isNodeConnected) nativeString("Online") else nativeString("Offline")),
            SettingsMetric(
              nativeString("Access"),
              gatewayAccessLabel(
                isConnected = gatewayConnectionDisplay.isConnected,
                operatorAdminScopeAvailable = operatorAdminScopeAvailable,
              ),
            ),
            SettingsMetric(nativeString("Address"), remoteAddress?.takeIf { it.isNotBlank() } ?: nativeString("Not available")),
            SettingsMetric(nativeString("Discovered"), discoveredGateways.size.toString()),
            SettingsMetric(nativeString("Default Agent"), defaultAgentName(gatewayAgents, gatewayDefaultAgentId)),
            SettingsMetric(nativeString("Agents"), gatewayAgents.size.toString()),
            SettingsMetric(nativeString("Instance ID"), instanceId, copyable = true),
          ),
      )
      ClawSecondaryButton(
        text = nativeString("Diagnose"),
        onClick = {
          copyGatewayDiagnosticsReport(
            context = context,
            screen = "gateway settings",
            gatewayAddress = gatewayDiagnosticsEndpoint(remoteAddress, manualHost, manualPort, manualTls),
            statusText = gatewayStatusLabel(gatewayConnectionDisplay),
          )
        },
        modifier = Modifier.fillMaxWidth(),
      )
    }
    SettingsDisclosureButton(text = nativeString("Manual Gateway"), expanded = showManual, onClick = { showManual = !showManual })
    if (showManual) {
      // Adding an already saved gateway intentionally retains its credentials.
      // Manage Gateway keeps the explicit, confirmed setup-replacement path here.
      ClawPanel(verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs)) {
        Text(text = nativeString("Replace setup"), style = ClawTheme.type.section, color = ClawTheme.colors.text)
        ClawTextField(
          value = setupCode,
          onValueChange = {
            setupCode = it
            setupValidationText = null
          },
          placeholder = "",
          label = nativeString("Setup code"),
          secret = true,
        )
        setupValidationText?.let {
          Text(text = it, style = ClawTheme.type.caption, color = ClawTheme.colors.warning)
        }
        ClawSecondaryButton(text = nativeString("Connect"), onClick = { connectGateway(useSetupCode = true) }, modifier = Modifier.fillMaxWidth(), icon = SettingsRoute.Gateway.icon)
        TextButton(onClick = { showSetupCodeHelp = !showSetupCodeHelp }) {
          Text(nativeString("Where do I get a setup code?"))
        }
        if (showSetupCodeHelp) {
          Text(
            text = nativeString("Android can scan or paste an existing setup code, but this gateway does not expose setup-code generation to the app yet. Generate the QR/code on the gateway host with openclaw qr, then scan it here or paste the setup code below."),
            style = ClawTheme.type.caption,
            color = ClawTheme.colors.textMuted,
          )
        }
      }
      ClawPanel(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        ClawTextField(
          value = hostInput,
          onValueChange = {
            hostInput = it
            manualValidationText = null
          },
          placeholder = "",
          label = nativeString("Gateway URL"),
          modifier = Modifier.fillMaxWidth(),
        )
        if (!hostInput.contains("://")) {
          Text(text = nativeString("Connection security"), style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
          ClawSegmentedControl(
            options = listOf(false, true),
            selected = transport.effectiveTls,
            onSelect = { tlsInput = it },
            enabledOptions = if (transport.requiresTls) setOf(true) else setOf(false, true),
            optionLabel = { if (it) nativeString("Secure (TLS)") else nativeString("Unencrypted") },
          )
          transport.helperText?.let { helperText ->
            Text(
              text = helperText,
              style = ClawTheme.type.caption,
              color = ClawTheme.colors.textMuted,
            )
          }
        }
        Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
          ClawTextField(
            value = tokenInput,
            onValueChange = {
              tokenInput = it
              manualValidationText = null
            },
            placeholder = "",
            label = nativeString("Token"),
            modifier = Modifier.weight(1f),
            secret = true,
          )
          ClawTextField(
            value = bootstrapTokenInput,
            onValueChange = {
              bootstrapTokenInput = it
              manualValidationText = null
            },
            placeholder = "",
            label = nativeString("Bootstrap"),
            modifier = Modifier.weight(1.05f),
            secret = true,
          )
        }
        ClawTextField(
          value = passwordInput,
          onValueChange = {
            passwordInput = it
            manualValidationText = null
          },
          placeholder = "",
          label = nativeString("Password"),
          secret = true,
        )
        manualValidationText?.let {
          Text(text = it, style = ClawTheme.type.caption, color = ClawTheme.colors.warning)
        }
        ClawPrimaryButton(
          text = nativeString("Save & Connect"),
          onClick = { connectGateway(useSetupCode = false) },
          modifier = Modifier.fillMaxWidth(),
        )
      }
    }
  }
}

@Composable
private fun SettingsDisclosureButton(
  text: String,
  expanded: Boolean,
  onClick: () -> Unit,
) {
  TextButton(onClick = onClick, modifier = Modifier.semantics { stateDescription = if (expanded) nativeString("Expanded") else nativeString("Collapsed") }) {
    Text(text)
    Spacer(modifier = Modifier.size(ClawTheme.spacing.xxs))
    Icon(
      imageVector = if (expanded) Icons.Default.KeyboardArrowUp else Icons.Default.KeyboardArrowDown,
      contentDescription = null,
      modifier = Modifier.size(ClawTheme.spacing.icon),
    )
  }
}

internal fun gatewayAccessLabel(
  isConnected: Boolean,
  operatorAdminScopeAvailable: Boolean,
): String =
  when {
    !isConnected -> nativeString("Not available")
    operatorAdminScopeAvailable -> nativeString("Full")
    else -> nativeString("Limited")
  }

internal fun gatewayLimitedAccessUpgradeText(roleAllowsAdmin: Boolean?): String =
  when (roleAllowsAdmin) {
    false -> {
      nativeString(
        "Your role on this Gateway does not include admin access, so pairing again will not change it. Ask a Gateway admin to change your role if you need settings and upgrades.",
      )
    }

    true -> {
      nativeString(
        "Your role allows admin access, but this connection was not granted it. To enable settings and upgrades, use a secure wss:// or Tailscale Serve Gateway, generate a full-access setup code in the web app or with openclaw qr, then scan or paste it below and reconnect.",
      )
    }

    null -> {
      nativeString(
        "Admin access can be limited by how this phone was paired or by your role on the Gateway. If it is the pairing, use a secure wss:// or Tailscale Serve Gateway, generate a full-access setup code in the web app or with openclaw qr, then scan or paste it below and reconnect to enable settings and upgrades. If it is your role, ask a Gateway admin.",
      )
    }
  }

@Composable
private fun AppearanceSettingsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
) {
  val textScale by viewModel.appearanceTextScale.collectAsState()
  val themeMode by viewModel.appearanceThemeMode.collectAsState()
  val themeFamily by viewModel.appearanceThemeFamily.collectAsState()
  val accentArgb by viewModel.appearanceAccentArgb.collectAsState()
  val context = LocalContext.current
  var appLanguage by remember { mutableStateOf(currentAppLanguage()) }
  val systemLanguageTag = currentSystemLanguageTag(context)

  SettingsDetailFrame(subtitle = nativeString("Theme and translated Android text."), route = SettingsRoute.Appearance, onBack = onBack) {
    ClawPanel(verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs)) {
      Text(text = nativeString("Theme family"), style = ClawTheme.type.section, color = ClawTheme.colors.text)
      AppearanceThemeFamily.entries.chunked(2).forEach { rowFamilies ->
        Row(
          modifier = Modifier.fillMaxWidth(),
          horizontalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs),
        ) {
          rowFamilies.forEach { family ->
            AppearanceThemeFamilyCard(
              family = family,
              selected = family == themeFamily,
              onClick = { viewModel.setAppearanceThemeFamily(family) },
              modifier = Modifier.weight(1f),
            )
          }
          if (rowFamilies.size == 1) Spacer(modifier = Modifier.weight(1f))
        }
      }
      Text(
        text = nativeString("Color mode"),
        style = ClawTheme.type.section,
        color = ClawTheme.colors.text,
        modifier = Modifier.padding(top = ClawTheme.spacing.xxs),
      )
      ClawSegmentedControl(
        options = AppearanceThemeMode.entries,
        selected = themeMode,
        onSelect = viewModel::setAppearanceThemeMode,
        optionLabel = ::appearanceThemeSummary,
      )
      Text(
        text = nativeString("Accent color"),
        style = ClawTheme.type.section,
        color = ClawTheme.colors.text,
        modifier = Modifier.padding(top = ClawTheme.spacing.xxs),
      )
      FlowRow(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs),
        verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs),
      ) {
        (listOf<Long?>(null) + appearanceAccentPalette).forEach { candidate ->
          AppearanceAccentSwatch(
            argb = candidate,
            previewArgb = candidate ?: themeFamily.previewAccentArgb,
            selected = candidate == accentArgb,
            onClick = { viewModel.setAppearanceAccentArgb(candidate) },
          )
        }
      }
    }
    ClawPanel(verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs)) {
      Text(text = nativeString("Text size"), style = ClawTheme.type.section, color = ClawTheme.colors.text)
      Text(text = nativeString("Default: 100%. Only on this device."), style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
      ClawSegmentedControl(
        options = AppearanceTextScale.entries,
        selected = textScale,
        onSelect = viewModel::setAppearanceTextScale,
        maxOptionsPerRow = 3,
        optionLabel = { "${it.percent}%" },
      )
    }
    ClawPanel(
      modifier = Modifier.selectableGroup(),
      verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
      Text(text = nativeString("App language"), style = ClawTheme.type.section, color = ClawTheme.colors.text)
      AppLanguage.entries.forEachIndexed { index, language ->
        if (index > 0) HorizontalDivider(color = ClawTheme.colors.border)
        AppLanguageRow(
          language = language,
          selected = language == appLanguage,
          systemLanguageTag = systemLanguageTag,
          onClick = {
            appLanguage = language
            setAppLanguage(language)
          },
        )
      }
    }
  }
}

@Composable
private fun AppearanceThemeFamilyCard(
  family: AppearanceThemeFamily,
  selected: Boolean,
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
) {
  val shape = RoundedCornerShape(ClawTheme.radii.control)
  Column(
    modifier =
      modifier
        .heightIn(min = 72.dp)
        .clip(shape)
        .background(if (selected) ClawTheme.colors.surfacePressed else ClawTheme.colors.surface)
        .border(1.dp, if (selected) ClawTheme.colors.primary else ClawTheme.colors.borderStrong, shape)
        .selectable(selected = selected, role = Role.RadioButton, onClick = onClick)
        .padding(ClawTheme.spacing.xs),
    verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs),
  ) {
    Row(
      modifier = Modifier.clearAndSetSemantics {},
      verticalAlignment = Alignment.CenterVertically,
    ) {
      Row(
        modifier = Modifier.weight(1f),
        horizontalArrangement = Arrangement.spacedBy(4.dp),
      ) {
        listOf(family.previewAccentArgb, family.previewSecondaryArgb, family.previewCanvasArgb).forEach { color ->
          Box(
            modifier =
              Modifier
                .size(13.dp)
                .clip(CircleShape)
                .background(Color(color))
                .border(1.dp, ClawTheme.colors.borderStrong, CircleShape),
          )
        }
      }
      if (selected) {
        SettingsSelectionCheck()
      }
    }
    Text(text = family.displayLabel, style = ClawTheme.type.label, color = ClawTheme.colors.text)
  }
}

internal fun appearanceAccentSwatchDescription(argb: Long?): String =
  listOf(
    nativeString("Accent color"),
    appearanceAccentPreferenceValue(argb)?.uppercase() ?: nativeString("Default"),
  ).joinToString(", ")

@Composable
private fun AppearanceAccentSwatch(
  argb: Long?,
  previewArgb: Long,
  selected: Boolean,
  onClick: () -> Unit,
) {
  IconButton(
    onClick = onClick,
    modifier =
      Modifier
        .size(48.dp)
        .semantics {
          contentDescription = appearanceAccentSwatchDescription(argb)
          this.selected = selected
        },
  ) {
    Box(
      modifier =
        Modifier
          .size(34.dp)
          .clip(CircleShape)
          .background(Color(previewArgb))
          .border(if (selected) 3.dp else 1.dp, if (selected) ClawTheme.colors.text else ClawTheme.colors.borderStrong, CircleShape),
      contentAlignment = Alignment.Center,
    ) {
      if (selected) {
        Icon(
          imageVector = Icons.Default.Check,
          contentDescription = null,
          tint = ClawTheme.colors.canvas,
          modifier = Modifier.size(18.dp),
        )
      }
    }
  }
}

@Composable
private fun AppLanguageRow(
  language: AppLanguage,
  selected: Boolean,
  systemLanguageTag: String,
  onClick: () -> Unit,
) {
  ClawListItem(
    title = appLanguageTitle(language),
    modifier = Modifier.selectable(selected = selected, role = Role.RadioButton, onClick = onClick),
    subtitle = appLanguageRowSubtitle(language = language, systemLanguageTag = systemLanguageTag),
    leading = { ClawIconBadge(Icons.Default.Language) },
    trailing =
      if (selected) {
        { Box(Modifier.clearAndSetSemantics {}) { SettingsSelectionCheck() } }
      } else {
        null
      },
  )
}

@Composable
private fun SettingsSelectionCheck() {
  Icon(
    imageVector = Icons.Default.Check,
    contentDescription = nativeString("Selected"),
    modifier = Modifier.size(18.dp),
    tint = ClawTheme.colors.primary,
  )
}

private fun appLanguageTitle(language: AppLanguage): String = if (language == AppLanguage.System) nativeString("System") else language.displayName

// Literal lookups keep every mode visible to the phone localization extractor.
internal fun appearanceThemeSummary(mode: AppearanceThemeMode): String =
  when (mode) {
    AppearanceThemeMode.System -> nativeString("System")
    AppearanceThemeMode.Dark -> nativeString("Dark")
    AppearanceThemeMode.Light -> nativeString("Light")
  }

internal fun locationModeOptions(backgroundLocationAvailable: Boolean): List<LocationMode> = LocationMode.entries.filter { backgroundLocationAvailable || it != LocationMode.Always }

private val LocationMode.displayLabel: String
  get() =
    when (this) {
      LocationMode.Off -> nativeString("Off")
      LocationMode.WhileUsing -> nativeString("While Using")
      LocationMode.Always -> nativeString("Always")
    }

@Composable
private fun AboutSettingsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
) {
  val isConnected by viewModel.isConnected.collectAsState()
  val serverName by viewModel.serverName.collectAsState()
  val gatewayVersion by viewModel.gatewayVersion.collectAsState()
  val updateAvailable by viewModel.gatewayUpdateAvailable.collectAsState()
  val latestVersion = updateAvailable?.latestVersion?.takeIf { it.isNotBlank() }
  val currentGatewayVersion = updateAvailable?.currentVersion?.takeIf { it.isNotBlank() } ?: gatewayVersion
  val appLocale = LocalConfiguration.current.locales[0]

  SettingsDetailFrame(subtitle = nativeString("OpenClaw for Android."), route = SettingsRoute.About, onBack = onBack) {
    AboutHeroPanel()
    AboutBuildIdentityPanel(
      versionName = BuildConfig.VERSION_NAME,
      versionCode = BuildConfig.VERSION_CODE,
      gitCommit = BuildConfig.GIT_COMMIT,
      buildTimestamp = BuildConfig.BUILD_TIMESTAMP,
      locale = appLocale,
    )
    SettingsMetricPanel(
      rows =
        listOf(
          SettingsMetric(nativeString("Channel"), androidDistributionChannel()),
          SettingsMetric(nativeString("Gateway"), currentGatewayVersion ?: nativeString("Not connected")),
        ),
    )
    ClawPanel(contentPadding = PaddingValues(horizontal = 0.dp, vertical = 0.dp)) {
      Column {
        AboutStatusRow(title = nativeString("Gateway"), value = serverName?.takeIf { it.isNotBlank() } ?: nativeString("Home Gateway"), healthy = isConnected)
        HorizontalDivider(color = ClawTheme.colors.border, thickness = 1.dp)
        AboutStatusRow(title = nativeString("Runtime"), value = currentGatewayVersion ?: nativeString("Waiting"), healthy = currentGatewayVersion != null)
        HorizontalDivider(color = ClawTheme.colors.border, thickness = 1.dp)
        AboutStatusRow(
          title = nativeString("Update"),
          value = latestVersion?.let { nativeString("v\$it available", it) } ?: nativeString("Up to date"),
          healthy = latestVersion == null,
        )
      }
    }
    SettingsMessagePanel(text = aboutUpdateText(latestVersion = latestVersion))
    AboutLinksPanel()
    Text(
      text = nativeString("© 2026 OpenClaw Foundation — MIT License."),
      style = ClawTheme.type.caption,
      color = ClawTheme.colors.textSubtle,
      modifier = Modifier.fillMaxWidth(),
      textAlign = TextAlign.Center,
    )
  }
}

@Composable
private fun AboutHeroPanel() {
  ClawPanel {
    Column(
      modifier = Modifier.fillMaxWidth(),
      horizontalAlignment = Alignment.CenterHorizontally,
      verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs),
    ) {
      OpenClawMascot(contentDescription = nativeString("OpenClaw logo"), modifier = Modifier.size(96.dp))
      Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Text(text = nativeString("OpenClaw"), style = ClawTheme.type.section, color = ClawTheme.colors.text)
        Text(text = nativeString("Personal AI on your devices"), style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
      }
    }
  }
}

/** External project links; static first-party URLs matching the iOS and macOS About screens. */
private data class AboutLink(
  val title: String,
  val subtitle: String,
  val url: String,
)

private val aboutLinks =
  listOf(
    AboutLink("Support", "community.openclaw.ai", "https://community.openclaw.ai/"),
    AboutLink("Website", "openclaw.ai", "https://openclaw.ai"),
    AboutLink("Docs", "docs.openclaw.ai", "https://docs.openclaw.ai"),
    AboutLink("GitHub", "github.com/openclaw/openclaw", "https://github.com/openclaw/openclaw"),
    AboutLink("Discord", "discord.gg/clawd", "https://openclaw.ai/discord?from=openclaw-app-android-about"),
  )

@Composable
private fun AboutLinksPanel() {
  val uriHandler = LocalUriHandler.current
  ClawListPanel(items = aboutLinks) { link ->
    ClawListItem(
      title = aboutLinkTitle(link.title),
      subtitle = link.subtitle,
      onClick = { uriHandler.openUri(link.url) },
      trailing = {
        Icon(
          imageVector = Icons.AutoMirrored.Filled.OpenInNew,
          contentDescription = null,
          tint = ClawTheme.colors.textSubtle,
          modifier = Modifier.size(16.dp),
        )
      },
    )
  }
}

@Composable
private fun LicensesSettingsScreen(onBack: () -> Unit) {
  val context = LocalContext.current
  val licenses = remember(context) { loadAndroidLicenseNotices(context.assets) }
  var selectedLicense by remember { mutableStateOf<AndroidLicenseNotice?>(null) }
  val backToListOrSettings = {
    if (selectedLicense == null) {
      onBack()
    } else {
      selectedLicense = null
    }
  }

  BackHandler(enabled = selectedLicense != null) {
    selectedLicense = null
  }

  SettingsDetailFrame(
    subtitle = if (selectedLicense == null) nativeString("OpenClaw appreciates its partners in the open-source community.") else "",
    subtitleTextAlign = TextAlign.Center,
    route = SettingsRoute.Licenses,
    onBack = backToListOrSettings,
  ) {
    val selected = selectedLicense
    if (selected == null) {
      if (licenses.isEmpty()) {
        ClawPanel {
          Text(text = nativeString("No license notices are packaged in this build."), style = ClawTheme.type.body, color = ClawTheme.colors.textMuted)
        }
      } else {
        ClawListPanel(items = licenses) { license ->
          LicenseListRow(license = license, onClick = { selectedLicense = license })
        }
      }
    } else {
      ClawPanel {
        Text(text = selected.text, style = ClawTheme.type.caption.copy(fontFamily = FontFamily.Monospace), color = ClawTheme.colors.textMuted)
      }
    }
  }
}

@Composable
private fun LicenseListRow(
  license: AndroidLicenseNotice,
  onClick: () -> Unit,
) {
  ClawListItem(
    title = license.title,
    onClick = onClick,
    trailing = {
      Icon(
        imageVector = Icons.AutoMirrored.Filled.KeyboardArrowRight,
        contentDescription = nativeString("Open \${license.title}", license.title),
        modifier = Modifier.size(20.dp),
        tint = ClawTheme.colors.text,
      )
    },
  )
}

internal fun androidDistributionChannel(flavor: String = BuildConfig.FLAVOR): String =
  when (flavor.trim()) {
    "play" -> "Play"
    "thirdParty" -> nativeString("Third-party")
    "" -> nativeString("Unknown")
    else -> flavor.trim()
  }

internal fun aboutLinkTitle(title: String): String =
  when (title) {
    "Support" -> nativeString("Support")
    "Website" -> nativeString("Website")
    "Docs" -> nativeString("Docs")
    else -> title
  }

internal fun resolvedBackgroundPermissionLabel(platformLabel: String): String = platformLabel.trim().ifEmpty { nativeString("Allow all the time") }

internal fun gatewaySettingsSetupResetConfirmationText(): String =
  nativeString(
    "Replacing the setup code clears this phone's saved setup credentials and device tokens before reconnecting. This phone may need node capability approval again; continue only when you mean to pair with a fresh gateway setup code.",
  )

@Composable
private fun AboutStatusRow(
  title: String,
  value: String,
  healthy: Boolean,
) {
  Row(
    modifier = Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 7.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs),
  ) {
    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
      Text(text = title, style = ClawTheme.type.body, color = ClawTheme.colors.text, maxLines = 1)
      Text(text = value, style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
    ClawStatusPill(text = if (healthy) "OK" else nativeString("Check"), status = if (healthy) ClawStatus.Success else ClawStatus.Warning)
  }
}

private fun aboutUpdateText(latestVersion: String?): String =
  if (latestVersion == null) {
    nativeString("OpenClaw turns this phone into a clean mobile command surface for threads, voice, providers, and Gateway.")
  } else {
    nativeString("A Gateway update is available. Run the update from the Web UI or CLI when you are ready.")
  }

@Composable
internal fun SettingsMessagePanel(
  text: String,
  title: String? = null,
  color: Color = ClawTheme.colors.textMuted,
  spacing: Dp = 3.dp,
  titleStyle: TextStyle = ClawTheme.type.section,
  textStyle: TextStyle = ClawTheme.type.body,
) {
  ClawPanel(verticalArrangement = Arrangement.spacedBy(spacing)) {
    title?.let { Text(text = it, style = titleStyle, color = ClawTheme.colors.text) }
    Text(text = text, style = textStyle, color = color)
  }
}

/** Retain the callback captured for these keys until the observer is replaced. */
@Composable
internal fun RefreshOnResume(
  lifecycleOwner: LifecycleOwner,
  vararg keys: Any?,
  onResume: () -> Unit,
) {
  DisposableEffect(lifecycleOwner, *keys) {
    val observer =
      LifecycleEventObserver { _, event ->
        if (event == Lifecycle.Event.ON_RESUME) onResume()
      }
    lifecycleOwner.lifecycle.addObserver(observer)
    onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
  }
}

/** Refresh once on connection; later changes are refreshed explicitly, never polled by Compose. */
@Composable
internal fun SettingsRefreshOnConnect(
  connected: Boolean,
  onRefresh: () -> Unit,
) {
  LaunchedEffect(connected) {
    if (connected) onRefresh()
  }
}

@Composable
internal fun SettingsRefreshControls(
  connected: Boolean,
  refreshing: Boolean,
  errorText: NativeText?,
  onRefresh: () -> Unit,
  label: String = nativeString("Refresh"),
) {
  ClawSecondaryButton(
    text = if (refreshing) nativeString("Refreshing") else label,
    onClick = onRefresh,
    enabled = connected && !refreshing,
    modifier = Modifier.fillMaxWidth(),
  )
  errorText?.let { error ->
    SettingsMessagePanel(text = error.resolveNativeTextResource(), color = ClawTheme.colors.warning)
  }
}

@Composable
internal fun <T> SettingsSummaryContent(
  state: GatewaySummaryState<T>,
  connected: Boolean,
  disconnectedText: String,
  content: @Composable (T) -> Unit,
) {
  val summary = state.summary
  when {
    !connected -> {
      SettingsMessagePanel(text = disconnectedText)
    }

    summary != null -> {
      content(summary)
    }

    !state.refreshing && state.errorText == null -> {
      SettingsMessagePanel(text = nativeString("Load from gateway"))
    }
  }
}

@Composable
internal fun SettingsDetailFrame(
  route: SettingsRoute,
  subtitle: String,
  onBack: () -> Unit,
  title: String = route.title.resolveNativeText(),
  subtitleTextAlign: TextAlign = TextAlign.Start,
  trailingAction: (@Composable () -> Unit)? = null,
  content: @Composable () -> Unit,
) {
  ClawScaffold(
    contentPadding =
      PaddingValues(
        start = ClawTheme.spacing.sm,
        top = ClawTheme.spacing.xxs,
        end = ClawTheme.spacing.sm,
        bottom = ClawTheme.spacing.xxxs,
      ),
  ) {
    LazyColumn(modifier = Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xs), contentPadding = PaddingValues(bottom = ClawTheme.spacing.xxxs)) {
      item {
        Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs)) {
          ClawPlainIconButton(
            icon = Icons.AutoMirrored.Filled.ArrowBack,
            contentDescription = nativeString("Back"),
            onClick = onBack,
          )
          Text(text = title, style = ClawTheme.type.display, color = ClawTheme.colors.text, modifier = Modifier.weight(1f))
          trailingAction?.invoke()
          ClawIconBadge(route.icon, size = 30.dp, iconSize = 15.dp, color = ClawTheme.colors.surfaceRaised)
        }
      }
      if (subtitle.isNotBlank()) {
        item {
          Text(
            text = subtitle,
            style = ClawTheme.type.body,
            color = ClawTheme.colors.textMuted,
            modifier = Modifier.fillMaxWidth(),
            textAlign = subtitleTextAlign,
          )
        }
      }
      item {
        Column(verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xs)) {
          content()
        }
      }
    }
  }
}

internal data class SettingsToggleRow(
  val title: String,
  val subtitle: String,
  val icon: ImageVector,
  val checked: Boolean,
  val onCheckedChange: (Boolean) -> Unit,
  val enabled: Boolean = true,
)

internal data class SettingsMetric(
  val title: String,
  val value: String,
  val copyable: Boolean = false,
)

private val GatewayExecApprovalSummary.localDecisions: List<String>
  get() = allowedDecisions.filterNot { it in externalResolutionDecisions }

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ChatExecApprovalCard(
  approval: GatewayExecApprovalSummary,
  agentName: String?,
  onResolve: (String, String) -> Unit,
) {
  var details by remember { mutableStateOf(false) }
  val command = approval.commandText.resolveNativeTextResource()
  val actions = approval.localDecisions
  val enabled = approval.resolvingDecision == null
  val decisions: @Composable (Boolean) -> Unit = { inSheet ->
    ExecApprovalContext(approval)
    FlowRow(
      modifier = Modifier.fillMaxWidth(),
      horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
      verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
      if ("deny" in actions) {
        TextButton(onClick = { onResolve(approval.id, "deny") }, enabled = enabled) { Text(nativeString("Deny")) }
      }
      if (inSheet && "allow-always" in actions) {
        ClawSecondaryButton(text = nativeString("Always allow"), onClick = { onResolve(approval.id, "allow-always") }, enabled = enabled)
      }
      if ("allow-once" in actions) {
        ClawPrimaryButton(text = nativeString("Allow once"), onClick = { onResolve(approval.id, "allow-once") }, enabled = enabled)
      }
    }
  }
  ClawPanel(verticalArrangement = Arrangement.spacedBy(8.dp)) {
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
      Text(
        text = if (agentName != null) nativeString("\$agentName wants to run a command", agentName) else nativeString("Command approval"),
        modifier = Modifier.weight(1f),
        style = ClawTheme.type.section,
        color = ClawTheme.colors.text,
      )
      approval.expiresAtMs?.let { ApprovalCountdown(it, compact = true) }
    }
    Surface(
      onClick = { details = true },
      shape = RoundedCornerShape(8.dp),
      color = ClawTheme.colors.surfacePressed,
      contentColor = ClawTheme.colors.text,
    ) {
      Row(Modifier.fillMaxWidth().heightIn(min = ClawTheme.spacing.touchTarget).padding(horizontal = 12.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(command, Modifier.weight(1f), style = ClawTheme.type.body.copy(fontFamily = FontFamily.Monospace))
        Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, contentDescription = nativeString("Details"))
      }
    }
    decisions(false)
  }
  if (details) {
    AppModalBottomSheet(
      onDismissRequest = { details = false },
      sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
      containerColor = ClawTheme.colors.surface,
      contentColor = ClawTheme.colors.text,
    ) {
      Column(Modifier.verticalScroll(rememberScrollState()).padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
          Text(nativeString("Command approval"), modifier = Modifier.weight(1f), style = ClawTheme.type.title)
          approval.expiresAtMs?.let { ApprovalCountdown(it, compact = false) }
        }
        ExecApprovalCommandReview(command)
        Text(execApprovalSource(approval), style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
        decisions(true)
      }
    }
  }
}

@Composable
private fun ApprovalCountdown(
  expiresAtMs: Long,
  compact: Boolean,
) {
  var nowMs by remember(expiresAtMs) { mutableLongStateOf(System.currentTimeMillis()) }
  LaunchedEffect(expiresAtMs) {
    while (nowMs < expiresAtMs) {
      delay(1000)
      nowMs = System.currentTimeMillis()
    }
  }
  val duration = questionCountdown(expiresAtMs, nowMs)
  val expiry = nativeString("Expires in \${duration}", duration)
  Text(
    text = if (compact) duration else expiry,
    modifier = if (compact) Modifier.clearAndSetSemantics { contentDescription = expiry } else Modifier,
    style = ClawTheme.type.caption,
    color = ClawTheme.colors.textMuted,
  )
}

@Composable
private fun ExecApprovalContext(approval: GatewayExecApprovalSummary) {
  approval.scope?.let { scope ->
    Text(text = scope.summary.resolveNativeTextResource(), style = ClawTheme.type.body, color = ClawTheme.colors.text)
    scope.command?.takeIf { approval.kind == GatewayApprovalKind.Plugin }?.let { command ->
      ExecApprovalCommandReview(command)
    }
  }
  approval.externalResolutionLabel?.let { Text(it, style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted) }
  approval.warningText?.let { warningText ->
    Text(text = warningText, style = ClawTheme.type.body, color = ClawTheme.colors.warning)
  }
  approval.errorText?.let { errorText ->
    Text(text = gatewayExecApprovalTextForDisplay(errorText), style = ClawTheme.type.caption, color = ClawTheme.colors.warning)
  }
}

@Composable
private fun ExecApprovalCard(
  approval: GatewayExecApprovalSummary,
  onResolve: (String, String) -> Unit,
) {
  val resolving = approval.resolvingDecision != null
  ClawPanel {
    Column(verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs)) {
      Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs)) {
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
          Text(text = approval.title ?: nativeString("Command approval"), style = ClawTheme.type.section, color = ClawTheme.colors.text)
          approval.commandPreview?.let { preview ->
            if (approval.kind == GatewayApprovalKind.Plugin) {
              Text(text = preview, style = ClawTheme.type.caption, fontFamily = FontFamily.Monospace, color = ClawTheme.colors.textMuted, maxLines = 6, overflow = TextOverflow.Ellipsis)
            } else {
              Text(text = preview, style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted, maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
          }
        }
        ClawStatusPill(text = if (resolving) nativeString("Sending") else nativeString("Review"), status = if (resolving) ClawStatus.Warning else ClawStatus.Success)
      }
      if (approval.kind == GatewayApprovalKind.Exec) {
        ExecApprovalCommandReview(approval.commandText.resolveNativeTextResource())
      } else {
        Text(approval.commandText.resolveNativeTextResource(), style = ClawTheme.type.body, color = ClawTheme.colors.text)
      }
      ExecApprovalContext(approval)
      Text(text = execApprovalMetadata(approval), style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted, maxLines = 2, overflow = TextOverflow.Ellipsis)
      Column(modifier = Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        execApprovalActions(approval.localDecisions).forEach { action ->
          if (action.decision == "allow-once") {
            ClawPrimaryButton(
              text = action.label,
              onClick = { onResolve(approval.id, action.decision) },
              enabled = !resolving,
              modifier = Modifier.fillMaxWidth(),
            )
          } else {
            ClawSecondaryButton(
              text = action.label,
              onClick = { onResolve(approval.id, action.decision) },
              enabled = !resolving,
              modifier = Modifier.fillMaxWidth(),
            )
          }
        }
      }
    }
  }
}

@Composable
private fun ExecApprovalCommandReview(commandText: String) {
  Surface(
    modifier = Modifier.fillMaxWidth(),
    shape = RoundedCornerShape(8.dp),
    color = ClawTheme.colors.surfacePressed,
    border = BorderStroke(1.dp, ClawTheme.colors.border),
  ) {
    SelectionContainer {
      Text(
        text = commandText,
        modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 10.dp),
        style = ClawTheme.type.body.copy(fontFamily = FontFamily.Monospace),
        color = ClawTheme.colors.text,
      )
    }
  }
}

internal data class ExecApprovalAction(
  val decision: String,
  val label: String,
)

internal fun execApprovalActions(allowedDecisions: List<String>): List<ExecApprovalAction> =
  allowedDecisions.mapNotNull { decision ->
    when (decision) {
      "allow-once" -> ExecApprovalAction(decision, nativeString("Allow Once"))
      "allow-always" -> ExecApprovalAction(decision, nativeString("Allow Always"))
      "deny" -> ExecApprovalAction(decision, nativeString("Deny"))
      else -> null
    }
  }

@Composable
private fun ExecApprovalNotice(
  notice: GatewayExecApprovalNotice,
  onDismiss: () -> Unit,
) {
  ClawPanel {
    Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs)) {
      Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
        Text(
          text = gatewayExecApprovalTextForDisplay(notice.message),
          style = ClawTheme.type.body,
          color = if (notice.warning) ClawTheme.colors.warning else ClawTheme.colors.success,
        )
        // The retired card is gone by the time this renders; keep the id association
        // so the outcome stays attributable while other approval cards remain visible.
        Text(
          text = nativeString("Approval \${notice.approvalId}", notice.approvalId),
          style = ClawTheme.type.caption,
          color = ClawTheme.colors.textMuted,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
        )
      }
      ClawPlainIconButton(icon = Icons.Default.Close, contentDescription = nativeString("Dismiss approval notice"), onClick = onDismiss)
    }
  }
}

@Composable
private fun ApprovalListRow(toolCall: ChatPendingToolCall) {
  val hasIssue = toolCall.isError == true
  ClawListItem(
    title = approvalActionName(toolCall.name),
    subtitle = approvalSubtitle(toolCall, hasIssue),
    leading = { ClawIconBadge(icon = SettingsRoute.Approvals.icon) },
    trailing = { ClawStatusPill(text = if (hasIssue) nativeString("Issue") else nativeString("Review"), status = ClawStatus.Warning) },
  )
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

private fun Modifier.copySettingsMetric(
  row: SettingsMetric,
  context: Context,
): Modifier =
  if (row.copyable) {
    clickable(onClickLabel = nativeString("Copy \${row.title}", row.title)) {
      context.copyTextWithConfirmation("OpenClaw ${row.title}", row.value, nativeString("\$title copied", row.title))
    }
  } else {
    this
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

@Composable
private fun AgentListRow(
  agent: GatewayAgentSummary,
  isDefault: Boolean,
) {
  ClawListItem(
    title = agent.name?.takeIf { it.isNotBlank() } ?: agent.id,
    subtitle = if (isDefault) nativeString("Default assistant") else nativeString("Ready"),
    leading = {
      ClawAgentAvatar(source = agentAvatarSource(agent), size = 30.dp) {
        ClawTextBadge(text = agentBadge(agent))
      }
    },
    trailing = { ClawStatusPill(text = if (isDefault) nativeString("Default") else nativeString("Ready"), status = ClawStatus.Success) },
  )
}

/** First-run pairing state: the hero scan CTA shows until a gateway is paired. */
internal fun gatewayShowsScanHero(pairedGatewayCount: Int): Boolean = pairedGatewayCount == 0

/** Discovered rows show the endpoint target so users can tell twins apart before connecting. */
internal fun gatewayDiscoveredRowSubtitle(endpoint: GatewayEndpoint): String = "${endpoint.host}:${endpoint.port}"

private fun defaultAgentName(
  agents: List<GatewayAgentSummary>,
  defaultAgentId: String?,
): String {
  val defaultId = defaultAgentId?.trim().orEmpty()
  val agent = agents.firstOrNull { it.id == defaultId } ?: agents.firstOrNull()
  return agent?.name?.takeIf { it.isNotBlank() } ?: agent?.id ?: nativeString("None")
}

private fun agentBadge(agent: GatewayAgentSummary): String =
  agent.emoji?.trim()?.takeIf { it.isNotEmpty() }
    ?: badgeInitials(agent.name?.takeIf { it.isNotBlank() } ?: agent.id, fallback = "A")

internal fun approvalActionName(name: String): String {
  val cleaned =
    name
      .replace('.', ' ')
      .replace('_', ' ')
      .replace('-', ' ')
      .trim()
  return cleaned
    .split(' ')
    .filter { it.isNotBlank() }
    .joinToString(" ") { word -> word.replaceFirstChar { it.uppercaseChar() } }
    .ifBlank { nativeString("Action Request") }
}

/** Builds approval row age/error copy without exposing raw tool arguments. */
private fun approvalSubtitle(
  toolCall: ChatPendingToolCall,
  hasIssue: Boolean,
): String {
  if (hasIssue) return nativeString("Needs attention")
  val ageMs = (System.currentTimeMillis() - toolCall.startedAtMs).coerceAtLeast(0L)
  val minutes = ageMs / 60_000L
  return if (minutes < 1) nativeString("Waiting for review") else nativeString("Waiting \${minutes}m", minutes)
}

private fun execApprovalSource(approval: GatewayExecApprovalSummary): String {
  val target =
    when (approval.host) {
      "node" -> {
        approval.nodeId?.let {
          val nodeId = it.take(8)
          nativeString("Node \${nodeId}", nodeId)
        } ?: nativeString("Node")
      }

      "gateway", null -> {
        nativeString("Gateway")
      }

      else -> {
        approval.host
      }
    }
  val agent =
    approval.agentId?.let {
      val agentId = it.take(8)
      nativeString("Agent \${agentId}", agentId)
    }
  return listOfNotNull(target, agent).joinToString(" · ")
}

internal fun execApprovalMetadata(
  approval: GatewayExecApprovalSummary,
  nowMs: Long = System.currentTimeMillis(),
): String {
  val age =
    approval.createdAtMs?.let {
      val duration = formatApprovalDuration(nowMs - it)
      nativeString("Waiting \${duration}", duration)
    }
  val expires =
    approval.expiresAtMs?.let {
      val duration = formatApprovalDuration(it - nowMs)
      nativeString("Expires \${duration}", duration)
    }
  return listOfNotNull(execApprovalSource(approval), age, expires).joinToString(" · ")
}

internal fun formatApprovalDuration(deltaMs: Long): String {
  val safeDelta = deltaMs.coerceAtLeast(0L)
  val minutes = safeDelta / 60_000L
  val hours = minutes / 60L
  return when {
    minutes < 1 -> nativeString("soon")
    hours < 1 -> nativeString("\${minutes}m", minutes)
    else -> nativeString("\${hours}h", hours)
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

/** Applies query/system visibility rules while always preserving selected packages. */
internal fun filterNotificationAppsForPicker(
  apps: List<InstalledApp>,
  selectedPackages: Set<String>,
  query: String,
  showSystemApps: Boolean,
): List<InstalledApp> {
  val normalizedQuery = query.trim().lowercase()
  return apps.filter { app ->
    val selected = app.packageName in selectedPackages
    val visibleByType = showSystemApps || !app.isSystemApp || selected
    val visibleBySearch =
      normalizedQuery.isEmpty() ||
        app.label.lowercase().contains(normalizedQuery) ||
        app.packageName.lowercase().contains(normalizedQuery)
    visibleByType && visibleBySearch
  }
}

private fun notificationPackageSelectionSummary(
  mode: NotificationPackageFilterMode,
  selectedCount: Int,
): String =
  when (mode) {
    NotificationPackageFilterMode.Allowlist -> {
      if (selectedCount == 0) {
        nativeString("No apps selected. Nothing forwards until you add apps.")
      } else if (selectedCount == 1) {
        nativeString("\$selectedCount app allowed to forward.", selectedCount)
      } else {
        nativeString("\$selectedCount apps allowed to forward.", selectedCount)
      }
    }

    NotificationPackageFilterMode.Blocklist -> {
      if (selectedCount == 0) {
        nativeString("No apps blocked. Apps can forward unless you add blocks.")
      } else if (selectedCount == 1) {
        nativeString("\$selectedCount app blocked from forwarding.", selectedCount)
      } else {
        nativeString("\$selectedCount apps blocked from forwarding.", selectedCount)
      }
    }
  }

private fun notificationAppBadge(label: String): String = badgeInitials(label.replace('.', ' '), fallback = "A")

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

@Composable
internal fun SettingsTogglePanel(rows: List<SettingsToggleRow>) {
  ClawListPanel(items = rows, contentPadding = PaddingValues(0.dp)) { row ->
    SettingsToggleListRow(row)
  }
}

@Composable
private fun SettingsToggleListRow(row: SettingsToggleRow) {
  Row(
    modifier =
      Modifier
        .fillMaxWidth()
        .heightIn(min = 56.dp)
        .toggleable(value = row.checked, enabled = row.enabled, role = Role.Switch, onValueChange = row.onCheckedChange)
        .padding(horizontal = 10.dp, vertical = 6.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs),
  ) {
    Icon(imageVector = row.icon, contentDescription = null, modifier = Modifier.size(19.dp), tint = ClawTheme.colors.text)
    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
      Text(text = row.title, style = ClawTheme.type.body, color = ClawTheme.colors.text, maxLines = 1)
      Text(text = row.subtitle, style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted, maxLines = 2, overflow = TextOverflow.Ellipsis)
    }
    Switch(checked = row.checked, onCheckedChange = null, modifier = Modifier.minimumInteractiveComponentSize(), enabled = row.enabled)
  }
}

/** These diagnostics have no detail view, so their rows must show complete values. */
@Composable
internal fun SettingsMetricPanel(rows: List<SettingsMetric>) {
  val context = LocalContext.current
  ClawListPanel(items = rows) { row ->
    ClawListItem(
      title = row.title,
      subtitle = row.value,
      metadata = nativeString("Tap to copy").takeIf { row.copyable },
      modifier = Modifier.copySettingsMetric(row, context),
      trailing =
        if (row.copyable) {
          {
            Icon(imageVector = Icons.Default.ContentCopy, contentDescription = null, modifier = Modifier.size(14.dp), tint = ClawTheme.colors.text)
          }
        } else {
          null
        },
    )
  }
}

/** Returns true when either fine or coarse location is available to settings callers. */
internal fun hasLocationPermission(context: Context): Boolean =
  context.hasPermission(Manifest.permission.ACCESS_FINE_LOCATION) ||
    context.hasPermission(Manifest.permission.ACCESS_COARSE_LOCATION)

private fun hasBackgroundLocationPermission(context: Context): Boolean = context.hasPermission(Manifest.permission.ACCESS_BACKGROUND_LOCATION)

internal fun openNotificationListenerSettings(context: Context) {
  val intent = Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
  context.startActivity(intent)
}

private fun openAppPermissionSettings(context: Context) {
  val intent =
    Intent(
      Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
      Uri.fromParts("package", context.packageName, null),
    ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
  context.startActivity(intent)
}
