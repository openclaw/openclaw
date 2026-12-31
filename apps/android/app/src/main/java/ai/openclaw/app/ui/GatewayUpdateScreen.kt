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

/** A Gateway that follows the source branch can be behind without its version changing. */
internal val GatewayUpdateAvailableSummary.isBehind: Boolean get() = newerVersion != null || (commitsBehind ?: 0) > 0

/** Shows what the Gateway runs. Updating it happens on its computer or web dashboard, never on this phone. */
@Composable
internal fun GatewayUpdateScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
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
        GatewayOfflineStatus(viewModel)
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

/** Says the Gateway cannot be reached and offers to try again. */
@Composable
internal fun GatewayOfflineStatus(viewModel: MainViewModel) {
  val connection by viewModel.gatewayConnectionDisplay.collectAsState()
  val name = settingsGatewayName(viewModel)
  SettingsStatus {
    if (connection.statusText.contains("connecting", ignoreCase = true)) {
      ClawStatusStrip(nativeString("Reconnecting to \$gatewayName", name))
    } else {
      ClawStatusStrip(
        text = nativeString("\$gatewayName is offline", name),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_cloud_off),
        actionLabel = nativeString("Retry"),
        onAction = viewModel::refreshGatewayConnection,
      )
    }
  }
}
