package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.InsertDriveFile
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp

@Composable
internal fun ChatFileAttachment(
  content: ChatMessageContent,
  resolverReady: Boolean,
) {
  val name = content.fileName?.takeIf(String::isNotBlank) ?: nativeString("Attachment")
  val attachment = remember(content) { content.toAttachmentDescriptor() }
  val transfer = attachment?.let { rememberChatAttachmentTransfer(it.key) }
  Surface(
    shape = RoundedCornerShape(10.dp),
    color = ClawTheme.colors.surfaceRaised,
    border = BorderStroke(1.dp, ClawTheme.colors.border),
  ) {
    Column(Modifier.fillMaxWidth().padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
      Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Icon(Icons.AutoMirrored.Filled.InsertDriveFile, contentDescription = null, tint = ClawTheme.colors.textMuted, modifier = Modifier.size(20.dp))
        Text(name, modifier = Modifier.weight(1f), maxLines = 2, overflow = TextOverflow.Ellipsis, style = ClawTheme.type.body, color = ClawTheme.colors.text)
      }
      if (transfer == null) {
        Text(
          when {
            attachment == null -> nativeString("File unavailable. Ask for it to be sent again.")
            !resolverReady -> nativeString("Reconnect to open or share this file.")
            else -> nativeString("Download to open or share")
          },
          style = ClawTheme.type.caption,
          color = ClawTheme.colors.textMuted,
        )
      }
      if (attachment != null) ChatAttachmentActions(attachment = attachment, showOpen = true, enabled = resolverReady)
    }
  }
}
