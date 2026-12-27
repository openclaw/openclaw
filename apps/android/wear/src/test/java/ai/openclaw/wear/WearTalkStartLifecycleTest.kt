package ai.openclaw.wear

import ai.openclaw.wear.shared.WearEventType
import ai.openclaw.wear.shared.WearRealtimeTalkCodec
import ai.openclaw.wear.shared.WearRealtimeTalkEntry
import ai.openclaw.wear.shared.WearRealtimeTalkRole
import ai.openclaw.wear.shared.WearRealtimeTalkSnapshot
import ai.openclaw.wear.shared.WearRealtimeTalkStatus
import android.Manifest
import android.content.Intent
import android.media.AudioRecord
import android.os.Looper
import android.provider.Settings
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.ViewModelProvider
import com.google.android.gms.common.api.ApiException
import com.google.android.gms.common.api.Status
import com.google.android.gms.tasks.Task
import com.google.android.gms.tasks.TaskCompletionSource
import com.google.android.gms.tasks.Tasks
import com.google.android.gms.wearable.ChannelClient
import com.google.android.gms.wearable.WearableStatusCodes
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestDispatcher
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.android.controller.ActivityController
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import java.time.Duration
import kotlin.coroutines.Continuation
import kotlin.coroutines.ContinuationInterceptor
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
  fun pauseClosesAChannelThatOpensAfterCancellation() =
    withActivity { controller, vm ->
      val client = vm.talkTestField("realtimeTalkClient") as WearRealtimeTalkClient
      val pending = TaskCompletionSource<ChannelClient.Channel>()
      val fixture = WearTalkTestFixture(controller.get(), client) { error("Canceled start reached the phone") }
      fixture.channelOpenResult = pending.task
      try {
        vm.startRealtimeTalk()
        idle()
        assertTrue(vm.state.value.talkBusy)
        controller.pause()
        idle()
        pending.setResult(fixture.channel)
        idle()
        assertEquals(1, fixture.channelCloses.get())
        assertFalse(fixture.rpcEntered.isCompleted)
        assertFalse(vm.state.value.talkBusy)
        assertEquals(0, CountingTalkStartAudioRecord.starts)
      } finally {
        client.shutdown()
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
  fun refusedStartKeepsThePhoneRecoveryVisibleWithoutStartingCapture() = assertRefusedStart("action_rejected", "Stop Talk on your phone.", "Stop Talk on your phone.")

  @Test
  @Config(qualifiers = "zh-rTW")
  fun phoneTalkRefusalUsesTheWatchLocale() = assertRefusedStart("talk_phone_active", "Phone fallback", RuntimeEnvironment.getApplication().getString(R.string.live_phone_active))

  @Test
  @Config(qualifiers = "zh-rCN")
  fun missingProviderUsesTheWatchLocale() = assertRefusedStart("talk_provider_missing", "Phone fallback", RuntimeEnvironment.getApplication().getString(R.string.live_provider_missing))

  @Test
  fun changedGatewayKeepsCaptureOffAndExplainsHowToReturn() = assertRefusedStart("gateway_changed", "Phone fallback", "Switch back to this chat’s Gateway.")

  @Test
  fun disconnectedGatewayAsksToReconnectInsteadOfSwitching() = assertRefusedStart("gateway_offline", "Phone fallback", "Reconnect the Gateway.")

  @Test
  fun slowGatewayUsesTheWatchLocale() = assertRefusedStart("talk_start_timeout", "Phone fallback", RuntimeEnvironment.getApplication().getString(R.string.live_start_timeout))

  @Test
  fun unexplainedStartFailureKeepsDiagnosticsOutOfTheSnapshotWithoutStartingCapture() = assertRefusedStart("rejected", "Real-Time Talk is unavailable", "")

  @Test
  fun legacyPhoneRefusalKeepsDiagnosticsOutOfTheSnapshot() = assertLegacyRefusal(ErrorOrder.AfterReply)

  @Test
  fun legacyErrorBeforeStartReplyDoesNotExposeDiagnostics() = assertLegacyRefusal(ErrorOrder.BeforeReply)

  @Test
  fun legacyErrorDuringStopCleanupDoesNotExposeDiagnostics() = assertLegacyRefusal(ErrorOrder.DuringStop)

  private fun assertLegacyRefusal(order: ErrorOrder) = assertRefusedStart("action_rejected", "Real-Time Talk is unavailable", "", order, "Gateway request failed: relay unavailable")

  @Test
  fun providerErrorBeforeStartReplyKeepsTranslatedRecovery() = assertProviderRefusal(ErrorOrder.BeforeReply)

  @Test
  fun providerErrorAfterStartReplyKeepsTranslatedRecovery() = assertProviderRefusal(ErrorOrder.AfterReply)

  private fun assertProviderRefusal(order: ErrorOrder) {
    val recovery = "Richte einen Talk-Anbieter auf dem Gateway ein."
    assertRefusedStart("action_rejected", recovery, recovery, order, recovery)
  }

  @Test
  fun unavailablePhoneDoesNotShowTransportDiagnostics() = assertRefusedStart("unavailable", "Phone gateway request failed", "")

  @Test
  @Config(qualifiers = "de-rDE")
  fun anUnansweredStartAfterChannelOpenShowsTimeout() = assertRefusedStart("timeout", "Paired phone did not respond", RuntimeEnvironment.getApplication().getString(R.string.live_start_timeout))

  @Test
  fun silenceBeforeRouteInvalidationRestoresTimeout() = assertTalkRediscovery(StartFailure.Silence, ErrorOrder.DuringStop)

  @Test
  fun silenceAfterStopRestoresTimeout() = assertTalkRediscovery(StartFailure.Silence, ErrorOrder.AfterReply)

  @Test
  fun timeoutInvalidationBeforeStartResumesRestoresTimeout() = assertTalkRediscovery(StartFailure.Silence, ErrorOrder.BeforeReply)

  @Test
  fun phoneLossBeforeStartResumesRestoresPhoneRecovery() = assertTalkRediscovery(StartFailure.PhoneLoss, ErrorOrder.BeforeReply)

  @Test
  fun lostPhoneDuringStopKeepsRecoveryOnlyForTheSameChat() = assertTalkRediscovery(StartFailure.PhoneLoss, ErrorOrder.DuringStop)

  @Test
  fun lostPhoneAfterStopKeepsRecoveryOnlyForTheSameChat() = assertTalkRediscovery(StartFailure.PhoneLoss, ErrorOrder.AfterReply)

  @Test
  fun confirmedRefusalSurvivesPhoneLossWhileStopIsPending() = assertTalkRediscovery(StartFailure.Refusal, ErrorOrder.DuringStop)

  @Test
  fun pausingDuringStopKeepsTheConfirmedRefusalAndEarlierReply() {
    val earlier = listOf(WearRealtimeTalkEntry("prior", WearRealtimeTalkRole.ASSISTANT, "Earlier reply"))
    withActivity(WearRealtimeTalkSnapshot(conversation = earlier)) { controller, vm ->
      val client = vm.talkTestField("realtimeTalkClient") as WearRealtimeTalkClient
      val fixture = WearTalkTestFixture(controller.get(), client) { throw WearProxyException("talk_phone_active", "Phone fallback", fromPhone = true) }
      try {
        vm.startRealtimeTalk()
        idle()
        assertTrue(fixture.rpcEntered.isCompleted)
        val refusal = vm.state.value.realtimeTalk
        assertEquals(controller.get().getString(R.string.live_phone_active), refusal.statusText)
        assertEquals(earlier, refusal.conversation)
        controller.pause()
        idle()
        assertFalse(vm.state.value.talkBusy)
        assertEquals(null, vm.talkTestField("talkStartJob"))
        fixture.rpcReply.complete(Unit)
        controller.resume().visible()
        idle()
        assertEquals(refusal, vm.state.value.realtimeTalk)
        assertTrue(vm.state.value.talkStartFailed)
        assertEquals(0, CountingTalkStartAudioRecord.starts)
      } finally {
        fixture.rpcReply.complete(Unit)
        client.shutdown()
      }
    }
  }

  @Test
  fun relayErrorBeforePhoneTimeoutStillExplainsTheFailedStart() = assertTalkRediscovery(StartFailure.Silence, ErrorOrder.DuringStop, earlyError = true)

  @Test
  fun aGatewayTimeoutReplyDoesNotSayThePhoneIsMissing() =
    withPendingStart { vm, fixture, _, reply ->
      fixture.rpcReply.complete(Unit)
      reply.resumeWith(Result.failure(WearProxyException("timeout", "Gateway timeout", fromPhone = true)))
      idle()
      assertEquals(WearConversationFailure.INTERNAL_ERROR, vm.state.value.failure)
      assertEquals(WearRealtimeTalkStatus.ERROR, vm.state.value.realtimeTalk.status)
      assertEquals("", vm.state.value.realtimeTalk.statusText)
      assertEquals(0, CountingTalkStartAudioRecord.starts)
    }

  private enum class StartFailure(
    val code: String,
    val expected: Int,
  ) {
    Silence("timeout", R.string.live_start_timeout),
    PhoneLoss("phone_unavailable", R.string.phone_unavailable),
    Refusal("talk_provider_missing", R.string.live_provider_missing),
  }

  private fun assertTalkRediscovery(
    failure: StartFailure,
    order: ErrorOrder,
    earlyError: Boolean = false,
  ) {
    val earlier = listOf(WearRealtimeTalkEntry("prior", WearRealtimeTalkRole.ASSISTANT, "Earlier reply"))
    withPendingStart(WearRealtimeTalkSnapshot(conversation = earlier)) { vm, fixture, id, reply ->
      val selected = checkNotNull(vm.state.value.selectedSession)
      if (earlyError) vm.receiveTalkError(id, "Relay stopped")
      val cause = WearProxyException(failure.code, "Phone fallback", fromPhone = failure == StartFailure.Refusal)

      fun invalidateRoute() {
        vm.callTalkTestMethod("reloadForPreferredPhone", null, id.takeIf { failure == StartFailure.Silence })
        (vm.talkTestField("loadJob") as? Job)?.cancel()
      }
      if (order == ErrorOrder.BeforeReply) invalidateRoute()
      reply.resumeWith(Result.failure(cause))
      idle()
      assertTrue(fixture.rpcEntered.isCompleted)
      if (order == ErrorOrder.AfterReply) {
        fixture.rpcReply.complete(Unit)
        idle()
      }
      if (order != ErrorOrder.BeforeReply) invalidateRoute()
      fixture.rpcReply.complete(Unit)
      idle()
      val rediscovery = vm.state.value
      assertEquals(null, rediscovery.selectedSession)
      assertEquals(selected, rediscovery.sessionToRestore)
      val same = rediscovery.retainTalkStartFor(selected, selected.phoneNodeId)
      assertTrue(same.talkStartFailed)
      assertEquals(RuntimeEnvironment.getApplication().getString(failure.expected), same.realtimeTalk.statusText)
      assertEquals(WearRealtimeTalkStatus.ERROR, same.realtimeTalk.status)
      assertEquals(earlier, same.realtimeTalk.conversation)
      assertFalse(same.talkBusy)
      for (other in listOf(selected.copy(key = "other"), selected.copy(gatewayRoute = "other"), selected.copy(phoneNodeId = "phone-b"))) {
        val switched = rediscovery.retainTalkStartFor(other, other.phoneNodeId)
        assertFalse(switched.talkStartFailed)
        assertTrue(switched.realtimeTalk.conversation.isEmpty())
      }
      assertEquals(0, CountingTalkStartAudioRecord.starts)
      assertEquals(1, fixture.channelCloses.get())
    }
  }

  @Test
  @Config(qualifiers = "de-rDE")
  fun unreachablePhoneShowsLocalizedRecoveryAndOnlyRetryStartsCapture() =
    assertChannelOpenRecovery(
      Tasks.forException(ApiException(Status(WearableStatusCodes.TARGET_NODE_NOT_CONNECTED))),
      RuntimeEnvironment.getApplication().getString(R.string.phone_unavailable),
    )

  @Test
  fun failedChannelOpenDoesNotAssumePhoneLoss() = assertChannelOpenRecovery(Tasks.forException(IllegalStateException("Transport failed")), "Live didn’t connect. Try again.")

  @Test
  fun canceledChannelTaskReleasesLiveForRetry() = assertChannelOpenRecovery(Tasks.forCanceled(), "Live didn’t connect. Try again.")

  private fun assertChannelOpenRecovery(
    failedOpen: Task<ChannelClient.Channel>,
    expected: String,
  ) = withActivity { controller, vm ->
    val client = vm.talkTestField("realtimeTalkClient") as WearRealtimeTalkClient
    val fixture = WearTalkTestFixture(controller.get(), client) { id -> WearRealtimeTalkSnapshot(attemptId = id, active = true) }
    fixture.rpcReply.complete(Unit)
    try {
      fixture.channelOpenResult = failedOpen
      vm.startRealtimeTalk()
      idle()
      assertFalse("A canceled transport task must not leave Live busy", vm.state.value.talkBusy)
      assertEquals(WearRealtimeTalkStatus.ERROR, vm.state.value.realtimeTalk.status)
      assertEquals(expected, vm.state.value.realtimeTalk.statusText)
      assertFalse(fixture.rpcEntered.isCompleted)
      assertEquals(0, CountingTalkStartAudioRecord.starts)

      fixture.channelOpenResult = null
      vm.startRealtimeTalk()
      idle()
      assertTrue(vm.state.value.realtimeTalk.active)
      assertTrue(client.isCapturing.value)
      assertEquals(1, CountingTalkStartAudioRecord.starts)
    } finally {
      client.shutdown()
    }
  }

  private enum class ErrorOrder { BeforeReply, DuringStop, AfterReply }

  private fun assertRefusedStart(
    code: String,
    message: String,
    expected: String,
    order: ErrorOrder? = null,
    eventText: String = "",
  ) = withPendingStart { vm, fixture, attemptId, reply ->
    fun deliverError(at: ErrorOrder) {
      if (order != at) return
      vm.receiveTalkError(attemptId, eventText)
      if (at != ErrorOrder.AfterReply) {
        assertFalse("a pending start must not display event text", vm.state.value.realtimeTalk.statusText == eventText)
      }
    }
    deliverError(ErrorOrder.BeforeReply)
    reply.resumeWith(Result.failure(WearProxyException(code, message)))
    idle()
    assertTrue("the phone received Stop for the failed attempt", fixture.rpcEntered.isCompleted)
    deliverError(ErrorOrder.DuringStop)
    fixture.rpcReply.complete(Unit)
    idle()
    deliverError(ErrorOrder.AfterReply)
    assertEquals(WearRealtimeTalkStatus.ERROR, vm.state.value.realtimeTalk.status)
    assertEquals(expected, vm.state.value.realtimeTalk.statusText)
    assertFalse(vm.state.value.talkBusy)
    assertEquals(0, CountingTalkStartAudioRecord.starts)
    assertEquals(1, fixture.channelCloses.get())
  }

  @Test
  fun terminalErrorBeforeLateSuccessCannotStartCapture() =
    assertStartDoesNotCapture { vm, id ->
      vm.receiveTalkError(id, "Relay closed")
      WearRealtimeTalkSnapshot(attemptId = id, active = true)
    }

  @Test
  fun relayCloseBeforeLateSuccessShowsFailureWithoutCapture() =
    assertStartDoesNotCapture { vm, id ->
      vm.receiveTalkSnapshot(WearRealtimeTalkSnapshot(attemptId = id))
      WearRealtimeTalkSnapshot(attemptId = id, active = true)
    }

  @Test
  fun failedRetryKeepsPreviousThreadThroughConnecting() {
    val previous = listOf(WearRealtimeTalkEntry("prior", WearRealtimeTalkRole.ASSISTANT, "Earlier reply"))
    withPendingStart(WearRealtimeTalkSnapshot(status = WearRealtimeTalkStatus.ERROR, conversation = previous)) { vm, fixture, id, reply ->
      vm.receiveTalkSnapshot(WearRealtimeTalkSnapshot(attemptId = id, active = true, status = WearRealtimeTalkStatus.CONNECTING))
      val connecting = vm.state.value.realtimeTalk
      fixture.rpcReply.complete(Unit)
      reply.resumeWith(Result.failure(WearProxyException("rejected", "Real-Time Talk is unavailable")))
      idle()
      assertEquals(WearRealtimeTalkStatus.CONNECTING, connecting.status)
      assertEquals(previous, connecting.conversation)
      assertEquals(WearRealtimeTalkStatus.ERROR, vm.state.value.realtimeTalk.status)
      assertEquals(previous, vm.state.value.realtimeTalk.conversation)
      assertEquals(0, CountingTalkStartAudioRecord.starts)
    }
  }

  @Test
  fun inactiveStartReplyCannotStartCapture() = assertStartDoesNotCapture { _, id -> WearRealtimeTalkSnapshot(attemptId = id) }

  @Test
  fun failedStartReplyCannotStartCapture() =
    assertStartDoesNotCapture { _, id ->
      WearRealtimeTalkSnapshot(attemptId = id, status = WearRealtimeTalkStatus.ERROR, statusText = "Relay closed")
    }

  @Test
  fun activeErrorReplyCannotStartCapture() = assertStartDoesNotCapture { _, id -> WearRealtimeTalkSnapshot(attemptId = id, active = true, status = WearRealtimeTalkStatus.ERROR) }

  @Test
  fun anotherAttemptsReplyCannotStartCapture() = assertStartDoesNotCapture { _, _ -> WearRealtimeTalkSnapshot(attemptId = "other", active = true) }

  private fun assertStartDoesNotCapture(snapshot: (WearViewModel, String) -> WearRealtimeTalkSnapshot) =
    withPendingStart { vm, fixture, attemptId, reply ->
      val response = snapshot(vm, attemptId)
      fixture.rpcReply.complete(Unit)
      reply.resume(response)
      idle()
      assertEquals(0, CountingTalkStartAudioRecord.starts)
      assertTrue(fixture.rpcEntered.isCompleted)
      assertEquals(1, fixture.channelCloses.get())
      assertFalse(vm.state.value.talkBusy)
      assertEquals(WearRealtimeTalkStatus.ERROR, vm.state.value.realtimeTalk.status)
      assertEquals("", vm.state.value.realtimeTalk.statusText)
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun channelEofBeforeRemoteErrorKeepsTheEstablishedThread() =
    withPendingStart { vm, fixture, attemptId, reply ->
      val earlier = listOf(WearRealtimeTalkEntry("prior", WearRealtimeTalkRole.ASSISTANT, "Earlier reply"))
      fixture.rpcReply.complete(Unit)
      reply.resume(WearRealtimeTalkSnapshot(attemptId = attemptId, active = true, conversation = earlier))
      idle()
      assertTrue(fixture.client.isCapturing.value)
      assertEquals(earlier, vm.state.value.realtimeTalk.conversation)
      fixture.input.released.countDown()
      val audio = fixture.client.talkTestField("scope") as CoroutineScope
      (audio.coroutineContext[ContinuationInterceptor] as TestDispatcher).scheduler.runCurrent()
      idle()
      assertTrue(fixture.rpcEntered.isCompleted)
      assertEquals(1, fixture.channelCloses.get())
      assertFalse(fixture.client.isCapturing.value)
      val closed = vm.state.value.realtimeTalk
      assertFalse(closed.active)
      assertEquals(earlier, closed.conversation)
      assertFalse(vm.state.value.talkStartFailed)
      vm.receiveTalkError(attemptId, "Relay closed")
      assertEquals(closed, vm.state.value.realtimeTalk)
      assertFalse(vm.state.value.talkStartFailed)
    }

  @Test
  fun errorAfterStartStopsCaptureWithoutShowingDiagnostics() =
    withPendingStart { vm, fixture, attemptId, reply ->
      fixture.rpcReply.complete(Unit)
      reply.resume(WearRealtimeTalkSnapshot(attemptId = attemptId, active = true))
      idle()
      assertTrue(fixture.client.isCapturing.value)
      vm.receiveTalkError(attemptId, "Relay closed")
      assertFalse(fixture.client.isCapturing.value)
      assertEquals(1, fixture.channelCloses.get())
      assertEquals(WearRealtimeTalkStatus.ERROR, vm.state.value.realtimeTalk.status)
      assertEquals("", vm.state.value.realtimeTalk.statusText)
    }

  private fun withPendingStart(
    initial: WearRealtimeTalkSnapshot = WearRealtimeTalkSnapshot(),
    test: (WearViewModel, WearTalkTestFixture, String, Continuation<WearRealtimeTalkSnapshot>) -> Unit,
  ) = withActivity(initial) { controller, vm ->
    val client = vm.talkTestField("realtimeTalkClient") as WearRealtimeTalkClient
    lateinit var reply: Continuation<WearRealtimeTalkSnapshot>
    lateinit var attemptId: String
    val fixture =
      WearTalkTestFixture(controller.get(), client) { id ->
        attemptId = id
        suspendCoroutine { reply = it }
      }
    try {
      (vm.talkTestField("eventSourceTracker") as WearEventSourceTracker).adopt("phone-a")
      (vm.talkTestField("eventSequenceTracker") as WearEventSequenceTracker).adoptSnapshot(null, 0L)
      vm.startRealtimeTalk()
      idle()
      assertTrue(vm.state.value.talkBusy)
      test(vm, fixture, attemptId, reply)
    } finally {
      fixture.rpcReply.complete(Unit)
      client.shutdown()
    }
  }

  private fun WearViewModel.receiveTalkError(
    attemptId: String,
    message: String,
  ) = receiveTalkSnapshot(WearRealtimeTalkSnapshot(attemptId = attemptId, status = WearRealtimeTalkStatus.ERROR, statusText = message))

  private fun WearViewModel.receiveTalkSnapshot(snapshot: WearRealtimeTalkSnapshot) {
    callTalkTestMethod(
      "handleEvent",
      WearInboundEvent(
        sourceNodeId = "phone-a",
        sequence = 1L,
        event = WearEventType.Talk,
        payload = WearRealtimeTalkCodec.encode(snapshot),
      ),
    )
    idle()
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

  private fun withActivity(
    initial: WearRealtimeTalkSnapshot = WearRealtimeTalkSnapshot(),
    test: (ActivityController<MainActivity>, WearViewModel) -> Unit,
  ) {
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
      state.value =
        WearUiState(
          loading = false,
          connected = true,
          phoneNodeId = "phone-a",
          gatewayRoute = "gateway-a",
          selectedSession = WearSession("agent:main:proof", "Proof", null, false, "phone-a", gatewayRoute = "gateway-a"),
          realtimeTalk = initial,
        )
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
