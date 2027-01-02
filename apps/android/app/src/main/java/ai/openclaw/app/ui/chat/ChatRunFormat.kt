package ai.openclaw.app.ui.chat

import ai.openclaw.app.i18n.nativeString
import java.math.RoundingMode
import java.text.NumberFormat
import java.util.Locale
import kotlin.math.roundToLong

private enum class ChatDurationUnit {
  Day,
  Hour,
  Minute,
  Second,
}

private val chatDurationUnits =
  listOf(
    86_400L to ChatDurationUnit.Day,
    3_600L to ChatDurationUnit.Hour,
    60L to ChatDurationUnit.Minute,
    1L to ChatDurationUnit.Second,
  )

private fun chatDurationParts(durationMs: Long): List<Pair<Long, ChatDurationUnit>> {
  var remaining = (durationMs.coerceAtLeast(1_000L) / 1_000.0).roundToLong().coerceAtLeast(1L)
  return buildList {
    for ((seconds, unit) in chatDurationUnits) {
      if (size == 2) break
      val count = remaining / seconds
      if (count > 0L) {
        add(count to unit)
        remaining %= seconds
      }
    }
  }
}

/** Two nonzero units at most, such as 2s or 1m 5s. */
internal fun formatChatDurationCompact(durationMs: Long): String =
  chatDurationParts(durationMs).joinToString(" ") { (count, unit) ->
    when (unit) {
      ChatDurationUnit.Day -> nativeString("\${days}d", count)
      ChatDurationUnit.Hour -> nativeString("\${hours}h", count)
      ChatDurationUnit.Minute -> nativeString("\${minutes}m", count)
      ChatDurationUnit.Second -> nativeString("\${seconds}s", count)
    }
  }

internal fun formatCompactTokenCount(
  count: Long,
  locale: Locale = Locale.getDefault(),
): String {
  val decimalFormat =
    NumberFormat.getNumberInstance(locale).apply {
      isGroupingUsed = false
      minimumFractionDigits = 0
      maximumFractionDigits = 1
      roundingMode = RoundingMode.HALF_UP
    }

  return when {
    count >= 999_950L -> {
      nativeString("\${decimal(count / 1_000_000.0)}M", decimalFormat.format(count / 1_000_000.0))
    }

    count >= 1_000L -> {
      nativeString("\${thousands}k", decimalFormat.format(count / 1_000.0))
    }

    else -> {
      count.toString()
    }
  }
}
