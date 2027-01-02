package ai.openclaw.app.ui

import ai.openclaw.app.GatewayConnectionProblem
import ai.openclaw.app.R
import ai.openclaw.app.i18n.NativeText
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.nativeText
import ai.openclaw.app.i18n.resolveNativeText
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTextButton
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.unit.dp

internal enum class GatewayPairingStatus {
  Complete,
  Current,
  Pending,
}

internal data class GatewayPairingCheck(
  val label: NativeText,
  val status: GatewayPairingStatus,
)

/** The three checks between an address and a usable phone. Finished ones stay visible as finished. */
internal fun gatewayPairingChecks(
  reached: Boolean,
  paired: Boolean,
): List<GatewayPairingCheck> =
  listOf(
    GatewayPairingCheck(nativeText("Reach Gateway"), if (reached || paired) GatewayPairingStatus.Complete else GatewayPairingStatus.Current),
    GatewayPairingCheck(
      nativeText("Pair phone"),
      when {
        paired -> GatewayPairingStatus.Complete
        reached -> GatewayPairingStatus.Current
        else -> GatewayPairingStatus.Pending
      },
    ),
    GatewayPairingCheck(nativeText("Check node access"), if (paired) GatewayPairingStatus.Current else GatewayPairingStatus.Pending),
  )

@Composable
private fun GatewayPairingChecks(checks: List<GatewayPairingCheck>) {
  ConnectLabel(nativeString("Connection"))
  checks.forEach { check ->
    val label = check.label.resolveNativeText()
    val description =
      when (check.status) {
        GatewayPairingStatus.Complete -> nativeString("\$step: complete", label)
        GatewayPairingStatus.Current -> nativeString("\$step: in progress", label)
        GatewayPairingStatus.Pending -> nativeString("\$step: pending", label)
      }
    ClawRow(
      title = label,
      icon =
        ImageVector.vectorResource(
          when (check.status) {
            GatewayPairingStatus.Complete -> R.drawable.ic_symbol_check_circle
            GatewayPairingStatus.Current -> R.drawable.ic_symbol_schedule
            GatewayPairingStatus.Pending -> R.drawable.ic_symbol_radio_button_unchecked
          },
        ),
      modifier = Modifier.clearAndSetSemantics { contentDescription = description },
    )
  }
}

/** Someone has to approve this phone on the computer. [stillWaiting] answers a check that changed nothing. */
@Composable
internal fun GatewayApprovalScreen(
  gatewayName: String,
  problem: GatewayConnectionProblem?,
  report: String,
  stillWaiting: Boolean,
  onBack: () -> Unit,
  onCheckAgain: () -> Unit,
  modifier: Modifier = Modifier,
) {
  ConnectPage(
    title = nativeString("Pair Gateway"),
    onBack = onBack,
    modifier = modifier,
    primary = { ClawPrimaryButton(text = nativeString("Check again"), onClick = onCheckAgain, modifier = it) },
  ) {
    ConnectHeading(
      ImageVector.vectorResource(R.drawable.ic_symbol_devices),
      nativeString("Waiting for approval"),
      nativeString("Run this command on the computer running \$gatewayName.", gatewayName),
    )
    ConnectCommand(recoveryGatewayApprovalCommand(problem) ?: "openclaw devices list")
    if (problem?.requestId.isNullOrBlank()) ConnectNote(nativeString("Then run openclaw devices approve with the request ID from the list."))
    if (stillWaiting) {
      ClawStatusStrip(
        text = nativeString("Still waiting for \$gatewayName to approve this phone", gatewayName),
        modifier = SettingsMargin(top = 4.dp, bottom = 4.dp).then(Modifier.padding(horizontal = 8.dp)),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_schedule),
        actionLabel = nativeString("Retry"),
        onAction = onCheckAgain,
      )
    }
    GatewayPairingChecks(gatewayPairingChecks(reached = true, paired = false))
    ConnectDetails(summary = problem?.message?.takeIf { it.isNotBlank() } ?: nativeString("Waiting for approval"), report = report)
  }
}

/** Nothing to do but wait: pairing or access is being checked without another approval. */
@Composable
internal fun GatewayPairingScreen(
  gatewayName: String,
  reached: Boolean,
  paired: Boolean,
  onCancel: () -> Unit,
  modifier: Modifier = Modifier,
) {
  ConnectPage(
    title = nativeString("Pair Gateway"),
    onBack = onCancel,
    modifier = modifier,
    primary = { ClawTextButton(text = nativeString("Cancel"), onClick = onCancel, modifier = it) },
  ) {
    when {
      paired -> ConnectHeading(null, nativeString("Checking access"), gatewayName)
      reached -> ConnectHeading(null, nativeString("Pairing with \$gatewayName", gatewayName))
      else -> ConnectHeading(null, nativeString("Connecting to \$gatewayName", gatewayName))
    }
    GatewayPairingChecks(gatewayPairingChecks(reached, paired))
  }
}

@Composable
internal fun GatewayConnectedScreen(
  gatewayName: String,
  onBack: () -> Unit,
  onPermissions: () -> Unit,
  onOpenChat: () -> Unit,
  modifier: Modifier = Modifier,
) {
  ConnectPage(
    title = nativeString("Connection"),
    onBack = onBack,
    modifier = modifier,
    centered = true,
    secondary = { ClawTextButton(text = nativeString("Permissions"), onClick = onPermissions, modifier = it) },
    primary = { ClawPrimaryButton(text = nativeString("Open chat"), onClick = onOpenChat, modifier = it) },
  ) {
    ConnectHeading(ImageVector.vectorResource(R.drawable.ic_symbol_check_circle), nativeString("Connected to \$gatewayName", gatewayName), centered = true)
  }
}
