package ai.openclaw.app.chat

import ai.openclaw.app.boolean
import ai.openclaw.app.long
import ai.openclaw.app.mapObjects
import ai.openclaw.app.nonBlankString
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

@Serializable
data class ChatSubmittedContext(
  val title: String,
  val description: String? = null,
  val uri: String? = null,
)

internal fun parseSubmittedContext(metadata: JsonObject?): List<ChatSubmittedContext> =
  (metadata?.get("appContext") as? JsonArray).mapObjects { item ->
    item.nonBlankString("title")?.let { ChatSubmittedContext(it, item.nonBlankString("description"), item.nonBlankString("uri")) }
  }

data class ChatContextEntry(
  val name: String,
  val tokens: Long?,
)

data class ChatContextCategory(
  val kind: Kind,
  val tokens: Long?,
  val entries: List<ChatContextEntry> = emptyList(),
) {
  enum class Kind { Messages, Files, Tools, Skills, System }
}

internal fun chatContextCategories(
  report: JsonObject,
  usedTokens: Long,
): List<ChatContextCategory> {
  val prompt = report["systemPrompt"] as? JsonObject
  val tools = report["tools"] as? JsonObject
  val skills = report["skills"] as? JsonObject
  val files = report["injectedWorkspaceFiles"] as? JsonArray
  val toolEntries = tools?.get("entries") as? JsonArray
  val promptChars = prompt.long("chars") ?: 0
  val schemaChars = tools.long("schemaChars") ?: 0
  val listChars = tools.long("listChars") ?: 0
  val skillChars = skills.long("promptChars") ?: 0
  val summaryChars = toolEntries.mapObjects { it.long("summaryChars") }.sum()
  val fileChars = files.mapObjects { it.long("injectedChars") ?: -1L }.let { chars -> if (chars.any { it < 0 }) null else chars.sum() }
  val fixedTokens = estimatedTokens(promptChars + schemaChars + summaryChars)
  return listOf(
    ChatContextCategory(ChatContextCategory.Kind.Messages, if (fileChars == null || fixedTokens > usedTokens) null else usedTokens - fixedTokens),
    ChatContextCategory(
      ChatContextCategory.Kind.Files,
      fileChars?.let(::estimatedTokens),
      files.mapObjects { file -> file.nonBlankString("name")?.let { ChatContextEntry(it, file.long("injectedChars")?.let(::estimatedTokens)) } },
    ),
    ChatContextCategory(
      ChatContextCategory.Kind.Tools,
      estimatedTokens(schemaChars + listChars + summaryChars),
      toolEntries.mapObjects { tool ->
        tool.nonBlankString("name")?.let { ChatContextEntry(it, tool.long("schemaChars")?.let { chars -> estimatedTokens(chars + (tool.long("summaryChars") ?: 0)) }) }
      },
    ),
    ChatContextCategory(
      ChatContextCategory.Kind.Skills,
      estimatedTokens(skillChars),
      (skills?.get("entries") as? JsonArray).mapObjects { skill -> skill.nonBlankString("name")?.let { ChatContextEntry(it, skill.long("blockChars")?.let(::estimatedTokens)) } },
    ),
    ChatContextCategory(
      ChatContextCategory.Kind.System,
      fileChars?.let { estimatedTokens((promptChars - it - skillChars - listChars).coerceAtLeast(0)) },
    ),
  )
}

enum class ChatCompaction { Done, NothingToCompact, Failed }

private fun estimatedTokens(chars: Long): Long = (chars + 2) / 4

internal suspend fun readChatContextReport(
  session: ChatSessionEntry,
  request: suspend (method: String, params: String) -> String,
): JsonObject? {
  val params =
    buildJsonObject {
      put("range", "all")
      put("mode", "utc")
      put("groupBy", "instance")
      put("key", session.key)
      put("limit", 1)
      put("includeContextWeight", true)
      session.ownerAgentId?.let { put("agentId", it) }
    }
  val response = Json.parseToJsonElement(request("sessions.usage", params.toString())) as JsonObject
  val row = (response["sessions"] as? JsonArray).mapObjects { it }.firstOrNull { it.nonBlankString("key") == session.key } ?: return null
  if (response.boolean("partial") || row.boolean("computing")) return null
  val report = row["contextWeight"]?.takeUnless { it is JsonNull } as? JsonObject ?: return null

  fun sameWhenKnown(
    key: String,
    current: String?,
    source: Map<String, JsonElement> = report,
  ): Boolean {
    val reported = JsonObject(source).nonBlankString(key)
    return reported == null || current == null || reported == current
  }
  return report.takeIf {
    sameWhenKnown("sessionId", session.sessionId, row) && sameWhenKnown("sessionId", session.sessionId) &&
      sameWhenKnown("model", session.model) && sameWhenKnown("provider", session.modelProvider)
  }
}
