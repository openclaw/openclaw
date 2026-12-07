package ai.openclaw.app

import android.app.KeyguardManager
import android.content.ComponentName
import android.content.Intent
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowToast

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "en-rUS")
class TalkControlActivityTest {
  private lateinit var app: NodeApp

  @Before
  fun setUp() {
    app = RuntimeEnvironment.getApplication() as NodeApp
    app.prefs.setTalkExternalControlEnabled(true)
  }

  @After
  fun tearDown() {
    app.prefs.setTalkExternalControlEnabled(false)
  }

  // Robolectric does not implement the ComponentInfoFlags overloads yet.
  @Test
  @Suppress("DEPRECATION")
  fun manifestGuardsTalkControlWithThePermissionAndLeavesMainActivityAlone() {
    val permission = "${app.packageName}.permission.CONTROL_TALK"
    val activity = app.packageManager.getActivityInfo(ComponentName(app, TalkControlActivity::class.java), 0)
    val receiver = app.packageManager.getReceiverInfo(ComponentName(app, TalkControlReceiver::class.java), 0)
    val mainActivity = app.packageManager.getActivityInfo(ComponentName(app, MainActivity::class.java), 0)

    assertTrue(activity.exported)
    assertEquals(permission, activity.permission)
    assertTrue(receiver.exported)
    assertEquals(permission, receiver.permission)
    assertNull(mainActivity.permission)
  }

  @Test
  fun acceptedStartBringsMainActivityForwardWithoutATalkAction() {
    val forwarded = send(actionStartTalk)

    assertNotNull(forwarded)
    assertEquals(MainActivity::class.java.name, forwarded?.component?.className)
    assertNull(forwarded?.action)
    assertNull(forwarded?.extras)
    assertTrue(app.externalTalkControl.pendingStart.value)
  }

  @Test
  fun toggleStartsWhenIdleAndDropsTheWaitingStartOnTheSecondPress() {
    assertNotNull(send(actionToggleTalk))
    assertTrue(app.externalTalkControl.pendingStart.value)

    assertNull(send(actionToggleTalk))
    assertFalse(app.externalTalkControl.pendingStart.value)
  }

  @Test
  fun repeatedStartDoesNotNavigateEvenIfThePhoneHasSinceLocked() {
    assertNotNull(send(actionStartTalk))
    assertNull(send(actionStartTalk))
    shadowOf(app.getSystemService(KeyguardManager::class.java)).setKeyguardLocked(true)
    assertNull(send(actionStartTalk))
  }

  @Test
  fun stopNeverOpensOpenClaw() {
    assertNull(send(actionStopTalk))

    assertFalse(app.externalTalkControl.pendingStart.value)
    assertNull(app.peekRuntime())
  }

  @Test
  fun nothingOpensWhileTheSettingIsOff() {
    app.prefs.setTalkExternalControlEnabled(false)

    assertNull(send(actionStartTalk))
    assertNull(send(actionToggleTalk))
    assertNull(send(actionStopTalk))

    assertFalse(app.externalTalkControl.pendingStart.value)
    assertEquals(1, ShadowToast.shownToastCount())
  }

  @Test
  fun lockedPhoneDropsTheStartWithoutOpeningOpenClaw() {
    shadowOf(app.getSystemService(KeyguardManager::class.java)).setKeyguardLocked(true)

    assertNull(send(actionStartTalk))
    assertNull(send(actionToggleTalk))

    assertFalse(app.externalTalkControl.pendingStart.value)
    assertNull(ShadowToast.getLatestToast())
  }

  @Test
  fun unknownActionsAndRecentsReplaysAreIgnored() {
    assertNull(send(Intent.ACTION_ASSIST))
    assertNull(send(actionStartTalk, flags = Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY))

    assertFalse(app.externalTalkControl.pendingStart.value)
  }

  /** Runs the trampoline once and returns the intent it forwarded, or null when it opened nothing. */
  private fun send(
    action: String,
    flags: Int = 0,
  ): Intent? {
    val intent = Intent(action).setClass(app, TalkControlActivity::class.java).addFlags(flags)
    val controller = Robolectric.buildActivity(TalkControlActivity::class.java, intent).create()
    val activity = controller.get()
    val forwarded = shadowOf(activity).nextStartedActivity
    assertTrue(activity.isFinishing)
    controller.destroy()
    return forwarded
  }
}
