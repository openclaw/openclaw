package ai.openclaw.app.chat

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** A paired computer refused a tool call. Only that computer can grant what [capabilities] names. */
@Serializable
data class ChatNodePermission(
  val nodeId: String,
  val nodeName: String?,
  val command: String,
  val capabilities: List<String>,
  val state: String,
)

private val nodePermissionStates = setOf("not-determined", "denied", "restart-required", "stale-grant", "disabled-in-openclaw")

internal fun parseChatNodePermission(details: JsonElement?): ChatNodePermission? {
  val request = (details as? JsonObject)?.get("permissionMissing") as? JsonObject ?: return null

  fun string(key: String): String? =
    (request[key] as? JsonPrimitive)
      ?.takeIf { it.isString }
      ?.content
      ?.trim()
      ?.takeIf(String::isNotEmpty)

  val capabilities =
    (request["capabilities"] as? JsonArray)
      ?.mapNotNull { (it as? JsonPrimitive)?.takeIf(JsonPrimitive::isString)?.content?.takeIf(String::isNotBlank) }
      .orEmpty()
  return ChatNodePermission(
    nodeId = string("nodeId") ?: return null,
    nodeName = string("nodeName"),
    command = string("command") ?: return null,
    capabilities = capabilities.ifEmpty { return null },
    state = string("state")?.takeIf { it in nodePermissionStates } ?: return null,
  )
}
