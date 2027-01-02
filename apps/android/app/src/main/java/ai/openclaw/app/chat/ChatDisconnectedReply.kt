package ai.openclaw.app.chat

/**
 * What a reply had shown when the phone lost the connection. The reply goes on in the Gateway, so this
 * stays on screen until the conversation is read again and says how it continued.
 */
internal data class ChatDisconnectedReply(
  val owner: ChatComposerOwner,
  val runId: String?,
  val text: String,
  val finishedSteps: Int,
)
