package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.copyTextWithConfirmation
import ai.openclaw.app.ui.design.ClawEmptyState
import ai.openclaw.app.ui.design.ClawFooter
import ai.openclaw.app.ui.design.ClawLoadingState
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawReaderSheet
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawSheet
import ai.openclaw.app.ui.design.ClawSpinner
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import android.app.DownloadManager
import android.content.Context
import android.content.Intent
import android.text.format.Formatter
import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import java.util.Locale

private const val READABLE_TEXT_MAX_BYTES = 256L * 1024L
private val readableApplicationTypes = setOf("application/json", "application/xml")

private fun String.isReadableText() = startsWith("text/") || this in readableApplicationTypes

/** A received file: tap to read or open it, or save a copy to the device. */
@Composable
internal fun ChatFileAttachment(content: ChatMessageContent) {
  val context = LocalContext.current
  val export = LocalChatAttachmentExport.current
  val readers = rememberChatReaders()
  val attachment = remember(content) { content.toAttachmentDescriptor() }
  if (attachment == null || export == null) {
    ChatFileCard(content.fileName?.takeIf(String::isNotBlank) ?: nativeString("Attachment"), nativeString("File unavailable. Ask for it to be sent again.").takeIf { attachment == null })
    return
  }
  val name = attachment.fileName
  val detail = chatFileDetail(context, attachment, content.sizeBytes)
  val transfer = rememberChatAttachmentTransfer(attachment.key)
  Column {
    ChatFileCard(
      name = name,
      detail = detail,
      onOpen = { readers.openChatFile(export, attachment, detail, content.sizeBytes) },
    ) {
      when (transfer) {
        is ChatAttachmentTransfer.Active -> {
          Box(Modifier.size(ClawTheme.spacing.touchTarget), contentAlignment = Alignment.Center) { ClawSpinner(contentDescription = null) }
        }

        else -> {
          ChatFileDownloadButton(name, saved = transfer is ChatAttachmentTransfer.Saved) { readers.openDownload(export, attachment, detail) }
        }
      }
    }
    ChatAttachmentStatus(attachment)
  }
}

/** Text can be read in the sheet. Other types open from it in the app the device picks. */
internal fun ChatReaders.openChatFile(
  export: ChatAttachmentExportUi,
  attachment: ChatAttachmentDescriptor,
  detail: String,
  sizeBytes: Long?,
) {
  // The Gateway names the type of a source file the phone does not know.
  val text = attachment.mimeType.isReadableText() || (attachment.source is ChatExportSource.SessionFile && attachment.mimeType == CHAT_ATTACHMENT_FALLBACK_MIME_TYPE)
  val readable = text && (sizeBytes ?: 0L) <= READABLE_TEXT_MAX_BYTES
  open { onDismiss ->
    CompositionLocalProvider(LocalChatAttachmentExport provides export) { ChatDocumentReader(export, attachment, detail, readable, this, onDismiss) }
  }
}

private fun ChatReaders.openDownload(
  export: ChatAttachmentExportUi,
  attachment: ChatAttachmentDescriptor,
  detail: String,
) = open { onDismiss -> ChatDownloadSheet(export, attachment, detail, onDismiss) }

@Composable
private fun ChatFileCard(
  name: String,
  detail: String?,
  onOpen: (() -> Unit)? = null,
  trailing: @Composable () -> Unit = {},
) {
  val onHold = LocalChatHoldMessage.current
  Row(
    modifier =
      Modifier
        .widthIn(min = 232.dp, max = 320.dp)
        .width(IntrinsicSize.Max)
        .clip(RoundedCornerShape(14.dp))
        .background(ClawTheme.colors.surface),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    Row(
      modifier =
        Modifier
          .weight(1f)
          .clip(RoundedCornerShape(ClawTheme.radii.card))
          .then(
            if (onOpen == null) {
              Modifier
            } else {
              Modifier.combinedClickable(
                onClickLabel = nativeString("Open \${name}", name),
                role = Role.Button,
                onLongClickLabel = if (onHold == null) null else nativeString("Message actions"),
                onLongClick = onHold,
                onClick = onOpen,
              )
            },
          ).heightIn(min = 52.dp)
          .padding(start = 8.dp, top = 8.dp, end = 2.dp, bottom = 8.dp),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
      Box(
        Modifier.size(36.dp).background(ClawTheme.colors.text.copy(alpha = 0.06f), RoundedCornerShape(9.dp)),
        contentAlignment = Alignment.Center,
      ) {
        Icon(ImageVector.vectorResource(R.drawable.ic_symbol_description), contentDescription = null, modifier = Modifier.size(20.dp), tint = ClawTheme.colors.textMuted)
      }
      Column(verticalArrangement = Arrangement.spacedBy(1.dp)) {
        Text(name, style = ClawTheme.type.label.copy(lineHeight = 21.8.sp), color = ClawTheme.colors.text, maxLines = 2, overflow = TextOverflow.Ellipsis)
        detail?.let { Text(it, style = ClawTheme.type.captionSmall, color = ClawTheme.colors.textMuted) }
      }
    }
    trailing()
  }
}

@Composable
private fun ChatFileDownloadButton(
  name: String,
  saved: Boolean,
  onDownload: () -> Unit,
) {
  val context = LocalContext.current
  ClawPlainIconButton(
    icon = ImageVector.vectorResource(if (saved) R.drawable.ic_symbol_download_done else R.drawable.ic_symbol_download),
    contentDescription = if (saved) nativeString("\${name} in Downloads", name) else nativeString("Download \${name}", name),
    onClick = { if (saved) context.openDownloads() else onDownload() },
    iconSize = 20.dp,
    tint = ClawTheme.colors.textMuted,
  )
}

private fun Context.openDownloads() {
  runCatching { startActivity(Intent(DownloadManager.ACTION_VIEW_DOWNLOADS)) }
    .onFailure { Toast.makeText(this, nativeString("Saved to Downloads"), Toast.LENGTH_SHORT).show() }
}

@Composable
private fun ChatDownloadSheet(
  export: ChatAttachmentExportUi,
  attachment: ChatAttachmentDescriptor,
  detail: String,
  onDismiss: () -> Unit,
) {
  val online = export.online()
  ClawSheet(
    title = nativeString("Download file"),
    onDismissRequest = onDismiss,
    footer = {
      ClawTextButton(nativeString("Cancel"), onDismiss)
      if (online) {
        ClawPrimaryButton(nativeString("Save"), {
          export.save(listOf(attachment))
          onDismiss()
        })
      }
    },
  ) {
    Box(Modifier.padding(8.dp).background(ClawTheme.colors.surfacePressed, RoundedCornerShape(ClawTheme.radii.card))) {
      ClawRow(attachment.fileName, detail = detail, icon = ImageVector.vectorResource(R.drawable.ic_symbol_description))
    }
    if (online) {
      ClawRow(nativeString("Downloads"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_folder))
    } else {
      ClawStatusStrip(nativeString("Waiting for connection"), actionLabel = nativeString("Retry"), onAction = export.reconnect)
    }
  }
}

@Composable
private fun ChatDocumentReader(
  export: ChatAttachmentExportUi,
  attachment: ChatAttachmentDescriptor,
  detail: String,
  readable: Boolean,
  readers: ChatReaders,
  onDismiss: () -> Unit,
) {
  val context = LocalContext.current
  val markdown = attachment.mimeType == "text/markdown"
  var readsHere by remember(attachment) { mutableStateOf(readable) }
  var text by remember(attachment) { mutableStateOf<String?>(null) }
  var failed by remember(attachment) { mutableStateOf(false) }
  var attempt by remember(attachment) { mutableIntStateOf(0) }
  LaunchedEffect(attachment, attempt) {
    if (!readsHere || text != null) return@LaunchedEffect
    failed = false
    val staged = export.read(attachment)
    val file = staged?.file
    if (file != null && (!staged.mimeType.isReadableText() || file.length() > READABLE_TEXT_MAX_BYTES)) {
      readsHere = false
      return@LaunchedEffect
    }
    text = file?.let { withContext(Dispatchers.IO) { runCatching { it.readText() }.getOrNull() } }
    failed = text == null
  }
  ClawReaderSheet(
    title = attachment.fileName,
    onDismissRequest = onDismiss,
    actions = {
      text?.let { source ->
        ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_content_copy), nativeString("Copy text"), {
          context.copyTextWithConfirmation("OpenClaw file", source, nativeString("Copied"))
        })
      }
    },
    footer = {
      Column {
        if (!failed) Box(Modifier.padding(horizontal = 16.dp)) { ChatAttachmentStatus(attachment) }
        ClawFooter {
          ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_share), nativeString("Share \${name}", attachment.fileName), { export.share(listOf(attachment)) })
          if (rememberChatAttachmentTransfer(attachment.key) is ChatAttachmentTransfer.Saved) {
            ClawSecondaryButton(nativeString("Open Downloads"), { context.openDownloads() }, icon = ImageVector.vectorResource(R.drawable.ic_symbol_download_done))
          } else {
            ClawSecondaryButton(nativeString("Download"), { export.save(listOf(attachment)) }, icon = ImageVector.vectorResource(R.drawable.ic_symbol_download))
          }
          text?.takeIf { markdown }?.let { source ->
            ClawTextButton(nativeString("Open code"), { readers.open { close -> ChatCodeReader(source, "markdown", readers.quote, close, renders = false) } })
          }
        }
      }
    },
  ) {
    val source = text
    when {
      !readsHere -> {
        ClawEmptyState(
          title = attachment.fileName,
          body = detail,
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_description),
          action = { ClawPrimaryButton(nativeString("Open"), { export.open(attachment) }, icon = ImageVector.vectorResource(R.drawable.ic_symbol_open_in_new)) },
        )
      }

      source != null -> {
        val chunks = remember(source) { chatReadableTextChunks(source) }
        val textStyle = if (markdown) ClawTheme.type.mono.copy(fontWeight = FontWeight.Medium) else ClawTheme.type.body
        SelectionContainer(Modifier.weight(1f).fillMaxWidth()) {
          LazyColumn(
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(start = 16.dp, top = 8.dp, end = 16.dp, bottom = 16.dp),
          ) {
            itemsIndexed(chunks, key = { index, _ -> index }) { _, chunk ->
              Text(
                text = chunk,
                modifier = Modifier.fillMaxWidth(),
                style = textStyle,
                color = ClawTheme.colors.text,
              )
            }
          }
        }
      }

      failed -> {
        ClawEmptyState(
          title = (rememberChatAttachmentTransfer(attachment.key) as? ChatAttachmentTransfer.Failed)?.failure?.message() ?: nativeString("This file could not be read."),
          body = detail,
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_error_outline),
          status = ClawStatus.Danger,
          action = { ClawSecondaryButton(nativeString("Retry"), { attempt += 1 }) },
        )
      }

      else -> {
        ClawLoadingState(nativeString("Loading file"))
      }
    }
  }
}

internal fun chatFileDetail(
  context: Context,
  attachment: ChatAttachmentDescriptor,
  sizeBytes: Long?,
): String {
  val type =
    when (attachment.mimeType) {
      "text/plain" -> {
        nativeString("Text")
      }

      "text/markdown" -> {
        nativeString("Markdown")
      }

      else -> {
        attachment.fileName
          .substringAfterLast('.', "")
          .uppercase(Locale.ROOT)
          .ifEmpty { nativeString("File") }
      }
    }
  return listOfNotNull(type, sizeBytes?.takeIf { it > 0L }?.let { Formatter.formatShortFileSize(context, it) }).joinToString(" · ")
}
