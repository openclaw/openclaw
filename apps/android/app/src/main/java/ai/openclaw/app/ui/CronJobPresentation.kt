package ai.openclaw.app.ui

import ai.openclaw.app.GatewayCronJobDetail
import ai.openclaw.app.GatewayCronJobSummary
import ai.openclaw.app.formatCronDuration
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.resolveNativeText
import android.text.format.DateFormat
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

internal enum class CronJobsListFilter {
  All,
  Active,
  Paused,
  ;

  val label: String
    get() =
      when (this) {
        All -> nativeString("All")
        Active -> nativeString("Active")
        Paused -> nativeString("Paused")
      }
}

internal fun filterCronJobs(
  jobs: List<GatewayCronJobSummary>,
  rawQuery: String,
  filter: CronJobsListFilter,
): List<GatewayCronJobSummary> {
  val query = rawQuery.trim()
  return jobs.filter { job ->
    val statusMatches =
      when (filter) {
        CronJobsListFilter.All -> true
        CronJobsListFilter.Active -> job.enabled
        CronJobsListFilter.Paused -> !job.enabled
      }
    statusMatches &&
      (
        query.isEmpty() ||
          listOf(job.name, job.scheduleLabel.resolveNativeText(), job.promptPreview.resolveNativeText())
            .any { it.contains(query, ignoreCase = true) }
      )
  }
}

internal enum class CronJobListState {
  Running,
  Paused,
  LastRunFailed,
  Idle,
}

internal fun cronJobListState(job: GatewayCronJobSummary): CronJobListState =
  when {
    job.runningAtMs != null -> CronJobListState.Running
    !job.enabled -> CronJobListState.Paused
    job.lastRunStatus.equals("error", ignoreCase = true) -> CronJobListState.LastRunFailed
    else -> CronJobListState.Idle
  }

internal fun cronSessionTargetLabel(target: String): String =
  when {
    target == "main" -> nativeString("Main chat")
    target == "isolated" -> nativeString("New chat each run")
    target == "current" || target.startsWith("session:") -> nativeString("Original chat")
    else -> target
  }

internal fun cronDeliveryModeLabel(mode: String?): String =
  when (mode) {
    null -> nativeString("Not specified")
    "none" -> nativeString("Off")
    "announce" -> nativeString("Announce")
    "webhook" -> nativeString("Webhook")
    else -> mode
  }

internal fun cronDeliveryChannelLabel(channel: String): String = if (channel == "last") nativeString("Last used") else channel

internal fun cronWakeModeLabel(code: String): String =
  when (code) {
    "next-heartbeat" -> nativeString("Next heartbeat")
    "now" -> nativeString("Now")
    else -> code
  }

internal fun cronDeliveryStatusLabel(status: String): String =
  when (status.lowercase(Locale.ROOT)) {
    "delivered" -> nativeString("Delivered")
    "not-delivered" -> nativeString("Not delivered")
    "unknown" -> nativeString("Unknown")
    "not-requested" -> nativeString("Not requested")
    else -> status
  }

internal fun cronRunStatusLabel(status: String?): String =
  when (status?.lowercase(Locale.ROOT)) {
    "ok" -> nativeString("Completed")
    "error" -> nativeString("Failed")
    "skipped" -> nativeString("Skipped")
    else -> nativeString("Unknown")
  }

private fun formatCronPattern(
  timeMs: Long,
  skeleton: String,
): String {
  val locale = Locale.getDefault()
  return DateTimeFormatter
    .ofPattern(DateFormat.getBestDateTimePattern(locale, skeleton), locale)
    .withZone(ZoneId.systemDefault())
    .format(Instant.ofEpochMilli(timeMs))
}

internal fun formatCronClock(timeMs: Long): String = formatCronPattern(timeMs, "jmm")

internal fun isToday(
  timeMs: Long,
  nowMs: Long = System.currentTimeMillis(),
): Boolean {
  val zone = ZoneId.systemDefault()
  return Instant.ofEpochMilli(timeMs).atZone(zone).toLocalDate() == Instant.ofEpochMilli(nowMs).atZone(zone).toLocalDate()
}

internal fun formatCronTimestamp(timeMs: Long?): String = timeMs?.let { formatCronPattern(it, "MMMdjmm") } ?: nativeString("None")

internal fun formatCronRunTime(
  timeMs: Long,
  nowMs: Long = System.currentTimeMillis(),
): String {
  val zone = ZoneId.systemDefault()
  val sameDay = Instant.ofEpochMilli(timeMs).atZone(zone).toLocalDate() == Instant.ofEpochMilli(nowMs).atZone(zone).toLocalDate()
  return if (sameDay) nativeString("Today, \${time}", formatCronPattern(timeMs, "jmm")) else formatCronTimestamp(timeMs)
}

internal fun formatCronMoment(
  timeMs: Long,
  nowMs: Long = System.currentTimeMillis(),
  weekday: Boolean = true,
): String {
  val time = formatCronClock(timeMs)
  if (isToday(timeMs, nowMs)) return nativeString("Today at \${time}", time)
  val date = formatCronPattern(timeMs, if (weekday) "EEEMMMd" else "MMMd")
  return nativeString("\${date} at \${time}", date, time)
}

internal fun cronDurationLabel(durationMs: Long): String = formatCronDuration(durationMs).resolveNativeText()

internal fun cronNextRunText(
  job: GatewayCronJobDetail,
  nowMs: Long = System.currentTimeMillis(),
): String =
  when {
    !job.enabled -> nativeString("Paused")
    job.nextRunAtMs != null -> nativeString("Next run: \${time}", formatCronMoment(job.nextRunAtMs, nowMs))
    else -> job.scheduleLabel.resolveNativeText()
  }

internal fun cronTaskText(job: GatewayCronJobDetail): AnnotatedString {
  val task = job.payloadText?.trim().orEmpty()
  val taskFolder = job.payloadCommandCwd
  val watched = job.scheduleCommand?.takeIf { job.scheduleKind == "on-exit" }
  val watchedFolder = job.scheduleCwd
  val command = job.payloadKind == "command"
  val run = if (taskFolder == null) nativeString("Run \${command}.", task) else nativeString("Run \${command} in \${folder}.", task, taskFolder)
  if (watched == null) {
    return if (command) emphasize(run, listOf(task)) else AnnotatedString(task.ifEmpty { nativeString("No instructions") })
  }
  val trigger = if (watchedFolder == null) nativeString("When \${command} exits:", watched) else nativeString("When \${command} exits in \${folder}:", watched, watchedFolder)
  if (!command) return emphasize("$trigger\n\n$task", listOf(watched))
  val sentence =
    if (watchedFolder != null && taskFolder != null) {
      nativeString("When \${watched} exits in \${watchedFolder}, run \${command} in \${folder}.", watched, watchedFolder, task, taskFolder)
    } else {
      "$trigger $run"
    }
  return emphasize(sentence, listOf(watched, task))
}

internal fun cronCommandName(argv: List<String>): String? {
  val target = argv.getOrNull(1)?.takeIf { !it.startsWith("-") && it.substringAfterLast('/').contains('.') } ?: argv.firstOrNull()
  return target?.substringAfterLast('/')?.takeIf { it.isNotBlank() }
}

private fun emphasize(
  text: String,
  parts: List<String>,
): AnnotatedString =
  buildAnnotatedString {
    append(text)
    var from = 0
    parts.filter { it.isNotEmpty() }.forEach { part ->
      val start = text.indexOf(part, from)
      if (start >= 0) {
        from = start + part.length
        addStyle(SpanStyle(fontWeight = FontWeight.Bold), start, from)
      }
    }
  }
