package ai.openclaw.app.ui.chat

import ai.openclaw.app.GatewayApprovalKind
import ai.openclaw.app.GatewayExecApprovalRecord
import ai.openclaw.app.GatewayExecApprovalSummary
import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatCommandReview
import ai.openclaw.app.chat.ChatCommandReviewStatus
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.CommandApproval
import ai.openclaw.app.ui.CommandApprovalText
import ai.openclaw.app.ui.approvalClock
import ai.openclaw.app.ui.approvalTimeLeft
import ai.openclaw.app.ui.commandApprovalHost
import ai.openclaw.app.ui.commandApprovalNotes
import ai.openclaw.app.ui.commandApprovalOutcome
import ai.openclaw.app.ui.commandApprovalTime
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawRowIcon
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.reviewText
import androidx.annotation.DrawableRes
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/** What was decided about a command, kept apart from how the command ended. */
internal sealed interface ChatCommandReceipt {
  val key: String

  data class Approval(
    val record: GatewayExecApprovalRecord,
  ) : ChatCommandReceipt {
    override val key: String = record.request.id
  }

  data class Automatic(
    override val key: String,
    val command: String,
    val review: ChatCommandReview,
  ) : ChatCommandReceipt
}

/** The request waiting beside the draft. Its full scope opens in the review. */
@Composable
internal fun ChatApprovalCard(
  approval: GatewayExecApprovalSummary,
  agentName: String?,
  gatewayName: String,
  onReview: () -> Unit,
  onResolve: (String) -> Unit,
) {
  val decisions = CommandApproval(approval).decisions
  Surface(
    modifier = Modifier.fillMaxWidth().padding(top = 4.dp, bottom = 4.dp),
    shape = RoundedCornerShape(20.dp),
    color = ClawTheme.colors.surface,
    contentColor = ClawTheme.colors.text,
    border = BorderStroke(1.dp, ClawTheme.colors.hairline),
  ) {
    Column(Modifier.padding(16.dp)) {
      Text(
        when {
          approval.kind != GatewayApprovalKind.Exec -> approval.title ?: nativeString("Review this request")
          agentName != null -> nativeString("Allow \$agentName to run this command?", agentName)
          else -> nativeString("Allow this command to run?")
        },
        Modifier.semantics { heading() },
        style = ClawTheme.type.section,
      )
      ClawRow(
        title = approval.reviewText(),
        titleFontFamily = if (approval.kind == GatewayApprovalKind.Exec) FontFamily.Monospace else null,
        detail = listOfNotNull(commandApprovalHost(approval, gatewayName), agentName).joinToString(" · "),
        icon = symbol(R.drawable.ic_symbol_terminal),
        horizontalPadding = 0.dp,
        trailing = { TrailingIcon(R.drawable.ic_symbol_open_in_full, 16.dp, nativeString("Review command")) },
        onClick = onReview,
      )
      commandApprovalNotes(approval.copy(commandPreview = null)).forEach { (text, warning) -> ApprovalNote(text, warning, horizontalPadding = 0.dp) }
      DecisionButtons(approval, decisions, Modifier.padding(top = 4.dp), onResolve)
    }
  }
}

@Composable
internal fun ChatCommandReceiptRow(
  receipt: ChatCommandReceipt,
  onReview: () -> Unit,
) {
  val (icon, label, allowed) =
    when (receipt) {
      is ChatCommandReceipt.Approval -> commandApprovalOutcome(receipt.record).let { Triple(it.icon, it.label, it.allowed) }
      is ChatCommandReceipt.Automatic -> Triple(automaticReviewIcon(receipt.review), automaticReviewLabel(receipt.review), receipt.review.status == ChatCommandReviewStatus.Allowed)
    }
  val command =
    when (receipt) {
      is ChatCommandReceipt.Approval -> receipt.record.request.title ?: receipt.record.request.reviewText()
      is ChatCommandReceipt.Automatic -> receipt.command
    }
  ClawRow(
    title = command,
    titleMaxLines = 2,
    detail = label,
    leading = { ClawRowIcon(symbol(icon), tint = if (allowed) ClawTheme.colors.success else ClawTheme.colors.warning) },
    trailing = { TrailingIcon(R.drawable.ic_symbol_expand_more, 18.dp, nativeString("Review command")) },
    onClick = onReview,
  )
}

@Composable
internal fun ChatCommandReviewSheet(
  approval: CommandApproval,
  agentName: String?,
  gatewayName: String,
  chatTitle: String,
  onResolve: (String) -> Unit,
  onDismiss: () -> Unit,
) {
  val request = approval.request
  val record = approval.record
  val nowMs = approvalClock(request.expiresAtMs.takeIf { record == null })
  val expired = record == null && request.expiresAtMs?.let { it <= nowMs } == true
  val decisions = if (expired) emptyList() else approval.decisions
  val context = LocalContext.current
  ChatTaskSheet(
    title = if (record == null && !expired) nativeString("Review command") else nativeString("Command review"),
    onDismissRequest = onDismiss,
    actions = if (decisions.isEmpty()) null else ({ DecisionButtons(request, decisions, onResolve = onResolve) }),
  ) {
    CommandApprovalText(request.reviewText(), Modifier.padding(horizontal = 12.dp, vertical = 8.dp))
    ReviewRow(
      R.drawable.ic_symbol_computer,
      commandApprovalHost(request, gatewayName),
      request.workingDirectory?.let { nativeString("Workspace · \$folder", it.trimEnd('/').substringAfterLast('/').ifEmpty { it }) }
        ?: if (request.host == "node") nativeString("Node") else nativeString("Gateway"),
    )
    ReviewRow(R.drawable.ic_symbol_terminal, agentName ?: request.agentId ?: nativeString("Agent"), chatTitle)
    if (record != null) {
      val outcome = commandApprovalOutcome(record)
      ReviewRow(outcome.icon, outcome.detail, commandApprovalTime(context, record.resolvedAtMs))
    } else {
      request.expiresAtMs?.let { deadline ->
        ReviewRow(R.drawable.ic_symbol_schedule, if (expired) nativeString("Expired · Not run") else approvalTimeLeft(deadline, nowMs), if (expired) commandApprovalTime(context, deadline) else null)
      }
    }
    commandApprovalNotes(request).forEach { (text, warning) -> ApprovalNote(text, warning && record == null) }
    if ("allow-always" in decisions) FutureRuns(request.resolvingDecision == null) { onResolve("allow-always") }
  }
}

@Composable
internal fun ChatAutomaticReviewSheet(
  receipt: ChatCommandReceipt.Automatic,
  agentName: String?,
  chatTitle: String,
  onDismiss: () -> Unit,
) {
  ChatTaskSheet(title = nativeString("Command review"), onDismissRequest = onDismiss) {
    CommandApprovalText(receipt.command, Modifier.padding(horizontal = 12.dp, vertical = 8.dp))
    ReviewRow(R.drawable.ic_symbol_terminal, agentName ?: nativeString("Agent"), chatTitle)
    ReviewRow(automaticReviewIcon(receipt.review), automaticReviewLabel(receipt.review), null)
    receipt.review.reason?.let { ApprovalNote(it, warning = false) }
  }
}

internal fun automaticReviewLabel(review: ChatCommandReview): String =
  when (review.status) {
    ChatCommandReviewStatus.Reviewing -> nativeString("\$reviewer is reviewing", review.reviewer)
    ChatCommandReviewStatus.Allowed -> nativeString("Allowed by \$reviewer", review.reviewer)
    ChatCommandReviewStatus.Denied -> nativeString("Denied by \$reviewer", review.reviewer)
    ChatCommandReviewStatus.TimedOut -> nativeString("Review by \$reviewer timed out", review.reviewer)
    ChatCommandReviewStatus.Stopped -> nativeString("Review by \$reviewer stopped", review.reviewer)
  }

@DrawableRes
private fun automaticReviewIcon(review: ChatCommandReview): Int =
  when (review.status) {
    ChatCommandReviewStatus.Allowed -> R.drawable.ic_symbol_verified_user
    ChatCommandReviewStatus.Denied -> R.drawable.ic_symbol_gpp_bad
    else -> R.drawable.ic_symbol_schedule
  }

@Composable
private fun DecisionButtons(
  approval: GatewayExecApprovalSummary,
  decisions: List<String>,
  modifier: Modifier = Modifier,
  onResolve: (String) -> Unit,
) {
  val enabled = approval.resolvingDecision == null
  FlowRow(
    modifier = modifier.fillMaxWidth(),
    horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
    verticalArrangement = Arrangement.spacedBy(8.dp),
  ) {
    if ("deny" in decisions) ClawTextButton(nativeString("Deny"), { onResolve("deny") }, enabled = enabled)
    if ("allow-once" in decisions) {
      ClawPrimaryButton(nativeString("Allow once"), { onResolve("allow-once") }, enabled = enabled, loading = approval.resolvingDecision == "allow-once")
    }
  }
}

@Composable
private fun FutureRuns(
  enabled: Boolean,
  onAllow: () -> Unit,
) {
  var open by rememberSaveable { mutableStateOf(false) }
  ClawRow(
    title = nativeString("Approval for future runs"),
    emphasized = true,
    trailing = { TrailingIcon(if (open) R.drawable.ic_symbol_expand_less else R.drawable.ic_symbol_expand_more, 20.dp, null) },
    onClick = { open = !open },
  )
  if (open) ClawSecondaryButton(nativeString("Always allow"), onAllow, enabled = enabled)
}

@Composable
private fun ReviewRow(
  @DrawableRes icon: Int,
  title: String,
  detail: String?,
) = ClawRow(title = title, detail = detail, icon = symbol(icon), horizontalPadding = 16.dp, detailSpacing = 3.dp)

@Composable
private fun ApprovalNote(
  text: String,
  warning: Boolean,
  horizontalPadding: Dp = 12.dp,
) = Text(text, Modifier.padding(horizontal = horizontalPadding, vertical = 8.dp), style = ClawTheme.type.body, color = if (warning) ClawTheme.colors.warning else ClawTheme.colors.text)

@Composable
private fun TrailingIcon(
  @DrawableRes icon: Int,
  size: Dp,
  contentDescription: String?,
) = Icon(symbol(icon), contentDescription, Modifier.size(size), tint = ClawTheme.colors.textMuted)

@Composable
private fun symbol(
  @DrawableRes id: Int,
): ImageVector = ImageVector.vectorResource(id)
