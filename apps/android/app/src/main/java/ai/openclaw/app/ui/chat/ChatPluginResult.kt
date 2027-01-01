package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.chat.ChatPluginInstallReceipt
import ai.openclaw.app.chat.ChatPluginResult
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.SettingsSwitchRow
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSheet
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.pluginIcon
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.unit.dp

@Composable
internal fun ChatPluginParts(parts: List<ChatMessageContent>) {
  val suggestions = parts.mapNotNull { it.pluginRecommendation }
  if (suggestions.isNotEmpty()) PluginRecommendations(suggestions)
  // A retried setup records the same plugin again. Only its latest outcome is current.
  parts
    .mapNotNull { it.pluginInstall }
    .associateBy { it.pluginId }
    .values
    .forEach { ChatPluginInstallRow(it) }
}

@Composable
private fun ChatPluginInstallRow(receipt: ChatPluginInstallReceipt) {
  val access = LocalChatPluginAccess.current
  ClawRow(
    title = if (receipt.installed) nativeString("\$plugin installed", receipt.name) else nativeString("Couldn’t install \$plugin", receipt.name),
    detail = if (receipt.installed) access?.gatewayName else receipt.error ?: access?.gatewayName,
    icon = ImageVector.vectorResource(if (receipt.installed) R.drawable.ic_symbol_check_circle else R.drawable.ic_symbol_error),
    modifier = Modifier.padding(horizontal = CHAT_MESSAGE_TEXT_INSET_DP.dp),
    onClick = access?.let { { it.open(ChatPluginTarget(catalogId = null, pluginId = receipt.pluginId, name = receipt.name)) } },
  )
}

internal fun chatPluginResults(
  messages: List<ChatMessage>,
  answer: ChatMessage,
): List<ChatPluginResult> {
  if (!answer.isVisibleAnswer()) return emptyList()
  val answerIndex = messages.indexOfFirst { it === answer }
  if (answerIndex < 0) return emptyList()
  val later = messages.drop(answerIndex + 1).takeWhile { it.role != "user" }
  if (later.any { it.isVisibleAnswer() }) return emptyList()
  return messages
    .take(answerIndex)
    .takeLastWhile { it.role != "user" }
    .filter { it.runId == null || answer.runId == null || it.runId == answer.runId }
    .flatMap { it.content }
    .mapNotNull { part -> part.toolActivity?.let { tool -> tool.pluginResult?.let { tool.toolCallId to it } } }
    .toMap()
    .values
    .toList()
}

private fun ChatMessage.isVisibleAnswer(): Boolean = role == "assistant" && phase != "commentary" && content.any { it.type == "text" && !it.text.isNullOrBlank() }

/** The web draws these views. Here the recorded summary stands in. */
@Composable
internal fun ChatPluginResults(results: List<ChatPluginResult>) {
  results.groupBy { it.pluginId }.forEach { (pluginId, group) -> ChatPluginResultPanel(pluginId, group) }
}

@Composable
private fun ChatPluginResultPanel(
  pluginId: String,
  results: List<ChatPluginResult>,
) {
  val access = LocalChatPluginAccess.current
  LaunchedEffect(access == null) { access?.requestInventory?.invoke() }
  val plugin =
    access
      ?.plugins
      ?.inventory
      ?.plugins
      ?.firstOrNull { it.id == pluginId }
  val name = plugin?.name ?: pluginId
  val title = nativeString("\$plugin plugin", name)
  val hidden = access?.resultsHidden(pluginId) == true
  var showDisplay by rememberSaveable(pluginId) { mutableStateOf(false) }
  Column(
    modifier =
      Modifier
        .fillMaxWidth()
        .padding(start = CHAT_MESSAGE_TEXT_INSET_DP.dp, top = 6.dp, end = CHAT_MESSAGE_TEXT_INSET_DP.dp)
        .background(ClawTheme.colors.surface, RoundedCornerShape(20.dp))
        .padding(16.dp),
  ) {
    ClawRow(
      title = title,
      icon = pluginIcon(plugin?.category),
      emphasized = true,
      spacing = 12.dp,
      trailing = access?.let { { ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_settings), nativeString("\$plugin plugin settings", name), onClick = { showDisplay = true }, iconSize = 20.dp) } },
    )
    if (hidden) {
      ClawRow(title = nativeString("\$plugin is off in this chat", name), icon = ImageVector.vectorResource(R.drawable.ic_symbol_visibility_off), spacing = 12.dp)
    } else {
      results.forEach { result ->
        ClawRow(title = result.summary, icon = ImageVector.vectorResource(R.drawable.ic_symbol_description), spacing = 12.dp)
      }
    }
  }
  if (showDisplay && access != null) {
    ClawSheet(title = title, onDismissRequest = { showDisplay = false }) {
      SettingsSwitchRow(
        title = name,
        detail = nativeString("Show results in this chat"),
        icon = pluginIcon(plugin?.category),
        checked = !hidden,
        onCheckedChange = { access.setResultsHidden(pluginId, !it) },
      )
    }
  }
}
