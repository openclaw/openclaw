package ai.openclaw.wear

import ai.openclaw.wear.shared.WearDecodeResult
import ai.openclaw.wear.shared.WearEventType
import ai.openclaw.wear.shared.WearMessage
import ai.openclaw.wear.shared.WearProtocol
import ai.openclaw.wear.shared.WearProtocolCodec
import ai.openclaw.wear.shared.WearRealtimeTalkCodec
import ai.openclaw.wear.shared.WearRealtimeTalkEntry
import ai.openclaw.wear.shared.WearRealtimeTalkRole
import ai.openclaw.wear.shared.WearRealtimeTalkSnapshot
import ai.openclaw.wear.shared.WearRealtimeTalkStatus
import ai.openclaw.wear.shared.WearRpcError
import ai.openclaw.wear.shared.WearRpcMethod
import android.Manifest
import android.app.Activity
import android.app.Notification
import android.app.NotificationManager
import android.app.RemoteInput
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.provider.Settings
import android.speech.RecognizerIntent
import android.speech.tts.TextToSpeech
import android.view.View
import android.view.ViewGroup
import android.view.inspector.WindowInspector
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.ViewRootForTest
import androidx.compose.ui.platform.compositionContext
import androidx.compose.ui.platform.createLifecycleAwareWindowRecomposer
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.text.AnnotatedString
import androidx.lifecycle.ViewModelProvider
import com.google.android.gms.common.api.ApiException
import com.google.android.gms.common.api.Status
import com.google.android.gms.wearable.CapabilityInfo
import com.google.android.gms.wearable.Node
import com.google.android.gms.wearable.WearableStatusCodes
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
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
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.shadows.ShadowLooper
import org.robolectric.shadows.ShadowTextToSpeech
import org.robolectric.util.ReflectionHelpers
import java.util.concurrent.atomic.AtomicInteger
import kotlin.coroutines.Continuation
import kotlin.coroutines.suspendCoroutine

private fun WearViewModel.sendReply(
  text: String,
  onAccepted: (String) -> Unit = {},
): Boolean = sendReply(state.value.draftTarget, text, onAccepted = onAccepted)

@RunWith(RobolectricTestRunner::class)
@Config(application = WearApplication::class, sdk = [35])
class WearChatEventFlowTest {
  @Test
  fun newFlowLeavesEarlierLoopersAlone() {
    val earlierThread = HandlerThread("earlier-fixture")
    earlierThread.start()
    val earlierLooper = earlierThread.looper
    val executed = AtomicInteger()
    shadowOf(earlierLooper).pause()
    Handler(earlierLooper).post { executed.incrementAndGet() }
    try {
      withFlow { flow -> flow.idle() }
      assertEquals(0, executed.get())
    } finally {
      earlierThread.quitSafely()
      earlierThread.join(5_000)
    }
  }

  @Test
  @Config(qualifiers = "en-rUS-w227dp-h227dp-round-xhdpi")
  @GraphicsMode(GraphicsMode.Mode.NATIVE)
  fun refreshRetainsIncompatibleDiagnosisAndRecoversFromUpgrade() =
    withFlow { flow ->
      flow.observeMainActivity(WearLaunchTarget.Chat)
      flow.gatewayConnected = false
      flow.connectionFailure = "incompatible"
      flow.connection(false)
      flow.settleApp()
      assertEquals(WearConversationFailure.INCOMPATIBLE, flow.state.failure)
      flow.scrollAppTo(5)
      flow.captureApp("diagnosis-before-refresh")
      flow.vm.refresh()
      flow.settleApp()
      flow.scrollAppTo(4)
      flow.captureApp("diagnosis-after-refresh")
      assertEquals(WearConversationFailure.INCOMPATIBLE, flow.state.failure)
      assertTrue(flow.hasAppText("Update OpenClaw on both phone and watch."))
      flow.gatewayConnected = true
      flow.connectionFailure = null
      flow.connection(true)
      flow.settleApp()
      assertTrue(flow.state.connected)
      assertNull(flow.state.failure)
    }

  @Test
  fun refreshUsesCurrentDiagnosisInsteadOfRetainingThePreviousFailure() {
    for ((failure, status, expected) in listOf(
      Triple(null, "Update OpenClaw", WearConversationFailure.INCOMPATIBLE),
      Triple("incompatible", "Versions differ", WearConversationFailure.INCOMPATIBLE),
      Triple("gateway_offline", "Offline", WearConversationFailure.GATEWAY_OFFLINE),
    )) {
      withFlow { flow ->
        flow.gatewayConnected = false
        flow.connectionFailure = "incompatible"
        flow.connection(false)
        flow.connectionFailure = failure
        flow.connectionStatus = status
        flow.vm.refresh()
        flow.idle()
        assertEquals(expected, flow.state.failure)
      }
    }
  }

  @Test
  fun offlineRefreshThenPhoneAgentSwitchSendsFollowUpToTheNewAgentsChat() =
    withFlow { flow ->
      flow.sessionList = """[{"key":"agent:main:proof","displayName":"Chat A"},{"key":"agent:main:chat-b","displayName":"Chat B"}]"""
      flow.vm.refresh()
      flow.idle()
      flow.vm.openSession(flow.state.sessions.single { it.key == "agent:main:chat-b" })
      flow.idle()

      // Gateway outage, then Refresh on the watch.
      flow.gatewayConnected = false
      flow.connection(false)
      flow.vm.refresh()
      flow.idle()

      // Meanwhile the phone switches to agent "other", whose roster holds only chat X.
      flow.phoneActiveChat = "other" to "agent:other:x"
      flow.sessionList = """[{"key":"agent:other:x","displayName":"Chat X"}]"""
      flow.gatewayConnected = true
      val status = CompletableDeferred<Unit>()
      flow.statusGate = status
      flow.connection(true)
      // The same phone delivers a final for old chat B before the reconnect status answers.
      flow.emit("final", eventRunId = null, sessionKey = "agent:main:chat-b")
      status.complete(Unit)
      flow.idle()

      val accepted = flow.vm.sendReply("Follow-up")
      flow.idle()
      assertEquals(
        "accepted=true selected=agent:other:x roster=[agent:other:x] sent=[agent:other:x]",
        "accepted=$accepted selected=${flow.state.selectedSession?.key} roster=${flow.state.sessions.map { it.key }} sent=${flow.sentSessionKeys}",
      )
    }

  @Test
  fun disconnectCancelsStaleIncompatibleStatusBeforeCompatibleReconnect() =
    withFlow { flow ->
      flow.gatewayConnected = false
      flow.connectionFailure = "incompatible"
      flow.connection(false)
      val gate = CompletableDeferred<Unit>()
      flow.statusGate = gate
      flow.vm.refresh()
      flow.idle()
      flow.connectionFailure = "gateway_offline"
      flow.connection(false)
      gate.complete(Unit)
      flow.idle()
      assertEquals(WearConversationFailure.GATEWAY_OFFLINE, flow.state.failure)
      flow.statusGate = null
      flow.gatewayConnected = true
      flow.connectionFailure = null
      flow.connection(true)
      assertTrue(flow.state.connected)
      assertNull(flow.state.failure)
    }

  @Test
  fun notificationOpeningKeepsItsDestinationAcrossColdAndWarmLaunches() {
    for (warm in listOf(false, true)) {
      withFlow { flow ->
        val chatB = "agent:main:chat-b"
        flow.sessionList = """[{"key":"agent:main:proof","displayName":"Chat A"},{"key":"$chatB","displayName":"Chat B"}]"""
        if (warm) flow.observeMainActivity(WearLaunchTarget.Chat)
        val app = RuntimeEnvironment.getApplication() as WearApplication
        shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        val manager = app.getSystemService(NotificationManager::class.java)
        manager.cancelAll()
        val notifier = WearReplyNotifier(app)

        fun post(sessionKey: String) {
          notifier.show(
            WearInboundEvent(
              sourceNodeId = "phone-a",
              sequence = 1,
              event = WearEventType.Chat,
              payload = Json.parseToJsonElement("""{"state":"final","sessionKey":"$sessionKey","gatewayRoute":"gateway-a","message":{"id":"reply","role":"assistant","content":"Reply"}}"""),
            ),
          )
        }
        post(chatB)
        if (warm) notifier.showReplyFailure(chatB, manager.activeNotifications.single().tag, "phone-a", "gateway-a", "My reply", errorCode = null)
        val original =
          manager.activeNotifications
            .single()
            .notification.contentIntent
        post("agent:main:proof")
        original.send()
        // The immutable PendingIntent shadow reuses its Intent; Binder delivers a copy to the Activity.
        val launch = Intent(checkNotNull(shadowOf(app).nextStartedActivity))
        if (warm) {
          val status = CompletableDeferred<Unit>()
          flow.statusGate = status
          flow.warmLaunch(WearLaunchTarget.Chat, launch)
          flow.emit("final", sessionKey = "agent:main:proof")
          status.complete(Unit)
          flow.idle()
        } else {
          flow.observeMainActivity(WearLaunchTarget.Chat, launch, coldPhone = true)
        }
        assertEquals(chatB, flow.state.selectedSession?.key)
        assertFalse(flow.state.loading)
        flow.send()
        assertEquals(listOf(chatB), flow.sentSessionKeys)
        assertEquals("gateway-a", flow.sentGatewayRoute)

        // A matching session key on a different Gateway must not become the destination.
        flow.gatewayRoute = "gateway-b"
        original.send()
        flow.warmLaunch(WearLaunchTarget.Chat, Intent(checkNotNull(shadowOf(app).nextStartedActivity)))
        assertNull(flow.state.selectedSession)
        assertEquals(WearConversationFailure.NOT_FOUND, flow.state.failure)
        manager.cancelAll()
      }
    }
  }

  @Test
  @Config(qualifiers = "en-rUS-w227dp-h227dp-round-xhdpi")
  @GraphicsMode(GraphicsMode.Mode.NATIVE)
  fun pickingPhoneAgentAfterReconnectLeavesNotificationChat() {
    for (phoneAgentAtPick in listOf(null, "other", "main")) {
      withFlow { flow ->
        val notification = "agent:main:notification"
        flow.offListSessionKey = notification
        flow.setPhoneAgent("other")
        val launch =
          Intent()
            .putExtra(EXTRA_SESSION_KEY, notification)
            .putExtra(EXTRA_PHONE_NODE_ID, "phone-a")
            .putExtra(EXTRA_GATEWAY_ROUTE, "gateway-a")
        flow.observeMainActivity(WearLaunchTarget.Chat, launch)
        flow.connection(false)
        flow.connection(true)
        flow.settleApp()
        assertEquals(notification, flow.state.selectedSession?.key)
        flow.scrollAppTo(4)
        if (phoneAgentAtPick != null) {
          flow.clickAppAction("Session: Current session")
          flow.scrollAppTo(2)
          flow.clickAppAction("AGENT")
          flow.scrollAppTo(3)
          flow.captureApp("picker")
          assertFalse(flow.appAction("other").config[SemanticsProperties.Selected])
          flow.setPhoneAgent(phoneAgentAtPick)
          flow.clickAppAction("other")
          flow.settleApp()
          flow.scrollAppTo(4)
          flow.captureApp(if (phoneAgentAtPick == "main") "after-phone-switch" else "after-pick")
        }
        flow.submitFromApp("Hello")
        assertEquals("Phone agent at pick: $phoneAgentAtPick", listOf(if (phoneAgentAtPick == null) notification else "agent:other:phone"), flow.sentSessionKeys)
        assertEquals(phoneAgentAtPick == "main", WearRpcMethod.AgentsSelect in flow.rpcs)
      }
    }
  }

  @Test
  fun reconnectingTheSamePhoneDiscardsAnAgentPickAwaitingStatus() =
    withFlow { flow ->
      val notification = "agent:main:notification"
      flow.offListSessionKey = notification
      flow.setPhoneAgent("other")
      flow.vm.openNotificationSession(notification, "phone-a", "gateway-a")
      flow.idle()
      flow.setPhoneAgent("main")
      val status = CompletableDeferred<Unit>()
      flow.statusGate = status
      flow.vm.selectAgent("other")
      flow.idle()
      assertTrue(flow.state.controlBusy)

      flow.statusGate = null
      flow.changeReachablePhone(null)
      flow.changeReachablePhone("phone-a")
      assertTrue(flow.state.connected)
      status.complete(Unit)
      flow.idle()
      assertEquals("Stale AgentsSelect requests", 0, flow.rpcs.count { it == WearRpcMethod.AgentsSelect })
    }

  @Test
  fun notificationChatSurvivesReconnectUntilRefreshOrPhoneAgentChange() =
    withFlow { flow ->
      val originalKey = "agent:main:notification"

      fun openNotification() {
        flow.vm.openNotificationSession(originalKey, "phone-a", "gateway-a")
        flow.idle()
      }

      flow.offListSessionKey = originalKey
      flow.setPhoneAgent("other")
      flow.historyMessages = """[{"role":"assistant","content":"Reply from the notification's chat"}]"""
      openNotification()
      assertEquals(originalKey, flow.state.selectedSession?.key)
      assertEquals("main", flow.state.draftTarget?.agentId)
      assertEquals(
        "Reply from the notification's chat",
        flow.state.messages
          .single()
          .text,
      )
      flow.connection(false)
      flow.connection(true)
      assertEquals(originalKey, flow.state.selectedSession?.key)
      flow.statusFails = true
      flow.connection(true)
      flow.observeApp()
      flow.statusFails = false
      flow.clickAppAction("Retry")
      flow.idle()
      assertEquals(originalKey, flow.state.selectedSession?.key)
      flow.emit("delta", text = "Still working", sessionKey = originalKey)
      flow.dropTerminal("completedRunId")
      flow.vm.refreshFromControls()
      flow.idle()
      assertEquals(originalKey, flow.state.selectedSession?.key)
      assertFalse(flow.state.hasActiveStream)
      flow.vm.refreshFromControls()
      flow.idle()
      assertEquals("agent:other:phone", flow.state.selectedSession?.key)

      openNotification()
      flow.gatewayConnected = false
      flow.connection(false)
      flow.vm.refreshFromControls()
      flow.idle()
      flow.gatewayConnected = true
      flow.connection(true)
      assertEquals("agent:other:phone", flow.state.selectedSession?.key)

      openNotification()
      flow.connection(false)
      flow.setPhoneAgent("third")
      flow.connection(true)
      assertEquals("agent:third:phone", flow.state.selectedSession?.key)
    }

  @Test
  fun notificationOpenedOfflineRequiresItsOriginalChatOnReconnect() =
    withFlow { flow ->
      val chatB = "agent:main:chat-b"
      flow.offListSessionKey = chatB

      fun reconnect() {
        flow.changeReachablePhone(null)
        flow.vm.openNotificationSession(chatB, "phone-a", "gateway-a")
        flow.idle()
        flow.changeReachablePhone("phone-a")
      }

      flow.sessionsFails = true
      reconnect()
      flow.sessionsFails = false
      flow.vm.refresh()
      flow.idle()
      assertEquals(chatB, flow.state.selectedSession?.key)

      val history = CompletableDeferred<Unit>()
      flow.historyGate = history
      flow.historyFails = true
      flow.historyErrorCode = "gateway_changed"
      reconnect()
      flow.gatewayRoute = "gateway-b"
      flow.historyFails = false
      history.complete(Unit)
      flow.idle()
      assertNull(flow.state.selectedSession)
      assertEquals(WearConversationFailure.NOT_FOUND, flow.state.failure)

      val lookup = CompletableDeferred<Unit>()
      flow.gatewayRoute = "gateway-a"
      flow.sessionsGate = lookup
      flow.sessionsFails = true
      reconnect()
      flow.gatewayRoute = "gateway-b"
      flow.sessionsFails = false
      lookup.complete(Unit)
      flow.idle()
      assertEquals(WearConversationFailure.NOT_FOUND, flow.state.failure)
      flow.vm.refresh()
      flow.idle()
      assertEquals("agent:main:proof", flow.state.selectedSession?.key)

      flow.offListSessionKey = "agent:main:unrelated"
      flow.phoneActiveChat = "main" to chatB
      flow.rosterReportsActiveSession = true
      flow.rosterActiveSessionKey = chatB
      reconnect()
      assertNull(flow.state.selectedSession)
      assertEquals(WearConversationFailure.NOT_FOUND, flow.state.failure)
      flow.send()
      assertTrue(flow.sentSessionKeys.isEmpty())
    }

  @Test
  fun pickerChoicesSupersedeASuspendedNotificationOpen() =
    withFlow { flow ->
      flow.rejectAgentSelection = true
      flow.offListSessionKey = "agent:main:chat-b"
      flow.vm.refresh()
      flow.idle()
      val chatA = checkNotNull(flow.state.selectedSession)

      fun choose(action: () -> Unit) {
        val status = CompletableDeferred<Unit>()
        flow.statusGate = status
        flow.vm.openNotificationSession("agent:main:chat-b", "phone-a", "gateway-a")
        flow.emit("delta", text = "Reply from A")
        flow.emit("final", message = Json.parseToJsonElement("""{"role":"assistant","content":"Reply from A"}""").jsonObject)
        action()
        status.complete(Unit)
        flow.idle()
      }

      choose { flow.vm.openSession(chatA) }
      assertEquals(chatA.key, flow.state.selectedSession?.key)
      choose { flow.vm.selectAgent("other") }
      assertEquals(WearConversationFailure.NOT_FOUND, flow.state.failure)
      assertEquals(chatA.key, flow.state.selectedSession?.key)
    }

  @Test
  fun reconnectRestoresTheWatchChatOnlyOnTheSamePhone() =
    withFlow { flow ->
      val chatB = "agent:main:chat-b"
      flow.sessionList = """[{"key":"agent:main:proof","displayName":"Chat A"},{"key":"$chatB","displayName":"Chat B"}]"""
      flow.vm.refresh()
      flow.idle()
      flow.vm.openSession(flow.state.sessions.single { it.key == chatB })
      flow.idle()

      flow.changeReachablePhone(null)
      assertNull(flow.state.selectedSession)
      flow.changeReachablePhone("phone-a")
      assertEquals(chatB, flow.state.selectedSession?.key)

      // The other phone lists both keys too, but has Chat A open.
      flow.changeReachablePhone(null)
      flow.changeReachablePhone("phone-b")
      assertEquals("agent:main:proof", flow.state.selectedSession?.key)
    }

  @Test
  fun reconnectToLegacyPhoneUsesItsActiveChatWhenGatewayKeysOverlap() =
    withFlow { flow ->
      flow.gatewayRoute = null
      val chatB = "agent:main:chat-b"
      flow.sessionList = """[{"key":"$chatB","displayName":"Original chat"}]"""
      flow.vm.refresh()
      flow.idle()
      flow.vm.openSession(flow.state.sessions.single { it.key == chatB })
      flow.idle()

      flow.changeReachablePhone(null)
      flow.sessionList = """[{"key":"$chatB","displayName":"Unrelated chat on another Gateway"}]"""
      flow.changeReachablePhone("phone-a")
      flow.send()
      assertEquals(listOf("agent:main:proof"), flow.sentSessionKeys)
    }

  @Test
  fun legacyLiveTimeoutReturnsOnlyTheNoticeToTheSamePhone() = assertLegacyLiveTimeout(offline = false)

  @Test
  fun legacyLiveTimeoutSurvivesFailedAndOfflineRediscovery() = assertLegacyLiveTimeout(offline = true)

  private fun assertLegacyLiveTimeout(offline: Boolean) =
    withFlow { flow ->
      flow.gatewayRoute = null
      flow.vm.refresh()
      flow.idle()
      val earlier = WearRealtimeTalkEntry("prior", WearRealtimeTalkRole.ASSISTANT, "Earlier reply")
      val state = ReflectionHelpers.getField<MutableStateFlow<WearUiState>>(flow.vm, "mutableState")
      state.value =
        flow.state.copy(
          talkStartFailed = true,
          realtimeTalk = WearRealtimeTalkSnapshot(attemptId = "start-a", status = WearRealtimeTalkStatus.ERROR, conversation = listOf(earlier)),
        )
      flow.setPhoneAgent("other")
      flow.statusFails = offline
      flow.vm.callTalkTestMethod("reloadForPreferredPhone", null, "start-a")
      flow.idle()
      if (offline) {
        assertNull(flow.state.selectedSession)
        assertTrue(
          flow.state.realtimeTalk.conversation
            .isEmpty(),
        )
        flow.statusFails = false
        flow.gatewayConnected = false
        flow.vm.refresh()
        flow.idle()
        assertFalse(flow.state.connected)
        assertFalse(flow.state.talkStartFailed)
        flow.gatewayConnected = true
        flow.vm.refresh()
        flow.idle()
      }
      assertEquals("agent:other:phone", flow.state.selectedSession?.key)
      assertTrue(flow.state.talkStartFailed)
      assertEquals(RuntimeEnvironment.getApplication().getString(R.string.live_start_timeout), flow.state.realtimeTalk.statusText)
      assertEquals(emptyList<WearRealtimeTalkEntry>(), flow.state.realtimeTalk.conversation)
      assertNull(flow.state.realtimeTalk.attemptId)
      assertFalse(flow.state.realtimeCapturing)
      flow.changeReachablePhone("phone-b")
      assertFalse(flow.state.talkStartFailed)
    }

  @Test
  fun phoneAgentSwitchRevokesPendingLiveRetryBeforeLateFailure() = assertPendingLiveRevoked(failedRefresh = false)

  @Test
  fun failedRosterRefreshRevokesPendingLiveBeforeLateSuccess() = assertPendingLiveRevoked(failedRefresh = true)

  @Test
  @Config(shadows = [CountingTalkStartAudioRecord::class])
  fun failedRosterRefreshPreservesAnEstablishedLiveCallUntilTheGatewayChanges() =
    withFlow { flow ->
      val app = RuntimeEnvironment.getApplication() as WearApplication
      shadowOf(app).grantPermissions(Manifest.permission.RECORD_AUDIO)
      val client = flow.vm.talkTestField("realtimeTalkClient") as WearRealtimeTalkClient
      client.deferTalkAudioWorkers()
      val conversation = listOf(WearRealtimeTalkEntry("answer", WearRealtimeTalkRole.ASSISTANT, "Still here"))
      val fixture =
        WearTalkTestFixture(app, client) { id ->
          WearRealtimeTalkSnapshot(attemptId = id, active = true, status = WearRealtimeTalkStatus.LISTENING, conversation = conversation)
        }
      fixture.rpcReply.complete(Unit)
      flow.vm.startRealtimeTalk()
      flow.idle()
      val call = flow.state.realtimeTalk
      assertTrue(call.active)
      assertEquals(conversation, call.conversation)
      assertTrue(client.isCapturing.value)

      fun assertCallKept(reason: String) {
        assertFalse(reason, flow.state.loading)
        assertEquals(reason, 0, fixture.channelCloses.get())
        assertTrue(reason, client.isCapturing.value)
        assertEquals(reason, call, flow.state.realtimeTalk)
        assertEquals(reason, WearConversationFailure.INTERNAL_ERROR, flow.state.failure)
      }

      flow.sessionsFails = true
      for (code in listOf("internal_error", "unavailable")) {
        flow.sessionsErrorCode = code
        flow.vm.refresh()
        flow.idle()
        assertCallKept(code)
      }
      flow.sessionsFails = false

      flow.rpcs.clear()
      flow.dropRosterReply = true
      flow.vm.refresh()
      flow.idle()
      flow.dropRosterReply = false
      assertEquals(listOf(WearRpcMethod.ProxyStatus, WearRpcMethod.SessionsList), flow.rpcs)
      assertTrue(flow.state.loading)
      runTest { assertEquals("phone-a", app.gatewayRepository.status().phoneNodeId) }
      shadowOf(Looper.getMainLooper()).idleFor(java.time.Duration.ofMillis(WearProtocol.RPC_REQUEST_TIMEOUT_MILLIS))
      flow.idle()
      assertCallKept("older roster timeout after a confirmed response")

      val delayedSend = CompletableDeferred<Unit>()
      flow.sessionsGate = delayedSend
      flow.vm.refresh()
      flow.idle()
      flow.sessionsGate = null
      assertEquals(WearRpcMethod.SessionsList, flow.rpcs.last())
      runTest { assertEquals("phone-a", app.gatewayRepository.status().phoneNodeId) }
      delayedSend.completeExceptionally(IllegalStateException("Delayed send failed"))
      flow.idle()
      assertCallKept("older send failure after a confirmed response")

      flow.vm.refresh()
      flow.idle()
      assertNull(flow.state.failure)
      assertEquals(call, flow.state.realtimeTalk)
      assertTrue(client.isCapturing.value)

      flow.gatewayRoute = "gateway-b"
      flow.sessionsFails = true
      flow.vm.refresh()
      flow.idle()
      assertEquals(1, fixture.channelCloses.get())
      assertFalse(client.isCapturing.value)
      assertEquals(WearRealtimeTalkSnapshot(), flow.state.realtimeTalk)
    }

  @Test
  fun phoneLossDuringLiveStartRestoresGuidanceOnlyAfterTheOriginalRosterReturns() = assertPendingLiveRevoked(failedRefresh = false, phoneLost = true)

  @Test
  fun ambiguousPhonesRediscoverTheOriginalChatWithoutReportingPhoneLoss() = assertPendingLiveRevoked(failedRefresh = false, ambiguous = true)

  @Test
  @Config(qualifiers = "en-rUS-w227dp-h227dp-round-xhdpi")
  @GraphicsMode(GraphicsMode.Mode.NATIVE)
  fun persistentPhoneTieKeepsLiveStoppedUntilTheOriginalPhoneReturns() =
    withFlow { flow ->
      flow.observeMainActivity(WearLaunchTarget.Voice)
      val app = RuntimeEnvironment.getApplication() as WearApplication
      val original = checkNotNull(flow.state.selectedSession)
      val reads = flow.historyRequests
      val client = flow.vm.talkTestField("realtimeTalkClient") as WearRealtimeTalkClient
      val fixture = WearTalkTestFixture(app, client) { awaitCancellation() }
      fixture.rpcReply.complete(Unit)
      flow.vm.startRealtimeTalk()
      flow.settleApp()
      assertTrue(flow.state.talkBusy)

      flow.changeReachablePhone("phone-a", "phone-b")
      flow.settleApp()
      flow.captureApp("live-ambiguous-phones")
      assertNull(flow.state.selectedSession)
      assertFalse(flow.state.talkBusy)
      assertEquals(1, fixture.channelCloses.get())
      assertTrue(flow.hasAppText("Multiple phones"))
      assertFalse(flow.hasAppText(app.getString(R.string.phone_unavailable)))
      flow.clickAppAction("Retry")
      flow.settleApp()
      assertEquals(reads, flow.historyRequests)
      assertTrue(flow.hasAppText("Multiple phones"))

      flow.changeReachablePhone(null)
      flow.settleApp()
      assertTrue(flow.hasAppText(app.getString(R.string.phone_unavailable)))
      assertFalse(flow.hasAppText("Multiple phones"))
      flow.changeReachablePhone("phone-a", "phone-b")
      flow.settleApp()
      assertTrue(flow.hasAppText("Multiple phones"))
      assertFalse(flow.hasAppText(app.getString(R.string.phone_unavailable)))

      flow.changeReachablePhone("phone-a")
      flow.settleApp()
      assertEquals(original, flow.state.selectedSession)
      assertEquals(app.getString(R.string.try_again), flow.state.realtimeTalk.statusText)
      assertFalse(client.isCapturing.value)
    }

  @Test
  fun canceledStartSendRestoresConnectionRetryWithoutLosingThePhone() = assertFailedStartSend(CancellationException("Canceled transport task"), R.string.live_connection_failed)

  @Test
  fun disconnectedStartSendReportsPhoneLossAfterRediscovery() =
    assertFailedStartSend(
      ApiException(Status(WearableStatusCodes.TARGET_NODE_NOT_CONNECTED)),
      R.string.phone_unavailable,
    )

  @Test
  fun confirmedLegacySendFailureKeepsThePhoneNoticeWithoutRestoringTheAttempt() =
    assertFailedStartSend(
      ApiException(Status(WearableStatusCodes.TARGET_NODE_NOT_CONNECTED)),
      R.string.phone_unavailable,
      legacy = true,
    )

  private fun assertFailedStartSend(
    failure: Throwable,
    message: Int,
    legacy: Boolean = false,
  ) = withFlow { flow ->
    if (legacy) {
      flow.gatewayRoute = null
      flow.vm.refresh()
      flow.idle()
    }
    val app = RuntimeEnvironment.getApplication() as WearApplication
    val original = checkNotNull(flow.state.selectedSession)
    val reads = flow.historyRequests
    val client = flow.vm.talkTestField("realtimeTalkClient") as WearRealtimeTalkClient
    val fixture = WearTalkTestFixture(app, client) { error("Start must use the message transport") }
    client.setTalkTestField("repository", app.gatewayRepository)
    flow.talkSendFailure = failure
    runTest {
      val invalidation = async(start = CoroutineStart.UNDISPATCHED) { app.proxyClient.preferredPhoneChanges.first() }
      flow.vm.startRealtimeTalk()
      flow.idle()
      assertEquals(checkNotNull(flow.failedTalkAttempt), invalidation.await().unansweredTalkStart)
    }
    assertEquals(1, flow.rpcs.count { it == WearRpcMethod.TalkStart })
    assertEquals(1, fixture.channelCloses.get())
    assertTrue(flow.historyRequests > reads)
    assertEquals(original, flow.state.selectedSession)
    assertTrue(flow.state.talkStartFailed)
    assertEquals(app.getString(message), flow.state.realtimeTalk.statusText)
    if (legacy) assertNull(flow.state.realtimeTalk.attemptId)
    assertFalse(flow.state.talkBusy)
    assertFalse(client.isCapturing.value)
  }

  @Test
  fun earlierStatusTimeoutDuringLiveStartRestoresRetryInsteadOfPhoneLoss() = assertInterruptedStartRetry(legacy = false)

  @Test
  fun earlierStatusTimeoutOnLegacyPhonePreservesOnlyRetryGuidance() = assertInterruptedStartRetry(legacy = true)

  private fun assertInterruptedStartRetry(legacy: Boolean) =
    withFlow { flow ->
      if (legacy) {
        flow.gatewayRoute = null
        flow.vm.refresh()
        flow.idle()
      }
      val app = RuntimeEnvironment.getApplication() as WearApplication
      val original = checkNotNull(flow.state.selectedSession)
      val reads = flow.historyRequests
      val client = flow.vm.talkTestField("realtimeTalkClient") as WearRealtimeTalkClient
      val fixture = WearTalkTestFixture(app, client) { awaitCancellation() }
      fixture.rpcReply.complete(Unit)
      runTest {
        flow.statusGate = CompletableDeferred()
        val status = async(start = CoroutineStart.UNDISPATCHED) { runCatching { app.gatewayRepository.status() }.exceptionOrNull() }
        flow.statusGate = null
        flow.vm.startRealtimeTalk()
        flow.idle()
        assertTrue(flow.state.talkBusy)
        assertEquals("timeout", (status.await() as WearProxyException).code)
      }
      flow.idle()
      assertTrue(fixture.rpcEntered.isCompleted)
      assertFalse(client.isCapturing.value)
      assertFalse(flow.state.talkBusy)
      assertTrue(flow.historyRequests > reads)
      assertEquals(original, flow.state.selectedSession)
      assertEquals(app.getString(R.string.try_again), flow.state.realtimeTalk.statusText)
      if (legacy) {
        assertNull(flow.state.realtimeTalk.attemptId)
        assertTrue(
          flow.state.realtimeTalk.conversation
            .isEmpty(),
        )
      }
    }

  private fun assertPendingLiveRevoked(
    failedRefresh: Boolean,
    phoneLost: Boolean = false,
    ambiguous: Boolean = false,
  ) = withFlow { flow ->
    val earlier = listOf(WearRealtimeTalkEntry("prior", WearRealtimeTalkRole.ASSISTANT, "Earlier reply"))
    val state = ReflectionHelpers.getField<MutableStateFlow<WearUiState>>(flow.vm, "mutableState")
    state.value =
      flow.state.copy(
        realtimeTalk = WearRealtimeTalkSnapshot(status = WearRealtimeTalkStatus.ERROR, conversation = earlier),
        talkStartFailed = true,
      )
    val client = flow.vm.talkTestField("realtimeTalkClient") as WearRealtimeTalkClient
    lateinit var reply: Continuation<WearRealtimeTalkSnapshot>
    lateinit var attemptId: String
    val fixture =
      WearTalkTestFixture(RuntimeEnvironment.getApplication(), client) { id ->
        attemptId = id
        suspendCoroutine { reply = it }
      }
    fixture.rpcReply.complete(Unit)
    flow.vm.startRealtimeTalk()
    flow.idle()
    val pending = checkNotNull(reply.context[Job])
    flow.vm.refresh()
    flow.idle()
    assertTrue(pending.isActive)
    assertEquals(earlier, flow.state.realtimeTalk.conversation)

    if (ambiguous) {
      fun phone(nodeId: String) =
        object : Node {
          override fun getId() = nodeId

          override fun getDisplayName() = nodeId

          override fun isNearby() = true
        }

      val original = flow.state.selectedSession
      val reads = flow.historyRequests
      val listener = Robolectric.buildService(WearProxyListenerService::class.java).create()
      try {
        listener.get().onCapabilityChanged(
          object : CapabilityInfo {
            override fun getName() = WearProtocol.PHONE_CAPABILITY

            override fun getNodes(): Set<Node> = setOf(phone("phone-a"), phone("phone-b"))
          },
        )
        flow.idle()
        reply.resumeWith(Result.success(WearRealtimeTalkSnapshot(attemptId = attemptId, active = true)))
        flow.idle()
        assertTrue(pending.isCancelled)
        assertTrue(flow.historyRequests > reads)
        assertEquals(original, flow.state.selectedSession)
        assertFalse(client.isCapturing.value)
        assertEquals(1, fixture.channelCloses.get())
        assertEquals(earlier, flow.state.realtimeTalk.conversation)
        assertEquals(RuntimeEnvironment.getApplication().getString(R.string.try_again), flow.state.realtimeTalk.statusText)
      } finally {
        listener.destroy()
      }
      return@withFlow
    }
    if (phoneLost) {
      flow.changeReachablePhone(null)
    } else {
      if (failedRefresh) flow.sessionsFails = true else flow.setPhoneAgent("other")
      flow.vm.refresh()
      flow.idle()
    }
    val switched = flow.state
    val cancelledBeforeReply = pending.isCancelled
    if (failedRefresh || phoneLost) {
      assertFalse(switched.connected)
      assertNull(switched.selectedSession)
      reply.resumeWith(Result.success(WearRealtimeTalkSnapshot(attemptId = attemptId, active = true)))
      flow.sessionsFails = false
    } else {
      assertEquals("agent:other:phone", switched.selectedSession?.key)
      reply.resumeWith(Result.failure(WearProxyException("action_rejected", "Stop Talk on your phone.")))
    }
    flow.idle()
    assertFalse(client.isCapturing.value)
    assertFalse(flow.state.talkStartFailed)
    assertEquals(WearRealtimeTalkSnapshot(), flow.state.realtimeTalk)
    assertTrue(cancelledBeforeReply)
    assertFalse(switched.talkBusy)
    assertEquals(WearRealtimeTalkSnapshot(), switched.realtimeTalk)
    assertTrue(fixture.rpcEntered.isCompleted)
    assertEquals(1, fixture.channelCloses.get())
    if (phoneLost) {
      flow.changeReachablePhone("phone-a")
      assertTrue(flow.state.talkStartFailed)
      assertEquals(earlier, flow.state.realtimeTalk.conversation)
      assertEquals(RuntimeEnvironment.getApplication().getString(R.string.phone_unavailable), flow.state.realtimeTalk.statusText)
      assertFalse(client.isCapturing.value)
    } else {
      flow.vm.refresh()
      flow.idle()
      assertEquals(WearRealtimeTalkSnapshot(), flow.state.realtimeTalk)
    }
  }

  @Test
  fun rosterRefreshKeepsTheEndedLiveTranscriptOnlyInItsOriginalChat() =
    withFlow { flow ->
      val earlier = listOf(WearRealtimeTalkEntry("prior", WearRealtimeTalkRole.ASSISTANT, "Earlier reply"))
      val state = ReflectionHelpers.getField<MutableStateFlow<WearUiState>>(flow.vm, "mutableState")
      state.value = flow.state.copy(realtimeTalk = WearRealtimeTalkSnapshot(conversation = earlier))
      flow.vm.refresh()
      flow.idle()
      assertEquals(earlier, flow.state.realtimeTalk.conversation)

      flow.setPhoneAgent("other")
      flow.vm.refresh()
      flow.idle()
      assertEquals("agent:other:phone", flow.state.selectedSession?.key)
      assertEquals(WearRealtimeTalkSnapshot(), flow.state.realtimeTalk)
    }

  @Test
  fun failedRosterRefreshDoesNotRestoreLegacyLiveContentUnderAReusedChatKey() = assertRosterRecovery(legacy = true)

  @Test
  fun failedRosterRefreshRestoresLiveContentOnlyWithAMatchingGateway() = assertRosterRecovery(legacy = false)

  private fun assertRosterRecovery(legacy: Boolean) =
    withFlow { flow ->
      if (legacy) {
        flow.gatewayRoute = null
        flow.vm.refresh()
        flow.idle()
      }
      val original = checkNotNull(flow.state.selectedSession)
      val refusal =
        WearRealtimeTalkSnapshot(
          attemptId = "start-a",
          status = WearRealtimeTalkStatus.ERROR,
          statusText = "Stop Talk on your phone.",
          conversation = listOf(WearRealtimeTalkEntry("prior", WearRealtimeTalkRole.ASSISTANT, "Earlier reply")),
        )
      val state = ReflectionHelpers.getField<MutableStateFlow<WearUiState>>(flow.vm, "mutableState")
      state.value = flow.state.copy(realtimeTalk = refusal, talkStartFailed = true)
      flow.sessionsFails = true
      flow.vm.refresh()
      flow.idle()
      assertNull(flow.state.selectedSession)
      val unavailable = flow.state.realtimeTalk
      flow.sessionsFails = false
      flow.sessionList = """[{"key":"${original.key}","displayName":"Reconnected chat","hasActiveRun":false}]"""
      flow.vm.refresh()
      flow.idle()
      assertEquals(original.key, flow.state.selectedSession?.key)
      assertTrue(flow.state.talkStartFailed)
      val notice = WearRealtimeTalkSnapshot(status = WearRealtimeTalkStatus.ERROR, statusText = "")
      assertEquals(if (legacy) notice else refusal, flow.state.realtimeTalk)
      assertEquals(WearRealtimeTalkSnapshot(), unavailable)
      assertFalse(flow.state.realtimeCapturing)
    }

  @Test
  fun displayedLiveRefusalSurvivesRediscoveryOnlyInTheOriginalChat() =
    withFlow { flow ->
      val refusal =
        WearRealtimeTalkSnapshot(
          attemptId = "refused",
          status = WearRealtimeTalkStatus.ERROR,
          statusText = "Stop Talk on your phone.",
          conversation = listOf(WearRealtimeTalkEntry("prior", WearRealtimeTalkRole.ASSISTANT, "Earlier reply")),
        )
      val state = ReflectionHelpers.getField<MutableStateFlow<WearUiState>>(flow.vm, "mutableState")
      state.value = flow.state.copy(realtimeTalk = refusal, talkStartFailed = true)
      flow.changeReachablePhone(null)
      assertEquals(WearRealtimeTalkSnapshot(), flow.state.realtimeTalk)
      flow.changeReachablePhone("phone-a")
      assertEquals(refusal, flow.state.realtimeTalk)
      assertTrue(flow.state.talkStartFailed)
      assertFalse(flow.state.realtimeCapturing)
      flow.changeReachablePhone(null)
      flow.gatewayRoute = "other-gateway"
      flow.changeReachablePhone("phone-a")
      assertFalse(flow.state.talkStartFailed)
      assertEquals(WearRealtimeTalkSnapshot(), flow.state.realtimeTalk)
    }

  @Test
  fun liveStartRecoveryWaitsForTheOriginalGatewayRoster() =
    withFlow { flow ->
      val original = checkNotNull(flow.state.selectedSession)
      val recovery =
        WearRealtimeTalkSnapshot(
          attemptId = "missed-start",
          status = WearRealtimeTalkStatus.ERROR,
          statusText = "Phone not reachable",
          conversation = listOf(WearRealtimeTalkEntry("prior", WearRealtimeTalkRole.ASSISTANT, "Earlier reply")),
        )
      val state = ReflectionHelpers.getField<MutableStateFlow<WearUiState>>(flow.vm, "mutableState")
      for (route in listOf(original.gatewayRoute, "other-gateway")) {
        state.value = flow.state.resetForPhoneChange(null, recovery)
        flow.gatewayConnected = false
        flow.vm.refresh()
        flow.idle()
        assertNull(flow.state.selectedSession)
        assertFalse(flow.state.talkStartFailed)
        assertTrue(
          flow.state.realtimeTalk.conversation
            .isEmpty(),
        )
        flow.gatewayRoute = route
        flow.gatewayConnected = true
        flow.connection(true)
        assertEquals(original.key, flow.state.selectedSession?.key)
        assertEquals(route, flow.state.selectedSession?.gatewayRoute)
        val sameGateway = route == original.gatewayRoute
        assertEquals(sameGateway, flow.state.talkStartFailed)
        assertEquals(if (sameGateway) recovery else WearRealtimeTalkSnapshot(), flow.state.realtimeTalk)
      }
    }

  @Test
  fun watchChatSurvivesFailedAndOfflineRefreshesUntilAConnectedListRejectsIt() =
    withFlow { flow ->
      flow.sessionList = """[{"key":"agent:main:proof","displayName":"Chat A"},{"key":"agent:main:chat-b","displayName":"Chat B"}]"""
      flow.vm.refresh()
      flow.idle()
      flow.vm.openSession(flow.state.sessions.single { it.key == "agent:main:chat-b" })
      flow.idle()
      flow.historyMessages = """[{"role":"assistant","content":"Watch chat B reply"}]"""

      // A reconnect snapshot request fails transiently (on device: models.list while chat metadata starts).
      flow.sessionsFails = true
      flow.connection(true)
      assertNull(flow.state.selectedSession)
      flow.sessionsFails = false
      flow.emit("final", eventRunId = null, sessionKey = "agent:main:chat-b", eventSequence = 10)
      assertEquals("phone-a", flow.state.phoneNodeId)
      assertTrue(flow.state.connected)
      assertEquals("agent:main:chat-b", flow.state.selectedSession?.key)
      assertEquals(listOf("Watch chat B reply"), flow.state.messages.map { it.text })

      // Controls Refresh while the Gateway is offline returns no roster.
      flow.gatewayConnected = false
      flow.connection(false)
      flow.vm.refresh()
      flow.idle()
      assertNull(flow.state.selectedSession)
      flow.gatewayConnected = true
      flow.connection(true)
      assertEquals("agent:main:chat-b", flow.state.selectedSession?.key)
      assertEquals(listOf("Watch chat B reply"), flow.state.messages.map { it.text })

      // A connected roster that no longer lists the chat still falls back to the phone's chat.
      flow.sessionList = """[{"key":"agent:main:proof","displayName":"Chat A"}]"""
      flow.vm.refresh()
      flow.idle()
      assertEquals("agent:main:proof", flow.state.selectedSession?.key)
    }

  @Test
  fun reconnectRejectsAnArchivedPhoneChatWithoutRejectingAMissingChat() {
    for (archived in listOf(false, true)) {
      withFlow { flow ->
        val chatB = "agent:main:chat-b"
        flow.phoneActiveChat = "main" to chatB
        flow.sessionList = """[{"key":"agent:main:proof","displayName":"Chat A"},{"key":"$chatB","displayName":"Chat B"}]"""
        flow.vm.refresh()
        flow.idle()
        flow.vm.openSession(flow.state.sessions.single { it.key == chatB })
        flow.idle()
        flow.gatewayConnected = false
        flow.connection(false)
        flow.sessionList = """[{"key":"agent:main:proof","displayName":"Chat A"}]"""
        flow.offListSessionKey = "agent:main:unrelated"
        flow.rosterReportsActiveSession = true
        flow.rosterActiveSessionKey = chatB.takeUnless { archived }
        flow.gatewayConnected = true
        flow.connection(true)
        val expected = if (archived) "agent:main:proof" else chatB
        assertEquals(expected, flow.state.selectedSession?.key)
        flow.vm.refresh()
        flow.idle()
        assertEquals(!archived, flow.state.sessions.any { it.key == chatB })
        flow.send()
        assertEquals(expected, flow.sentSessionKeys.last())
      }
    }
  }

  @Test
  fun rosterPhoneTargetReplacesAnEarlierStatusTarget() =
    withFlow { flow ->
      val old = "agent:main:old-phone-chat"
      val next = "agent:main:next-phone-chat"
      flow.phoneActiveChat = "main" to old
      flow.sessionList = """[{"key":"$old","displayName":"Old phone chat"}]"""
      flow.vm.refresh()
      flow.idle()
      flow.vm.openSession(flow.state.sessions.single { it.key == old })
      flow.idle()
      flow.gatewayConnected = false
      flow.connection(false)
      flow.sessionList = """[{"key":"$next","displayName":"Next phone chat"}]"""
      flow.offListSessionKey = "agent:main:unrelated"
      flow.rosterReportsActiveSession = true
      val status = CompletableDeferred<Unit>()
      flow.statusGate = status
      flow.gatewayConnected = true
      flow.connection(true)
      flow.phoneActiveChat = "main" to next
      flow.rosterActiveSessionKey = next
      status.complete(Unit)
      flow.idle()
      assertEquals(next, flow.state.selectedSession?.key)
      flow.send()
      assertEquals(next, flow.sentSessionKeys.last())
    }

  @Test
  fun nextInOrderFinalRecoversTheWatchChatAfterOneTransientHistoryOrRosterFailure() {
    val outcomes =
      listOf("history", "roster").map { failure ->
        var outcome = ""
        withFlow { flow ->
          flow.sessionList = """[{"key":"agent:main:proof","displayName":"Chat A"},{"key":"agent:main:chat-b","displayName":"Chat B"}]"""
          flow.historyMessages = """[{"role":"assistant","content":"Watch chat B reply"}]"""
          flow.vm.refresh()
          flow.idle()
          flow.vm.openSession(flow.state.sessions.single { it.key == "agent:main:chat-b" })
          flow.idle()
          assertEquals("agent:main:chat-b", flow.state.selectedSession?.key)

          var inFlightRoster = ""
          if (failure == "history") {
            // Phone and Gateway stay connected; one chat.history answers unavailable.
            flow.historyFails = true
            flow.historyErrorCode = "unavailable"
            flow.emit("final", eventRunId = null, sessionKey = "agent:main:chat-b")
            flow.historyFails = false
          } else {
            // Let the reconnect roster request actually fail before delivering the next event.
            flow.gatewayConnected = false
            flow.connection(false)
            flow.gatewayConnected = true
            flow.sessionsFails = true
            flow.rpcs.clear()
            flow.connection(true)
            flow.sessionsFails = false
            inFlightRoster = " inFlightRoster=${flow.rpcs}"
          }

          // The next strictly in-order event for chat B: no tap, connection event or gap.
          flow.rpcs.clear()
          flow.emit("final", eventRunId = null, sessionKey = "agent:main:chat-b")
          val recovery = flow.rpcs.toList()
          val accepted = flow.vm.sendReply("Follow-up")
          flow.idle()
          val repeated =
            recovery
              .groupingBy { it }
              .eachCount()
              .filterValues { it > 1 }
              .keys
          outcome = "$failure:$inFlightRoster connected=${flow.state.connected} selected=${flow.state.selectedSession?.key} messages=${flow.state.messages.map { it.text }} accepted=$accepted sent=${flow.sentSessionKeys} repeatedRecoveryRpcs=$repeated recoveryEndsWithHistory=${recovery.lastOrNull() == WearRpcMethod.ChatHistory} | recoveryRpcs=$recovery"
        }
        outcome
      }
    val settled = "connected=true selected=agent:main:chat-b messages=[Watch chat B reply] accepted=true sent=[agent:main:chat-b] repeatedRecoveryRpcs=[] recoveryEndsWithHistory=true"
    assertEquals(
      outcomes.joinToString("\n"),
      listOf("history: $settled", "roster: inFlightRoster=[ProxyStatus, SessionsList] $settled"),
      outcomes.map { it.substringBefore(" | ") },
    )
  }

  private val terminalHistoryOutcomes =
    listOf(
      "settled-finalization-fallback" to WearReplyOutcome.Final,
      "assistant" to WearReplyOutcome.Aborted,
      "terminal-error" to WearReplyOutcome.Error,
    )

  @Test
  fun acceptedSendSettlesOnRemoteErrorAndAbortWithUnchangedHistory() {
    for ((terminal, outcome) in listOf("error" to WearReplyOutcome.Error, "aborted" to WearReplyOutcome.Aborted)) {
      withFlow { flow ->
        flow.send()
        assertNotNull(flow.state.pendingReply)
        flow.emit(terminal)
        assertNull(flow.state.pendingReply)
        assertNull(flow.state.activeRunId)
        assertEquals(outcome, flow.state.replyTerminal?.outcome)
        assertTrue(flow.state.messages.isEmpty())
        flow.vm.refresh()
        flow.idle()
        assertEquals(outcome, flow.state.replyTerminal?.outcome)
        assertEquals(if (terminal == "error") WearConversationFailure.INTERNAL_ERROR else null, flow.state.conversationFailure)
      }
    }
  }

  @Test
  fun foreignAndAnonymousTerminalsCannotSettleAcceptedIdentifiedReply() =
    withFlow { flow ->
      flow.send()
      for (terminal in listOf("final", "aborted", "error")) {
        flow.emit(terminal, eventRunId = "older-run")
        assertNotNull(flow.state.pendingReply)
        assertNull(flow.state.replyTerminal)
        flow.emit(terminal, eventRunId = null)
        assertNotNull(flow.state.pendingReply)
        assertNull(flow.state.replyTerminal)
      }
      flow.emit("final")
      assertNull(flow.state.pendingReply)
      assertEquals(WearReplyOutcome.Final, flow.state.replyTerminal?.outcome)
    }

  @Test
  fun terminalBeforeSendAcknowledgmentSurvivesTheAcknowledgmentHistoryLoad() =
    withFlow { flow ->
      flow.sendGate = CompletableDeferred()
      flow.send()
      assertTrue(flow.state.sending)
      flow.emit("error")
      flow.sendGate?.complete(Unit)
      flow.idle()
      assertEquals(WearReplyOutcome.Error, flow.state.replyTerminal?.outcome)
      assertNull(flow.state.pendingReply)
      assertEquals(false, flow.state.sending)
    }

  @Test
  fun orderedCompleteProjectionsShrinkClearAndRemainUnicodeBounded() =
    withFlow { flow ->
      for (text in listOf("Hello world", "Hello", "")) {
        flow.emit("delta", text = text, complete = true)
        assertEquals(text, flow.state.streamText)
      }
      flow.emit("delta", text = "😀".repeat(2_100), complete = true)
      assertEquals("😀".repeat(2_000), flow.state.streamText)
    }

  @Test
  fun incompleteProjectionsAndSnapshotRacesStillPreservePrefixes() =
    withFlow { flow ->
      flow.emit("delta", text = "Hello world", complete = true)
      flow.emit("delta", text = "Hello", complete = false)
      assertEquals("Hello world", flow.state.streamText)
      flow.emit("delta", text = " world!", complete = false)
      assertEquals("Hello world!", flow.state.streamText)
      assertEquals("Hello world", reconcileWearStreamSnapshot("Hello world", "Hello", liveComplete = true))
      assertEquals("Hello world", reconcileWearStreamSnapshot("Hello world", "", liveComplete = true))
    }

  @Test
  fun historyCannotResurrectATerminatedRunButCanRevealANewerRun() =
    withFlow { flow ->
      flow.send()
      flow.emit("error")
      val ended = flow.state
      val stale = flow.transcript(activeRunId = flow.runId, text = "stale text")
      val reconciled = ended.copy(activeRunId = stale.activeRunId, streamText = stale.activeText).reconcileReplyHistory(stale)
      assertNull(reconciled.activeRunId)
      assertNull(reconciled.streamText)
      assertEquals(ended.replyTerminal, reconciled.replyTerminal)
      val newer = flow.transcript(activeRunId = "newer-run", text = "new text")
      val newRun = ended.copy(activeRunId = newer.activeRunId, streamText = newer.activeText).reconcileReplyHistory(newer)
      assertEquals("newer-run", newRun.activeRunId)
      assertEquals("new text", newRun.streamText)
      assertNull(newRun.replyTerminal)
      val anonymous = flow.transcript(activeRunId = null, text = "anonymous text")
      assertNull(ended.copy(streamText = anonymous.activeText).reconcileReplyHistory(anonymous).replyTerminal)
      assertNull(ended.resetForPhoneChange("phone-b").replyTerminal)
      assertNull(ended.switchSessionContext(checkNotNull(ended.selectedSession).copy(key = "other")).replyTerminal)
      assertNull(ended.switchAgentContext("other").replyTerminal)
    }

  @Test
  fun canonicalOwnedAssistantCanSettleWhenATerminalWasMissed() =
    withFlow { flow ->
      flow.send()
      val reply = WearChatMessage("reply", "assistant", "Done", 1L, idempotencyKey = flow.runId)
      val transcript = flow.transcript().copy(messages = listOf(reply))
      assertNull(
        flow.state
          .copy(messages = listOf(reply))
          .reconcileReplyHistory(transcript)
          .pendingReply,
      )
      assertNotNull(flow.state.reconcileReplyHistory(flow.transcript()).pendingReply)
    }

  @Test
  fun completedRunMustNotSuppressLaterTerminalOnlyError() =
    withFlow { flow ->
      flow.emit("final", eventRunId = "completed-a")
      assertEquals(WearReplyOutcome.Final, flow.state.replyTerminal?.outcome)
      val historyBefore = flow.historyRequests
      flow.emit("error", eventRunId = "external-b")
      assertEquals("A completed run does not own future terminal-only events", WearReplyOutcome.Error, flow.state.replyTerminal?.outcome)
      assertEquals("external-b", flow.state.replyTerminal?.runId)
      assertEquals(WearConversationFailure.INTERNAL_ERROR, flow.state.conversationFailure)
      assertEquals(historyBefore + 1, flow.historyRequests)
    }

  @Test
  fun completedErrorMustClearWhenAnotherTerminalOnlyReplyCompletes() =
    withFlow { flow ->
      flow.emit("error", eventRunId = "completed-a")
      assertEquals(WearReplyOutcome.Error, flow.state.replyTerminal?.outcome)
      assertEquals(WearConversationFailure.INTERNAL_ERROR, flow.state.conversationFailure)
      val historyBefore = flow.historyRequests
      flow.historyMessages = """[{"id":"canonical-b","role":"assistant","content":"Later reply"}]"""
      flow.emit("final", eventRunId = "external-b")
      assertNull("Error from the prior completed run must not poison a later successful reply", flow.state.conversationFailure)
      assertEquals(WearReplyOutcome.Final, flow.state.replyTerminal?.outcome)
      assertEquals("external-b", flow.state.replyTerminal?.runId)
      assertEquals(historyBefore + 1, flow.historyRequests)
      assertEquals(
        "Later reply",
        flow.state.messages
          .single()
          .text,
      )
      flow.vm.refresh()
      flow.idle()
      assertNull(flow.state.conversationFailure)
    }

  @Test
  fun laterTerminalOnlyAbortReloadsCanonicalHistoryWithoutANewMessage() =
    withFlow { flow ->
      flow.emit("final", eventRunId = "completed-a")
      val historyBefore = flow.historyRequests
      flow.emit("aborted", eventRunId = "external-b")
      assertEquals(WearReplyOutcome.Aborted, flow.state.replyTerminal?.outcome)
      assertEquals("external-b", flow.state.replyTerminal?.runId)
      assertEquals(historyBefore + 1, flow.historyRequests)
      assertNull(flow.state.conversationFailure)
    }

  @Test
  fun laterFinalMessageStillReloadsTheRestOfTheCanonicalTranscript() =
    withFlow { flow ->
      flow.emit("error", eventRunId = "completed-a")
      val historyBefore = flow.historyRequests
      flow.historyMessages = """[{"id":"question-b","role":"user","content":"Question from phone"}]"""
      flow.emit(
        "final",
        eventRunId = "external-b",
        message =
          buildJsonObject {
            put("id", "reply-b")
            put("role", "assistant")
            put("content", "New reply")
          },
      )
      assertNull(flow.state.conversationFailure)
      assertEquals(historyBefore + 1, flow.historyRequests)
      assertEquals(listOf("Question from phone", "New reply"), flow.state.messages.map { it.text })
    }

  @Test
  fun delayedForeignTerminalCannotSettleANewPendingReplyAfterACompletedRun() =
    withFlow { flow ->
      flow.emit("error", eventRunId = "completed-a")
      flow.sendGate = CompletableDeferred()
      flow.send()
      val pending = checkNotNull(flow.state.pendingReply)
      val historyBefore = flow.historyRequests
      for (terminal in listOf("final", "error", "aborted")) {
        flow.emit(terminal, eventRunId = "completed-a")
        assertEquals(pending, flow.state.pendingReply)
        assertTrue(flow.state.sending)
        assertNull(flow.state.replyTerminal)
        assertNull(flow.state.conversationFailure)
        assertEquals(historyBefore, flow.historyRequests)
      }
      flow.sendGate?.complete(Unit)
      flow.idle()
      flow.emit("final")
      assertEquals(WearReplyOutcome.Final, flow.state.replyTerminal?.outcome)
      assertNull(flow.state.pendingReply)
    }

  @Test
  fun completedOutcomeStillRejectsStaleSequenceEpochPhoneAndSessionEvents() =
    withFlow { flow ->
      flow.emit("aborted", eventRunId = "completed-a")
      val completed = flow.state.replyTerminal
      flow.emit("error", eventRunId = "older-run", eventSequence = 1)
      assertEquals(completed, flow.state.replyTerminal)
      flow.emit("error", eventRunId = "older-run", eventStreamId = "old-epoch")
      assertEquals(completed, flow.state.replyTerminal)
      flow.emit("error", eventRunId = "other-phone-run", sourceNodeId = "phone-b", eventSequence = 3)
      assertEquals(completed, flow.state.replyTerminal)
      flow.emit("error", eventRunId = "other-session-run", sessionKey = "agent:main:other", eventSequence = 3)
      assertEquals(completed, flow.state.replyTerminal)
      flow.emit("final", eventRunId = "later-run")
      assertEquals("later-run", flow.state.replyTerminal?.runId)
      assertNull(flow.state.conversationFailure)
    }

  @Test
  fun matchingErrorAndAbortAfterAnonymousDeltaSettle() {
    for (terminal in listOf("error", "aborted")) {
      withFlow { flow ->
        flow.send()
        assertNotNull(flow.state.pendingReply)
        flow.emit("delta", eventRunId = null, text = "Anonymous partial reply", complete = false)
        assertNull(flow.state.activeRunId)
        assertNotNull(flow.state.streamText)
        val before = flow.historyRequests
        flow.emit(terminal)
        assertEquals(before + 1, flow.historyRequests)
        assertNull(flow.state.activeRunId)
        assertNull(flow.state.streamText)
        assertTrue(flow.state.messages.isEmpty())
        assertNull("Matching terminal and inactive canonical history must settle the pending reply", flow.state.pendingReply)
      }
    }
  }

  @Test
  fun matchingTerminalWaitsForInactiveCanonicalHistory() =
    withFlow { flow ->
      flow.send()
      flow.emit("delta", eventRunId = null, text = "Anonymous reply")
      flow.historyGate = CompletableDeferred()
      flow.emit("error")
      assertNotNull(flow.state.pendingReply)
      assertEquals("Anonymous reply", flow.state.streamText)
      assertNull(flow.state.replyTerminal)
      assertNull(flow.state.conversationFailure)
      flow.historyGate?.complete(Unit)
      flow.idle()
      assertNull(flow.state.pendingReply)
      assertNull(flow.state.streamText)
      assertEquals(WearReplyOutcome.Error, flow.state.replyTerminal?.outcome)
      assertEquals(WearConversationFailure.INTERNAL_ERROR, flow.state.conversationFailure)
      flow.vm.refresh()
      flow.idle()
      assertEquals(WearReplyOutcome.Error, flow.state.replyTerminal?.outcome)
    }

  @Test
  fun matchingTerminalDoesNotClearAnActiveHistorySnapshot() {
    for (run in listOf(null, "pending", "newer-run")) {
      for (text in listOf("New live reply", "")) {
        withFlow { flow ->
          flow.send()
          flow.emit("delta", eventRunId = null, text = "Anonymous reply")
          val activeRun = if (run == "pending") flow.runId else run
          flow.historyRun = inFlightHistory(activeRun, text)
          flow.emit("error")
          assertEquals(activeRun, flow.state.activeRunId)
          assertEquals(text, flow.state.streamText)
          assertNull(flow.state.replyTerminal)
          assertNull(flow.state.conversationFailure)
        }
      }
    }
  }

  @Test
  fun laterDeltasInvalidateATerminalAwaitingHistory() {
    for (run in listOf(null, "pending", "newer-run")) {
      withFlow { flow ->
        flow.send()
        flow.emit("delta", eventRunId = null, text = "Anonymous reply")
        flow.historyGate = CompletableDeferred()
        flow.emit("error")
        flow.emit("delta", eventRunId = if (run == "pending") flow.runId else run, text = "New live reply")
        flow.historyGate?.complete(Unit)
        flow.idle()
        assertEquals("New live reply", flow.state.streamText)
        assertNull(flow.state.replyTerminal)
        assertNull(flow.state.conversationFailure)
        flow.vm.refresh()
        flow.idle()
        assertNull("A later inactive snapshot cannot revive the superseded terminal", flow.state.replyTerminal)
      }
    }
  }

  @Test
  fun sequenceAndEpochResyncPreserveMatchedCompletionButDiscardItsConversationProjection() {
    for (changedEpoch in listOf(false, true)) {
      withFlow { flow ->
        flow.send()
        val ownRun = flow.runId
        flow.observeReplyCompletion()
        flow.emit("delta", eventRunId = null, text = "Anonymous reply")
        flow.historyGate = CompletableDeferred()
        flow.emit("error")
        flow.emit("error", eventRunId = "unrelated", eventSequence = if (changedEpoch) 3 else 4, eventStreamId = if (changedEpoch) "old-epoch" else "epoch-a")
        flow.historyGate?.complete(Unit)
        flow.idle()
        assertNull(flow.state.pendingReply)
        assertEquals(ownRun, flow.state.replyCompletion?.runId)
        assertEquals(WearReplyOutcome.Error, flow.state.replyCompletion?.outcome)
        assertEquals(listOf<WearChatMessage?>(null), flow.completedReplies)
        assertNull(flow.state.replyTerminal)
        assertNull(flow.state.conversationFailure)
      }
    }
  }

  @Test
  fun foreignAndRunlessTerminalsCannotSettleAnAnonymousPendingStream() {
    for (run in listOf(null, "foreign-run")) {
      for (terminal in listOf("final", "error", "aborted")) {
        withFlow { flow ->
          flow.send()
          val pending = flow.state.pendingReply
          flow.emit("delta", eventRunId = null, text = "Anonymous reply")
          flow.emit(terminal, eventRunId = run)
          assertEquals(pending, flow.state.pendingReply)
          assertNull(flow.state.replyTerminal)
          assertNull(flow.state.conversationFailure)
        }
      }
    }
  }

  @Test
  fun matchingTerminalSurvivesAFailedHistoryRefresh() =
    withFlow { flow ->
      flow.send()
      flow.emit("delta", eventRunId = null, text = "Anonymous reply")
      flow.historyFails = true
      flow.emit("aborted")
      assertNotNull(flow.state.pendingReply)
      assertNull(flow.state.replyTerminal)
      flow.historyFails = false
      flow.vm.refresh()
      flow.idle()
      assertNull(flow.state.pendingReply)
      assertNull(flow.state.conversationFailure)
      assertEquals(WearReplyOutcome.Aborted, flow.state.replyTerminal?.outcome)
    }

  @Test
  fun newerCanonicalReplySupersedesACompletedErrorWithoutALiveEvent() =
    withFlow { flow ->
      flow.emit("error", eventRunId = "completed-a")
      assertEquals(WearConversationFailure.INTERNAL_ERROR, flow.state.conversationFailure)
      flow.historyMessages = """[{"id":"reply-b","role":"assistant","content":"Later successful reply"}]"""
      flow.vm.refresh()
      flow.idle()
      assertEquals(listOf("Later successful reply"), flow.state.messages.map { it.text })
      assertNull("Canonical evidence of a newer reply must clear the completed error", flow.state.conversationFailure)
      assertNull(flow.state.replyTerminal)
    }

  @Test
  fun persistedOwnErrorBeforeTerminalSurvivesRefreshUntilANewerReply() {
    for (previous in listOf("", """{"id":"previous","role":"assistant","content":"Previous reply","timestamp":1},""")) {
      withFlow { flow ->
        flow.send()
        // Both runner entry points await the terminal-error append before emitting the terminal.
        val ownError = """{"id":"own-error","role":"assistant","content":"Partial failed reply","timestamp":2,"idempotencyKey":"${flow.runId}:terminal-error"}"""
        flow.historyMessages = "[$previous$ownError]"
        flow.emit("error")
        flow.vm.refresh()
        flow.idle()
        assertEquals(WearReplyOutcome.Error, flow.state.replyTerminal?.outcome)
        assertEquals(WearConversationFailure.INTERNAL_ERROR, flow.state.conversationFailure)
        flow.historyMessages = """[$previous$ownError,{"id":"newer","role":"assistant","content":"Newer reply","timestamp":3}]"""
        flow.vm.refresh()
        flow.idle()
        assertNull(flow.state.replyTerminal)
        assertNull(flow.state.conversationFailure)
      }
    }
  }

  @Test
  fun terminalOnlyFinalWaitsForHistoryToResolveItsSpeakableReply() =
    withFlow { flow ->
      flow.send()
      flow.observeReplyCompletion()
      flow.historyMessages = """[{"id":"reply","role":"assistant","content":"Ready to speak","idempotencyKey":"${flow.runId}"}]"""
      flow.historyGate = CompletableDeferred()
      flow.emit("final")
      assertEquals(WearReplyOutcome.Final, flow.state.replyTerminal?.outcome)
      assertNull("The UI must not conclude there is no reply while history is pending", flow.state.replyTerminal?.history)
      assertTrue(flow.state.messages.isEmpty())
      flow.historyGate?.complete(Unit)
      flow.idle()
      assertNotNull(flow.state.replyTerminal?.history)
      assertEquals(listOf("Ready to speak"), flow.completedReplies.map { it?.text })
    }

  @Test
  fun coveredTerminalsSettleDraftsAndAllowFollowUp() {
    for ((terminal, missedAck) in listOf("final" to false, "error" to true, "final" to true)) {
      withFlow { flow ->
        val target = checkNotNull(flow.state.draftTarget)
        flow.dropSendAck = missedAck
        flow.send()
        val original = flow.runId
        assertEquals(original, flow.state.pendingReply?.runId)
        flow.historyMessages = """[{"role":"user","content":"Hello"}]"""
        flow.emit(terminal, eventSequence = 2)
        assertEquals(listOf("Hello"), flow.state.messages.map { it.text })
        val draft = flow.vm.drafts.value[target]
        if (terminal == "error") {
          assertEquals("Hello", draft?.text)
        } else {
          assertNull("A completed send must not remain available for retry", draft)
        }
        val followUp = if (terminal == "error") "Hello" else "Follow-up"
        flow.dropSendAck = false
        assertTrue(flow.vm.sendReply(followUp))
        flow.idle()
        assertEquals(listOf("Hello", followUp), flow.sentMessages)
        assertTrue("A known terminal must not reuse its old request", flow.runId != original)
      }
    }
  }

  @Test
  fun missedNotificationReplyFailureCanBeRetriedAfterReconnect() {
    for (missedAck in listOf(false, true)) {
      withFlow { flow ->
        val app = RuntimeEnvironment.getApplication() as WearApplication
        shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        val manager = app.getSystemService(NotificationManager::class.java)
        val session = checkNotNull(flow.state.selectedSession).key
        if (missedAck) {
          flow.stopObserving()
          flow.dropSendAck = true
        }
        WearReplyNotifier(app).show(
          WearInboundEvent(
            sourceNodeId = "phone-a",
            sequence = 1,
            event = WearEventType.Chat,
            payload = Json.parseToJsonElement("""{"state":"final","sessionKey":"$session","gatewayRoute":"gateway-a","message":{"role":"assistant","content":"Question"}}"""),
          ),
        )

        fun finishReply() {
          flow.idle()
          runBlocking {
            app.processScope.coroutineContext[Job]!!
              .children
              .toList()
              .joinAll()
          }
        }

        val input = Intent()
        RemoteInput.addResultsToIntent(arrayOf(RemoteInput.Builder(REPLY_RESULT_KEY).build()), input, Bundle().apply { putCharSequence(REPLY_RESULT_KEY, "My reply") })
        manager.activeNotifications
          .single()
          .notification.actions
          .single()
          .actionIntent
          .send(app, 0, input)
        finishReply()
        val original = flow.sentRunIds.single()
        if (!missedAck) assertTrue(manager.activeNotifications.isEmpty())

        flow.changeReachablePhone(null)
        flow.dropTerminal("failedRunId")
        flow.historyMessages = """[{"role":"user","content":"My reply","idempotencyKey":"$original:user"}]"""
        flow.dropSendAck = false
        flow.failedSendRunId = original
        flow.sendErrorCode = "UNAVAILABLE"
        flow.changeReachablePhone("phone-a")
        if (missedAck) flow.restartProxyClient()
        if (!missedAck) {
          flow.vm.refresh()
          finishReply()
          assertEquals(listOf("My reply"), flow.state.messages.map { it.text })
        }

        fun retryNotification() {
          val failure = manager.activeNotifications.singleOrNull()?.notification
          assertEquals("Reply not sent", failure?.extras?.getString(Notification.EXTRA_TITLE))
          checkNotNull(failure)
            .actions
            .single { it.title.toString() == "Send again" }
            .actionIntent
            .send()
          finishReply()
        }

        if (missedAck) {
          flow.historyGate = CompletableDeferred()
          retryNotification()
          assertEquals(listOf(original, original), flow.sentRunIds)
          flow.sendErrorCode = "chat-input-failed"
        }
        retryNotification()
        val expectedSends = if (missedAck) 4 else 2
        assertEquals(List(expectedSends) { "My reply" }, flow.sentMessages)
        assertEquals(List(expectedSends) { session }, flow.sentSessionKeys)
        assertEquals("gateway-a", flow.sentGatewayRoute)
        assertEquals("A retry must start new work after the original run failed (missedAck=$missedAck)", 2, flow.sentRunIds.distinct().size)
        assertTrue("Accepted retry must dismiss its failure notification", manager.activeNotifications.isEmpty())
      }
    }
  }

  @Test
  @Config(qualifiers = "w400dp-h800dp-mdpi")
  fun reconnectKeepsAnUnacknowledgedFailedMessageAvailableToResend() {
    for (terminal in listOf("completedRunId", "abortedRunId", "failedRunId")) {
      withFlow { flow ->
        flow.observeApp()
        val target = checkNotNull(flow.state.draftTarget)
        flow.dropSendAck = true
        flow.submitFromApp("Check my list")
        val original = flow.runId
        flow.changeReachablePhone(null)
        flow.dropTerminal(terminal)
        flow.historyMessages = """[{"role":"user","content":"Check my list","idempotencyKey":"$original:user"}]"""
        flow.dropSendAck = false
        flow.changeReachablePhone("phone-a")
        flow.idle()

        assertEquals(target, flow.state.draftTarget)
        assertEquals("Reconnect must not send another message", listOf(original), flow.sentRunIds)
        if (terminal == "failedRunId") {
          assertEquals(
            "Keep the failed message without retyping",
            "Check my list",
            flow.vm.drafts.value[target]
              ?.text,
          )
          flow.clickAppAction("Send")
          flow.idle()
          assertEquals(listOf("Check my list", "Check my list"), flow.sentMessages)
          assertEquals(listOf(target.sessionKey, target.sessionKey), flow.sentSessionKeys)
          assertEquals(target.gatewayRoute, flow.sentGatewayRoute)
          assertEquals("A confirmed failure must start a fresh attempt", 2, flow.sentRunIds.distinct().size)
        } else {
          assertNull("Successful and stopped messages must not reappear as drafts", flow.vm.drafts.value[target])
        }
      }
    }
  }

  @Test
  fun aLateAcknowledgmentCannotDiscardTheDraftOfAFailedMessage() =
    withFlow { flow ->
      val target = checkNotNull(flow.state.draftTarget)
      val acknowledgment = CompletableDeferred<Unit>()
      flow.sendGate = acknowledgment
      flow.send()
      flow.emit("error")
      acknowledgment.complete(Unit)
      flow.idle()
      assertEquals(
        "Hello",
        flow.vm.drafts.value[target]
          ?.text,
      )
      assertNull(
        flow.vm.drafts.value[target]
          ?.attempt,
      )
    }

  @Test
  @Config(qualifiers = "en-rUS-w227dp-h227dp-round-xhdpi")
  @GraphicsMode(GraphicsMode.Mode.NATIVE)
  fun lostTerminalWithoutAssistantTextAllowsFollowUpInSameChat() {
    val terminals =
      listOf(
        "completedRunId" to WearReplyOutcome.Final,
        "abortedRunId" to WearReplyOutcome.Aborted,
        "failedRunId" to WearReplyOutcome.Error,
      )
    for ((field, outcome) in terminals) {
      withFlow { flow ->
        flow.observeApp(initialPage = WearHomePage.Controls)
        flow.historyTerminal = field to "earlier-run"
        flow.send()
        flow.emit("delta", text = "Still working")
        assertEquals(flow.runId, flow.state.pendingReply?.runId)
        flow.historyMessages = """[{"role":"user","content":"Hello","idempotencyKey":"${flow.runId}:user"}]"""
        flow.dropTerminal(field)
        if (outcome == WearReplyOutcome.Aborted) {
          flow.abortAccepted = false
          flow.vm.abort()
        } else {
          flow.scrollAppTo(8)
          assertFalse(
            "Refresh must remain available to reconcile a missing terminal",
            SemanticsProperties.Disabled in flow.appAction("Refresh").config,
          )
          flow.clickAppAction("Refresh")
        }
        flow.idle()
        assertEquals(listOf("Hello"), flow.state.messages.map { it.text })
        assertEquals(outcome, flow.state.replyTerminal?.outcome)
        flow.vm.sendReply("Follow-up")
        flow.idle()
        assertEquals(listOf("Hello", "Follow-up"), flow.sentMessages)
      }
    }
  }

  @Test
  fun terminalOnlyFinalCanFinishAfterHistoryConfirmsNoAssistantReply() =
    withFlow { flow ->
      flow.send()
      flow.historyGate = CompletableDeferred()
      flow.emit("final")
      assertNull(flow.state.replyTerminal?.history)
      flow.historyGate?.complete(Unit)
      flow.idle()
      assertNotNull(flow.state.replyTerminal?.history)
      assertTrue(flow.state.messages.isEmpty())
      assertNull(flow.state.pendingReply)
    }

  @Test
  fun emptyHistoryDoesNotForgetTheCompletedOutcomesAssistantBoundary() =
    withFlow { flow ->
      val originalHistory = """[{"id":"old-reply","role":"assistant","content":"Previous reply"}]"""
      flow.historyMessages = originalHistory
      flow.emit("error", eventRunId = "failed-run")
      flow.historyMessages = "[]"
      flow.vm.refresh()
      flow.idle()
      flow.historyMessages = originalHistory
      flow.vm.refresh()
      flow.idle()
      assertEquals(WearReplyOutcome.Error, flow.state.replyTerminal?.outcome)
      assertEquals(WearConversationFailure.INTERNAL_ERROR, flow.state.conversationFailure)
    }

  @Test
  fun terminalOnlyReplyCompletionNeverSelectsAPreservedForeignFinal() =
    withFlow { flow ->
      flow.send()
      flow.observeReplyCompletion()
      flow.emit(
        "final",
        eventRunId = "foreign-run",
        message =
          buildJsonObject {
            put("id", "foreign-message")
            put("role", "assistant")
            put("content", "Foreign reply")
          },
      )
      assertEquals(listOf("Foreign reply"), flow.state.messages.map { it.text })
      assertTrue(flow.completedReplies.isEmpty())
      flow.historyMessages = """[{"id":"own-message","role":"assistant","content":"Own reply","idempotencyKey":"${flow.runId}"}]"""
      flow.historyGate = CompletableDeferred()
      flow.emit("final")
      assertTrue("The real completion effect must await canonical history, not select the foreign final", flow.completedReplies.isEmpty())
      flow.historyGate?.complete(Unit)
      flow.idle()
      assertEquals(listOf("Own reply"), flow.completedReplies.map { it?.text })
    }

  @Test
  fun foreignCanonicalHistoryCannotCompleteANewerPendingReply() =
    withFlow { flow ->
      flow.sendGate = CompletableDeferred()
      flow.send()
      flow.observeReplyCompletion()
      flow.emit(
        "final",
        eventRunId = "foreign-run",
        message =
          buildJsonObject {
            put("id", "foreign-message")
            put("role", "assistant")
            put("content", "Foreign reply")
            put("idempotencyKey", "foreign-run")
          },
      )
      flow.historyMessages = """[{"id":"foreign-message","role":"assistant","content":"Foreign reply","idempotencyKey":"foreign-run"}]"""
      flow.sendGate?.complete(Unit)
      flow.idle()
      assertNotNull("A foreign assistant in the send acknowledgment snapshot cannot settle this reply", flow.state.pendingReply)
      assertTrue(flow.completedReplies.isEmpty())
      flow.historyMessages = """[{"id":"own-message","role":"assistant","content":"Own reply","idempotencyKey":"${flow.runId}"}]"""
      flow.vm.refresh()
      flow.idle()
      assertNull(flow.state.pendingReply)
      assertEquals(listOf("Own reply"), flow.completedReplies.map { it?.text })
    }

  @Test
  fun uncorrelatedCanonicalHistoryCannotCompleteAPendingReply() =
    withFlow { flow ->
      flow.send()
      flow.observeReplyCompletion()
      flow.historyMessages = """[{"id":"unrelated","role":"assistant","content":"Uncorrelated reply"}]"""
      flow.vm.refresh()
      flow.idle()
      assertNotNull("Changed assistant content alone does not identify the pending run", flow.state.pendingReply)
      assertTrue(flow.completedReplies.isEmpty())
      flow.emit("aborted")
      assertNull(flow.state.pendingReply)
      assertEquals(WearReplyOutcome.Aborted, flow.state.replyTerminal?.outcome)
    }

  @Test
  fun terminalErrorCompletionWaitsForCanonicalHistory() =
    withFlow { flow ->
      flow.send()
      flow.observeReplyCompletion()
      flow.historyMessages = """[{"id":"own-partial","role":"assistant","content":"Own partial reply","idempotencyKey":"${flow.runId}"}]"""
      flow.historyGate = CompletableDeferred()
      flow.emit("error")
      assertEquals(WearConversationFailure.INTERNAL_ERROR, flow.state.conversationFailure)
      assertTrue("Terminal-derived errors must not bypass canonical history completion", flow.completedReplies.isEmpty())
      flow.historyGate?.complete(Unit)
      flow.idle()
      assertEquals(listOf("Own partial reply"), flow.completedReplies.map { it?.text })
      assertEquals(WearConversationFailure.INTERNAL_ERROR, flow.state.conversationFailure)
    }

  @Test
  fun rewrittenAssistantBoundaryDoesNotClearACompletedError() =
    withFlow { flow ->
      flow.historyMessages = """[{"id":"reply-a","role":"assistant","content":"Initial content","timestamp":1}]"""
      flow.emit("error", eventRunId = "failed-run")
      flow.historyMessages = """[{"id":"reply-a","role":"assistant","content":"Rewritten content","timestamp":1}]"""
      flow.vm.refresh()
      flow.idle()
      assertEquals("An in-place rewrite is not a later reply", WearReplyOutcome.Error, flow.state.replyTerminal?.outcome)
      assertEquals(WearConversationFailure.INTERNAL_ERROR, flow.state.conversationFailure)
      flow.historyMessages = """[{"id":"reply-a","role":"assistant","content":"Rewritten content","timestamp":1},{"id":"reply-b","role":"assistant","content":"Rewritten content","timestamp":1}]"""
      flow.vm.refresh()
      flow.idle()
      assertNull("A distinct later message remains a newer reply even when its text and timestamp are equal", flow.state.replyTerminal)
    }

  @Test
  fun terminalOnlyCompletionDoesNotSpeakForeignCanonicalHistory() {
    for (terminal in listOf("final", "error", "aborted")) {
      withFlow { flow ->
        flow.send()
        flow.observeReplyCompletion()
        flow.emit(
          "final",
          eventRunId = "foreign-run",
          message =
            buildJsonObject {
              put("id", "foreign-message")
              put("role", "assistant")
              put("content", "Foreign reply")
              put("idempotencyKey", "foreign-run")
            },
        )
        flow.historyMessages = """[{"id":"foreign-message","role":"assistant","content":"Foreign reply","idempotencyKey":"foreign-run"}]"""
        flow.emit(terminal)
        assertNull(flow.state.pendingReply)
        assertEquals("A terminal with no owned assistant settles without selecting foreign text", listOf<WearChatMessage?>(null), flow.completedReplies)
      }
    }
  }

  @Test
  fun terminalCompletionSelectsItsOwnedReplyBeforeAForeignCanonicalTail() =
    withFlow { flow ->
      flow.send()
      flow.observeReplyCompletion()
      flow.historyMessages = """[{"id":"owned","role":"assistant","content":"Owned reply","idempotencyKey":"${flow.runId}"},{"id":"foreign","role":"assistant","content":"Foreign tail","idempotencyKey":"foreign-run"}]"""
      flow.emit("final")
      assertEquals(listOf("Owned reply"), flow.completedReplies.map { it?.text })
    }

  @Test
  fun identifiedFinalMessageRemainsOwnedWithoutAHistoryKey() =
    withFlow { flow ->
      flow.send()
      flow.observeReplyCompletion()
      flow.emit(
        "final",
        message =
          buildJsonObject {
            put("id", "owned-event")
            put("role", "assistant")
            put("content", "Owned event reply")
          },
      )
      assertEquals(listOf("Owned event reply"), flow.completedReplies.map { it?.text })
    }

  @Test
  fun identifiedTerminalCompletionUsesRewrittenCanonicalHistory() {
    for (terminalState in listOf("error", "final", "aborted")) {
      for (canonicalText in listOf("Canonical rewritten reply", "X")) {
        withFlow { flow ->
          flow.send()
          flow.observeReplyCompletion()
          flow.historyMessages = """[{"id":"owned-event","role":"assistant","content":"Original event reply"}]"""
          flow.historyRun = inFlightHistory("foreign-live", "Foreign live text")
          flow.emit(
            terminalState,
            message =
              buildJsonObject {
                put("id", "owned-event")
                put("role", "assistant")
                put("content", "Original event reply")
              },
          )
          // Error events do not accept an assistant-message payload as ownership evidence.
          assertEquals(terminalState != "error", flow.state.replyCompletion?.message != null)
          assertEquals("foreign-live", flow.state.activeRunId)
          assertTrue("Completion must wait while the canonical snapshot is active", flow.completedReplies.isEmpty())

          flow.historyMessages = """[{"id":"owned-event","role":"assistant","content":"$canonicalText"},{"id":"foreign-tail","role":"assistant","content":"Foreign canonical tail"}]"""
          flow.historyRun = null
          flow.emit("final", eventRunId = "foreign-live")

          assertEquals(
            canonicalText,
            flow.state.messages
              .first { it.id == "owned-event" }
              .text,
          )
          assertEquals(
            "$terminalState/$canonicalText: only accepted terminal-message IDs select canonical text, never the foreign tail",
            listOf(canonicalText.takeUnless { terminalState == "error" }),
            flow.completedReplies.map { it?.text },
          )
        }
      }
    }
  }

  @Test
  fun ownedCanonicalHistoryBeforeForeignTailSettlesAMissedTerminal() =
    withFlow { flow ->
      flow.send()
      flow.observeReplyCompletion()
      flow.historyMessages = """[{"id":"own","role":"assistant","content":"Owned reply","idempotencyKey":"${flow.runId}"},{"id":"foreign","role":"assistant","content":"Foreign tail","idempotencyKey":"foreign-run"}]"""
      flow.vm.refresh()
      flow.idle()
      assertNull("The owned assistant exists even when it is not the latest transcript entry", flow.state.pendingReply)
      assertEquals(listOf("Owned reply"), flow.completedReplies.map { it?.text })
    }

  @Test
  fun refreshRetiresConsumedReplyAfterALaterTurnWithoutConfirmingItsText() {
    for (uncertain in listOf(false, true)) {
      withFlow { flow ->
        flow.supportsInputReceipts = true
        flow.vm.refresh()
        flow.idle()
        flow.sendFails = uncertain
        flow.send()
        val ownRun = flow.runId
        flow.observeReplyCompletion()
        flow.historyMessages = """[{"role":"assistant","content":"Later phone reply","idempotencyKey":"later-run"}]"""
        flow.historyTerminal = "completedRunId" to "later-run"
        flow.vm.refresh()
        flow.idle()
        assertNotNull("A different terminal alone cannot settle an unconsumed input", flow.state.pendingReply)

        flow.historyResolvedInputRunId = ownRun
        flow.historyGate = CompletableDeferred()
        flow.vm.refresh()
        flow.idle()
        flow.emit("delta", eventRunId = null, text = "New live reply")
        flow.historyGate?.complete(Unit)
        flow.idle()
        assertFalse("A live event during Refresh keeps sending blocked", flow.state.canSubmitReply)
        assertTrue(flow.completedReplies.isEmpty())
        flow.vm.refresh()
        flow.idle()
        if (uncertain) {
          assertEquals(ownRun, flow.state.pendingReply?.runId)
          assertTrue(flow.completedReplies.isEmpty())
          flow.sendFails = false
          flow.send()
          assertEquals("Uncertain delivery keeps the original retry identity", listOf(ownRun, ownRun), flow.sentRunIds)
        }
        assertNull(flow.state.pendingReply)
        assertNull("The later reply does not establish the original outcome", flow.state.replyCompletion)
        assertEquals("Release the wait without speaking the later reply", listOf<WearChatMessage?>(null), flow.completedReplies)
        assertTrue(flow.vm.sendReply("Follow-up"))
        flow.idle()
        assertEquals("Follow-up", flow.sentMessages.last())
        assertEquals("The follow-up starts new work, not another copy of the original", 2, flow.sentRunIds.distinct().size)
      }
    }
  }

  @Test
  fun shorterNonemptyHistoryCannotSupersedeACompletedError() =
    withFlow { flow ->
      flow.historyMessages = """[{"id":"older","role":"assistant","content":"Older reply","timestamp":1},{"id":"boundary","role":"assistant","content":"Boundary reply","timestamp":2}]"""
      flow.emit("error", eventRunId = "failed-run")
      flow.historyMessages = """[{"id":"older","role":"assistant","content":"Older reply","timestamp":1}]"""
      flow.vm.refresh()
      flow.idle()
      assertEquals("Deleting the tail does not prove a later reply", WearReplyOutcome.Error, flow.state.replyTerminal?.outcome)
      assertEquals(WearConversationFailure.INTERNAL_ERROR, flow.state.conversationFailure)
      flow.historyMessages = """[{"id":"newer","role":"assistant","content":"Newer reply","timestamp":3}]"""
      flow.vm.refresh()
      flow.idle()
      assertNull("A timestamp after the missing boundary still proves a later reply", flow.state.replyTerminal)
    }

  @Test
  fun terminalHistoryBeforeForeignTailSettlesAMissedTerminal() {
    for ((suffix, outcome) in terminalHistoryOutcomes) {
      withFlow { flow ->
        flow.send()
        flow.observeReplyCompletion()
        flow.historyMessages = """[{"id":"owned-fallback","role":"assistant","content":"Owned fallback","idempotencyKey":"${flow.runId}:$suffix"},{"id":"foreign","role":"assistant","content":"Foreign fallback","idempotencyKey":"foreign-run:$suffix"}]"""
        flow.vm.refresh()
        flow.idle()
        assertNull(flow.state.pendingReply)
        assertEquals(outcome, flow.state.replyCompletion?.outcome)
        assertNull("The foreign canonical tail supersedes only the global outcome", flow.state.replyTerminal)
        assertEquals(
          "${flow.runId}:$suffix",
          flow.state.replyCompletion
            ?.message
            ?.idempotencyKey,
        )
        assertEquals(listOf("Owned fallback"), flow.completedReplies.map { it?.text })
        flow.vm.refresh()
        flow.idle()
        assertEquals(outcome, flow.state.replyCompletion?.outcome)
        assertNull(flow.state.replyTerminal)
        assertNull(flow.state.conversationFailure)
        assertEquals(listOf("Owned fallback"), flow.completedReplies.map { it?.text })
      }
    }
  }

  @Test
  fun terminalHistorySelectsOwnedTextWithoutReplacingTheObservedOutcome() {
    for ((suffix) in terminalHistoryOutcomes) {
      for ((terminal, outcome) in listOf("final" to WearReplyOutcome.Final, "aborted" to WearReplyOutcome.Aborted, "error" to WearReplyOutcome.Error)) {
        withFlow { flow ->
          flow.send()
          flow.observeReplyCompletion()
          flow.historyMessages = """[{"id":"owned","role":"assistant","content":"Owned fallback","idempotencyKey":"${flow.runId}:$suffix"},{"id":"foreign","role":"assistant","content":"Foreign fallback","idempotencyKey":"foreign-run:$suffix"}]"""
          flow.emit(terminal)
          assertNull(flow.state.pendingReply)
          assertEquals(outcome, flow.state.replyCompletion?.outcome)
          assertNull("A newer canonical reply does not change the owned observed outcome", flow.state.replyTerminal)
          assertEquals(listOf("Owned fallback"), flow.completedReplies.map { it?.text })
        }
      }
    }
  }

  @Test
  fun foreignAndUnrecognizedFallbackKeysCannotRecoverAMissedTerminal() =
    withFlow { flow ->
      flow.send()
      flow.observeReplyCompletion()
      for (key in listOf(
        "foreign-run:settled-finalization-fallback",
        "${flow.runId}-other:settled-finalization-fallback",
        "prefix-${flow.runId}:settled-finalization-fallback",
        "${flow.runId}:settled-finalization-fallback:extra",
        "${flow.runId}:other-fallback",
        "${flow.runId}:settled-finalization",
        "foreign-run:assistant",
        "${flow.runId}-other:assistant",
        "prefix-${flow.runId}:assistant",
        "${flow.runId}:assistant:extra",
        "foreign-run:terminal-error",
        "${flow.runId}-other:terminal-error",
        "${flow.runId}:terminal-error:extra",
        "cli-assistant:${flow.runId}",
        "hook-block:before_agent_run:user:${flow.runId}",
      )) {
        flow.historyMessages = """[{"id":"unowned","role":"assistant","content":"Unowned reply","idempotencyKey":"$key"}]"""
        flow.vm.refresh()
        flow.idle()
        assertNotNull("Only the exact runtime-owned key may settle this reply: $key", flow.state.pendingReply)
        assertNull(flow.state.replyTerminal)
        assertTrue(flow.completedReplies.isEmpty())
      }
      flow.historyMessages = """[{"id":"bare","role":"assistant","content":"Bare-key reply","idempotencyKey":"${flow.runId}"}]"""
      flow.vm.refresh()
      flow.idle()
      assertNull(flow.state.pendingReply)
      assertEquals(listOf("Bare-key reply"), flow.completedReplies.map { it?.text })
    }

  @Test
  fun nonAssistantTerminalKeysCannotRecoverAMissedTerminal() {
    for ((suffix) in terminalHistoryOutcomes) {
      withFlow { flow ->
        flow.send()
        flow.observeReplyCompletion()
        for (role in listOf("user", "system")) {
          flow.historyMessages = """[{"id":"non-assistant","role":"$role","content":"Not an assistant reply","idempotencyKey":"${flow.runId}:$suffix"}]"""
          flow.vm.refresh()
          flow.idle()
          assertNotNull(flow.state.pendingReply)
          assertNull(flow.state.replyTerminal)
          assertTrue(flow.completedReplies.isEmpty())
        }
      }
    }
  }

  @Test
  fun terminalHistoryDoesNotClearAnActiveHistorySnapshot() {
    for ((suffix) in terminalHistoryOutcomes) {
      for (run in listOf(null, "pending", "newer-run")) {
        for (text in listOf("New live reply", "")) {
          withFlow { flow ->
            flow.send()
            flow.observeReplyCompletion()
            flow.historyMessages = """[{"id":"owned-fallback","role":"assistant","content":"Owned fallback","idempotencyKey":"${flow.runId}:$suffix"}]"""
            val activeRun = if (run == "pending") flow.runId else run
            flow.historyRun = inFlightHistory(activeRun, text)
            flow.vm.refresh()
            flow.idle()
            assertEquals(activeRun, flow.state.activeRunId)
            assertEquals(text, flow.state.streamText)
            assertNull(flow.state.replyTerminal)
            assertTrue(flow.completedReplies.isEmpty())
          }
        }
      }
    }
  }

  @Test
  fun terminalHistoryWaitsForAConcurrentAnonymousDelta() {
    for ((suffix) in terminalHistoryOutcomes) {
      withFlow { flow ->
        flow.send()
        flow.observeReplyCompletion()
        flow.historyMessages = """[{"id":"owned-fallback","role":"assistant","content":"Owned fallback","idempotencyKey":"${flow.runId}:$suffix"}]"""
        flow.historyGate = CompletableDeferred()
        flow.vm.refresh()
        flow.idle()
        flow.emit("delta", eventRunId = null, text = "Unknown live reply")
        flow.historyGate?.complete(Unit)
        flow.idle()
        assertNotNull(flow.state.pendingReply)
        assertEquals("Unknown live reply", flow.state.streamText)
        assertNull(flow.state.replyTerminal)
        assertTrue(flow.completedReplies.isEmpty())
        flow.vm.refresh()
        flow.idle()
        assertNull(flow.state.pendingReply)
        assertEquals(listOf("Owned fallback"), flow.completedReplies.map { it?.text })
      }
    }
  }

  private fun inFlightHistory(
    runId: String?,
    text: String,
  ): JsonObject =
    buildJsonObject {
      runId?.let { put("runId", it) }
      put("text", text)
    }

  private fun withFlow(block: (Flow) -> Unit) {
    val flow = Flow()
    try {
      block(flow)
    } finally {
      flow.close()
    }
  }

  @Test
  fun foreignDeltaCannotConfirmTheWatchesPendingReply() =
    withFlow { flow ->
      flow.send()
      flow.observeReplyCompletion()
      flow.emit("delta", eventRunId = "foreign-run", text = "Foreign reply")
      flow.historyMessages = """[{"id":"foreign-message","role":"assistant","content":"Foreign reply","idempotencyKey":"foreign-run"}]"""
      flow.emit(
        "final",
        eventRunId = "foreign-run",
        message =
          buildJsonObject {
            put("id", "foreign-message")
            put("role", "assistant")
            put("content", "Foreign reply")
            put("idempotencyKey", "foreign-run")
          },
      )
      assertTrue("A foreign run must not be confirmed as this Watch reply", flow.completedReplies.all { it == null })
      assertEquals("The foreign terminal must retain Watch-send ownership", flow.runId, flow.state.pendingReply?.runId)
      assertTrue("Foreign completion must not cancel awaiting feedback", flow.completedReplies.isEmpty())
      assertEquals(listOf("Foreign reply"), flow.state.messages.map { it.text })
      assertNull(flow.state.activeRunId)
      assertNull(flow.state.streamText)
      flow.historyMessages = """[{"id":"foreign-message","role":"assistant","content":"Foreign reply","idempotencyKey":"foreign-run"},{"id":"own-message","role":"assistant","content":"Own reply","idempotencyKey":"${flow.runId}"}]"""
      flow.emit("final")
      assertNull(flow.state.pendingReply)
      assertEquals(listOf("Own reply"), flow.completedReplies.map { it?.text })
    }

  @Test
  fun foreignActiveHistoryAndTerminalsRetainThePendingWatchReply() {
    for (terminal in listOf("final", "error", "aborted")) {
      withFlow { flow ->
        flow.send()
        flow.observeReplyCompletion()
        flow.emit("delta", eventRunId = "foreign-run", text = "Foreign live text")
        flow.historyRun = inFlightHistory("foreign-run", "Foreign live text")
        flow.vm.refresh()
        flow.idle()
        assertEquals("Canonical foreign live state does not own the Watch send", flow.runId, flow.state.pendingReply?.runId)
        assertEquals("foreign-run", flow.state.activeRunId)
        assertEquals("Foreign live text", flow.state.streamText)
        flow.historyRun = null
        flow.emit(terminal, eventRunId = "foreign-run")
        assertEquals(flow.runId, flow.state.pendingReply?.runId)
        assertTrue(flow.completedReplies.isEmpty())
        flow.historyMessages = """[{"id":"own-message","role":"assistant","content":"Own recovered reply","idempotencyKey":"${flow.runId}"}]"""
        flow.vm.refresh()
        flow.idle()
        assertNull(flow.state.pendingReply)
        assertEquals(listOf("Own recovered reply"), flow.completedReplies.map { it?.text })
      }
    }
  }

  @Test
  fun ownTerminalWhileForeignRunIsLiveWaitsWithoutClearingForeignText() {
    for (terminal in listOf("final", "error", "aborted")) {
      withFlow { flow ->
        flow.send()
        flow.observeReplyCompletion()
        flow.emit("delta", eventRunId = "foreign-run", text = "Foreign live text")
        flow.historyRun = inFlightHistory("foreign-run", "Foreign live text")
        flow.emit(terminal)
        assertEquals(flow.runId, flow.state.pendingReply?.runId)
        assertEquals("foreign-run", flow.state.activeRunId)
        assertEquals("Foreign live text", flow.state.streamText)
        assertTrue(flow.completedReplies.isEmpty())
        flow.historyRun = null
        flow.emit("final", eventRunId = "foreign-run")
        assertNull("The recorded own terminal settles when canonical history becomes inactive", flow.state.pendingReply)
        assertEquals("foreign-run", flow.state.replyTerminal?.runId)
        assertEquals(flow.runId, flow.state.replyCompletion?.runId)
        assertEquals(listOf<WearChatMessage?>(null), flow.completedReplies)
      }
    }
  }

  @Test
  fun completingParkedWatchReplyDoesNotReplaceANewerForeignOutcome() {
    for ((foreignTerminal, foreignOutcome) in listOf("error" to WearReplyOutcome.Error, "final" to WearReplyOutcome.Final, "aborted" to WearReplyOutcome.Aborted)) {
      for (ownTerminal in listOf("final", "aborted", "error")) {
        withFlow { flow ->
          flow.send()
          flow.observeReplyCompletion()
          flow.emit("delta", eventRunId = "foreign-run", text = "Foreign live text")
          flow.historyRun = inFlightHistory("foreign-run", "Foreign live text")
          flow.historyMessages = """[{"id":"own-message","role":"assistant","content":"Own reply","idempotencyKey":"${flow.runId}"}]"""
          flow.emit(ownTerminal)
          assertTrue(flow.completedReplies.isEmpty())
          flow.historyRun = null
          flow.historyMessages = """[{"id":"own-message","role":"assistant","content":"Own reply","idempotencyKey":"${flow.runId}"},{"id":"foreign-message","role":"assistant","content":"Foreign reply","idempotencyKey":"foreign-run"}]"""
          flow.emit(foreignTerminal, eventRunId = "foreign-run")
          assertEquals("The latest conversation outcome remains authoritative", foreignOutcome, flow.state.replyTerminal?.outcome)
          assertEquals("foreign-run", flow.state.replyTerminal?.runId)
          assertEquals(if (foreignOutcome == WearReplyOutcome.Error) WearConversationFailure.INTERNAL_ERROR else null, flow.state.conversationFailure)
          assertNull(flow.state.pendingReply)
          assertEquals(listOf("Own reply"), flow.completedReplies.map { it?.text })
          flow.vm.refresh()
          flow.idle()
          assertEquals(foreignOutcome, flow.state.replyTerminal?.outcome)
          assertEquals(if (foreignOutcome == WearReplyOutcome.Error) WearConversationFailure.INTERNAL_ERROR else null, flow.state.conversationFailure)
          assertEquals("Completion remains one-shot", listOf("Own reply"), flow.completedReplies.map { it?.text })
        }
      }
    }
  }

  @Test
  fun emptyActiveStreamRejectsALateInputCallback() {
    for (run in listOf("foreign-run", null)) {
      withFlow { flow ->
        flow.emit("delta", eventRunId = run, text = "", complete = true)
        flow.send()
        assertEquals("No send during an active empty stream", 0, flow.sendRequests)
      }
    }
  }

  @Test
  @Config(qualifiers = "w400dp-h800dp-mdpi")
  fun activeStreamsDisableInputAndExposeWorkingAbortInTheApp() {
    for (run in listOf(null, "identified-run")) {
      for (text in listOf("", "Live reply")) {
        withFlow { flow ->
          flow.observeApp()
          assertTrue(SemanticsProperties.Disabled !in flow.composerAction().config)
          flow.emit("delta", eventRunId = run, text = text)
          assertTrue("Every active stream disables input: run=$run text=$text", SemanticsProperties.Disabled in flow.composerAction().config)
          var accepted = false
          assertEquals(false, flow.vm.sendReply("Late input") { accepted = true })
          assertEquals(false, accepted)
          assertEquals(0, flow.sendRequests)
          val abort = flow.appAction("Abort run")
          assertTrue(SemanticsProperties.Disabled !in abort.config)
          assertEquals(true, abort.config[SemanticsActions.OnClick].action?.invoke())
          flow.idle()
          assertEquals(listOf(run), flow.abortRuns)
          assertNull(flow.state.streamText)
          assertNull(flow.state.activeRunId)
          assertTrue(SemanticsProperties.Disabled !in flow.composerAction().config)
          flow.send()
          assertEquals(1, flow.sendRequests)
        }
      }
    }
  }

  @Test
  fun acknowledgedPendingReplyRejectsAnotherSendUntilItCompletes() =
    withFlow { flow ->
      flow.send()
      val firstRun = flow.runId
      flow.observeReplyCompletion()
      assertEquals(false, flow.state.sending)
      assertNull(flow.state.activeRunId)
      assertNull(flow.state.streamText)
      var accepted = false
      assertEquals(false, flow.vm.sendReply("Second message") { accepted = true })
      flow.idle()
      assertEquals(false, accepted)
      assertEquals(firstRun, flow.state.pendingReply?.runId)
      assertEquals(1, flow.sendRequests)
      flow.historyMessages = """[{"id":"own","role":"assistant","content":"First reply","idempotencyKey":"$firstRun"}]"""
      flow.emit("final", eventRunId = firstRun)
      assertEquals(listOf("First reply"), flow.completedReplies.map { it?.text })
      assertEquals(true, flow.vm.sendReply("Second message"))
      flow.idle()
      assertEquals(2, flow.sendRequests)
    }

  @Test
  @Config(qualifiers = "w400dp-h800dp-mdpi")
  fun runlessStopAcknowledgmentReleasesAppInputWithoutSpeakingForeignHistory() {
    for ((command, aborted) in listOf("/stop" to false, "stop" to true)) {
      withFlow { flow ->
        flow.observeApp(autoSpeak = true)
        val speech = shadowOf(checkNotNull(ShadowTextToSpeech.getLastTextToSpeechInstance()))
        speech.onInitListener.onInit(TextToSpeech.SUCCESS)
        // Exact Phone projectAck shape: Gateway ok and runIds are not forwarded.
        flow.sendAck = buildJsonObject { put("aborted", aborted) }
        flow.sendGate = CompletableDeferred()
        flow.submitFromApp(command)
        val controlRun = flow.runId
        assertEquals(controlRun, flow.state.pendingReply?.runId)
        flow.historyMessages = """[{"id":"foreign","role":"assistant","content":"Foreign reply","idempotencyKey":"foreign-run"}]"""
        flow.sendGate?.complete(Unit)
        flow.idle()
        assertEquals(false, flow.state.sending)
        assertNull(flow.state.pendingReply)
        assertEquals(controlRun, flow.state.replyCompletion?.runId)
        assertEquals(WearReplyOutcome.Canceled, flow.state.replyCompletion?.outcome)
        assertNull(speech.lastSpokenText)
        assertTrue(SemanticsProperties.Disabled !in flow.composerAction().config)

        flow.sendAck = null
        flow.sendGate = null
        flow.submitFromApp("Next message")
        assertEquals(listOf(command, "Next message"), flow.sentMessages)
        assertTrue(controlRun != flow.runId)
        assertEquals(flow.runId, flow.state.pendingReply?.runId)
        flow.historyMessages = """[{"id":"next","role":"assistant","content":"Next reply","idempotencyKey":"${flow.runId}"}]"""
        flow.emit("final")
        assertNull(flow.state.pendingReply)
        assertEquals(listOf("Next reply"), speech.spokenTextList)
      }
    }
  }

  @Test
  fun runlessControlCompletionRetiresPendingAbortButPreservesForeignStream() =
    withFlow { flow ->
      flow.sendAck = buildJsonObject { put("aborted", false) }
      flow.sendGate = CompletableDeferred()
      assertEquals(true, flow.vm.sendReply("/stop"))
      flow.idle()
      val controlRun = flow.runId
      flow.observeReplyCompletion()
      flow.abortGate = CompletableDeferred()
      flow.abortAccepted = false
      flow.vm.abort()
      flow.idle()
      assertEquals(controlRun, flow.state.pendingAbortRunId)
      flow.historyRun = inFlightHistory("foreign-run", "Foreign live")
      flow.emit("delta", eventRunId = "foreign-run", text = "Foreign live")
      flow.sendGate?.complete(Unit)
      flow.idle()
      assertNull(flow.state.pendingReply)
      assertNull(flow.state.replyAbort)
      assertEquals(listOf<WearChatMessage?>(null), flow.completedReplies)
      assertEquals("foreign-run", flow.state.activeRunId)
      assertEquals("Foreign live", flow.state.streamText)
      assertEquals(false, flow.vm.sendReply("Next message"))
      flow.abortGate?.complete(Unit)
      flow.idle()
      assertEquals("foreign-run", flow.state.activeRunId)
      assertEquals(WearReplyOutcome.Canceled, flow.state.replyCompletion?.outcome)
    }

  @Test
  fun ordinaryAndEmptySendAcknowledgmentsDoNotCompletePendingReply() {
    for (ack in listOf(null, JsonObject(emptyMap()))) {
      withFlow { flow ->
        flow.sendAck = ack
        flow.send()
        flow.observeReplyCompletion()
        assertEquals(false, flow.state.sending)
        assertEquals(flow.runId, flow.state.pendingReply?.runId)
        assertNull(flow.state.replyCompletion)
        assertTrue(flow.completedReplies.isEmpty())
        assertEquals(false, flow.vm.sendReply("Next message"))
      }
    }
  }

  @Test
  fun staleControlAcknowledgmentCannotEndANewerSendOrOverwriteItsTerminal() =
    withFlow { flow ->
      val oldGate = CompletableDeferred<Unit>()
      flow.sendGate = oldGate
      flow.sendAck = buildJsonObject { put("aborted", true) }
      assertEquals(true, flow.vm.sendReply("/stop"))
      flow.idle()
      val oldRun = flow.runId
      val session = checkNotNull(flow.state.selectedSession)
      flow.vm.openSession(session.copy(key = "agent:main:other"))
      flow.idle()
      flow.vm.openSession(session)
      flow.idle()
      val nextGate = CompletableDeferred<Unit>()
      flow.sendGate = nextGate
      flow.sendAck = null
      assertEquals(true, flow.vm.sendReply("Next message"))
      flow.idle()
      val nextRun = flow.runId
      assertTrue(oldRun != nextRun)
      oldGate.complete(Unit)
      flow.idle()
      assertEquals(nextRun, flow.state.pendingReply?.runId)
      assertTrue(flow.state.sending)
      assertNull(flow.state.replyCompletion)
      flow.emit("error", eventRunId = nextRun)
      nextGate.complete(Unit)
      flow.idle()
      assertNull(flow.state.pendingReply)
      assertEquals(nextRun, flow.state.replyCompletion?.runId)
      assertEquals(WearReplyOutcome.Error, flow.state.replyCompletion?.outcome)
    }

  @Test
  fun acceptedCallbackCannotReenterAndReplaceTheReservedSend() =
    withFlow { flow ->
      var nestedAccepted: Boolean? = null
      var firstRun: String? = null
      assertEquals(
        true,
        flow.vm.sendReply("First message") { runId ->
          firstRun = runId
          nestedAccepted = flow.vm.sendReply("Second message")
        },
      )
      flow.idle()
      assertEquals(false, nestedAccepted)
      assertEquals(firstRun, flow.state.pendingReply?.runId)
      assertEquals(listOf(firstRun), flow.sentRunIds)
    }

  @Test
  @Config(qualifiers = "w400dp-h800dp-mdpi")
  fun pendingOnlyAppDisablesInputButKeepsAbortAndExplicitNavigationAvailable() {
    for (navigate in listOf(false, true)) {
      withFlow { flow ->
        flow.sessionList = """[{"key":"agent:main:proof","displayName":"Test chat","hasActiveRun":false},{"key":"agent:main:other","displayName":"Other chat","hasActiveRun":false}]"""
        flow.vm.refresh()
        flow.idle()
        flow.observeApp()
        flow.send()
        val firstRun = flow.runId
        assertTrue(SemanticsProperties.Disabled in flow.composerAction().config)
        val context = flow.appAction("Session: Test chat")
        assertTrue("Explicit context navigation is not a new reply", SemanticsProperties.Disabled !in context.config)
        if (navigate) {
          assertEquals(true, context.config[SemanticsActions.OnClick].action?.invoke())
          flow.clickAppAction("Other chat")
          flow.idle()
          assertEquals("agent:main:other", flow.state.selectedSession?.key)
        } else {
          flow.abortFails = true
          flow.clickAppAction("Abort run")
          flow.idle()
          assertEquals("A failed Abort retains the pending owner", firstRun, flow.state.pendingReply?.runId)
          assertTrue(SemanticsProperties.Disabled in flow.composerAction().config)
          assertTrue(SemanticsProperties.Disabled !in flow.appAction("Abort run").config)
          flow.abortFails = false
          flow.clickAppAction("Abort run")
          flow.idle()
          assertEquals("Pending-only Abort targets the owned send", listOf(firstRun, firstRun), flow.abortRuns)
        }
        assertNull(flow.state.pendingReply)
        assertTrue(SemanticsProperties.Disabled !in flow.composerAction().config)
        assertEquals(true, flow.vm.sendReply("New message"))
        flow.idle()
        assertEquals(2, flow.sendRequests)
      }
    }
  }

  @Test
  @Config(qualifiers = "w400dp-h800dp-mdpi")
  fun unconfirmedReplyRetriesItsOriginalKeyAndSendsOnlyAnExplicitEditAsNew() {
    for (originalOutcome in listOf("final-before", "final-after", "stop", "accepted-copy")) {
      withFlow { flow ->
        flow.sendFails = true
        assertTrue(flow.vm.sendReply("  Hello  "))
        flow.idle()
        val first = flow.runId
        flow.observeApp(autoSpeak = true)
        val speech = shadowOf(checkNotNull(ShadowTextToSpeech.getLastTextToSpeechInstance()))
        speech.onInitListener.onInit(TextToSpeech.SUCCESS)
        flow.vm.refresh()
        flow.idle()
        assertEquals(false, flow.vm.sendReply("Different message"))

        flow.clickAppAction("Send again", inDialog = true)
        flow.idle()
        assertEquals(listOf(first, first), flow.sentRunIds)
        flow.clickAppAction("Edit as a new message", inDialog = true)
        val field = checkNotNull(flow.editableDraft(inDialog = true))
        field.config[SemanticsActions.SetText].action?.invoke(AnnotatedString("Edited message"))
        flow.sendFails = originalOutcome != "accepted-copy"
        flow.sendErrorCode = "invalid_request"
        val copyGate = CompletableDeferred<Unit>()
        flow.sendGate = copyGate
        flow.clickAppAction("Send new message", inDialog = true)
        flow.idle()
        assertEquals(listOf("Hello", "Hello", "Edited message"), flow.sentMessages)
        assertTrue(flow.runId != first)

        val reply =
          buildJsonObject {
            put("id", "reply")
            put("role", "assistant")
            put("content", "Original reply")
            put("idempotencyKey", first)
          }
        flow.historyMessages = "[$reply]"
        if (originalOutcome == "stop") {
          flow.emit("delta", text = "Working", eventRunId = first)
          flow.abortGate = CompletableDeferred()
          flow.clickAppAction("Abort run")
          flow.emit("aborted", eventRunId = first)
        } else if (originalOutcome != "final-after") {
          flow.historyMessages = "[]"
          flow.emit("final", eventRunId = first, message = reply)
        }
        copyGate.complete(Unit)
        flow.idle()
        if (originalOutcome == "final-after") flow.emit("final", eventRunId = first)
        if (originalOutcome == "final-before" || originalOutcome == "accepted-copy") {
          assertTrue("Original reply must survive an early history snapshot", flow.state.messages.any { it.text == "Original reply" })
        }
        if (originalOutcome == "stop") {
          assertTrue("Speech must wait for the original's Stop", speech.spokenTextList.isEmpty())
          flow.abortGate?.complete(Unit)
        }
        flow.idle()
        val speaksOriginal = originalOutcome == "final-before" || originalOutcome == "final-after"
        assertEquals(if (speaksOriginal) listOf("Original reply") else emptyList(), speech.spokenTextList)
      }
    }
  }

  @Test
  fun aDefinitelyRejectedCopyKeepsOnlyAnUnconfirmedOriginal() {
    for (confirmation in listOf(null, "delta", "final", "stop")) {
      withFlow { flow ->
        val target = checkNotNull(flow.state.draftTarget)
        flow.sendFails = true
        flow.send()
        val original = flow.runId
        if (confirmation == "final") {
          val chat = checkNotNull(flow.state.selectedSession)
          flow.vm.openSession(chat.copy(key = "agent:main:other"))
          flow.idle()
          flow.vm.openSession(chat)
          flow.idle()
        }
        flow.vm.editDraft(target, "Edited message")
        flow.sendErrorCode = "invalid_request"
        val gate = CompletableDeferred<Unit>()
        flow.sendGate = gate
        val edited = checkNotNull(flow.vm.drafts.value[target])
        flow.vm.sendReply(target, edited.text, edited)
        flow.idle()
        if (confirmation == "stop") {
          flow.emit("delta", text = "Working", eventRunId = original)
          flow.historyFails = true
          flow.vm.abort()
          flow.idle()
          assertEquals(listOf(original), flow.abortRuns)
        } else {
          confirmation?.let { flow.emit(it, eventRunId = original) }
        }
        if (confirmation == "final") {
          flow.historyMessages = """[{"id":"original-result","role":"assistant","content":"Original reply","idempotencyKey":"$original"}]"""
        }
        gate.complete(Unit)
        flow.idle()

        val kept = checkNotNull(flow.vm.drafts.value[target])
        assertEquals("Edited message", kept.text)
        assertEquals("Original request available for retry", original.takeIf { confirmation == null }, kept.attempt?.idempotencyKey)
        if (confirmation == "final") assertTrue(flow.state.messages.any { it.id == "original-result" })
        if (confirmation == "delta") assertEquals(WearPendingReply(original), flow.state.pendingReply)
        if (confirmation == "stop") assertTrue("An acknowledged stop must release the composer", flow.state.canSubmitReply)
        if (confirmation == null) {
          flow.sendFails = false
          assertTrue(flow.vm.sendReply(target, "Hello", kept))
          flow.idle()
          assertEquals(original, flow.runId)
        }
      }
    }
  }

  @Test
  @Config(qualifiers = "w400dp-h800dp-mdpi")
  fun confirmingTheOriginalLeavesItsPrefilledCopyOpen() =
    withFlow { flow ->
      flow.observeApp()
      flow.sendFails = true
      flow.send()
      val original = flow.runId
      flow.clickAppAction("Edit as a new message", inDialog = true)
      flow.emit("final", eventRunId = original)
      flow.settleApp()
      val field = checkNotNull(flow.editableDraft(inDialog = true))
      assertEquals("Hello", field.config[SemanticsProperties.EditableText].text)
      field.config[SemanticsActions.SetText].action?.invoke(AnnotatedString("My copy"))
      flow.sendFails = false
      flow.clickAppAction("Send new message", inDialog = true)
      flow.idle()
      assertEquals(listOf("Hello", "My copy"), flow.sentMessages)
      assertTrue(flow.runId != original)
    }

  @Test
  @Config(qualifiers = "w192dp-h192dp-round-xhdpi")
  @GraphicsMode(GraphicsMode.Mode.NATIVE)
  fun aLongUnconfirmedMessageKeepsItsRecoveryActionsInView() =
    withFlow { flow ->
      flow.observeMainActivity(WearLaunchTarget.Chat)
      val message = List(15) { "Shopping item ${it + 1}" }.joinToString("\n")
      flow.sendFails = true
      assertTrue(flow.vm.sendReply(message))
      flow.settleApp()
      for (label in listOf("Send again", "Edit as a new message")) {
        val action = flow.appAction(label, inDialog = true)
        assertTrue("$label must be fully in view", action.size.height > 0 && action.boundsInRoot.height >= action.size.height - 1)
      }
    }

  @Test
  @Config(qualifiers = "w400dp-h800dp-mdpi")
  fun freshGatewayValidationRejectionAllowsDifferentAppInput() =
    withFlow { flow ->
      flow.observeApp()
      flow.sendFails = true
      flow.sendErrorCode = "INVALID_REQUEST"
      flow.submitFromApp("Blocked message")
      val rejectedRun = flow.runId
      assertEquals(false, flow.state.sending)
      assertNull(flow.state.pendingReply)
      assertNull(flow.state.replyCompletion)
      assertTrue(SemanticsProperties.Disabled !in flow.composerAction().config)

      flow.sendFails = false
      flow.submitFromApp("Corrected message")
      assertEquals(listOf("Blocked message", "Corrected message"), flow.sentMessages)
      assertTrue(rejectedRun != flow.runId)
      assertEquals(flow.runId, flow.state.pendingReply?.runId)
      assertNull(flow.state.failure)
      flow.emit("final")
      assertNull(flow.state.pendingReply)
      assertTrue(SemanticsProperties.Disabled !in flow.composerAction().config)
    }

  @Test
  @Config(qualifiers = "w400dp-h800dp-mdpi")
  fun retryOfTerminalInputSendsTheSameTextOnceWithAFreshKey() {
    for (code in listOf("chat-input-cancelled", "chat-input-failed")) {
      withFlow { flow ->
        flow.observeApp()
        flow.sendFails = true
        flow.submitFromApp("Hello")
        val original = flow.runId
        flow.clickAppAction("Send again", inDialog = true)
        flow.idle()
        assertEquals("An ambiguous failure must preserve the original request", listOf(original, original), flow.sentRunIds)

        flow.sendFails = false
        flow.failedSendRunId = original
        flow.sendErrorCode = code
        flow.clickAppAction("Send again", inDialog = true)
        flow.idle()
        assertTrue("Send again must start new work after $code", flow.runId != original)
        assertEquals(listOf(original, original, original, flow.runId), flow.sentRunIds)
        assertEquals(listOf("Hello", "Hello", "Hello", "Hello"), flow.sentMessages)
        assertEquals(flow.runId, flow.state.pendingReply?.runId)
        assertNull(flow.state.failure)
      }
    }
  }

  @Test
  fun stopDuringTerminalReplayNeverStartsAReplacement() {
    for (code in listOf("chat-input-cancelled", "chat-input-failed")) {
      for (stopAnswersFirst in listOf(false, true)) {
        withFlow { flow ->
          flow.sendFails = true
          flow.send()
          val original = flow.runId
          flow.sendErrorCode = code
          flow.sendGate = CompletableDeferred()
          flow.send()
          flow.abortAccepted = !stopAnswersFirst
          if (!stopAnswersFirst) flow.abortGate = CompletableDeferred()
          flow.vm.abort()
          flow.idle()
          flow.sendGate?.complete(Unit)
          flow.idle()
          flow.abortGate?.complete(Unit)
          flow.idle()
          assertEquals(listOf(original, original), flow.sentRunIds)
          assertNull(flow.vm.drafts.value[flow.state.draftTarget])
          assertEquals(WearReplyOutcome.Canceled, flow.state.replyCompletion?.outcome)
        }
      }
    }
  }

  @Test
  fun rejectedRetryPreservesUncertainDeliveryAcrossFailureAndRediscovery() {
    for (code in listOf("INVALID_REQUEST", "invalid_request")) {
      for (disconnected in listOf(false, true)) {
        withFlow { flow ->
          val oldGate = if (disconnected) CompletableDeferred<Unit>() else null
          flow.sendGate = oldGate
          flow.sendFails = true
          flow.send()
          val uncertainRun = flow.runId
          if (disconnected) {
            flow.connection(false)
            flow.connection(true)
          }
          flow.sendGate = null
          flow.sendErrorCode = code
          assertEquals(true, flow.vm.sendReply("Hello"))
          flow.idle()
          oldGate?.complete(Unit)
          flow.idle()
          assertEquals(listOf(uncertainRun, uncertainRun), flow.sentRunIds)
          assertEquals(uncertainRun, flow.state.pendingReply?.runId)
          assertEquals(true, flow.state.pendingReply?.retryable)
          assertEquals(false, flow.vm.sendReply("Different message"))
          flow.vm.refresh()
          flow.idle()
          assertEquals(uncertainRun, flow.state.pendingReply?.runId)

          flow.sendFails = false
          assertEquals(true, flow.vm.sendReply("Hello"))
          flow.idle()
          assertEquals(listOf(uncertainRun, uncertainRun, uncertainRun), flow.sentRunIds)
          assertEquals(false, flow.state.pendingReply?.retryable)
        }
      }
    }
  }

  @Test
  @Config(qualifiers = "w400dp-h800dp-mdpi")
  fun phoneValidationRejectionReleasesAppInputAndRetiresOnlyRejectedSend() =
    withFlow { flow ->
      // WearProxyControllerTest.rejectsUnknownOrOversizedWatchFieldsBeforeGateway
      // proves this exact lowercase wire error for 4,001 characters without a Gateway call.
      val invalidText = "x".repeat(4_001)
      val rejectedGate = CompletableDeferred<Unit>()
      val oldAbortGate = CompletableDeferred<Unit>()
      flow.observeApp(autoSpeak = true)
      val speech = shadowOf(checkNotNull(ShadowTextToSpeech.getLastTextToSpeechInstance()))
      speech.onInitListener.onInit(TextToSpeech.SUCCESS)
      flow.sendFails = true
      flow.sendErrorCode = "invalid_request"
      flow.sendGate = rejectedGate
      flow.submitFromApp(invalidText)
      val rejectedRun = flow.runId
      assertTrue(flow.state.sending)
      flow.abortAccepted = false
      flow.abortGate = oldAbortGate
      flow.clickAppAction("Abort run")
      flow.idle()
      assertEquals(rejectedRun, flow.state.pendingAbortRunId)
      rejectedGate.complete(Unit)
      flow.idle()
      assertEquals(false, flow.state.sending)
      assertNull(flow.state.pendingReply)
      assertNull(flow.state.replyAbort)
      assertNull(flow.state.replyCompletion)
      assertEquals(WearConversationFailure.INTERNAL_ERROR, flow.state.conversationFailure)
      assertTrue(SemanticsProperties.Disabled !in flow.composerAction().config)

      flow.sendGate = null
      flow.submitFromApp(invalidText)
      assertTrue("Definite rejection retires the key even for identical input", rejectedRun != flow.runId)
      assertNull(flow.state.pendingReply)
      assertEquals(false, flow.state.sending)

      val correctedGate = CompletableDeferred<Unit>()
      flow.sendFails = false
      flow.sendGate = correctedGate
      flow.submitFromApp("Corrected message")
      val correctedRun = flow.runId
      assertEquals(listOf(invalidText, invalidText, "Corrected message"), flow.sentMessages)
      assertEquals(3, flow.sentRunIds.distinct().size)
      assertEquals(correctedRun, flow.state.pendingReply?.runId)
      assertTrue(flow.state.sending)
      assertNull(flow.state.failure)
      val historyRequests = flow.historyRequests
      oldAbortGate.complete(Unit)
      flow.idle()
      assertEquals("Retired Abort cannot reload over the corrected send", historyRequests, flow.historyRequests)
      assertEquals(correctedRun, flow.state.pendingReply?.runId)
      assertTrue(flow.state.sending)
      assertNull(flow.state.failure)
      assertTrue(SemanticsProperties.Disabled in flow.composerAction().config)

      correctedGate.complete(Unit)
      flow.idle()
      assertEquals(false, flow.state.sending)
      assertEquals(correctedRun, flow.state.pendingReply?.runId)
      assertTrue("Rejected sends must not speak a reply", speech.spokenTextList.isEmpty())
      flow.historyMessages = """[{"id":"corrected","role":"assistant","content":"Corrected reply","idempotencyKey":"$correctedRun"}]"""
      flow.emit("final", eventRunId = correctedRun)
      assertNull(flow.state.pendingReply)
      assertTrue(SemanticsProperties.Disabled !in flow.composerAction().config)
      assertEquals(listOf("Corrected reply"), speech.spokenTextList)
    }

  @Test
  fun successfulSendSettlesBeforeStopAcknowledgmentOrDisconnect() =
    withFlow { flow ->
      val target = checkNotNull(flow.state.draftTarget)
      flow.dropSendAck = true
      flow.send()
      val original = flow.runId
      flow.abortGate = CompletableDeferred()
      flow.vm.abort()
      flow.idle()
      flow.emit("final")
      flow.changeReachablePhone(null)
      flow.abortGate?.complete(Unit)
      flow.idle()
      flow.changeReachablePhone("phone-a")
      assertNull("A completed message must not reappear after an interrupted Stop", flow.vm.drafts.value[target])
      assertEquals(listOf(original), flow.sentRunIds)
    }

  @Test
  fun abortingAnAmbiguousPendingSendRetiresItsRetryKey() {
    for (terminalBeforeAck in listOf(null, "event", "history", "reconnected-event", "reconnected-history")) {
      withFlow { flow ->
        val reconnected = terminalBeforeAck?.startsWith("reconnected") == true
        flow.sendFails = terminalBeforeAck == null
        flow.dropSendAck = reconnected
        if (terminalBeforeAck != null && !reconnected) flow.sendGate = CompletableDeferred()
        flow.send()
        val firstRun = flow.runId
        if (reconnected) {
          flow.changeReachablePhone(null)
          flow.historyRun = inFlightHistory(firstRun, "")
          flow.changeReachablePhone("phone-a")
          assertEquals(firstRun, flow.state.activeRunId)
          assertNull(flow.state.pendingReply)
          assertEquals(
            firstRun,
            flow.vm.drafts.value[flow.state.draftTarget]
              ?.attempt
              ?.idempotencyKey,
          )
          flow.dropSendAck = false
          flow.historyRun = null
        }
        flow.abortGate = CompletableDeferred()
        flow.vm.abort()
        flow.idle()
        if (terminalBeforeAck != null) {
          if (terminalBeforeAck.endsWith("event")) {
            flow.emit("error")
          } else {
            flow.historyTerminal = "failedRunId" to firstRun
            flow.vm.refresh()
            flow.idle()
          }
          flow.sendGate?.complete(Unit)
          flow.idle()
          flow.emit("aborted")
        }
        flow.abortGate?.complete(Unit)
        flow.idle()
        assertNull(flow.state.pendingReply)
        assertNull("The exact abort ACK proves the original send was delivered", flow.vm.drafts.value[flow.state.draftTarget])
        assertEquals(WearReplyOutcome.Canceled, flow.state.replyCompletion?.outcome)
        assertEquals("Stop must not resend the message", listOf(firstRun), flow.sentRunIds)
        flow.sendFails = false
        flow.send()
        assertTrue("Abort must retire the ambiguous request, not replay it", flow.runId != firstRun)
      }
    }
  }

  @Test
  fun exactAbortKeepsOnlyAnInterveningNonemptyEdit() {
    for (ownerState in listOf("ambiguous", "terminal", "reconnected")) {
      for (edit in listOf("Next message", "", "Hello")) {
        withFlow { flow ->
          val owner = checkNotNull(flow.state.draftTarget)
          val terminalBeforeAck = ownerState != "ambiguous"
          flow.sendFails = !terminalBeforeAck
          flow.dropSendAck = ownerState == "reconnected"
          if (ownerState == "terminal") flow.sendGate = CompletableDeferred()
          flow.send()
          if (ownerState == "reconnected") {
            flow.changeReachablePhone(null)
            flow.historyRun = inFlightHistory(flow.runId, "")
            flow.changeReachablePhone("phone-a")
            assertEquals(flow.runId, flow.state.activeRunId)
            assertNull(flow.state.pendingReply)
            flow.dropSendAck = false
            flow.historyRun = null
          }
          flow.abortGate = CompletableDeferred()
          flow.vm.abort()
          flow.idle()
          if (terminalBeforeAck) flow.emit("error")
          flow.vm.editDraft(owner, "Intervening edit")
          flow.vm.editDraft(owner, edit)
          assertEquals(
            flow.runId,
            flow.vm.drafts.value[owner]
              ?.attempt
              ?.idempotencyKey,
          )
          if (terminalBeforeAck) {
            flow.sendGate?.complete(Unit)
            flow.idle()
            flow.emit("aborted")
          }
          flow.abortGate?.complete(Unit)
          flow.idle()
          assertEquals(
            edit.takeIf { it.isNotEmpty() },
            flow.vm.drafts.value[owner]
              ?.text,
          )
          assertNull(
            flow.vm.drafts.value[owner]
              ?.attempt,
          )
          assertEquals(WearReplyOutcome.Canceled, flow.state.replyCompletion?.outcome)
          assertEquals(listOf(flow.runId), flow.abortRuns)
          assertEquals("Editing during Stop must not send a replacement", listOf(flow.runId), flow.sentRunIds)
        }
      }
    }
  }

  @Test
  fun unsuccessfulExactAbortKeepsAnObservedFailureAvailableToSend() {
    for ((terminal, failed) in listOf("event" to false, "event" to true, "reconnected-event" to false, "reconnected-history" to true, "reconnected-restored-unknown" to false)) {
      withFlow { flow ->
        if (terminal.endsWith("unknown")) flow.recreateViewModel()
        val target = checkNotNull(flow.state.draftTarget)
        val reconnected = terminal.startsWith("reconnected")
        flow.dropSendAck = reconnected
        if (!reconnected) flow.sendGate = CompletableDeferred()
        flow.send()
        val firstRun = flow.runId
        if (reconnected) {
          flow.changeReachablePhone(null)
          flow.historyRun = inFlightHistory(firstRun, "")
          flow.changeReachablePhone("phone-a")
          if (terminal.endsWith("unknown")) flow.recreateViewModel()
          assertEquals(firstRun, flow.state.activeRunId)
          assertNull(flow.state.pendingReply)
          flow.dropSendAck = false
          flow.historyRun = null
        }
        flow.abortGate = CompletableDeferred()
        flow.abortAccepted = false
        flow.abortFails = failed
        flow.vm.abort()
        flow.idle()
        assertEquals(listOf(firstRun), flow.abortRuns)
        if (terminal.endsWith("event")) {
          flow.emit("error")
        } else if (terminal.endsWith("history")) {
          flow.historyTerminal = "failedRunId" to firstRun
          flow.vm.refresh()
          flow.idle()
        }
        assertEquals("Wait for Stop before admitting another send", false, flow.vm.sendReply("Hello"))
        flow.sendGate?.complete(Unit)
        flow.idle()
        flow.abortGate?.complete(Unit)
        flow.idle()
        assertEquals(
          "Hello",
          flow.vm.drafts.value[target]
            ?.text,
        )
        if (terminal.endsWith("unknown")) {
          assertEquals(
            firstRun,
            flow.vm.drafts.value[target]
              ?.attempt
              ?.idempotencyKey,
          )
          assertNull(flow.state.replyCompletion)
        } else {
          assertNull(
            flow.vm.drafts.value[target]
              ?.attempt,
          )
          assertEquals(WearReplyOutcome.Error, flow.state.replyCompletion?.outcome)
        }
        assertEquals("A failed Stop must not resend the message", listOf(firstRun), flow.sentRunIds)
        flow.send()
        assertEquals(listOf("Hello", "Hello"), flow.sentMessages)
        assertEquals("Only a known failure needs a fresh send", !terminal.endsWith("unknown"), flow.runId != firstRun)
      }
    }
  }

  @Test
  fun foreignDeltasCannotEraseTheOnlyObservedOwnTerminal() {
    for ((ownTerminal, ownOutcome) in listOf("error" to WearReplyOutcome.Error, "aborted" to WearReplyOutcome.Aborted)) {
      for ((foreignTerminal, foreignOutcome) in listOf("final" to WearReplyOutcome.Final, "error" to WearReplyOutcome.Error, "aborted" to WearReplyOutcome.Aborted)) {
        withFlow { flow ->
          flow.send()
          val firstRun = flow.runId
          flow.observeReplyCompletion()
          flow.emit("delta", eventRunId = "foreign-run", text = "Foreign live text")
          flow.historyRun = inFlightHistory("foreign-run", "Foreign live text")
          flow.emit(ownTerminal, eventRunId = firstRun)
          flow.emit("delta", eventRunId = "foreign-run", text = "Foreign continued")
          assertEquals("foreign-run", flow.state.activeRunId)
          assertEquals("Foreign continued", flow.state.streamText)
          assertTrue(flow.completedReplies.isEmpty())
          flow.historyRun = null
          flow.emit(foreignTerminal, eventRunId = "foreign-run")
          assertNull("The known own terminal must not be lost behind foreign deltas", flow.state.pendingReply)
          assertEquals(firstRun, flow.state.replyCompletion?.runId)
          assertEquals(ownOutcome, flow.state.replyCompletion?.outcome)
          assertEquals(foreignOutcome, flow.state.replyTerminal?.outcome)
          assertEquals(listOf<WearChatMessage?>(null), flow.completedReplies)
          flow.vm.refresh()
          flow.idle()
          assertEquals(foreignOutcome, flow.state.replyTerminal?.outcome)
          assertEquals(listOf<WearChatMessage?>(null), flow.completedReplies)
        }
      }
    }
  }

  @Test
  fun statusEnablesAbortBeforeTheFirstTextFromAnotherClient() =
    withFlow { flow ->
      flow.emit("status", eventRunId = "remote-run")
      assertTrue("A remote run should expose Abort before its first text", flow.state.hasActiveStream)
      flow.emit("status", eventRunId = "other-run")
      flow.vm.abort()
      flow.idle()
      assertEquals(listOf("remote-run"), flow.abortRuns)
    }

  @Test
  fun abortingForeignRunPreservesTheWatchOwnerAndItsCompletion() =
    withFlow { flow ->
      flow.send()
      val ownRun = flow.runId
      flow.observeReplyCompletion()
      flow.emit("delta", eventRunId = "foreign-run", text = "Foreign live")
      flow.vm.abort()
      flow.idle()
      assertEquals(listOf("foreign-run"), flow.abortRuns)
      assertEquals("Abort only affected the foreign run", ownRun, flow.state.pendingReply?.runId)
      assertTrue(flow.completedReplies.isEmpty())
      assertEquals(false, flow.vm.sendReply("Another send"))
      flow.historyMessages = """[{"id":"own","role":"assistant","content":"Own reply","idempotencyKey":"$ownRun"}]"""
      flow.emit("final", eventRunId = ownRun)
      assertEquals(listOf("Own reply"), flow.completedReplies.map { it?.text })
    }

  @Test
  fun suspendedRunAbortCannotClearNewerLiveOrTerminalState() {
    for (next in listOf("delta", "error", "aborted", "final")) {
      withFlow { flow ->
        flow.send()
        val ownRun = flow.runId
        flow.abortGate = CompletableDeferred()
        flow.vm.abort()
        flow.idle()
        flow.emit("delta", eventRunId = "newer-run", text = "Newer live")
        if (next != "delta") flow.emit(next, eventRunId = "newer-run")
        val before = flow.state
        val historyBefore = flow.historyRequests
        flow.abortGate?.complete(Unit)
        flow.idle()
        assertEquals(listOf(ownRun), flow.abortRuns)
        assertNull(flow.state.pendingReply)
        assertEquals(before.activeRunId, flow.state.activeRunId)
        assertEquals(before.streamText, flow.state.streamText)
        assertEquals(before.replyTerminal, flow.state.replyTerminal)
        assertEquals(before.conversationFailure, flow.state.conversationFailure)
        assertEquals("A stale Abort cannot replace newer history or stream state", historyBefore, flow.historyRequests)
        if (next == "delta") assertEquals(false, flow.vm.sendReply("Not yet"))
      }
    }
  }

  @Test
  fun anonymousAbortUsesHistoryWithoutTreatingNullRunIdsAsIdentity() {
    for (newer in listOf("none", "delta", "error")) {
      withFlow { flow ->
        flow.emit("delta", eventRunId = null, text = "")
        flow.abortGate = CompletableDeferred()
        flow.vm.abort()
        flow.idle()
        if (newer == "delta") flow.emit("delta", eventRunId = null, text = "")
        if (newer == "error") flow.emit("error", eventRunId = "newer-run")
        val before = flow.state
        val historyBefore = flow.historyRequests
        flow.abortGate?.complete(Unit)
        flow.idle()
        assertEquals(listOf<String?>(null), flow.abortRuns)
        if (newer == "none") {
          assertNull(flow.state.streamText)
          assertEquals(historyBefore + 1, flow.historyRequests)
        } else {
          assertEquals("Even identical anonymous text may be newer activity", before.streamText, flow.state.streamText)
          assertEquals(before.replyTerminal, flow.state.replyTerminal)
          assertEquals(before.conversationFailure, flow.state.conversationFailure)
          assertEquals(historyBefore, flow.historyRequests)
        }
      }
    }
  }

  @Test
  fun abortHistoryCannotClearANewerEmptyAnonymousDelta() =
    withFlow { flow ->
      flow.emit("delta", eventRunId = null, text = "Previous anonymous reply")
      flow.historyGate = CompletableDeferred()
      flow.vm.abort()
      flow.idle()
      flow.emit("delta", eventRunId = null, text = "")
      flow.historyGate?.complete(Unit)
      flow.idle()
      assertEquals("An empty live delta still owns activity over the older inactive snapshot", "", flow.state.streamText)
      assertEquals(false, flow.vm.sendReply("Not yet"))
      flow.vm.refresh()
      flow.idle()
      assertNull(flow.state.streamText)
    }

  @Test
  fun terminalRetiresAmbiguityBeforeOrAfterTheSendFailure() {
    for (terminalFirst in listOf(false, true)) {
      for (terminal in listOf("final", "error", "aborted")) {
        withFlow { flow ->
          flow.sendFails = true
          if (terminalFirst) flow.sendGate = CompletableDeferred()
          flow.send()
          val completedRun = flow.runId
          flow.emit(terminal, eventRunId = completedRun)
          val outcome = flow.state.replyTerminal
          flow.sendGate?.complete(Unit)
          flow.idle()
          assertNull("A late transport failure cannot override a known terminal", flow.state.failure)
          assertEquals(outcome, flow.state.replyTerminal)
          flow.sendFails = false
          flow.send()
          assertTrue("A completed run key must not be reused", flow.runId != completedRun)
        }
      }
    }
  }

  @Test
  fun canonicalTerminalRetiresAmbiguityIncludingAfterDisconnect() {
    for (disconnect in listOf(false, true)) {
      for (suffix in listOf("", ":terminal-error", ":assistant")) {
        withFlow { flow ->
          flow.sendFails = true
          flow.send()
          val completedRun = flow.runId
          flow.historyMessages = """[{"id":"own","role":"assistant","content":"Owned terminal","idempotencyKey":"$completedRun$suffix"}]"""
          if (disconnect) {
            flow.connection(false)
            flow.connection(true)
          } else {
            flow.vm.refresh()
            flow.idle()
          }
          flow.sendFails = false
          flow.send()
          assertTrue("Canonical completion retires retry authority", flow.runId != completedRun)
        }
      }
    }
  }

  @Test
  fun lateSendCallbacksCannotRetireOrReplaceANewerAttempt() {
    for (lateErrorCode in listOf(null, "internal_error", "invalid_request", "INVALID_REQUEST")) {
      withFlow { flow ->
        val oldGate = CompletableDeferred<Unit>()
        flow.sendGate = oldGate
        flow.sendFails = lateErrorCode != null
        flow.sendErrorCode = lateErrorCode ?: "internal_error"
        flow.send()
        val oldRun = flow.runId
        flow.emit("final", eventRunId = oldRun)
        assertEquals("A definitive terminal releases the old sending state", false, flow.state.sending)
        val newerGate = CompletableDeferred<Unit>()
        flow.sendGate = newerGate
        flow.sendFails = true
        flow.sendErrorCode = "internal_error"
        assertEquals(true, flow.vm.sendReply("New request"))
        flow.idle()
        val newerRun = flow.runId
        oldGate.complete(Unit)
        flow.idle()
        assertEquals(newerRun, flow.state.pendingReply?.runId)
        assertTrue("A retired callback cannot clear the newer sending flag", flow.state.sending)
        assertNull("A retired rejection cannot replace the newer feedback", flow.state.failure)
        newerGate.complete(Unit)
        flow.idle()
        assertTrue(checkNotNull(flow.state.pendingReply).retryable)
        flow.sendGate = null
        flow.sendFails = false
        assertEquals(true, flow.vm.sendReply("New request"))
        flow.idle()
        assertEquals(newerRun, flow.runId)
        assertEquals(listOf(oldRun, newerRun, newerRun), flow.sentRunIds)
      }
    }
  }

  @Test
  @Config(qualifiers = "w400dp-h800dp-mdpi")
  fun explicitNavigationRetiresTheOldInvocationButKeepsTheDraftRetryIdentity() =
    withFlow { flow ->
      val oldSession = checkNotNull(flow.state.selectedSession)
      val oldGate = CompletableDeferred<Unit>()
      flow.sendGate = oldGate
      flow.sendFails = true
      flow.send()
      val oldRun = flow.runId
      flow.vm.openSession(oldSession.copy(key = "agent:main:other"))
      flow.idle()
      assertEquals(false, flow.state.sending)
      flow.vm.openSession(oldSession)
      flow.idle()
      oldGate.complete(Unit)
      flow.idle()
      assertNull("Leaving and returning does not revive an old callback", flow.state.failure)
      flow.sendGate = null
      flow.sendFails = false
      val target = checkNotNull(flow.state.draftTarget)
      flow.vm.editDraft(target, "Edited message")
      flow.observeApp()
      flow.clickAppAction("Send again")
      flow.idle()
      assertEquals(listOf(oldRun, oldRun), flow.sentRunIds)
      assertEquals("Edited message", checkNotNull(flow.vm.drafts.value[target]).text)
    }

  @Test
  fun completedRetryWithoutAnAssistantMessageAllowsFollowUp() =
    withFlow { flow ->
      flow.sendFails = true
      flow.send()
      flow.sendFails = false
      flow.sendAck =
        buildJsonObject {
          put("runId", flow.runId)
          put("status", "ok")
        }
      flow.send()
      assertTrue(flow.vm.sendReply("Follow-up"))
    }

  @Test
  fun retryAfterThePhoneDisconnectsAndAnotherClientStopsTheRunAllowsFollowUp() =
    withFlow { flow ->
      val firstAck = CompletableDeferred<Unit>()
      flow.sendGate = firstAck
      flow.send()
      val original = flow.sentRunIds.single()
      flow.changeReachablePhone(null)
      firstAck.cancel()
      flow.idle()
      // Another client stops the run before any assistant text. The phone forwards runId and status.
      flow.sendAck =
        buildJsonObject {
          put("runId", original)
          put("status", "timeout")
        }
      flow.changeReachablePhone("phone-a")
      flow.sendGate = null
      flow.send()
      assertEquals(listOf(original, original), flow.sentRunIds)
      assertTrue("A stopped retry must allow the next message without reopening the chat", flow.vm.sendReply("Follow-up"))
    }

  @Test
  fun disconnectRevokesCallbacksButKeepsTheUnresolvedIdempotentRetry() =
    withFlow { flow ->
      val oldGate = CompletableDeferred<Unit>()
      flow.sendGate = oldGate
      flow.sendFails = true
      flow.send()
      val oldRun = flow.runId
      flow.connection(false)
      assertEquals(false, flow.state.sending)
      flow.connection(true)
      flow.sendGate = null
      flow.sendFails = false
      flow.send()
      assertEquals(oldRun, flow.runId)
      oldGate.complete(Unit)
      flow.idle()
      assertNull(flow.state.failure)
      assertEquals(oldRun, flow.state.pendingReply?.runId)
      assertEquals(false, flow.vm.sendReply("Hello"))
    }

  @Test
  fun canonicalOwnCompletionRemainsKnownWhileForeignHistoryIsActive() =
    withFlow { flow ->
      flow.send()
      val ownRun = flow.runId
      flow.observeReplyCompletion()
      flow.historyMessages = """[{"id":"own","role":"assistant","content":"Owned reply","idempotencyKey":"$ownRun"}]"""
      flow.historyRun = inFlightHistory("foreign-run", "Foreign live")
      flow.vm.refresh()
      flow.idle()
      assertTrue(flow.completedReplies.isEmpty())
      assertEquals("foreign-run", flow.state.activeRunId)
      flow.historyMessages = "[]"
      flow.historyRun = null
      flow.emit("final", eventRunId = "foreign-run")
      assertNull(flow.state.pendingReply)
      assertEquals(listOf("Owned reply"), flow.completedReplies.map { it?.text })
    }

  @Test
  fun noOpAbortDoesNotRetireAnUnresolvedSend() {
    for (ambiguous in listOf(false, true)) {
      withFlow { flow ->
        flow.sendFails = ambiguous
        flow.send()
        val ownRun = flow.runId
        flow.abortAccepted = false
        flow.vm.abort()
        flow.idle()
        assertEquals(ownRun, flow.state.pendingReply?.runId)
        assertEquals(ambiguous, flow.state.pendingReply?.retryable)
        assertEquals(false, flow.vm.sendReply("Another message"))
        if (ambiguous) {
          flow.sendFails = false
          flow.send()
          assertEquals("No-op Abort and empty history preserve the uncertain key", listOf(ownRun, ownRun), flow.sentRunIds)
        }
        flow.emit("aborted", eventRunId = ownRun)
        assertNull(flow.state.pendingReply)
      }
    }
  }

  @Test
  @Config(qualifiers = "w400dp-h800dp-mdpi")
  fun appAbortOfForeignRunDoesNotCancelOwnAutomaticReplySpeech() =
    withFlow { flow ->
      flow.observeApp(autoSpeak = true)
      val speech = shadowOf(checkNotNull(ShadowTextToSpeech.getLastTextToSpeechInstance()))
      speech.onInitListener.onInit(TextToSpeech.SUCCESS)
      flow.submitFromApp("Hello")
      val ownRun = flow.runId
      flow.emit("delta", eventRunId = "foreign-run", text = "Foreign live")
      flow.clickAppAction("Abort run")
      flow.idle()
      assertEquals(ownRun, flow.state.pendingReply?.runId)
      assertNull(speech.lastSpokenText)
      flow.historyMessages = """[{"id":"own","role":"assistant","content":"Own reply","idempotencyKey":"$ownRun"}]"""
      flow.emit("final", eventRunId = ownRun)
      assertEquals("Own reply", speech.lastSpokenText)
    }

  @Test
  @Config(qualifiers = "w400dp-h800dp-mdpi")
  fun canonicalCompletionDisablesRetiredRetryWhileHistoryRecoveryIsPending() =
    withFlow { flow ->
      flow.sendFails = true
      flow.send()
      val ownRun = flow.runId
      flow.historyMessages = """[{"id":"own","role":"assistant","content":"Owned reply","idempotencyKey":"$ownRun"}]"""
      flow.historyRun = inFlightHistory("foreign-run", "Foreign live")
      flow.vm.refresh()
      flow.idle()
      flow.observeApp()
      flow.historyFails = true
      flow.vm.abort()
      flow.idle()
      assertEquals(ownRun, flow.state.pendingReply?.runId)
      assertTrue("The completed key is no longer an available retry", SemanticsProperties.Disabled in flow.composerAction().config)
      flow.historyFails = false
      flow.historyRun = null
      flow.vm.refresh()
      flow.idle()
      assertNull(flow.state.pendingReply)
    }

  @Test
  fun canonicalCompletionSurvivesStreamResyncAndATruncatedHistoryWindow() =
    withFlow { flow ->
      flow.send()
      val ownRun = flow.runId
      flow.observeReplyCompletion()
      flow.historyMessages = """[{"id":"own","role":"assistant","content":"Owned reply","idempotencyKey":"$ownRun"}]"""
      flow.historyRun = inFlightHistory("foreign-run", "Foreign live")
      flow.vm.refresh()
      flow.idle()
      flow.historyMessages = "[]"
      flow.emit("delta", eventRunId = "foreign-run", text = "Foreign live", eventSequence = 5)
      assertEquals("foreign-run", flow.state.activeRunId)
      assertTrue(flow.completedReplies.isEmpty())
      flow.historyRun = null
      flow.emit("final", eventRunId = "foreign-run")
      assertNull("A proven terminal is not an ambiguous transport observation", flow.state.pendingReply)
      assertEquals(listOf("Owned reply"), flow.completedReplies.map { it?.text })
    }

  @Test
  fun matchedTerminalSurvivesSamePhoneResyncWithoutCanonicalAssistantText() {
    for ((terminal, outcome) in listOf("error" to WearReplyOutcome.Error, "aborted" to WearReplyOutcome.Aborted, "final" to WearReplyOutcome.Final)) {
      for (anonymous in listOf(false, true)) {
        for (epochReset in listOf(false, true)) {
          for (stillActive in listOf(false, true)) {
            withFlow { flow ->
              flow.send()
              val ownRun = flow.runId
              flow.observeReplyCompletion()
              val liveRun = "foreign-run".takeUnless { anonymous }
              flow.emit("delta", eventRunId = liveRun, text = "Other live reply")
              flow.historyRun = inFlightHistory(liveRun, "Other live reply")
              flow.emit(terminal, eventRunId = ownRun)
              assertTrue(flow.completedReplies.isEmpty())
              flow.historyRun =
                if (stillActive) {
                  inFlightHistory("newer-run", "Newer live reply")
                } else {
                  null
                }
              flow.emit("delta", eventRunId = "unrelated", text = "Covered by snapshot", eventSequence = if (epochReset) 3 else 5, eventStreamId = if (epochReset) "old-epoch" else "epoch-a")
              if (stillActive) {
                assertEquals("newer-run", flow.state.activeRunId)
                assertEquals("Newer live reply", flow.state.streamText)
                assertTrue(flow.completedReplies.isEmpty())
                assertEquals(false, flow.vm.sendReply("Hello"))
                flow.historyRun = null
                flow.vm.refresh()
                flow.idle()
              }
              assertNull("Same-phone resync cannot erase a matched logical completion", flow.state.pendingReply)
              assertEquals(ownRun, flow.state.replyCompletion?.runId)
              assertEquals(outcome, flow.state.replyCompletion?.outcome)
              assertEquals(listOf<WearChatMessage?>(null), flow.completedReplies)
              flow.send()
              assertTrue("The completed request is never retried", flow.runId != ownRun)
            }
          }
        }
      }
    }
  }

  @Test
  fun laterOwnAndAnonymousDeltasCannotReopenAMatchedLogicalCompletion() {
    for (laterRun in listOf("own", "foreign-run", null)) {
      withFlow { flow ->
        flow.send()
        val ownRun = flow.runId
        flow.observeReplyCompletion()
        flow.emit("delta", eventRunId = null, text = "Anonymous live reply")
        flow.historyRun = inFlightHistory(null, "Anonymous live reply")
        flow.emit("error", eventRunId = ownRun)
        flow.emit("delta", eventRunId = if (laterRun == "own") ownRun else laterRun, text = "New live projection")
        assertTrue(flow.completedReplies.isEmpty())
        assertEquals(false, flow.vm.sendReply("Hello"))
        flow.historyRun = null
        flow.vm.refresh()
        flow.idle()
        assertNull(flow.state.pendingReply)
        assertEquals(ownRun, flow.state.replyCompletion?.runId)
        assertEquals(listOf<WearChatMessage?>(null), flow.completedReplies)
        assertNull("New stream activity supersedes only the conversation-status candidate", flow.state.replyTerminal)
      }
    }
  }

  @Test
  fun actualContextChangeClearsTheRetainedMatchedCompletion() =
    withFlow { flow ->
      flow.send()
      val ownRun = flow.runId
      flow.emit("delta", eventRunId = "foreign-run", text = "Foreign live")
      flow.historyRun = inFlightHistory("foreign-run", "Foreign live")
      flow.emit("error", eventRunId = ownRun)
      assertEquals(ownRun, flow.state.replyCompletion?.runId)
      flow.historyRun = null
      flow.vm.openSession(checkNotNull(flow.state.selectedSession).copy(key = "agent:main:other"))
      flow.idle()
      assertNull(flow.state.pendingReply)
      assertNull(flow.state.replyCompletion)
    }

  @Test
  fun failedAbortDoesNotDiscardTheStillOwnedCompletionEffect() =
    withFlow { flow ->
      flow.send()
      val ownRun = flow.runId
      flow.observeReplyCompletion()
      flow.abortFails = true
      flow.vm.abort()
      flow.idle()
      assertNotNull(flow.state.failure)
      assertEquals(ownRun, flow.state.pendingReply?.runId)
      assertTrue("An operation failure is not a terminal for the pending send", flow.completedReplies.isEmpty())
      flow.historyMessages = """[{"id":"own","role":"assistant","content":"Own reply","idempotencyKey":"$ownRun"}]"""
      flow.emit("final", eventRunId = ownRun)
      assertEquals(listOf("Own reply"), flow.completedReplies.map { it?.text })
    }

  @Test
  @Config(qualifiers = "w400dp-h800dp-mdpi")
  fun appOwnAbortFollowsConfirmedOutcomeRatherThanTheRequest() {
    for (mode in listOf("no-op", "failed", "confirmed", "confirmed-foreign")) {
      withFlow { flow ->
        flow.observeApp(autoSpeak = true)
        val engine = checkNotNull(ShadowTextToSpeech.getLastTextToSpeechInstance())
        val speech = shadowOf(engine)
        speech.onInitListener.onInit(TextToSpeech.SUCCESS)
        flow.submitFromApp("Hello")
        val ownRun = flow.runId
        engine.speak("Existing speech", TextToSpeech.QUEUE_FLUSH, Bundle(), "existing")
        assertEquals(false, speech.isStopped)
        flow.abortAccepted = mode.startsWith("confirmed")
        flow.abortFails = mode == "failed"
        flow.abortGate = CompletableDeferred()
        flow.clickAppAction("Abort run")
        flow.idle()
        assertTrue("The explicit action stops current playback before the RPC outcome", speech.isStopped)
        assertEquals(ownRun, flow.state.pendingReply?.runId)
        if (mode == "confirmed-foreign") flow.emit("delta", eventRunId = "foreign-run", text = "Foreign live")
        flow.abortGate?.complete(Unit)
        flow.idle()
        if (mode.startsWith("confirmed")) {
          assertNull(flow.state.pendingReply)
        } else {
          assertEquals(ownRun, flow.state.pendingReply?.runId)
        }
        flow.historyMessages = """[{"id":"own","role":"assistant","content":"Own reply","idempotencyKey":"$ownRun"}]"""
        flow.emit("final", eventRunId = ownRun)
        if (mode == "confirmed-foreign") flow.emit("error", eventRunId = "foreign-run")
        assertEquals(if (mode.startsWith("confirmed")) "Existing speech" else "Own reply", speech.lastSpokenText)
        flow.historyMessages = "[]"
        flow.submitFromApp("Next")
        val nextRun = flow.runId
        assertTrue(nextRun != ownRun)
        flow.historyMessages = """[{"id":"next","role":"assistant","content":"Next reply","idempotencyKey":"$nextRun"}]"""
        flow.emit("final", eventRunId = nextRun)
        assertEquals("Next reply", speech.lastSpokenText)
      }
    }
  }

  @Test
  @Config(qualifiers = "w400dp-h800dp-mdpi")
  fun appAbortWaitsForRpcOutcomeWhenTerminalPrecedesAck() {
    for (mode in listOf("confirmed", "no-op", "failed")) {
      withFlow { flow ->
        flow.observeApp(autoSpeak = true)
        val speech = shadowOf(checkNotNull(ShadowTextToSpeech.getLastTextToSpeechInstance()))
        speech.onInitListener.onInit(TextToSpeech.SUCCESS)
        flow.submitFromApp("Hello")
        val ownRun = flow.runId
        flow.abortGate = CompletableDeferred()
        flow.abortAccepted = mode == "confirmed"
        flow.abortFails = mode == "failed"
        flow.clickAppAction("Abort run")
        flow.historyMessages = """[{"id":"partial","role":"assistant","content":"Partial reply","idempotencyKey":"$ownRun:assistant"}]"""
        // Gateway broadcasts the aborted terminal before its Abort RPC responds.
        flow.emit("aborted", eventRunId = ownRun)
        assertNull("Do not resume speech while the matching Abort outcome is unknown", speech.lastSpokenText)
        flow.abortGate?.complete(Unit)
        flow.idle()
        assertEquals(if (mode == "confirmed") null else "Partial reply", speech.lastSpokenText)
      }
    }
  }

  @Test
  @Config(qualifiers = "w400dp-h800dp-mdpi")
  fun appAmbiguousRetryCannotReplacePendingAbortAndRecoversFromEachOutcome() {
    for (terminalBeforeAck in listOf(true, false)) {
      for (mode in listOf("confirmed", "no-op", "failed")) {
        withFlow { flow ->
          flow.observeApp(autoSpeak = true)
          val speech = shadowOf(checkNotNull(ShadowTextToSpeech.getLastTextToSpeechInstance()))
          speech.onInitListener.onInit(TextToSpeech.SUCCESS)
          flow.sendFails = true
          flow.submitFromApp("Hello")
          val ownRun = flow.runId
          assertTrue(flow.state.canSubmitReply)
          flow.abortGate = CompletableDeferred()
          flow.abortAccepted = mode == "confirmed"
          flow.abortFails = mode == "failed"
          flow.vm.abort()
          flow.idle()
          flow.sendFails = false
          var accepted = false
          val admitted = flow.vm.sendReply("Hello") { accepted = true }
          flow.idle()
          if (terminalBeforeAck) {
            flow.historyMessages = """[{"id":"partial","role":"assistant","content":"Partial reply","idempotencyKey":"$ownRun:assistant"}]"""
            flow.emit("aborted", eventRunId = ownRun)
            assertNull("A retry cannot remove the terminal-before-ACK feedback fence", speech.lastSpokenText)
          }
          assertEquals("An exact retry is still a submission during an unresolved owned Abort", false, admitted)
          assertEquals(false, accepted)
          assertEquals(1, flow.sendRequests)
          assertEquals(ownRun, flow.state.pendingAbortRunId)
          assertTrue(SemanticsProperties.Disabled in flow.composerAction().config)
          flow.abortGate?.complete(Unit)
          flow.idle()
          assertNull(flow.state.pendingAbortRunId)
          assertEquals(if (terminalBeforeAck && mode != "confirmed") "Partial reply" else null, speech.lastSpokenText)
          assertTrue("Submission recovers when Abort has an outcome", SemanticsProperties.Disabled !in flow.composerAction().config)
          flow.historyMessages = "[]"
          flow.submitFromApp("Hello")
          val nextRun = flow.runId
          assertEquals(!terminalBeforeAck && mode != "confirmed", nextRun == ownRun)
          flow.historyMessages = """[{"id":"next","role":"assistant","content":"Recovered reply","idempotencyKey":"$nextRun"}]"""
          flow.emit("final", eventRunId = nextRun)
          assertEquals("Recovered reply", speech.lastSpokenText)
        }
      }
    }
  }

  @Test
  @Config(qualifiers = "w400dp-h800dp-mdpi")
  fun pendingOwnedAbortStillAllowsExplicitContextNavigation() =
    withFlow { flow ->
      flow.sessionList = """[{"key":"agent:main:proof","displayName":"Test chat","hasActiveRun":false},{"key":"agent:main:other","displayName":"Other chat","hasActiveRun":false}]"""
      flow.vm.refresh()
      flow.idle()
      flow.observeApp()
      flow.sendFails = true
      flow.submitFromApp("Hello")
      flow.abortGate = CompletableDeferred()
      flow.vm.abort()
      flow.idle()
      assertTrue(SemanticsProperties.Disabled in flow.composerAction().config)
      val context = flow.appAction("Session: Test chat")
      assertTrue(SemanticsProperties.Disabled !in context.config)
      assertEquals(true, context.config[SemanticsActions.OnClick].action?.invoke())
      flow.clickAppAction("Other chat")
      flow.idle()
      assertEquals("agent:main:other", flow.state.selectedSession?.key)
      assertNull(flow.state.pendingAbortRunId)
      assertNull(flow.state.pendingReply)
      flow.abortGate?.complete(Unit)
      flow.idle()
      assertTrue(SemanticsProperties.Disabled !in flow.composerAction().config)
    }

  @Test
  fun oldAbortCannotReleaseANewSameKeyAbortAfterContextRetirement() {
    val failures = mutableListOf<Throwable>()
    for (disconnect in listOf("event", "status", "discovery-error", "history-timeout")) {
      for (oldOutcome in listOf("no-op", "failed", "confirmed")) {
        try {
          withFlow { flow ->
            flow.sendFails = true
            flow.send()
            val ownRun = flow.runId
            val oldGate = CompletableDeferred<Unit>()
            flow.abortGate = oldGate
            flow.abortAccepted = oldOutcome == "confirmed"
            flow.abortFails = oldOutcome == "failed"
            flow.vm.abort()
            flow.idle()
            when (disconnect) {
              "event" -> {
                flow.connection(false)
                assertNull(flow.state.pendingAbortRunId)
                flow.connection(true)
              }

              "status" -> {
                flow.gatewayConnected = false
                flow.vm.refresh()
                flow.idle()
                assertNull(flow.state.pendingAbortRunId)
                flow.gatewayConnected = true
                flow.vm.refresh()
                flow.idle()
              }

              "discovery-error" -> {
                flow.statusFails = true
                flow.vm.refresh()
                flow.idle()
                assertNull(flow.state.pendingAbortRunId)
                flow.statusFails = false
                flow.vm.refresh()
                flow.idle()
              }

              else -> {
                flow.historyFails = true
                flow.historyErrorCode = "timeout"
                flow.vm.refresh()
                flow.idle()
                assertNull(flow.state.pendingAbortRunId)
                flow.historyFails = false
                flow.vm.refresh()
                flow.idle()
              }
            }
            flow.send()
            assertEquals("An unresolved same-target send deliberately keeps its logical key", ownRun, flow.runId)
            flow.observeReplyCompletion()
            val newGate = CompletableDeferred<Unit>()
            flow.abortGate = newGate
            flow.abortAccepted = true
            flow.abortFails = false
            flow.vm.abort()
            flow.idle()
            flow.historyMessages = """[{"id":"partial","role":"assistant","content":"Partial reply","idempotencyKey":"$ownRun:assistant"}]"""
            flow.emit("aborted", eventRunId = ownRun)
            assertTrue(flow.completedReplies.isEmpty())
            oldGate.complete(Unit)
            flow.idle()
            assertEquals("A retired Abort invocation cannot release its successor: $disconnect/$oldOutcome", ownRun, flow.state.pendingAbortRunId)
            assertTrue("The successor still awaits its own Abort ACK", flow.completedReplies.isEmpty())
            assertEquals(WearReplyOutcome.Aborted, flow.state.replyCompletion?.outcome)
            assertNull(flow.state.failure)
            newGate.complete(Unit)
            flow.idle()
            assertNull(flow.state.pendingAbortRunId)
            assertEquals(WearReplyOutcome.Canceled, flow.state.replyCompletion?.outcome)
            assertEquals(listOf<WearChatMessage?>(null), flow.completedReplies)
            flow.sendFails = false
            flow.send()
            assertTrue(flow.runId != ownRun)
          }
        } catch (failure: AssertionError) {
          failures += failure
        }
      }
    }
    org.junit.runners.model.MultipleFailureException
      .assertEmpty(failures)
  }

  @Test
  fun firstHistorySupersedesAnOlderErrorAtItsExactOwnBoundary() {
    for (suffix in listOf("", ":terminal-error", ":assistant", ":settled-finalization-fallback")) {
      for (identified in listOf(true, false)) {
        withFlow { flow ->
          flow.send()
          val ownRun = flow.runId
          flow.observeReplyCompletion()
          val ownId = if (identified) "\"id\":\"own\"," else ""
          val laterId = if (identified) "\"id\":\"later\"," else ""
          // Both records exist before the terminal-triggered first history read.
          // Equal timestamps cannot identify their order; the run keys can.
          flow.historyMessages = """[{$ownId"role":"assistant","content":"Own failed reply","timestamp":1,"idempotencyKey":"$ownRun$suffix"},{$laterId"role":"assistant","content":"Later successful reply","timestamp":1,"idempotencyKey":"$ownRun:terminal-error:extra"}]"""
          flow.historyGate = CompletableDeferred()
          flow.emit("error", eventRunId = ownRun)
          assertNull(flow.state.replyTerminal?.history)
          assertEquals(WearConversationFailure.INTERNAL_ERROR, flow.state.conversationFailure)
          assertTrue(flow.completedReplies.isEmpty())
          flow.historyGate?.complete(Unit)
          flow.idle()
          assertEquals(listOf("Own failed reply", "Later successful reply"), flow.state.messages.map { it.text })
          assertNull("The first authoritative history already proves a newer reply", flow.state.replyTerminal)
          assertNull(flow.state.conversationFailure)
          assertEquals(ownRun, flow.state.replyCompletion?.runId)
          assertEquals(WearReplyOutcome.Error, flow.state.replyCompletion?.outcome)
          assertEquals(listOf("Own failed reply"), flow.completedReplies.map { it?.text })
          flow.vm.refresh()
          flow.idle()
          assertNull(flow.state.conversationFailure)
          assertEquals("Own feedback remains one-shot and never selects the later tail", listOf("Own failed reply"), flow.completedReplies.map { it?.text })
        }
      }
    }
  }

  @Test
  fun firstHistoryKeepsTheNewestOwnedErrorUntilANewerAssistantExists() =
    withFlow { flow ->
      flow.send()
      val ownRun = flow.runId
      flow.observeReplyCompletion()
      val initial = """[{"id":"older","role":"assistant","content":"Older successful reply","timestamp":20,"idempotencyKey":"older-run"},{"id":"own","role":"assistant","content":"Newest failed reply","timestamp":10,"idempotencyKey":"$ownRun:terminal-error"},{"id":"question","role":"user","content":"Next question","timestamp":30}]"""
      flow.historyMessages = initial
      flow.emit("error", eventRunId = ownRun)
      assertEquals(ownRun, flow.state.replyTerminal?.runId)
      assertEquals(WearConversationFailure.INTERNAL_ERROR, flow.state.conversationFailure)
      assertEquals(listOf("Newest failed reply"), flow.completedReplies.map { it?.text })
      flow.vm.refresh()
      flow.idle()
      assertEquals(WearConversationFailure.INTERNAL_ERROR, flow.state.conversationFailure)
      flow.historyMessages = initial.dropLast(1) + """,{"id":"next","role":"assistant","content":"New successful reply","timestamp":10}]"""
      flow.vm.refresh()
      flow.idle()
      assertNull(flow.state.replyTerminal)
      assertNull(flow.state.conversationFailure)
      assertEquals(listOf("Newest failed reply"), flow.completedReplies.map { it?.text })
    }

  @Test
  fun firstHistoryWithoutAnOwnBoundaryRemainsConservative() =
    withFlow { flow ->
      flow.send()
      val ownRun = flow.runId
      flow.observeReplyCompletion()
      flow.historyMessages = """[{"id":"bounded-b","role":"assistant","content":"Unordered foreign reply","timestamp":100,"idempotencyKey":"$ownRun:terminal-error:extra"},{"id":"bounded-c","role":"assistant","content":"Unordered tail","timestamp":101,"idempotencyKey":"prefix-$ownRun"}]"""
      flow.emit("error", eventRunId = ownRun)
      assertEquals("A bounded window without A cannot prove whether B followed A", ownRun, flow.state.replyTerminal?.runId)
      assertEquals(WearConversationFailure.INTERNAL_ERROR, flow.state.conversationFailure)
      assertEquals(listOf<WearChatMessage?>(null), flow.completedReplies)
      flow.vm.refresh()
      flow.idle()
      assertEquals(WearConversationFailure.INTERNAL_ERROR, flow.state.conversationFailure)
      assertEquals(listOf<WearChatMessage?>(null), flow.completedReplies)
    }

  @Test
  fun firstHistoryUsesOnlyAVerifiedTerminalEventMessageBoundary() {
    for (ownMessagePresent in listOf(true, false)) {
      withFlow { flow ->
        flow.send()
        val ownRun = flow.runId
        flow.observeReplyCompletion()
        val ownRecord = if (ownMessagePresent) """{"id":"own-event","role":"assistant","content":"Own event reply","timestamp":1},""" else ""
        flow.historyMessages = """[$ownRecord{"id":"later","role":"assistant","content":"Foreign history tail","timestamp":100}]"""
        flow.emit(
          "final",
          eventRunId = ownRun,
          message =
            buildJsonObject {
              put("id", "own-event")
              put("role", "assistant")
              put("content", "Own event reply")
              put("timestamp", 1)
            },
        )
        if (ownMessagePresent) {
          assertNull("The event ID identifies a canonical boundary before the newer tail", flow.state.replyTerminal)
        } else {
          assertEquals("A missing event message is not ordered by its timestamp", ownRun, flow.state.replyTerminal?.runId)
        }
        assertEquals(listOf("Own event reply"), flow.completedReplies.map { it?.text })
        flow.vm.refresh()
        flow.idle()
        assertEquals(listOf("Own event reply"), flow.completedReplies.map { it?.text })
      }
    }
  }

  @Test
  @Config(qualifiers = "w400dp-h800dp-mdpi")
  fun appSessionWideAbortUsesOwnAbortedEvidenceAcrossBothAckOrders() {
    for (order in listOf("terminal-first", "ack-first-terminal", "ack-first-history")) {
      for (result in listOf("confirmed", "no-op", "failed")) {
        withFlow { flow ->
          flow.observeApp(autoSpeak = true)
          val engine = checkNotNull(ShadowTextToSpeech.getLastTextToSpeechInstance())
          val speech = shadowOf(engine)
          speech.onInitListener.onInit(TextToSpeech.SUCCESS)
          flow.submitFromApp("Hello")
          val ownRun = flow.runId
          flow.emit("delta", eventRunId = null, text = "Anonymous live")
          engine.speak("Existing speech", TextToSpeech.QUEUE_FLUSH, Bundle(), "existing")
          flow.abortGate = CompletableDeferred()
          flow.abortAccepted = result == "confirmed"
          flow.abortFails = result == "failed"
          flow.clickAppAction("Abort run")
          flow.idle()
          assertTrue(speech.isStopped)
          assertEquals("RPC scope remains session-wide", listOf<String?>(null), flow.abortRuns)
          val partial = """[{"id":"own-partial","role":"assistant","content":"Own partial","idempotencyKey":"$ownRun:assistant"}]"""
          if (order == "terminal-first") {
            flow.historyMessages = partial
            flow.emit("aborted", eventRunId = ownRun)
            assertEquals("The captured Watch reply waits even though the RPC runId is null", "Existing speech", speech.lastSpokenText)
            assertEquals(ownRun, flow.state.pendingAbortRunId)
          } else {
            // The producer persists before ACK; only delivery of the history is delayed.
            flow.historyMessages = partial
            flow.historyGate = CompletableDeferred()
          }
          flow.abortGate?.complete(Unit)
          flow.idle()
          if (order != "terminal-first") {
            assertEquals("Aggregate success alone cannot settle A", ownRun, flow.state.pendingReply?.runId)
            assertNull(flow.state.replyCompletion)
            assertNull("The RPC is no longer unresolved", flow.state.pendingAbortRunId)
            flow.historyMessages = partial
            flow.historyRun = null
            if (order == "ack-first-terminal") {
              flow.emit("aborted", eventRunId = ownRun)
            } else {
              flow.vm.refresh()
              flow.idle()
            }
            flow.historyGate?.complete(Unit)
            flow.idle()
          }
          assertNull(flow.state.pendingReply)
          assertEquals(if (result == "confirmed") WearReplyOutcome.Canceled else WearReplyOutcome.Aborted, flow.state.replyCompletion?.outcome)
          assertEquals(if (result == "confirmed") "Existing speech" else "Own partial", speech.lastSpokenText)
          flow.vm.refresh()
          flow.idle()
          assertEquals(if (result == "confirmed") 0 else 1, speech.spokenTextList.count { it == "Own partial" })
        }
      }
    }
  }

  @Test
  @Config(qualifiers = "w400dp-h800dp-mdpi")
  fun aggregateAbortCannotCancelOwnFinalOrErrorOrEraseAnotherLiveRun() {
    for ((terminal, outcome, suffix) in listOf(Triple("final", WearReplyOutcome.Final, ""), Triple("error", WearReplyOutcome.Error, ":terminal-error"), Triple("aborted", WearReplyOutcome.Canceled, ":assistant"))) {
      withFlow { flow ->
        flow.observeApp(autoSpeak = true)
        val speech = shadowOf(checkNotNull(ShadowTextToSpeech.getLastTextToSpeechInstance()))
        speech.onInitListener.onInit(TextToSpeech.SUCCESS)
        flow.submitFromApp("Hello")
        val ownRun = flow.runId
        flow.emit("delta", eventRunId = null, text = "Anonymous live")
        flow.historyMessages = """[{"id":"other-aborted","role":"assistant","content":"Other canceled reply","idempotencyKey":"other-run:assistant"}]"""
        flow.historyRun = inFlightHistory("foreign-live", "Foreign still live")
        flow.clickAppAction("Abort run")
        flow.idle()
        assertEquals(listOf<String?>(null), flow.abortRuns)
        assertEquals(ownRun, flow.state.pendingReply?.runId)
        assertNull(flow.state.replyCompletion)
        assertEquals("foreign-live", flow.state.activeRunId)
        flow.historyMessages = """[{"id":"own","role":"assistant","content":"Own result","idempotencyKey":"$ownRun$suffix"}]"""
        flow.emit(terminal, eventRunId = ownRun)
        assertEquals("foreign-live", flow.state.activeRunId)
        assertEquals("Foreign still live", flow.state.streamText)
        assertNull(speech.lastSpokenText)
        flow.historyRun = null
        flow.historyMessages = """[{"id":"own","role":"assistant","content":"Own result","idempotencyKey":"$ownRun$suffix"},{"id":"foreign-error","role":"assistant","content":"Foreign error","idempotencyKey":"foreign-live:terminal-error"}]"""
        flow.emit("error", eventRunId = "foreign-live")
        assertEquals("foreign-live", flow.state.replyTerminal?.runId)
        assertEquals(WearConversationFailure.INTERNAL_ERROR, flow.state.conversationFailure)
        assertEquals(outcome, flow.state.replyCompletion?.outcome)
        assertEquals(if (terminal == "aborted") null else "Own result", speech.lastSpokenText)
      }
    }
  }

  @Test
  fun sessionWideSuccessWithoutOwnCompletionKeepsTargetedRecoveryAvailable() =
    withFlow { flow ->
      flow.send()
      val ownRun = flow.runId
      flow.observeReplyCompletion()
      flow.emit("delta", eventRunId = null, text = "Anonymous live")
      flow.vm.abort()
      flow.idle()
      assertEquals(listOf<String?>(null), flow.abortRuns)
      assertEquals(ownRun, flow.state.pendingReply?.runId)
      assertNull(flow.state.replyCompletion)
      assertNull(flow.state.pendingAbortRunId)
      assertTrue(flow.completedReplies.isEmpty())
      assertEquals(false, flow.vm.sendReply("Different request"))
      flow.vm.abort()
      flow.idle()
      assertEquals(listOf(null, ownRun), flow.abortRuns)
      assertNull(flow.state.pendingReply)
      assertEquals(WearReplyOutcome.Canceled, flow.state.replyCompletion?.outcome)
      assertEquals(listOf<WearChatMessage?>(null), flow.completedReplies)
    }

  @Test
  @Config(qualifiers = "w400dp-h800dp-mdpi")
  fun sessionWideSuccessWithoutOwnProofDoesNotRetireAnAmbiguousRetry() =
    withFlow { flow ->
      flow.observeApp(autoSpeak = true)
      val speech = shadowOf(checkNotNull(ShadowTextToSpeech.getLastTextToSpeechInstance()))
      speech.onInitListener.onInit(TextToSpeech.SUCCESS)
      flow.sendFails = true
      flow.submitFromApp("Hello")
      val ownRun = flow.runId
      flow.emit("delta", eventRunId = null, text = "Anonymous live")
      flow.clickAppAction("Abort run")
      flow.idle()
      assertEquals(ownRun, flow.state.pendingReply?.runId)
      assertNull(flow.state.replyCompletion)
      assertTrue(flow.state.canSubmitReply)
      flow.sendFails = false
      flow.submitFromApp("Hello")
      assertEquals(listOf(ownRun, ownRun), flow.sentRunIds)
      flow.historyMessages = """[{"id":"own","role":"assistant","content":"Retry partial","idempotencyKey":"$ownRun:assistant"}]"""
      flow.emit("aborted", eventRunId = ownRun)
      assertEquals("A new deliberate retry supersedes unproven old Abort intent", WearReplyOutcome.Aborted, flow.state.replyCompletion?.outcome)
      assertEquals("Retry partial", speech.lastSpokenText)
    }

  @Test
  @Config(qualifiers = "w400dp-h800dp-mdpi")
  fun sessionWideAbortDoesNotClaimAnOwnCompletionKnownBeforeTheRequest() =
    withFlow { flow ->
      flow.observeApp(autoSpeak = true)
      val speech = shadowOf(checkNotNull(ShadowTextToSpeech.getLastTextToSpeechInstance()))
      speech.onInitListener.onInit(TextToSpeech.SUCCESS)
      flow.submitFromApp("Hello")
      val ownRun = flow.runId
      flow.emit("delta", eventRunId = null, text = "Anonymous other run")
      flow.historyRun = inFlightHistory(null, "Anonymous other run")
      flow.historyMessages = """[{"id":"own","role":"assistant","content":"Already completed own reply","idempotencyKey":"$ownRun:assistant"}]"""
      flow.emit("aborted", eventRunId = ownRun)
      assertEquals(WearReplyOutcome.Aborted, flow.state.replyCompletion?.outcome)
      flow.historyRun = null
      flow.clickAppAction("Abort run")
      flow.idle()
      assertEquals(listOf<String?>(null), flow.abortRuns)
      assertEquals(WearReplyOutcome.Aborted, flow.state.replyCompletion?.outcome)
      assertEquals("Already completed own reply", speech.lastSpokenText)
    }

  @Test
  @Config(qualifiers = "w400dp-h800dp-mdpi")
  fun repeatedAbortPreservesAnAcceptedSessionWideCancellation() {
    for (targeted in listOf(false, true)) {
      for (secondResult in listOf("no-op", "failed", "confirmed")) {
        for (proofBeforeSecondAck in listOf(false, true)) {
          withFlow { flow ->
            flow.observeApp(autoSpeak = true)
            val engine = checkNotNull(ShadowTextToSpeech.getLastTextToSpeechInstance())
            val speech = shadowOf(engine)
            speech.onInitListener.onInit(TextToSpeech.SUCCESS)
            flow.submitFromApp("Hello")
            val ownRun = flow.runId
            flow.emit("delta", eventRunId = null, text = "Anonymous live")
            engine.speak("Existing speech", TextToSpeech.QUEUE_FLUSH, Bundle(), "existing")
            val firstHistory = CompletableDeferred<Unit>()
            flow.historyGate = firstHistory
            flow.clickAppAction("Abort run")
            flow.idle()
            assertEquals(listOf<String?>(null), flow.abortRuns)
            assertEquals(false, flow.state.replyAbort?.awaitingAck)
            if (targeted) {
              firstHistory.complete(Unit)
              flow.idle()
              flow.historyGate = null
              assertNull(flow.state.streamText)
            }
            val secondAck = CompletableDeferred<Unit>()
            flow.abortGate = secondAck
            flow.abortAccepted = secondResult == "confirmed"
            flow.abortFails = secondResult == "failed"
            flow.clickAppAction("Abort run")
            flow.idle()
            assertEquals(listOf(null, ownRun.takeIf { targeted }), flow.abortRuns)
            assertEquals(ownRun, flow.state.pendingAbortRunId)
            val partial = """[{"id":"own-partial","role":"assistant","content":"Own partial","idempotencyKey":"$ownRun:assistant"}]"""
            flow.historyGate = null
            if (proofBeforeSecondAck) {
              flow.historyMessages = partial
              flow.historyRun = null
              flow.emit("aborted", eventRunId = ownRun)
              assertEquals("Existing speech", speech.lastSpokenText)
            }
            secondAck.complete(Unit)
            flow.idle()
            if (!proofBeforeSecondAck) {
              flow.historyMessages = partial
              flow.historyRun = null
              flow.emit("aborted", eventRunId = ownRun)
            }
            assertEquals("A later $secondResult must not revoke the accepted cancellation (targeted=$targeted)", WearReplyOutcome.Canceled, flow.state.replyCompletion?.outcome)
            assertNull(flow.state.pendingReply)
            assertEquals("Existing speech", speech.lastSpokenText)
            flow.vm.refresh()
            flow.idle()
            assertEquals(0, speech.spokenTextList.count { it == "Own partial" })
          }
        }
      }
    }
  }

  @Test
  @Config(qualifiers = "w400dp-h800dp-mdpi")
  fun abortedTerminalMessageSurvivesAnImmediatePrePersistenceHistory() {
    for (mode in listOf("remote", "no-op", "failed", "confirmed")) {
      withFlow { flow ->
        flow.observeApp(autoSpeak = true)
        val engine = checkNotNull(ShadowTextToSpeech.getLastTextToSpeechInstance())
        val speech = shadowOf(engine)
        speech.onInitListener.onInit(TextToSpeech.SUCCESS)
        flow.submitFromApp("Hello")
        val ownRun = flow.runId
        engine.speak("Existing speech", TextToSpeech.QUEUE_FLUSH, Bundle(), "existing")
        flow.emit(
          "aborted",
          eventRunId = "foreign-run",
          message =
            buildJsonObject {
              put("id", "foreign-event")
              put("role", "assistant")
              put("content", "Foreign partial")
            },
        )
        assertEquals("Existing speech", speech.lastSpokenText)
        if (mode != "remote") {
          flow.abortGate = CompletableDeferred()
          flow.abortAccepted = mode == "confirmed"
          flow.abortFails = mode == "failed"
          flow.clickAppAction("Abort run")
          flow.idle()
          assertTrue(speech.isStopped)
        }
        val historiesBeforeTerminal = flow.historyRequests
        assertEquals("The first reload precedes persistence", "[]", flow.historyMessages)
        flow.emit(
          "aborted",
          eventRunId = ownRun,
          message =
            buildJsonObject {
              put("id", "own-event")
              put("role", "assistant")
              put("content", "Own partial")
            },
        )
        assertEquals(historiesBeforeTerminal + 1, flow.historyRequests)
        assertTrue("The terminal-carried partial must survive the empty accepted history", flow.state.messages.any { it.text == "Own partial" })
        if (mode != "remote") {
          assertEquals("Existing speech", speech.lastSpokenText)
          // Persistence finishes before the Abort RPC response, without another chat event.
          flow.historyMessages = """[{"id":"own-persisted","role":"assistant","content":"Own partial","idempotencyKey":"$ownRun:assistant"}]"""
          flow.abortGate?.complete(Unit)
          flow.idle()
        }
        assertNull(flow.state.pendingReply)
        assertEquals(if (mode == "confirmed") WearReplyOutcome.Canceled else WearReplyOutcome.Aborted, flow.state.replyCompletion?.outcome)
        assertEquals(if (mode == "confirmed") "Existing speech" else "Own partial", speech.lastSpokenText)
        flow.historyMessages = """[{"id":"own-persisted","role":"assistant","content":"Own partial","idempotencyKey":"$ownRun:assistant"}]"""
        flow.vm.refresh()
        flow.idle()
        assertEquals(if (mode == "confirmed") 0 else 1, speech.spokenTextList.count { it == "Own partial" })
        assertEquals(0, speech.spokenTextList.count { it == "Foreign partial" })
      }
    }
  }

  @Test
  @Config(qualifiers = "w227dp-h227dp-round-hdpi")
  @GraphicsMode(GraphicsMode.Mode.NATIVE)
  fun searchedSessionOutsideRecentListKeepsItsDisplayedTitleAndReplyTarget() {
    val app = RuntimeEnvironment.getApplication() as WearApplication
    val originalScale = Settings.Global.getFloat(app.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f)
    Settings.Global.putFloat(app.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 0f)
    try {
      withFlow { flow ->
        flow.sessionSearchList = """[{"key":"agent:main:archive","displayName":"Archive notes","hasActiveRun":false}]"""
        flow.vm.refresh()
        flow.idle()
        flow.observeApp()
        flow.scrollAppTo(4)
        flow.clickAppAction("Session: Test chat")
        flow.vm.searchSessions("Archive")
        flow.idle()
        flow.scrollAppTo(5)
        flow.clickAppAction("Archive notes")
        flow.idle()
        assertEquals("agent:main:archive", flow.state.selectedSession?.key)
        assertEquals(listOf("agent:main:proof"), flow.state.sessions.map { it.key })
        assertTrue(flow.state.sessionSearchResults.isEmpty())
        flow.scrollAppTo(4)
        flow.appAction("Session: Archive notes")
        flow.submitFromApp("Continue these notes")
        assertEquals(listOf("agent:main:archive"), flow.sentSessionKeys)
        assertEquals(listOf("Continue these notes"), flow.sentMessages)
      }
    } finally {
      Settings.Global.putFloat(app.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, originalScale)
    }
  }

  @Test
  @Config(qualifiers = "w227dp-h227dp-round-hdpi")
  @GraphicsMode(GraphicsMode.Mode.NATIVE)
  fun voiceTypeShowsOrdinaryReplyOnChat() = voiceInputShowsOutcome(dictate = false, failure = false)

  @Test
  @Config(qualifiers = "w227dp-h227dp-round-hdpi")
  @GraphicsMode(GraphicsMode.Mode.NATIVE)
  fun voiceDictateShowsOrdinaryErrorOnChat() = voiceInputShowsOutcome(dictate = true, failure = true)

  @Test
  @Config(qualifiers = "w227dp-h227dp-round-hdpi")
  @GraphicsMode(GraphicsMode.Mode.NATIVE)
  fun legacyPhoneTypeAndDictateSendToTheChatSelectedAtConfirmation() {
    for (dictate in listOf(false, true)) {
      withFlow { flow ->
        flow.gatewayRoute = null
        flow.sessionList = """[{"key":"agent:main:proof"},{"key":"agent:main:other"}]"""
        flow.observeMainActivity(WearLaunchTarget.Voice)
        flow.launchVoiceInput(dictate)
        flow.vm.openSession(flow.state.sessions.last())
        flow.idle()
        flow.completeInput(dictate, "For the selected chat")
        assertEquals(listOf("agent:main:other"), flow.sentSessionKeys)
        assertNull(flow.sentGatewayRoute)
        flow.scrollAppTo(0)
        assertTrue(flow.hasAppText("CHAT"))
      }
    }
  }

  @Test
  fun routedInputCannotFallBackToALegacyPhone() =
    withFlow { flow ->
      val origin = checkNotNull(flow.state.draftTarget)
      assertTrue(flow.vm.beginInput(flow.state))
      flow.gatewayRoute = null
      flow.vm.refresh()
      flow.idle()
      flow.vm.sendReply(flow.vm.finishInput("For A"), "For A")
      flow.idle()
      assertEquals(0, flow.sendRequests)
      assertEquals(
        "For A",
        flow.vm.drafts.value[origin]
          ?.text,
      )
      assertEquals(WearDraftNotice.Saved, flow.state.draftNotice)
    }

  @Test
  @Config(qualifiers = "w227dp-h227dp-round-hdpi")
  @GraphicsMode(GraphicsMode.Mode.NATIVE)
  fun typeAndDictateSendToTheirOriginalBackgroundGateway() {
    for (dictate in listOf(false, true)) {
      withFlow { flow ->
        flow.observeMainActivity(WearLaunchTarget.Voice)
        flow.launchVoiceInput(dictate)
        flow.gatewayRoute = "gateway-b"
        flow.vm.refresh()
        flow.idle()
        flow.sendGate = CompletableDeferred()
        flow.completeInput(dictate, "Only for Gateway A")
        assertNull("No receipt before the phone accepts", flow.state.draftNotice)
        assertTrue(flow.hasAppText(if (dictate) "Dictate" else "Start Live to see the conversation here."))
        flow.sendGate?.complete(Unit)
        flow.settleApp()
        assertEquals(listOf("Only for Gateway A"), flow.sentMessages)
        assertEquals("gateway-a", flow.sentGatewayRoute)
        assertNull(flow.state.pendingReply)
        flow.assertOriginalChatReceipt()
        assertTrue(
          flow.vm.drafts.value
            .isEmpty(),
        )
      }
    }
  }

  @Test
  @Config(qualifiers = "w227dp-h227dp-round-hdpi")
  @GraphicsMode(GraphicsMode.Mode.NATIVE)
  fun foregroundSendAcknowledgedAfterGatewaySwitchShowsOnlyAnOriginalChatReceipt() =
    withFlow { flow ->
      flow.observeMainActivity(WearLaunchTarget.Voice)
      flow.launchVoiceInput(dictate = true)
      flow.sendGate = CompletableDeferred()
      flow.completeInput(dictate = true, text = "Only for Gateway A")
      flow.gatewayRoute = "gateway-b"
      flow.historyMessages = """[{"id":"b","role":"assistant","content":"Reply on B"}]"""
      flow.vm.refresh()
      flow.settleApp()
      assertNull(flow.state.draftNotice)
      flow.sendGate?.complete(Unit)
      flow.settleApp()
      flow.assertOriginalChatReceipt()
      assertEquals(listOf("Reply on B"), flow.state.messages.map { it.text })
      assertNull(flow.state.pendingReply)
    }

  @Test
  @Config(qualifiers = "w400dp-h800dp-mdpi")
  fun offlineBackgroundReplyRestoresAnEditableDraftOnItsOriginalChat() =
    withFlow { flow ->
      flow.observeApp()
      flow.clickAppAction("Type")
      flow.gatewayRoute = "gateway-b"
      flow.vm.refresh()
      flow.idle()
      flow.sendFails = true
      flow.sendErrorCode = "gateway_changed"
      flow.completeInput(dictate = false, text = "For A")
      assertEquals(WearDraftNotice.Saved, flow.state.draftNotice)
      assertNull(flow.state.failure)
      assertNull(flow.state.pendingReply)
      assertNull(flow.editableDraft())
      flow.vm.dismissDraftNotice()
      flow.gatewayRoute = "gateway-a"
      flow.vm.refresh()
      flow.idle()
      assertEquals(
        "For A",
        flow
          .editableDraft()
          ?.config
          ?.getOrNull(SemanticsProperties.EditableText)
          ?.text,
      )
      assertEquals(1, flow.sendRequests)
      flow.sendFails = false
      flow.submitFromApp("Edited on A")
      assertEquals(listOf("For A", "Edited on A"), flow.sentMessages)
      assertEquals("gateway-a", flow.sentGatewayRoute)
      assertTrue(
        flow.vm.drafts.value
          .isEmpty(),
      )
    }

  @Test
  @Config(qualifiers = "w400dp-h800dp-mdpi")
  fun clearingTheRetainedEditorRestoresOrdinaryInput() =
    withFlow { flow ->
      flow.observeApp()
      flow.vm.editDraft(checkNotNull(flow.state.draftTarget), "Unsent")
      val field = checkNotNull(flow.editableDraft())
      assertEquals(true, field.config[SemanticsActions.SetText].action?.invoke(AnnotatedString("")))
      assertNull(flow.editableDraft())
      flow.clickAppAction("Type")
      flow.completeInput(dictate = false, text = "Replacement")
      assertEquals(listOf("Replacement"), flow.sentMessages)
    }

  @Test
  @Config(qualifiers = "w227dp-h227dp-round-hdpi")
  @GraphicsMode(GraphicsMode.Mode.NATIVE)
  fun cancelingDictationAfterClearingAnUnconfirmedCopyPreservesRetry() =
    withFlow { flow ->
      flow.observeMainActivity(WearLaunchTarget.Chat)
      flow.scrollAppTo(3)
      flow.clickAppAction("Type")
      flow.changeReachablePhone(null)
      flow.completeInput(dictate = false, text = "Original")
      flow.changeReachablePhone("phone-a")
      val original = checkNotNull((flow.state.draftNotice as WearDraftNotice.Unconfirmed).attempt)
      flow.clickAppAction("Edit as a new message", inDialog = true)
      val field = checkNotNull(flow.editableDraft(inDialog = true))
      assertEquals(true, field.config[SemanticsActions.SetText].action?.invoke(AnnotatedString("")))
      flow.vm.closeDraftCopy()
      flow.vm.dismissDraftNotice()
      flow.warmLaunch(WearLaunchTarget.Voice)
      val dictate = flow.appAction("Speak to your agent").config[SemanticsActions.OnLongClick]
      assertEquals(true, dictate.action?.invoke())
      flow.settleApp()
      flow.captureApp("dictate-after-clear")
      flow.completeInput(dictate = true, text = "Ignored", resultCode = Activity.RESULT_CANCELED)
      assertEquals(0, flow.sendRequests)
      flow.warmLaunch(WearLaunchTarget.Chat)
      flow.scrollAppTo(3)
      flow.clickAppAction("Send again")
      flow.settleApp()
      assertEquals(listOf("Original"), flow.sentMessages)
      assertEquals(listOf(original.idempotencyKey), flow.sentRunIds)
    }

  @Test
  @Config(qualifiers = "w227dp-h227dp-round-hdpi")
  @GraphicsMode(GraphicsMode.Mode.NATIVE)
  fun inputAfterClearingAnUnconfirmedCopySendsANewMessage() {
    for (dictate in listOf(true, false)) {
      withFlow { flow ->
        flow.observeMainActivity(WearLaunchTarget.Chat)
        flow.scrollAppTo(3)
        flow.clickAppAction("Type")
        flow.sendFails = true
        flow.sendErrorCode = "UNAVAILABLE"
        flow.completeInput(dictate = false, text = "Original")
        val original = checkNotNull((flow.state.draftNotice as WearDraftNotice.Unconfirmed).attempt)
        assertTrue(flow.state.connected)
        assertEquals(original.idempotencyKey, flow.state.pendingReply?.runId)
        flow.clickAppAction("Edit as a new message", inDialog = true)
        val field = checkNotNull(flow.editableDraft(inDialog = true))
        assertEquals(true, field.config[SemanticsActions.SetText].action?.invoke(AnnotatedString("")))
        flow.vm.closeDraftCopy()
        flow.vm.dismissDraftNotice()
        flow.warmLaunch(WearLaunchTarget.Voice)
        flow.launchVoiceInput(dictate)
        flow.sendFails = false
        flow.completeInput(dictate, "Different message")
        flow.captureApp("input-after-clear-$dictate", inDialog = flow.state.draftNotice != null)
        assertEquals(listOf("Original", "Different message"), flow.sentMessages)
        assertEquals(2, flow.sentRunIds.distinct().size)
        assertEquals(listOf(original.sessionKey, original.sessionKey), flow.sentSessionKeys)
        assertEquals(original.gatewayRoute, flow.sentGatewayRoute)
        assertNull(flow.state.draftNotice)
      }
    }
  }

  @Test
  fun recreationKeepsOnlyCompleteBudgetedDraftsIncludingTheUncertainRetry() =
    withFlow { flow ->
      flow.recreateViewModel()
      val owner = checkNotNull(flow.state.draftTarget)
      flow.sendFails = true
      flow.send()
      val run = flow.runId
      val small = (1..18).map { owner.copy(sessionKey = "small-$it") }
      small.forEach { flow.vm.editDraft(it, "short") }
      val older = owner.copy(sessionKey = "older")
      val newer = owner.copy(sessionKey = "newer")
      val oversized = owner.copy(sessionKey = "oversized")
      val longText = "x".repeat(40 * 1024)
      val tooLong = "y".repeat(65 * 1024)
      flow.vm.editDraft(older, longText)
      flow.vm.editDraft(newer, longText)
      flow.vm.editDraft(oversized, tooLong)
      assertEquals(22, flow.vm.drafts.value.size)
      assertEquals(
        tooLong,
        flow.vm.drafts.value[oversized]
          ?.text,
      )

      flow.recreateViewModel()
      assertEquals((small.takeLast(14) + newer + owner).toSet(), flow.vm.drafts.value.keys)
      assertEquals(
        longText,
        flow.vm.drafts.value[newer]
          ?.text,
      )
      assertEquals(listOf(run), flow.sentRunIds)
      flow.sendFails = false
      flow.send()
      assertEquals(listOf(run, run), flow.sentRunIds)
    }

  @Test
  @Config(qualifiers = "w400dp-h800dp-mdpi")
  fun aBackgroundFailureCannotOfferToResendTheVisibleChatsMessage() =
    withFlow { flow ->
      flow.observeApp()
      flow.sendFails = true
      flow.send()
      val other = checkNotNull(flow.state.draftTarget).copy(sessionKey = "agent:main:other")
      flow.vm.sendReply(other, "For the other chat")
      flow.idle()
      flow.settleApp()
      assertTrue(flow.hasAppText("Check the original chat before sending again.", inDialog = true))
    }

  @Test
  fun capturedOwnerAndUnconfirmedIdentitySurviveSavedStateWithoutSendingOnRestore() =
    withFlow { flow ->
      flow.recreateViewModel()
      val origin = checkNotNull(flow.state.draftTarget)
      assertTrue(flow.vm.beginInput(flow.state))
      flow.gatewayRoute = "gateway-b"
      flow.recreateViewModel()
      assertEquals(origin, flow.vm.finishInput())
      flow.sendFails = true
      flow.vm.sendReply(origin, "Still for A")
      flow.idle()
      val uncertain = flow.runId
      assertEquals(uncertain, (flow.state.draftNotice as WearDraftNotice.Unconfirmed).attempt?.idempotencyKey)
      assertNull(flow.vm.drafts.value[flow.state.draftTarget])
      flow.gatewayRoute = "gateway-a"
      flow.recreateViewModel()
      assertEquals(
        "Still for A",
        flow.vm.drafts.value[flow.state.draftTarget]
          ?.text,
      )
      assertEquals(listOf(uncertain), flow.sentRunIds)
      flow.sendFails = false
      flow.sendGate = CompletableDeferred()
      flow.vm.sendReply(origin, "Still for A")
      flow.idle()
      flow.vm.editDraft(origin, "A later edit")
      flow.sendGate?.complete(Unit)
      flow.idle()
      assertEquals(listOf(uncertain, uncertain), flow.sentRunIds)
      assertEquals(
        "A later edit",
        flow.vm.drafts.value[origin]
          ?.text,
      )
    }

  private fun voiceInputShowsOutcome(
    dictate: Boolean,
    failure: Boolean,
  ) = withFlow { flow ->
    flow.observeMainActivity(WearLaunchTarget.Voice)
    flow.launchVoiceInput(dictate)
    flow.completeInput(dictate, "Hello from Voice")
    assertEquals(listOf("Hello from Voice"), flow.sentMessages)
    assertEquals("gateway-a", flow.sentGatewayRoute)
    if (failure) {
      flow.emit("error")
    } else {
      flow.historyMessages = """[{"id":"reply","role":"assistant","content":"Hello from Chat","idempotencyKey":"${flow.runId}"}]"""
      flow.emit("final")
    }
    flow.settleApp()
    flow.captureApp(if (dictate) "dictate-error" else "type-reply")
    if (failure) {
      flow.scrollAppTo(0)
      assertTrue(flow.hasAppText("Error"))
    } else {
      assertTrue("The ordinary reply must be visible", flow.hasAppText("Hello from Chat"))
    }
    // Following the reply can scroll the page heading out of the round viewport.
    flow.scrollAppTo(0)
    assertTrue("Accepted ordinary input must open Chat, not leave its outcome hidden on Voice", flow.hasAppText("CHAT"))
    assertTrue(
      flow.state.realtimeTalk.conversation
        .isEmpty(),
    )
  }

  @Test
  @Config(qualifiers = "w227dp-h227dp-round-hdpi")
  @GraphicsMode(GraphicsMode.Mode.NATIVE)
  fun canceledEmptyAndRejectedVoiceInputsStayOnVoice() {
    for (dictate in listOf(false, true)) {
      for (result in listOf("canceled", "empty", "rejected")) {
        withFlow { flow ->
          flow.observeMainActivity(WearLaunchTarget.Voice)
          flow.launchVoiceInput(dictate)
          if (result == "rejected") flow.emit("delta", text = "Existing run")
          flow.completeInput(dictate, if (result == "empty") "  " else "Hello", if (result == "canceled") Activity.RESULT_CANCELED else Activity.RESULT_OK)
          flow.settleApp()
          assertEquals(0, flow.sendRequests)
          assertTrue("Non-submission must retain the current Voice mode", flow.hasAppText(if (dictate) "Dictate" else "Start Live to see the conversation here."))
        }
      }
    }
  }

  @Test
  @Config(qualifiers = "w227dp-h227dp-round-hdpi")
  @GraphicsMode(GraphicsMode.Mode.NATIVE)
  fun chatSubmissionAndRepeatedWarmLaunchesKeepReplyOwnership() =
    withFlow { flow ->
      flow.observeMainActivity(WearLaunchTarget.Chat)
      val engine = checkNotNull(ShadowTextToSpeech.getLastTextToSpeechInstance())
      val speech = shadowOf(engine)
      speech.onInitListener.onInit(TextToSpeech.SUCCESS)
      flow.scrollAppTo(3)
      flow.submitFromApp("First request")
      val pending = flow.state.pendingReply
      flow.warmLaunch(WearLaunchTarget.Voice)
      assertTrue(flow.hasAppText("Dictate"))
      flow.warmLaunch(WearLaunchTarget.Chat)
      assertEquals(pending, flow.state.pendingReply)
      flow.historyMessages = """[{"id":"first","role":"assistant","content":"First reply","idempotencyKey":"${flow.runId}"}]"""
      flow.emit("final")
      flow.settleApp()
      assertTrue(flow.hasAppText("First reply"))
      flow.warmLaunch(WearLaunchTarget.Voice)
      flow.launchVoiceInput(dictate = true)
      flow.completeInput(dictate = true, text = "Second request")
      assertEquals(listOf("First request", "Second request"), flow.sentMessages)
      flow.emit("error")
      flow.settleApp()
      flow.scrollAppTo(0)
      assertTrue(flow.hasAppText("Error"))
    }

  private class Flow {
    private val existingLoopers = ShadowLooper.getAllLoopers().toSet()
    private val app = RuntimeEnvironment.getApplication() as WearApplication
    private var originalScale: Float? = null
    private val owner = WearViewModelTestOwner(app)
    private val clientField = WearApplication::class.java.getDeclaredField("proxyClient\$delegate").apply { isAccessible = true }
    private val repositoryField = WearApplication::class.java.getDeclaredField("gatewayRepository\$delegate").apply { isAccessible = true }
    private val previousClient = clientField.get(app)
    private val previousRepository = repositoryField.get(app)
    private var sequence = 0L
    var runId = "stream-run"
    var historyRequests = 0
    val rpcs = mutableListOf<WearRpcMethod>()
    var sendRequests = 0
    var talkSendFailure: Throwable? = null
    var failedTalkAttempt: String? = null
    var sendFails = false
    var dropSendAck = false
    var failedSendRunId: String? = null
    var sendErrorCode = "internal_error"
    var sendAck: JsonObject? = null
    var gatewayConnected = true
    var gatewayRoute: String? = "gateway-a"
    var connectionFailure: String? = null
    var connectionStatus = "Offline"
    var statusGate: CompletableDeferred<Unit>? = null
    var statusFails = false
    var sessionsFails = false
    var sessionsErrorCode = "internal_error"
    var dropRosterReply = false
    var sessionsGate: CompletableDeferred<Unit>? = null
    var rejectAgentSelection = false
    var offListSessionKey: String? = null
    var rosterReportsActiveSession = false
    var rosterActiveSessionKey: String? = null
    var historyErrorCode = "internal_error"
    var abortFails = false
    var abortAccepted = true
    var phoneActiveChat: Pair<String, String>? = null
    var abortGate: CompletableDeferred<Unit>? = null
    var sessionList = """[{"key":"agent:main:proof","displayName":"Test chat","hasActiveRun":false}]"""
    var sessionSearchList: String? = null
    val sentSessionKeys = mutableListOf<String>()
    var sentGatewayRoute: String? = null
    val sentRunIds = mutableListOf<String>()
    val sentMessages = mutableListOf<String>()
    var historyMessages = "[]"
    var historyRun: JsonObject? = null
    var historyTerminal: Pair<String, String>? = null
    var supportsInputReceipts = false
    var historyResolvedInputRunId: String? = null
    var historyGate: CompletableDeferred<Unit>? = null
    var historyFails = false
    var sendGate: CompletableDeferred<Unit>? = null
    val completedReplies = mutableListOf<WearChatMessage?>()
    val abortRuns = mutableListOf<String?>()
    private var replyObserver: ActivityController<out ComponentActivity>? = null
    private var reachablePhones = listOf(WearReachablePhoneNode("phone-a", isNearby = true))
    private var discoveryGate: CompletableDeferred<Unit>? = null
    private var client = createProxyClient()

    private fun createProxyClient() =
      WearProxyClient(
        nodeResolver =
          WearNodeResolver {
            discoveryGate?.await()
            selectReachablePhone(reachablePhones)
          },
        transport = WearMessageTransport { nodeId, _, bytes -> respond(nodeId, bytes) },
      )

    var vm: WearViewModel
      private set
    val state: WearUiState get() = vm.state.value

    init {
      clientField.set(app, lazyOf(client))
      repositoryField.set(app, lazyOf(WearGatewayRepository(client)))
      vm = owner.viewModel
      idle()
      assertTrue(state.connected)
    }

    fun stopObserving() {
      owner.viewModelStore.clear()
      idle()
    }

    fun restartProxyClient() {
      client = createProxyClient()
      clientField.set(app, lazyOf(client))
      repositoryField.set(app, lazyOf(WearGatewayRepository(client)))
    }

    fun recreateViewModel() {
      owner.viewModelStore.clear()
      val saved = Bundle()
      replyObserver
        ?.pause()
        ?.saveInstanceState(saved)
        ?.stop()
        ?.destroy()
      val activity = Robolectric.buildActivity(ComponentActivity::class.java)
      if (replyObserver == null) activity.setup() else activity.setup(saved)
      replyObserver = activity
      vm = ViewModelProvider(activity.get())[WearViewModel::class.java]
      idle()
    }

    fun send() {
      vm.sendReply("Hello")
      idle()
    }

    fun idle() {
      // UI actions enqueue speech; speech callbacks publish state back to Compose.
      // Drain only this fixture's workers; an earlier fixture may still be shutting down.
      repeat(2) {
        shadowOf(Looper.getMainLooper()).idle()
        ShadowLooper
          .getAllLoopers()
          .filter { it != Looper.getMainLooper() && it !in existingLoopers && it.thread.isAlive }
          .forEach { shadowOf(it).idle() }
      }
    }

    fun observeReplyCompletion() {
      val sessionKey = checkNotNull(state.selectedSession).key
      val expectedRunId = state.pendingReply?.runId ?: state.replyTerminal?.runId
      val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
      replyObserver = controller
      controller.get().setContent {
        val current by vm.state.collectAsState()
        var awaiting by remember { mutableStateOf(true) }
        WearReplyCompletionEffect(
          state = current,
          snapshot = current.toConversationSnapshot(),
          awaitingReplySessionId = sessionKey.takeIf { awaiting },
          expectedAssistantKey = null,
          awaitingReplyRunId = expectedRunId,
        ) { reply ->
          completedReplies += reply
          awaiting = false
        }
      }
      idle()
    }

    fun observeApp(
      autoSpeak: Boolean = false,
      initialPage: WearHomePage = WearHomePage.Chat,
    ) {
      val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup().visible()
      replyObserver = controller
      val speaker = WearReplySpeaker(app)
      val settings = WearSettingsStore(app)
      settings.writeAutoSpeak(autoSpeak)
      controller.get().setContent {
        OpenClawWearApp(vm, settings, speaker, initialPage = initialPage)
      }
      idle()
    }

    fun observeMainActivity(
      target: WearLaunchTarget,
      intent: Intent? = null,
      coldPhone: Boolean = false,
    ) {
      originalScale = Settings.Global.getFloat(app.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f)
      Settings.Global.putFloat(app.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 0f)
      owner.viewModelStore.clear()
      idle()
      if (coldPhone) {
        discoveryGate = CompletableDeferred()
        client.updatePreferredPhone(WearPhoneChange(null))
      }
      val controller = Robolectric.buildActivity(MainActivity::class.java, intent ?: Intent().putExtra(extraWearLaunchTarget, target.rawValue))
      replyObserver = controller
      controller.create()
      val root = controller.get().window.decorView
      // The recognizer preview delay runs on the same main Looper the fixture advances.
      root.compositionContext = root.createLifecycleAwareWindowRecomposer(Dispatchers.Main.immediate, controller.get().lifecycle)
      controller
        .start()
        .postCreate(null)
        .resume()
        .visible()
        .topActivityResumed(true)
      vm = ViewModelProvider(controller.get())[WearViewModel::class.java]
      val metrics = app.resources.displayMetrics
      root.measure(View.MeasureSpec.makeMeasureSpec(metrics.widthPixels, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(metrics.heightPixels, View.MeasureSpec.EXACTLY))
      root.layout(0, 0, metrics.widthPixels, metrics.heightPixels)
      discoveryGate?.complete(Unit)
      discoveryGate = null
      settleApp()
      assertTrue("MainActivity connection: $state", state.connected)
    }

    fun warmLaunch(
      target: WearLaunchTarget,
      intent: Intent? = null,
    ) {
      checkNotNull(replyObserver).newIntent(intent ?: Intent().putExtra(extraWearLaunchTarget, target.rawValue))
      settleApp()
    }

    fun settleApp() = shadowOf(Looper.getMainLooper()).idleFor(java.time.Duration.ofMillis(600))

    fun launchVoiceInput(dictate: Boolean) {
      if (!dictate) {
        clickAppAction("Open thread")
        settleApp()
      }
      clickAppAction(if (dictate) "Dictate" else "Type")
      settleApp()
    }

    fun completeInput(
      dictate: Boolean,
      text: String,
      resultCode: Int = Activity.RESULT_OK,
    ) {
      val activity = checkNotNull(replyObserver).get()
      val launch = shadowOf(activity).nextStartedActivityForResult
      val result = Intent()
      if (dictate) {
        assertEquals(RecognizerIntent.ACTION_RECOGNIZE_SPEECH, launch?.intent?.action)
        result.putStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS, arrayListOf(text))
      } else {
        RemoteInput.addResultsToIntent(
          arrayOf(RemoteInput.Builder(REPLY_RESULT_KEY).setLabel("Message").build()),
          result,
          Bundle().apply { putCharSequence(REPLY_RESULT_KEY, text) },
        )
      }
      shadowOf(activity).receiveResult(checkNotNull(launch).intent, resultCode, result)
      settleApp()
    }

    fun hasAppText(
      text: String,
      inDialog: Boolean = false,
    ): Boolean =
      appNodes(inDialog).any { node ->
        node.boundsInRoot.width > 0 && node.boundsInRoot.height > 0 &&
          node.config.getOrNull(SemanticsProperties.Text)?.any { it.text == text } == true
      }

    fun assertOriginalChatReceipt() {
      assertEquals("Sent to the chat where you started.", state.draftNotice?.let { app.getString(it.detail) })
      vm.dismissDraftNotice()
      settleApp()
      scrollAppTo(0)
      assertTrue("The receipt opens Chat without following the other gateway", hasAppText("CHAT"))
    }

    fun captureApp(
      name: String,
      inDialog: Boolean = false,
    ) {
      val directory = System.getenv("WEAR_NAVIGATION_PROOF_DIR") ?: return
      val root = if (inDialog) WindowInspector.getGlobalWindowViews().last { it.visibility == View.VISIBLE } else checkNotNull(replyObserver).get().window.decorView
      check(root.width > 0 && root.height > 0)
      val bitmap = Bitmap.createBitmap(root.width, root.height, Bitmap.Config.ARGB_8888)
      root.draw(Canvas(bitmap))
      java.io.File(directory).mkdirs()
      java.io
        .File(directory, "$name.png")
        .outputStream()
        .use { check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, it)) }
    }

    fun editableDraft(inDialog: Boolean = false): SemanticsNode? = appNodes(inDialog).firstOrNull { SemanticsActions.SetText in it.config }

    fun composerAction(): SemanticsNode = appAction("Send again", "Send new message", "Send", "Type")

    fun submitFromApp(text: String) {
      dismissDeliveryNotice()
      val recovery = hasAppText("Edit as a new message")
      if (recovery) clickAppAction("Edit as a new message")
      editableDraft(inDialog = recovery)?.let { field ->
        assertEquals(true, field.config[SemanticsActions.SetText].action?.invoke(AnnotatedString(text)))
        val send = appAction("Send new message", "Send again", "Send", inDialog = recovery)
        assertEquals(true, send.config[SemanticsActions.OnClick].action?.invoke())
        idle()
        return
      }
      assertEquals(true, appAction("Type").config[SemanticsActions.OnClick].action?.invoke())
      val activity = checkNotNull(replyObserver).get()
      val launch = checkNotNull(shadowOf(activity).nextStartedActivityForResult)
      val result = Intent()
      RemoteInput.addResultsToIntent(
        arrayOf(RemoteInput.Builder(REPLY_RESULT_KEY).setLabel("Message").build()),
        result,
        Bundle().apply { putCharSequence(REPLY_RESULT_KEY, text) },
      )
      shadowOf(activity).receiveResult(launch.intent, Activity.RESULT_OK, result)
      idle()
    }

    fun clickAppAction(
      label: String,
      inDialog: Boolean = false,
    ) {
      assertEquals(true, appAction(label, inDialog = inDialog).config[SemanticsActions.OnClick].action?.invoke())
    }

    private fun appNodes(inDialog: Boolean = false): List<SemanticsNode> {
      idle()

      fun roots(view: View): List<ViewRootForTest> =
        when (view) {
          is ViewRootForTest -> listOf(view)
          is ViewGroup -> (0 until view.childCount).flatMap { roots(view.getChildAt(it)) }
          else -> emptyList()
        }

      fun nodes(node: SemanticsNode): List<SemanticsNode> = listOf(node) + node.children.flatMap(::nodes)
      val window = if (inDialog) WindowInspector.getGlobalWindowViews().last { it.visibility == View.VISIBLE } else checkNotNull(replyObserver).get().window.decorView
      val nodes =
        roots(window).flatMap { root ->
          root.measureAndLayoutForTest()
          nodes(root.semanticsOwner.rootSemanticsNode)
        }
      return nodes
    }

    private fun dismissDeliveryNotice() {
      if (state.draftNotice != null) {
        vm.dismissDraftNotice()
        settleApp()
      }
    }

    fun appAction(
      vararg labels: String,
      inDialog: Boolean = false,
    ): SemanticsNode {
      if (inDialog) settleApp() else dismissDeliveryNotice()
      val nodes = appNodes(inDialog)
      return checkNotNull(
        labels.firstNotNullOfOrNull { label ->
          nodes.firstOrNull { node ->
            SemanticsActions.OnClick in node.config &&
              (node.config.getOrNull(SemanticsProperties.Text)?.any { it.text == label } == true || node.config[SemanticsActions.OnClick].label == label)
          }
        },
      ) { "Missing action ${labels.toList()}; rendered semantics: ${nodes.map { it.config }}" }
    }

    fun scrollAppTo(index: Int) {
      val list = appNodes().last { SemanticsActions.ScrollToIndex in it.config && SemanticsProperties.VerticalScrollAxisRange in it.config }
      assertEquals(true, list.config[SemanticsActions.ScrollToIndex].action?.invoke(index))
      shadowOf(Looper.getMainLooper()).idleFor(java.time.Duration.ofSeconds(1))
    }

    fun transcript(
      activeRunId: String? = null,
      text: String? = null,
    ) = WearTranscript(
      sessionKey = "agent:main:proof",
      messages = emptyList(),
      activeRunId = activeRunId,
      activeText = text,
      selectedModelRef = "openai/gpt-4o",
      eventSequence = sequence,
      phoneNodeId = "phone-a",
      eventStreamId = "epoch-a",
    )

    fun setPhoneAgent(agentId: String) {
      val key = "agent:$agentId:phone"
      phoneActiveChat = agentId to key
      sessionList = """[{"key":"$key","agentId":"$agentId","displayName":"Phone chat"}]"""
    }

    fun changeReachablePhone(
      nodeId: String?,
      other: String? = null,
    ) {
      reachablePhones = listOfNotNull(nodeId, other).map { WearReachablePhoneNode(it, isNearby = true) }
      client.updatePreferredPhone(selectReachablePhone(reachablePhones))
      idle()
    }

    private suspend fun respond(
      nodeId: String,
      bytes: ByteArray,
    ) {
      val request = (WearProtocolCodec.decode(bytes) as WearDecodeResult.Success).message as WearMessage.Request
      rpcs += request.method
      val responseSequence = sequence
      val lookupKey =
        request.params["selectedSessionKey"]
          ?.jsonPrimitive
          ?.content
          ?.takeIf { request.params["gatewayRoute"]?.jsonPrimitive?.content == gatewayRoute }
      val unavailable = WearRpcError("internal_error", "Request unavailable")
      val error =
        when (request.method) {
          WearRpcMethod.ChatHistory -> unavailable.copy(code = historyErrorCode).takeIf { historyFails }
          WearRpcMethod.ChatSend -> WearRpcError(sendErrorCode, "Send result unavailable").takeIf { sendFails || request.params["idempotencyKey"]?.jsonPrimitive?.content == failedSendRunId }
          WearRpcMethod.ChatAbort -> unavailable.takeIf { abortFails }
          WearRpcMethod.ProxyStatus -> unavailable.takeIf { statusFails }
          WearRpcMethod.SessionsList -> (if (lookupKey == null) unavailable.copy(code = sessionsErrorCode) else WearRpcError("gateway_changed", "Chat's Gateway is offline")).takeIf { sessionsFails }
          WearRpcMethod.AgentsSelect -> WearRpcError("not_found", "Agent is no longer available").takeIf { rejectAgentSelection }
          else -> null
        }
      val result =
        when (request.method) {
          WearRpcMethod.TalkStart -> {
            failedTalkAttempt = checkNotNull(request.params["attemptId"]).jsonPrimitive.content
            throw checkNotNull(talkSendFailure)
          }

          WearRpcMethod.TalkStop -> {
            val attemptId = checkNotNull(request.params["attemptId"]).jsonPrimitive.content
            WearRealtimeTalkCodec.encode(WearRealtimeTalkSnapshot(attemptId = attemptId))
          }

          WearRpcMethod.ProxyStatus -> {
            val snapshot =
              buildJsonObject {
                put("connected", gatewayConnected)
                gatewayRoute?.let { put("gatewayRoute", it) }
                put("status", connectionStatus)
                connectionFailure?.let { put("failure", it) }
                if (gatewayRoute != null) put("activeAgentId", "main")
                put("activeSessionKey", "agent:main:proof")
                val capabilities =
                  buildJsonArray {
                    if (supportsInputReceipts) add("chat-history-input-receipt")
                    if (rejectAgentSelection || phoneActiveChat != null) add("agent-controls")
                    if (sessionSearchList != null) add("session-search-pagination")
                    if (offListSessionKey != null || rosterReportsActiveSession) {
                      add("scoped-session-selection-lookup")
                      add("notification-session-selection-lookup")
                    }
                  }
                if (capabilities.isNotEmpty()) put("capabilities", capabilities)
                phoneActiveChat?.let { (agent, chat) ->
                  put("activeAgentId", agent)
                  put("activeSessionKey", chat)
                }
              }
            statusGate?.await()
            snapshot
          }

          WearRpcMethod.AgentsList -> {
            Json.parseToJsonElement("""{"agents":[{"id":"main"},{"id":"other"}]}""")
          }

          WearRpcMethod.AgentsSelect -> {
            val agentId = request.params.getValue("agentId")
            if (error == null) setPhoneAgent(agentId.jsonPrimitive.content)
            buildJsonObject { put("activeAgentId", agentId) }
          }

          WearRpcMethod.SessionsList -> {
            if (dropRosterReply) return
            val sessions = if ("search" in request.params) checkNotNull(sessionSearchList) else sessionList
            buildJsonObject {
              put("sessions", Json.parseToJsonElement(sessions))
              if (rosterReportsActiveSession) put("activeSessionKey", rosterActiveSessionKey)
              lookupKey?.let {
                val valid = it == offListSessionKey && ((phoneActiveChat?.first ?: "main") == "main" || request.params["notification"]?.jsonPrimitive?.content == "true")
                put("selectedSessionValid", valid)
                if (valid) put("selectedSessionAgentId", "main")
              }
              gatewayRoute?.let { put("gatewayRoute", it) }
            }.also { sessionsGate?.await() }
          }

          WearRpcMethod.ChatHistory -> {
            historyRequests += 1
            if (!supportsInputReceipts) assertFalse("Older phones reject unknown history fields", "inputRunId" in request.params)
            val snapshot =
              buildJsonObject {
                put("sessionKey", request.params.getValue("sessionKey"))
                put("messages", Json.parseToJsonElement(historyMessages))
                historyRun?.let { put("inFlightRun", it) }
                historyTerminal?.let { (field, id) -> put(field, id) }
                historyResolvedInputRunId?.takeIf { it == request.params["inputRunId"]?.jsonPrimitive?.content }?.let { put("resolvedInputRunId", it) }
              }
            historyGate?.await()
            snapshot
          }

          WearRpcMethod.ChatAbort -> {
            assertEquals(
              "agent:main:proof",
              request.params
                .getValue("sessionKey")
                .jsonPrimitive.content,
            )
            abortRuns += request.params["runId"]?.jsonPrimitive?.content
            val accepted = abortAccepted
            abortGate?.await()
            buildJsonObject { put("aborted", accepted) }
          }

          WearRpcMethod.ChatSend -> {
            sendRequests += 1
            sentGatewayRoute = request.params["gatewayRoute"]?.jsonPrimitive?.content
            val requestedRunId =
              request.params
                .getValue("idempotencyKey")
                .jsonPrimitive.content
            runId = requestedRunId
            sentSessionKeys +=
              request.params
                .getValue("sessionKey")
                .jsonPrimitive.content
            sentRunIds += requestedRunId
            sentMessages +=
              request.params
                .getValue("message")
                .jsonPrimitive.content
            val ack =
              sendAck ?: buildJsonObject {
                put("runId", requestedRunId)
                put("status", "started")
              }
            sendGate?.await()
            if (dropSendAck) return
            ack
          }

          else -> {
            error("Unexpected " + request.method)
          }
        }
      client.handleMessage(
        nodeId,
        WearProtocol.RESPONSE_PATH,
        WearProtocolCodec.encode(
          WearMessage.Response(
            requestId = request.requestId,
            ok = error == null,
            result = result.takeIf { error == null },
            error = error,
            eventStreamId = "epoch-a",
            eventSequence = responseSequence,
          ),
        ),
      )
    }

    fun connection(connected: Boolean) {
      sequence += 1
      runBlocking {
        client.handleMessage(
          "phone-a",
          WearProtocol.EVENT_PATH,
          WearProtocolCodec.encode(
            WearMessage.Event(
              sequence = sequence,
              event = WearEventType.Connection,
              payload =
                buildJsonObject {
                  put("connected", connected)
                  connectionFailure?.let { put("failure", it) }
                },
              streamId = "epoch-a",
            ),
          ),
        )
      }
      idle()
    }

    fun dropTerminal(field: String) {
      sequence += 1
      historyTerminal = field to runId
    }

    fun emit(
      state: String,
      eventRunId: String? = runId,
      text: String? = null,
      complete: Boolean = true,
      message: JsonObject? = null,
      eventSequence: Long = sequence + 1,
      eventStreamId: String = "epoch-a",
      sourceNodeId: String = "phone-a",
      sessionKey: String = "agent:main:proof",
    ) {
      sequence = maxOf(sequence, eventSequence)
      val payload: JsonObject =
        buildJsonObject {
          put("sessionKey", sessionKey)
          eventRunId?.let { put("runId", it) }
          put("state", state)
          message?.let { put("message", it) }
          text?.let {
            put("streamText", it)
            put("streamTextComplete", complete)
          }
        }
      runBlocking {
        client.handleMessage(
          sourceNodeId,
          WearProtocol.EVENT_PATH,
          WearProtocolCodec.encode(
            WearMessage.Event(sequence = eventSequence, event = WearEventType.Chat, payload = payload, streamId = eventStreamId),
          ),
        )
      }
      idle()
    }

    fun close() {
      idle()
      replyObserver?.pause()?.stop()?.destroy()
      owner.viewModelStore.clear()
      // Disposal shuts down the speech Looper before its thread necessarily exits.
      // Drain remaining UI cleanup without sending control tasks to that Looper.
      shadowOf(Looper.getMainLooper()).idle()
      clientField.set(app, previousClient)
      repositoryField.set(app, previousRepository)
      originalScale?.let { Settings.Global.putFloat(app.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, it) }
    }
  }
}
