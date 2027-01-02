package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatDeliveryCheck
import ai.openclaw.app.chat.ChatOutboxAttachment
import ai.openclaw.app.chat.ChatOutboxItem
import ai.openclaw.app.chat.ChatOutboxStatus
import ai.openclaw.app.chat.OUTBOX_BRANCH_CHANGED_ERROR
import ai.openclaw.app.chat.OUTBOX_EXPIRED_ERROR
import ai.openclaw.app.chat.OUTBOX_OWNER_CHANGED_ERROR
import ai.openclaw.app.chat.OUTBOX_TOO_LARGE_ERROR
import ai.openclaw.app.chat.chatOutboxDisplayError
import ai.openclaw.app.chat.isOutboxPreviewImage
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawSheet
import ai.openclaw.app.ui.design.ClawSpinner
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch

internal const val CHAT_PENDING_MEDIA_ALPHA = 0.52f

private enum class FailedMessagePage { Actions, Edit, Discard }

/** A message that did not reach the conversation, with its own way back apart from the draft being written. */
@Composable
internal fun ChatFailedMessage(
  item: ChatOutboxItem,
  loadImagePreview: suspend (ChatOutboxAttachment) -> ByteArray?,
  reference: (@Composable () -> Unit)? = null,
  onRetry: (text: String?) -> Unit,
  onDiscard: () -> Unit,
  onOpenDelivery: () -> Unit,
) {
  var sheetOpen by rememberSaveable(item.id) { mutableStateOf(false) }
  val open = { if (item.deliveryUncertain) onOpenDelivery() else sheetOpen = true }
  val photos = item.attachments.filter { it.isOutboxPreviewImage() }
  val album = photos.size > 1
  val canOpen = !item.status.isPending
  ChatBubbleContainer(
    user = true,
    speaker = nativeString("You"),
    separateContent = true,
    messageActions = { modifier, body ->
      Box(if (canOpen) modifier.combinedClickable(onClickLabel = null, onClick = {}, onLongClickLabel = nativeString("Message actions"), onLongClick = open) else modifier) { body() }
    },
  ) {
    if (photos.isNotEmpty()) {
      FlowRow(
        modifier = Modifier.alpha(if (album) CHAT_PENDING_MEDIA_ALPHA else 1f),
        horizontalArrangement = Arrangement.spacedBy(4.dp, Alignment.End),
        verticalArrangement = Arrangement.spacedBy(4.dp),
        maxItemsInEachRow = 2,
      ) {
        photos.forEach { photo ->
          val shape = RoundedCornerShape(if (album) 16.dp else 18.dp)
          ChatOutboxThumbnail(photo, loadImagePreview, (if (album) Modifier.size(128.dp) else Modifier.size(148.dp, 92.5.dp)).clip(shape).background(ClawTheme.colors.surface))
        }
      }
    }
    val text = item.authoredText
    val files = item.attachments - photos.toSet()
    if (reference != null || text.isNotBlank() || files.isNotEmpty()) {
      ChatMessageTextSurface(user = true) {
        reference?.invoke()
        files.forEach { Text(it.fileName.takeIf { _ -> files.size == 1 && it.durationMs == null } ?: item.attachmentLabel(), style = ClawTheme.type.caption, color = ClawTheme.colors.selectedTextMuted) }
        if (text.isNotBlank()) ChatMarkdown(text = text, textColor = ClawTheme.colors.selectedText)
      }
    }
    when {
      item.status == ChatOutboxStatus.Sending -> ChatSendingLabel()
      item.status.isPending -> ChatDeliveryLabel(nativeString("Waiting for confirmation"))
      item.deliveryUncertain -> ChatDeliveryAction(R.drawable.ic_symbol_help_outline, nativeString("Delivery unconfirmed"), ClawTheme.colors.textMuted, onClick = open)
      album -> ChatUploadFailure(stopped = item.status == ChatOutboxStatus.Stopped, canRetry = item.canRetry, onRetry = { onRetry(null) }, onOpen = open)
      else -> ChatDeliveryAction(R.drawable.ic_symbol_error_outline, nativeString("Not sent"), ClawTheme.colors.danger, FontWeight.Bold, open)
    }
  }
  if (sheetOpen && canOpen) {
    ChatFailedMessageSheet(item, photos.firstOrNull(), loadImagePreview, onRetry, onDiscard, onDismiss = { sheetOpen = false })
  }
}

/** Progress under photos on their way out. [onStop] is present only while nothing has reached the Gateway. */
@Composable
internal fun ChatUploadProgress(
  photoCount: Int,
  onStop: (() -> Unit)?,
) {
  val label = if (photoCount > 1) nativeString("Uploading photos") else nativeString("Uploading photo")
  ChatUploadRow(label, leading = { ClawSpinner(contentDescription = null, color = ClawTheme.colors.textMuted) }) {
    onStop?.let { ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_close), nativeString("Stop upload"), it) }
  }
}

@Composable
private fun ChatUploadFailure(
  stopped: Boolean,
  canRetry: Boolean,
  onRetry: () -> Unit,
  onOpen: () -> Unit,
) {
  val icon = if (stopped) R.drawable.ic_symbol_pause_circle_outline else R.drawable.ic_symbol_cloud_off
  ChatUploadRow(
    text = if (stopped) nativeString("Upload stopped") else nativeString("Couldn’t upload photos"),
    modifier = Modifier.clickable(role = Role.Button, onClick = onOpen),
    leading = { Icon(ImageVector.vectorResource(icon), contentDescription = null, Modifier.size(20.dp), tint = ClawTheme.colors.textMuted) },
  ) {
    if (canRetry) ClawTextButton(nativeString("Retry"), onRetry)
  }
}

@Composable
private fun ChatUploadRow(
  text: String,
  modifier: Modifier = Modifier,
  leading: @Composable () -> Unit,
  action: @Composable () -> Unit,
) {
  Row(
    modifier = modifier.heightIn(min = ClawTheme.spacing.touchTarget).semantics { liveRegion = LiveRegionMode.Polite },
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(6.dp),
  ) {
    leading()
    Text(text, style = ClawTheme.type.label.copy(fontWeight = FontWeight.Medium), color = ClawTheme.colors.textMuted)
    action()
  }
}

@Composable
private fun ChatDeliveryAction(
  icon: Int,
  text: String,
  color: Color,
  weight: FontWeight = FontWeight.Medium,
  onClick: () -> Unit,
) {
  Row(
    modifier =
      Modifier
        .clip(RoundedCornerShape(ClawTheme.radii.button))
        .clickable(role = Role.Button, onClick = onClick)
        .heightIn(min = ClawTheme.spacing.touchTarget),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(6.dp),
  ) {
    Icon(ImageVector.vectorResource(icon), contentDescription = null, Modifier.size(18.dp), tint = color)
    Text(text, style = ClawTheme.type.label.copy(fontWeight = weight), color = color)
  }
}

@Composable
private fun ChatFailedMessageSheet(
  item: ChatOutboxItem,
  photo: ChatOutboxAttachment?,
  loadImagePreview: suspend (ChatOutboxAttachment) -> ByteArray?,
  onRetry: (text: String?) -> Unit,
  onDiscard: () -> Unit,
  onDismiss: () -> Unit,
) {
  val context = LocalContext.current
  val emptyMessage = nativeString("Enter a message")
  var page by rememberSaveable { mutableStateOf(FailedMessagePage.Actions) }
  var draft by rememberSaveable(stateSaver = TextFieldValue.Saver) { mutableStateOf(TextFieldValue()) }
  val back = { page = FailedMessagePage.Actions }
  when (page) {
    FailedMessagePage.Actions -> {
      ClawSheet(title = nativeString("Not sent"), onDismissRequest = onDismiss) {
        ChatFailedMessageExcerpt(item, photo, loadImagePreview)
        if (item.canRetry) {
          ClawRow(
            title = nativeString("Retry"),
            icon = ImageVector.vectorResource(R.drawable.ic_symbol_refresh),
            horizontalPadding = 16.dp,
            onClick = {
              onDismiss()
              onRetry(null)
            },
          )
          ClawRow(
            title = nativeString("Edit message"),
            icon = ImageVector.vectorResource(R.drawable.ic_symbol_edit),
            horizontalPadding = 16.dp,
            onClick = {
              draft = TextFieldValue(item.authoredText, TextRange(item.authoredText.length))
              page = FailedMessagePage.Edit
            },
          )
          HorizontalDivider(Modifier.padding(horizontal = 12.dp, vertical = 10.dp), color = ClawTheme.colors.border)
        }
        ClawRow(
          title = nativeString("Discard"),
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_delete),
          horizontalPadding = 16.dp,
          onClick = { page = FailedMessagePage.Discard },
        )
      }
    }

    FailedMessagePage.Edit -> {
      ClawSheet(
        title = nativeString("Edit message"),
        onDismissRequest = onDismiss,
        footer = {
          ClawTextButton(nativeString("Cancel"), back)
          ClawPrimaryButton(
            text = nativeString("Send"),
            onClick = {
              val text = draft.text.trim()
              if (text.isEmpty() && item.attachments.isEmpty()) {
                Toast.makeText(context, emptyMessage, Toast.LENGTH_SHORT).show()
              } else {
                onDismiss()
                onRetry(text)
              }
            },
          )
        },
      ) {
        ChatMessageEditField(draft, { draft = it }, nativeString("Unsent message"))
      }
    }

    FailedMessagePage.Discard -> {
      ClawSheet(
        title = nativeString("Discard message?"),
        onDismissRequest = onDismiss,
        footer = {
          ClawTextButton(nativeString("Cancel"), back)
          ClawPrimaryButton(
            text = nativeString("Discard"),
            onClick = {
              onDismiss()
              onDiscard()
            },
          )
        },
      ) {
        ChatFailedMessageExcerpt(item, photo, loadImagePreview)
      }
    }
  }
}

@Composable
private fun ChatFailedMessageExcerpt(
  item: ChatOutboxItem,
  photo: ChatOutboxAttachment?,
  loadImagePreview: suspend (ChatOutboxAttachment) -> ByteArray?,
) {
  Row(
    modifier = Modifier.fillMaxWidth().padding(start = 16.dp, top = 8.dp, end = 16.dp, bottom = 14.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(12.dp),
  ) {
    photo?.let { ChatOutboxThumbnail(it, loadImagePreview, Modifier.size(36.dp).clip(RoundedCornerShape(9.dp)).background(ClawTheme.colors.surface)) }
    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
      Text(nativeString("You"), style = ClawTheme.type.label.copy(fontWeight = FontWeight.Bold), color = ClawTheme.colors.textMuted)
      Text(
        text = item.authoredText.ifBlank { item.attachmentLabel() },
        style = ClawTheme.type.label.copy(fontWeight = FontWeight.Medium),
        color = ClawTheme.colors.textMuted,
        maxLines = 2,
        overflow = TextOverflow.Ellipsis,
      )
      failureReason(item)?.let { Text(it, style = ClawTheme.type.caption, color = ClawTheme.colors.danger) }
    }
  }
}

/** The reason is worth a line only when it tells the person something they can act on. */
@Composable
private fun failureReason(item: ChatOutboxItem): String? =
  when (val error = chatOutboxDisplayError(item.lastError)?.trim()) {
    null, "" -> null
    OUTBOX_TOO_LARGE_ERROR -> nativeString("Too large to send. Discard it and send a smaller file.")
    OUTBOX_EXPIRED_ERROR -> nativeString("It waited too long to be sent.")
    OUTBOX_OWNER_CHANGED_ERROR -> nativeString("This chat changed agents before it was sent.")
    OUTBOX_BRANCH_CHANGED_ERROR -> nativeString("Session branch changed; review and retry this message.")
    else -> error
  }

/** Checks a message that may have arrived. [item] is what the person sent, kept after proof retires it. */
@Composable
internal fun ChatDeliverySheet(
  item: ChatOutboxItem,
  onCheck: suspend () -> ChatDeliveryCheck,
  onRetry: () -> Unit,
  onDiscard: () -> Unit,
  onDismiss: () -> Unit,
) {
  val scope = rememberCoroutineScope()
  var checking by remember { mutableStateOf(false) }
  var result by remember { mutableStateOf<ChatDeliveryCheck?>(null) }
  ClawSheet(
    title = nativeString("Delivery"),
    onDismissRequest = onDismiss,
    footer = {
      if (result == ChatDeliveryCheck.Delivered) {
        ClawPrimaryButton(nativeString("Done"), onDismiss)
        return@ClawSheet
      }
      ClawSecondaryButton(
        text = nativeString("Check delivery"),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_refresh),
        loading = checking,
        enabled = !checking,
        onClick = {
          checking = true
          scope.launch {
            result = onCheck()
            checking = false
          }
        },
      )
    },
  ) {
    ClawRow(
      title = item.authoredText.ifBlank { item.attachmentLabel() },
      detail =
        when (result) {
          ChatDeliveryCheck.Delivered -> nativeString("Delivered")
          ChatDeliveryCheck.NotFound -> nativeString("Not in this chat yet. It may still arrive.")
          ChatDeliveryCheck.Unavailable -> nativeString("Couldn’t reach the Gateway. Try again.")
          null -> nativeString("Waiting for confirmation")
        },
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_chat_bubble_outline),
      horizontalPadding = 16.dp,
    )
    // The Gateway recognizes the original request, so sending it again cannot create a second message.
    if (result == ChatDeliveryCheck.NotFound) {
      ClawRow(
        title = nativeString("Retry"),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_refresh),
        horizontalPadding = 16.dp,
        onClick = {
          onDismiss()
          onRetry()
        },
      )
      ClawRow(
        title = nativeString("Discard"),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_delete),
        horizontalPadding = 16.dp,
        onClick = {
          onDismiss()
          onDiscard()
        },
      )
    }
  }
}
