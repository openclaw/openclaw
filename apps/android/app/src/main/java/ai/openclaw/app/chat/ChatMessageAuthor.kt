package ai.openclaw.app.chat

import ai.openclaw.app.nonBlankString
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** Who wrote a user message, as the Gateway recorded it. */
@Serializable
data class ChatMessageSender(
  /** Set only when the Gateway verified the person's profile. */
  val profileId: String? = null,
  val id: String? = null,
  val name: String? = null,
  val channel: String? = null,
  /** An agent wrote the opening request of this chat. */
  val agentId: String? = null,
  /** Sent from this device and not yet confirmed. */
  val local: Boolean = false,
) {
  internal val key: String
    get() =
      when {
        profileId != null -> "profile:$profileId"
        agentId != null -> "agent:$agentId"
        id != null -> "sender:$channel:$id"
        else -> "name:$channel:$name"
      }
}

/** Where an incoming message came from. The session or job stays the identity; names can repeat. */
@Serializable
data class ChatMessageOrigin(
  val sessionKey: String? = null,
  val agentId: String? = null,
  val name: String? = null,
  val automation: Boolean = false,
  val jobId: String? = null,
)

/** Someone other than the reader. */
internal data class ChatPeer(
  val key: String,
  /** Null when the Gateway has no name for this author. */
  val name: String?,
  val channel: String? = null,
  val agentId: String? = null,
)

/** Authors of the user messages that are not the reader's, by message id. */
internal fun chatMessagePeers(
  messages: List<ChatMessage>,
  viewerId: String?,
  viewerOwnsChat: Boolean,
): Map<String, ChatPeer> {
  val requests = messages.filter { it.role == "user" }
  val people = requests.mapNotNull { it.sender }.filter { !it.local && it.agentId == null }
  // Until the profile is known, a chat you own with one writer is still yours.
  val soleWriter = viewerOwnsChat && people.all { it.channel == null && it.profileId != null } && people.distinctBy { it.key }.size <= 1

  fun isReader(sender: ChatMessageSender): Boolean =
    when {
      sender.local -> true
      sender.agentId != null -> false
      viewerId == null -> soleWriter
      else -> (sender.profileId ?: sender.id.takeIf { sender.channel == null }) == viewerId
    }
  val shared = !viewerOwnsChat || people.any { !isReader(it) }
  return buildMap {
    requests.forEach { message ->
      val sender = message.sender
      when {
        sender == null -> {
          if (shared) put(message.id, ChatPeer("unknown:${message.id}", null))
        }

        !isReader(sender) -> {
          val identified = sender.profileId != null || sender.id != null || sender.agentId != null
          put(message.id, ChatPeer(if (identified) sender.key else "unknown:${message.id}", sender.name, sender.channel, sender.agentId))
        }
      }
    }
  }
}

private val opaqueIdSuffix = Regex("""\s+\([0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\)$""", RegexOption.IGNORE_CASE)
private val emailLocalPart = Regex("""^([^@\s]+)@[^@\s]+$""")

internal fun parseChatMessageSender(
  message: JsonObject,
  role: String,
): ChatMessageSender? {
  if (role != "user") return null
  val provenance = message["provenance"] as? JsonObject
  if (provenance.nonBlankString("kind") == "inter_session" && provenance.nonBlankString("sourceTool") in setOf("sessions_spawn", "sessions_create")) {
    provenance.nonBlankString("sourceSessionKey").sessionAgentId()?.let { return ChatMessageSender(agentId = it) }
  }
  val metadata = message["__openclaw"] as? JsonObject
  val identity = metadata?.get("senderIdentity") as? JsonObject
  val profileId = identity.nonBlankString("id").takeIf { identity.nonBlankString("type") == "profile" }
  val id = metadata.nonBlankString("senderId") ?: identity.nonBlankString("id")
  val name =
    (message["senderLabel"] as? JsonPrimitive)
      ?.takeIf { it.isString }
      ?.content
      ?.replace(opaqueIdSuffix, "")
      ?.trim()
      ?.takeIf(String::isNotEmpty)
      ?: metadata.nonBlankString("senderName")
      ?: metadata.nonBlankString("senderUsername")
      ?: id?.let { emailLocalPart.find(it)?.groupValues?.get(1) ?: it }
  if (id == null && name == null) return null
  val channel = (metadata?.get("transport") as? JsonObject).nonBlankString("channel")?.takeIf { it != "webchat" }
  return ChatMessageSender(profileId = profileId, id = id, name = name, channel = channel)
}

private val automationSource = Regex("agent:[^:]+:cron:([^:]+):(?:trigger|run:[^:]+)")

internal fun parseChatMessageOrigin(
  message: JsonObject,
  role: String,
): ChatMessageOrigin? {
  if (role != "assistant") return null
  val provenance = message["provenance"] as? JsonObject
  val automation = message["openclawAutomation"] as? JsonObject
  val sender = message["senderSession"] as? JsonObject
  val scheduled =
    listOf(
      automation.takeIf { it.nonBlankString("kind") == "cron" },
      provenance.takeIf { it.nonBlankString("kind") == "internal_system" && it.nonBlankString("sourceTool") == "cron" },
    ).firstOrNull { it.nonBlankString("jobId") != null && it.nonBlankString("runId") != null }
  val forwarded = provenance.nonBlankString("kind") == "inter_session" && provenance.nonBlankString("sourceTool") == "sessions_send"
  val sessionKey = sender.nonBlankString("sessionKey") ?: provenance.nonBlankString("sourceSessionKey").takeIf { forwarded }
  if (scheduled == null && !forwarded && sessionKey == null) return null
  return ChatMessageOrigin(
    sessionKey = sessionKey,
    agentId = sender.nonBlankString("agentId") ?: sessionKey.sessionAgentId(),
    name = sender.nonBlankString("label") ?: scheduled.nonBlankString("label"),
    automation = scheduled != null,
    jobId = scheduled.nonBlankString("jobId") ?: sessionKey?.let { automationSource.matchEntire(it)?.groupValues?.get(1) },
  )
}

private fun String?.sessionAgentId(): String? =
  this
    ?.split(':', limit = 3)
    ?.takeIf { it.size == 3 && it[0] == "agent" }
    ?.get(1)
    ?.takeIf(String::isNotBlank)
