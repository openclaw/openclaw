package ai.openclaw.wear

import ai.openclaw.wear.shared.WearRealtimeTalkSnapshot
import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Intent
import android.media.AudioRecord
import android.os.Looper
import android.provider.Settings
import android.view.View
import android.view.ViewGroup
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.ViewModelProvider
import androidx.wear.ongoing.SerializationHelper
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.test.StandardTestDispatcher
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.android.controller.ActivityController
import org.robolectric.android.controller.ServiceController
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import java.time.Duration
import kotlin.coroutines.Continuation
import kotlin.coroutines.resume
import kotlin.coroutines.suspendCoroutine

@RunWith(RobolectricTestRunner::class)
@Config(application = WearApplication::class, sdk = [35], shadows = [CountingTalkStartAudioRecord::class])
class WearTalkStartLifecycleTest {
  @Test
  fun pauseCancelsPendingStartBeforeStopAndReturnDoesNotRestartIt() =
    withActivity { controller, vm ->
      val pending = Job()
      vm.setTalkTestField("talkStartJob", pending)
      vm.setTalkTestField("talkAttemptId", "pending-start")
      try {
        controller.pause()
        idle()
        assertEquals(Lifecycle.State.STARTED, controller.get().lifecycle.currentState)
        val activeAfterPause = pending.isActive
        controller.stop()
        idle()
        assertFalse("ON_STOP still revokes pending Talk", pending.isActive)
        controller
          .restart()
          .start()
          .resume()
          .visible()
        idle()
        assertEquals(null, vm.talkTestField("talkStartJob"))
        assertEquals(null, vm.talkTestField("talkAttemptId"))
        assertFalse(vm.state.value.talkBusy)
        assertEquals(0, CountingTalkStartAudioRecord.starts)
        assertFalse("ON_PAUSE must revoke pending Talk before ON_STOP", activeAfterPause)
      } finally {
        pending.cancel()
      }
    }

  @Test
  fun lateStartResultCannotCaptureWhilePaused() = checkLateStartResult(returnBeforeResult = false)

  @Test
  fun returningBeforeLateStartResultDoesNotRestoreRevokedIntent() = checkLateStartResult(returnBeforeResult = true)

  private fun checkLateStartResult(returnBeforeResult: Boolean) =
    withActivity { controller, vm ->
      var reply: Continuation<WearRealtimeTalkSnapshot>? = null
      var attemptId: String? = null
      val client = vm.talkTestField("realtimeTalkClient") as WearRealtimeTalkClient
      val fixture =
        WearTalkTestFixture(controller.get(), client) { id ->
          attemptId = id
          // Model an already-delivered callback that returns despite cancellation.
          suspendCoroutine { reply = it }
        }
      fixture.rpcReply.complete(Unit)
      try {
        vm.startRealtimeTalk()
        idle()
        assertNotNull("production start reached the phone RPC", reply)
        assertTrue(vm.state.value.talkBusy)
        controller.pause()
        idle()
        if (returnBeforeResult) controller.resume().visible()
        reply!!.resume(WearRealtimeTalkSnapshot(attemptId = attemptId, active = true))
        reply = null
        idle()
        assertEquals("a revoked start must never start AudioRecord", 0, CountingTalkStartAudioRecord.starts)
        assertFalse(client.isCapturing.value)
        assertFalse(vm.state.value.realtimeTalk.active)
        assertFalse(vm.state.value.talkBusy)
        assertEquals(1, fixture.input.closes.get())
        assertEquals(1, fixture.output.closes.get())
        assertEquals(1, fixture.channelCloses.get())
        assertTrue("ambiguous start still stops its phone attempt", fixture.rpcEntered.isCompleted)
        if (!returnBeforeResult) controller.resume().visible()
        idle()
        assertEquals(0, CountingTalkStartAudioRecord.starts)
      } finally {
        reply?.resume(WearRealtimeTalkSnapshot(attemptId = attemptId))
        idle()
        client.shutdown()
      }
    }

  @Test
  fun completedStartRemainsActiveOnPauseAndStopsOnStop() =
    withActivity { controller, vm ->
      val client = vm.talkTestField("realtimeTalkClient") as WearRealtimeTalkClient
      val fixture =
        WearTalkTestFixture(controller.get(), client) { id ->
          WearRealtimeTalkSnapshot(attemptId = id, active = true)
        }
      fixture.rpcReply.complete(Unit)
      try {
        vm.startRealtimeTalk()
        idle()
        assertEquals(1, CountingTalkStartAudioRecord.starts)
        assertTrue(client.isCapturing.value)
        assertFalse(vm.state.value.talkBusy)
        controller.pause()
        idle()
        assertTrue("do not change paused-visible active-call policy", client.isCapturing.value)
        assertEquals(0, fixture.input.closes.get())
        controller.stop()
        idle()
        assertFalse(client.isCapturing.value)
        assertEquals(1, fixture.input.closes.get())
        controller
          .restart()
          .start()
          .resume()
          .visible()
        idle()
        assertEquals("return is not new recording intent", 1, CountingTalkStartAudioRecord.starts)
        assertFalse(client.isCapturing.value)
      } finally {
        client.shutdown()
      }
    }

  @Test
  fun settingOffNeverStartsTheMicrophoneService() =
    withLiveTalk(backgroundTalk = false) { _, _, _, _ ->
      assertNull(shadowOf(app).peekNextStartedService())
    }

  @Test
  fun backgroundTalkKeepsACompletedStartRunningThroughStopAndReturn() =
    withLiveTalk(backgroundTalk = true) { controller, vm, client, fixture ->
      val service = deliverMicrophoneServiceStart()
      val notification = shadowOf(service.get()).lastForegroundNotification
      assertTrue(notification.flags and Notification.FLAG_ONGOING_EVENT != 0)
      val ongoing = checkNotNull(SerializationHelper.create(notification))
      assertEquals(R.drawable.ic_notification, ongoing.staticIcon.resId)
      assertEquals(notification.contentIntent, ongoing.touchIntent)
      val launch = shadowOf(ongoing.touchIntent).savedIntent
      assertEquals(MainActivity::class.java.name, launch.component?.className)
      assertEquals(WearLaunchTarget.Voice, parseWearLaunchTarget(launch))
      assertEquals(listOf("End Live"), notification.actions.map { it.title.toString() })
      controller.pause()
      controller.stop()
      idle()
      assertTrue("the opted-in call keeps the microphone while hidden", client.isCapturing.value)
      assertTrue(vm.state.value.realtimeTalk.active)
      assertEquals(0, fixture.input.closes.get())
      assertFalse("no Stop reaches the phone", fixture.rpcEntered.isCompleted)
      controller
        .restart()
        .start()
        .newIntent(launch)
        .resume()
        .visible()
      idle()
      assertTrue(client.isCapturing.value)
      assertFalse("opening the ongoing activity must not end the call", fixture.rpcEntered.isCompleted)
      assertNull("the running service does not need another start", shadowOf(app).peekNextStartedService())
      assertEquals("return is not new recording intent", 1, CountingTalkStartAudioRecord.starts)
      vm.stopRealtimeTalk()
      idle()
      assertFalse(client.isCapturing.value)
      assertEquals("the service ends with the call", serviceName, shadowOf(app).nextStoppedService?.component?.className)
    }

  @Test
  fun endLiveFromTheNotificationStopsHiddenTalk() =
    withLiveTalk(backgroundTalk = true, delayStopReply = true) { controller, vm, client, fixture ->
      val service = deliverMicrophoneServiceStart()
      controller.pause()
      controller.stop()
      idle()
      assertTrue(client.isCapturing.value)
      val endLive =
        shadowOf(service.get())
          .lastForegroundNotification
          .actions
          .single()
          .actionIntent
      assertTrue(shadowOf(endLive).isService)
      service.get().onStartCommand(shadowOf(endLive).savedIntent, 0, 2)
      idle()
      assertFalse(client.isCapturing.value)
      assertFalse(vm.state.value.realtimeTalk.active)
      assertEquals(1, fixture.input.closes.get())
      assertTrue("the phone attempt is stopped too", fixture.rpcEntered.isCompleted)
      assertTrue(vm.state.value.talkStopping)
      assertEquals(serviceName, shadowOf(app).nextStoppedService?.component?.className)
      fixture.rpcReply.complete(Unit)
      idle()
      assertFalse(vm.state.value.talkStopping)
    }

  @Test
  fun replyAlertDuringBackgroundLiveReleasesControlsAfterThePhoneStops() =
    withLiveTalk(backgroundTalk = true, delayStopReply = true) { controller, vm, client, fixture ->
      deliverMicrophoneServiceStart()
      controller.pause().stop()
      idle()
      assertTrue(client.isCapturing.value)
      val reply =
        Intent()
          .putExtra(EXTRA_SESSION_KEY, "agent:main:proof")
          .putExtra(EXTRA_PHONE_NODE_ID, "phone-a")
          .putExtra(EXTRA_GATEWAY_ROUTE, "gateway-a")
      controller
        .restart()
        .start()
        .newIntent(reply)
        .resume()
        .visible()
      idle()
      assertTrue(fixture.rpcEntered.isCompleted)
      assertFalse(client.isCapturing.value)
      assertTrue(vm.state.value.talkStopping)
      assertEquals(serviceName, shadowOf(app).nextStoppedService?.component?.className)
      fixture.rpcReply.complete(Unit)
      idle()
      assertFalse("the reply alert must not strand the Stop operation", vm.state.value.talkStopping)
      assertFalse(vm.state.value.talkBusy)
      assertEquals(1, CountingTalkStartAudioRecord.starts)
    }

  @Test
  fun backgroundTalkWithoutAVisibleNotificationStillStopsOnStop() =
    withLiveTalk(backgroundTalk = true, notificationsEnabled = false) { controller, _, client, fixture ->
      val service = deliverMicrophoneServiceStart()
      assertTrue("never hold the microphone without the End Live surface", shadowOf(service.get()).isStoppedBySelf)
      assertNull(shadowOf(service.get()).lastForegroundNotification)
      service.destroy()
      idle()
      assertTrue("a visible call is unaffected", client.isCapturing.value)
      controller.pause()
      controller.stop()
      idle()
      assertFalse(client.isCapturing.value)
      assertEquals(1, fixture.input.closes.get())
      shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
      shadowOf(notifications).setNotificationsEnabled(true)
      controller
        .restart()
        .start()
        .resume()
        .visible()
      idle()
      assertNull(shadowOf(app).peekNextStartedService())
      assertEquals(1, CountingTalkStartAudioRecord.starts)
    }

  @Test
  fun losingTheMicrophoneServiceWhileHiddenEndsTalk() =
    withLiveTalk(backgroundTalk = true) { controller, vm, client, fixture ->
      val service = deliverMicrophoneServiceStart()
      controller.pause()
      controller.stop()
      idle()
      assertTrue(client.isCapturing.value)
      service.destroy()
      idle()
      assertFalse(client.isCapturing.value)
      assertFalse(vm.state.value.realtimeTalk.active)
      assertEquals(1, fixture.input.closes.get())
      assertTrue(fixture.rpcEntered.isCompleted)
    }

  @Test
  fun withdrawingBackgroundLiveKeepsTheCallOnlyWhileVisible() =
    withLiveTalk(backgroundTalk = true) { controller, vm, client, fixture ->
      val service = deliverMicrophoneServiceStart()
      assertFalse(holdsDisplay(controller))
      WearSettingsStore(app).writeBackgroundTalk(false)
      vm.refreshBackgroundTalk()
      assertEquals(serviceName, shadowOf(app).nextStoppedService?.component?.className)
      service.destroy()
      idle()
      assertTrue(holdsDisplay(controller))
      assertTrue("releasing the service does not end a visible call", client.isCapturing.value)
      assertFalse(fixture.rpcEntered.isCompleted)
      controller.pause()
      controller.stop()
      idle()
      assertFalse(client.isCapturing.value)
      assertTrue("leaving after withdrawal stops the paired call", fixture.rpcEntered.isCompleted)
      assertEquals(1, fixture.input.closes.get())
    }

  @Test
  fun grantingNotificationsDuringACallRetainsItOnlyAfterResume() =
    assertNotificationRecovery(notificationsEnabled = false) {
      shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
      shadowOf(notifications).setNotificationsEnabled(true)
    }

  @Test
  fun unblockingTheLiveChannelRetainsTheSameCallAfterResume() {
    shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
    val channelId = WearTalkForegroundService.CHANNEL_ID
    notifications.createNotificationChannel(NotificationChannel(channelId, "Background Live", NotificationManager.IMPORTANCE_NONE))
    assertNotificationRecovery(notificationsEnabled = true) {
      setLiveChannelImportance(NotificationManager.IMPORTANCE_LOW)
    }
  }

  @Test
  fun togglingTheLiveChannelDuringOnePauseRetainsTheSameCall() {
    shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
    assertNotificationRecovery(
      notificationsEnabled = true,
      blockWhilePaused = {
        assertTrue(app.backgroundTalk.canRetainTalk())
        setLiveChannelImportance(NotificationManager.IMPORTANCE_NONE)
      },
    ) {
      setLiveChannelImportance(NotificationManager.IMPORTANCE_LOW)
    }
  }

  private fun setLiveChannelImportance(importance: Int) {
    notifications.getNotificationChannel(WearTalkForegroundService.CHANNEL_ID).importance = importance
    app.sendBroadcast(Intent(NotificationManager.ACTION_NOTIFICATION_CHANNEL_BLOCK_STATE_CHANGED).setPackage(app.packageName))
  }

  private fun assertNotificationRecovery(
    notificationsEnabled: Boolean,
    blockWhilePaused: () -> Unit = {},
    restoreAccess: () -> Unit,
  ) = withLiveTalk(backgroundTalk = true, notificationsEnabled = notificationsEnabled) { controller, _, client, fixture ->
    val blocked = deliverMicrophoneServiceStart()
    controller.pause()
    blockWhilePaused()
    idle()
    assertTrue(shadowOf(blocked.get()).isStoppedBySelf)
    blocked.destroy()
    idle()
    assertTrue(client.isCapturing.value)
    assertTrue(holdsDisplay(controller))
    restoreAccess()
    idle()
    assertNull(shadowOf(app).peekNextStartedService())
    controller.resume().visible()
    idle()
    deliverMicrophoneServiceStart()
    assertFalse(holdsDisplay(controller))
    controller.pause()
    controller.stop()
    idle()
    assertTrue(client.isCapturing.value)
    assertEquals(1, CountingTalkStartAudioRecord.starts)
    assertFalse(fixture.rpcEntered.isCompleted)
  }

  @Test
  fun blockingTheLiveChannelWhileHiddenEndsTalk() =
    assertLosingTheNotificationEndsHiddenTalk { service ->
      app.sendBroadcast(Intent(NotificationManager.ACTION_NOTIFICATION_CHANNEL_BLOCK_STATE_CHANGED).setPackage(app.packageName))
      idle()
      assertFalse("an unrelated block change keeps the service", shadowOf(service.get()).isStoppedBySelf)
      setLiveChannelImportance(NotificationManager.IMPORTANCE_NONE)
      idle()
    }

  @Test
  fun blockingAppNotificationsWhileHiddenEndsTalk() =
    assertLosingTheNotificationEndsHiddenTalk {
      shadowOf(notifications).setNotificationsEnabled(false)
      app.sendBroadcast(Intent(NotificationManager.ACTION_APP_BLOCK_STATE_CHANGED).setPackage(app.packageName))
      idle()
    }

  @Test
  fun dismissingTheNotificationWhileHiddenEndsTalk() =
    assertLosingTheNotificationEndsHiddenTalk { service ->
      val dismissed = shadowOf(service.get()).lastForegroundNotification.deleteIntent
      assertNotNull("the system reports a dismissed notification", dismissed)
      assertTrue(shadowOf(dismissed).isService)
      service.get().onStartCommand(shadowOf(dismissed).savedIntent, 0, 2)
      idle()
    }

  @Test
  fun leavingWithABlockedNotificationEndsTalkBeforeTheSystemReportsIt() =
    withLiveTalk(backgroundTalk = true) { controller, _, client, fixture ->
      deliverMicrophoneServiceStart()
      shadowOf(notifications).setNotificationsEnabled(false)
      controller.pause()
      controller.stop()
      idle()
      assertFalse(client.isCapturing.value)
      assertEquals(1, fixture.input.closes.get())
    }

  @Test
  fun displayMayTimeOutOnlyWhileBackgroundLiveHoldsTheCall() =
    withLiveTalk(backgroundTalk = true) { controller, _, client, _ ->
      assertTrue("the display stays on until the service holds the microphone", holdsDisplay(controller))
      val service = deliverMicrophoneServiceStart()
      assertFalse("a call that survives the stop lets the display time out", holdsDisplay(controller))
      shadowOf(notifications).setNotificationsEnabled(false)
      app.sendBroadcast(Intent(NotificationManager.ACTION_APP_BLOCK_STATE_CHANGED).setPackage(app.packageName))
      idle()
      service.destroy()
      idle()
      assertTrue("a visible call is unaffected", client.isCapturing.value)
      assertTrue("the wake hold returns once the call would end on stop", holdsDisplay(controller))
    }

  @Test
  fun settingOffKeepsTheDisplayOnDuringLive() =
    withLiveTalk(backgroundTalk = false) { controller, vm, _, _ ->
      assertTrue(holdsDisplay(controller))
      vm.stopRealtimeTalk()
      idle()
      assertFalse(holdsDisplay(controller))
    }

  private fun assertLosingTheNotificationEndsHiddenTalk(lose: (ServiceController<WearTalkForegroundService>) -> Unit) =
    withLiveTalk(backgroundTalk = true) { controller, vm, client, fixture ->
      val service = deliverMicrophoneServiceStart()
      controller.pause()
      controller.stop()
      idle()
      assertTrue(client.isCapturing.value)
      lose(service)
      assertTrue("no microphone service without its notification", shadowOf(service.get()).isStoppedBySelf)
      service.destroy()
      idle()
      assertFalse(client.isCapturing.value)
      assertFalse(vm.state.value.realtimeTalk.active)
      assertEquals(1, fixture.input.closes.get())
      assertTrue("the phone attempt is stopped too", fixture.rpcEntered.isCompleted)
    }

  private fun holdsDisplay(controller: ActivityController<MainActivity>): Boolean {
    fun View.holds(): Boolean = keepScreenOn || (this is ViewGroup && (0 until childCount).any { getChildAt(it).holds() })
    return controller
      .get()
      .window.decorView
      .holds()
  }

  private val app: WearApplication
    get() = RuntimeEnvironment.getApplication() as WearApplication
  private val notifications: NotificationManager
    get() = app.getSystemService(NotificationManager::class.java)
  private val serviceName = WearTalkForegroundService::class.java.name

  private fun deliverMicrophoneServiceStart(): ServiceController<WearTalkForegroundService> {
    val started = shadowOf(app).nextStartedService
    assertEquals(serviceName, started?.component?.className)
    return Robolectric
      .buildService(WearTalkForegroundService::class.java, started)
      .create()
      .startCommand(0, 1)
      .also { idle() }
  }

  private fun withLiveTalk(
    backgroundTalk: Boolean,
    notificationsEnabled: Boolean = true,
    delayStopReply: Boolean = false,
    test: (ActivityController<MainActivity>, WearViewModel, WearRealtimeTalkClient, WearTalkTestFixture) -> Unit,
  ) {
    WearSettingsStore(app).writeBackgroundTalk(backgroundTalk)
    if (!notificationsEnabled) shadowOf(app).denyPermissions(Manifest.permission.POST_NOTIFICATIONS)
    withActivity { controller, vm ->
      shadowOf(notifications).setNotificationsEnabled(notificationsEnabled)
      val client = vm.talkTestField("realtimeTalkClient") as WearRealtimeTalkClient
      val fixture =
        WearTalkTestFixture(controller.get(), client) { id ->
          WearRealtimeTalkSnapshot(attemptId = id, active = true)
        }
      if (!delayStopReply) fixture.rpcReply.complete(Unit)
      try {
        vm.startRealtimeTalk()
        idle()
        assertTrue(client.isCapturing.value)
        test(controller, vm, client, fixture)
      } finally {
        client.shutdown()
      }
    }
  }

  private fun withActivity(test: (ActivityController<MainActivity>, WearViewModel) -> Unit) {
    val app = RuntimeEnvironment.getApplication() as WearApplication
    val scale = Settings.Global.getFloat(app.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f)
    Settings.Global.putFloat(app.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 0f)
    shadowOf(app).grantPermissions(Manifest.permission.RECORD_AUDIO)
    CountingTalkStartAudioRecord.starts = 0
    val controller = Robolectric.buildActivity(MainActivity::class.java, Intent())
    try {
      controller.setup().visible()
      idle()
      val vm = ViewModelProvider(controller.get())[WearViewModel::class.java]
      (vm.talkTestField("loadJob") as? Job)?.cancel()
      @Suppress("UNCHECKED_CAST")
      val state = vm.talkTestField("mutableState") as kotlinx.coroutines.flow.MutableStateFlow<WearUiState>
      state.value = WearUiState(loading = false, connected = true, phoneNodeId = "phone-a", selectedSession = WearSession("agent:main:proof", "Proof", null, false, "phone-a"))
      val client = vm.talkTestField("realtimeTalkClient") as WearRealtimeTalkClient
      (client.talkTestField("scope") as CoroutineScope).cancel()
      // Audio workers do not race lifecycle assertions; real startCapture still owns AudioRecord.
      client.setTalkTestField("scope", CoroutineScope(SupervisorJob() + StandardTestDispatcher()))
      idle()
      assertEquals(Lifecycle.State.RESUMED, controller.get().lifecycle.currentState)
      test(controller, vm)
    } finally {
      if (controller.get().lifecycle.currentState == Lifecycle.State.RESUMED) controller.pause()
      if (controller
          .get()
          .lifecycle.currentState
          .isAtLeast(Lifecycle.State.STARTED)
      ) {
        controller.stop()
      }
      controller.destroy()
      idle()
      Settings.Global.putFloat(app.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, scale)
    }
  }

  private fun idle() = shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(600))
}

@Implements(AudioRecord::class)
class CountingTalkStartAudioRecord {
  private var recording = false

  @Implementation
  fun getRecordingState(): Int = if (recording) AudioRecord.RECORDSTATE_RECORDING else AudioRecord.RECORDSTATE_STOPPED

  @Implementation
  fun getState(): Int = AudioRecord.STATE_INITIALIZED

  @Implementation
  fun startRecording() {
    starts += 1
    recording = true
  }

  companion object {
    var starts = 0

    @JvmStatic
    @Implementation
    fun getMinBufferSize(
      sampleRate: Int,
      channelConfig: Int,
      audioFormat: Int,
    ): Int = if (sampleRate > 0 && channelConfig > 0 && audioFormat > 0) 4096 else -1
  }
}
