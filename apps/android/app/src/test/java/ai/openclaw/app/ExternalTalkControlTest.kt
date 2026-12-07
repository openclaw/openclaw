package ai.openclaw.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ExternalTalkControlTest {
  private var enabled = true
  private var locked = false
  private var talkActive = false
  private var now = 100_000L
  private var stops = 0
  private var hints = 0
  private val logs = mutableListOf<String>()

  private val control =
    ExternalTalkControl(
      controlEnabled = { enabled },
      deviceLocked = { locked },
      talkActive = { talkActive },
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
    assertTrue(control.takePendingStart())
    talkActive = true
  }

  @Test
  fun acceptedStartWaitsForTheChatScreenAndIsTakenOnce() {
    assertEquals(ExternalTalkAction.Start, control.handle(TalkLaunchCommand.Start))
    assertTrue(control.pendingStart.value)

    assertTrue(control.takePendingStart())
    assertFalse(control.pendingStart.value)
    assertFalse(control.takePendingStart())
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
    assertFalse(control.takePendingStart())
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
  fun toggleNeverStartsASecondTimeWhileTheFirstStartIsStillInFlight() {
    assertEquals(ExternalTalkAction.Start, control.handle(TalkLaunchCommand.Toggle))
    // The chat screen took the start over, but Talk is not up yet (microphone prompt is showing).
    assertTrue(control.takePendingStart())

    now += 2_000
    assertEquals(ExternalTalkAction.Stop, control.handle(TalkLaunchCommand.Toggle))
    now += 2_000
    assertEquals(ExternalTalkAction.Stop, control.handle(TalkLaunchCommand.Toggle))
    assertFalse(control.pendingStart.value)
    assertEquals(0, stops)

    now = 100_000L + EXTERNAL_TALK_TOGGLE_GUARD_MS + 1
    assertEquals(ExternalTalkAction.Start, control.handle(TalkLaunchCommand.Toggle))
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
    assertTrue(control.takePendingStart())
  }

  @Test
  fun pendingStartIsOnlyTakenWhileFreshAllowedAndUnlocked() {
    control.handle(TalkLaunchCommand.Start)
    now += EXTERNAL_TALK_START_MAX_WAIT_MS + 1
    assertFalse(control.takePendingStart())
    assertFalse(control.pendingStart.value)

    control.handle(TalkLaunchCommand.Start)
    enabled = false
    assertFalse(control.takePendingStart())

    enabled = true
    now += EXTERNAL_TALK_START_MAX_WAIT_MS + 1
    control.handle(TalkLaunchCommand.Start)
    locked = true
    assertFalse(control.takePendingStart())
    assertFalse(control.pendingStart.value)
  }

  @Test
  fun cancelPendingStartDropsTheWaitingStart() {
    control.handle(TalkLaunchCommand.Start)

    control.cancelPendingStart()

    assertFalse(control.pendingStart.value)
    assertFalse(control.takePendingStart())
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
    assertEquals(2, hints)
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
    assertFalse(control.takePendingStart())
  }
}
