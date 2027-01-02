package ai.openclaw.app.chat

import ai.openclaw.app.gateway.GatewayRequestRejected
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import java.net.URI

data class ChatConnectorTool(
  val name: String,
  val label: String,
  val deniedInChat: Boolean,
)

private val serviceNames = mapOf("github" to "GitHub", "gitlab" to "GitLab")

data class ChatConnector(
  val name: String,
  val allowedByDefault: Boolean,
  val tools: List<ChatConnectorTool>,
  val needsSignIn: Boolean,
) {
  /** Servers send no display name, so the configured key reads as a title. */
  val title: String
    get() = name.split('-', '_').filter(String::isNotEmpty).joinToString(" ") { serviceNames[it.lowercase()] ?: it.replaceFirstChar(Char::uppercaseChar) }
}

sealed interface ChatConnectorCatalog {
  data object Loading : ChatConnectorCatalog

  /** The read failed. This says nothing about which connectors the chat can use. */
  data object Failed : ChatConnectorCatalog

  data object NoAccess : ChatConnectorCatalog

  data class Ready(
    val connectors: List<ChatConnector>,
    val toolsLoaded: Boolean,
    val webSearchOffered: Boolean = true,
  ) : ChatConnectorCatalog
}

/** A sparse overlay: whatever it leaves out follows the Gateway, and unrelated choices pass through untouched. */
internal fun JsonObject?.connectorAllowed(connector: ChatConnector): Boolean = (section("mcpServers")[connector.name] as? JsonPrimitive)?.booleanOrNull ?: connector.allowedByDefault

internal fun JsonObject?.toolDenied(
  server: String,
  tool: String,
): Boolean = deniedTools(server).contains(tool)

internal fun JsonObject?.withConnector(
  connector: ChatConnector,
  allowed: Boolean,
): JsonObject? = withSection("mcpServers", section("mcpServers").toMutableMap().apply { if (allowed == connector.allowedByDefault) remove(connector.name) else put(connector.name, JsonPrimitive(allowed)) })

internal fun JsonObject?.webSearchAllowed(): Boolean = (this?.get("webSearch") as? JsonPrimitive)?.booleanOrNull != false

internal fun JsonObject?.withWebSearch(allowed: Boolean): JsonObject? {
  val next = this.orEmpty().toMutableMap()
  if (allowed) next.remove("webSearch") else next["webSearch"] = JsonPrimitive(false)
  return JsonObject(next).takeIf { it.isNotEmpty() }
}

internal fun JsonObject?.withTool(
  server: String,
  tool: String,
  allowed: Boolean,
): JsonObject? {
  val denied = if (allowed) deniedTools(server) - tool else deniedTools(server) + tool
  return withSection(
    "mcpToolsDeny",
    section("mcpToolsDeny").toMutableMap().apply { if (denied.isEmpty()) remove(server) else put(server, JsonArray(denied.map(::JsonPrimitive))) },
  )
}

private fun JsonObject?.section(key: String): JsonObject = this?.get(key) as? JsonObject ?: JsonObject(emptyMap())

private fun JsonObject?.deniedTools(server: String): List<String> = (section("mcpToolsDeny")[server] as? JsonArray).orEmpty().mapNotNull { (it as? JsonPrimitive)?.contentOrNull }

private fun JsonObject?.withSection(
  key: String,
  values: Map<String, JsonElement>,
): JsonObject? {
  val next = this.orEmpty().toMutableMap()
  if (values.isEmpty()) next.remove(key) else next[key] = JsonObject(values)
  return JsonObject(next).takeIf { it.isNotEmpty() }
}

/** Configuration decides which connectors exist; tools and sign-in only add to that list. */
internal suspend fun readChatConnectors(
  sessionKey: String,
  agentId: String?,
  request: suspend (method: String, params: String) -> String,
): ChatConnectorCatalog {
  suspend fun read(
    method: String,
    params: JsonObject = JsonObject(emptyMap()),
  ): JsonObject = Json.parseToJsonElement(request(method, params.toString())) as JsonObject

  val config =
    try {
      read("config.get").let { it["runtimeConfig"] ?: it["config"] }
    } catch (err: CancellationException) {
      throw err
    } catch (err: GatewayRequestRejected) {
      return if (err.gatewayError.code == "FORBIDDEN") ChatConnectorCatalog.NoAccess else ChatConnectorCatalog.Failed
    } catch (_: Exception) {
      return ChatConnectorCatalog.Failed
    }
  val servers = (config.child("mcp").child("servers") as? JsonObject).orEmpty()
  val webSearchOffered =
    (
      config
        .child("tools")
        .child("web")
        .child("search")
        .child("enabled") as? JsonPrimitive
    )?.booleanOrNull != false
  if (servers.isEmpty()) return ChatConnectorCatalog.Ready(emptyList(), toolsLoaded = true, webSearchOffered = webSearchOffered)
  val tools =
    attempt {
      read(
        "tools.effective",
        buildJsonObject {
          put("sessionKey", JsonPrimitive(sessionKey))
          agentId?.let { put("agentId", JsonPrimitive(it)) }
        },
      ).let { it["groups"] as? JsonArray }
        .orEmpty()
        .flatMap { (it.child("tools") as? JsonArray).orEmpty() }
        .mapNotNull { tool ->
          val server = tool.string("mcpServer") ?: return@mapNotNull null
          val name = tool.string("mcpToolName") ?: return@mapNotNull null
          server to ChatConnectorTool(name, tool.string("label") ?: name, (tool.child("deniedBySession") as? JsonPrimitive)?.booleanOrNull == true)
        }.groupBy({ it.first }, { it.second })
    }
  val waiting =
    if (servers.values.none { it.string("auth") == "oauth" }) {
      emptySet()
    } else {
      attempt {
        (read("mcp.authStatus")["servers"] as? JsonArray)
          .orEmpty()
          .filter { it.string("state") != "authorized" }
          .mapNotNullTo(mutableSetOf()) { it.string("serverName") }
      }.orEmpty()
    }
  return ChatConnectorCatalog.Ready(
    connectors =
      servers.keys.map { name ->
        ChatConnector(
          name = name,
          allowedByDefault = (servers[name].child("enabled") as? JsonPrimitive)?.booleanOrNull != false,
          tools = tools?.get(name).orEmpty(),
          needsSignIn = name in waiting,
        )
      },
    toolsLoaded = tools != null,
    webSearchOffered = webSearchOffered,
  )
}

private suspend fun <T> attempt(block: suspend () -> T): T? =
  try {
    block()
  } catch (err: CancellationException) {
    throw err
  } catch (_: Exception) {
    null
  }

private fun JsonElement?.child(key: String): JsonElement? = (this as? JsonObject)?.get(key)

private fun JsonElement?.string(key: String): String? =
  (child(key) as? JsonPrimitive)
    ?.takeIf { it.isString }
    ?.content
    ?.trim()
    ?.takeIf(String::isNotEmpty)

/** A tool that stopped because its server needs an account. Signing in never approves or reruns anything. */
data class ChatConnectorSignInRequest(
  val serverName: String,
  val authorizationUrl: String,
  val domain: String,
)

internal fun parseChatConnectorSignIn(details: JsonElement?): ChatConnectorSignInRequest? {
  val connect = details.child("mcpConnect")
  val server = connect.string("serverName") ?: return null
  val address = connect.string("authorizationUrl") ?: return null
  val uri = runCatching { URI(address) }.getOrNull() ?: return null
  val host = uri.host?.takeIf(String::isNotEmpty) ?: return null
  // Embedded credentials can disguise the real destination.
  if ((uri.scheme != "https" && uri.scheme != "http") || uri.rawUserInfo != null) return null
  return ChatConnectorSignInRequest(server, address, if (uri.port == -1) host else "$host:${uri.port}")
}

/** Requests from the latest turn only; the newest link wins when a server asks twice. */
internal fun pendingConnectorSignIns(messages: List<ChatMessage>): List<ChatConnectorSignInRequest> =
  messages
    .drop(messages.indexOfLast { it.role == "user" } + 1)
    .flatMap { message -> message.content.mapNotNull { it.toolActivity?.connectorSignIn } }
    .associateBy { it.serverName }
    .values
    .toList()
