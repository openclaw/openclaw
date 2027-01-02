package ai.openclaw.app.ui.chat

import ai.openclaw.app.GatewayCronJobSummary
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatAutomationState
import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.chat.loadChatAutomation
import ai.openclaw.app.chat.loadSessionAutomations
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.resolveNativeTextResource
import ai.openclaw.app.operatorScopesAllowAdmin
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawRowValue
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.serialization.json.Json

private val automationJson = Json { ignoreUnknownKeys = true }
private val automationShape = RoundedCornerShape(18.dp)

/** Automations each turn saved, keyed by the reply that confirms them. */
internal fun chatTurnAutomations(messages: List<ChatMessage>): Map<String, List<String>> = chatTurnResults(messages) { it.toolActivity?.createdAutomationId }.mapValues { it.value.distinct() }

/** The current schedule of the automations a turn saved, not the one it had when it was created. */
@Composable
internal fun ChatAutomationReceipts(
  viewModel: MainViewModel,
  owner: ChatComposerOwner,
  jobIds: List<String>,
  onOpen: (String) -> Unit,
) {
  val connection by viewModel.gatewayConnectionDisplay.collectAsState()
  val jobs by viewModel.cronJobs.collectAsState()
  val operatorScopes by viewModel.operatorScopes.collectAsState()
  val seesAll = operatorScopesAllowAdmin(operatorScopes)
  var states by remember(owner, jobIds, seesAll) { mutableStateOf<Map<String, ChatAutomationState>>(emptyMap()) }
  val revisions by viewModel.cronJobRevisions.collectAsState()
  LaunchedEffect(owner, jobIds, connection.isConnected, seesAll, jobs, jobIds.map(revisions::get)) {
    if (!connection.isConnected) return@LaunchedEffect
    val lease = viewModel.chatRequestLease(owner) ?: return@LaunchedEffect
    for (id in jobIds) loadChatAutomation(lease, automationJson, id, seesAll)?.let { states = states + (id to it) }
  }
  Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
    jobIds.forEach { id -> ChatAutomationReceipt(states[id]) { onOpen(id) } }
  }
}

@Composable
internal fun ChatAutomationReceipt(
  state: ChatAutomationState?,
  onOpen: () -> Unit,
) {
  val card = Modifier.width(IntrinsicSize.Max).clip(automationShape).background(ClawTheme.colors.surface)
  when (state) {
    is ChatAutomationState.Available -> {
      ChatAutomationRow(state.job, card, showsFailure = false, onOpen = onOpen)
    }

    ChatAutomationState.Deleted -> {
      ClawRow(
        title = nativeString("Automation"),
        modifier = card,
        detail = nativeString("Deleted"),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_event_busy),
      )
    }

    // Its page still says whether the network, access or the automation itself is the problem.
    null -> {
      ClawRow(
        title = nativeString("Automation"),
        modifier = card,
        detail = nativeString("Created in this chat"),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_schedule),
        onClick = onOpen,
      )
    }
  }
}

@Composable
private fun ChatAutomationRow(
  job: GatewayCronJobSummary,
  modifier: Modifier = Modifier,
  showsFailure: Boolean,
  onOpen: () -> Unit,
) {
  val failed = showsFailure && job.lastRunStatus == "error"
  ClawRow(
    title = job.name,
    modifier = modifier,
    detail = job.scheduleLabel.resolveNativeTextResource(),
    icon = ImageVector.vectorResource(R.drawable.ic_symbol_schedule),
    trailing =
      if (job.enabled && !failed) {
        null
      } else {
        {
          if (job.enabled) {
            ClawRowValue(nativeString("Run failed"), color = ClawTheme.colors.warning)
          } else {
            ClawRowValue(nativeString("Paused"))
          }
        }
      },
    onClick = onOpen,
  )
}

/** The chat's automations, by the binding the Gateway keeps rather than by name. */
@Composable
internal fun ChatInfoAutomations(
  viewModel: MainViewModel,
  owner: ChatComposerOwner,
  connected: Boolean,
  onOpen: (String) -> Unit,
) {
  val changes by viewModel.cronJobs.collectAsState()
  var jobs by remember(owner) { mutableStateOf<List<GatewayCronJobSummary>>(emptyList()) }
  val revisions by viewModel.cronJobRevisions.collectAsState()
  LaunchedEffect(owner, connected, changes, revisions) {
    if (!connected) return@LaunchedEffect
    val lease = viewModel.chatRequestLease(owner)?.takeIf { it.supportsMethod("cron.list") } ?: return@LaunchedEffect
    try {
      jobs = loadSessionAutomations(lease, automationJson, owner.sessionKey, owner.agentId)
    } catch (failure: Exception) {
      currentCoroutineContext().ensureActive()
      if (failure is CancellationException) return@LaunchedEffect
      // Automations are an extra here; their own page reports why they cannot be read.
    }
  }
  if (jobs.isNotEmpty()) ChatInfoAutomationCard(jobs, onOpen)
}

@Composable
internal fun ChatInfoAutomationCard(
  jobs: List<GatewayCronJobSummary>,
  onOpen: (String) -> Unit,
) {
  Column(Modifier.clip(automationShape).background(ClawTheme.colors.surface)) {
    jobs.forEach { job -> ChatAutomationRow(job, showsFailure = true) { onOpen(job.id) } }
  }
}
