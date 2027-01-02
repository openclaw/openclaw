package ai.openclaw.app.ui

import ai.openclaw.app.VoiceCaptureMode
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.ZoneId
import java.util.Locale

class HealthLogsSettingsScreenTest {
  @Test
  fun voiceReadinessUsesTypedCaptureMode() {
    assertTrue(
      voiceRuntimeReady(
        voiceCaptureMode = VoiceCaptureMode.ManualMic,
        talkModeEnabled = false,
        talkModeListening = false,
        talkModeSpeaking = false,
        talkAwaitingAgent = false,
      ),
    )
  }

  @Test
  fun voiceReadinessIncludesTransientTalkActivity() {
    assertTrue(
      voiceRuntimeReady(
        voiceCaptureMode = VoiceCaptureMode.Off,
        talkModeEnabled = false,
        talkModeListening = false,
        talkModeSpeaking = false,
        talkAwaitingAgent = true,
      ),
    )
  }

  @Test
  fun voiceReadinessIsFalseWhenTypedRuntimeIsInactive() {
    assertFalse(
      voiceRuntimeReady(
        voiceCaptureMode = VoiceCaptureMode.Off,
        talkModeEnabled = false,
        talkModeListening = false,
        talkModeSpeaking = false,
        talkAwaitingAgent = false,
      ),
    )
  }

  @Test
  fun logTimesFollowThePhoneAndUnknownFormatsStayAsSent() {
    val zone = ZoneId.of("America/Sao_Paulo")
    assertEquals("9:40:26 AM", logTimeLabel("2026-12-31T12:40:26.120Z", use24Hour = false, locale = Locale.US, zone = zone))
    assertEquals("09:40:26", logTimeLabel("2026-12-31T09:40:26-03:00", use24Hour = true, locale = Locale.US, zone = zone))
    assertEquals("just now", logTimeLabel("just now", use24Hour = false, locale = Locale.US, zone = zone))
  }
}
