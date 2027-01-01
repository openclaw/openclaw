package ai.openclaw.app.ui

import ai.openclaw.app.GATEWAY_TLS_HANDSHAKE_TIMEOUT_REASON
import ai.openclaw.app.GatewayConnectionProblem
import ai.openclaw.app.GatewayNodeApprovalActionState
import ai.openclaw.app.GatewayNodeCapabilityApproval
import ai.openclaw.app.gateway.GATEWAY_TLS_FINGERPRINT_MISMATCH
import ai.openclaw.app.i18n.NativeText
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.nativeText
import ai.openclaw.app.i18n.resolveNativeText
import ai.openclaw.app.i18n.resolveNativeTextResource
import ai.openclaw.app.i18n.verbatimText
import ai.openclaw.app.ui.design.ClawIconBadge
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawScaffold
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.MascotMood
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.ContentCopy
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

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
  onContinue: () -> Unit,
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
  val recoveryProgressItems =
    gatewayRecoveryProgressItems(
      state = recoveryState,
      statusText = statusText,
    )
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
                GatewayRecoveryPrimaryAction.Finish -> onContinue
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
    if (recoveryProgressItems.isNotEmpty()) {
      Spacer(modifier = Modifier.height(20.dp))
      GatewayRecoveryProgress(items = recoveryProgressItems)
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

@Composable
internal fun NodeApprovalScreen(
  approval: GatewayNodeCapabilityApproval,
  action: GatewayNodeApprovalActionState,
  checkingApproval: Boolean,
  checkRequested: Boolean,
  ready: Boolean,
  canContinueToChat: Boolean,
  onBack: () -> Unit,
  onContinueToChat: () -> Unit,
  onCopyCommand: (String) -> Unit,
  onCheckApproval: () -> Unit,
  onApprove: (String) -> Unit,
  modifier: Modifier = Modifier,
) {
  val approveCommand = recoveryNodeApprovalCommand(approvalRequestId(approval))
  val pending = action.pending
  val canApproveHere = pending != null || action.approving
  var waitingDialogDismissed by rememberSaveable { mutableStateOf(false) }
  val showWaitingDialog =
    !canApproveHere &&
      checkRequested &&
      !checkingApproval &&
      !ready &&
      nodeCapabilityApprovalNeedsUserAction(approval) &&
      !waitingDialogDismissed

  OnboardingStatusScreen(
    modifier = modifier,
    title = nativeText("Approve node access"),
    onBack = onBack,
    mood = onboardingMascotMood(step = OnboardingStep.NodeApproval),
    headline = nativeString("Approve node access"),
    message = nativeString("Gateway pairing is complete. Approve this phone as a node so OpenClaw can use the device capabilities you enable."),
    actions = {
      OnboardingActions {
        val loading = action.approving || checkingApproval
        ClawPrimaryButton(
          text =
            when {
              canApproveHere && loading -> nativeText("Approving access…")
              canApproveHere -> nativeText("Approve access and continue")
              loading -> nativeText("Checking approval…")
              else -> nativeText("I have approved")
            }.resolveNativeTextResource(),
          loading = loading,
          enabled = !loading,
          contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp),
          disabledContentColor = ClawTheme.colors.textMuted,
          modifier = Modifier.onboardingActionButton(),
          onClick = {
            // Only an explicit check may reopen feedback dismissed during background polling.
            waitingDialogDismissed = false
            if (pending != null) onApprove(pending.requestId) else onCheckApproval()
          },
        )
        if (canContinueToChat) {
          ClawSecondaryButton(
            text = nativeString("Continue to chat"),
            onClick = onContinueToChat,
            modifier = Modifier.onboardingActionButton(),
          )
        }
      }
    },
  ) {
    Spacer(modifier = Modifier.height(18.dp))
    if (canApproveHere) {
      Text(
        text = nativeString("Allow your Gateway to use these capabilities on this phone. Android permissions and your settings still apply."),
        style = ClawTheme.type.body,
        color = ClawTheme.colors.textMuted,
        textAlign = TextAlign.Center,
      )
      if (pending != null) {
        Spacer(modifier = Modifier.height(12.dp))
        Text(
          text =
            (pending.capabilities + pending.commands.map { if (it.startsWith("mobile.ui.")) "mobileUI" else it.substringBefore('.') })
              .distinct()
              .sorted()
              .map { nodeApprovalCapabilityLabel(it).resolveNativeTextResource() }
              .joinToString(", "),
          style = ClawTheme.type.label,
          color = ClawTheme.colors.text,
          textAlign = TextAlign.Center,
        )
      }
    }
    if (!canApproveHere || action.errorText != null) {
      Column(modifier = Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(
          text = nativeString("On the Gateway computer, run:"),
          style = ClawTheme.type.caption,
          color = ClawTheme.colors.textMuted,
          textAlign = TextAlign.Center,
          modifier = Modifier.fillMaxWidth(),
        )
        ApprovalCommandBlock(command = "openclaw nodes pending", onCopy = { onCopyCommand("openclaw nodes pending") })
        if (approvalRequestId(approval) != null) {
          ApprovalCommandBlock(command = approveCommand, onCopy = { onCopyCommand(approveCommand) })
        }
        Text(
          text = nativeString("Use the requestId from the pending command in the approve command."),
          style = ClawTheme.type.caption,
          color = ClawTheme.colors.textSubtle,
          textAlign = TextAlign.Center,
          modifier = Modifier.fillMaxWidth(),
        )
      }
    }
    action.errorText?.let { error ->
      Spacer(modifier = Modifier.height(12.dp))
      Text(
        text = error.resolveNativeTextResource(),
        style = ClawTheme.type.body,
        color = ClawTheme.colors.danger,
        textAlign = TextAlign.Center,
      )
    }
  }

  if (showWaitingDialog) {
    AppAlertDialog(
      onDismissRequest = { waitingDialogDismissed = true },
      title = { Text(text = nativeString("Still waiting for approval")) },
      text = {
        Text(
          text = nativeString("Run the approve command on the Gateway computer, then check again."),
          style = ClawTheme.type.body,
          color = ClawTheme.colors.textMuted,
        )
      },
      confirmButton = {
        TextButton(onClick = { waitingDialogDismissed = true }) {
          Text(text = nativeString("OK"))
        }
      },
    )
  }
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
private fun GatewayRecoveryProgress(items: List<GatewayRecoveryProgressItem>) {
  val transition = rememberInfiniteTransition(label = "gateway-progress")
  val currentAlpha by
    transition.animateFloat(
      initialValue = 0.36f,
      targetValue = 1f,
      animationSpec =
        infiniteRepeatable(
          animation = tween(durationMillis = 680),
          repeatMode = RepeatMode.Reverse,
        ),
      label = "current-step-alpha",
    )
  Column(
    modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp),
    verticalArrangement = Arrangement.spacedBy(12.dp),
  ) {
    items.forEach { item ->
      Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
      ) {
        GatewayRecoveryProgressDot(status = item.status, currentAlpha = currentAlpha)
        Text(
          text = item.label.resolveNativeTextResource(),
          style = ClawTheme.type.caption,
          color =
            when (item.status) {
              GatewayRecoveryProgressStatus.Complete -> ClawTheme.colors.success
              GatewayRecoveryProgressStatus.Current -> ClawTheme.colors.text
              GatewayRecoveryProgressStatus.Pending -> ClawTheme.colors.textMuted
            },
        )
      }
    }
  }
}

@Composable
private fun GatewayRecoveryProgressDot(
  status: GatewayRecoveryProgressStatus,
  currentAlpha: Float,
) {
  Box(modifier = Modifier.width(18.dp), contentAlignment = Alignment.Center) {
    if (status == GatewayRecoveryProgressStatus.Current) {
      Surface(
        modifier = Modifier.size(18.dp).alpha(currentAlpha),
        shape = CircleShape,
        color = ClawTheme.colors.warningSoft,
        contentColor = Color.Transparent,
      ) {}
    }
    Surface(
      modifier = Modifier.size(if (status == GatewayRecoveryProgressStatus.Pending) 8.dp else 9.dp),
      shape = CircleShape,
      color =
        when (status) {
          GatewayRecoveryProgressStatus.Complete -> ClawTheme.colors.success
          GatewayRecoveryProgressStatus.Current -> ClawTheme.colors.warning
          GatewayRecoveryProgressStatus.Pending -> ClawTheme.colors.border
        },
      contentColor = Color.Transparent,
    ) {}
  }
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

@Composable
internal fun PermissionSetupScreen(
  permissionState: PermissionState,
  onBack: () -> Unit,
  onContinue: () -> Unit,
  modifier: Modifier = Modifier,
) {
  var showAdditional by rememberSaveable { mutableStateOf(false) }
  val primaryIds = listOf(PermissionRowId.Notifications, PermissionRowId.Voice, PermissionRowId.Camera, PermissionRowId.Location)
  val primaryRows = primaryIds.map { id -> permissionState.rows.first { it.id == id } }
  val additionalRows = permissionState.rows.filterNot { it.id in primaryIds || it.id == PermissionRowId.NotificationListener }
  val additionalPermissionNames = additionalRows.map { it.id.title.resolveNativeTextResource() }.joinToString(", ")
  ClawScaffold(modifier = modifier, contentPadding = onboardingContentPadding()) {
    Column(modifier = Modifier.fillMaxSize(), verticalArrangement = Arrangement.SpaceBetween) {
      LazyColumn(
        modifier = Modifier.weight(1f),
        contentPadding = PaddingValues(bottom = 14.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
      ) {
        item {
          OnboardingHeader(title = nativeText("Permissions"), onBack = onBack)
        }
        item {
          Box(modifier = Modifier.fillMaxWidth().padding(vertical = 6.dp), contentAlignment = Alignment.Center) {
            WelcomeLogo(mood = onboardingMascotMood(step = OnboardingStep.Permissions))
          }
        }
        item {
          Text(
            text = nativeString("All permissions are optional. Choose what this phone can share, or continue without allowing access."),
            style = ClawTheme.type.body,
            color = ClawTheme.colors.textMuted,
            textAlign = TextAlign.Center,
            modifier = Modifier.fillMaxWidth().padding(top = 4.dp, bottom = 12.dp),
          )
        }
        item {
          ClawSecondaryButton(
            text = if (permissionState.requesting) nativeString("Requesting permissions…") else nativeString("Request all"),
            enabled = permissionState.canRequestAll && !permissionState.requesting,
            onClick = permissionState.requestAll,
            modifier = Modifier.fillMaxWidth(),
          )
          Text(
            text =
              nativeString(
                "Includes additional permissions: \${additionalPermissionNames}. Review Android's permission prompts. Camera and location features are enabled separately.",
                additionalPermissionNames,
              ),
            style = ClawTheme.type.caption,
            color = ClawTheme.colors.textMuted,
            modifier = Modifier.padding(vertical = ClawTheme.spacing.xxs),
          )
          permissionState.requestError?.let { error ->
            Text(text = error.resolveNativeTextResource(), style = ClawTheme.type.caption, color = ClawTheme.colors.warning)
          }
        }
        items(primaryRows, key = { it.id.name }) { row ->
          PermissionRow(row = row, requestPermission = permissionState.requestPermission, enabled = !permissionState.requesting)
        }
        item {
          TextButton(
            onClick = { showAdditional = !showAdditional },
            modifier =
              Modifier.fillMaxWidth().semantics {
                stateDescription = if (showAdditional) nativeString("Expanded") else nativeString("Collapsed")
              },
          ) {
            Text(if (showAdditional) nativeString("Hide additional features") else nativeString("Additional features"))
          }
        }
        if (showAdditional) {
          items(additionalRows, key = { it.id.name }) { row ->
            PermissionRow(row = row, requestPermission = permissionState.requestPermission, enabled = !permissionState.requesting)
          }
          item {
            Text(text = nativeString("Special access"), style = ClawTheme.type.section, color = ClawTheme.colors.text)
            Text(
              text = nativeString("Not included in Request all. Open Android Settings to choose notification access."),
              style = ClawTheme.type.caption,
              color = ClawTheme.colors.textMuted,
              modifier = Modifier.padding(vertical = ClawTheme.spacing.xxs),
            )
            PermissionRow(
              row = permissionState.rows.first { it.id == PermissionRowId.NotificationListener },
              requestPermission = permissionState.requestPermission,
              enabled = !permissionState.requesting,
            )
          }
        }
      }
      OnboardingActions {
        ClawPrimaryButton(text = nativeString("Continue"), onClick = onContinue, modifier = Modifier.onboardingActionButton())
      }
    }
  }
}

@Composable
private fun PermissionRow(
  row: PermissionRowModel,
  requestPermission: (List<String>) -> Unit,
  enabled: Boolean = true,
) {
  Surface(
    onClick = row.onClick ?: { requestPermission(row.id.runtimePermissions) },
    enabled = enabled,
    modifier = Modifier.fillMaxWidth().heightIn(min = 44.dp),
    shape = RoundedCornerShape(ClawTheme.radii.control),
    color = ClawTheme.colors.surfaceRaised,
    contentColor = ClawTheme.colors.text,
    border = BorderStroke(1.dp, ClawTheme.colors.borderStrong),
  ) {
    Row(
      modifier = Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 7.dp),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
      ClawIconBadge(row.id.icon, size = 30.dp, iconSize = 17.dp)
      Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Text(
          text = row.id.title.resolveNativeTextResource(),
          style = ClawTheme.type.title.copy(fontSize = ClawTheme.type.section.fontSize, lineHeight = 23.sp),
          color = ClawTheme.colors.text,
        )
        Text(
          text = row.subtitle.resolveNativeTextResource(),
          style = ClawTheme.type.body.copy(fontSize = ClawTheme.type.caption.fontSize),
          color = ClawTheme.colors.textMuted,
        )
      }
      Text(
        text = row.statusText.resolveNativeTextResource(),
        style = ClawTheme.type.label,
        color = if (row.granted) ClawTheme.colors.success else ClawTheme.colors.primary,
      )
      Icon(
        imageVector = Icons.AutoMirrored.Filled.KeyboardArrowRight,
        contentDescription = null,
        modifier = Modifier.size(17.dp),
        tint = ClawTheme.colors.text,
      )
    }
  }
}
