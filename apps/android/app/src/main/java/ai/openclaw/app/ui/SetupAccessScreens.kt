package ai.openclaw.app.ui

import ai.openclaw.app.GatewayNodeApprovalActionState
import ai.openclaw.app.GatewayNodeCapabilityApproval
import ai.openclaw.app.R
import ai.openclaw.app.i18n.NativeText
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.nativeText
import ai.openclaw.app.i18n.resolveNativeTextResource
import ai.openclaw.app.i18n.verbatimText
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTextButton
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.unit.dp

private val offeredNodeCapabilities = listOf("camera", "location", "notifications")

private fun requestedNodeCapabilities(action: GatewayNodeApprovalActionState): List<String> =
  action.pending
    ?.let { pending -> pending.capabilities + pending.commands.map { if (it.startsWith("mobile.ui.")) "mobileUI" else it.substringBefore('.') } }
    ?.distinct()
    ?.sorted()
    ?.takeIf { it.isNotEmpty() }
    ?: offeredNodeCapabilities

@Composable
private fun NodeCapabilityPanel(action: GatewayNodeApprovalActionState) {
  ConnectPanelGroup {
    requestedNodeCapabilities(action).forEach { capability ->
      ClawRow(
        title = nodeApprovalCapabilityLabel(capability).resolveNativeTextResource(),
        icon = ImageVector.vectorResource(nodeCapabilityIcon(capability)),
        horizontalPadding = 16.dp,
        spacing = 14.dp,
      )
    }
  }
}

/** The phone is paired and can already chat. Sharing its features is a separate, optional approval. */
@Composable
internal fun NodeAccessRequestScreen(
  gatewayName: String,
  action: GatewayNodeApprovalActionState,
  onBack: () -> Unit,
  onContinueToChat: () -> Unit,
  onApprove: (String) -> Unit,
  onUseComputer: () -> Unit,
  modifier: Modifier = Modifier,
) {
  val pending = action.pending
  ConnectPage(
    title = nativeString("Node access"),
    onBack = onBack,
    modifier = modifier,
    secondary = { ClawTextButton(text = nativeString("Continue to chat"), onClick = onContinueToChat, modifier = it) },
    primary = {
      when {
        action.approving -> ClawSecondaryButton(text = nativeString("Requesting"), onClick = {}, modifier = it, enabled = false, loading = true)
        pending != null -> ClawPrimaryButton(text = nativeString("Allow node access"), onClick = { onApprove(pending.requestId) }, modifier = it)
        else -> ClawPrimaryButton(text = nativeString("Request node access"), onClick = onUseComputer, modifier = it)
      }
    },
  ) {
    ConnectHeading(
      ImageVector.vectorResource(R.drawable.ic_symbol_smartphone),
      nativeString("Phone paired"),
      if (pending != null || action.approving) {
        nativeString("Allow \$gatewayName to use these features. You’ll still choose which Android permissions to allow.", gatewayName)
      } else {
        nativeString("Finish approval on the computer running \$gatewayName. You’ll still choose which Android permissions to allow.", gatewayName)
      },
    )
    NodeCapabilityPanel(action)
    if (action.errorText != null) {
      // A long feature list would otherwise leave the failure below the fold, as if nothing happened.
      val requester = remember { BringIntoViewRequester() }
      LaunchedEffect(action.errorText) {
        withFrameNanos {}
        requester.bringIntoView()
      }
      ClawStatusStrip(
        text = nativeString("Couldn’t request access from \$gatewayName", gatewayName),
        modifier = SettingsMargin(top = 4.dp, bottom = 4.dp).then(Modifier.bringIntoViewRequester(requester).padding(horizontal = 8.dp)),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_error),
        status = ClawStatus.Danger,
        actionLabel = nativeString("Use computer"),
        onAction = onUseComputer,
      )
    }
  }
}

/** Approval happens on the computer. This page also covers a permission change that needs approval again. */
@Composable
internal fun NodeApprovalScreen(
  gatewayName: String,
  approval: GatewayNodeCapabilityApproval,
  action: GatewayNodeApprovalActionState,
  checking: Boolean,
  stillWaiting: Boolean,
  onBack: () -> Unit,
  onContinueToChat: (() -> Unit)?,
  onCheckAgain: () -> Unit,
  onApprove: (String) -> Unit,
  modifier: Modifier = Modifier,
) {
  val pending = action.pending
  // A failed approval here falls back to the computer, which can always finish it.
  val approveHere = action.errorText == null && (pending != null || action.approving)
  val busy = checking || action.approving
  ConnectPage(
    title = nativeString("Node access"),
    onBack = onBack,
    modifier = modifier,
    secondary = onContinueToChat?.let { continueToChat -> { ClawTextButton(text = nativeString("Continue to chat"), onClick = continueToChat, modifier = it) } },
    primary = {
      when {
        busy -> ClawSecondaryButton(text = if (approveHere) nativeString("Requesting") else nativeString("Checking"), onClick = {}, modifier = it, enabled = false, loading = true)
        approveHere && pending != null -> ClawPrimaryButton(text = nativeString("Allow node access"), onClick = { onApprove(pending.requestId) }, modifier = it)
        else -> ClawPrimaryButton(text = nativeString("Check again"), onClick = onCheckAgain, modifier = it)
      }
    },
  ) {
    ConnectHeading(
      ImageVector.vectorResource(R.drawable.ic_symbol_smartphone),
      nativeString("Approve node access"),
      if (approveHere) {
        nativeString("Allow \$gatewayName to use these features. Android permissions still apply.", gatewayName)
      } else {
        nativeString("On the computer running \$gatewayName, check the request before approving this phone.", gatewayName)
      },
    )
    if (approveHere) {
      NodeCapabilityPanel(action)
    } else {
      ConnectLabel(nativeString("List pending requests"))
      ConnectCommand("openclaw nodes pending")
      val requestId = approvalRequestId(approval)
      if (requestId == null) {
        ConnectNote(nativeString("Then run openclaw nodes approve with the request ID from the list."))
      } else {
        ConnectLabel(nativeString("Approve this phone"))
        ConnectCommand(recoveryNodeApprovalCommand(requestId))
      }
    }
    action.errorText?.let { ConnectError(it.resolveNativeTextResource()) }
    if (stillWaiting && !busy) ConnectError(nativeString("Still waiting for \$gatewayName", gatewayName))
  }
}

private fun nodeCapabilityIcon(capability: String): Int =
  when (capability) {
    "calendar" -> R.drawable.ic_symbol_calendar_month
    "camera" -> R.drawable.ic_symbol_photo_camera
    "callLog" -> R.drawable.ic_symbol_call
    "contacts" -> R.drawable.ic_symbol_person
    "location" -> R.drawable.ic_symbol_location_on
    "motion" -> R.drawable.ic_symbol_directions_walk
    "notifications" -> R.drawable.ic_symbol_notifications
    "photos" -> R.drawable.ic_symbol_photo_library
    "sms" -> R.drawable.ic_symbol_sms
    "talk", "voiceWake" -> R.drawable.ic_symbol_mic_none
    else -> R.drawable.ic_symbol_smartphone
  }

private fun nodeApprovalCapabilityLabel(capability: String): NativeText =
  when (capability) {
    "calendar" -> nativeText("Calendar")
    "camera" -> nativeText("Camera")
    "callLog" -> nativeText("Call Log")
    "contacts" -> nativeText("Contacts")
    "device" -> nativeText("Device information")
    "debug" -> nativeText("Debug tools")
    "location" -> nativeText("Location")
    "mobileUI" -> nativeText("Screen control")
    "motion" -> nativeText("Motion")
    "notifications" -> nativeText("Notifications")
    "photos" -> nativeText("Photos")
    "sms" -> nativeText("SMS")
    "system" -> nativeText("System tools")
    "talk" -> nativeText("Talk")
    "voiceWake" -> nativeText("Voice wake")
    else -> verbatimText(capability)
  }
