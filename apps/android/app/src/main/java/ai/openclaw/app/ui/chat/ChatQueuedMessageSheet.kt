package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatOutboxAttachment
import ai.openclaw.app.chat.ChatOutboxItem
import ai.openclaw.app.chat.isOutboxPreviewImage
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawEmptyState
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawRowIcon
import ai.openclaw.app.ui.design.ClawSheet
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch

/** One waiting message. [message] turns null when it leaves the queue while the sheet is open. */
@Composable
internal fun ChatQueuedMessageSheet(
  message: ChatOutboxItem?,
  chatTitle: String,
  loadImagePreview: suspend (ChatOutboxAttachment) -> ByteArray?,
  onEdit: suspend (String) -> Boolean,
  onDiscard: suspend () -> Boolean,
  onDismiss: () -> Unit,
) {
  val scope = rememberCoroutineScope()
  val context = LocalContext.current
  val alreadyLeft = nativeString("This message has already left the queue.")
  val emptyMessage = nativeString("Enter a message")
  var editing by rememberSaveable { mutableStateOf(false) }
  var busy by remember { mutableStateOf(false) }
  // The words being edited survive the message leaving the queue underneath them.
  var draft by rememberSaveable(stateSaver = TextFieldValue.Saver) { mutableStateOf(TextFieldValue()) }

  fun settle(action: suspend () -> Boolean) {
    if (busy) return
    busy = true
    scope.launch {
      if (!action()) Toast.makeText(context, alreadyLeft, Toast.LENGTH_SHORT).show()
      onDismiss()
    }
  }

  if (editing) {
    ClawSheet(
      title = nativeString("Edit message"),
      onDismissRequest = onDismiss,
      footer = {
        ClawPrimaryButton(
          text = nativeString("Save"),
          enabled = !busy,
          onClick = {
            val text = draft.text.trim()
            if (text.isEmpty() && message?.attachments.isNullOrEmpty()) {
              Toast.makeText(context, emptyMessage, Toast.LENGTH_SHORT).show()
            } else {
              settle { onEdit(text) }
            }
          },
        )
      },
    ) {
      if (message != null && message.attachments.isNotEmpty()) ChatQueuedAttachmentRow(message, title = attachmentName(message), detail = null, loadImagePreview)
      ChatMessageEditField(draft, { draft = it }, nativeString("Queued message"))
    }
    return
  }
  if (message == null) {
    ClawSheet(title = nativeString("Queue"), onDismissRequest = onDismiss) {
      ClawEmptyState(
        title = nativeString("Message sent"),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_done),
        action = { ClawTextButton(nativeString("Close"), onDismiss) },
      )
    }
    return
  }
  ClawSheet(title = nativeString("Waiting to send"), onDismissRequest = onDismiss) {
    val text = message.authoredText
    if (message.attachments.isEmpty()) {
      ClawRow(title = text, detail = chatTitle, icon = ImageVector.vectorResource(R.drawable.ic_symbol_schedule), horizontalPadding = 16.dp)
    } else {
      ChatQueuedAttachmentRow(message, title = text.ifBlank { attachmentName(message) }, detail = attachmentName(message).takeUnless { text.isBlank() }, loadImagePreview)
    }
    ClawRow(
      title = nativeString("Edit"),
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_edit),
      horizontalPadding = 16.dp,
      onClick = {
        draft = TextFieldValue(text, TextRange(text.length))
        editing = true
      },
    )
    ClawRow(
      title = nativeString("Discard"),
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_delete),
      horizontalPadding = 16.dp,
      enabled = !busy,
      onClick = { settle(onDiscard) },
    )
  }
}

@Composable
private fun attachmentName(message: ChatOutboxItem): String =
  message.attachments
    .singleOrNull()
    ?.takeIf { it.durationMs == null }
    ?.fileName
    ?: message.attachmentLabel()

@Composable
private fun ChatQueuedAttachmentRow(
  message: ChatOutboxItem,
  title: String,
  detail: String?,
  loadImagePreview: suspend (ChatOutboxAttachment) -> ByteArray?,
) {
  val photo = message.attachments.firstOrNull { it.isOutboxPreviewImage() }
  ClawRow(
    title = title,
    detail = detail,
    horizontalPadding = 16.dp,
    leading = {
      if (photo == null) {
        ClawRowIcon(ImageVector.vectorResource(R.drawable.ic_symbol_attach_file))
      } else {
        ChatOutboxThumbnail(photo, loadImagePreview, Modifier.size(40.dp).clip(RoundedCornerShape(10.dp)).background(ClawTheme.colors.surfacePressed))
      }
    },
  )
}

/** Edits a message that is still on the phone, apart from the draft in the composer. */
@Composable
internal fun ChatMessageEditField(
  value: TextFieldValue,
  onValueChange: (TextFieldValue) -> Unit,
  label: String,
  modifier: Modifier = Modifier,
) {
  val focus = remember { FocusRequester() }
  LaunchedEffect(Unit) { focus.requestFocus() }
  BasicTextField(
    value = value,
    onValueChange = onValueChange,
    modifier =
      modifier
        .fillMaxWidth()
        .padding(horizontal = 16.dp)
        .focusRequester(focus)
        .semantics { contentDescription = label },
    textStyle = ClawTheme.type.body.copy(color = ClawTheme.colors.text),
    cursorBrush = SolidColor(ClawTheme.colors.accent),
    keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
    decorationBox = { field ->
      Box(
        Modifier
          .fillMaxWidth()
          .background(ClawTheme.colors.surfacePressed, RoundedCornerShape(ClawTheme.radii.card))
          .heightIn(min = 96.dp)
          .padding(horizontal = 16.dp, vertical = 12.dp),
      ) { field() }
    },
  )
}
