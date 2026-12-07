package ai.openclaw.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ExternalTalkControlTest {
  private var enabled = true
  private var locked = false
  private var talkActive = false
  private var now = 100_000L
  private var micBusy = false
  private var epoch = 0L
  private val expirations = mutableListOf<() -> Unit>()
  private var stops = 0
  private var hints = 0
  private val logs = mutableListOf<String>()

  private val control =
    ExternalTalkControl(
      controlEnabled = { enabled },
      deviceLocked = { locked },
      talkActive = { talkActive },
      startExternalTalk = {
        if (micBusy) {
          null
        } else {
          talkActive = true
          ++epoch
        }
      },
      stopExternalTalk = { id ->
        if (epoch == id) {
          stops++
          talkActive = false
        }
      },
      scheduleExpiry = { expirations.add(it) },
      stopTalk = {
        stops += 1
        talkActive = false
      },
      showDisabledHint = { hints += 1 },
      log = { message -> logs.add(message) },
      nowMs = { now },
    )

  /** The chat screen takes the pending start over and Talk comes up. */
  private fun chatScreenStartsTalk() {
    assertTrue(control.activatePendingStart(checkNotNull(control.claimPendingStart()), foreground = true))
  }

  @Test
  fun acceptedStartWaitsForTheChatScreenAndIsTakenOnce() {
    assertEquals(ExternalTalkAction.Start, control.handle(TalkLaunchCommand.Start))
    assertTrue(control.pendingStart.value)

    checkNotNull(control.claimPendingStart())
    assertFalse(control.pendingStart.value)
    assertNull(control.claimPendingStart())
  }

  @Test
  fun secondStartWhileTheFirstIsPendingOrRunningDoesNothing() {
    assertEquals(ExternalTalkAction.Start, control.handle(TalkLaunchCommand.Start))
    assertEquals(ExternalTalkAction.AlreadyActive, control.handle(TalkLaunchCommand.Start))

    chatScreenStartsTalk()

    assertEquals(ExternalTalkAction.AlreadyActive, control.handle(TalkLaunchCommand.Start))
    assertFalse(control.pendingStart.value)
    assertEquals(0, stops)
  }

  @Test
  fun stopDropsAStartThatStillWaitsForTheChatScreen() {
    control.handle(TalkLaunchCommand.Start)

    assertEquals(ExternalTalkAction.Stop, control.handle(TalkLaunchCommand.Stop))

    assertFalse(control.pendingStart.value)
    assertNull(control.claimPendingStart())
    // Talk never ran, so there is nothing to hang up.
    assertEquals(0, stops)
  }

  @Test
  fun stopHangsUpARunningOrStartingTalk() {
    control.handle(TalkLaunchCommand.Start)
    chatScreenStartsTalk()

    assertEquals(ExternalTalkAction.Stop, control.handle(TalkLaunchCommand.Stop))

    assertEquals(1, stops)
    assertFalse(talkActive)
  }

  @Test
  fun stopWithNothingRunningNeverTouchesTheMicrophone() {
    assertEquals(ExternalTalkAction.Stop, control.handle(TalkLaunchCommand.Stop))
    assertEquals(ExternalTalkAction.Stop, control.handle(TalkLaunchCommand.Stop))

    // The hang-up path also ends dictation, so it must only run while Talk is on.
    assertEquals(0, stops)
  }

  @Test
  fun oneButtonCanStartStopAndStartAgainWithinTheGuardWindow() {
    assertEquals(ExternalTalkAction.Start, control.handle(TalkLaunchCommand.Toggle))
    chatScreenStartsTalk()

    now += 3_000
    assertEquals(ExternalTalkAction.Stop, control.handle(TalkLaunchCommand.Toggle))
    assertEquals(1, stops)

    // The stop above ended the external start, so the guard no longer applies.
    now += 3_000
    assertEquals(ExternalTalkAction.Start, control.handle(TalkLaunchCommand.Toggle))
    assertTrue(control.pendingStart.value)
  }

  @Test
  fun permissionGrantAfterStopCannotStartTalkOrConsumeANewerRequest() {
    control.handle(TalkLaunchCommand.Start)
    val dismissed = checkNotNull(control.claimPendingStart())
    control.handle(TalkLaunchCommand.Stop)
    control.handle(TalkLaunchCommand.Toggle)
    val current = checkNotNull(control.claimPendingStart())

    assertFalse(control.activatePendingStart(dismissed, foreground = true))
    assertFalse(talkActive)
    expirations.first().invoke()
    assertTrue(control.activatePendingStart(current, foreground = true))
  }

  @Test
  fun unclaimedRequestExpiresWithoutAnotherCommand() {
    control.handle(TalkLaunchCommand.Start)
    now += EXTERNAL_TALK_START_MAX_WAIT_MS + 1
    expirations.single().invoke()
    assertFalse(control.pendingStart.value)
  }

  @Test
  fun permissionGrantRechecksForegroundAgeSettingAndLock() {
    for (reason in listOf("background", "timeout", "disabled", "locked")) {
      locked = false
      enabled = true
      control.handle(TalkLaunchCommand.Start)
      val id = checkNotNull(control.claimPendingStart())
      when (reason) {
        "timeout" -> now += EXTERNAL_TALK_START_MAX_WAIT_MS + 1
        "disabled" -> enabled = false
        "locked" -> locked = true
      }
      assertFalse(control.activatePendingStart(id, foreground = reason != "background"))
      assertFalse(talkActive)
    }
  }

  @Test
  fun busyMicrophoneDropsAndLogsExternalStart() {
    control.handle(TalkLaunchCommand.Start)
    micBusy = true
    assertFalse(control.activatePendingStart(checkNotNull(control.claimPendingStart()), foreground = true))
    assertTrue(logs.single().contains("microphone"))
    assertEquals(ExternalTalkAction.Start, control.handle(TalkLaunchCommand.Toggle))
  }

  @Test
  fun disablingControlStopsOnlyTheExternallyStartedSession() {
    control.handle(TalkLaunchCommand.Start)
    chatScreenStartsTalk()
    control.onControlDisabled()
    assertEquals(1, stops)
    control.handle(TalkLaunchCommand.Toggle)
    chatScreenStartsTalk()
    epoch++ // User ended the external session and started another manually.
    control.onControlDisabled()
    assertEquals(1, stops)
    assertTrue(talkActive)
  }

  @Test
  fun doublePressCancelsTheStartAndAThirdPressStartsAgain() {
    assertEquals(ExternalTalkAction.Start, control.handle(TalkLaunchCommand.Toggle))
    now += 300
    assertEquals(ExternalTalkAction.Stop, control.handle(TalkLaunchCommand.Toggle))
    assertFalse(control.pendingStart.value)

    now += 300
    assertEquals(ExternalTalkAction.Start, control.handle(TalkLaunchCommand.Toggle))
  }

  @Test
  fun startNobodyTookOverDoesNotBlockLaterRequests() {
    assertEquals(ExternalTalkAction.Start, control.handle(TalkLaunchCommand.Start))

    // The chat screen never appeared (onboarding, gateway setup).
    now += EXTERNAL_TALK_START_MAX_WAIT_MS + 1
    assertEquals(ExternalTalkAction.Start, control.handle(TalkLaunchCommand.Start))
    checkNotNull(control.claimPendingStart())
  }

  @Test
  fun pendingStartIsOnlyTakenWhileFreshAllowedAndUnlocked() {
    control.handle(TalkLaunchCommand.Start)
    now += EXTERNAL_TALK_START_MAX_WAIT_MS + 1
    assertNull(control.claimPendingStart())
    assertFalse(control.pendingStart.value)

    control.handle(TalkLaunchCommand.Start)
    enabled = false
    assertNull(control.claimPendingStart())

    enabled = true
    now += EXTERNAL_TALK_START_MAX_WAIT_MS + 1
    control.handle(TalkLaunchCommand.Start)
    locked = true
    assertNull(control.claimPendingStart())
    assertFalse(control.pendingStart.value)
  }

  @Test
  fun cancelPendingStartDropsTheWaitingStart() {
    control.handle(TalkLaunchCommand.Start)

    control.cancelPendingStart()

    assertFalse(control.pendingStart.value)
    assertNull(control.claimPendingStart())
  }

  @Test
  fun nothingHappensWhileTheSettingIsOffAndTheHintIsNotRepeatedForEveryRequest() {
    enabled = false
    talkActive = true

    for (command in TalkLaunchCommand.entries) {
      assertEquals(ExternalTalkAction.RejectedDisabled, control.handle(command))
    }

    assertEquals(0, stops)
    assertFalse(control.pendingStart.value)
    assertEquals(1, hints)
    assertEquals(TalkLaunchCommand.entries.size, logs.size)

    now += EXTERNAL_TALK_DISABLED_HINT_INTERVAL_MS + 1
    assertEquals(ExternalTalkAction.RejectedDisabled, control.handle(TalkLaunchCommand.Stop))
    assertEquals(1, hints)
  }

  @Test
  fun lockedPhoneDropsStartsButStillStopsTalk() {
    locked = true

    assertEquals(ExternalTalkAction.RejectedLocked, control.handle(TalkLaunchCommand.Start))
    assertEquals(ExternalTalkAction.RejectedLocked, control.handle(TalkLaunchCommand.Toggle))
    assertFalse(control.pendingStart.value)
    assertEquals(0, hints)

    talkActive = true
    assertEquals(ExternalTalkAction.Stop, control.handle(TalkLaunchCommand.Stop))
    assertEquals(1, stops)

    // Dropped, not queued: unlocking later starts nothing.
    locked = false
    assertNull(control.claimPendingStart())
  }
}
