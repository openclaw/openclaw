package ai.openclaw.app.chat

/** Where pulling past the last message goes. The order is the one Settings lists. */
enum class ChatEndPullDestination(
  val rawValue: String,
) {
  Sessions("sessions"),
  NewChat("newChat"),
  MainChat("mainChat"),
  ChatInfo("chatInfo"),
  ;

  companion object {
    fun fromRawValue(value: String?): ChatEndPullDestination = entries.firstOrNull { it.rawValue == value } ?: Sessions
  }
}

/** A choice with nothing to open from the current conversation goes to Sessions instead. */
internal fun ChatEndPullDestination.availableFrom(
  isMainChat: Boolean,
  hasMessages: Boolean,
  hasInfo: Boolean,
): ChatEndPullDestination =
  when (this) {
    ChatEndPullDestination.NewChat -> takeIf { hasMessages }
    ChatEndPullDestination.MainChat -> takeIf { !isMainChat }
    ChatEndPullDestination.ChatInfo -> takeIf { hasInfo }
    ChatEndPullDestination.Sessions -> this
  } ?: ChatEndPullDestination.Sessions
