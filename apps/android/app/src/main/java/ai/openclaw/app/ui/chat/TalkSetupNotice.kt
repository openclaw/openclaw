package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.TalkSetupCheck
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSheet
import ai.openclaw.app.ui.design.ClawStatusStrip
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.unit.dp

/** Stays beside the draft after a Talk tap found no ready provider. Checking never asks for the microphone. */
@Composable
internal fun TalkSetupNotice(
  check: TalkSetupCheck?,
  gatewayName: String,
  onSetUp: () -> Unit,
  onDismiss: () -> Unit,
) {
  when (check) {
    TalkSetupCheck.Needed -> {
      ClawStatusStrip(
        text = nativeString("Talk needs setup on \$gatewayName", gatewayName),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_graphic_eq),
        actionLabel = nativeString("Set up"),
        onAction = onSetUp,
      )
    }

    TalkSetupCheck.Checking -> {
      ClawStatusStrip(text = nativeString("Checking Talk on \$gatewayName", gatewayName))
    }

    TalkSetupCheck.Ready -> {
      ClawStatusStrip(
        text = nativeString("Talk is ready"),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_check_circle),
        actionLabel = nativeString("Dismiss"),
        onAction = onDismiss,
      )
    }

    null -> {}
  }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun TalkSetupSheet(
  gatewayName: String,
  onCheck: () -> Unit,
  onDismiss: () -> Unit,
) {
  ClawSheet(
    title = nativeString("Set up Talk"),
    onDismissRequest = onDismiss,
    footer = { ClawPrimaryButton(nativeString("Check again"), onCheck) },
  ) {
    ClawRow(
      title = nativeString("Talk provider unavailable"),
      detail = nativeString("On \$gatewayName, check your Talk provider and its credentials. Then check the connection here.", gatewayName),
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_graphic_eq),
      horizontalPadding = 16.dp,
    )
  }
}
