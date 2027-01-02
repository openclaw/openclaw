package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatFollowUpMode
import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.chat.ChatOutboxItem
import ai.openclaw.app.chat.ChatOutboxStatus
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/** The menu behind a long press on Send: reach the reply in progress, wait for it, or stop it. */
@Composable
internal fun ChatSendOptions(
  opening: ChatModelPickerSession,
  composerAnchor: LayoutCoordinates?,
  admit: () -> Boolean,
  onDismiss: () -> Unit,
  onSend: (ChatFollowUpMode) -> Unit,
  onStop: () -> Unit,
) {
  ChatComposerPopover(
    geometry = opening.geometry,
    title = nativeString("Send options"),
    composerAnchor = composerAnchor,
    admit = admit,
    onDismiss = onDismiss,
    maximumWidth = 290.dp,
    shape = RoundedCornerShape(ClawTheme.radii.card),
  ) { admitAction ->
    fun choose(action: () -> Unit) {
      if (!admitAction()) return
      onDismiss()
      action()
    }
    Column(Modifier.padding(6.dp)) {
      SendOption(R.drawable.ic_symbol_subdirectory_arrow_right, nativeString("Send now")) { choose { onSend(ChatFollowUpMode.SendNow) } }
      SendOption(R.drawable.ic_symbol_schedule, nativeString("Wait for reply")) { choose { onSend(ChatFollowUpMode.WaitForReply) } }
      SendOption(R.drawable.ic_symbol_stop_circle, nativeString("Stop response"), tint = ClawTheme.colors.text) { choose(onStop) }
    }
  }
}

@Composable
private fun SendOption(
  icon: Int,
  text: String,
  tint: Color = ClawTheme.colors.textMuted,
  onClick: () -> Unit,
) {
  Row(
    modifier =
      Modifier
        .fillMaxWidth()
        .clip(RoundedCornerShape(ClawTheme.radii.card))
        .clickable(role = Role.Button, onClick = onClick)
        .heightIn(min = ClawTheme.spacing.touchTarget)
        .padding(horizontal = 12.dp, vertical = 8.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(16.dp),
  ) {
    Box(Modifier.width(24.dp), contentAlignment = Alignment.Center) {
      Icon(ImageVector.vectorResource(icon), contentDescription = null, Modifier.size(ClawTheme.spacing.rowIcon), tint = tint)
    }
    Text(text, style = ClawTheme.type.label.copy(fontWeight = FontWeight.Medium, lineHeight = 21.sp))
  }
}

/** Commands act on the reply itself, so Send offers a choice only for ordinary messages. */
internal fun chatMessageCanSteer(text: String): Boolean = !text.trimStart().startsWith("/")

/**
 * Messages on their way into the reply in progress. They stay beside the queue until the conversation
 * shows them where the agent read them, so one message is never drawn in two places.
 */
internal fun chatSteeringMessages(
  items: List<ChatOutboxItem>,
  messages: List<ChatMessage>,
): List<ChatOutboxItem> {
  val steering = items.filter { !it.delivery.waitsForReply && (it.status == ChatOutboxStatus.Sending || it.status == ChatOutboxStatus.Accepted) }
  if (steering.isEmpty()) return steering
  val read = messages.filter { it.entryId != null }.mapNotNullTo(mutableSetOf()) { it.idempotencyKey }
  return steering.filter { "${it.id}:user" !in read }
}

/** The conversation without the local copies of messages that [chatSteeringMessages] still shows. */
internal fun withoutSteeringCopies(
  messages: List<ChatMessage>,
  steering: List<ChatOutboxItem>,
): List<ChatMessage> {
  if (steering.isEmpty()) return messages
  val keys = steering.mapTo(mutableSetOf()) { "${it.id}:user" }
  return messages.filterNot { it.entryId == null && it.idempotencyKey in keys }
}
