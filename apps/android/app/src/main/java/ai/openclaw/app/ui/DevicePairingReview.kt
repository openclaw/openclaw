package ai.openclaw.app.ui

import ai.openclaw.app.GatewayDevicePairingAction
import ai.openclaw.app.GatewayDevicePairingMutation
import ai.openclaw.app.GatewayPendingDeviceSummary
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.canApproveGatewayDevicePairing
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawEmptyState
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawTextButton
import androidx.activity.compose.BackHandler
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource

/** Shows who is asking and for what before either decision; rejecting asks once more. */
@Composable
internal fun DevicePairingReview(
  viewModel: MainViewModel,
  requestId: String,
  onResult: (DevicePairingResult) -> Unit,
  onBack: () -> Unit,
) {
  val summary by viewModel.nodesDevicesSummary.collectAsState()
  val capabilities by viewModel.devicePairingCapabilities.collectAsState()
  val callerScopes by viewModel.operatorScopes.collectAsState()
  val mutation by viewModel.devicePairingMutation.collectAsState()
  val errorText by viewModel.nodesDevicesErrorText.collectAsState()
  val isConnected by viewModel.isConnected.collectAsState()
  val gatewayName = rememberActiveGatewayName(viewModel)
  var rejecting by rememberSaveable { mutableStateOf(false) }
  var submitted by rememberSaveable { mutableStateOf<DevicePairingResult?>(null) }
  var finished by rememberSaveable { mutableStateOf<DevicePairingResult?>(null) }
  val device = summary.pendingDevices.firstOrNull { it.requestId == requestId }

  DevicePairingOutcome(viewModel, requestId, targetGone = device == null, submitted = submitted) {
    finished = it
    onResult(it)
  }
  BackHandler(enabled = rejecting && finished == null) { rejecting = false }

  val done = finished
  when {
    done != null -> {
      DevicePairingFinishedPage(title = if (rejecting) nativeString("Pairing request") else nativeString("Pair a device"), result = done, onBack = onBack)
    }

    device == null || !isConnected -> {
      SettingsPage(title = nativeString("Pairing request"), onBack = onBack, actions = { NodesDevicesRefresh(viewModel) }) {
        errorText?.let { NodesDevicesError(it, onRetry = viewModel::refreshNodesDevices) }
        if (isConnected) {
          ClawEmptyState(title = nativeString("No pairing request"))
        } else {
          GatewayOfflineStrip(gatewayName, onRetry = viewModel::refreshGatewayConnection)
        }
      }
    }

    rejecting -> {
      val name = pairingDeviceName(device.displayName, device.deviceId)
      DeviceDecisionPage(
        title = nativeString("Pairing request"),
        icon = ImageVector.vectorResource(deviceIcon(device.displayName, device.deviceFamily, device.platform)),
        question = nativeString("Reject \$name?", name),
        text = nativeString("\$name will not receive access to \$gatewayName.", name, gatewayName),
        deviceId = ambiguousDeviceId(device.deviceId, device.displayName, summary.pendingDevices.filter { it.requestId != requestId }.map { it.displayName }),
        confirmLabel = nativeString("Reject"),
        errorText = errorText,
        busy = mutation != null,
        onRetry = viewModel::refreshNodesDevices,
        onConfirm = {
          submitted = DevicePairingResult(GatewayDevicePairingAction.Reject, nativeString("Pairing rejected"), name)
          viewModel.rejectDevicePairing(device.requestId)
        },
        onBack = { rejecting = false },
      )
    }

    else -> {
      val canApprove = summary.devicePairingAvailable && canApproveGatewayDevicePairing(capabilities, callerScopes, device)
      SettingsPage(
        title = nativeString("Pair a device"),
        onBack = onBack,
        actions = { NodesDevicesRefresh(viewModel) },
        footer = {
          if (summary.devicePairingAvailable && capabilities.canReject) {
            ClawTextButton(text = nativeString("Reject"), onClick = { rejecting = true }, enabled = mutation == null)
          }
          if (canApprove) {
            ClawPrimaryButton(
              text = nativeString("Approve"),
              onClick = {
                submitted = DevicePairingResult(GatewayDevicePairingAction.Approve, nativeString("Pairing approved"), pairingDeviceName(device.displayName, device.deviceId))
                viewModel.approveDevicePairing(device.requestId, device.deviceId)
              },
              enabled = mutation == null,
              loading = mutation != null,
            )
          }
        },
      ) {
        errorText?.let { NodesDevicesError(it, onRetry = viewModel::refreshNodesDevices) }
        SettingsGroup(nativeString("New device")) {
          SettingsRow(
            title = pairingDeviceName(device.displayName, device.deviceId),
            icon = ImageVector.vectorResource(deviceIcon(device.displayName, device.deviceFamily, device.platform)),
            detail = listOfNotNull(devicePlatformLabel(device.platform), "OpenClaw").joinToString(" · "),
          )
          deviceRoleLabel(device.roles, scopes = emptyList())?.let { SettingsRow(title = nativeString("Role"), value = it) }
          if (device.repair) SettingsRow(title = nativeString("Request"), value = nativeString("Repair"))
          if (device.scopes.isNotEmpty()) {
            SettingsRow(title = pairingAccessTitle(device.scopes), detail = device.scopes.joinToString(", ") { pairingIdentityForDisplay(it) })
          }
        }
        SettingsGroup(nativeString("Verify identity")) {
          pendingDeviceIdentityLines(device).forEach { (label, value) -> SettingsRow(title = label, detail = value) }
        }
        SettingsNote(nativeString("Only approve a device you recognize."))
        if (!canApprove) SettingsNote(nativeString("Your access can’t approve this request. Review it on the computer hosting \$gatewayName.", gatewayName))
      }
    }
  }
}

@Composable
internal fun RemovePairedDevicePage(
  viewModel: MainViewModel,
  deviceId: String,
  onResult: (DevicePairingResult) -> Unit,
  onBack: () -> Unit,
) {
  val summary by viewModel.nodesDevicesSummary.collectAsState()
  val capabilities by viewModel.devicePairingCapabilities.collectAsState()
  val mutation by viewModel.devicePairingMutation.collectAsState()
  val errorText by viewModel.nodesDevicesErrorText.collectAsState()
  val isConnected by viewModel.isConnected.collectAsState()
  val gatewayName = rememberActiveGatewayName(viewModel)
  var submitted by rememberSaveable { mutableStateOf<DevicePairingResult?>(null) }
  var finished by rememberSaveable { mutableStateOf<DevicePairingResult?>(null) }
  val device = summary.pairedDevices.firstOrNull { it.deviceId == deviceId }

  DevicePairingOutcome(viewModel, deviceId, targetGone = device == null, submitted = submitted) {
    finished = it
    onResult(it)
  }

  val done = finished
  when {
    done != null -> {
      DevicePairingFinishedPage(title = nativeString("Paired devices"), result = done, onBack = onBack)
    }

    device == null || !isConnected || !capabilities.canRemove -> {
      SettingsPage(title = nativeString("Paired device"), onBack = onBack, actions = { NodesDevicesRefresh(viewModel) }) {
        errorText?.let { NodesDevicesError(it, onRetry = viewModel::refreshNodesDevices) }
        when {
          !isConnected -> GatewayOfflineStrip(gatewayName, onRetry = viewModel::refreshGatewayConnection)
          device == null -> ClawEmptyState(title = nativeString("No paired devices"))
          else -> SettingsNote(devicePairingAdminUnavailableText())
        }
      }
    }

    else -> {
      val name = pairingDeviceName(device.displayName, device.deviceId)
      DeviceDecisionPage(
        title = nativeString("Paired device"),
        icon = ImageVector.vectorResource(deviceIcon(device.displayName, device.deviceFamily, device.platform)),
        question = nativeString("Remove \$name?", name),
        text = nativeString("\$name will lose access to \$gatewayName.", name, gatewayName),
        deviceId = ambiguousDeviceId(device.deviceId, device.displayName, summary.pairedDevices.filter { it.deviceId != deviceId }.map { it.displayName }),
        confirmLabel = nativeString("Remove"),
        errorText = errorText,
        busy = mutation != null,
        onRetry = viewModel::refreshNodesDevices,
        onConfirm = {
          submitted = DevicePairingResult(GatewayDevicePairingAction.Remove, nativeString("\$name removed", name), null)
          viewModel.removePairedDevice(device.deviceId)
        },
        onBack = onBack,
      )
    }
  }
}

/** Reports success only once the Gateway confirmed the change and its refreshed list no longer has the target. */
@Composable
private fun DevicePairingOutcome(
  viewModel: MainViewModel,
  targetId: String,
  targetGone: Boolean,
  submitted: DevicePairingResult?,
  onConfirmed: (DevicePairingResult) -> Unit,
) {
  val confirmation by viewModel.confirmedDevicePairing.collectAsState()
  LaunchedEffect(confirmation, targetId, targetGone, submitted) {
    if (submitted != null && targetGone && confirmation == GatewayDevicePairingMutation(submitted.action, targetId)) {
      onConfirmed(submitted)
    }
  }
}

@Composable
private fun DevicePairingFinishedPage(
  title: String,
  result: DevicePairingResult,
  onBack: () -> Unit,
) {
  SettingsPage(
    title = title,
    onBack = onBack,
    footer = { ClawSecondaryButton(text = nativeString("Done"), onClick = onBack) },
  ) {
    DevicePairingResultGroup(result)
  }
}

@Composable
private fun DeviceDecisionPage(
  title: String,
  icon: ImageVector,
  question: String,
  text: String,
  deviceId: String?,
  confirmLabel: String,
  errorText: String?,
  busy: Boolean,
  onRetry: () -> Unit,
  onConfirm: () -> Unit,
  onBack: () -> Unit,
) {
  SettingsPage(
    title = title,
    onBack = onBack,
    footer = {
      ClawTextButton(text = nativeString("Cancel"), onClick = onBack, enabled = !busy)
      ClawPrimaryButton(text = confirmLabel, onClick = onConfirm, enabled = !busy, loading = busy, destructive = true)
    },
  ) {
    errorText?.let { NodesDevicesError(it, onRetry = onRetry) }
    SettingsPrompt(icon = icon, title = question, text = text)
    deviceId?.let { SettingsNote(nativeString("Device ID: \$deviceId", it)) }
  }
}

internal fun pairingAccessTitle(scopes: List<String>): String =
  when {
    "operator.admin" in scopes -> nativeString("Administrator access")
    "operator.write" in scopes -> nativeString("Read and write access")
    scopes == listOf("operator.read") -> nativeString("Read access")
    else -> nativeString("Requested access")
  }

internal fun pendingDeviceIdentityLines(device: GatewayPendingDeviceSummary): List<Pair<String, String>> =
  listOfNotNull(
    nativeString("Device ID") to device.deviceId,
    device.publicKey?.let { nativeString("Public key") to it },
    pairingClientLabel(device.clientId, device.clientMode)?.let { nativeString("Client") to it },
    device.browserOrigin?.let { nativeString("Origin") to it },
    device.remoteIp?.let { nativeString("Remote IP") to it },
  ).map { (label, value) -> label to pairingIdentityForDisplay(value) }

private fun pairingClientLabel(
  clientId: String?,
  clientMode: String?,
): String? =
  when (clientId) {
    "openclaw-android" -> nativeString("OpenClaw for \$platform", "Android")
    "openclaw-ios" -> nativeString("OpenClaw for \$platform", "iOS")
    "openclaw-watchos" -> nativeString("OpenClaw for \$platform", "watchOS")
    "openclaw-macos" -> nativeString("OpenClaw for \$platform", "macOS")
    "openclaw-linux" -> nativeString("OpenClaw for \$platform", "Linux")
    else -> listOfNotNull(clientId, clientMode).joinToString(" · ").ifEmpty { null }
  }
