package ai.openclaw.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TalkControlPolicyTest {
  private fun decide(
    command: TalkLaunchCommand,
    controlEnabled: Boolean = true,
    talkActiveOrPending: Boolean = false,
    deviceLocked: Boolean = false,
    lastExternalStartAtMs: Long? = null,
    nowMs: Long = 100_000,
  ) = decideExternalTalkAction(
    command = command,
    controlEnabled = controlEnabled,
    talkActiveOrPending = talkActiveOrPending,
    deviceLocked = deviceLocked,
    lastExternalStartAtMs = lastExternalStartAtMs,
    nowMs = nowMs,
  )

  @Test
  fun everyCommandIsRejectedWhileTheSettingIsOff() {
    for (command in TalkLaunchCommand.entries) {
      assertEquals(ExternalTalkAction.RejectedDisabled, decide(command, controlEnabled = false))
      assertEquals(ExternalTalkAction.RejectedDisabled, decide(command, controlEnabled = false, talkActiveOrPending = true))
    }
  }

  @Test
  fun commandsWorkOnceTheSettingIsOn() {
    assertEquals(ExternalTalkAction.Start, decide(TalkLaunchCommand.Start))
    assertEquals(ExternalTalkAction.Start, decide(TalkLaunchCommand.Toggle))
    assertEquals(ExternalTalkAction.Stop, decide(TalkLaunchCommand.Stop, talkActiveOrPending = true))
    assertEquals(ExternalTalkAction.Stop, decide(TalkLaunchCommand.Toggle, talkActiveOrPending = true))
  }

  @Test
  fun startAndStopAreIdempotent() {
    assertEquals(ExternalTalkAction.AlreadyActive, decide(TalkLaunchCommand.Start, talkActiveOrPending = true))
    // Stop with nothing running clears at most a stale pending start; the caller treats it as a no-op.
    assertEquals(ExternalTalkAction.Stop, decide(TalkLaunchCommand.Stop, talkActiveOrPending = false))
  }

  @Test
  fun startsAreRejectedOnALockedPhoneButStopStillWorks() {
    assertEquals(ExternalTalkAction.RejectedLocked, decide(TalkLaunchCommand.Start, deviceLocked = true))
    assertEquals(ExternalTalkAction.RejectedLocked, decide(TalkLaunchCommand.Toggle, deviceLocked = true))
    assertEquals(ExternalTalkAction.Stop, decide(TalkLaunchCommand.Stop, deviceLocked = true, talkActiveOrPending = true))
    assertEquals(ExternalTalkAction.Stop, decide(TalkLaunchCommand.Toggle, deviceLocked = true, talkActiveOrPending = true))
  }

  @Test
  fun toggleSoonAfterAnExternalStartNeverStartsAgain() {
    val startedAt = 100_000L
    // Talk did not come up (yet): still no second start.
    assertEquals(ExternalTalkAction.Stop, decide(TalkLaunchCommand.Toggle, lastExternalStartAtMs = startedAt, nowMs = startedAt + 1))
    assertEquals(
      ExternalTalkAction.Stop,
      decide(TalkLaunchCommand.Toggle, lastExternalStartAtMs = startedAt, nowMs = startedAt + EXTERNAL_TALK_TOGGLE_GUARD_MS),
    )
    // Talk is running or the start is pending: toggle stops it.
    assertEquals(ExternalTalkAction.Stop, decide(TalkLaunchCommand.Toggle, talkActiveOrPending = true, lastExternalStartAtMs = startedAt, nowMs = startedAt + 2_000))
    // After the window a toggle on idle Talk starts again.
    assertEquals(
      ExternalTalkAction.Start,
      decide(TalkLaunchCommand.Toggle, lastExternalStartAtMs = startedAt, nowMs = startedAt + EXTERNAL_TALK_TOGGLE_GUARD_MS + 1),
    )
  }

  @Test
  fun explicitStartIsNotBlockedByTheToggleWindow() {
    assertEquals(ExternalTalkAction.Start, decide(TalkLaunchCommand.Start, lastExternalStartAtMs = 100_000, nowMs = 101_000))
  }

  @Test
  fun toggleWindowNeedsAPriorExternalStart() {
    assertFalse(isWithinExternalTalkToggleGuard(lastExternalStartAtMs = null, nowMs = 5_000))
    assertTrue(isWithinExternalTalkToggleGuard(lastExternalStartAtMs = 5_000, nowMs = 5_000))
    assertFalse(isWithinExternalTalkToggleGuard(lastExternalStartAtMs = 5_000, nowMs = 5_001 + EXTERNAL_TALK_TOGGLE_GUARD_MS))
  }
}
