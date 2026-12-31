package ai.openclaw.app.ui

import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawTextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource

/**
 * Names the Gateway that takes over, the one it replaces and the address in use.
 * [onConnect] receives the reviewed address and returns false when it is no longer the one that would be used.
 */
@Composable
internal fun GatewaySwitchReviewScreen(
  gatewayName: String,
  address: String,
  currentName: String?,
  onCancel: () -> Unit,
  onConnect: (String) -> Boolean,
) {
  val firstShown = remember { address }
  var changed by remember { mutableStateOf(false) }
  SettingsPage(
    title = nativeString("Change Gateway"),
    onBack = onCancel,
    footer = {
      ClawTextButton(text = nativeString("Cancel"), onClick = onCancel)
      ClawSecondaryButton(text = nativeString("Connect"), onClick = { changed = !onConnect(address) })
    },
  ) {
    SettingsPrompt(
      ImageVector.vectorResource(R.drawable.ic_symbol_dns),
      nativeString("Connect to \$gatewayName?", gatewayName),
      if (currentName == null) {
        nativeString("Check the address before continuing:")
      } else {
        nativeString("\$gatewayName will replace \$currentName as the active connection on this phone. Check the address before continuing:", gatewayName, currentName)
      },
    )
    SettingsCode(address)
    if (changed || address != firstShown) ConnectError(nativeString("The address changed. Check it again."))
  }
}

/** The same review over any screen, for switches that start outside Settings. */
@Composable
internal fun GatewaySwitchReviewDialog(
  gatewayName: String,
  address: String,
  currentName: String?,
  onCancel: () -> Unit,
  onConnect: (String) -> Boolean,
) {
  ConnectDialog(onDismissRequest = onCancel, title = nativeString("Change Gateway")) {
    GatewaySwitchReviewScreen(gatewayName, address, currentName, onCancel, onConnect)
  }
}
