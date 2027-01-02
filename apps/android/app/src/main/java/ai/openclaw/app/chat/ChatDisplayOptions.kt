package ai.openclaw.app.chat

/** What the conversation shows besides messages. Hidden parts stay in the history and come back when turned on. */
internal data class ChatDisplayOptions(
  val showToolCalls: Boolean = true,
  val keepCommentary: Boolean = true,
)
