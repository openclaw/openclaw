package ai.openclaw.app.ui

import ai.openclaw.app.GatewayApprovalKind
import ai.openclaw.app.GatewayApprovalTerminalStatus
import ai.openclaw.app.GatewayExecApprovalRecord
import ai.openclaw.app.GatewayExecApprovalSummary
import ai.openclaw.app.LOGIN_REVIEW_CHOICE
import ai.openclaw.app.R
import ai.openclaw.app.displayWarning
import ai.openclaw.app.gatewayExecApprovalTextForDisplay
import ai.openclaw.app.hasLoginNotice
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.resolveNativeText
import ai.openclaw.app.localDecisions
import ai.openclaw.app.missingLoginTarget
import ai.openclaw.app.reviewsLogin
import ai.openclaw.app.ui.design.ClawTheme
import android.content.Context
import android.text.format.DateFormat
import androidx.annotation.DrawableRes
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay
import kotlinx.serialization.json.JsonPrimitive
import java.util.Date

/** One request under review, either waiting for a decision or already finished. */
internal data class CommandApproval(
  val request: GatewayExecApprovalSummary,
  val record: GatewayExecApprovalRecord? = null,
) {
  /** Decisions this app may send. A finished request offers none. */
  val decisions: List<String> = if (record != null) emptyList() else request.localDecisions
}

internal fun findCommandApproval(
  id: String?,
  approvals: List<GatewayExecApprovalSummary>,
  records: List<GatewayExecApprovalRecord>,
): CommandApproval? =
  approvals.firstOrNull { it.id == id }?.let { CommandApproval(it) }
    ?: records.firstOrNull { it.request.id == id }?.let { CommandApproval(it.request, it) }

internal data class CommandApprovalOutcome(
  @DrawableRes val icon: Int,
  val label: String,
  val detail: String,
  val allowed: Boolean = false,
)

internal fun commandApprovalOutcome(record: GatewayExecApprovalRecord): CommandApprovalOutcome {
  val always = record.decision == "allow-always"
  return when (record.status) {
    GatewayApprovalTerminalStatus.Allowed -> {
      CommandApprovalOutcome(
        icon = R.drawable.ic_symbol_verified_user,
        label =
          when {
            always && record.resolvedHere -> nativeString("Always allowed by you")
            always -> nativeString("Always allowed elsewhere")
            record.resolvedHere -> nativeString("Allowed once by you")
            else -> nativeString("Allowed once elsewhere")
          },
        detail =
          when {
            always && record.resolvedHere -> nativeString("You allowed this command for future runs.")
            always -> nativeString("This command was allowed for future runs elsewhere.")
            record.resolvedHere -> nativeString("You allowed this command once.")
            else -> nativeString("This command was allowed once elsewhere.")
          },
        allowed = true,
      )
    }

    GatewayApprovalTerminalStatus.Denied -> {
      CommandApprovalOutcome(
        icon = R.drawable.ic_symbol_gpp_bad,
        label = if (record.resolvedHere) nativeString("Denied by you") else nativeString("Denied elsewhere"),
        detail = if (record.resolvedHere) nativeString("You denied this command.") else nativeString("This command was denied elsewhere."),
      )
    }

    GatewayApprovalTerminalStatus.Expired -> {
      CommandApprovalOutcome(R.drawable.ic_symbol_schedule, nativeString("Approval expired"), nativeString("Expired · Not run"))
    }

    GatewayApprovalTerminalStatus.Cancelled -> {
      CommandApprovalOutcome(R.drawable.ic_symbol_schedule, nativeString("Approval cancelled"), nativeString("Cancelled · Not run"))
    }
  }
}

internal fun GatewayExecApprovalSummary.reviewText(): String = commandText.resolveNativeText()

internal fun commandApprovalHost(
  approval: GatewayExecApprovalSummary,
  gatewayName: String,
): String =
  when (approval.host) {
    "node" -> {
      val nodeId = approval.nodeId?.let { if (approval.hasLoginNotice()) it else it.take(8) }
      if (nodeId == null) nativeString("Node") else nativeString("Node \${nodeId}", nodeId)
    }

    "gateway", null -> {
      gatewayName
    }

    else -> {
      approval.host
    }
  }

internal fun commandApprovalDirectory(approval: GatewayExecApprovalSummary): String? = approval.cwd?.let { if (' ' in it) JsonPrimitive(it).toString() else it }

internal fun commandApprovalTime(
  context: Context,
  timeMs: Long,
): String = DateFormat.getTimeFormat(context).format(Date(timeMs))

internal fun approvalTimeLeft(
  expiresAtMs: Long,
  nowMs: Long,
): String {
  val seconds = ((expiresAtMs - nowMs).coerceAtLeast(0) + 999) / 1_000
  val minutes = (seconds + 59) / 60
  return when {
    seconds < 60 -> nativeString("Expires in \${seconds} seconds", seconds)
    minutes == 1L -> nativeString("Expires in 1 minute")
    else -> nativeString("Expires in \${minutes} minutes", minutes)
  }
}

@Composable
internal fun approvalClock(expiresAtMs: Long?): Long {
  var nowMs by remember(expiresAtMs) { mutableLongStateOf(System.currentTimeMillis()) }
  LaunchedEffect(expiresAtMs) {
    while (expiresAtMs != null && nowMs < expiresAtMs) {
      delay(1_000)
      nowMs = System.currentTimeMillis()
    }
  }
  return nowMs
}

/** What the approval covers, and anything the person must know before deciding. */
@Composable
internal fun CommandApprovalNotes(
  review: CommandApproval,
  offersAlways: Boolean,
  showPreview: Boolean = true,
  note: @Composable (String, Boolean) -> Unit,
) {
  val approval = review.request
  if (showPreview) approval.commandPreview?.let { note(it, false) }
  if (approval.missingLoginTarget) {
    if (review.record == null) note(nativeString("Destination unavailable. Review this request in the Control UI."), true)
  } else if (approval.hasLoginNotice()) {
    val agent = approval.agentId?.let { nativeString("Agent \${agentId}", it) }
    note(listOfNotNull(agent, commandApprovalDirectory(approval)).joinToString(" · "), false)
  }
  approval.scope?.let { scope ->
    val summary = if (approval.hasLoginNotice() && !offersAlways) scope.jobSummary ?: scope.summary else scope.summary
    note(summary.resolveNativeText(), false)
    if (approval.kind == GatewayApprovalKind.Plugin) scope.command?.let { note(it, false) }
  }
  approval.externalResolutionLabel?.let { note(it, false) }
  approval.displayWarning(offersAlways)?.let { warning ->
    if (offersAlways && approval.reviewsLogin()) {
      val text =
        buildAnnotatedString {
          append(warning)
          val start = warning.indexOf(LOGIN_REVIEW_CHOICE)
          addStyle(SpanStyle(fontWeight = FontWeight.Bold), start, start + LOGIN_REVIEW_CHOICE.length)
        }
      Text(text, Modifier.padding(horizontal = 12.dp, vertical = 8.dp), style = ClawTheme.type.body, color = ClawTheme.colors.warning)
    } else {
      note(warning, true)
    }
  }
  approval.errorText?.let { note(gatewayExecApprovalTextForDisplay(it), true) }
}

@Composable
internal fun CommandApprovalText(
  text: String,
  modifier: Modifier = Modifier,
) {
  SelectionContainer {
    Text(
      text,
      modifier.fillMaxWidth().background(ClawTheme.colors.surface, RoundedCornerShape(14.dp)).padding(14.dp),
      style = ClawTheme.type.mono,
      color = ClawTheme.colors.text,
    )
  }
}
