package ai.openclaw.app.ui

import ai.openclaw.app.GATEWAY_TLS_HANDSHAKE_TIMEOUT_REASON
import ai.openclaw.app.GatewayConnectionProblem
import ai.openclaw.app.GatewayNodeApprovalActionState
import ai.openclaw.app.GatewayNodeCapabilityApproval
import ai.openclaw.app.R
import ai.openclaw.app.gateway.GATEWAY_TLS_FINGERPRINT_MISMATCH
import ai.openclaw.app.i18n.NativeText
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.nativeText
import ai.openclaw.app.i18n.resolveNativeText
import ai.openclaw.app.i18n.resolveNativeTextResource
import ai.openclaw.app.i18n.verbatimText
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawScaffold
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.MascotMood
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ContentCopy
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp

@Composable
internal fun GatewayRecoveryScreen(
  statusText: String,
  serverName: String?,
  attemptedGatewayName: String?,
  operatorConnected: Boolean,
  nodeConnected: Boolean,
  gatewayConnectionProblem: GatewayConnectionProblem?,
  onBack: () -> Unit,
  onRetry: () -> Unit,
  onUseAuthenticatedSetup: () -> Unit,
  onConfigureProxy: () -> Unit,
  onEnterFingerprint: () -> Unit,
  modifier: Modifier = Modifier,
) {
  val recoveryState =
    gatewayPairingUiState(
      gatewayPairingCanContinue = operatorConnected,
      statusText = statusText,
      gatewayConnectionProblem = gatewayConnectionProblem,
    )
  val context = LocalContext.current
  val uriHandler = LocalUriHandler.current
  val approvalCommand = recoveryGatewayApprovalCommand(gatewayConnectionProblem)
  val protocolUpdateCommand = recoveryGatewayProtocolMismatchCommand(gatewayConnectionProblem)
  val recoveryTitle: NativeText =
    when {
      recoveryState == GatewayRecoveryUiState.Connected -> {
        nativeText("Gateway paired")
      }

      gatewayConnectionProblem?.requiresVerifiedSignIn == true -> {
        nativeText("Verified sign-in required")
      }

      gatewayConnectionProblem?.code == "AUTH_BOOTSTRAP_TOKEN_INVALID" -> {
        nativeText("Setup code was not accepted")
      }

      gatewayConnectionProblem?.code == GATEWAY_TLS_FINGERPRINT_MISMATCH -> {
        nativeText("Gateway certificate mismatch")
      }

      else -> {
        recoveryState.title
      }
    }
  val recoveryMessage: NativeText =
    when {
      recoveryState == GatewayRecoveryUiState.Connected -> {
        nativeText(
          "Your phone is paired with \${recoveryGatewayName(serverName = serverName, attemptedGatewayName = attemptedGatewayName)}. Continue to finish node access.",
          recoveryGatewayName(serverName = serverName, attemptedGatewayName = attemptedGatewayName),
        )
      }

      gatewayConnectionProblem != null && recoveryState == GatewayRecoveryUiState.Failed -> {
        verbatimText(recoveryGatewayAuthDetail(gatewayConnectionProblem))
      }

      else -> {
        recoveryState.message
      }
    }
  val primaryAction = gatewayRecoveryPrimaryAction(recoveryState, gatewayConnectionProblem)
  val showDiagnosticAction =
    gatewayRecoveryShowsDiagnosticAction(
      state = recoveryState,
      gatewayConnectionProblem = gatewayConnectionProblem,
    )
  val diagnosticText =
    remember(
      statusText,
      serverName,
      attemptedGatewayName,
      operatorConnected,
      nodeConnected,
      gatewayConnectionProblem,
    ) {
      gatewayRecoveryDiagnosticText(
        statusText = statusText,
        gatewayName = recoveryGatewayName(serverName = serverName, attemptedGatewayName = attemptedGatewayName),
        operatorConnected = operatorConnected,
        nodeConnected = nodeConnected,
        gatewayPairingCanContinue = operatorConnected,
        gatewayConnectionProblem = gatewayConnectionProblem,
      )
    }
  var diagnosticDialogVisible by rememberSaveable { mutableStateOf(false) }

  if (diagnosticDialogVisible) {
    GatewayRecoveryDiagnosticDialog(
      diagnosticText = diagnosticText,
      onDismiss = { diagnosticDialogVisible = false },
      onCopy = { context.copyTextWithConfirmation("OpenClaw gateway diagnostic", diagnosticText, nativeText("Details copied").resolveNativeText()) },
    )
  }

  OnboardingStatusScreen(
    modifier = modifier,
    title = if (recoveryState == GatewayRecoveryUiState.Connected) nativeText("Gateway paired") else nativeText("Pair Gateway"),
    onBack = onBack,
    mood = onboardingMascotMood(step = OnboardingStep.Recovery, recoveryState = recoveryState),
    headline = recoveryTitle.resolveNativeTextResource(),
    message = recoveryMessage.resolveNativeTextResource(),
    actions = {
      if (gatewayConnectionProblem?.code in setOf("PROXY_AUTH_REQUIRED", "PROXY_AUTH_CONFIGURATION")) {
        ClawSecondaryButton(
          text = nativeString("Configure proxy login"),
          onClick = onConfigureProxy,
          modifier = Modifier.onboardingActionButton(),
        )
      }
      primaryAction?.let { action ->
        OnboardingActions {
          ClawPrimaryButton(
            text = action.text.resolveNativeTextResource(),
            icon = action.icon,
            onClick =
              when (action) {
                GatewayRecoveryPrimaryAction.Finish -> onRetry
                GatewayRecoveryPrimaryAction.Retry -> onRetry
                GatewayRecoveryPrimaryAction.Back -> onBack
                GatewayRecoveryPrimaryAction.UseAuthenticatedSetup -> onUseAuthenticatedSetup
              },
            modifier = Modifier.onboardingActionButton(),
          )
        }
      }
    },
  ) {
    approvalCommand?.let { command ->
      Spacer(modifier = Modifier.height(18.dp))
      ApprovalCommandBlock(command = command, onCopy = { context.copyTextWithConfirmation("OpenClaw pairing approval command", command, nativeText("Approval command copied").resolveNativeText()) })
    }
    protocolUpdateCommand?.let { command ->
      Spacer(modifier = Modifier.height(18.dp))
      Text(
        text = nativeString("On the Gateway computer, run:"),
        style = ClawTheme.type.caption,
        color = ClawTheme.colors.textMuted,
      )
      Spacer(modifier = Modifier.height(8.dp))
      ApprovalCommandBlock(command = command, onCopy = { context.copyTextWithConfirmation("OpenClaw gateway command", command, nativeText("Command copied").resolveNativeText()) })
    }
    if (showDiagnosticAction) {
      Spacer(modifier = Modifier.height(14.dp))
      TextButton(onClick = { diagnosticDialogVisible = true }) {
        Text(nativeString("View details"), style = ClawTheme.type.body, color = ClawTheme.colors.text)
      }
    }
    gatewayNetworkRecoveryHelpUrl(gatewayConnectionProblem)?.let { url ->
      TextButton(onClick = { uriHandler.openUri(url) }) {
        Text(nativeString("Set up Tailscale"), style = ClawTheme.type.body, color = ClawTheme.colors.text)
      }
    }
    if (recoveryState == GatewayRecoveryUiState.Failed && gatewayConnectionProblem?.reason == GATEWAY_TLS_HANDSHAKE_TIMEOUT_REASON) {
      TextButton(onClick = onEnterFingerprint) {
        Text(nativeString("Enter fingerprint manually"), style = ClawTheme.type.body, color = ClawTheme.colors.text)
      }
    }
  }
}

@Composable
private fun OnboardingStatusScreen(
  modifier: Modifier,
  title: NativeText,
  onBack: () -> Unit,
  mood: MascotMood,
  headline: String,
  message: String,
  actions: @Composable () -> Unit,
  content: @Composable ColumnScope.() -> Unit,
) {
  ClawScaffold(modifier = modifier, contentPadding = onboardingContentPadding()) {
    Column(modifier = Modifier.fillMaxSize()) {
      OnboardingHeader(title = title, onBack = onBack)
      Column(
        modifier =
          Modifier
            .weight(1f)
            .fillMaxWidth()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 6.dp, vertical = 12.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
      ) {
        WelcomeLogo(mood = mood)
        Spacer(modifier = Modifier.height(13.dp))
        Text(text = headline, style = ClawTheme.type.display, color = ClawTheme.colors.text, textAlign = TextAlign.Center)
        Spacer(modifier = Modifier.height(8.dp))
        Text(text = message, style = ClawTheme.type.body, color = ClawTheme.colors.textMuted, textAlign = TextAlign.Center)
        content()
      }
      actions()
    }
  }
}

@Composable
private fun GatewayRecoveryDiagnosticDialog(
  diagnosticText: String,
  onDismiss: () -> Unit,
  onCopy: () -> Unit,
) {
  AppAlertDialog(
    onDismissRequest = onDismiss,
    containerColor = ClawTheme.colors.surfaceRaised,
    title = { Text(nativeString("Connection details"), style = ClawTheme.type.section, color = ClawTheme.colors.text) },
    text = {
      SelectionContainer {
        Text(
          text = diagnosticText,
          style = ClawTheme.type.mono,
          color = ClawTheme.colors.textMuted,
        )
      }
    },
    confirmButton = {
      TextButton(onClick = onCopy) {
        Text(nativeString("Copy"))
      }
    },
    dismissButton = {
      TextButton(onClick = onDismiss) {
        Text(nativeString("Close"))
      }
    },
  )
}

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

@Composable
private fun ApprovalCommandBlock(
  command: String,
  onCopy: () -> Unit,
) {
  Surface(
    modifier = Modifier.fillMaxWidth(),
    shape = RoundedCornerShape(8.dp),
    color = ClawTheme.colors.surfacePressed,
    border = BorderStroke(1.dp, ClawTheme.colors.border),
  ) {
    Row(
      modifier = Modifier.fillMaxWidth().padding(start = 12.dp, end = 6.dp, top = 8.dp, bottom = 8.dp),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
      SelectionContainer(modifier = Modifier.weight(1f)) {
        Text(text = command, style = ClawTheme.type.body.copy(fontFamily = FontFamily.Monospace), color = ClawTheme.colors.text)
      }
      Surface(
        onClick = onCopy,
        modifier = Modifier.size(36.dp),
        shape = RoundedCornerShape(8.dp),
        color = ClawTheme.colors.surfaceRaised,
        contentColor = ClawTheme.colors.text,
        border = BorderStroke(1.dp, ClawTheme.colors.border),
      ) {
        Box(contentAlignment = Alignment.Center) {
          Icon(imageVector = Icons.Default.ContentCopy, contentDescription = nativeString("Copy approval command"), modifier = Modifier.size(18.dp))
        }
      }
    }
  }
}
