package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.takeUtf8Bytes
import ai.openclaw.app.ui.design.ClawLoadingState
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSectionLabel
import ai.openclaw.app.ui.design.ClawSheet
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTheme
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.IOException
import java.time.Instant

private const val PREVIEW_MESSAGES = 50
private const val FILE_STEM_MAX_BYTES = 200

internal data class ChatExportEntry(
  val author: String,
  val fromYou: Boolean,
  val text: String,
  val timestampMs: Long?,
  val attachments: List<String>,
)

/** What a reader sees in the chat: no tool calls, notices or hidden text. */
internal fun chatExportEntries(
  messages: List<ChatMessage>,
  agentName: String,
  you: String,
): List<ChatExportEntry> =
  messages.mapNotNull { source ->
    val message = source.retiringPrivateCommandDisplay()
    if (message.isSyntheticDisplay || (message.role != "user" && message.role != "assistant")) return@mapNotNull null
    val content = message.content.filter { it.toolActivity == null }
    val text = chatMessagePlainText(content).trimEnd()
    val attachments = content.filter { it.type != "text" }.mapNotNull { part -> (part.fileName ?: part.alt)?.trim()?.takeIf(String::isNotEmpty) }
    if (text.isEmpty() && attachments.isEmpty()) return@mapNotNull null
    val fromYou = message.role == "user"
    ChatExportEntry(message.sender?.name?.takeIf(String::isNotBlank) ?: if (fromYou) you else agentName, fromYou, text, message.timestampMs, attachments)
  }

internal fun chatExportMarkdown(
  title: String,
  entries: List<ChatExportEntry>,
): String =
  buildString {
    append("# ").append(title.replace('\n', ' ')).append('\n')
    entries.forEach { entry ->
      append("\n### ").append(entry.author)
      entry.timestampMs?.let { append(" — ").append(Instant.ofEpochMilli(it).epochSecond.let(Instant::ofEpochSecond)) }
      if (entry.text.isNotEmpty()) append("\n\n").append(entry.text)
      entry.attachments.forEach { append("\n\n_[attachment: ").append(it).append("]_") }
      append('\n')
    }
  }

internal fun chatExportFileName(title: String): String {
  val stem = title.map { if (it in "/\\:*?\"<>|" || it.isISOControl()) '-' else it }.joinToString("").trim(' ', '.', '-')
  return stem.takeUtf8Bytes(FILE_STEM_MAX_BYTES).ifEmpty { "chat" } + ".md"
}

/** Saves a private copy of the messages on screen. It does not share the chat. */
@Composable
internal fun ChatExportSheet(
  title: String,
  agentName: String,
  messages: List<ChatMessage>,
  hasOlderMessages: Boolean,
  onDismiss: () -> Unit,
) {
  // The copy is what the sheet showed, even if the chat changes while the file picker is open.
  val snapshot = remember { messages }
  val you = nativeString("You")
  val entries by produceState<List<ChatExportEntry>?>(null, snapshot) { value = withContext(Dispatchers.Default) { chatExportEntries(snapshot, agentName, you) } }
  val name = remember(title) { chatExportFileName(title) }
  val context = LocalContext.current.applicationContext
  val scope = rememberCoroutineScope()
  var saving by remember { mutableStateOf(false) }
  var failed by remember { mutableStateOf(false) }
  val picker =
    rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("text/markdown")) { uri ->
      val content = entries
      if (uri == null || content == null || saving) return@rememberLauncherForActivityResult
      saving = true
      scope.launch {
        failed =
          try {
            withContext(Dispatchers.IO) {
              val output = context.contentResolver.openOutputStream(uri, "wt") ?: throw IOException("No output stream")
              output.bufferedWriter().use { it.write(chatExportMarkdown(title, content)) }
            }
            false
          } catch (cancelled: CancellationException) {
            throw cancelled
          } catch (_: Exception) {
            true
          }
        saving = false
        if (!failed) onDismiss()
      }
    }
  ClawSheet(
    title = nativeString("Export chat"),
    onDismissRequest = onDismiss,
    footer = {
      ClawPrimaryButton(
        nativeString("Save a copy"),
        onClick = {
          failed = false
          runCatching { picker.launch(name) }.onFailure { failed = true }
        },
        enabled = !entries.isNullOrEmpty() && !saving,
        loading = saving,
      )
    },
  ) {
    ClawRow(
      title = name,
      detail = if (hasOlderMessages) nativeString("Loaded messages only · Markdown") else nativeString("Conversation · Markdown"),
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_description),
      horizontalPadding = 16.dp,
    )
    if (failed) {
      ClawStatusStrip(
        nativeString("Couldn’t save the copy"),
        Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_error),
        status = ClawStatus.Danger,
      )
    }
    ClawSectionLabel(nativeString("Preview"), Modifier.padding(start = 12.dp, top = 20.dp, end = 12.dp, bottom = 6.dp))
    val shown = entries
    if (shown == null) {
      ClawLoadingState(nativeString("Loading preview"))
    } else {
      Column(Modifier.padding(horizontal = 16.dp, vertical = 8.dp)) {
        shown.take(PREVIEW_MESSAGES).forEach { entry ->
          Text(entry.author, style = ClawTheme.type.body.copy(fontWeight = FontWeight.Bold), color = ClawTheme.colors.text)
          if (entry.text.isNotEmpty()) Text(entry.text, style = ClawTheme.type.body, color = ClawTheme.colors.text)
          entry.attachments.forEach { Text(it, style = ClawTheme.type.body, color = ClawTheme.colors.textMuted) }
        }
        if (shown.size > PREVIEW_MESSAGES) {
          Text(nativeString("\${count} more messages in the copy", shown.size - PREVIEW_MESSAGES), style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
        }
      }
    }
  }
}
