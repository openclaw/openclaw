package ai.openclaw.app.ui

import ai.openclaw.app.GatewayDevicePairingAction
import ai.openclaw.app.GatewayNodeCapabilityApproval
import ai.openclaw.app.GatewayNodeSummary
import ai.openclaw.app.GatewayNodesDevicesSummary
import ai.openclaw.app.GatewayPairedDeviceSummary
import ai.openclaw.app.GatewayPendingDeviceSummary
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawEmptyState
import ai.openclaw.app.ui.design.ClawLoadingState
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawStatusStrip
import androidx.activity.compose.BackHandler
import androidx.annotation.DrawableRes
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import java.io.Serializable

private enum class DevicePage {
  NodeApproval,
  PairingRequest,
  RemoveDevice,
}

private data class DeviceTarget(
  val page: DevicePage,
  val id: String,
) : Serializable

/** A finished pairing change, named after the device it affected. */
internal data class DevicePairingResult(
  val action: GatewayDevicePairingAction,
  val title: String,
  val deviceName: String?,
) : Serializable

/** Settings screen for gateway nodes, paired devices, and pending pairing requests. */
@Composable
internal fun NodesDevicesSettingsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
) {
  val isConnected by viewModel.isConnected.collectAsState()
  val activeGatewayStableId by viewModel.activeGatewayStableId.collectAsState()
  SettingsRefreshOnConnect(isConnected) { viewModel.refreshNodesDevices() }

  // Device and request ids recur across gateways, so an open review must not survive a gateway
  // switch and act on the replacement.
  key(activeGatewayStableId) {
    var target by rememberSaveable(activeGatewayStableId) { mutableStateOf<DeviceTarget?>(null) }
    var result by rememberSaveable(activeGatewayStableId) { mutableStateOf<DevicePairingResult?>(null) }
    val pageState = rememberSaveableStateHolder()
    val closePage = {
      target?.let { pageState.removeState(it.toString()) }
      target = null
    }
    BackHandler(enabled = target != null, onBack = closePage)
    pageState.SaveableStateProvider(target?.toString() ?: "home") {
      val open = target
      when (open?.page) {
        null -> {
          NodesDevicesHomePage(
            viewModel = viewModel,
            result = result,
            onOpen = {
              result = null
              target = it
            },
            onBack = onBack,
          )
        }

        DevicePage.NodeApproval -> {
          NodeApprovalDetails(viewModel, nodeId = open.id, onBack = closePage)
        }

        DevicePage.PairingRequest -> {
          DevicePairingReview(viewModel, requestId = open.id, onResult = { result = it }, onBack = closePage)
        }

        DevicePage.RemoveDevice -> {
          RemovePairedDevicePage(viewModel, deviceId = open.id, onResult = { result = it }, onBack = closePage)
        }
      }
    }
  }
}

@Composable
private fun NodesDevicesHomePage(
  viewModel: MainViewModel,
  result: DevicePairingResult?,
  onOpen: (DeviceTarget) -> Unit,
  onBack: () -> Unit,
) {
  val summary by viewModel.nodesDevicesSummary.collectAsState()
  val refreshing by viewModel.nodesDevicesRefreshing.collectAsState()
  val errorText by viewModel.nodesDevicesErrorText.collectAsState()
  val pairingCapabilities by viewModel.devicePairingCapabilities.collectAsState()
  val isConnected by viewModel.isConnected.collectAsState()
  val selfDeviceId = remember { viewModel.selfDeviceId() }
  val canListDevices = summary.devicePairingAvailable && pairingCapabilities.canList

  SettingsPage(
    title = nativeString("Nodes & devices"),
    onBack = onBack,
    actions = { NodesDevicesRefresh(viewModel) },
  ) {
    errorText?.let { NodesDevicesError(it, onRetry = viewModel::refreshNodesDevices) }
    when {
      !isConnected -> {
        GatewayOfflineStrip(rememberActiveGatewayName(viewModel), onRetry = viewModel::refreshGatewayConnection)
      }

      summary.isEmpty() && refreshing -> {
        ClawLoadingState(nativeString("Loading nodes and devices"))
      }

      summary.isEmpty() && canListDevices && errorText == null -> {
        ClawEmptyState(title = nativeString("No nodes or paired devices"))
      }

      else -> {
        SettingsMetrics(
          listOf(
            nativeString("Nodes") to summary.nodes.size.toString(),
            nativeString("Online") to summary.nodes.count { it.connected }.toString(),
            nativeString("Devices") to if (canListDevices) summary.pairedDevices.size.toString() else "—",
            nativeString("Pending") to if (canListDevices) summary.pendingDevices.size.toString() else "—",
          ),
        )
        result?.let { DevicePairingResultGroup(it) }
        if (summary.pendingDevices.isNotEmpty()) {
          SettingsGroup {
            summary.pendingDevices.forEach { device ->
              key(device.requestId) {
                SettingsRow(
                  title = pairingDeviceName(device.displayName, device.deviceId),
                  icon = ImageVector.vectorResource(deviceIcon(device.displayName, device.deviceFamily, device.platform)),
                  detail = listOfNotNull(nativeString("Pairing request"), devicePlatformLabel(device.platform)).joinToString(" · "),
                  value = if (device.repair) nativeString("Repair") else nativeString("Review"),
                  onClick = { onOpen(DeviceTarget(DevicePage.PairingRequest, device.requestId)) },
                )
              }
            }
          }
        }
        if (summary.nodes.isNotEmpty()) {
          SettingsGroup(nativeString("Nodes")) {
            summary.nodes.forEach { node ->
              key(node.id) {
                SettingsRow(
                  title = pairingDeviceName(node.displayName, node.id),
                  icon = ImageVector.vectorResource(deviceIcon(node.displayName, node.deviceFamily, null)),
                  detail = nodeApprovalLabel(node) ?: if (node.paired) nativeString("Paired") else nativeString("Unpaired"),
                  value = if (node.connected) nativeString("Online") else nativeString("Offline"),
                  onClick =
                    if (nodeCapabilityApprovalNeedsUserAction(node.approvalState)) {
                      { onOpen(DeviceTarget(DevicePage.NodeApproval, node.id)) }
                    } else {
                      null
                    },
                )
              }
            }
          }
        }
        if (summary.pairedDevices.isNotEmpty()) {
          SettingsGroup(nativeString("Paired devices")) {
            summary.pairedDevices.forEach { device ->
              key(device.deviceId) {
                val isThisPhone = device.deviceId == selfDeviceId
                SettingsRow(
                  title = pairingDeviceName(device.displayName, device.deviceId),
                  icon = ImageVector.vectorResource(deviceIcon(device.displayName, device.deviceFamily, device.platform)),
                  detail = listOfNotNull(nativeString("This phone").takeIf { isThisPhone }, deviceRoleLabel(device.roles, device.scopes)).joinToString(" · ").ifEmpty { null },
                  value = pairedDeviceStatus(device),
                  onClick =
                    if (canListDevices && pairingCapabilities.canRemove) {
                      { onOpen(DeviceTarget(DevicePage.RemoveDevice, device.deviceId)) }
                    } else {
                      null
                    },
                )
              }
            }
          }
        }
        if (!canListDevices || !pairingCapabilities.canManage) {
          SettingsNote(devicePairingAdminUnavailableText())
        }
      }
    }
  }
}

@Composable
internal fun NodesDevicesRefresh(viewModel: MainViewModel) {
  val isConnected by viewModel.isConnected.collectAsState()
  val refreshing by viewModel.nodesDevicesRefreshing.collectAsState()
  ClawPlainIconButton(
    icon = ImageVector.vectorResource(R.drawable.ic_symbol_refresh),
    contentDescription = nativeString("Refresh"),
    onClick = viewModel::refreshNodesDevices,
    enabled = isConnected && !refreshing,
  )
}

@Composable
internal fun NodesDevicesError(
  text: String,
  onRetry: () -> Unit,
) {
  ClawStatusStrip(
    text = text,
    modifier = Modifier.settingsPageStrip(),
    icon = ImageVector.vectorResource(R.drawable.ic_symbol_error),
    status = ClawStatus.Danger,
    actionLabel = nativeString("Retry"),
    onAction = onRetry,
  )
}

@Composable
internal fun DevicePairingResultGroup(result: DevicePairingResult) {
  SettingsGroup {
    SettingsRow(
      title = result.title,
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_check_circle),
      detail = result.deviceName,
    )
  }
}

/** True when the gateway returned no node or device rows to render. */
private fun GatewayNodesDevicesSummary.isEmpty(): Boolean = nodes.isEmpty() && pendingDevices.isEmpty() && pairedDevices.isEmpty()

internal fun nodeApprovalLabel(node: GatewayNodeSummary): String? =
  when (node.approvalState) {
    is GatewayNodeCapabilityApproval.PendingApproval -> nativeString("Approval required")

    is GatewayNodeCapabilityApproval.PendingReapproval -> nativeString("Reapproval required")

    GatewayNodeCapabilityApproval.Unapproved -> nativeString("Not approved")

    GatewayNodeCapabilityApproval.Approved,
    GatewayNodeCapabilityApproval.Loading,
    GatewayNodeCapabilityApproval.Unsupported,
    -> null
  }

private fun pairedDeviceStatus(device: GatewayPairedDeviceSummary): String =
  when {
    device.tokenCount == 0 -> nativeString("Paired")
    device.activeTokenCount > 0 -> nativeString("Active")
    else -> nativeString("Needs token")
  }

internal fun pairingDeviceName(
  displayName: String?,
  deviceId: String,
): String = pairingIdentityForDisplay(displayName ?: deviceId, maxCodePoints = 160)

/** Administrator access is what matters most about an operator, so it replaces the role name. */
internal fun deviceRoleLabel(
  roles: List<String>,
  scopes: List<String>,
): String? =
  if ("operator.admin" in scopes) {
    nativeString("Admin")
  } else {
    roles
      .joinToString(", ") { role ->
        when (role) {
          "operator" -> nativeString("Operator")
          "node" -> nativeString("Node")
          else -> pairingIdentityForDisplay(role)
        }
      }.ifEmpty { null }
  }

internal fun devicePlatformLabel(platform: String?): String? {
  val value = platform?.let(::pairingIdentityForDisplay) ?: return null
  val normalized = value.lowercase()
  return when {
    normalized.startsWith("android") -> "Android"
    normalized.startsWith("ipados") -> "iPadOS"
    normalized.startsWith("ios") -> "iOS"
    normalized.startsWith("watchos") -> "watchOS"
    normalized.startsWith("macos") || normalized == "darwin" -> "macOS"
    normalized.startsWith("win") -> "Windows"
    normalized.startsWith("linux") -> "Linux"
    else -> value
  }
}

@DrawableRes
internal fun deviceIcon(
  displayName: String?,
  deviceFamily: String?,
  platform: String?,
): Int {
  val description = listOfNotNull(displayName, deviceFamily, platform).joinToString(" ").lowercase()

  fun mentions(vararg words: String): Boolean = words.any { it in description }
  return when {
    mentions("watch") -> R.drawable.ic_symbol_watch
    mentions("ipad", "tablet") -> R.drawable.ic_symbol_tablet_android
    mentions("iphone", "phone", "pixel", "android", "ios") -> R.drawable.ic_symbol_smartphone
    mentions("laptop", "notebook", "macbook") -> R.drawable.ic_symbol_laptop
    else -> R.drawable.ic_symbol_computer
  }
}

/** Two devices can share a name, so the id is added whenever the name alone could mean another one. */
internal fun ambiguousDeviceId(
  deviceId: String,
  displayName: String?,
  otherNames: List<String?>,
): String? = pairingIdentityForDisplay(deviceId).takeIf { displayName == null || displayName in otherNames }

internal fun pairingIdentityForDisplay(
  value: String,
  maxCodePoints: Int? = null,
): String {
  require(maxCodePoints == null || maxCodePoints >= 2)
  val singleLine =
    buildString {
      var pendingSpace = false
      value.forEach { character ->
        if (character.isWhitespace() || character.isPairingIdentityControl()) {
          pendingSpace = isNotEmpty()
        } else {
          if (pendingSpace) append(' ')
          append(character)
          pendingSpace = false
        }
      }
    }.trim()
  if (singleLine.isEmpty()) return "…"
  if (maxCodePoints == null) return singleLine
  val codePointCount = singleLine.codePointCount(0, singleLine.length)
  if (codePointCount <= maxCodePoints) return singleLine
  val endIndex = singleLine.offsetByCodePoints(0, maxCodePoints - 1)
  return singleLine.substring(0, endIndex) + "…"
}

private fun Char.isPairingIdentityControl(): Boolean =
  Character.isISOControl(this) ||
    code == 0x061C ||
    code == 0x200E ||
    code == 0x200F ||
    code in 0x202A..0x202E ||
    code in 0x2066..0x2069

internal fun devicePairingAdminUnavailableText(): String =
  nativeString(
    "Device pairing actions are unavailable in this Gateway session. Run openclaw devices list on the Gateway host and manage the request there. Node capability approval is separate and still uses nodes approve <request id>.",
  )
