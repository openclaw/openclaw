package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.chat.ChatMessageContent

/** Results a turn produced, keyed by the last written reply of that turn, where the chat shows them. */
internal fun <T : Any> chatTurnResults(
  messages: List<ChatMessage>,
  result: (ChatMessageContent) -> T?,
): Map<String, List<T>> {
  val anchored = LinkedHashMap<String, List<T>>()
  var results = mutableListOf<T>()
  var reply: String? = null

  fun closeTurn() {
    reply?.let { if (results.isNotEmpty()) anchored[it] = results }
    results = mutableListOf()
    reply = null
  }
  for (message in messages) {
    if (message.role == "user" || message.turnBoundary) closeTurn()
    message.content.mapNotNullTo(results, result)
    if (message.role == "assistant" && message.content.any { !it.text.isNullOrBlank() }) reply = message.id
  }
  closeTurn()
  return anchored
}
