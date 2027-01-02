package ai.openclaw.app.ui

import ai.openclaw.app.GatewayApprovalKind
import ai.openclaw.app.GatewayApprovalTerminalStatus
import ai.openclaw.app.GatewayExecApprovalSummary
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatPendingToolCall
import ai.openclaw.app.gatewayExecApprovalTextForDisplay
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTextButton
import androidx.activity.compose.BackHandler
import androidx.annotation.DrawableRes
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp

@Composable
internal fun ApprovalsSettingsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
) {
  val isConnected by viewModel.isConnected.collectAsState()
  val inbox by viewModel.execApprovalInbox.collectAsState()
  val agents by viewModel.gatewayAgents.collectAsState()
  val sessions by viewModel.chatSessions.collectAsState()
  val toolCalls by viewModel.chatPendingToolCalls.collectAsState()
  val gatewayName = settingsGatewayName(viewModel)
  var reviewId by rememberSaveable { mutableStateOf<String?>(null) }
  val names = { approval: GatewayExecApprovalSummary ->
    ApprovalNames(
      gateway = gatewayName,
      agent = agents.firstOrNull { it.id == approval.agentId }?.name?.takeIf(String::isNotBlank) ?: approval.agentId,
      chat = sessions.firstOrNull { it.key == approval.sessionKey }?.let { it.label ?: it.displayName ?: it.derivedTitle },
    )
  }
  SettingsRefreshOnConnect(isConnected) { viewModel.refreshExecApprovals() }

  val review = findCommandApproval(reviewId, inbox.approvals, inbox.records)
  if (review != null) {
    BackHandler { reviewId = null }
    CommandReviewPage(
      approval = review,
      names = names(review.request),
      connected = isConnected,
      onRefresh = viewModel::refreshExecApprovals,
      onResolve = { viewModel.resolveExecApproval(review.request, it) },
      onBack = { reviewId = null },
    )
    return
  }

  SettingsPage(
    title = nativeString("Command approvals"),
    onBack = onBack,
    actions = { RefreshButton(isConnected && !inbox.refreshing, viewModel::refreshExecApprovals) },
  ) {
    if (!isConnected) {
      ClawStatusStrip(
        nativeString("\$gatewayName is offline", gatewayName),
        Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
        icon = symbol(R.drawable.ic_symbol_cloud_off),
        actionLabel = nativeString("Retry"),
        onAction = viewModel::refreshGatewayConnection,
      )
      return@SettingsPage
    }
    SettingsMetrics(
      listOf(
        nativeString("Pending") to inbox.approvals.size.toString(),
        nativeString("Waiting") to toolCalls.count { it.isError != true }.toString(),
        nativeString("Issues") to (inbox.approvals.count { it.errorText != null } + toolCalls.count { it.isError == true }).toString(),
      ),
    )
    inbox.errorText?.let { error ->
      ClawStatusStrip(
        gatewayExecApprovalTextForDisplay(error),
        Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
        icon = symbol(R.drawable.ic_symbol_error),
        status = ClawStatus.Danger,
        actionLabel = nativeString("Retry"),
        onAction = viewModel::refreshExecApprovals,
      )
    }
    // The outcome stays until the person dismisses it, whatever other requests remain.
    inbox.notice?.let { notice ->
      ClawStatusStrip(
        gatewayExecApprovalTextForDisplay(notice.message),
        Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
        icon = symbol(if (notice.warning) R.drawable.ic_symbol_info else R.drawable.ic_symbol_check_circle),
        status = if (notice.warning) ClawStatus.Warning else ClawStatus.Success,
        actionLabel = nativeString("Dismiss"),
        onAction = { viewModel.dismissExecApprovalsNotice(notice) },
      )
    }
    SettingsGroup {
      if (inbox.approvals.isEmpty()) SettingsRow(nativeString("No pending approvals"), icon = symbol(R.drawable.ic_symbol_schedule), detail = gatewayName)
      inbox.approvals.forEach { approval ->
        val name = names(approval)
        SettingsRow(
          title = approval.title ?: approval.reviewText(),
          titleFontFamily = if (approval.kind == GatewayApprovalKind.Exec) FontFamily.Monospace else null,
          icon = symbol(R.drawable.ic_symbol_terminal),
          detail = listOfNotNull(nativeString("Gateway request"), name.agent, name.chat).joinToString(" · "),
          value = if (approval.resolvingDecision == null) nativeString("Review") else nativeString("Sending"),
          onClick = { reviewId = approval.id },
        )
      }
    }
    if (toolCalls.isNotEmpty()) {
      SettingsGroup {
        toolCalls.forEach { call ->
          SettingsRow(
            title = approvalActionName(call.name),
            icon = symbol(R.drawable.ic_symbol_description),
            detail = sessionActivityDetail(call),
            value = if (call.isError == true) nativeString("Issue") else nativeString("Waiting"),
          )
        }
      }
    }
  }
}

private data class ApprovalNames(
  val gateway: String,
  val agent: String?,
  val chat: String?,
)

@Composable
private fun CommandReviewPage(
  approval: CommandApproval,
  names: ApprovalNames,
  connected: Boolean,
  onRefresh: () -> Unit,
  onResolve: (String) -> Unit,
  onBack: () -> Unit,
) {
  val request = approval.request
  val record = approval.record
  val nowMs = approvalClock(request.expiresAtMs.takeIf { record == null })
  val expired = if (record == null) request.expiresAtMs?.let { it <= nowMs } == true else record.status == GatewayApprovalTerminalStatus.Expired
  val decisions = if (expired || !connected) emptyList() else approval.decisions
  val enabled = request.resolvingDecision == null
  val context = LocalContext.current
  val isCommand = request.kind == GatewayApprovalKind.Exec
  SettingsPage(
    title =
      when {
        expired -> nativeString("Request expired")
        isCommand -> nativeString("Review command")
        else -> nativeString("Approval needed")
      },
    onBack = onBack,
    actions = { RefreshButton(connected, onRefresh) },
    footer = {
      when {
        expired -> {
          ClawSecondaryButton(nativeString("View approvals"), onBack)
        }

        record != null -> {
          ClawSecondaryButton(nativeString("Done"), onBack)
        }

        else -> {
          if ("deny" in decisions) ClawTextButton(nativeString("Deny"), { onResolve("deny") }, enabled = enabled)
          if ("allow-once" in decisions) ClawPrimaryButton(nativeString("Allow once"), { onResolve("allow-once") }, enabled = enabled, loading = request.resolvingDecision == "allow-once")
        }
      }
    },
  ) {
    SettingsList {
      SettingsRow(names.agent ?: nativeString("Agent"), icon = symbol(R.drawable.ic_symbol_smart_toy), detail = names.chat)
    }
    if (isCommand) {
      SettingsCode(request.reviewText())
    } else {
      request.title?.let { SettingsCopy(it) }
      SettingsCopy(request.reviewText())
    }
    CommandApprovalNotes(approval, offersAlways = "allow-always" in decisions) { text, _ -> SettingsNote(text) }
    SettingsGroup(nativeString("Execution")) {
      SettingsRow(nativeString("Host"), value = commandApprovalHost(request, names.gateway))
      SettingsRow(nativeString("Source"), value = if (request.sessionKey == null) nativeString("Gateway") else nativeString("Chat"))
      if (!expired) request.expiresAtMs?.let { SettingsRow(nativeString("Deadline"), value = commandApprovalTime(context, it)) }
    }
    if (record != null && !expired) {
      SettingsGroup { SettingsRow(commandApprovalOutcome(record).label, icon = symbol(commandApprovalOutcome(record).icon), detail = commandApprovalTime(context, record.resolvedAtMs)) }
    } else if ("allow-always" in decisions) {
      SettingsDisclosure(nativeString("Approval for future runs")) { ClawSecondaryButton(nativeString("Always allow"), { onResolve("allow-always") }, enabled = enabled) }
    }
  }
}

@Composable
private fun RefreshButton(
  enabled: Boolean,
  onClick: () -> Unit,
) = ClawPlainIconButton(symbol(R.drawable.ic_symbol_refresh), nativeString("Refresh"), onClick, enabled = enabled)

@Composable
private fun symbol(
  @DrawableRes id: Int,
): ImageVector = ImageVector.vectorResource(id)

internal fun approvalActionName(name: String): String =
  name
    .split('.', '_', '-', ' ')
    .filter(String::isNotBlank)
    .joinToString(" ") { word -> word.replaceFirstChar { it.uppercaseChar() } }
    .ifBlank { nativeString("Action Request") }

/** Row age and state only. Raw tool arguments stay out of Settings. */
private fun sessionActivityDetail(call: ChatPendingToolCall): String {
  if (call.isError == true) return nativeString("Needs attention")
  val minutes = (System.currentTimeMillis() - call.startedAtMs).coerceAtLeast(0) / 60_000
  return listOfNotNull(nativeString("Session activity"), if (minutes < 1) null else nativeString("Waiting \${minutes}m", minutes)).joinToString(" · ")
}
