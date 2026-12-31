package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSheet
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.unit.dp

/**
 * One line about the connection above the message field, or a short button in the toolbar when [compact].
 * The transcript, draft and queue stay where they are.
 */
@Composable
internal fun ChatConnectionNotice(
  notice: ChatOfflineNoticeKind,
  gatewayName: String,
  reason: String,
  onRetry: () -> Unit,
  onOpenSettings: () -> Unit,
  modifier: Modifier = Modifier,
  compact: Boolean = false,
) {
  var showDetails by rememberSaveable(notice == ChatOfflineNoticeKind.None) { mutableStateOf(false) }
  val offline = nativeString("\$gatewayName is offline", gatewayName)
  val frame =
    modifier
      .padding(vertical = 4.dp)
      .border(1.dp, ClawTheme.colors.hairline, RoundedCornerShape(ClawTheme.radii.card))
  when {
    notice == ChatOfflineNoticeKind.None -> {}

    compact -> {
      ClawTextButton(
        text = if (notice == ChatOfflineNoticeKind.Reconnecting) nativeString("Reconnecting") else nativeString("Gateway offline"),
        onClick = { showDetails = true },
        modifier = modifier,
      )
    }

    notice == ChatOfflineNoticeKind.Reconnecting -> {
      ClawStatusStrip(text = nativeString("Reconnecting"), modifier = frame)
    }

    else -> {
      ClawStatusStrip(
        text = offline,
        modifier = frame,
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_cloud_off),
        actionLabel = nativeString("Details"),
        onAction = { showDetails = true },
      )
    }
  }
  if (showDetails && notice != ChatOfflineNoticeKind.None) {
    ClawSheet(
      title = nativeString("Connection"),
      onDismissRequest = { showDetails = false },
      footer = {
        ClawTextButton(
          text = nativeString("Connection settings"),
          onClick = {
            showDetails = false
            onOpenSettings()
          },
        )
        ClawPrimaryButton(
          text = nativeString("Retry"),
          onClick = {
            showDetails = false
            onRetry()
          },
        )
      },
    ) {
      ClawRow(title = gatewayName, detail = reason, icon = ImageVector.vectorResource(R.drawable.ic_symbol_cloud_off), horizontalPadding = 16.dp)
    }
  }
}
