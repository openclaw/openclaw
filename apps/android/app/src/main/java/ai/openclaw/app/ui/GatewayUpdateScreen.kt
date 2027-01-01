package ai.openclaw.app.ui

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.gateway.GatewayUpdateAvailableSummary
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.resolveNativeTextResource
import ai.openclaw.app.ui.design.ClawStatusStrip
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource

/** The release the Gateway announced, or null when it runs that release or announced none. */
internal val GatewayUpdateAvailableSummary.newerVersion: String? get() = latestVersion?.takeIf { it != currentVersion }

/** A Gateway that follows the source branch can be behind without its version changing, and tells only full-access devices by how much. */
internal val GatewayUpdateAvailableSummary.isBehind: Boolean get() = newerVersion != null || (commitsBehind?.let { it > 0 } ?: (channel == "dev"))

/** Shows what the Gateway runs. Updating it happens on its computer or web dashboard, never on this phone. */
@Composable
internal fun GatewayUpdateScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
  onOpenRoute: (SettingsRoute) -> Unit,
  onOpenTab: (Tab) -> Unit,
) {
  val connected by viewModel.isConnected.collectAsState()
  val version by viewModel.gatewayVersion.collectAsState()
  val update by viewModel.gatewayUpdateAvailable.collectAsState()
  val name = settingsGatewayName(viewModel)
  val runtime = update?.currentVersion ?: version
  val newer = update?.newerVersion

  SettingsPage(title = SettingsRoute.GatewayUpdate.title.resolveNativeTextResource(), onBack = onBack) {
    when {
      !connected -> {
        GatewayOfflineStatus(viewModel) { onOpenRoute(SettingsRoute.Gateway) }
      }

      runtime == null -> {
        SettingsStatus { ClawStatusStrip(nativeString("Checking \$gatewayName", name)) }
      }

      else -> {
        SettingsGroup(name) {
          SettingsRow(title = nativeString("Runtime"), value = runtime)
          SettingsRow(
            title = nativeString("Update"),
            value =
              when {
                newer != null -> nativeString("\$version available", newer)
                update?.isBehind == true -> nativeString("Update available")
                update != null -> nativeString("Up to date")
                else -> nativeString("None reported")
              },
          )
        }
        if (update?.isBehind == true) SettingsCopy(nativeString("Update \$gatewayName from the web dashboard or command line.", name))
        SettingsList {
          SettingsRow(
            title = nativeString("Open dashboard"),
            icon = ImageVector.vectorResource(R.drawable.ic_symbol_dashboard),
            onClick = { onOpenTab(Tab.Dashboard) },
          )
        }
      }
    }
  }
}

/** Says why the Gateway cannot be used: try again when it is offline, or [onOpenGateway] when it needs something first. */
@Composable
internal fun GatewayOfflineStatus(
  viewModel: MainViewModel,
  onOpenGateway: () -> Unit,
) {
  val connection by viewModel.gatewayConnectionDisplay.collectAsState()
  val name = settingsGatewayName(viewModel)
  val state = gatewaySummary(connection)
  val offline = state == nativeString("Not connected")
  SettingsStatus {
    if (connection.statusText.contains("connecting", ignoreCase = true)) {
      ClawStatusStrip(nativeString("Reconnecting to \$gatewayName", name))
    } else {
      ClawStatusStrip(
        text = if (offline) nativeString("\$gatewayName is offline", name) else state,
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_cloud_off),
        actionLabel = if (offline) nativeString("Retry") else nativeString("Open Gateway"),
        onAction = if (offline) viewModel::refreshGatewayConnection else onOpenGateway,
      )
    }
  }
}
