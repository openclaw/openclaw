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
  var runId: String? = null

  fun closeTurn() {
    reply?.let { if (results.isNotEmpty()) anchored[it] = results }
    results = mutableListOf()
    reply = null
  }
  for (message in messages) {
    val forwarded = message.isForwardedBoundary()
    // A message sent while the agent works belongs to the turn it steers.
    val steers = runId != null && message.steerTargetRunId == runId
    if (message.turnBoundary || forwarded || message.transcriptMarker != null || (message.startsUserTurn() && !steers)) {
      closeTurn()
      runId = null
    }
    if (!forwarded) message.runId?.let { runId = it }
    message.content.mapNotNullTo(results, result)
    if (!forwarded && message.role == "assistant" && message.content.any { !it.text.isNullOrBlank() }) reply = message.id
  }
  closeTurn()
  return anchored
}
