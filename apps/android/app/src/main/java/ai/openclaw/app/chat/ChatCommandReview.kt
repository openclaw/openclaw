package ai.openclaw.app.chat

import ai.openclaw.app.asJsonStringOrNull
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

@Serializable
enum class ChatCommandReviewStatus(
  internal val wireValue: String,
) {
  Reviewing("in_progress"),
  Allowed("approved"),
  Denied("denied"),
  TimedOut("timed_out"),
  Stopped("aborted"),
}

/** An automatic review of one tool call. It says whether the call could run, not how it ended. */
@Serializable
data class ChatCommandReview(
  val id: String,
  val reviewer: String,
  val status: ChatCommandReviewStatus,
  val reason: String? = null,
)

internal fun parseChatCommandReview(element: JsonElement?): ChatCommandReview? {
  val review = element as? JsonObject ?: return null

  fun text(key: String): String? = review[key].asJsonStringOrNull()?.trim()?.takeIf(String::isNotEmpty)
  return ChatCommandReview(
    id = text("id") ?: return null,
    reviewer = text("label") ?: return null,
    status = ChatCommandReviewStatus.entries.firstOrNull { it.wireValue == text("status") } ?: return null,
    reason = text("rationale"),
  )
}

internal fun parseChatCommandReviews(details: JsonObject?): List<ChatCommandReview> = (details?.get("approvalReviews") as? JsonArray)?.mapNotNull(::parseChatCommandReview)?.takeLast(16).orEmpty()

/** A finished review never returns to reviewing when a late event arrives. */
internal fun List<ChatCommandReview>.withReview(review: ChatCommandReview): List<ChatCommandReview> {
  val index = indexOfFirst { it.id == review.id }
  return when {
    index < 0 -> (this + review).takeLast(16)
    this[index].status != ChatCommandReviewStatus.Reviewing -> this
    else -> toMutableList().also { it[index] = review }
  }
}
