package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.chat.ChatReplyTarget
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

/** The reply attached to each chat's draft. It is kept apart from the text, so removing it never edits what was typed. */
internal class ChatReplyDrafts(
  saved: String? = null,
  private val onChanged: (String?) -> Unit = {},
) {
  @Serializable
  private data class Saved(
    val gateway: String?,
    val agent: String,
    val session: String,
    val target: ChatReplyTarget,
  )

  private val state =
    MutableStateFlow(
      saved
        ?.let { runCatching { Json.decodeFromString<List<Saved>>(it) }.getOrNull() }
        .orEmpty()
        .associate { ChatComposerOwner(it.gateway, it.agent, it.session) to it.target },
    )
  val targets: StateFlow<Map<ChatComposerOwner, ChatReplyTarget>> = state.asStateFlow()

  operator fun get(owner: ChatComposerOwner): ChatReplyTarget? = state.value[owner]

  operator fun set(
    owner: ChatComposerOwner,
    target: ChatReplyTarget?,
  ) = publish(if (target == null) state.value - owner else state.value + (owner to target))

  /** Leaves a reply chosen after the send started. */
  fun consume(
    owner: ChatComposerOwner,
    sent: ChatReplyTarget?,
  ) {
    if (sent != null && state.value[owner] == sent) publish(state.value - owner)
  }

  fun migrate(
    sources: Set<ChatComposerOwner>,
    to: ChatComposerOwner,
  ) {
    val moved = sources.firstNotNullOfOrNull(state.value::get) ?: return
    publish(mapOf(to to moved) + (state.value - sources))
  }

  fun removeOwners(matches: (ChatComposerOwner) -> Boolean) = publish(state.value.filterKeys { !matches(it) })

  private fun publish(next: Map<ChatComposerOwner, ChatReplyTarget>) {
    if (next == state.value) return
    state.value = next
    // A linked message is found again by ID. Its words could be longer than Android lets a screen save.
    val saved =
      next.map { (owner, target) ->
        Saved(owner.gatewayStableId, owner.agentId, owner.sessionKey, if (target.replyToId == null) target else target.copy(text = ""))
      }
    onChanged(saved.takeIf { it.isNotEmpty() }?.let(Json::encodeToString))
  }
}
