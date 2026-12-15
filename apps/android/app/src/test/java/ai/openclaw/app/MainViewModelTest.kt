package ai.openclaw.app

import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.chat.SelectedTalkTarget
import ai.openclaw.app.gateway.GatewayRegistryEntry
import ai.openclaw.app.gateway.GatewayRegistryEntryKind
import ai.openclaw.app.i18n.NativeText
import ai.openclaw.app.ui.chat.ChatComposerStateStore
import ai.openclaw.app.ui.chat.PendingAttachment
import android.Manifest
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Looper
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModelStore
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.yield
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowSystemClock
import org.robolectric.util.ReflectionHelpers
import java.time.Duration
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class MainViewModelTest {
  @After
  fun resetNodeServiceStartSuppression() {
    val app = RuntimeEnvironment.getApplication()
    NodeForegroundService.resume(app, startNow = false)
    (app as NodeApp).chatShareDraftQueue.clear()
    val appShadow = shadowOf(app)
    while (appShadow.nextStartedService != null) {
      // Drain queued service intents so each test owns its lifecycle assertions.
    }
  }

  @Test
  fun connectionStateFollowsTheCurrentRuntimeDisplay() {
    val (viewModel, prefs) = createViewModel()
    val app = RuntimeEnvironment.getApplication() as NodeApp
    val models = ViewModelStore().apply { put("connection", viewModel) }
    val runtimes = mutableListOf<NodeRuntime>()
    try {
      assertFalse(viewModel.isConnected.value)
      val runtimeRef = ReflectionHelpers.getField<MutableStateFlow<NodeRuntime?>>(viewModel, "runtimeRef")
      val first = NodeRuntime(app, prefs, initialForeground = false, initialReconnectSuppressed = true).also(runtimes::add)
      val firstDisplay = ReflectionHelpers.getField<MutableStateFlow<GatewayConnectionDisplay>>(first, "_gatewayConnectionDisplay")
      runtimeRef.value = first
      assertTrue(waitUntil { viewModel.runtimeInitialized.value })

      firstDisplay.value = firstDisplay.value.copy(isConnected = true)
      assertTrue(waitUntil { viewModel.isConnected.value })
      firstDisplay.value = firstDisplay.value.copy(isConnected = false)
      assertTrue(waitUntil { !viewModel.isConnected.value })

      val second = NodeRuntime(app, prefs, initialForeground = false, initialReconnectSuppressed = true).also(runtimes::add)
      val secondDisplay = ReflectionHelpers.getField<MutableStateFlow<GatewayConnectionDisplay>>(second, "_gatewayConnectionDisplay")
      secondDisplay.value = secondDisplay.value.copy(isConnected = true)
      runtimeRef.value = second
      assertTrue(waitUntil { viewModel.isConnected.value })

      firstDisplay.value = firstDisplay.value.copy(isConnected = true)
      shadowOf(Looper.getMainLooper()).idle()
      firstDisplay.value = firstDisplay.value.copy(isConnected = false)
      shadowOf(Looper.getMainLooper()).idle()
      assertTrue(viewModel.isConnected.value)
      secondDisplay.value = secondDisplay.value.copy(isConnected = false)
      assertTrue(waitUntil { !viewModel.isConnected.value })
    } finally {
      models.clear()
      runtimes.forEach(::closeNodeRuntimeTestFixture)
    }
  }

  @Test
  fun foregroundStartupRequiresForegroundAndCompletedOnboarding() {
    assertFalse(
      shouldStartRuntimeOnForeground(
        foreground = false,
        onboardingCompleted = true,
      ),
    )
    assertFalse(
      shouldStartRuntimeOnForeground(
        foreground = true,
        onboardingCompleted = false,
      ),
    )
    assertFalse(
      shouldStartRuntimeOnForeground(
        foreground = false,
        onboardingCompleted = false,
      ),
    )
    assertTrue(
      shouldStartRuntimeOnForeground(
        foreground = true,
        onboardingCompleted = true,
      ),
    )
  }

  @Test
  fun cronEditorDraftMemoryIsBoundedAndClearsOnlyItsOwningJob() {
    val memory = CronEditorDraftMemory()
    val first = draft("First")
    val second = draft("Second")

    memory.set("job-a", first)
    assertEquals(first, memory.get("job-a"))
    assertNull(memory.get("job-b"))

    memory.set("job-b", second)
    assertNull(memory.get("job-a"))
    memory.clear("job-a")
    assertEquals(second, memory.get("job-b"))

    memory.set("job-b", null)
    assertNull(memory.get("job-b"))
  }

  @Test
  fun disconnectStopsStickyNodeServiceWithoutClearingSavedGateways() {
    val (viewModel, prefs) = createViewModel()
    val gateway =
      GatewayRegistryEntry(
        stableId = "manual|gateway.test|18789",
        kind = GatewayRegistryEntryKind.MANUAL,
        name = "gateway.test",
        host = "gateway.test",
        port = 18789,
      )
    prefs.gatewayRegistry.upsert(gateway)
    prefs.setOnboardingCompleted(true)

    viewModel.disconnect()

    assertNodeServiceStopRequested()
    assertEquals(listOf(gateway), prefs.gatewayRegistry.entries.value)

    viewModel.resumeNodeServiceForConnection()

    assertNodeServiceResumeRequested()
  }

  @Test
  fun returnToGatewaySetupStopsStickyNodeServiceWithoutClearingSavedGateways() {
    val (viewModel, prefs) = createViewModel()
    val gateway =
      GatewayRegistryEntry(
        stableId = "manual|gateway.test|18789",
        kind = GatewayRegistryEntryKind.MANUAL,
        name = "gateway.test",
        host = "gateway.test",
        port = 18789,
      )
    prefs.gatewayRegistry.upsert(gateway)

    viewModel.openGatewayAddition()
    viewModel.returnToGatewaySetup()

    assertEquals(null, viewModel.gatewayAdditionRequest.value)
    assertNodeServiceStopRequested()
    assertEquals(listOf(gateway), prefs.gatewayRegistry.entries.value)
  }

  @Test
  fun assistantGestureOnlyOpensChatUnlessTalkStartIsEnabled() {
    val (viewModel, prefs) = createViewModel(assistantStartsTalk = false)
    viewModel.setForeground(true)
    prefs.setOnboardingCompleted(true)
    viewModel.handleAssistantLaunch(requireNotNull(parseAssistantLaunchIntent(assistantGestureIntent())))
    assertEquals(HomeDestination.Chat, viewModel.requestedHomeDestination.value)
    assertNull(viewModel.pendingAssistantTalkStart.value)
    assertNull(viewModel.pendingTalkSetupMessage.value)
    viewModel.setAssistantStartsTalk(true)
    viewModel.handleAssistantLaunch(requireNotNull(parseAssistantLaunchIntent(assistantGestureIntent())))
    assertNotNull(viewModel.pendingAssistantTalkStart.value)
  }

  @Test
  fun exportedAssistantActionsOnlyOpenChatEvenWhenTalkStartIsEnabled() {
    val (viewModel, prefs) = createViewModel(assistantStartsTalk = true)
    viewModel.setForeground(true)
    prefs.setOnboardingCompleted(true)
    for (action in listOf(Intent.ACTION_ASSIST, Intent.ACTION_VOICE_COMMAND)) {
      for (locked in listOf(false, true)) {
        viewModel.handleAssistantLaunch(requireNotNull(parseAssistantLaunchIntent(Intent(action))), launchedWhileLocked = locked)
        assertEquals(HomeDestination.Chat, viewModel.requestedHomeDestination.value)
        assertNull(viewModel.pendingAssistantTalkStart.value)
        assertNull(viewModel.pendingTalkSetupMessage.value)
      }
    }
  }

  @Test
  fun exportedAssistantActionCancelsAPendingGestureTalkStart() {
    val (viewModel, prefs) = createViewModel(assistantStartsTalk = true)
    viewModel.setForeground(true)
    prefs.setOnboardingCompleted(true)
    viewModel.handleAssistantLaunch(requireNotNull(parseAssistantLaunchIntent(assistantGestureIntent())))
    val pending = requireNotNull(viewModel.pendingAssistantTalkStart.value)
    viewModel.handleAssistantLaunch(requireNotNull(parseAssistantLaunchIntent(Intent(Intent.ACTION_ASSIST))))
    assertNull(viewModel.pendingAssistantTalkStart.value)
    assertFalse(viewModel.consumeAssistantTalkStart(pending))
  }

  @Test
  fun turningAssistantTalkOffDropsPendingStart() {
    val (viewModel, prefs) = createViewModel()
    viewModel.setForeground(true)
    prefs.setOnboardingCompleted(true)
    val launch = requireNotNull(parseAssistantLaunchIntent(assistantGestureIntent()))

    viewModel.handleAssistantLaunch(launch)
    val waiting = requireNotNull(viewModel.pendingAssistantTalkStart.value)
    viewModel.setAssistantStartsTalk(true)
    assertEquals(waiting, viewModel.pendingAssistantTalkStart.value)
    viewModel.setAssistantStartsTalk(false)
    assertNull(viewModel.pendingAssistantTalkStart.value)
    assertFalse(viewModel.consumeAssistantTalkStart(waiting))

    viewModel.setAssistantStartsTalk(true)
    viewModel.handleAssistantLaunch(launch)
    val prompting = requireNotNull(viewModel.pendingAssistantTalkStart.value)
    assertTrue(viewModel.consumeAssistantTalkStart(prompting))
    assertTrue(viewModel.beginTalkPermissionRequest(prompting, talkTarget))
    viewModel.setAssistantStartsTalk(false)
    assertEquals(MainViewModel.AssistantTalkStartRefusal.Superseded, viewModel.assistantTalkStartRefusal(requireNotNull(requireNotNull(viewModel.takeTalkPermissionRequest()).assistantRequest)))
  }

  @Test
  fun systemAssistantTalkRequestReplacesPendingAndIsConsumedOnce() {
    val (viewModel, _) = createViewModel()
    val request = requireNotNull(parseAssistantLaunchIntent(assistantGestureIntent()))
    viewModel.handleAssistantLaunch(request)
    val pending = requireNotNull(viewModel.pendingAssistantTalkStart.value)
    assertEquals(HomeDestination.Chat, viewModel.requestedHomeDestination.value)
    viewModel.handleAssistantLaunch(request)
    val latest = requireNotNull(viewModel.pendingAssistantTalkStart.value)
    assertFalse(viewModel.consumeAssistantTalkStart(pending))
    assertTrue(viewModel.consumeAssistantTalkStart(latest))
    assertFalse(viewModel.consumeAssistantTalkStart(latest))
    assertFalse(viewModel.consumeAssistantTalkStart(pending))
    assertNull(viewModel.pendingAssistantTalkStart.value)
    viewModel.handleAssistantLaunch(request)
    assertFalse(viewModel.consumeAssistantTalkStart(pending))
    assertNotNull(viewModel.pendingAssistantTalkStart.value)
  }

  @Test
  fun repeatedGestureSupersedesTheFirstWithoutChangingTheDraftOrStartingTwice() {
    val (viewModel, _) = createViewModel()
    viewModel.handleAssistantLaunch(requireNotNull(parseAssistantLaunchIntent(Intent(actionAskOpenClaw).putExtra(extraAssistantPrompt, "existing draft"))))
    val draft = viewModel.chatDraft.value
    viewModel.handleAssistantLaunch(requireNotNull(parseAssistantLaunchIntent(assistantGestureIntent())))
    val previous = requireNotNull(viewModel.pendingAssistantTalkStart.value)
    viewModel.handleAssistantLaunch(requireNotNull(parseAssistantLaunchIntent(assistantGestureIntent())))
    val repeated = requireNotNull(viewModel.pendingAssistantTalkStart.value)
    assertEquals(HomeDestination.Chat, viewModel.requestedHomeDestination.value)
    assertEquals(draft, viewModel.chatDraft.value)
    assertFalse(viewModel.consumeAssistantTalkStart(previous))
    assertTrue(viewModel.consumeAssistantTalkStart(repeated))
    assertFalse(viewModel.consumeAssistantTalkStart(repeated))
    assertFalse(viewModel.runtimeInitialized.value)
  }

  @Test
  fun freshAssistantInvocationRenewsPendingAndPermissionAdmissionWindow() {
    val (viewModel, prefs) = createViewModel()
    viewModel.setForeground(true)
    prefs.setOnboardingCompleted(true)
    val invocation = requireNotNull(parseAssistantLaunchIntent(assistantGestureIntent()))
    viewModel.handleAssistantLaunch(invocation)
    val original = requireNotNull(viewModel.pendingAssistantTalkStart.value)
    assertTrue(viewModel.beginTalkPermissionRequest(original, talkTarget))
    ShadowSystemClock.advanceBy(Duration.ofSeconds(14))
    viewModel.handleAssistantLaunch(invocation)
    val latest = requireNotNull(viewModel.pendingAssistantTalkStart.value)
    assertEquals(original.deadline + 14_000, latest.deadline)
    ShadowSystemClock.advanceBy(Duration.ofSeconds(2))
    assertEquals(MainViewModel.AssistantTalkStartRefusal.Expired, viewModel.assistantTalkStartRefusal(original))
    assertNull(viewModel.assistantTalkStartRefusal(latest))
    assertFalse(viewModel.consumeAssistantTalkStart(original))
    val taken = requireNotNull(viewModel.takeTalkPermissionRequest())
    val permitted = requireNotNull(taken.assistantRequest)
    assertEquals(talkTarget, taken.target)
    assertEquals(latest.epoch, permitted.epoch)
    assertEquals(latest.deadline + 2_000, permitted.deadline)
    assertNull(viewModel.takeTalkPermissionRequest())
    assertTrue(viewModel.consumeAssistantTalkStart(latest))
    assertFalse(viewModel.consumeAssistantTalkStart(latest))
  }

  @Test
  fun expiredRestoredGestureCannotReceiveANewStartWindow() {
    val (viewModel, prefs) = createViewModel()
    prefs.setOnboardingCompleted(true)
    viewModel.handleAssistantLaunch(
      requireNotNull(parseAssistantLaunchIntent(assistantGestureIntent())),
      talkStartWindowMillis = remainingAssistantTalkStartWindow(20_000L, nowMillis = 620_000L),
    )
    assertNull(viewModel.pendingAssistantTalkStart.value)
    assertEquals(
      "The assistant request expired before Talk could start. Invoke the assistant again to start Talk.",
      (viewModel.pendingTalkSetupMessage.value as NativeText.Resource).source,
    )
    assertFalse(viewModel.runtimeInitialized.value)
  }

  @Test
  fun incompleteSetupConsumesVoiceRequestWithoutReplayingAfterSetup() =
    runBlocking {
      val (viewModel, prefs) = createViewModel()
      viewModel.handleAssistantLaunch(requireNotNull(parseAssistantLaunchIntent(assistantGestureIntent())))
      val pending = requireNotNull(viewModel.pendingAssistantTalkStart.value)
      assertEquals(MainViewModel.AssistantTalkStartRefusal.SetupIncomplete, viewModel.awaitAssistantTalkRefusal(pending))
      assertTrue(viewModel.consumeAssistantTalkStart(pending))
      prefs.setOnboardingCompleted(true)
      assertNull(viewModel.pendingAssistantTalkStart.value)
      assertFalse(viewModel.consumeAssistantTalkStart(pending))
    }

  @Test
  fun connectedDisplayWithNodeProblemAdmitsAndStartsTalk() =
    runBlocking {
      val (viewModel, prefs) = createViewModel()
      prefs.setOnboardingCompleted(true)
      shadowOf(RuntimeEnvironment.getApplication()).grantPermissions(Manifest.permission.RECORD_AUDIO)
      withFixtureRuntime(viewModel, prefs) { display ->
        display.value =
          GatewayConnectionDisplay(
            isConnected = true,
            statusText = "Connected (node offline)",
            problem = GatewayConnectionProblem(null, "Node offline", null, null, null, pauseReconnect = false, retryable = true),
          )
        viewModel.handleAssistantLaunch(requireNotNull(parseAssistantLaunchIntent(assistantGestureIntent())))
        assertNull(viewModel.awaitAssistantTalkRefusal(requireNotNull(viewModel.pendingAssistantTalkStart.value)))
        viewModel.ensureTalkStarted()
        assertNull(viewModel.pendingTalkSetupMessage.value)
        assertEquals(VoiceCaptureMode.TalkMode, requireNotNull((RuntimeEnvironment.getApplication() as NodeApp).peekRuntime()).voiceCaptureMode.value)
      }
    }

  @Test
  fun assistantTalkWaitsThroughRetainedRetryableProblemUntilConnected() =
    runBlocking {
      val (viewModel, prefs) = createViewModel()
      prefs.setOnboardingCompleted(true)
      withFixtureRuntime(viewModel, prefs) { display ->
        display.value =
          GatewayConnectionDisplay(
            isConnected = false,
            statusText = "Reconnecting…",
            problem = GatewayConnectionProblem("NETWORK_UNREACHABLE", "Could not reach the Gateway.", "unreachable", null, null, pauseReconnect = false, retryable = true),
          )
        viewModel.handleAssistantLaunch(requireNotNull(parseAssistantLaunchIntent(assistantGestureIntent())))
        val admission = async { viewModel.awaitAssistantTalkRefusal(requireNotNull(viewModel.pendingAssistantTalkStart.value)) }
        yield()
        assertFalse(admission.isCompleted)
        display.value = GatewayConnectionDisplay(isConnected = true, statusText = "Connected", problem = null)
        assertNull(admission.await())
      }
    }

  @Test
  fun assistantTalkWaitsThroughStoredDeviceTokenRetryUntilConnected() =
    runBlocking {
      val (viewModel, prefs) = createViewModel()
      prefs.setOnboardingCompleted(true)
      withFixtureRuntime(viewModel, prefs) { display ->
        display.value =
          GatewayConnectionDisplay(
            isConnected = false,
            statusText = "Token mismatch",
            problem = GatewayConnectionProblem("AUTH_TOKEN_MISMATCH", "Token mismatch", null, null, "retry_with_device_token", pauseReconnect = false, retryable = false),
          )
        viewModel.handleAssistantLaunch(requireNotNull(parseAssistantLaunchIntent(assistantGestureIntent())))
        val admission = async { viewModel.awaitAssistantTalkRefusal(requireNotNull(viewModel.pendingAssistantTalkStart.value)) }
        yield()
        assertFalse(admission.isCompleted)
        display.value = GatewayConnectionDisplay(isConnected = true, statusText = "Connected", problem = null)
        assertNull(admission.await())
      }
    }

  @Test
  fun assistantTalkStopsWaitingOnProblemThatPausesReconnect() =
    runBlocking {
      val (viewModel, prefs) = createViewModel()
      prefs.setOnboardingCompleted(true)
      withFixtureRuntime(viewModel, prefs) { display ->
        display.value =
          GatewayConnectionDisplay(
            isConnected = false,
            statusText = "Offline",
            problem = GatewayConnectionProblem("AUTH_TOKEN_MISMATCH", "Token mismatch", null, null, null, pauseReconnect = true, retryable = false),
          )
        viewModel.handleAssistantLaunch(requireNotNull(parseAssistantLaunchIntent(assistantGestureIntent())))
        assertEquals(MainViewModel.AssistantTalkStartRefusal.GatewayUnavailable, viewModel.awaitAssistantTalkRefusal(requireNotNull(viewModel.pendingAssistantTalkStart.value)))
      }
    }

  @Test
  fun talkTapWhileGatewayDisconnectedShowsMessageWithoutStartingTalk() =
    runBlocking {
      val (viewModel, prefs) = createViewModel()
      withFixtureRuntime(viewModel, prefs) { display ->
        display.value = GatewayConnectionDisplay(isConnected = false, statusText = "Offline", problem = null)
        viewModel.ensureTalkStarted()
        assertNotNull(viewModel.pendingTalkSetupMessage.value)
        assertEquals(VoiceCaptureMode.Off, viewModel.voiceCaptureMode.value)
      }
    }

  @Test
  fun everyVisibleAssistantRefusalNamesTheWayBack() {
    val messages = MainViewModel.AssistantTalkStartRefusal.entries.mapNotNull { it.message }
    assertEquals(4, messages.size)
    messages.forEach { message ->
      assertTrue((message as NativeText.Resource).source.contains("nvoke the assistant again"))
    }
  }

  @Test
  fun laterAssistantTalkStartClosesTheEarlierGatewayRefusal() =
    runBlocking {
      val (viewModel, prefs) = createViewModel()
      prefs.setOnboardingCompleted(true)
      shadowOf(RuntimeEnvironment.getApplication()).grantPermissions(Manifest.permission.RECORD_AUDIO)
      withFixtureRuntime(viewModel, prefs) { display ->
        display.value = GatewayConnectionDisplay(isConnected = false, statusText = "Offline", problem = null)
        viewModel.handleAssistantLaunch(requireNotNull(parseAssistantLaunchIntent(assistantGestureIntent())), talkStartWindowMillis = 1)
        val offline = requireNotNull(viewModel.pendingAssistantTalkStart.value)
        val refusal = requireNotNull(viewModel.awaitAssistantTalkRefusal(offline))
        assertEquals(MainViewModel.AssistantTalkStartRefusal.GatewayUnavailable, refusal)
        assertTrue(viewModel.consumeAssistantTalkStart(offline))
        viewModel.showAssistantTalkStartRefusal(refusal)
        assertEquals(MainViewModel.AssistantTalkStartRefusal.GatewayUnavailable.message, viewModel.pendingTalkSetupMessage.value)

        display.value = GatewayConnectionDisplay(isConnected = true, statusText = "Connected", problem = null)
        viewModel.handleAssistantLaunch(requireNotNull(parseAssistantLaunchIntent(assistantGestureIntent())))
        val online = requireNotNull(viewModel.pendingAssistantTalkStart.value)
        assertNull(viewModel.awaitAssistantTalkRefusal(online))
        assertTrue(viewModel.consumeAssistantTalkStart(online))
        viewModel.ensureTalkStarted()
        assertEquals(VoiceCaptureMode.TalkMode, requireNotNull((RuntimeEnvironment.getApplication() as NodeApp).peekRuntime()).voiceCaptureMode.value)
        assertNull(viewModel.pendingTalkSetupMessage.value)
      }
    }

  @Test
  fun expiredVoiceRequestDoesNotInitializeRuntime() =
    runBlocking {
      val (viewModel, prefs) = createViewModel()
      prefs.setOnboardingCompleted(true)
      assertEquals(MainViewModel.AssistantTalkStartRefusal.Expired, viewModel.awaitAssistantTalkRefusal(MainViewModel.AssistantTalkStartRequest(deadline = 0)))
      assertFalse(viewModel.runtimeInitialized.value)
    }

  @Test
  fun promptActionSupersedesPendingTalkAndRetainsComposerBehavior() {
    val (viewModel, _) = createViewModel()
    viewModel.handleAssistantLaunch(requireNotNull(parseAssistantLaunchIntent(assistantGestureIntent())))
    val pending = requireNotNull(viewModel.pendingAssistantTalkStart.value)
    viewModel.handleAssistantLaunch(requireNotNull(parseAssistantLaunchIntent(Intent(actionAskOpenClaw).putExtra(extraAssistantPrompt, "hello"))))
    assertFalse(viewModel.consumeAssistantTalkStart(pending))
    assertEquals("hello", viewModel.chatDraft.value?.text)
    assertNull(viewModel.pendingAssistantAutoSend.value)
  }

  @Test
  fun permissionReturnCannotReviveBackgroundedAssistantStart() {
    val (viewModel, prefs) = createViewModel()
    viewModel.setForeground(true)
    prefs.setOnboardingCompleted(true)
    viewModel.handleAssistantLaunch(requireNotNull(parseAssistantLaunchIntent(assistantGestureIntent())))
    val request = requireNotNull(viewModel.pendingAssistantTalkStart.value)
    assertTrue(viewModel.consumeAssistantTalkStart(request))
    assertTrue(viewModel.beginTalkPermissionRequest(request, talkTarget))
    assertNull(viewModel.assistantTalkStartRefusal(request))
    viewModel.setForeground(false)
    assertEquals(MainViewModel.AssistantTalkStartRefusal.Superseded, viewModel.assistantTalkStartRefusal(requireNotNull(requireNotNull(viewModel.takeTalkPermissionRequest()).assistantRequest)))
    assertNull(MainViewModel.AssistantTalkStartRefusal.Superseded.message)
    assertNull(viewModel.takeTalkPermissionRequest())
  }

  @Test
  fun talkPermissionOwnerCoalescesAndIsConsumedOnce() {
    val (viewModel, prefs) = createViewModel()
    viewModel.setForeground(true)
    prefs.setOnboardingCompleted(true)
    val expired = MainViewModel.AssistantTalkStartRequest(deadline = 0)
    assertTrue(viewModel.beginTalkPermissionRequest(expired, talkTarget))
    assertFalse(viewModel.beginTalkPermissionRequest(expired, talkTarget))
    assertEquals(MainViewModel.AssistantTalkStartRefusal.Expired, viewModel.assistantTalkStartRefusal(expired))
    assertEquals(MainViewModel.AssistantTalkStartRefusal.Expired, viewModel.assistantTalkStartRefusal(requireNotNull(requireNotNull(viewModel.takeTalkPermissionRequest()).assistantRequest)))
    assertNull(viewModel.takeTalkPermissionRequest())
    assertNull(createViewModel().first.takeTalkPermissionRequest())
  }

  @Test
  fun openMicrophonePromptKeepsTheConversationItWasRequestedFor() {
    val (viewModel, _) = createViewModel()
    assertTrue(viewModel.beginTalkPermissionRequest(null, talkTarget))
    assertFalse(viewModel.beginTalkPermissionRequest(null, SelectedTalkTarget(null, "agent:writer:main", "main")))
    assertEquals(talkTarget, requireNotNull(viewModel.takeTalkPermissionRequest()).target)
  }

  @Test
  fun microphonePromptTimeDoesNotConsumeTheAssistantStartWindow() {
    val (viewModel, prefs) = createViewModel()
    viewModel.setForeground(true)
    prefs.setOnboardingCompleted(true)
    viewModel.handleAssistantLaunch(requireNotNull(parseAssistantLaunchIntent(assistantGestureIntent())))
    val request = requireNotNull(viewModel.pendingAssistantTalkStart.value)
    assertTrue(viewModel.consumeAssistantTalkStart(request))
    ShadowSystemClock.advanceBy(Duration.ofSeconds(10))
    assertTrue(viewModel.beginTalkPermissionRequest(request, talkTarget))
    ShadowSystemClock.advanceBy(Duration.ofSeconds(30))
    assertEquals(MainViewModel.AssistantTalkStartRefusal.Expired, viewModel.assistantTalkStartRefusal(request))
    assertNull(viewModel.assistantTalkStartRefusal(requireNotNull(requireNotNull(viewModel.takeTalkPermissionRequest()).assistantRequest)))
  }

  @Test
  fun incompleteSetupRefusalExplainsSetupInsteadOfGateway() {
    val (viewModel, _) = createViewModel()
    viewModel.setForeground(true)
    viewModel.handleAssistantLaunch(requireNotNull(parseAssistantLaunchIntent(assistantGestureIntent())))
    val refusal = viewModel.assistantTalkStartRefusal(requireNotNull(viewModel.pendingAssistantTalkStart.value))
    assertEquals(MainViewModel.AssistantTalkStartRefusal.SetupIncomplete, refusal)
    viewModel.showAssistantTalkStartRefusal(requireNotNull(refusal))
    assertEquals("Finish setup, then invoke the assistant again to start Talk.", (viewModel.pendingTalkSetupMessage.value as NativeText.Resource).source)
  }

  @Test
  fun lockScreenInvocationExplainsTheRefusalAfterUnlockWithoutQueueingTalk() {
    for (remainingWindow in listOf(assistantTalkStartWindowMillis, 0L)) {
      val (viewModel, prefs) = createViewModel()
      prefs.setOnboardingCompleted(true)
      viewModel.handleAssistantLaunch(
        requireNotNull(parseAssistantLaunchIntent(assistantGestureIntent())),
        talkStartWindowMillis = remainingWindow,
        launchedWhileLocked = true,
      )
      assertEquals(HomeDestination.Chat, viewModel.requestedHomeDestination.value)
      assertNull(viewModel.pendingAssistantTalkStart.value)
      assertEquals(MainViewModel.AssistantTalkStartRefusal.Locked.message, viewModel.pendingTalkSetupMessage.value)
      viewModel.setForeground(true)
      assertNull(viewModel.pendingAssistantTalkStart.value)
      assertEquals(MainViewModel.AssistantTalkStartRefusal.Locked.message, viewModel.pendingTalkSetupMessage.value)
    }
  }

  @Test
  fun lockScreenInvocationKeepsSetupAndSettingPrecedence() {
    val (setupViewModel, _) = createViewModel()
    setupViewModel.handleAssistantLaunch(requireNotNull(parseAssistantLaunchIntent(assistantGestureIntent())), launchedWhileLocked = true)
    assertNull(setupViewModel.pendingAssistantTalkStart.value)
    assertEquals(MainViewModel.AssistantTalkStartRefusal.SetupIncomplete.message, setupViewModel.pendingTalkSetupMessage.value)

    val (chatOnlyViewModel, prefs) = createViewModel(assistantStartsTalk = false)
    prefs.setOnboardingCompleted(true)
    chatOnlyViewModel.handleAssistantLaunch(requireNotNull(parseAssistantLaunchIntent(assistantGestureIntent())), launchedWhileLocked = true)
    assertEquals(HomeDestination.Chat, chatOnlyViewModel.requestedHomeDestination.value)
    assertNull(chatOnlyViewModel.pendingAssistantTalkStart.value)
    assertNull(chatOnlyViewModel.pendingTalkSetupMessage.value)
  }

  @Test
  fun lockedDeviceRefusesAssistantTalkUntilUnlocked() {
    var locked = true
    val (viewModel, prefs) = createViewModel(isKeyguardLocked = { locked })
    viewModel.setForeground(true)
    prefs.setOnboardingCompleted(true)
    viewModel.handleAssistantLaunch(requireNotNull(parseAssistantLaunchIntent(assistantGestureIntent())))
    val request = requireNotNull(viewModel.pendingAssistantTalkStart.value)
    assertEquals(MainViewModel.AssistantTalkStartRefusal.Locked, viewModel.assistantTalkStartRefusal(request))
    locked = false
    assertNull(viewModel.assistantTalkStartRefusal(request))
  }

  @Test
  fun promptLaunchCancelsAssistantPermissionOwner() {
    val (viewModel, prefs) = createViewModel()
    viewModel.setForeground(true)
    prefs.setOnboardingCompleted(true)
    viewModel.handleAssistantLaunch(requireNotNull(parseAssistantLaunchIntent(assistantGestureIntent())))
    val request = requireNotNull(viewModel.pendingAssistantTalkStart.value)
    viewModel.consumeAssistantTalkStart(request)
    viewModel.beginTalkPermissionRequest(request, talkTarget)
    viewModel.handleAssistantLaunch(requireNotNull(parseAssistantLaunchIntent(Intent(actionAskOpenClaw).putExtra(extraAssistantPrompt, "hello"))))
    assertEquals(MainViewModel.AssistantTalkStartRefusal.Superseded, viewModel.assistantTalkStartRefusal(requireNotNull(requireNotNull(viewModel.takeTalkPermissionRequest()).assistantRequest)))
  }

  @Test
  fun foregroundExitDiscardsPendingTalk() {
    val (viewModel, _) = createViewModel()
    viewModel.setForeground(true)
    viewModel.handleAssistantLaunch(requireNotNull(parseAssistantLaunchIntent(assistantGestureIntent())))
    viewModel.setForeground(false)
    assertNull(viewModel.pendingAssistantTalkStart.value)
  }

  @Test
  fun assistantLaunchDraftCapturesItsProvisionalComposerOwner() {
    val (viewModel, _) = createViewModel()

    viewModel.handleAssistantLaunch(
      AssistantLaunchRequest(
        source = "app_action",
        prompt = "captured prompt",
        autoSend = false,
      ),
    )

    val draft = requireNotNull(viewModel.chatDraft.value)
    val captured = requireNotNull(draft.owner)
    assertEquals("captured prompt", draft.text)
    assertNull(
      claimChatDraftForOwner(
        draft = draft,
        owner = captured.copy(gatewayStableId = "another-gateway", agentId = "another-agent"),
        mainSessionKey = "agent:another-agent:main",
      ),
    )
  }

  @Test
  fun assistantAutoSendCapturesAndMigratesItsProvisionalComposerOwner() {
    val (viewModel, _) = createViewModel()

    viewModel.handleAssistantLaunch(
      AssistantLaunchRequest(
        source = "app_action",
        prompt = "send to the captured chat",
        autoSend = true,
      ),
    )

    val pending = requireNotNull(viewModel.pendingAssistantAutoSend.value)
    val resolvedOwner =
      pending.owner.copy(
        agentId = "work",
        sessionKey = "agent:work:device",
        routingVerified = true,
      )
    viewModel.resolveChatComposerOwnerAliases(to = resolvedOwner, mainSessionKey = resolvedOwner.sessionKey)

    assertEquals("send to the captured chat", viewModel.pendingAssistantAutoSend.value?.prompt)
    assertEquals(resolvedOwner, viewModel.pendingAssistantAutoSend.value?.owner)
  }

  @Test
  fun mediaAuthorizationMigratesWithItsProvisionalComposerOwner() {
    val (viewModel, _) = createViewModel()
    val provisional = ChatComposerOwner("gateway", "main", "main", routingVerified = false)
    val resolved = ChatComposerOwner("gateway", "work", "agent:work:device")
    val authorizationId = requireNotNull(viewModel.chatComposerState.beginMediaAcquisition(provisional))

    viewModel.resolveChatComposerOwnerAliases(to = resolved, mainSessionKey = resolved.sessionKey)

    assertEquals(
      0,
      viewModel.chatComposerState.addAuthorizedAttachments(
        owner = resolved,
        mediaAuthorizationId = authorizationId,
        candidates = listOf(PendingAttachment("migrated", "photo.jpg", "image/jpeg", "YQ==")),
      ),
    )
    assertEquals(
      1,
      viewModel.chatComposerState.attachments.value[resolved]
        ?.size,
    )
  }

  @Test
  fun completedAssistantAutoSendClearsItsMigratedOperationButNotAReplacement() {
    val original =
      PendingAssistantAutoSend(
        prompt = "send once",
        owner = ChatComposerOwner("gateway", "main", "main"),
      )
    val migrated = original.copy(owner = original.owner.copy(sessionKey = "agent:main:device"))
    val replacement = PendingAssistantAutoSend(prompt = original.prompt, owner = migrated.owner)

    assertNull(clearCompletedAssistantAutoSend(migrated, original.id))
    assertEquals(replacement, clearCompletedAssistantAutoSend(replacement, original.id))
  }

  @Test
  fun refusedAssistantPromptBecomesEditableWithoutOverwritingNewerText() {
    assertEquals("send once", retainRefusedAssistantPrompt("send once", ""))
    assertEquals("send once\n\nnewer edit", retainRefusedAssistantPrompt("send once", "newer edit"))
    assertEquals("send once", retainRefusedAssistantPrompt("send once", "send once"))
  }

  @Test
  fun assistantAutoSendSharesTheManualComposerAdmissionGate() {
    val owner = ChatComposerOwner("gateway", "main", "agent:main:device")
    val state = ChatComposerStateStore()

    val sendId = requireNotNull(state.tryBeginTrackedSend(owner))
    assertNull(state.tryBeginTrackedSend(owner))
    state.finishTrackedSend(sendId)
    assertNotNull(state.tryBeginTrackedSend(owner))
  }

  @Test
  fun warmShareIntentsQueueOnceInArrivalOrderWithCapturedOwner() {
    val (viewModel, _) = createViewModel(resolveShareMimeType = { "application/pdf" })
    val firstUri = Uri.parse("content://share/first")
    val secondUri = Uri.parse("content://share/second")
    val owner = viewModel.captureChatShareOwner()

    assertTrue(viewModel.handleShareLaunchIntent(shareIntent(firstUri, "first")))
    assertTrue(viewModel.handleShareLaunchIntent(shareIntent(secondUri, "second")))

    assertTrue(waitUntil { viewModel.chatShareDrafts.value.size == 2 })
    val drafts = viewModel.chatShareDrafts.value
    assertEquals(listOf("first", "second"), drafts.map(ChatShareDraft::text))
    assertEquals(listOf(firstUri, secondUri), drafts.map { draft -> draft.attachments.single().uri })
    assertTrue(drafts.all { draft -> viewModel.chatShareDraftTargetsOwner(draft.id, owner, owner.sessionKey) })
  }

  @Test
  fun blockedShareReportsRetainedOverflowAndReleasesItsSlot() {
    val resolverEntered = CountDownLatch(1)
    val releaseResolver = CountDownLatch(1)
    val blockedUri = Uri.parse("content://share/blocked")
    val nextUri = Uri.parse("content://share/next")
    val (viewModel, _) =
      createViewModel(
        resolveShareMimeType = { uri ->
          if (uri == blockedUri) {
            resolverEntered.countDown()
            check(releaseResolver.await(5, TimeUnit.SECONDS))
          }
          "application/pdf"
        },
        shareLaunchCapacity = 1,
      )

    assertTrue(viewModel.handleShareLaunchIntent(shareIntent(blockedUri, "blocked")))
    assertTrue(resolverEntered.await(5, TimeUnit.SECONDS))
    assertFalse(viewModel.handleShareLaunchIntent(shareIntent(nextUri, "overflow")))
    assertEquals(1L, viewModel.shareLaunchOverflowRevision.value)

    releaseResolver.countDown()
    assertTrue(waitUntil { viewModel.chatShareDrafts.value.size == 1 })
    assertEquals(1, viewModel.takeShareLaunchOverflowCount())
    assertEquals(0, viewModel.takeShareLaunchOverflowCount())
    viewModel.reportShareLaunchOverflow(2)
    viewModel.reportShareLaunchOverflow()
    assertEquals(3L, viewModel.shareLaunchOverflowRevision.value)
    assertEquals(3, viewModel.takeShareLaunchOverflowCount())

    (RuntimeEnvironment.getApplication() as NodeApp).chatShareDraftQueue.clear()
    assertTrue(viewModel.handleShareLaunchIntent(shareIntent(nextUri, "next")))
    assertTrue(
      waitUntil {
        viewModel.chatShareDrafts.value
          .singleOrNull()
          ?.text == "next"
      },
    )
  }

  @Test
  fun gatewayAuthResetCleanupPurgesOnlyThatGatewaysComposerState() =
    runBlocking {
      val (viewModel, _) = createViewModel()
      val removed =
        ai.openclaw.app.chat
          .ChatComposerOwner("gateway-a", "main", "main")
      val retained =
        ai.openclaw.app.chat
          .ChatComposerOwner("gateway-b", "main", "main")
      viewModel.chatComposerState.textDrafts[removed] = "private a"
      viewModel.chatComposerState.textDrafts[retained] = "private b"
      val removedAttachment = PendingAttachment("a", "a.txt", "text/plain", "YQ==")
      val retainedAttachment = PendingAttachment("b", "b.txt", "text/plain", "Yg==")
      viewModel.chatComposerState.addAttachments(removed, listOf(removedAttachment))
      viewModel.chatComposerState.addAttachments(retained, listOf(retainedAttachment))

      viewModel.clearChatComposerGateway("gateway-a")

      assertEquals("", viewModel.chatComposerState.textDrafts[removed])
      assertEquals("private b", viewModel.chatComposerState.textDrafts[retained])
      assertEquals(null, viewModel.chatComposerState.attachments.value[removed])
      assertEquals(listOf(retainedAttachment), viewModel.chatComposerState.attachments.value[retained])
    }

  @Test
  fun gatewayAuthResetRejectsMediaCompletionsCapturedByRetiredCredentials() =
    runBlocking {
      val (viewModel, _) = createViewModel()
      val owner = ChatComposerOwner("gateway-a", "main", "main")
      val authorizationId = requireNotNull(viewModel.chatComposerState.beginMediaAcquisition(owner))
      var imageLoaderCalled = false

      viewModel.clearChatComposerGateway("gateway-a")

      assertFalse(viewModel.chatComposerState.isMediaAcquisitionActive(authorizationId))
      assertNull(
        viewModel.chatComposerState.addAuthorizedAttachments(
          owner = owner,
          mediaAuthorizationId = authorizationId,
          candidates = listOf(PendingAttachment("late", "late.txt", "text/plain", "YQ==")),
        ),
      )
      viewModel.importChatComposerAttachments(owner, authorizationId, mainSessionKey = "main", expectedCount = 1) {
        imageLoaderCalled = true
        listOf(PendingAttachment("late-image", "late.jpg", "image/jpeg", "YQ=="))
      }
      assertFalse(imageLoaderCalled)
      assertNull(viewModel.chatComposerState.attachments.value[owner])
    }

  @Test
  fun deletedSessionCleanupPurgesItsMainAliasesWithoutTouchingSiblingOwners() =
    runBlocking {
      val (viewModel, _) = createViewModel()
      val alias =
        ai.openclaw.app.chat
          .ChatComposerOwner("gateway-a", "main", "main")
      val canonical =
        ai.openclaw.app.chat
          .ChatComposerOwner("gateway-a", "main", "agent:main:device")
      val provisional =
        ai.openclaw.app.chat
          .ChatComposerOwner("gateway-a", "placeholder", "main", routingVerified = false)
      val sibling =
        ai.openclaw.app.chat
          .ChatComposerOwner("gateway-a", "main", "agent:main:other")
      val otherAgent =
        ai.openclaw.app.chat
          .ChatComposerOwner("gateway-a", "work", "agent:main:device")
      val mediaAuthorizationId = requireNotNull(viewModel.chatComposerState.beginMediaAcquisition(canonical))
      listOf(alias, canonical, provisional, sibling, otherAgent).forEach { owner ->
        viewModel.chatComposerState.textDrafts[owner] = owner.toString()
        viewModel.chatComposerState.addAttachments(
          owner,
          listOf(PendingAttachment(owner.toString(), "draft.txt", "text/plain", "YQ==")),
        )
      }

      viewModel.clearChatComposerSession(
        gatewayStableId = "gateway-a",
        agentId = "main",
        sessionKey = "main",
        mainSessionKey = "agent:main:device",
      )

      assertEquals("", viewModel.chatComposerState.textDrafts[alias])
      assertEquals("", viewModel.chatComposerState.textDrafts[canonical])
      assertEquals("", viewModel.chatComposerState.textDrafts[provisional])
      assertEquals(sibling.toString(), viewModel.chatComposerState.textDrafts[sibling])
      assertEquals(otherAgent.toString(), viewModel.chatComposerState.textDrafts[otherAgent])
      assertEquals(null, viewModel.chatComposerState.attachments.value[alias])
      assertEquals(null, viewModel.chatComposerState.attachments.value[canonical])
      assertEquals(null, viewModel.chatComposerState.attachments.value[provisional])
      assertEquals(
        1,
        viewModel.chatComposerState.attachments.value[sibling]
          ?.size,
      )
      assertEquals(
        1,
        viewModel.chatComposerState.attachments.value[otherAgent]
          ?.size,
      )
      assertFalse(viewModel.chatComposerState.isMediaAcquisitionActive(mediaAuthorizationId))
      assertNull(
        viewModel.chatComposerState.addAuthorizedAttachments(
          owner = canonical,
          mediaAuthorizationId = mediaAuthorizationId,
          candidates = listOf(PendingAttachment("late", "late.txt", "text/plain", "YQ==")),
        ),
      )
    }

  @Test
  fun replyDraftRejectsACallbackCapturedForAnotherChat() {
    val (viewModel, _) = createViewModel()
    viewModel.handleAssistantLaunch(
      AssistantLaunchRequest(
        source = "app_action",
        prompt = "initial",
        autoSend = false,
      ),
    )
    val owner = requireNotNull(viewModel.chatDraft.value?.owner)

    viewModel.setChatReplyDraft("quoted", owner)
    assertEquals("quoted", viewModel.chatDraft.value?.text)

    viewModel.setChatReplyDraft("stale", owner.copy(sessionKey = "agent:main:another"))
    assertEquals("quoted", viewModel.chatDraft.value?.text)
  }

  private fun assertNodeServiceStopRequested() {
    val app = RuntimeEnvironment.getApplication()
    val intent: Intent? = shadowOf(app).nextStoppedService
    assertNotNull(intent)
    assertEquals(NodeForegroundService::class.java.name, intent?.component?.className)
    assertNull(shadowOf(app).nextStartedService)
  }

  private fun assertNodeServiceResumeRequested() {
    val app = RuntimeEnvironment.getApplication()
    val intent: Intent? = shadowOf(app).nextStartedService
    assertNotNull(intent)
    assertEquals(NodeForegroundService::class.java.name, intent?.component?.className)
    assertEquals("ai.openclaw.app.action.RESUME", intent?.action)
  }

  private suspend fun withFixtureRuntime(
    viewModel: MainViewModel,
    prefs: SecurePrefs,
    block: suspend (MutableStateFlow<GatewayConnectionDisplay>) -> Unit,
  ) {
    val app = RuntimeEnvironment.getApplication() as NodeApp
    val previousRuntime = app.peekRuntime()
    val runtime = NodeRuntime(app, prefs, NodeRuntimeMode.ScreenshotFixture)
    val store = ViewModelStore().apply { put("assistant", viewModel) }
    bindNodeRuntimeTestFixture(app, runtime)
    try {
      block(ReflectionHelpers.getField(runtime, "_gatewayConnectionDisplay"))
    } finally {
      store.clear()
      bindNodeRuntimeTestFixture(app, previousRuntime)
      closeNodeRuntimeTestFixture(runtime)
    }
  }

  private val talkTarget = SelectedTalkTarget(gatewayId = null, callKey = "agent:main:main", selectedKey = "main")

  private fun createViewModel(
    resolveShareMimeType: (Uri) -> String? = { null },
    shareLaunchCapacity: Int = MAX_PENDING_CHAT_SHARES,
    isKeyguardLocked: () -> Boolean = { false },
    assistantStartsTalk: Boolean = true,
  ): Pair<MainViewModel, SecurePrefs> {
    val app = RuntimeEnvironment.getApplication() as NodeApp
    val prefs =
      SecurePrefs(
        app,
        securePrefsOverride =
          app.getSharedPreferences(
            "main-view-model-test-${UUID.randomUUID()}",
            Context.MODE_PRIVATE,
          ),
      )
    prefs.setAssistantStartsTalk(assistantStartsTalk)
    return (
      MainViewModel(
        app = app,
        prefs = prefs,
        savedStateHandle = SavedStateHandle(),
        resolveShareMimeType = resolveShareMimeType,
        shareLaunchCapacity = shareLaunchCapacity,
        isKeyguardLocked = isKeyguardLocked,
      ) to
        prefs
    )
  }

  private fun shareIntent(
    uri: Uri,
    text: String,
  ): Intent =
    Intent(Intent.ACTION_SEND)
      .setType("*/*")
      .putExtra(Intent.EXTRA_TEXT, text)
      .putExtra(Intent.EXTRA_STREAM, uri)

  private fun waitUntil(
    timeoutMillis: Long = 2_000,
    predicate: () -> Boolean,
  ): Boolean {
    val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMillis)
    while (System.nanoTime() < deadline) {
      shadowOf(Looper.getMainLooper()).idle()
      if (predicate()) return true
      Thread.sleep(10)
    }
    shadowOf(Looper.getMainLooper()).idle()
    return predicate()
  }

  private fun draft(name: String): CronEditorDraftState {
    val edit =
      GatewayCronJobEdit(
        name = name,
        description = "",
        enabled = true,
        deleteAfterRun = false,
        schedule = GatewayCronScheduleEdit.At("2026-07-10T09:00:00Z"),
        sessionTarget = "isolated",
        wakeMode = "now",
        payload = GatewayCronPayloadEdit.SystemEvent("Wake up"),
      )
    return CronEditorDraftState(
      baseline = edit,
      edit = edit.copy(name = "$name draft"),
    )
  }
}
