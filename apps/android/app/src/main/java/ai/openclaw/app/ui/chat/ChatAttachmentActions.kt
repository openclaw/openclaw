package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.gateway.GatewayMediaKind
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.ExportedFile
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.shareExportedFiles
import ai.openclaw.app.ui.viewExportedFile
import ai.openclaw.app.ui.viewUri
import android.content.Context
import android.widget.Toast
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalAccessibilityManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.unit.dp
import androidx.core.net.toUri
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlin.math.roundToInt

private const val SAVED_NOTICE_MS = 6_000L

/** Transfer state in, actions out: what an attachment needs to offer Save, Share and Open. */
internal class ChatAttachmentExportUi(
  val online: () -> Boolean,
  val reconnect: () -> Unit,
  val transfer: (String) -> ChatAttachmentTransfer?,
  val save: (List<ChatAttachmentDescriptor>) -> Unit,
  val share: (List<ChatAttachmentDescriptor>) -> Unit,
  val open: (ChatAttachmentDescriptor) -> Unit,
  val read: suspend (ChatAttachmentDescriptor) -> StagedChatAttachment?,
  val openSaved: (ChatAttachmentTransfer.Saved) -> Unit,
  val cancel: (String) -> Unit,
)

/** Everything one message can share, so a failed batch is retried whole. */
internal val LocalMessageAttachments = staticCompositionLocalOf<List<ChatAttachmentDescriptor>> { emptyList() }

/** Null outside the full chat screen, where attachments stay view-only. */
internal val LocalChatAttachmentExport = staticCompositionLocalOf<ChatAttachmentExportUi?> { null }

@Composable
internal fun rememberChatAttachmentExportUi(
  exporter: ChatAttachmentExporter,
  online: Boolean,
  reconnect: () -> Unit,
): ChatAttachmentExportUi {
  val context = LocalContext.current
  val scope = rememberCoroutineScope()
  val transfers = exporter.transfers.collectAsState()
  val currentOnline = rememberUpdatedState(online)
  val currentReconnect = rememberUpdatedState(reconnect)
  return remember(exporter, context, scope) {
    ChatAttachmentExportUi(
      online = { currentOnline.value },
      reconnect = { currentReconnect.value() },
      transfer = { key -> exporter.transferFor(transfers.value, key) },
      save = exporter::save,
      share = { attachments ->
        scope.launch {
          val staged = exporter.stageAll(attachments, ChatAttachmentAction.Share)
          if (staged.isEmpty()) return@launch
          val title = attachments.singleOrNull()?.fileName ?: nativeString("Share attachments")
          runCatching { context.shareExportedFiles(staged.map { ExportedFile(it.file, it.mimeType) }, title) }
            .onFailure { exporter.failed(attachments.first().key, ChatAttachmentAction.Share, ChatAttachmentFailure.NoShareTarget) }
        }
      },
      open = { attachment ->
        scope.launch {
          val staged = exporter.stageAll(listOf(attachment), ChatAttachmentAction.Open).singleOrNull() ?: return@launch
          runCatching { context.viewExportedFile(ExportedFile(staged.file, staged.mimeType)) }
            .onFailure { exporter.failed(attachment.key, ChatAttachmentAction.Open, ChatAttachmentFailure.NoViewer) }
        }
      },
      read = { attachment -> exporter.stage(attachment, ChatAttachmentAction.Open) },
      openSaved = { saved -> openSavedAttachment(context, saved) },
      cancel = exporter::cancel,
    )
  }
}

private fun openSavedAttachment(
  context: Context,
  saved: ChatAttachmentTransfer.Saved,
) {
  runCatching { context.viewUri(saved.uri.toUri(), saved.mimeType, saved.displayName) }
    .onFailure { Toast.makeText(context, ChatAttachmentFailure.NoViewer.message(), Toast.LENGTH_SHORT).show() }
}

@Composable
internal fun rememberChatAttachmentTransfer(key: String): ChatAttachmentTransfer? {
  val ui = LocalChatAttachmentExport.current
  val transfer = remember(ui, key) { derivedStateOf { ui?.transfer?.invoke(key) } }
  return transfer.value
}

internal fun ChatAttachmentFailure.message(): String =
  when (this) {
    ChatAttachmentFailure.NotConnected -> {
      nativeString("Reconnect to download this file.")
    }

    ChatAttachmentFailure.Network -> {
      nativeString("Download failed. Check your connection and try again.")
    }

    ChatAttachmentFailure.AccessRevoked -> {
      nativeString("You no longer have access to this file.")
    }

    ChatAttachmentFailure.Unavailable -> {
      nativeString("File unavailable. Ask for it to be sent again.")
    }

    ChatAttachmentFailure.TooLarge -> {
      val limit = GatewayMediaKind.MAXIMUM_DOWNLOAD_BYTES / (1024L * 1024L)
      nativeString("Too large to download. The limit is \$limit MiB.", limit)
    }

    ChatAttachmentFailure.NoSpace -> {
      nativeString("Not enough storage space on this device.")
    }

    ChatAttachmentFailure.StorageUnavailable -> {
      nativeString("Could not save the file. Check device storage.")
    }

    ChatAttachmentFailure.NoViewer -> {
      nativeString("No app can open this file. Use Share to send it to another app.")
    }

    ChatAttachmentFailure.NoShareTarget -> {
      nativeString("Could not share this file.")
    }
  }

private fun ChatAttachmentFailure.retriable(): Boolean = this != ChatAttachmentFailure.NoViewer && this != ChatAttachmentFailure.NoShareTarget

/** One line under an attachment while it downloads, fails or has just been saved. Nothing the rest of the time. */
@Composable
internal fun ChatAttachmentStatus(attachment: ChatAttachmentDescriptor) {
  val ui = LocalChatAttachmentExport.current ?: return
  val transfer = rememberChatAttachmentTransfer(attachment.key)
  val saved = transfer as? ChatAttachmentTransfer.Saved
  // A save finished before this row appeared is not news.
  var noticed by remember(attachment.key) { mutableStateOf(saved) }
  val accessibility = LocalAccessibilityManager.current
  LaunchedEffect(saved) {
    if (saved == null || saved == noticed) return@LaunchedEffect
    delay(accessibility?.calculateRecommendedTimeoutMillis(SAVED_NOTICE_MS, containsText = true, containsControls = true) ?: SAVED_NOTICE_MS)
    noticed = saved
  }
  val modifier = Modifier.padding(top = 4.dp)
  when (transfer) {
    is ChatAttachmentTransfer.Active -> {
      ClawStatusStrip(transfer.label(), modifier, inline = true, actionLabel = nativeString("Cancel"), onAction = { ui.cancel(attachment.key) })
    }

    is ChatAttachmentTransfer.Failed -> {
      val batch = LocalMessageAttachments.current.takeIf { items -> transfer.shareKeys.isNotEmpty() && items.map { it.key } == transfer.shareKeys }
      ClawStatusStrip(
        text = transfer.failure.message(),
        modifier = modifier,
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_error_outline),
        inline = true,
        actionLabel = nativeString("Retry").takeIf { transfer.failure.retriable() && (transfer.shareKeys.isEmpty() || batch != null) },
        onAction = {
          when (transfer.action) {
            ChatAttachmentAction.Save -> ui.save(listOf(attachment))
            ChatAttachmentAction.Share -> ui.share(batch ?: listOf(attachment))
            ChatAttachmentAction.Open -> ui.open(attachment)
          }
        },
      )
    }

    is ChatAttachmentTransfer.Saved -> {
      if (transfer != noticed) {
        ClawStatusStrip(
          text = nativeString("Saved to Downloads"),
          modifier = modifier,
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_download_done),
          inline = true,
          actionLabel = nativeString("Open"),
          onAction = { ui.openSaved(transfer) },
        )
      }
    }

    ChatAttachmentTransfer.Staged, null -> {}
  }
}

private fun ChatAttachmentTransfer.Active.label(): String {
  val percent = fraction?.let { (it * 100).roundToInt() }
  val saving = action == ChatAttachmentAction.Save
  return when {
    percent == null -> if (saving) nativeString("Saving…") else nativeString("Downloading…")
    saving -> nativeString("Saving… \${percent}%", percent)
    else -> nativeString("Downloading… \${percent}%", percent)
  }
}
