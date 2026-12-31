package ai.openclaw.app.ui.chat

import ai.openclaw.app.gateway.GatewayMediaKind
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.ExportedFile
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.shareExportedFiles
import ai.openclaw.app.ui.viewExportedFile
import ai.openclaw.app.ui.viewUri
import android.content.Context
import android.widget.Toast
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Download
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.core.net.toUri
import kotlinx.coroutines.launch

/** Transfer state in, actions out: what an attachment row needs to offer Save, Share and Open. */
internal class ChatAttachmentExportUi(
  val transfer: (String) -> ChatAttachmentTransfer?,
  val save: (List<ChatAttachmentDescriptor>) -> Unit,
  val share: (List<ChatAttachmentDescriptor>) -> Unit,
  val open: (ChatAttachmentDescriptor) -> Unit,
  val openSaved: (ChatAttachmentTransfer.Saved) -> Unit,
  val cancel: (String) -> Unit,
  val dismiss: (String) -> Unit,
)

/** Null outside the full chat screen, where attachments stay view-only. */
internal val LocalChatAttachmentExport = staticCompositionLocalOf<ChatAttachmentExportUi?> { null }

@Composable
internal fun rememberChatAttachmentExportUi(exporter: ChatAttachmentExporter): ChatAttachmentExportUi {
  val context = LocalContext.current
  val scope = rememberCoroutineScope()
  val transfers = exporter.transfers.collectAsState()
  return remember(exporter, context, scope) {
    ChatAttachmentExportUi(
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
          val staged = exporter.stage(attachment, ChatAttachmentAction.Open) ?: return@launch
          runCatching { context.viewExportedFile(ExportedFile(staged.file, staged.mimeType)) }
            .onFailure { exporter.failed(attachment.key, ChatAttachmentAction.Open, ChatAttachmentFailure.NoViewer) }
        }
      },
      openSaved = { saved -> openSavedAttachment(context, saved) },
      cancel = exporter::cancel,
      dismiss = exporter::dismiss,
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

/**
 * Progress, outcome and actions for one attachment. [showButtons] false renders only a non-idle
 * status line, for attachments that already have their own tap target (images).
 */
@Composable
internal fun ChatAttachmentActions(
  attachment: ChatAttachmentDescriptor,
  modifier: Modifier = Modifier,
  showButtons: Boolean = true,
  showOpen: Boolean = false,
  enabled: Boolean = true,
) {
  val ui = LocalChatAttachmentExport.current ?: return
  val transfer = rememberChatAttachmentTransfer(attachment.key)
  val active = transfer as? ChatAttachmentTransfer.Active
  val saved = transfer as? ChatAttachmentTransfer.Saved
  val failed = transfer as? ChatAttachmentTransfer.Failed
  val status = chatAttachmentStatusText(transfer, showOpen)
  if (!showButtons && status == null) return
  val name = attachment.fileName
  val idle = enabled && active == null
  Column(modifier = modifier, verticalArrangement = Arrangement.spacedBy(2.dp)) {
    if (status != null || active != null) {
      Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(
          status.orEmpty(),
          modifier = Modifier.weight(1f),
          style = ClawTheme.type.caption,
          color = if (failed != null) ClawTheme.colors.danger else ClawTheme.colors.textMuted,
        )
        if (active != null) {
          val cancelDescription = nativeString("Cancel download of \${name}", name)
          TextButton(onClick = { ui.cancel(attachment.key) }, modifier = Modifier.semantics { contentDescription = cancelDescription }) {
            Text(nativeString("Cancel"))
          }
        }
      }
    }
    if (active != null) AttachmentProgressBar(active, name)
    if (showButtons) {
      FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        if (saved != null) {
          val openDescription = nativeString("Open \${name}", name)
          TextButton(onClick = { ui.openSaved(saved) }, modifier = Modifier.semantics { contentDescription = openDescription }) {
            Text(nativeString("Open"))
          }
        } else {
          if (showOpen) {
            val retry = failed?.takeIf { it.action == ChatAttachmentAction.Open && it.failure.retriable() }
            val description = if (retry != null) nativeString("Retry opening \${name}", name) else nativeString("Open \${name}", name)
            TextButton(onClick = { ui.open(attachment) }, enabled = idle, modifier = Modifier.semantics { contentDescription = description }) {
              Text(if (retry != null) nativeString("Retry") else nativeString("Open"))
            }
          }
          val retrySave = failed?.takeIf { it.action == ChatAttachmentAction.Save && it.failure.retriable() }
          val saveDescription = if (retrySave != null) nativeString("Retry saving \${name}", name) else nativeString("Save \${name} to device", name)
          TextButton(onClick = { ui.save(listOf(attachment)) }, enabled = idle, modifier = Modifier.semantics { contentDescription = saveDescription }) {
            Text(if (retrySave != null) nativeString("Retry") else nativeString("Save to device"))
          }
        }
        val retryShare = failed?.takeIf { it.action == ChatAttachmentAction.Share && it.failure.retriable() }
        val shareDescription = if (retryShare != null) nativeString("Retry sharing \${name}", name) else nativeString("Share \${name}", name)
        TextButton(onClick = { ui.share(listOf(attachment)) }, enabled = idle, modifier = Modifier.semantics { contentDescription = shareDescription }) {
          Text(if (retryShare != null) nativeString("Retry") else nativeString("Share"))
        }
      }
    }
  }
}

private fun chatAttachmentStatusText(
  transfer: ChatAttachmentTransfer?,
  showOpen: Boolean,
): String? =
  when (transfer) {
    is ChatAttachmentTransfer.Active -> {
      if (transfer.action == ChatAttachmentAction.Save) nativeString("Saving…") else nativeString("Downloading…")
    }

    is ChatAttachmentTransfer.Saved -> {
      val displayName = transfer.displayName
      nativeString("Saved to Downloads · \${displayName}", displayName)
    }

    is ChatAttachmentTransfer.Failed -> {
      transfer.failure.message()
    }

    ChatAttachmentTransfer.Staged -> {
      if (showOpen) nativeString("Downloaded · Ready to open or share") else null
    }

    null -> {
      null
    }
  }

@Composable
private fun AttachmentProgressBar(
  active: ChatAttachmentTransfer.Active,
  name: String,
) {
  val description = nativeString("Downloading \${name}", name)
  val modifier =
    Modifier
      .fillMaxWidth()
      .height(6.dp)
      .clip(RoundedCornerShape(999.dp))
      .semantics { contentDescription = description }
  val fraction = active.fraction
  if (fraction != null) {
    LinearProgressIndicator(
      progress = { fraction },
      modifier = modifier,
      color = ClawTheme.colors.accent,
      trackColor = ClawTheme.colors.borderStrong,
      strokeCap = StrokeCap.Butt,
      gapSize = 0.dp,
      drawStopIndicator = {},
    )
  } else {
    LinearProgressIndicator(
      modifier = modifier,
      color = ClawTheme.colors.accent,
      trackColor = ClawTheme.colors.borderStrong,
      strokeCap = StrokeCap.Butt,
      gapSize = 0.dp,
    )
  }
}

/** Save and Share for the full-screen image preview, with the same progress and outcome as the chat row. */
@Composable
internal fun ChatImageViewerActions(
  attachment: ChatAttachmentDescriptor,
  modifier: Modifier = Modifier,
) {
  val ui = LocalChatAttachmentExport.current ?: return
  val transfer = rememberChatAttachmentTransfer(attachment.key)
  val active = transfer as? ChatAttachmentTransfer.Active
  val saved = transfer as? ChatAttachmentTransfer.Saved
  val status = chatAttachmentStatusText(transfer, showOpen = false)
  Column(modifier = modifier, verticalArrangement = Arrangement.spacedBy(4.dp)) {
    Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
      ViewerActionButton(Icons.Outlined.Download, nativeString("Save to device"), active == null) { ui.save(listOf(attachment)) }
      ViewerActionButton(Icons.Outlined.Share, nativeString("Share"), active == null) { ui.share(listOf(attachment)) }
    }
    if (status != null) {
      Surface(shape = RoundedCornerShape(ClawTheme.radii.control), color = Color.Black.copy(alpha = 0.6f), contentColor = Color.White) {
        Row(
          modifier = Modifier.padding(start = 12.dp),
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
          Text(status, style = ClawTheme.type.caption)
          when {
            active != null -> TextButton(onClick = { ui.cancel(attachment.key) }) { Text(nativeString("Cancel"), color = Color.White) }
            saved != null -> TextButton(onClick = { ui.openSaved(saved) }) { Text(nativeString("Open"), color = Color.White) }
          }
        }
      }
    }
  }
}

@Composable
private fun ViewerActionButton(
  icon: ImageVector,
  label: String,
  enabled: Boolean,
  onClick: () -> Unit,
) {
  Surface(
    onClick = onClick,
    enabled = enabled,
    modifier = Modifier.size(ClawTheme.spacing.touchTarget).semantics { contentDescription = label },
    shape = CircleShape,
    color = Color.White.copy(alpha = 0.16f),
    contentColor = Color.White.copy(alpha = if (enabled) 1f else 0.5f),
  ) {
    Box(contentAlignment = Alignment.Center) { Icon(icon, contentDescription = null, modifier = Modifier.size(18.dp)) }
  }
}
