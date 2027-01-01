package ai.openclaw.app.ui.chat

import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.AppDropdownMenu
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.absoluteOffset
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.AbsoluteAlignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.unit.round

/** Long-press message actions shared by the full Chat tab and compact chat sheet. */
@Composable
internal fun ChatMessageActionHost(
  text: String,
  onReply: (String) -> Unit,
  modifier: Modifier = Modifier,
  showSessionActions: Boolean = false,
  onRewind: (() -> Unit)? = null,
  onFork: (() -> Unit)? = null,
  enabled: Boolean = true,
  listenActive: Boolean = false,
  onToggleListen: (() -> Unit)? = null,
  onAddReaction: (() -> Unit)? = null,
  content: @Composable () -> Unit,
) {
  if (!enabled || (text.isBlank() && !showSessionActions && onAddReaction == null)) {
    Box(modifier = modifier) { content() }
    return
  }

  val context = LocalContext.current
  val keyboard = LocalSoftwareKeyboardController.current
  var menuExpanded by remember { mutableStateOf(false) }
  var selectText by remember { mutableStateOf(false) }
  var pressedAt by remember { mutableStateOf(Offset.Zero) }

  Box(
    modifier =
      modifier
        .pointerInput(Unit) {
          awaitEachGesture {
            pressedAt = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial).position
          }
        }.combinedClickable(
          onClick = { keyboard?.hide() },
          onLongClick = { menuExpanded = true },
          onLongClickLabel = nativeString("Message actions"),
        ),
  ) {
    content()
    Box(modifier = Modifier.align(AbsoluteAlignment.TopLeft).absoluteOffset { pressedAt.round() }) {
      AppDropdownMenu(
        expanded = menuExpanded,
        onDismissRequest = { menuExpanded = false },
      ) {
        onAddReaction?.let { addReaction ->
          MessageActionItem(label = nativeString("Add reaction")) {
            menuExpanded = false
            addReaction()
          }
        }
        if (text.isNotBlank()) {
          onToggleListen?.let { toggleListen ->
            MessageActionItem(label = if (listenActive) nativeString("Stop") else nativeString("Listen")) {
              toggleListen()
              menuExpanded = false
            }
          }
          MessageActionItem(label = nativeString("Copy")) {
            copyChatText(context, text)
            menuExpanded = false
          }
          MessageActionItem(label = nativeString("Select text")) {
            menuExpanded = false
            selectText = true
          }
          MessageActionItem(label = nativeString("Share")) {
            shareChatMessage(context, text)
            menuExpanded = false
          }
          MessageActionItem(label = nativeString("Reply")) {
            onReply(quoteChatMessage(text))
            menuExpanded = false
          }
        }
        if (showSessionActions) {
          onRewind?.let { rewind ->
            MessageActionItem(label = nativeString("Rewind to here")) {
              rewind()
              menuExpanded = false
            }
          }
          onFork?.let { fork ->
            MessageActionItem(label = nativeString("Fork from here")) {
              fork()
              menuExpanded = false
            }
          }
        }
      }
    }
  }

  if (selectText) {
    ChatTextReaderDialog(
      text = text,
      title = nativeString("Select text"),
      dismissLabel = nativeString("Done"),
      onDismiss = { selectText = false },
    )
  }
}

@Composable
private fun MessageActionItem(
  label: String,
  onClick: () -> Unit,
) {
  DropdownMenuItem(text = { Text(label) }, onClick = onClick)
}
