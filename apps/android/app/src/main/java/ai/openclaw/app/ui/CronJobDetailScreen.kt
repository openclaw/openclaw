package ai.openclaw.app.ui

import ai.openclaw.app.CronEditorDraftState
import ai.openclaw.app.CronRunReturn
import ai.openclaw.app.GatewayCronActionState
import ai.openclaw.app.GatewayCronJobDetail
import ai.openclaw.app.GatewayCronJobDetailFailure
import ai.openclaw.app.GatewayCronJobDetailState
import ai.openclaw.app.GatewayCronNoticeKind
import ai.openclaw.app.GatewayCronRunHistoryState
import ai.openclaw.app.GatewayCronRunSummary
import ai.openclaw.app.GatewayModelSummary
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.resolveNativeText
import ai.openclaw.app.reconcileRestoredAction
import ai.openclaw.app.ui.design.ClawEmptyState
import ai.openclaw.app.ui.design.ClawLoadingState
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.rememberLazyListState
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
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.delay

private const val RUNNING_JOB_POLL_MS = 2_000L

private enum class CronDetailPage {
  Overview,
  Configuration,
  History,
  Run,
  Edit,
}

@Composable
internal fun CronJobDetailScreen(
  viewModel: MainViewModel,
  jobId: String,
  links: ShellLinks,
  onBack: () -> Unit,
) {
  val detailState by viewModel.cronJobDetailState.collectAsState()
  val historyState by viewModel.cronRunHistoryState.collectAsState()
  val actionState by viewModel.cronActionState.collectAsState()
  val pendingRunJobIds by viewModel.pendingCronRunJobIds.collectAsState()
  val canEdit by viewModel.operatorAdminScopeAvailable.collectAsState()
  val connection by viewModel.gatewayConnectionDisplay.collectAsState()
  val gatewayName by viewModel.serverName.collectAsState()
  val activeGatewayId by viewModel.activeGatewayStableId.collectAsState()
  val connected = connection.isConnected
  val activity = LocalActivity.current
  val runReturn = remember(jobId) { viewModel.cronRunReturn?.takeIf { it.jobId == jobId } }
  var page by rememberSaveable(jobId) { mutableStateOf(if (runReturn == null) CronDetailPage.Overview else CronDetailPage.Run) }
  var selectedRun by remember(jobId) { mutableStateOf(runReturn?.run) }
  var runFromHistory by rememberSaveable(jobId) { mutableStateOf(runReturn?.fromHistory == true) }
  val historyListState = rememberLazyListState()
  LaunchedEffect(jobId) { viewModel.cronRunReturn = null }
  val ownerGatewayId by rememberSaveable(jobId) { mutableStateOf(activeGatewayId) }

  fun leave() {
    viewModel.cronEditorDraftMemory.clear(jobId)
    viewModel.dismissCronActionNotice(jobId)
    onBack()
  }

  fun navigateUp() {
    when {
      page == CronDetailPage.Overview -> leave()
      page == CronDetailPage.Run && runFromHistory -> page = CronDetailPage.History
      else -> page = CronDetailPage.Overview
    }
  }
  BackHandler(onBack = ::navigateUp)

  LaunchedEffect(activeGatewayId) {
    if (ownerGatewayId != null && activeGatewayId != ownerGatewayId) leave()
  }

  DisposableEffect(activity, viewModel, jobId) {
    onDispose {
      viewModel.clearCronJobDetail()
      if (cronDetailDisposalClearsTransientState(activity?.isChangingConfigurations == true)) {
        viewModel.cronEditorDraftMemory.clear(jobId)
        viewModel.dismissCronActionNotice(jobId)
      }
    }
  }

  LaunchedEffect(connected, jobId) {
    if (connected) viewModel.loadCronJobDetail(jobId)
  }

  val loaded = (detailState as? GatewayCronJobDetailState.Loaded)?.job?.takeIf { it.id == jobId }
  var lastJob by remember(jobId) { mutableStateOf<GatewayCronJobDetail?>(null) }
  LaunchedEffect(loaded) { if (loaded != null) lastJob = loaded }
  val failure = (detailState as? GatewayCronJobDetailState.Error)?.takeIf { it.id == jobId }?.reason
  val job = loaded ?: lastJob?.takeIf { failure != GatewayCronJobDetailFailure.Missing && failure != GatewayCronJobDetailFailure.AccessDenied }

  val lifecycle = LocalLifecycleOwner.current.lifecycle
  val watchRun = connected && page == CronDetailPage.Overview && jobId !in pendingRunJobIds
  val running = job?.runningAtMs != null
  var watchedRun by remember(jobId) { mutableStateOf(false) }
  LaunchedEffect(watchRun, running) {
    if (watchRun && running) {
      watchedRun = true
      lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
        while (true) {
          delay(RUNNING_JOB_POLL_MS)
          viewModel.refreshCronJobDetail(jobId)
        }
      }
    } else if (watchedRun && !running) {
      watchedRun = false
      viewModel.refreshCronRunHistory(jobId)
    }
  }

  var draft by remember(viewModel, jobId) { mutableStateOf(viewModel.cronEditorDraftMemory.get(jobId)) }
  var restoredDraftNeedsActionCheck by remember(viewModel, jobId) { mutableStateOf(draft?.savePending == true) }

  fun updateDraft(value: CronEditorDraftState?) {
    draft = value
    viewModel.cronEditorDraftMemory.set(jobId, value)
  }
  LaunchedEffect(connected, actionState, restoredDraftNeedsActionCheck) {
    if (restoredDraftNeedsActionCheck) {
      updateDraft(draft?.reconcileRestoredAction(isConnected = connected, jobId = jobId, actionState = actionState))
      restoredDraftNeedsActionCheck = false
    }
  }
  LaunchedEffect(connected) {
    if (!connected) updateDraft(draft?.saveAborted())
  }
  LaunchedEffect(loaded) {
    loaded?.takeIf { it.scheduleEditable }?.let { current ->
      updateDraft(draft?.observeJob(current) ?: CronEditorDraftState.from(current))
    }
  }
  LaunchedEffect(actionState, loaded) {
    val notice = (actionState as? GatewayCronActionState.Notice)?.takeIf { it.id == jobId } ?: return@LaunchedEffect
    val observed = draft?.observeSaveNotice(notice.kind)
    updateDraft(
      loaded?.takeIf { it.scheduleEditable }?.let { current ->
        observed?.observeJob(current) ?: CronEditorDraftState.from(current)
      } ?: observed,
    )
  }
  val notice = (actionState as? GatewayCronActionState.Notice)?.takeIf { it.id == jobId }
  val context = LocalContext.current
  LaunchedEffect(notice) {
    when {
      notice?.kind == GatewayCronNoticeKind.Success && !notice.deleted && page == CronDetailPage.Edit -> {
        Toast.makeText(context, nativeString("Changes saved"), Toast.LENGTH_SHORT).show()
        page = CronDetailPage.Overview
        viewModel.dismissCronActionNotice(jobId)
      }
    }
  }

  if (notice?.deleted == true) {
    WorkPage(title = nativeString("Automation"), onNavigate = ::leave) {
      item {
        ClawEmptyState(
          title = nativeString("Automation deleted"),
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_event_busy),
          action = { ClawSecondaryButton(nativeString("Automations"), ::leave) },
        )
      }
    }
    return
  }

  if (job == null) {
    CronDetailUnavailablePage(
      gatewayName = gatewayName,
      connected = connected,
      failure = failure,
      onReload = { viewModel.loadCronJobDetail(jobId) },
      onReconnect = viewModel::refreshGatewayConnection,
      onOpenGateway = links.openGateway,
      onBack = ::leave,
    )
    return
  }

  fun openRun(
    run: GatewayCronRunSummary,
    fromHistory: Boolean,
  ) {
    selectedRun = run
    runFromHistory = fromHistory
    page = CronDetailPage.Run
  }

  val models by viewModel.modelCatalog.collectAsState()
  val agents by viewModel.gatewayAgents.collectAsState()
  val defaultAgentId by viewModel.gatewayDefaultAgentId.collectAsState()
  val agentId = job.agentId ?: defaultAgentId
  val agentName = agents.firstOrNull { it.id == agentId }?.name ?: agentId ?: nativeString("Default agent")
  val shownRun = selectedRun
  val shownPage = if (page == CronDetailPage.Run && shownRun == null) CronDetailPage.History else page

  when (shownPage) {
    CronDetailPage.History -> {
      CronRunHistoryScreen(
        jobName = job.name,
        state = historyState,
        connected = connected,
        listState = historyListState,
        onRefresh = { viewModel.refreshCronRunHistory(jobId) },
        onLoadOlder = { viewModel.loadOlderCronRuns(jobId) },
        onOpenRun = { openRun(it, fromHistory = true) },
        onBack = { page = CronDetailPage.Overview },
      )
    }

    CronDetailPage.Run -> {
      CronRunDetailScreen(
        run = requireNotNull(shownRun),
        jobName = job.name,
        agentName = agentName.takeIf { job.payloadKind == "agentTurn" || job.payloadKind == "systemEvent" },
        onOpenFiles = {
          viewModel.cronRunReturn = CronRunReturn(jobId, shownRun, runFromHistory)
          links.openFiles()
        },
        onBack = ::navigateUp,
      )
    }

    CronDetailPage.Configuration -> {
      CronConfigurationPage(job, onBack = ::navigateUp)
    }

    CronDetailPage.Edit -> {
      CronEditorScreen(
        job = job,
        draft = draft ?: CronEditorDraftState.from(job),
        onDraftChange = ::updateDraft,
        actionState = actionState,
        models = models,
        connected = connected,
        canEdit = canEdit,
        gatewayName = gatewayName,
        onSave = { edit -> viewModel.updateCronJob(original = job, edit = edit) },
        onReconnect = viewModel::refreshGatewayConnection,
        onBack = { page = CronDetailPage.Overview },
      )
    }

    CronDetailPage.Overview -> {
      CronOverviewPage(
        viewModel = viewModel,
        job = job,
        links = links,
        gatewayName = gatewayName,
        connected = connected,
        canEdit = canEdit,
        refreshFailed = failure != null,
        queued = jobId in pendingRunJobIds,
        busy = actionState is GatewayCronActionState.Running,
        notice = notice,
        unsavedChanges = draft?.requiresResolution == true,
        historyState = historyState,
        agentName = agentName,
        models = models,
        onOpenHistory = { page = CronDetailPage.History },
        onOpenRun = { openRun(it, fromHistory = false) },
        onEdit = { page = CronDetailPage.Edit },
        onOpenConfiguration = { page = CronDetailPage.Configuration },
        onBack = ::leave,
      )
    }
  }
}

internal fun cronDetailDisposalClearsTransientState(isChangingConfigurations: Boolean): Boolean = !isChangingConfigurations

@Composable
private fun CronDetailUnavailablePage(
  gatewayName: String?,
  connected: Boolean,
  failure: GatewayCronJobDetailFailure?,
  onReload: () -> Unit,
  onReconnect: () -> Unit,
  onOpenGateway: () -> Unit,
  onBack: () -> Unit,
) {
  WorkPage(title = nativeString("Automation"), onNavigate = onBack) {
    when {
      !connected || failure == GatewayCronJobDetailFailure.Offline -> {
        workOfflineItems(gatewayName, onReconnect, onOpenGateway)
      }

      failure == GatewayCronJobDetailFailure.Missing -> {
        item {
          ClawEmptyState(
            title = nativeString("Automation not found"),
            icon = ImageVector.vectorResource(R.drawable.ic_symbol_event_busy),
            action = { ClawSecondaryButton(nativeString("Automations"), onBack) },
          )
        }
      }

      failure == GatewayCronJobDetailFailure.AccessDenied -> {
        item {
          ClawEmptyState(
            title = nativeString("You can’t view this automation"),
            body = nativeString("Sign in with an account that can manage it."),
            icon = ImageVector.vectorResource(R.drawable.ic_symbol_lock),
          )
        }
      }

      failure == GatewayCronJobDetailFailure.Failed -> {
        item { WorkLoadFailure(nativeString("Couldn’t load automation"), onReload) }
      }

      else -> {
        item { ClawLoadingState(nativeString("Loading automation")) }
      }
    }
  }
}

@Composable
private fun CronOverviewPage(
  viewModel: MainViewModel,
  job: GatewayCronJobDetail,
  links: ShellLinks,
  gatewayName: String?,
  connected: Boolean,
  canEdit: Boolean,
  refreshFailed: Boolean,
  queued: Boolean,
  busy: Boolean,
  notice: GatewayCronActionState.Notice?,
  unsavedChanges: Boolean,
  historyState: GatewayCronRunHistoryState,
  agentName: String,
  models: List<GatewayModelSummary>,
  onOpenHistory: () -> Unit,
  onOpenRun: (GatewayCronRunSummary) -> Unit,
  onEdit: () -> Unit,
  onOpenConfiguration: () -> Unit,
  onBack: () -> Unit,
) {
  val sessions by viewModel.chatSessions.collectAsState()
  val active = queued || job.runningAtMs != null
  val writable = canEdit && connected
  val jobs by viewModel.cronJobs.collectAsState()
  var moreOpen by rememberSaveable(job.id) { mutableStateOf(false) }
  var deleteOpen by rememberSaveable(job.id, job.configRevision, writable) { mutableStateOf(false) }

  if (moreOpen && writable) {
    CronMoreActionsSheet(
      job = job,
      running = active,
      onDelete = {
        moreOpen = false
        deleteOpen = true
      },
      onDismiss = { moreOpen = false },
    )
  }
  if (deleteOpen && writable) {
    CronDeleteDialog(
      job = job,
      running = active,
      nameRepeats = jobs.any { it.id != job.id && it.name == job.name },
      gatewayName = gatewayName ?: nativeString("the gateway"),
      onDelete = {
        deleteOpen = false
        viewModel.deleteCronJob(job.id, job.configRevision)
      },
      onDismiss = { deleteOpen = false },
    )
  }

  WorkPage(
    title = nativeString("Automation"),
    onNavigate = onBack,
    actions = {
      if (writable && !active && job.scheduleEditable) {
        ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_edit), nativeString("Edit automation"), onEdit, enabled = !busy)
      }
    },
    footer =
      if (!writable) {
        null
      } else {
        {
          CronActionBar(
            job = job,
            active = active,
            enabled = !active && !busy && !unsavedChanges,
            moreEnabled = !busy,
            runFailure = notice?.takeIf { it.runNotStarted }?.message?.resolveNativeText(),
            onRun = { viewModel.runCronJob(job.id) },
            onToggleEnabled = { viewModel.setCronJobEnabled(id = job.id, enabled = !job.enabled, configRevision = job.configRevision) },
            onMore = { moreOpen = true }.takeIf { !queued || job.runningAtMs != null },
          )
        }
      },
  ) {
    if (!connected) {
      item {
        ClawStatusStrip(
          text = nativeString("Offline"),
          modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_cloud_off),
          actionLabel = nativeString("Retry"),
          onAction = viewModel::refreshGatewayConnection,
        )
      }
    } else if (refreshFailed) {
      item {
        ClawStatusStrip(
          text = nativeString("Couldn’t refresh automation"),
          modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_error_outline),
          status = ClawStatus.Danger,
          actionLabel = nativeString("Retry"),
          onAction = { viewModel.loadCronJobDetail(job.id) },
        )
      }
    }
    item { CronSummary(job, active = if (job.runningAtMs != null) nativeString("Running") else nativeString("Queued").takeIf { queued }, offlineGateway = (gatewayName ?: nativeString("Gateway")).takeIf { !connected }) }
    if (connected && !canEdit) item { CronViewOnlyNote() }
    if (unsavedChanges) {
      item {
        ClawStatusStrip(
          text = nativeString("Unsaved changes"),
          modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_edit),
          actionLabel = nativeString("Edit"),
          onAction = onEdit,
        )
      }
    }
    if (notice != null && notice.kind != GatewayCronNoticeKind.Success && !notice.runNotStarted) item { CronNotice(notice) }
    item {
      WorkPair(
        first = {
          WorkBox { Text(cronTaskText(job), Modifier.padding(12.dp), style = ClawTheme.type.body, color = ClawTheme.colors.text) }
          CronRecentRuns(historyState, onOpenHistory, onOpenRun, onRefresh = { viewModel.refreshCronRunHistory(job.id) })
        },
        second = {
          val boundChat = job.sessionKey?.takeIf { job.sessionTarget == "current" || job.sessionTarget.startsWith("session:") }
          val boundSession = sessions.firstOrNull { it.key == boundChat }
          val usesModel = job.payloadKind == "agentTurn" || job.payloadKind == "systemEvent"
          WorkSectionLabel(nativeString("Details"))
          if (job.scheduleKind != "on-exit") WorkRow(nativeString("Schedule"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_repeat), value = job.scheduleLabel.resolveNativeText())
          WorkRow(nativeString("Run in"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_chat_bubble_outline), value = cronSessionTargetLabel(job.sessionTarget))
          if (usesModel) {
            WorkRow(nativeString("Agent"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_person_outline), value = agentName)
            WorkRow(
              nativeString("Model"),
              icon = ImageVector.vectorResource(R.drawable.ic_symbol_deployed_code),
              value = job.payloadModel?.let { model -> models.firstOrNull { it.id == model || "$\${it.provider}/$\${it.id}" == model }?.name ?: model } ?: nativeString("Agent default"),
            )
          }
          if (job.payloadKind == "systemEvent") {
            WorkRow(nativeString("System event"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_notifications), detail = cronWakeModeLabel(job.wakeMode))
          }
          if (boundChat != null) {
            WorkRow(
              boundSession?.let { it.label ?: it.displayName ?: it.derivedTitle } ?: nativeString("Open chat"),
              icon = ImageVector.vectorResource(R.drawable.ic_symbol_forum),
              onClick = { links.openChat(boundChat, job.agentId) },
            )
          }
          WorkRow(nativeString("Configuration"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_tune), onClick = onOpenConfiguration)
        },
      )
    }
  }
}

@Composable
private fun CronSummary(
  job: GatewayCronJobDetail,
  active: String?,
  offlineGateway: String?,
) {
  val nextRun = offlineGateway ?: cronNextRunText(job)
  val textColor = ClawTheme.colors.text
  Column(Modifier.padding(start = 12.dp, top = 9.dp, end = 12.dp, bottom = 14.dp), verticalArrangement = Arrangement.spacedBy(3.dp)) {
    Text(
      job.name,
      Modifier.semantics { heading() },
      style = ClawTheme.type.title.copy(fontSize = 25.sp, lineHeight = 32.5.sp, fontWeight = FontWeight.Bold),
      color = textColor,
    )
    Text(
      buildAnnotatedString {
        if (active != null && offlineGateway == null) {
          withStyle(SpanStyle(color = textColor, fontWeight = FontWeight.Bold)) { append(active) }
          append(" · ")
        }
        append(nextRun)
      },
      Modifier.semantics { liveRegion = LiveRegionMode.Polite },
      style = ClawTheme.type.label.copy(fontWeight = FontWeight.Normal),
      color = ClawTheme.colors.textMuted,
    )
  }
}

@Composable
private fun CronViewOnlyNote() {
  Row(Modifier.padding(start = 12.dp, end = 12.dp, bottom = 14.dp), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
    Icon(ImageVector.vectorResource(R.drawable.ic_symbol_lock), contentDescription = null, modifier = Modifier.size(18.dp), tint = ClawTheme.colors.textMuted)
    WorkNote(nativeString("Only admins can edit automations."), Modifier)
  }
}

@Composable
private fun CronNotice(notice: GatewayCronActionState.Notice) {
  val (icon, status) =
    when (notice.kind) {
      GatewayCronNoticeKind.Success -> R.drawable.ic_symbol_check_circle to ClawStatus.Success
      GatewayCronNoticeKind.Warning -> R.drawable.ic_symbol_info to ClawStatus.Warning
      GatewayCronNoticeKind.Error -> R.drawable.ic_symbol_error_outline to ClawStatus.Danger
    }
  ClawStatusStrip(
    text = notice.message.resolveNativeText(),
    modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
    icon = ImageVector.vectorResource(icon),
    status = status,
  )
}

private val runPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp)
private val togglePadding = PaddingValues(horizontal = 11.dp, vertical = 8.dp)

@Composable
private fun CronActionBar(
  job: GatewayCronJobDetail,
  active: Boolean,
  enabled: Boolean,
  moreEnabled: Boolean,
  runFailure: String?,
  onRun: () -> Unit,
  onToggleEnabled: () -> Unit,
  onMore: (() -> Unit)?,
) {
  runFailure?.let {
    Text(
      it,
      Modifier.fillMaxWidth().semantics { liveRegion = LiveRegionMode.Assertive },
      style = ClawTheme.type.label,
      color = ClawTheme.colors.warning,
      textAlign = TextAlign.Center,
    )
  }
  WorkActionBar {
    val commandName = job.payloadCommandArgv?.let(::cronCommandName)
    val runIcon = ImageVector.vectorResource(R.drawable.ic_symbol_play_arrow).takeIf { commandName == null && !active }
    val runLabel =
      when {
        active -> nativeString("Run now")
        runFailure != null -> nativeString("Retry")
        commandName != null -> nativeString("Run \${command}", commandName)
        job.enabled -> nativeString("Run now")
        else -> nativeString("Run once")
      }
    val toggle: @Composable () -> Unit = {
      if (job.enabled) {
        ClawTextButton(nativeString("Pause"), onToggleEnabled, enabled = enabled, icon = ImageVector.vectorResource(R.drawable.ic_symbol_pause), contentPadding = togglePadding)
      } else {
        ClawSecondaryButton(nativeString("Resume"), onToggleEnabled, enabled = enabled, icon = ImageVector.vectorResource(R.drawable.ic_symbol_play_circle), contentPadding = togglePadding)
      }
    }
    if (!job.enabled) toggle()
    if (active || !job.enabled) {
      ClawTextButton(runLabel, onRun, enabled = enabled, icon = runIcon, contentPadding = runPadding)
    } else {
      ClawSecondaryButton(runLabel, onRun, enabled = enabled, icon = runIcon, contentPadding = runPadding)
    }
    if (job.enabled) toggle()
    onMore?.let { ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_more_vert), nativeString("More actions"), it, enabled = moreEnabled) }
  }
}

private const val RECENT_RUN_COUNT = 3

@Composable
private fun CronRecentRuns(
  state: GatewayCronRunHistoryState,
  onOpenHistory: () -> Unit,
  onOpenRun: (GatewayCronRunSummary) -> Unit,
  onRefresh: () -> Unit,
) {
  val loaded = state as? GatewayCronRunHistoryState.Loaded
  val runs = loaded?.runs.orEmpty()
  WorkHeading(nativeString("Recent runs")) {
    if (runs.size >= RECENT_RUN_COUNT) {
      ClawTextButton(nativeString("Run history"), onOpenHistory)
    } else {
      ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_refresh), nativeString("Refresh runs"), onRefresh, enabled = loaded?.busy != true)
    }
  }
  when {
    state is GatewayCronRunHistoryState.Error -> WorkNote(nativeString("Couldn’t load runs"))
    loaded == null -> WorkNote(nativeString("Loading runs"))
    runs.isEmpty() -> WorkNote(nativeString("No runs yet"))
    else -> runs.take(RECENT_RUN_COUNT).forEach { run -> CronRunRow(run) { onOpenRun(run) } }
  }
}

@Composable
private fun CronConfigurationPage(
  job: GatewayCronJobDetail,
  onBack: () -> Unit,
) {
  val context = LocalContext.current
  val copy: @Composable (String, String) -> Unit = { title, value ->
    WorkCopyRow(title, value) { context.copyTextWithConfirmation("OpenClaw $title", value, nativeString("\${title} copied", title)) }
  }
  WorkPage(title = nativeString("Configuration"), onNavigate = onBack) {
    item { Text(job.name, Modifier.fillMaxWidth().padding(12.dp).semantics { heading() }, style = ClawTheme.type.section, color = ClawTheme.colors.text) }
    item {
      WorkPair(
        first = {
          WorkSectionLabel(nativeString("Schedule"))
          copy(nativeString("Session target"), job.sessionTarget)
          job.scheduleCronExpr?.let { copy(nativeString("Expression"), it) }
          job.scheduleTimezone?.let { copy(nativeString("Time zone"), it) }
          job.scheduleAt?.let { copy(nativeString("Run at"), it) }
          job.scheduleCommand?.let { copy(nativeString("Command"), it) }
          job.scheduleCwd?.let { copy(nativeString("Working directory"), it) }
          job.scheduleEveryMs?.let { WorkRow(nativeString("Interval"), value = job.scheduleLabel.resolveNativeText()) }
          job.scheduleAnchorMs?.let { WorkRow(nativeString("Starts"), value = formatCronTimestamp(it)) }
          job.scheduleStaggerMs?.takeIf { it > 0L }?.let { WorkRow(nativeString("Stagger"), value = cronDurationLabel(it)) }
          WorkRow(nativeString("Wake"), value = cronWakeModeLabel(job.wakeMode))
          WorkRow(nativeString("Delete after run"), value = if (job.deleteAfterRun) nativeString("Yes") else nativeString("No"))
          WorkSectionLabel(nativeString("Delivery"))
          WorkRow(nativeString("Mode"), value = cronDeliveryModeLabel(job.delivery?.mode))
          job.delivery?.channel?.let { WorkRow(nativeString("Channel"), value = cronDeliveryChannelLabel(it)) }
          job.delivery?.to?.let { copy(nativeString("Recipient"), it) }
          job.delivery?.accountId?.let { WorkRow(nativeString("Account"), value = it) }
          WorkRow(nativeString("Failure alert"), value = cronFailureAlertText(job))
          job.failureAlert.cooldownMs
            ?.takeIf { it > 0L }
            ?.let { WorkRow(nativeString("Cooldown"), value = cronDurationLabel(it)) }
        },
        second = {
          WorkSectionLabel(nativeString("Activity"))
          WorkRow(nativeString("Created"), value = formatCronTimestamp(job.createdAtMs))
          WorkRow(nativeString("Updated"), value = formatCronTimestamp(job.updatedAtMs))
          WorkRow(nativeString("Last run"), value = formatCronTimestamp(job.lastRunAtMs))
          job.lastDurationMs?.let { WorkRow(nativeString("Duration"), value = cronDurationLabel(it)) }
          WorkRow(nativeString("Consecutive errors"), value = (job.consecutiveErrors ?: 0L).toString())
          job.consecutiveSkipped?.takeIf { it > 0L }?.let { WorkRow(nativeString("Consecutive skips"), value = it.toString()) }
          job.lastDeliveryStatus?.let { WorkRow(nativeString("Last delivery"), value = cronDeliveryStatusLabel(it)) }
          copy(nativeString("Automation ID"), job.id)
        },
      )
    }
    if (job.description.isNotBlank()) {
      item {
        WorkSectionLabel(nativeString("Description"))
        WorkBodyText(job.description)
      }
    }
  }
}

private fun cronFailureAlertText(job: GatewayCronJobDetail): String {
  val alert = job.failureAlert
  val after = alert.after
  return when {
    alert.enabled == false -> nativeString("Off")
    after == 1L -> nativeString("After 1 error")
    after != null -> nativeString("After \${count} errors", after)
    alert.enabled == null -> nativeString("Default")
    else -> nativeString("On")
  }
}
