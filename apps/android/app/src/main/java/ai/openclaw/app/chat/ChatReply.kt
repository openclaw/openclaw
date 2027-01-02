package ai.openclaw.app.chat

import kotlinx.serialization.Serializable

/** The earlier message a sent message answers, as the Gateway recorded it. */
@Serializable
data class ChatMessageReply(
  val entryId: String,
  val author: String? = null,
  val text: String? = null,
)

/** What the next message in a draft will answer. */
@Serializable
internal data class ChatReplyTarget(
  val author: String,
  val text: String,
  /** Null when the message was not saved, or belongs to another chat. */
  val entryId: String? = null,
  /** Only the selected passage is quoted, not the whole message. */
  val excerpt: Boolean = false,
  /** The screen says "You", which would name the agent in the text it receives. */
  val own: Boolean = false,
) {
  /** A passage travels in the text, because an ID can only point at a whole message. */
  val replyToId: String? get() = entryId.takeUnless { excerpt }

  /** A command has to start the message, so a quoted passage waits for the next one. */
  fun goesWith(draft: String): Boolean = replyToId != null || !draft.startsWith("/")

  fun messageFor(draft: String): String {
    if (replyToId != null) return draft
    val quoted = text.trim().lineSequence().joinToString("\n") { if (it.isEmpty()) ">" else "> $it" }
    val name = if (own) "User" else author.replace(markdownPunctuation) { "\\${it.value}" }
    return listOf("> **$name:**\n$quoted", draft).filter(String::isNotEmpty).joinToString("\n\n")
  }
}

private val markdownPunctuation = Regex("""[\\`*_{}\[\]()#+\-.!|>]""")
