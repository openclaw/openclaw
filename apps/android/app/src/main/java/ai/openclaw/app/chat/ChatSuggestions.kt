package ai.openclaw.app.chat

import ai.openclaw.app.asJsonStringOrNull
import ai.openclaw.app.gateway.GatewayRequestDefinitiveFailure
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.longOrNull

/** What a person may do with the draft of this chat. Losing access never turns a suggestion into a message. */
enum class ChatDraftAccess { Send, Suggest, Read }

internal fun ChatSessionEntry.draftAccess(): ChatDraftAccess =
  when {
    canDecideSuggestions() -> ChatDraftAccess.Send
    invitedAccess != null -> ChatDraftAccess.entries.firstOrNull { it.name.equals(invitedAccess, ignoreCase = true) } ?: ChatDraftAccess.Read
    sharingRole != "viewer" || visibility == "shared" -> ChatDraftAccess.Send
    visibility == "suggest" -> ChatDraftAccess.Suggest
    else -> ChatDraftAccess.Read
  }

/** Sending access is not enough: the Gateway accepts a decision only from the owner or an admin. */
internal fun ChatSessionEntry.canDecideSuggestions(): Boolean = sharingRole == null || sharingRole == "owner" || sharingRole == "admin"

data class ChatSuggestion(
  val id: String,
  val agentId: String,
  val authorId: String,
  val authorName: String,
  val text: String,
  val createdAtMs: Long,
  val pending: Boolean,
)

internal fun parseChatSuggestion(element: JsonElement?): ChatSuggestion? {
  val suggestion = element as? JsonObject ?: return null
  val author = suggestion["author"] as? JsonObject ?: return null

  fun text(key: String): String? = suggestion[key].asJsonStringOrNull()?.takeIf(String::isNotBlank)
  val authorId = author["id"].asJsonStringOrNull() ?: return null
  return ChatSuggestion(
    id = text("id") ?: return null,
    agentId = text("agentId") ?: return null,
    authorId = authorId,
    authorName = author["label"].asJsonStringOrNull()?.takeIf(String::isNotBlank) ?: authorId,
    text = text("text") ?: return null,
    createdAtMs = (suggestion["createdAt"] as? JsonPrimitive)?.longOrNull ?: 0,
    pending = suggestion["state"].asJsonStringOrNull() == "pending",
  )
}

enum class ChatSuggestionResolution(
  internal val wireValue: String,
) {
  Send("send"),
  Queue("queue"),
  Edit("edit"),
  Dismiss("dismiss"),
}

data class ChatSuggestionsState(
  val sessionId: String? = null,
  /** Oldest first. Whoever decides reads them in the order they came. */
  val pending: List<ChatSuggestion> = emptyList(),
  /** One decision at a time; the Gateway reply ends it. */
  val deciding: String? = null,
  val failed: Boolean = false,
  val sending: Boolean = false,
)

/** Suggestions of the open chat. The Gateway sends an accepted one; this client never repeats it as a message. */
internal class ChatSuggestions(
  private val scope: CoroutineScope,
  private val request: suspend (ChatSessionTarget, String, JsonObject) -> JsonObject,
) {
  private val _state = MutableStateFlow(ChatSuggestionsState())
  val state: StateFlow<ChatSuggestionsState> = _state.asStateFlow()

  /** A suggestion whose reply was lost, with the ids that existed before it was sent. */
  private class Unconfirmed(
    val sessionId: String,
    val text: String,
    val before: Set<String>,
  )

  @Volatile private var unconfirmed: Unconfirmed? = null

  fun show(target: ChatSessionTarget?) {
    if (target == null) {
      _state.value = ChatSuggestionsState()
      return
    }
    if (_state.value.sessionId != target.sessionId) _state.value = ChatSuggestionsState(sessionId = target.sessionId)
    scope.launch {
      try {
        val listed = list(target).filter { it.pending }
        _state.update { if (it.sessionId == target.sessionId) it.copy(pending = listed.sortedBy(ChatSuggestion::createdAtMs)) else it }
      } catch (err: CancellationException) {
        throw err
      } catch (_: Throwable) {
        // The chat works without them. A change event or the next connection lists them again.
      }
    }
  }

  fun apply(suggestion: ChatSuggestion) =
    _state.update { state ->
      val others = state.pending.filterNot { it.id == suggestion.id }
      state.copy(pending = if (suggestion.pending) (others + suggestion).sortedBy(ChatSuggestion::createdAtMs) else others)
    }

  fun resolve(
    target: ChatSessionTarget,
    suggestion: ChatSuggestion,
    resolution: ChatSuggestionResolution,
    onAccepted: (ChatSuggestion) -> Unit,
  ) {
    val state = _state.value
    if (state.deciding != null || state.sessionId != target.sessionId || suggestion !in state.pending) return
    if (!_state.compareAndSet(state, state.copy(deciding = suggestion.id, failed = false))) return
    scope.launch {
      try {
        val result =
          request(
            target,
            "session.suggestions.resolve",
            JsonObject(target.params() + mapOf("id" to JsonPrimitive(suggestion.id), "resolution" to JsonPrimitive(resolution.wireValue))),
          )
        val resolved = checkNotNull(parseChatSuggestion(result["suggestion"])) { "Suggestion reply has no suggestion" }
        check(resolved.id == suggestion.id && !resolved.pending) { "Suggestion was not resolved" }
        apply(resolved)
        _state.update { if (it.deciding == suggestion.id) it.copy(deciding = null) else it }
        onAccepted(resolved)
      } catch (err: CancellationException) {
        _state.update { it.copy(deciding = null) }
        throw err
      } catch (err: Throwable) {
        _state.update { it.copy(deciding = null, failed = it.sessionId == target.sessionId) }
        // A lost reply may have been applied. The list, not a second decision, says whether it was.
        if (err !is GatewayRequestDefinitiveFailure) show(target)
      }
    }
  }

  /** Returns true only when the owner can see it. Otherwise the draft stays with its author. */
  suspend fun add(
    target: ChatSessionTarget,
    text: String,
  ): Boolean {
    val state = _state.value
    if (state.sending || !_state.compareAndSet(state, state.copy(sending = true, failed = false))) return false
    val added =
      try {
        addOnce(target, text)
      } catch (err: CancellationException) {
        _state.update { it.copy(sending = false) }
        throw err
      } catch (_: Throwable) {
        null
      }
    _state.update { it.copy(sending = false, failed = added == null && it.sessionId == target.sessionId) }
    added?.takeIf { _state.value.sessionId == target.sessionId }?.let(::apply)
    return added != null
  }

  /** The Gateway cannot recognize a repeated suggestion, so one with a lost reply is looked up before it is sent again. */
  private suspend fun addOnce(
    target: ChatSessionTarget,
    text: String,
  ): ChatSuggestion? {
    val lost = unconfirmed?.takeIf { it.sessionId == target.sessionId && it.text == text }
    val listed = list(target)
    val delivered = lost?.let { sent -> listed.firstOrNull { it.id !in sent.before && it.text == text } }
    if (delivered == null) {
      if (lost == null) unconfirmed = Unconfirmed(target.sessionId, text, listed.mapTo(mutableSetOf()) { it.id })
      try {
        val reply = request(target, "session.suggestions.add", JsonObject(target.params() + ("text" to JsonPrimitive(text))))
        return checkNotNull(parseChatSuggestion(reply["suggestion"])) { "Suggestion reply has no suggestion" }.also { unconfirmed = null }
      } catch (err: GatewayRequestDefinitiveFailure) {
        unconfirmed = null
        throw err
      }
    }
    unconfirmed = null
    return delivered
  }

  /** Every suggestion this person can see, decided ones included. */
  private suspend fun list(target: ChatSessionTarget): List<ChatSuggestion> = (request(target, "session.suggestions.list", target.params())["suggestions"] as? JsonArray)?.mapNotNull(::parseChatSuggestion).orEmpty()

  private fun ChatSessionTarget.params(): JsonObject =
    buildJsonObject {
      put("sessionKey", JsonPrimitive(sessionKey))
      agentId?.let { put("agentId", JsonPrimitive(it)) }
    }
}
