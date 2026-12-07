package ai.openclaw.app.ui.chat

import ai.openclaw.app.ExternalTalkAction
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.NodeApp
import ai.openclaw.app.NodeRuntime
import ai.openclaw.app.NodeRuntimeGatewayTestFixture
import ai.openclaw.app.PermissionRequester
import ai.openclaw.app.SecurePrefs
import ai.openclaw.app.TalkLaunchCommand
import ai.openclaw.app.VoiceCaptureMode
import ai.openclaw.app.bindNodeRuntimeTestFixture
import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Looper
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.lifecycle.SavedStateHandle
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowDialog
import org.robolectric.shadows.ShadowLooper
import java.time.Duration

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class ChatRealtimeTalkTest {
  @get:Rule val composeRule = createAndroidComposeRule<ComponentActivity>()
  private lateinit var app: NodeApp
  private lateinit var prefs: SecurePrefs
  private lateinit var runtime: NodeRuntime
  private lateinit var gateway: NodeRuntimeGatewayTestFixture
  private var originalRuntime: NodeRuntime? = null

  @Before
  fun setUp() {
    app = RuntimeEnvironment.getApplication() as NodeApp
    prefs = SecurePrefs(app, app.getSharedPreferences("chat-realtime-talk-test", Context.MODE_PRIVATE))
    runtime = NodeRuntime(app, prefs, initialForeground = false, initialReconnectSuppressed = true)
    gateway = NodeRuntimeGatewayTestFixture(runtime)
    originalRuntime = app.peekRuntime()
    bindNodeRuntimeTestFixture(app, runtime)
  }

  @After
  fun tearDown() {
    bindNodeRuntimeTestFixture(app, originalRuntime)
    runBlocking { gateway.close() }
  }

  @Test
  fun talkTapAfterPermanentMicrophoneDenialOffersAndroidSettings() {
    requestMicrophone()
    deliverMicrophoneResult(PackageManager.PERMISSION_DENIED)
    composeRule.waitUntil(timeoutMillis = 5_000) {
      ShadowLooper.idleMainLooper()
      ShadowDialog.getLatestDialog()?.isShowing == true
    }
    val dialog = checkNotNull(ShadowDialog.getLatestDialog())
    val title = checkNotNull(dialog.findViewById<TextView>(androidx.appcompat.R.id.alertTitle))
    assertEquals("Enable permission in Settings", title.text.toString())
  }

  @Test
  fun talkStartsOnTheOriginalTapAfterALateMicrophoneGrant() {
    gateway.respond = { request ->
      if (request.method == "talk.session.create") """{"relaySessionId":"late-grant"}""" else null
    }
    runBlocking { gateway.connect(methods = setOf("agents.list", "talk.session.create", "talk.session.appendAudio")) }
    requestMicrophone()
    composeRule.mainClock.advanceTimeBy(25_000)
    composeRule.runOnUiThread {
      shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(25))
      assertEquals(VoiceCaptureMode.Off, runtime.voiceCaptureMode.value)
      shadowOf(app).grantPermissions(Manifest.permission.RECORD_AUDIO)
      deliverMicrophoneResult(PackageManager.PERMISSION_GRANTED)
    }
    composeRule.waitUntil(timeoutMillis = 5_000) {
      gateway.requests.any { it.method == "talk.session.appendAudio" }
    }
    assertEquals(VoiceCaptureMode.TalkMode, runtime.voiceCaptureMode.value)
  }

  @Test
  fun microphoneGrantAfterAnExternalStopDoesNotStartTalk() {
    app.prefs.setTalkExternalControlEnabled(true)
    val control = app.externalTalkControl
    assertEquals(ExternalTalkAction.Start, control.handle(TalkLaunchCommand.Start))
    val start = checkNotNull(control.claimPendingStart())
    requestMicrophone(start)
    composeRule.waitForIdle()

    // The user hangs up from another app while Android's microphone prompt is still showing.
    assertEquals(ExternalTalkAction.Stop, control.handle(TalkLaunchCommand.Stop))

    shadowOf(app).grantPermissions(Manifest.permission.RECORD_AUDIO)
    deliverMicrophoneResult(PackageManager.PERMISSION_GRANTED)
    composeRule.waitForIdle()
    ShadowLooper.idleMainLooper()

    assertEquals(VoiceCaptureMode.Off, runtime.voiceCaptureMode.value)
    assertNull(control.claimPendingStart())
  }

  @Test
  fun canceledMicrophonePromptLeavesTalkOffWithoutOfferingSettings() {
    requestMicrophone()
    deliverMicrophoneResult(null)
    composeRule.waitForIdle()
    ShadowLooper.idleMainLooper()
    assertFalse(ShadowDialog.getLatestDialog()?.isShowing == true)
    assertEquals(VoiceCaptureMode.Off, runtime.voiceCaptureMode.value)
  }

  private fun requestMicrophone(externalRequest: Long? = null) {
    val activity = composeRule.activity
    shadowOf(app).denyPermissions(Manifest.permission.RECORD_AUDIO)
    val model = MainViewModel(app, prefs, SavedStateHandle())
    model.setVoiceScreenActive(true)
    val requester = PermissionRequester(app)
    composeRule.runOnUiThread {
      requester.attach(activity)
      requester.activate(activity)
      model.attachRuntimeUi(activity, requester)
    }
    var startTalk: (Long?) -> Unit = {}
    composeRule.setContent { startTalk = rememberChatRealtimeTalkLauncher(model) }
    composeRule.runOnIdle { startTalk(externalRequest) }
  }

  private fun deliverMicrophoneResult(grant: Int?) {
    val activity = shadowOf(composeRule.activity)
    val requested = checkNotNull(activity.lastRequestedPermission)
    assertEquals(listOf(Manifest.permission.RECORD_AUDIO), requested.requestedPermissions.toList())
    activity.internalCallDispatchActivityResult(
      "@android:requestPermissions:",
      requested.requestCode,
      if (grant == null) Activity.RESULT_CANCELED else Activity.RESULT_OK,
      Intent()
        .putExtra("android.content.pm.extra.REQUEST_PERMISSIONS_NAMES", if (grant == null) emptyArray<String>() else arrayOf(Manifest.permission.RECORD_AUDIO))
        .putExtra("android.content.pm.extra.REQUEST_PERMISSIONS_RESULTS", if (grant == null) intArrayOf() else intArrayOf(grant)),
    )
  }
}
