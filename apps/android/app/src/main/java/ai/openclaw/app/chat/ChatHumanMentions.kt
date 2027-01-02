package ai.openclaw.app.chat

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

internal const val CHAT_MAX_HUMAN_MENTIONS = 10

/** The person a message names. The range covers "@Name" in UTF-16 units, so an equal name never stands in for the profile. */
@Serializable
data class ChatHumanMention(
  val profileId: String,
  val start: Int,
  val end: Int,
)

data class ChatMentionCandidate(
  val profileId: String,
  val name: String,
)

/** Follows an edit from [previous] to [next]. A mention whose own text changed names nobody. */
internal fun List<ChatHumanMention>.afterEdit(
  previous: String,
  next: String,
): List<ChatHumanMention> {
  if (isEmpty() || previous == next) return this
  val shared = minOf(previous.length, next.length)
  val start = previous.commonPrefixWith(next).length
  var suffix = previous.commonSuffixWith(next).length
  if (start + suffix > shared) suffix = shared - start
  val previousEnd = previous.length - suffix
  val delta = next.length - previous.length
  return mapNotNull { mention ->
    when {
      mention.end <= start -> mention
      mention.start >= previousEnd -> mention.copy(start = mention.start + delta, end = mention.end + delta)
      else -> null
    }
  }.filter { it.namesSomeoneIn(next) }
}

/** Messages leave trimmed, which moves every position after leading space. */
internal fun List<ChatHumanMention>.afterTrim(text: String): List<ChatHumanMention> {
  val offset = text.length - text.trimStart().length
  return if (offset == 0) this else map { it.copy(start = it.start - offset, end = it.end - offset) }
}

/** "@Sam" typed into "@Samson" is a different name, and so is an address such as a@sam. */
private fun ChatHumanMention.namesSomeoneIn(text: String): Boolean =
  start >= 0 && end > start + 1 && end <= text.length && text[start] == '@' &&
    text.getOrNull(start - 1)?.let { it.isLetterOrDigit() || it in "_@.%+-" } != true &&
    text.getOrNull(end)?.let { it.isLetterOrDigit() || it in "_-" } != true

/** The name being typed after "@" at the end of the draft, or null outside one and inside a chosen mention. */
internal fun chatMentionQuery(
  draft: String,
  mentions: List<ChatHumanMention>,
): String? {
  if (mentions.size >= CHAT_MAX_HUMAN_MENTIONS) return null
  val at = draft.lastIndexOf('@')
  if (at < 0 || draft.getOrNull(at - 1)?.isWhitespace() == false || mentions.any { it.start == at }) return null
  return draft.substring(at + 1).takeIf { query -> query.length <= 64 && query.none(Char::isWhitespace) }
}

internal fun encodeChatHumanMentions(mentions: List<ChatHumanMention>): String = if (mentions.isEmpty()) "" else Json.encodeToString(mentions)

internal fun decodeChatHumanMentions(value: String?): List<ChatHumanMention> = if (value.isNullOrEmpty()) emptyList() else runCatching { Json.decodeFromString<List<ChatHumanMention>>(value) }.getOrDefault(emptyList())
