package ai.openclaw.app.ui

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawStatusStrip
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.unit.dp

/** The name this phone uses for the active Gateway. */
@Composable
internal fun rememberActiveGatewayName(viewModel: MainViewModel): String {
  val gateways by viewModel.pairedGateways.collectAsState()
  val activeId by viewModel.activeGatewayStableId.collectAsState()
  return gateways.firstOrNull { it.stableId == activeId }?.let { it.localName ?: it.name } ?: nativeString("Gateway")
}

@Composable
internal fun GatewayOfflineStrip(
  gatewayName: String,
  onRetry: () -> Unit,
  inGroup: Boolean = false,
) {
  ClawStatusStrip(
    text = nativeString("\$gatewayName is offline", gatewayName),
    modifier = if (inGroup) Modifier.settingsGroupStrip() else Modifier.settingsPageStrip(),
    icon = ImageVector.vectorResource(R.drawable.ic_symbol_cloud_off),
    actionLabel = nativeString("Retry"),
    onAction = onRetry,
  )
}

/** Page blocks bring their own top margin, so a strip above them adds none below. */
internal fun Modifier.settingsPageStrip(): Modifier = padding(start = 8.dp, top = 4.dp, end = 8.dp)

internal fun Modifier.settingsGroupStrip(): Modifier = padding(horizontal = 8.dp, vertical = 4.dp)
