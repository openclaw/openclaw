package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.gateway.GatewayLoadedImage
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawSheet
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.unit.dp

/** The message a rewind starts from, and how many visible messages after it would go. */
internal data class ChatRewindTarget(
  val entryId: String,
  val text: String,
  val laterMessages: Int,
  val photo: ChatMessageContent? = null,
)

internal fun chatRewindTarget(
  messages: List<ChatMessage>,
  entryId: String,
): ChatRewindTarget? {
  val index = messages.indexOfLast { it.entryId == entryId }
  if (index < 0) return null
  val later =
    messages.drop(index + 1).count { message ->
      (message.role == "user" || message.role == "assistant") && message.content.any { it.toolActivity == null && (!it.text.isNullOrBlank() || it.type != "text") }
    }
  val message = messages[index]
  val text = message.content.mapNotNull { it.text?.takeIf(String::isNotBlank) }.joinToString("\n")
  val photo = message.content.firstOrNull { it.type == "image" || it.mimeType?.startsWith("image/") == true }
  return ChatRewindTarget(
    entryId = entryId,
    text = text.ifEmpty { message.content.firstNotNullOfOrNull { it.fileName ?: it.alt } ?: if (photo == null) "" else nativeString("Photo") },
    laterMessages = later,
    photo = photo,
  )
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ChatRewindSheet(
  target: ChatRewindTarget,
  replacesDraft: Boolean,
  loadImage: suspend (String) -> GatewayLoadedImage?,
  onRewind: () -> Unit,
  onDismiss: () -> Unit,
) {
  ClawSheet(
    title = nativeString("Rewind this chat?"),
    onDismissRequest = onDismiss,
    footer = {
      ClawTextButton(nativeString("Cancel"), onDismiss)
      ClawPrimaryButton(nativeString("Rewind"), onRewind)
    },
  ) {
    ChatMessageExcerpt(
      author = nativeString("You"),
      text = target.text,
      photo = target.photo?.let { photo -> { ChatExcerptPhoto(photo, loadImage) } },
    )
    ChatConfirmationText(
      if (target.laterMessages == 1) {
        nativeString("The reply after this message will be removed.")
      } else {
        nativeString("Messages after this point will be removed.")
      },
    )
    if (replacesDraft) ChatConfirmationText(nativeString("This message will replace what you have in the message field."))
  }
}

/** Clears the history of one chat. The chat, its workspace and its files stay. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ChatResetSheet(
  resetting: Boolean,
  failed: Boolean,
  onReset: () -> Unit,
  onDismiss: () -> Unit,
) {
  ClawSheet(
    title = nativeString("Reset chat?"),
    onDismissRequest = onDismiss,
    footer = {
      ClawTextButton(nativeString("Cancel"), onDismiss, enabled = !resetting)
      ClawPrimaryButton(nativeString("Reset"), onReset, enabled = !resetting, loading = resetting)
    },
  ) {
    ChatConfirmationText(nativeString("Start a new conversation without the current history."))
    if (failed) {
      ClawStatusStrip(
        text = nativeString("Couldn’t reset the chat"),
        modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_error),
        status = ClawStatus.Danger,
      )
    }
  }
}

@Composable
private fun ChatConfirmationText(text: String) {
  Text(text, Modifier.padding(horizontal = 16.dp, vertical = 8.dp), style = ClawTheme.type.body, color = ClawTheme.colors.text)
}
