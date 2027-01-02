package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatActiveRunPresentation
import ai.openclaw.app.chat.ChatOutboxItem
import ai.openclaw.app.chat.ChatOutboxStatus
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight

/** What the space below the latest message says while its reply is in progress. */
internal enum class ChatReplyPhase { Sending, Working, Stopping }

/** What the conversation says under a message that is not confirmed yet. */
internal class ChatMessageDelivery(
  /** Dims the photos until the Gateway has them. */
  val mediaPending: Boolean = false,
  val label: @Composable () -> Unit,
)

/** Messages that have left the queue and have no answer from the Gateway yet. */
internal fun chatSendingMessageIds(items: List<ChatOutboxItem>): Set<String> = items.filter { it.status == ChatOutboxStatus.Sending }.mapTo(mutableSetOf()) { it.id }

internal fun chatReplyPhase(
  run: ChatActiveRunPresentation,
  sendingMessageIds: Set<String>,
): ChatReplyPhase =
  when {
    run.stopping -> ChatReplyPhase.Stopping
    run.runId in sendingMessageIds -> ChatReplyPhase.Sending
    else -> ChatReplyPhase.Working
  }

@Composable
internal fun ChatSendingLabel() = ChatDeliveryLabel(nativeString("Sending"))

@Composable
internal fun ChatStoppingLabel() = ChatDeliveryLabel(nativeString("Stopping…"))

@Composable
internal fun ChatDeliveryLabel(text: String) {
  Text(
    text = text,
    modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
    style = ClawTheme.type.label.copy(fontWeight = FontWeight.Normal),
    color = ClawTheme.colors.textMuted,
  )
}
