package ai.openclaw.app.gateway

import ai.openclaw.app.asJsonStringOrNull
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

private const val MAX_RETAINED_ROWS = 1_024
private val rowWireFields = setOf("full", "base", "set", "remove", "retain")

internal class GatewaySessionRowProjection {
  private class RetainedRow(
    val version: Long,
    val fields: JsonObject,
  )

  // The Gateway evicts in this order too; a different order would break later patches.
  private val rows = LinkedHashMap<Pair<String?, String>, RetainedRow>()

  fun project(payload: JsonObject): JsonObject? =
    try {
      decode(payload)
    } catch (_: IllegalArgumentException) {
      null
    }

  private fun decode(payload: JsonObject): JsonObject {
    val decoded = payload.toMutableMap()
    payload["session"]?.let { decoded["session"] = decodeRow(it) }
    (payload["ancestorSessions"] as? JsonArray)?.let { decoded["ancestorSessions"] = JsonArray(it.map(::decodeRow)) }
    decoded.remove("sessionFieldRefs")?.let { refs ->
      val row = requireNotNull(decoded["session"] as? JsonObject)
      val fields = row.keys.sorted()
      for (ref in requireNotNull(refs as? JsonArray)) {
        val index = ref.asJsonIntegerLongOrNull()
        require(index != null && index in fields.indices)
        val field = fields[index.toInt()]
        require(field !in decoded)
        decoded[field] = row.getValue(field)
      }
    }
    return JsonObject(decoded)
  }

  private fun decodeRow(value: JsonElement): JsonElement {
    val wire = value as? JsonObject ?: return value
    if (rowWireFields.none(wire::containsKey)) return value
    val identity = wire["agentId"].asJsonStringOrNull() to requireNotNull(wire["key"].asJsonStringOrNull())
    val version = requireNotNull(wire["version"].asJsonIntegerLongOrNull())
    val previous = rows.remove(identity)
    val row =
      if ("full" in wire) {
        requireNotNull(wire["full"] as? JsonObject)
      } else {
        require(previous != null && previous.version == wire["base"].asJsonIntegerLongOrNull() && version > previous.version)
        val set = requireNotNull(wire["set"] as? JsonObject)
        val removed = requireNotNull(wire["remove"] as? JsonArray).map { requireNotNull(it.asJsonStringOrNull()) }
        require(removed.none(set::containsKey))
        JsonObject((previous.fields + set).filterKeys { it !in removed })
      }
    require(row["key"] == wire["key"] && row["agentId"] == wire["agentId"])
    if (wire["retain"] != JsonPrimitive(false)) {
      rows[identity] = RetainedRow(version, row)
      if (rows.size > MAX_RETAINED_ROWS) rows.remove(rows.keys.first())
    }
    return row
  }
}
