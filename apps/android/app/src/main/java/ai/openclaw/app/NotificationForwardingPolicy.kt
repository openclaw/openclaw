package ai.openclaw.app

import java.time.Instant
import java.time.ZoneId
import java.util.Locale

private val nativeChannelNotificationPackages =
  setOf(
    "com.discord",
    "com.whatsapp",
    "com.whatsapp.w4b",
    "org.telegram.messenger",
    "org.telegram.messenger.web",
    "org.thunderdog.challegram",
    "org.thoughtcrime.securesms",
  )

/** Package-filter mode used before notification events are forwarded to the gateway. */
enum class NotificationPackageFilterMode(
  val rawValue: String,
) {
  Allowlist("allowlist"),
  Blocklist("blocklist"),
  ;

  companion object {
    /** Parses persisted filter mode text, defaulting to blocklist for safer forwarding. */
    fun fromRawValue(raw: String?): NotificationPackageFilterMode = entries.firstOrNull { it.rawValue == raw?.trim()?.lowercase() } ?: Blocklist
  }
}

/** Runtime policy used before forwarding notification events to a node session. */
internal data class NotificationForwardingPolicy(
  val enabled: Boolean,
  val mode: NotificationPackageFilterMode,
  val packages: Set<String>,
  val quietHoursEnabled: Boolean,
  val quietStart: String,
  val quietEnd: String,
  val maxEventsPerMinute: Int,
  val sessionKey: String?,
  val selfPackageName: String = "",
)

/** Applies the operator-configured package allow/block list after trimming input. */
internal fun NotificationForwardingPolicy.allowsPackage(packageName: String): Boolean {
  val normalized = packageName.trim()
  if (normalized.isEmpty()) return false
  if (normalized == selfPackageName.trim()) return false
  // Native channel sessions own these messages. Forwarding their notifications creates an
  // unbound duplicate that can be answered from the wrong conversation.
  if (normalized in nativeChannelNotificationPackages) return false
  return when (mode) {
    NotificationPackageFilterMode.Allowlist -> packages.contains(normalized)
    NotificationPackageFilterMode.Blocklist -> !packages.contains(normalized)
  }
}

/** Returns true for both same-day and overnight quiet-hour windows. */
internal fun NotificationForwardingPolicy.isWithinQuietHours(
  nowEpochMs: Long,
  zoneId: ZoneId = ZoneId.systemDefault(),
): Boolean {
  if (!quietHoursEnabled) return false
  val startMinutes = parseLocalHourMinute(quietStart) ?: return false
  val endMinutes = parseLocalHourMinute(quietEnd) ?: return false
  if (startMinutes == endMinutes) return true
  val now =
    Instant
      .ofEpochMilli(nowEpochMs)
      .atZone(zoneId)
      .toLocalTime()
  val nowMinutes = now.hour * 60 + now.minute
  return if (startMinutes < endMinutes) {
    nowMinutes in startMinutes until endMinutes
  } else {
    nowMinutes >= startMinutes || nowMinutes < endMinutes
  }
}

private val localHourMinuteRegex = Regex("""^([01]\d|2[0-3]):([0-5]\d)$""")

/** Normalizes persisted or user-entered local times to strict HH:mm form. */
internal fun normalizeLocalHourMinute(raw: String): String? = raw.trim().takeIf(localHourMinuteRegex::matches)

/** Converts strict local HH:mm text to minutes since midnight for window checks. */
internal fun parseLocalHourMinute(raw: String): Int? {
  val normalized = normalizeLocalHourMinute(raw) ?: return null
  val (hour, minute) = normalized.split(':')
  return hour.toInt() * 60 + minute.toInt()
}

/** Formats an hour and minute as strict local HH:mm text. */
internal fun formatLocalHourMinute(
  hour: Int,
  minute: Int,
): String {
  require(hour in 0..23)
  require(minute in 0..59)
  return String.format(Locale.ROOT, "%02d:%02d", hour, minute)
}

/** Fixed-window limiter that bounds notification bursts per wall-clock minute. */
internal class NotificationBurstLimiter {
  private val lock = Any()
  private var windowStartMs: Long = -1L
  private var eventsInWindow: Int = 0

  /** Returns true when the current minute bucket still has forwarding capacity. */
  fun allow(
    nowEpochMs: Long,
    maxEventsPerMinute: Int,
  ): Boolean {
    if (maxEventsPerMinute <= 0) return false
    // Align all callers to the same minute bucket so concurrent notifications
    // share the quota even when they arrive with slightly different timestamps.
    val currentWindow = nowEpochMs - (nowEpochMs % 60_000L)
    synchronized(lock) {
      if (currentWindow != windowStartMs) {
        windowStartMs = currentWindow
        eventsInWindow = 0
      }
      if (eventsInWindow >= maxEventsPerMinute) return false
      eventsInWindow += 1
      return true
    }
  }
}
