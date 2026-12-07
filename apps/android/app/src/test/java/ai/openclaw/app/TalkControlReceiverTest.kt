package ai.openclaw.app

import android.content.Intent
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowToast

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "en-rUS")
class TalkControlReceiverTest {
  private lateinit var app: NodeApp

  @Before
  fun setUp() {
    app = RuntimeEnvironment.getApplication() as NodeApp
  }

  @After
  fun tearDown() {
    app.prefs.setTalkExternalControlEnabled(false)
  }

  @Test
  fun stopBroadcastShowsTheSettingHintWhileTalkControlIsOff() {
    app.prefs.setTalkExternalControlEnabled(false)

    TalkControlReceiver().onReceive(app, Intent(actionStopTalk))

    assertEquals(
      "Another app tried to control Talk. To allow this, turn on Settings → Voice → Allow other apps to control Talk.",
      ShadowToast.getTextOfLatestToast(),
    )
    assertNull(app.peekRuntime())
  }

  @Test
  fun repeatedStopBroadcastsShowTheSettingHintOnlyOnce() {
    app.prefs.setTalkExternalControlEnabled(false)

    repeat(3) { TalkControlReceiver().onReceive(app, Intent(actionStopTalk)) }

    assertEquals(1, ShadowToast.shownToastCount())
  }

  @Test
  fun stopBroadcastNeverCreatesARuntimeWhileTalkControlIsOn() {
    app.prefs.setTalkExternalControlEnabled(true)

    TalkControlReceiver().onReceive(app, Intent(actionStopTalk))

    assertNull(ShadowToast.getLatestToast())
    assertNull(app.peekRuntime())
  }

  @Test
  fun stopBroadcastDropsAStartThatStillWaitsForTheChatScreen() {
    app.prefs.setTalkExternalControlEnabled(true)
    assertEquals(ExternalTalkAction.Start, app.externalTalkControl.handle(TalkLaunchCommand.Start))
    assertTrue(app.externalTalkControl.pendingStart.value)

    TalkControlReceiver().onReceive(app, Intent(actionStopTalk))

    assertFalse(app.externalTalkControl.pendingStart.value)
    assertFalse(app.externalTalkControl.takePendingStart())
    assertNull(app.peekRuntime())
  }

  @Test
  fun otherActionsSentToTheReceiverAreIgnored() {
    app.prefs.setTalkExternalControlEnabled(true)
    app.externalTalkControl.handle(TalkLaunchCommand.Start)

    TalkControlReceiver().onReceive(app, Intent(actionStartTalk))
    TalkControlReceiver().onReceive(app, Intent(actionToggleTalk))

    assertTrue(app.externalTalkControl.pendingStart.value)
  }
}
