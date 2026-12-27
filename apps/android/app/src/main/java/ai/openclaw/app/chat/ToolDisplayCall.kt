package ai.openclaw.app.chat

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

internal data class ToolDisplayCall(
  val name: String,
  val args: JsonObject?,
)

private val catalogToolId = Regex("^(?:openclaw|mcp|client):[^:]+:(.+)$")
internal val dispatcherNames = setOf("dispatch_action", "tool_call")

internal fun unwrapToolCallForDisplay(
  name: String,
  args: JsonObject?,
): ToolDisplayCall {
  val normalizedName = name.trim().lowercase()
  val dispatcherName = normalizedName.removePrefix("mcp__openclaw__").removePrefix("mcp_openclaw_")
  val id = (args?.get("id") as? JsonPrimitive)?.takeIf { it.isString }?.content?.trim()
  if (dispatcherName !in dispatcherNames || id.isNullOrEmpty()) return ToolDisplayCall(name, args)
  return ToolDisplayCall(
    name = if (normalizedName in dispatcherNames) catalogToolId.matchEntire(id)?.groupValues?.get(1) ?: id else name,
    args = args["args"] as? JsonObject ?: JsonObject(emptyMap()),
  )
}
