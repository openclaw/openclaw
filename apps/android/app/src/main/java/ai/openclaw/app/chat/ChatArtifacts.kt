package ai.openclaw.app.chat

import ai.openclaw.app.gateway.GatewaySession
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject

/** A photo, video or file the agent shared in one chat. Workspace files are never listed here. */
@Serializable
internal data class ChatArtifact(
  val id: String,
  val type: String,
  val title: String,
  val mimeType: String? = null,
  val sizeBytes: Long? = null,
  val messageSeq: Long? = null,
  val download: ChatArtifactDownload,
) {
  val isMedia: Boolean get() = type == "image" || type == "video"
  val available: Boolean get() = download.mode != "unsupported"

  /** The shape the chat's own viewers already open. */
  fun asContent(): ChatMessageContent =
    ChatMessageContent(
      type = if (type == "image") "image" else "file",
      artifactId = id,
      fileName = title,
      mimeType = mimeType ?: if (type == "image") "image/*" else null,
      sizeBytes = sizeBytes,
      alt = title.takeIf { type == "image" },
    )
}

@Serializable
internal data class ChatArtifactDownload(
  val mode: String,
)

@Serializable
private data class ChatArtifactPage(
  val artifacts: List<ChatArtifact>,
)

/** Newest first. Two files may share a name, so only the id tells them apart. */
internal suspend fun loadChatArtifacts(
  lease: GatewaySession.RequestLease,
  json: Json,
  sessionKey: String,
  agentId: String,
): List<ChatArtifact> {
  val params =
    buildJsonObject {
      put("sessionKey", JsonPrimitive(sessionKey))
      put("agentId", JsonPrimitive(agentId))
      put("messageRole", JsonPrimitive("assistant"))
    }
  val page = json.decodeFromString<ChatArtifactPage>(lease.request("artifacts.list", params.toString()))
  return page.artifacts
    .distinctBy { it.id }
    .asReversed()
    .sortedByDescending { it.messageSeq ?: -1 }
}
