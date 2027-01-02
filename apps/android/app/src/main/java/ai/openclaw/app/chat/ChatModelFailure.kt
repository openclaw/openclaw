package ai.openclaw.app.chat

import ai.openclaw.app.long
import ai.openclaw.app.nonBlankString
import kotlinx.serialization.json.JsonObject

data class ChatModelFailure(
  val kind: Kind,
  val sessionKey: String,
  val selectedModelRef: String?,
  val provider: String?,
  val model: String?,
) {
  enum class Kind { UsageLimit, SignIn }

  fun appliesTo(
    sessionKey: String,
    selectedModelRef: String?,
  ): Boolean = this.sessionKey == sessionKey && this.selectedModelRef == selectedModelRef
}

private const val MOMENTARY_RATE_LIMIT_MS = 10 * 60_000L

private val usageLimitCodes =
  setOf(
    "usage_limit_reached",
    "claude_five_hour_limit",
    "insufficient_quota",
    "subscription_sharing_usage_limit_exceeded",
    "subscription_sharing_workplace_individual_usage_limit_exceeded",
  )

internal fun parseChatModelFailure(
  detail: JsonObject?,
  sessionKey: String,
  selectedModelRef: String?,
  nowMs: Long = System.currentTimeMillis(),
): ChatModelFailure? {
  val codes = listOfNotNull(detail.nonBlankString("providerErrorCode"), detail.nonBlankString("providerErrorType"))
  val resetAtMs = detail.long("rateLimitResetAt")
  val limited =
    codes.any(usageLimitCodes::contains) ||
      (detail.nonBlankString("failoverReason") == "rate_limit" && resetAtMs != null && resetAtMs - nowMs > MOMENTARY_RATE_LIMIT_MS)
  val provider = detail.nonBlankString("provider")
  val kind =
    when {
      limited -> ChatModelFailure.Kind.UsageLimit
      provider != null && detail.nonBlankString("failoverReason") in setOf("auth", "auth_permanent") -> ChatModelFailure.Kind.SignIn
      else -> return null
    }
  return ChatModelFailure(kind, sessionKey, selectedModelRef, provider, detail.nonBlankString("model"))
}
