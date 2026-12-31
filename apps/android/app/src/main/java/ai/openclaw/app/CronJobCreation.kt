package ai.openclaw.app

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import java.net.URI
import java.time.DayOfWeek
import java.time.Instant
import java.time.LocalDate
import java.time.LocalTime
import java.time.ZoneId
import java.util.UUID

internal const val NEW_CRON_JOB_ID = "new-automation"
private const val GENERATED_NAME_LENGTH = 60

enum class CronRepeat {
  Once,
  Hourly,
  Daily,
  Weekdays,
  Weekly,
}

data class CronNewJob(
  val instructions: String = "",
  val name: String = "",
  val address: String? = null,
  val repeat: CronRepeat = CronRepeat.Daily,
  val date: LocalDate = LocalDate.now().plusDays(1),
  val time: LocalTime = LocalTime.of(9, 0),
  val weekday: DayOfWeek = DayOfWeek.FRIDAY,
  val sessionTarget: String = "isolated",
  val draftId: String = UUID.randomUUID().toString(),
) {
  val expression: String?
    get() {
      val clock = "${time.minute} ${time.hour}"
      return when (repeat) {
        CronRepeat.Once -> null
        CronRepeat.Hourly -> "0 * * * *"
        CronRepeat.Daily -> "$clock * * *"
        CronRepeat.Weekdays -> "$clock * * 1-5"
        CronRepeat.Weekly -> "$clock * * ${weekday.value % 7}"
      }
    }

  fun runAtMs(zone: ZoneId = ZoneId.systemDefault()): Long? {
    val local = date.atTime(time)
    val offset = zone.rules.getValidOffsets(local).firstOrNull() ?: return null
    return local.toInstant(offset).toEpochMilli()
  }
}

internal enum class CronNewJobField {
  Instructions,
  Address,
  RunAt,
}

internal fun CronNewJob.invalidFields(
  nowMs: Long = System.currentTimeMillis(),
  zone: ZoneId = ZoneId.systemDefault(),
): Set<CronNewJobField> =
  buildSet {
    if (instructions.isBlank()) add(CronNewJobField.Instructions)
    if (address != null && !isWebAddress(address)) add(CronNewJobField.Address)
    if (repeat == CronRepeat.Once && (runAtMs(zone) ?: 0L) <= nowMs) add(CronNewJobField.RunAt)
  }

private fun isWebAddress(value: String): Boolean {
  val uri = runCatching { URI(value.trim()) }.getOrNull() ?: return false
  return uri.scheme?.lowercase() in setOf("http", "https") && !uri.host.isNullOrBlank()
}

internal fun buildCronAddParams(
  job: CronNewJob,
  agentId: String?,
  zone: ZoneId = ZoneId.systemDefault(),
): String {
  val instructions = job.instructions.trim()
  val message = listOfNotNull(instructions, job.address?.trim()).joinToString("\n")
  return buildJsonObject {
    put("declarationKey", JsonPrimitive("android:${job.draftId}"))
    put("name", JsonPrimitive(job.name.trim().ifEmpty { generatedCronName(instructions) }))
    agentId?.let { put("agentId", JsonPrimitive(it)) }
    put("enabled", JsonPrimitive(true))
    put("schedule", cronAddSchedule(job, zone))
    if (job.repeat == CronRepeat.Once) put("deleteAfterRun", JsonPrimitive(true))
    put("sessionTarget", JsonPrimitive(job.sessionTarget))
    put("wakeMode", JsonPrimitive("now"))
    put(
      "payload",
      buildJsonObject {
        put("kind", JsonPrimitive("agentTurn"))
        put("message", JsonPrimitive(message))
      },
    )
  }.toString()
}

private fun generatedCronName(instructions: String): String {
  val line = instructions.lineSequence().first().trim()
  if (line.length <= GENERATED_NAME_LENGTH) return line
  val cut = line.take(GENERATED_NAME_LENGTH)
  return cut.substringBeforeLast(' ', cut).trimEnd() + "…"
}

private fun cronAddSchedule(
  job: CronNewJob,
  zone: ZoneId,
): JsonObject =
  buildJsonObject {
    val expression = job.expression
    if (expression == null) {
      put("kind", JsonPrimitive("at"))
      put("at", JsonPrimitive(Instant.ofEpochMilli(requireNotNull(job.runAtMs(zone))).toString()))
    } else {
      put("kind", JsonPrimitive("cron"))
      put("expr", JsonPrimitive(expression))
      put("tz", JsonPrimitive(zone.id))
    }
  }

internal fun parseEffectiveToolNames(root: JsonObject?): List<String>? {
  val groups = root?.get("groups") as? JsonArray ?: return null
  return groups
    .mapObjects { group ->
      (group["tools"] as? JsonArray).mapObjects { tool ->
        if ((tool["deniedBySession"] as? JsonPrimitive)?.content == "true") return@mapObjects null
        listOfNotNull(tool.nonBlankString("id"), tool.nonBlankString("label"), tool.nonBlankString("mcpServer")).joinToString(" ")
      }
    }.flatten()
}
