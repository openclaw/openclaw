package ai.openclaw.app

import ai.openclaw.app.i18n.NativeText
import ai.openclaw.app.i18n.nativeText
import ai.openclaw.app.i18n.verbatimText
import kotlinx.serialization.json.JsonObject
import java.time.Instant
import java.time.LocalTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.util.Locale

private const val MINUTE_MS = 60_000L
private const val HOUR_MS = 60L * MINUTE_MS
private const val DAY_MS = 24L * HOUR_MS

internal fun formatCronInterval(everyMs: Long): NativeText {
  val minutes = everyMs / MINUTE_MS
  return when {
    minutes < 1L -> nativeText("Repeating")
    minutes == DAY_MS / MINUTE_MS -> nativeText("Every day")
    minutes % (DAY_MS / MINUTE_MS) == 0L -> nativeText("Every \${days} days", everyMs / DAY_MS)
    minutes == HOUR_MS / MINUTE_MS -> nativeText("Every hour")
    minutes % (HOUR_MS / MINUTE_MS) == 0L -> nativeText("Every \${hours} hours", everyMs / HOUR_MS)
    minutes == 1L -> nativeText("Every minute")
    else -> nativeText("Every \${minutes} minutes", minutes)
  }
}

internal fun formatCronDuration(durationMs: Long): NativeText {
  val seconds = durationMs / 1_000L
  return when {
    seconds < 1L -> nativeText("Less than 1 sec")
    seconds < 60L -> nativeText("\${seconds} sec", seconds)
    seconds % 60L == 0L && seconds < 3_600L -> nativeText("\${minutes} min", seconds / 60L)
    seconds < 3_600L -> nativeText("\${minutes} min \${seconds} sec", seconds / 60L, seconds % 60L)
    seconds == 3_600L -> nativeText("1 hour")
    seconds % 3_600L < 60L -> nativeText("\${hours} hours", seconds / 3_600L)
    else -> nativeText("\${hours} hr \${minutes} min", seconds / 3_600L, seconds % 3_600L / 60L)
  }
}

internal fun cronScheduleLabel(
  kind: String?,
  schedule: JsonObject?,
): NativeText =
  when (kind) {
    "at" -> schedule.nonBlankString("at")?.let(::cronInstantLabel) ?: nativeText("One time")
    "every" -> schedule.long("everyMs")?.let(::formatCronInterval) ?: nativeText("Repeating")
    "cron" -> schedule.nonBlankString("expr")?.let(::cronExpressionLabel) ?: nativeText("Cron")
    "on-exit" -> nativeText("On command exit")
    "stream" -> nativeText("On command output")
    "event" -> nativeText("On an event")
    else -> nativeText("Scheduled")
  }

private fun cronInstantLabel(at: String): NativeText {
  val instant = runCatching { Instant.parse(at) }.getOrNull() ?: return verbatimText(at)
  return verbatimText(
    DateTimeFormatter
      .ofLocalizedDateTime(FormatStyle.MEDIUM, FormatStyle.SHORT)
      .withLocale(Locale.getDefault())
      .withZone(ZoneId.systemDefault())
      .format(instant),
  )
}

internal fun cronExpressionLabel(expression: String): NativeText {
  val fields = expression.trim().split(Regex("\\s+"))
  val original = verbatimText(expression)
  if (fields.size != 5 || fields[2] != "*" || fields[3] != "*") return original
  val (minute, hour, _, _, weekday) = fields
  if (weekday == "*") {
    if (hour == "*") {
      if (minute == "*") return nativeText("Every minute")
      if (minute.toIntOrNull() in 0..59) return nativeText("Every hour")
      return minute.cronStep(60)?.let { formatCronInterval(it * MINUTE_MS) } ?: original
    }
    if (minute.toIntOrNull() in 0..59) {
      hour.cronStep(24)?.let { return formatCronInterval(it * HOUR_MS) }
    }
  }
  val time =
    runCatching { LocalTime.of(hour.toInt(), minute.toInt()) }.getOrNull()?.let {
      DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT).withLocale(Locale.getDefault()).format(it)
    } ?: return original
  return when (weekday.uppercase(Locale.ROOT)) {
    "*" -> nativeText("Daily at \${time}", time)
    "1-5", "MON-FRI" -> nativeText("Weekdays at \${time}", time)
    "0", "7", "SUN" -> nativeText("Sundays at \${time}", time)
    "1", "MON" -> nativeText("Mondays at \${time}", time)
    "2", "TUE" -> nativeText("Tuesdays at \${time}", time)
    "3", "WED" -> nativeText("Wednesdays at \${time}", time)
    "4", "THU" -> nativeText("Thursdays at \${time}", time)
    "5", "FRI" -> nativeText("Fridays at \${time}", time)
    "6", "SAT" -> nativeText("Saturdays at \${time}", time)
    else -> original
  }
}

private fun String.cronStep(unit: Int): Long? =
  takeIf { it.startsWith("*/") }
    ?.removePrefix("*/")
    ?.toIntOrNull()
    ?.takeIf { it in 1 until unit && unit % it == 0 }
    ?.toLong()
