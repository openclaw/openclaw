package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatController
import ai.openclaw.app.chat.ChatDisconnectedReply
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSheet
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.unit.dp

/** The part of the reply that had arrived, drawn where the live reply was. */
internal fun ChatDisconnectedReply.asStreamingAssistant(): ChatController.StreamingAssistant? = text.takeIf(String::isNotBlank)?.let { ChatController.StreamingAssistant(runId?.let { id -> ChatController.ChatRunOwner(owner, id) }, it) }

/**
 * The connection dropped in the middle of a reply. Retrying reconnects and follows the same request;
 * it never sends the question again.
 */
@Composable
internal fun ChatInterruptedReplyStatus(
  reply: ChatDisconnectedReply,
  onReconnect: () -> Unit,
) {
  var detailsOpen by rememberSaveable { mutableStateOf(false) }
  ClawStatusStrip(
    text = nativeString("Connection lost"),
    modifier =
      Modifier
        .padding(vertical = 4.dp)
        .clip(RoundedCornerShape(ClawTheme.radii.card))
        .clickable(onClickLabel = nativeString("Details")) { detailsOpen = true },
    icon = ImageVector.vectorResource(R.drawable.ic_symbol_error_outline),
    status = ClawStatus.Danger,
    actionLabel = nativeString("Retry"),
    onAction = onReconnect,
  )
  if (!detailsOpen) return
  ClawSheet(
    title = nativeString("Reply interrupted"),
    onDismissRequest = { detailsOpen = false },
    footer = {
      ClawPrimaryButton(
        text = nativeString("Retry reply"),
        onClick = {
          detailsOpen = false
          onReconnect()
        },
      )
    },
  ) {
    ClawRow(
      title = nativeString("Connection lost"),
      detail =
        if (reply.finishedSteps > 0) {
          nativeString("Steps finished before it dropped: \$count", reply.finishedSteps)
        } else {
          nativeString("The reply may still be running on the Gateway.")
        },
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_wifi_off),
      horizontalPadding = 16.dp,
    )
  }
}
