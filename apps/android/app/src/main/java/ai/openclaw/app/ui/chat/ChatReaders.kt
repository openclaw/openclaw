package ai.openclaw.app.ui.chat

import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf

/** The one reading sheet open over a conversation. */
internal class ChatReaders(
  /** Adds quoted text to the draft of this conversation. Null where there is no draft. */
  val quote: ((String) -> Unit)? = null,
) {
  private var reader by mutableStateOf<(@Composable (onDismiss: () -> Unit) -> Unit)?>(null)

  fun open(content: @Composable (onDismiss: () -> Unit) -> Unit) {
    reader = content
  }

  @Composable
  fun Sheet() {
    reader?.invoke { reader = null }
  }
}

/** Provided by the conversation, so an open reader stays while the reply behind it finishes, reloads or scrolls away. */
internal val LocalChatReaders = staticCompositionLocalOf<ChatReaders?> { null }

/** The conversation's readers, or one of its own for content shown outside a conversation. */
@Composable
internal fun rememberChatReaders(): ChatReaders = LocalChatReaders.current ?: remember { ChatReaders() }.also { it.Sheet() }
