package ai.openclaw.app.ui

import ai.openclaw.app.GatewayApprovalKind
import ai.openclaw.app.GatewayExecApprovalNotice
import ai.openclaw.app.GatewayExecApprovalSummary
import ai.openclaw.app.LOGIN_REVIEW_CHOICE
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.chat.ChatPendingToolCall
import ai.openclaw.app.displayWarning
import ai.openclaw.app.gatewayExecApprovalTextForDisplay
import ai.openclaw.app.hasLoginNotice
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.resolveNativeTextResource
import ai.openclaw.app.localDecisions
import ai.openclaw.app.missingLoginTarget
import ai.openclaw.app.reviewsLogin
import ai.openclaw.app.ui.chat.questionCountdown
import ai.openclaw.app.ui.design.ClawIconBadge
import ai.openclaw.app.ui.design.ClawListItem
import ai.openclaw.app.ui.design.ClawListPanel
import ai.openclaw.app.ui.design.ClawPanel
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawStatusPill
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay
import kotlinx.serialization.json.JsonPrimitive

@Composable
internal fun ApprovalsSettingsScreen(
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

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ChatExecApprovalCard(
  approval: GatewayExecApprovalSummary,
  agentName: String?,
  onResolve: (GatewayExecApprovalSummary, String) -> Unit,
) {
  var details by remember { mutableStateOf(false) }
  val command = approval.commandText.resolveNativeTextResource()
  val actions = approval.localDecisions
  val enabled = approval.resolvingDecision == null
  val decisions: @Composable (Boolean) -> Unit = { inSheet ->
    if (inSheet || approval.reviewsLogin()) {
      Text(execApprovalSource(approval), style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
    }
    ExecApprovalContext(approval, offersAlways = inSheet && "allow-always" in actions)
    FlowRow(
      modifier = Modifier.fillMaxWidth(),
      horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
      verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
      if ("deny" in actions) {
        TextButton(onClick = { onResolve(approval, "deny") }, enabled = enabled) { Text(nativeString("Deny")) }
      }
      if (inSheet && "allow-always" in actions) {
        ClawSecondaryButton(text = nativeString("Always allow"), onClick = { onResolve(approval, "allow-always") }, enabled = enabled)
      }
      if ("allow-once" in actions) {
        ClawPrimaryButton(text = nativeString("Allow once"), onClick = { onResolve(approval, "allow-once") }, enabled = enabled)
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
private fun ExecApprovalContext(
  approval: GatewayExecApprovalSummary,
  offersAlways: Boolean,
) {
  approval.scope?.let { scope ->
    val summary = if (approval.hasLoginNotice() && !offersAlways) scope.jobSummary ?: scope.summary else scope.summary
    Text(text = summary.resolveNativeTextResource(), style = ClawTheme.type.body, color = ClawTheme.colors.text)
    scope.command?.takeIf { approval.kind == GatewayApprovalKind.Plugin }?.let { command ->
      ExecApprovalCommandReview(command)
    }
  }
  approval.externalResolutionLabel?.let { Text(it, style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted) }
  approval.displayWarning(offersAlways)?.let { warningText ->
    val warning =
      buildAnnotatedString {
        append(warningText)
        if (offersAlways && approval.reviewsLogin()) {
          val start = warningText.indexOf(LOGIN_REVIEW_CHOICE)
          addStyle(SpanStyle(fontWeight = FontWeight.Bold), start, start + LOGIN_REVIEW_CHOICE.length)
        }
      }
    Text(text = warning, style = ClawTheme.type.body, color = ClawTheme.colors.warning)
  }
  approval.errorText?.let { errorText ->
    Text(text = gatewayExecApprovalTextForDisplay(errorText), style = ClawTheme.type.caption, color = ClawTheme.colors.warning)
  }
}

@Composable
private fun ExecApprovalCard(
  approval: GatewayExecApprovalSummary,
  onResolve: (GatewayExecApprovalSummary, String) -> Unit,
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
      ExecApprovalContext(approval, offersAlways = "allow-always" in approval.localDecisions)
      Text(
        text = execApprovalMetadata(approval),
        style = ClawTheme.type.caption,
        color = ClawTheme.colors.textMuted,
        maxLines = if (approval.reviewsLogin()) Int.MAX_VALUE else 2,
        overflow = TextOverflow.Ellipsis,
      )
      Column(modifier = Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        execApprovalActions(approval.localDecisions).forEach { action ->
          if (action.decision == "allow-once") {
            ClawPrimaryButton(
              text = action.label,
              onClick = { onResolve(approval, action.decision) },
              enabled = !resolving,
              modifier = Modifier.fillMaxWidth(),
            )
          } else {
            ClawSecondaryButton(
              text = action.label,
              onClick = { onResolve(approval, action.decision) },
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
  if (approval.missingLoginTarget) return nativeString("Destination unavailable. Review this request in the Control UI.")

  fun displayId(id: String) = if (approval.reviewsLogin()) id else id.take(8)
  val target =
    when (approval.host) {
      "node" -> {
        approval.nodeId?.let {
          val nodeId = displayId(it)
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
      val agentId = displayId(it)
      nativeString("Agent \${agentId}", agentId)
    }
  val directory = approval.cwd?.let { if (approval.reviewsLogin() && ' ' in it) JsonPrimitive(it).toString() else it }
  return listOfNotNull(target, agent, directory).joinToString(" · ")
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
