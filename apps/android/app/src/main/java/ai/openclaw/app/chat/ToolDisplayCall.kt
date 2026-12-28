package ai.openclaw.app.chat

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

internal data class ToolDisplayCall(
  val name: String,
  val args: JsonObject?,
)

private val catalogToolId = Regex("^(?:openclaw|mcp|client):[^:]+:(.+)$")
private val dispatcherNames = setOf("dispatch_action", "tool_call")

internal fun isToolDispatcher(name: String): Boolean = name.trim().lowercase() in dispatcherNames

internal fun ChatAgentActivity?.dispatcherTargetName(): String? {
  if (this == null || kind != "tool" || phase != "end" || unpairedCall) return null
  return name?.trim()?.takeIf { it.isNotEmpty() && !isToolDispatcher(it) }
}

private fun JsonObject.nestedDispatchInput(): JsonElement? = this["args"]?.takeUnless { it == JsonNull } ?: this["input"]

private fun JsonObject.preparedDispatch(): JsonObject {
  if ("id" in this || "toolId" in this || "name" in this) return this
  val inner = nestedDispatchInput() as? JsonObject ?: return this
  if (inner.dispatchSelector() == null) return this
  return JsonObject((this - "args" - "input") + inner)
}

private fun JsonObject.dispatchSelector(): String? {
  val selector = this["id"]?.takeUnless { it == JsonNull } ?: this["toolId"]?.takeUnless { it == JsonNull } ?: this["name"]
  return if (selector is JsonPrimitive && selector.isString) selector.content.takeIf(String::isNotBlank) else null
}

internal fun JsonObject?.dispatcherId(): String? {
  val selector = this?.dispatchSelector() ?: return null
  val nested = nestedDispatchInput()
  if (nested == null || nested == JsonNull || (nested is JsonObject && nested.isEmpty())) {
    if (listOf(this["toolId"], this["name"]).any { it is JsonPrimitive && it.isString && it.content != selector }) return null
  }
  return selector.trim()
}

private fun JsonObject.dispatcherInput(): JsonObject {
  val nested = nestedDispatchInput()
  if (nested != null && nested != JsonNull && nested !is JsonObject) return JsonObject(emptyMap())
  val direct = (nested as? JsonObject)?.takeIf { it.isNotEmpty() }
  if (direct != null && keys.none { it.startsWith("args.") }) return direct
  val input = mutableMapOf<String, JsonElement>()
  for ((key, value) in this) {
    if (key.startsWith("args.") && key.length > 5) input[key.removePrefix("args.")] = value
  }
  if (direct != null) {
    input.putAll(direct)
  } else {
    for ((key, value) in this) {
      if (key != "id" && key != "args" && key != "input" && !key.startsWith("args.")) input[key] = value
    }
  }
  return JsonObject(input)
}

internal fun unwrapToolCallForDisplay(
  name: String,
  args: JsonObject?,
  preparedName: String? = null,
): ToolDisplayCall {
  if (!isToolDispatcher(name)) return ToolDisplayCall(name, args)
  val request = args?.preparedDispatch()
  val id = request.dispatcherId()
  if (request == null || id == null) return ToolDisplayCall(preparedName?.trim()?.takeIf(String::isNotEmpty) ?: name, request)
  return ToolDisplayCall(
    name = catalogToolId.matchEntire(id)?.groupValues?.get(1) ?: id,
    args = request.dispatcherInput(),
  )
}
