package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.chat.ChatPluginInstallReceipt
import ai.openclaw.app.chat.ChatPluginResult
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.pluginIcon
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.unit.dp

/** Suggestions share one panel; receipts stay separate rows. Both keep the order of the reply. */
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

/** Reports one recorded installation and opens that plugin. It never offers to install again. */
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

/** Results recorded in the answer's own turn, held for its last visible text so they follow the reply. */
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
  val plugin =
    access
      ?.plugins
      ?.inventory
      ?.plugins
      ?.firstOrNull { it.id == pluginId }
  Column(
    modifier =
      Modifier
        .fillMaxWidth()
        .padding(start = CHAT_MESSAGE_TEXT_INSET_DP.dp, top = 6.dp, end = CHAT_MESSAGE_TEXT_INSET_DP.dp)
        .background(ClawTheme.colors.surface, RoundedCornerShape(20.dp))
        .padding(16.dp),
  ) {
    ClawRow(
      title = nativeString("\$plugin plugin", plugin?.name ?: pluginId),
      icon = pluginIcon(plugin?.category),
      emphasized = true,
      spacing = 12.dp,
    )
    results.forEach { result ->
      ClawRow(title = result.summary, icon = ImageVector.vectorResource(R.drawable.ic_symbol_description), spacing = 12.dp)
    }
  }
}
