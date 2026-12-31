package ai.openclaw.app.chat

/** What Send does while a reply is running. A single message can choose differently from the default. */
enum class ChatFollowUpMode(
  val rawValue: String,
) {
  Automatic("automatic"),
  WaitForReply("followup"),
  SendNow("steer"),
  ;

  companion object {
    fun fromRawValue(raw: String?): ChatFollowUpMode = entries.firstOrNull { it.rawValue == raw } ?: Automatic
  }
}

/**
 * How one message leaves the phone, decided when it is sent and kept with it.
 * [queueMode] goes to the Gateway as is; null leaves the choice to the chat's own setting.
 * [replyToId] is the message being answered.
 */
data class ChatSendDelivery(
  val queueMode: String? = null,
  val waitsForReply: Boolean = true,
  val replyToId: String? = null,
)

/** The chat steers a running reply unless its setting asks for a separate turn. */
internal fun chatSteersByDefault(effectiveQueueMode: String?): Boolean = effectiveQueueMode in setOf(null, "steer", "interrupt")

/** Only an online message with a reply in progress can reach that reply; the rest keep their turn. */
internal fun resolveChatSendDelivery(
  mode: ChatFollowUpMode,
  replyInProgress: Boolean,
  steersByDefault: Boolean,
  hasWaitingMessages: Boolean,
): ChatSendDelivery =
  when (mode) {
    ChatFollowUpMode.WaitForReply -> ChatSendDelivery(queueMode = mode.rawValue)
    ChatFollowUpMode.SendNow -> if (replyInProgress) ChatSendDelivery(queueMode = mode.rawValue, waitsForReply = false) else ChatSendDelivery()
    ChatFollowUpMode.Automatic -> ChatSendDelivery(waitsForReply = !(replyInProgress && steersByDefault && !hasWaitingMessages))
  }
