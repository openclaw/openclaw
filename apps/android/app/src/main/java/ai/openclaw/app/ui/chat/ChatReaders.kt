package ai.openclaw.app.ui.chat

import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.ime
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.MotionDurationScale
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withTimeoutOrNull

/** The one reading sheet open over a conversation. */
internal class ChatReaders(
  /** Adds quoted text to the draft of this conversation. Null where there is no draft. */
  val quote: ((String) -> Unit)? = null,
  /** Keeps the conversation where it is while something from it is read. */
  private val onRead: () -> Unit = {},
) {
  private var reader by mutableStateOf<(@Composable (onDismiss: () -> Unit) -> Unit)?>(null)
  private var reading = true

  fun open(
    reading: Boolean = true,
    content: @Composable (onDismiss: () -> Unit) -> Unit,
  ) {
    this.reading = reading
    reader = content
  }

  @Composable
  fun Sheet() {
    val sheet = reader ?: return
    if (!keyboardClosed()) return
    LaunchedEffect(sheet) { if (reading) onRead() }
    sheet { reader = null }
  }
}

/**
 * Hides the keyboard and waits for it. A sheet that rises while the keyboard leaves can settle in the wrong
 * place or out of view, and the room it frees would put the conversation back at its latest line.
 */
@Composable
private fun keyboardClosed(): Boolean {
  val keyboard = LocalSoftwareKeyboardController.current
  val density = LocalDensity.current
  val ime = WindowInsets.ime
  var closed by remember { mutableStateOf(ime.getBottom(density) == 0) }
  LaunchedEffect(Unit) {
    if (closed) return@LaunchedEffect
    keyboard?.hide()
    val scale = coroutineContext[MotionDurationScale]?.scaleFactor?.takeIf { it.isFinite() && it > 0f } ?: 1f
    val timeoutMillis = (1_000L * scale).toLong()
    withTimeoutOrNull(timeoutMillis) { snapshotFlow { ime.getBottom(density) }.first { it == 0 } }
    closed = true
  }
  return closed
}

/** Provided by the conversation, so an open reader stays while the reply behind it finishes, reloads or scrolls away. */
internal val LocalChatReaders = staticCompositionLocalOf<ChatReaders?> { null }

/** The conversation's readers, or one of its own for content shown outside a conversation. */
@Composable
internal fun rememberChatReaders(): ChatReaders = LocalChatReaders.current ?: remember { ChatReaders() }.also { it.Sheet() }
