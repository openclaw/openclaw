package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.chat.ChatController
import ai.openclaw.app.chat.ChatFullMessageState
import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch

/** A null [read] means the transcript already holds the whole reply. */
private class FullMessageReading(
  val message: ChatMessage,
  val read: ChatController.FullMessageRead?,
) {
  var job: Job? = null
}

/** Owns the full-message reader for a conversation, so recycling the row behind it never closes it. */
@Composable
internal fun ChatMessageDisclosure(
  messages: List<ChatMessage>,
  owner: ChatComposerOwner,
  selectionGeneration: Long,
  catalogRevision: Long,
  prepareRead: (ChatMessage) -> ChatController.FullMessageRead?,
  quotes: (ChatMessage) -> ChatPassageQuotes,
  content: @Composable (openFullMessage: (ChatMessage) -> Unit, loadedMessage: (ChatMessage) -> List<ChatMessageContent>?) -> Unit,
) {
  val scope = key(owner, selectionGeneration, catalogRevision) { rememberCoroutineScope() }
  var selected by remember(scope) { mutableStateOf<FullMessageReading?>(null) }
  var visible by remember(scope) { mutableStateOf(false) }
  val navigation = LocalChatReaderNavigation.current
  val selection = selected
  val active = selection?.takeIf { messages.any(it.message::isSameReading) }
  if (selection != null && active == null) {
    SideEffect {
      // Removal or a changed preview retires the cache permanently, even if reinserted later.
      if (selected === selection) {
        selection.job?.cancel()
        selected = null
        visible = false
      }
    }
  }

  fun open(
    message: ChatMessage,
    retry: Boolean = false,
  ) {
    // Admission happens in the tap, before queued coroutine work can outlive this render.
    val admitted = if (message.canReadFullMessage) prepareRead(message) ?: return else null
    navigation?.pause()
    if (retry || selected?.message?.isSameReading(message) != true) {
      selected?.job?.cancel()
      val next = FullMessageReading(message, admitted)
      selected = next
      next.job = admitted?.let { scope.launch { it.execute() } }
    }
    visible = true
  }

  fun close() {
    navigation?.pause()
    visible = false
    // Retry can replace the holder before recomposition; cancel it in this tap,
    // before a queued transport write can resume ahead of the next frame.
    val current = selected
    if (current?.read?.state?.value == ChatFullMessageState.Loading) {
      current.job?.cancel()
      selected = null
    }
  }

  val state =
    active?.let {
      key(it) {
        it.read
          ?.state
          ?.collectAsState()
          ?.value ?: ChatFullMessageState.Loaded(it.message.content)
      }
    }

  content({ message -> open(message) }) { message ->
    (state as? ChatFullMessageState.Loaded)?.content?.takeIf { active.message.isSameReading(message) }
  }

  if (visible && active != null && state != null) {
    key(active) {
      ChatFullMessageReader(state, quotes(active.message), onRetry = { open(active.message, retry = true) }, onDismiss = { close() })
    }
  }
}

private fun ChatMessage.isSameReading(other: ChatMessage): Boolean = if (canReadFullMessage) matchesFullRead(other) else (entryId ?: id) == (other.entryId ?: other.id) && content == other.content

@Composable
internal fun ChatMessageDisclosureButton(
  label: String,
  onClick: () -> Unit,
) {
  Surface(
    onClick = onClick,
    shape = RoundedCornerShape(8.dp),
    color = ClawTheme.colors.surfaceRaised.copy(alpha = 0.72f),
    contentColor = ClawTheme.colors.textMuted,
    border = BorderStroke(1.dp, ClawTheme.colors.border.copy(alpha = 0.6f)),
  ) {
    Text(
      text = label,
      style = ClawTheme.type.caption.copy(fontWeight = FontWeight.SemiBold),
      modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
    )
  }
}
