package ai.openclaw.app

import ai.openclaw.app.i18n.nativeString
import android.app.KeyguardManager
import android.content.Context
import android.util.Log
import android.widget.Toast
import androidx.annotation.MainThread
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow

private const val TALK_CONTROL_LOG_TAG = "OpenClawTalkControl"

/** Outcome of an external Talk control request (START_TALK, STOP_TALK, TOGGLE_TALK). */
internal enum class ExternalTalkAction {
  /** Start Talk through the chat screen's Talk launcher. */
  Start,

  /** Stop Talk and drop a pending external start; nothing happens when neither exists. */
  Stop,

  /** Talk is already running or about to start; a second start does nothing. */
  AlreadyActive,

  /** The user has not turned on "Allow other apps to control Talk". */
  RejectedDisabled,

  /** The phone is locked; starts are dropped, never queued until unlock. */
  RejectedLocked,
}

/**
 * A TOGGLE_TALK this soon after an external start never starts Talk again, unless an external stop
 * ended that start in between. It covers a car button pressed twice, or a toggle that arrives while
 * the first start still shows the microphone prompt, when Talk does not look active yet.
 */
internal const val EXTERNAL_TALK_TOGGLE_GUARD_MS = 15_000L

/** Covers a cold start into chat; anything slower is no longer the moment the user asked for Talk. */
internal const val EXTERNAL_TALK_START_MAX_WAIT_MS = 15_000L

/** The "turn the setting on" toast is shown at most this often, however often another app retries. */
internal const val EXTERNAL_TALK_DISABLED_HINT_INTERVAL_MS = 10_000L

/**
 * Decides what an external Talk control request does. Pure so the rules can be unit tested:
 * - Nothing works unless the user turned the setting on, including STOP.
 * - START and STOP are idempotent.
 * - TOGGLE within [EXTERNAL_TALK_TOGGLE_GUARD_MS] of the last external start is a stop (or nothing).
 * - A start on a locked phone is rejected. STOP still works on a locked phone.
 *
 * [talkActiveOrPending] is true while Talk runs or an external start waits for the chat screen.
 * [lastExternalStartAtMs] is null when no external start is in flight: none was accepted in this
 * process, or an external stop has ended the last one.
 */
internal fun decideExternalTalkAction(
  command: TalkLaunchCommand,
  controlEnabled: Boolean,
  talkActiveOrPending: Boolean,
  deviceLocked: Boolean,
  lastExternalStartAtMs: Long?,
  nowMs: Long,
): ExternalTalkAction {
  if (!controlEnabled) return ExternalTalkAction.RejectedDisabled
  val wantsStart =
    when (command) {
      TalkLaunchCommand.Start -> true
      TalkLaunchCommand.Stop -> false
      TalkLaunchCommand.Toggle -> !talkActiveOrPending && !isWithinExternalTalkToggleGuard(lastExternalStartAtMs, nowMs)
    }
  if (!wantsStart) return ExternalTalkAction.Stop
  if (deviceLocked) return ExternalTalkAction.RejectedLocked
  if (talkActiveOrPending) return ExternalTalkAction.AlreadyActive
  return ExternalTalkAction.Start
}

internal fun isWithinExternalTalkToggleGuard(
  lastExternalStartAtMs: Long?,
  nowMs: Long,
): Boolean = lastExternalStartAtMs != null && nowMs - lastExternalStartAtMs in 0..EXTERNAL_TALK_TOGGLE_GUARD_MS

internal fun isExternalTalkStartFresh(
  requestedAtMs: Long,
  nowMs: Long,
): Boolean = nowMs - requestedAtMs in 0..EXTERNAL_TALK_START_MAX_WAIT_MS

/**
 * Whether the chat screen may take over a pending external Talk start now. After a cold start the chat
 * appears before the Gateway connection is up, and the runtime silently drops a Talk start during that
 * handoff, so the request waits for the connection (its freshness window still applies).
 */
internal fun canTakeExternalTalkStart(
  pending: Boolean,
  gatewayConnected: Boolean,
  gatewayHandoffPending: Boolean,
): Boolean = pending && gatewayConnected && !gatewayHandoffPending

/**
 * Process-wide state of Talk control by other apps, owned by [NodeApp]. [TalkControlActivity] and the
 * STOP_TALK broadcast go through the same instance, so a broadcast can also drop a start that still
 * waits for the chat screen, and both see the same toggle guard. Main thread only.
 *
 * Android access comes in through the constructor so the rules stay unit-testable on the JVM.
 * [talkActive] must already be true while a Talk start is in progress, not only once audio runs.
 */
internal class ExternalTalkControl(
  private val controlEnabled: () -> Boolean,
  private val deviceLocked: () -> Boolean,
  private val talkActive: () -> Boolean,
  private val startExternalTalk: () -> Long?,
  private val stopExternalTalk: (Long) -> Unit,
  private val scheduleExpiry: (() -> Unit) -> Unit,
  private val stopTalk: () -> Unit,
  private val showDisabledHint: () -> Unit,
  private val log: (String) -> Unit,
  private val nowMs: () -> Long,
) {
  private val pendingStartMutable = MutableStateFlow(false)
  private var nextId = 0L
  private var pendingId: Long? = null
  private var externalSession: Long? = null
  private var lastStartAtMs: Long? = null
  private var lastDisabledHintAtMs: Long? = null

  /** True while an accepted external start waits for the chat screen to run the Talk launcher. */
  val pendingStart: StateFlow<Boolean> = pendingStartMutable

  /** Applies one external request and returns what was decided, so the caller can bring OpenClaw to the front. */
  @MainThread
  fun handle(command: TalkLaunchCommand): ExternalTalkAction {
    val now = nowMs()
    dropStalePendingStart(now)
    val active = talkActive()
    val pending = pendingId != null
    val action =
      decideExternalTalkAction(
        command = command,
        controlEnabled = controlEnabled(),
        talkActiveOrPending = active || pending,
        deviceLocked = deviceLocked(),
        lastExternalStartAtMs = lastStartAtMs,
        nowMs = now,
      )
    when (action) {
      ExternalTalkAction.Start -> {
        lastStartAtMs = now
        val id = ++nextId
        pendingId = id
        pendingStartMutable.value = true
        scheduleExpiry { cancelPendingStart(id) }
      }

      ExternalTalkAction.Stop -> {
        cancelPendingStart()
        externalSession = null
        // Same path as the in-app hang-up button. Only called while Talk is on or starting, so a
        // stop from another app never ends dictation or another microphone mode.
        if (active) stopTalk()
        if (active || pending) lastStartAtMs = null
      }

      ExternalTalkAction.AlreadyActive -> {
        // Talk is already on or starting; nothing to change.
      }

      ExternalTalkAction.RejectedDisabled -> {
        log("Ignored external Talk control: Allow other apps to control Talk is off")
        val lastHintAtMs = lastDisabledHintAtMs
        if (command != TalkLaunchCommand.Stop && (lastHintAtMs == null || now - lastHintAtMs !in 0..EXTERNAL_TALK_DISABLED_HINT_INTERVAL_MS)) {
          lastDisabledHintAtMs = now
          showDisabledHint()
        }
      }

      ExternalTalkAction.RejectedLocked -> {
        log("Ignored external Talk start: device is locked")
      }
    }
    return action
  }

  /** Claim delivery once, but retain the ID across the microphone permission dialog. */
  @MainThread
  fun claimPendingStart(): Long? {
    dropStalePendingStart(nowMs())
    if (!pendingStartMutable.value) return null
    if (!controlEnabled() || deviceLocked()) {
      cancelPendingStart()
      return null
    }
    pendingStartMutable.value = false
    return pendingId
  }

  @MainThread
  fun activatePendingStart(
    id: Long,
    foreground: Boolean,
  ): Boolean {
    dropStalePendingStart(nowMs())
    if (pendingId != id || pendingStartMutable.value) return false
    if (!foreground || !controlEnabled() || deviceLocked() || talkActive()) {
      cancelPendingStart()
      return false
    }
    pendingId = null
    externalSession = startExternalTalk()
    if (externalSession == null) {
      log("Dropped external Talk start: microphone unavailable or capture ownership changed")
      lastStartAtMs = null
    }
    return externalSession != null
  }

  @MainThread
  fun cancelPendingStart(id: Long) {
    if (pendingId == id) cancelPendingStart()
  }

  @MainThread
  fun cancelPendingStart() {
    if (pendingId != null) lastStartAtMs = null
    pendingId = null
    pendingStartMutable.value = false
  }

  @MainThread
  fun onControlDisabled() {
    cancelPendingStart()
    lastStartAtMs = null
    externalSession?.let(stopExternalTalk)
    externalSession = null
  }

  private fun dropStalePendingStart(now: Long) {
    val acceptedAt = lastStartAtMs ?: return
    if (pendingId != null && !isExternalTalkStartFresh(acceptedAt, now)) cancelPendingStart()
  }
}

/**
 * Talk counts as running from the moment it is requested: the runtime switches [NodeRuntime.voiceCaptureMode]
 * at once, but [NodeRuntime.talkModeEnabled] only turns true after the previous capture has wound down.
 * A STOP_TALK or TOGGLE_TALK that arrives in between must still end that start.
 */
internal fun NodeRuntime.isTalkRunningOrStarting(): Boolean = talkModeEnabled.value || voiceCaptureMode.value == VoiceCaptureMode.TalkMode

internal fun logExternalTalkControl(message: String) {
  Log.i(TALK_CONTROL_LOG_TAG, message)
}

/**
 * Tells the user why the button in another app did nothing, and where to turn the feature on. A text
 * toast needs no microphone and no foreground, so it also works from the STOP_TALK broadcast.
 */
internal fun showExternalTalkControlDisabledHint(context: Context) {
  Toast
    .makeText(
      context.applicationContext,
      nativeString("Settings → Voice: turn on “Allow other apps to control Talk”."),
      Toast.LENGTH_SHORT,
    ).show()
}

/**
 * True while the lock screen is showing or the device is locked. External starts check this right
 * before Talk would start, because an Activity started from a locked phone waits behind the lock screen.
 */
internal fun isDeviceLockedForExternalTalk(context: Context): Boolean {
  val keyguard = context.getSystemService(KeyguardManager::class.java) ?: return true
  return keyguard.isKeyguardLocked || keyguard.isDeviceLocked
}
