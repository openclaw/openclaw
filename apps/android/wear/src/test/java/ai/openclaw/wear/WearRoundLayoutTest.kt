package ai.openclaw.wear

import ai.openclaw.wear.shared.WearRealtimeTalkSnapshot
import android.app.Application
import android.graphics.Bitmap
import android.os.Bundle
import android.os.Looper
import android.provider.Settings
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.click
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToIndex
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.text.TextLayoutResult
import androidx.wear.compose.foundation.LocalReduceMotion
import androidx.wear.compose.material3.AppScaffold
import androidx.wear.compose.material3.TimeSource
import androidx.wear.compose.material3.TimeText
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.android.controller.ActivityController
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.File
import java.time.Duration

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "en-rUS-w192dp-h192dp-round-xhdpi", application = Application::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class WearRoundLayoutTest {
  @get:Rule val compose = createEmptyComposeRule()
  private var controller: ActivityController<ComponentActivity>? = null
  private var snapshot by mutableStateOf<WearConversationSnapshot?>(null)
  private var loading by mutableStateOf(true)
  private var refreshes = 0
  private var backgroundTalk by mutableStateOf(false)
  private var backgroundTalkBlocked = false
  private var notificationsGranted = true
  private var notificationRequests = 0
  private var notificationSettingsOpened = 0
  private var reduceMotion = false
  private var themeMode = WearThemeMode.Dark
  private var previousAnimationScale = 1f
  private val timeSource =
    object : TimeSource {
      @Composable override fun currentTime(): String = "10:09"
    }

  @After fun cleanup() {
    controller?.pause()?.stop()?.destroy()
    RuntimeEnvironment.setFontScale(1f)
    Settings.Global.putFloat(RuntimeEnvironment.getApplication().contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, previousAnimationScale)
  }

  @Test fun compactConnection() = connection()

  @Test
  @Config(qualifiers = "en-rUS-w227dp-h227dp-round-xhdpi")
  fun largeConnection() = connection()

  @Test fun compactControls() = controls()

  @Test
  @Config(qualifiers = "en-rUS-w227dp-h227dp-round-xhdpi")
  fun largeControls() = controls()

  @Test fun compactLargeTextConnection() {
    RuntimeEnvironment.setFontScale(1.3f)
    connection(largeText = true)
  }

  @Test fun compactLargeTextControls() {
    RuntimeEnvironment.setFontScale(1.3f)
    controls()
  }

  @Test
  @Config(qualifiers = "en-rUS-w227dp-h227dp-round-xhdpi")
  fun largeTextConnection() {
    RuntimeEnvironment.setFontScale(1.3f)
    connection(largeText = true)
  }

  @Test
  @Config(qualifiers = "en-rUS-w227dp-h227dp-round-xhdpi")
  fun largeTextControls() {
    RuntimeEnvironment.setFontScale(1.3f)
    controls()
  }

  @Test fun compactReducedMotionControls() {
    reduceMotion = true
    controls()
  }

  @Test
  @Config(qualifiers = "en-rUS-w227dp-h227dp-round-xhdpi")
  fun largeReducedMotionControls() {
    reduceMotion = true
    controls()
  }

  @Test fun compactLightConnection() {
    themeMode = WearThemeMode.Light
    connection()
  }

  @Test
  @Config(qualifiers = "de-rDE-w192dp-h192dp-round-xhdpi")
  fun compactGermanCheckingPhone() {
    show(WearHomePage.Chat)
    compose.onNodeWithText(RuntimeEnvironment.getApplication().getString(R.string.retry)).assertIsDisplayed().assertIsNotEnabled()
    capture("checking-german-initial")
  }

  @Test fun backgroundLiveExplainsMicUseBeforeOptIn() {
    snapshot = WearScreenshotFixture.snapshot
    loading = false
    show(WearHomePage.Controls)
    val list = compose.onNode(hasScrollToIndexAction() and SemanticsMatcher.keyIsDefined(SemanticsProperties.VerticalScrollAxisRange))
    list.performScrollToNode(hasText("Background Live"))
    capture("controls-background-live-off")
    val layouts = mutableListOf<TextLayoutResult>()
    compose
      .onNodeWithText("Keep the mic on with the screen off. Saved for future calls.", useUnmergedTree = true)
      .assertIsDisplayed()
      .performSemanticsAction(SemanticsActions.GetTextLayoutResult) { assertTrue(it(layouts)) }
    assertTrue("The whole explanation must fit", !layouts.single().hasVisualOverflow)
  }

  @Test fun backgroundLiveExplainsReplyPreviewsBeforeAskingForNotifications() = checkNotificationDisclosure("Background Live", expectLive = true)

  @Test fun replyAlertsExplainPreviewsWithoutEnablingBackgroundLive() = checkNotificationDisclosure("Reply alerts", expectLive = false)

  @Test fun notificationSettingsExplainPreviewsBeforeTheFirstGrant() = checkNotificationDisclosure("Open notification settings", expectLive = false, expectSettings = true)

  private fun checkNotificationDisclosure(
    control: String,
    expectLive: Boolean,
    expectSettings: Boolean = false,
  ) {
    snapshot = WearScreenshotFixture.snapshot
    loading = false
    notificationsGranted = false
    show(WearHomePage.Controls)
    val list = compose.onNode(hasScrollToIndexAction() and SemanticsMatcher.keyIsDefined(SemanticsProperties.VerticalScrollAxisRange))
    list.performScrollToNode(hasText(control))
    val button = compose.onNode(hasText(control))
    button.performClick()
    assertEquals("No system prompt before disclosure", 0, notificationRequests)
    assertEquals("No settings before disclosure", 0, notificationSettingsOpened)
    assertEquals("No opt-in before confirmation", false, backgroundTalk)
    compose.onNodeWithText("Live mic indicator and chat previews", substring = true).assertIsDisplayed()
    compose.onNodeWithText("turn off “OpenClaw replies” in notification settings", substring = true).assertExists()
    compose.onNodeWithContentDescription("Dismiss").performClick()
    compose.onNodeWithText("Watch notifications").assertDoesNotExist()
    assertEquals(0, notificationRequests)
    assertEquals(0, notificationSettingsOpened)
    assertEquals(false, backgroundTalk)
    button.performClick()
    compose.onNodeWithContentDescription("Confirm").performClick()
    compose.onNodeWithText("Watch notifications").assertDoesNotExist()
    assertEquals(if (expectSettings) 0 else 1, notificationRequests)
    assertEquals(if (expectSettings) 1 else 0, notificationSettingsOpened)
    assertEquals(expectLive, backgroundTalk)
  }

  @Test fun backgroundLiveNamesMissingNotificationsAndOffersSettings() {
    snapshot = WearScreenshotFixture.snapshot
    loading = false
    backgroundTalk = true
    backgroundTalkBlocked = true
    show(WearHomePage.Controls)
    val list = compose.onNode(hasScrollToIndexAction() and SemanticsMatcher.keyIsDefined(SemanticsProperties.VerticalScrollAxisRange))
    list.performScrollToNode(hasText("Needs notifications"))
    compose.onNodeWithText("Background Live", useUnmergedTree = true).assertIsDisplayed()
    capture("controls-background-live-blocked")
    list.performScrollToNode(hasText("Open notification settings"))
    compose.onNodeWithText("Open notification settings").assertIsDisplayed().performClick()
    assertEquals(1, notificationSettingsOpened)
  }

  @Test fun backgroundLiveWithAVisibleNotificationShowsNoHint() {
    snapshot = WearScreenshotFixture.snapshot
    loading = false
    backgroundTalk = true
    show(WearHomePage.Controls)
    compose.onNode(hasScrollToIndexAction() and SemanticsMatcher.keyIsDefined(SemanticsProperties.VerticalScrollAxisRange)).performScrollToNode(hasText("Background Live"))
    compose.onNodeWithText("Needs notifications", useUnmergedTree = true).assertDoesNotExist()
    compose.onNodeWithText("Open notification settings").assertDoesNotExist()
    compose.onNode(hasScrollToIndexAction() and SemanticsMatcher.keyIsDefined(SemanticsProperties.VerticalScrollAxisRange)).performScrollToNode(hasText("Reply alerts"))
    compose.onNode(hasText("Reply alerts") and hasText("Open Settings")).performClick()
    assertEquals(1, notificationSettingsOpened)
    assertEquals(0, notificationRequests)
    assertTrue(backgroundTalk)
  }

  @Test fun backgroundLiveCanOnlyBeTurnedOffDuringACall() {
    snapshot = WearScreenshotFixture.snapshot.copy(realtimeTalk = WearRealtimeTalkSnapshot(active = true))
    loading = false
    backgroundTalk = true
    show(WearHomePage.Controls, actionBusy = true)
    val list = compose.onNode(hasScrollToIndexAction() and SemanticsMatcher.keyIsDefined(SemanticsProperties.VerticalScrollAxisRange))
    val setting = hasText("Background Live")
    list.performScrollToNode(setting)
    val button = compose.onNode(setting and hasText("On")).assertIsDisplayed()
    val offset =
      button
        .fetchSemanticsNode()
        .boundsInRoot.center.y -
        compose
          .onRoot()
          .fetchSemanticsNode()
          .boundsInRoot.center.y
    list.performSemanticsAction(SemanticsActions.ScrollBy) { it(0f, offset) }
    button.performTouchInput { click() }
    capture("controls-live-withdrawal")
    assertEquals("Tapping Background Live must turn it off", false, backgroundTalk)
    val off = compose.onNode(setting and hasText("Off")).assertIsDisplayed().assertIsNotEnabled()
    off.performTouchInput { click() }
    assertEquals("A second tap must not enable background capture", false, backgroundTalk)
  }

  @Test fun removingSelectedPulseReturnsToChat() {
    snapshot = WearScreenshotFixture.snapshot.copy(agentPulseSupported = true)
    loading = false
    show(WearHomePage.Pulse)
    compose.onNodeWithText("PULSE").assertIsDisplayed()
    capture("pulse-before-removal")

    compose.runOnIdle {
      snapshot = WearScreenshotFixture.snapshot.copy(agentPulseSupported = false)
    }

    assertChatAndCapture("after-pulse-removal")
  }

  @Test fun changingPulseAvailabilityPreservesControls() {
    snapshot = WearScreenshotFixture.snapshot.copy(agentPulseSupported = true)
    loading = false
    show(WearHomePage.Controls)
    compose.onNodeWithText("CONTROLS").assertIsDisplayed()

    compose.runOnIdle { snapshot = WearScreenshotFixture.snapshot }
    compose.onNodeWithText("CONTROLS").assertIsDisplayed()
    capture("controls-without-pulse")

    compose.runOnIdle { snapshot = WearScreenshotFixture.snapshot.copy(agentPulseSupported = true) }
    compose.onNodeWithText("CONTROLS").assertIsDisplayed()
    capture("controls-with-pulse")
  }

  @Test fun reconnectingWithoutPulseReturnsToChat() {
    snapshot = WearScreenshotFixture.snapshot.copy(agentPulseSupported = true)
    loading = false
    show(WearHomePage.Pulse)
    compose.onNodeWithText("PULSE").assertIsDisplayed()

    compose.runOnIdle { snapshot = null }
    compose.onNodeWithText("Retry").assertIsDisplayed()
    compose.runOnIdle { snapshot = WearScreenshotFixture.snapshot }

    assertChatAndCapture("chat-after-reconnect")
  }

  @Test fun restoringWithoutSelectedPulseReturnsToChat() {
    snapshot = WearScreenshotFixture.snapshot.copy(agentPulseSupported = true)
    loading = false
    show(WearHomePage.Pulse)
    compose.onNodeWithText("PULSE").assertIsDisplayed()
    val savedState = Bundle()
    compose.runOnIdle {
      checkNotNull(controller)
        .pause()
        .saveInstanceState(savedState)
        .stop()
        .destroy()
      snapshot = WearScreenshotFixture.snapshot
    }

    show(WearHomePage.Chat, savedState)

    assertChatAndCapture("chat-after-restoration")
  }

  @Test fun repeatedUnidentifiedChatMessagesRemainReadable() {
    val reply = WearChatMessage(id = null, role = "assistant", text = "All set.", timestamp = null)
    snapshot = WearScreenshotFixture.snapshot.copy(messages = listOf(reply))
    loading = false
    show(WearHomePage.Chat)
    compose.onNodeWithText("All set.").assertIsDisplayed()
    capture("chat-before-repeated-message")

    compose.runOnIdle {
      val current = checkNotNull(snapshot)
      snapshot = current.copy(messages = mergeEventMessage(current.messages, reply))
    }

    compose.onNode(hasScrollToIndexAction() and SemanticsMatcher.keyIsDefined(SemanticsProperties.VerticalScrollAxisRange)).performScrollToIndex(3)
    capture("chat-after-repeated-message")
    compose.onAllNodesWithText("All set.").assertCountEquals(2)
  }

  @Test fun chatMessageIdDoesNotCollideWithEndAnchor() {
    snapshot =
      WearScreenshotFixture.snapshot.copy(
        messages = listOf(WearChatMessage(id = "chat-end", role = "assistant", text = "Reply received.", timestamp = 1)),
      )
    loading = false
    show(WearHomePage.Chat)

    compose.onNodeWithText("Reply received.").assertIsDisplayed()
    compose.onNodeWithText("Speak latest reply").assertIsDisplayed()
  }

  private fun assertChatAndCapture(name: String) {
    compose.onNodeWithText("Speak latest reply").assertIsDisplayed()
    compose.onNode(hasScrollToIndexAction() and SemanticsMatcher.keyIsDefined(SemanticsProperties.VerticalScrollAxisRange)).performScrollToIndex(0)
    capture(name)
    compose.onNodeWithText("CHAT").assertIsDisplayed()
  }

  private fun connection(largeText: Boolean = false) {
    show(WearHomePage.Chat)
    if (largeText) {
      compose
        .onNode(hasScrollToIndexAction() and SemanticsMatcher.keyIsDefined(SemanticsProperties.VerticalScrollAxisRange))
        .performScrollToNode(hasText("Checking phone"))
    }
    compose.onNodeWithText("Retry").assertIsDisplayed().assertIsNotEnabled()
    val layouts = mutableListOf<TextLayoutResult>()
    compose
      .onNodeWithText("Checking phone", useUnmergedTree = true)
      .performSemanticsAction(SemanticsActions.GetTextLayoutResult) { assertTrue(it(layouts)) }
    assertTrue(
      "Recovery title must stay readable on the black canvas",
      (
        layouts
          .single()
          .layoutInput.style.color
          .luminance() + 0.05f
      ) / 0.05f >= 4.5f,
    )
    capture("checking-initial")
    compose.runOnIdle { loading = false }
    if (largeText) {
      compose
        .onNode(hasScrollToIndexAction() and SemanticsMatcher.keyIsDefined(SemanticsProperties.VerticalScrollAxisRange))
        .performSemanticsAction(SemanticsActions.ScrollBy) { it(0f, 10000f) }
    }
    compose.onNodeWithText("Retry").assertIsDisplayed().performClick()
    assertEquals(1, refreshes)
    capture("disconnected-initial")
  }

  private fun controls() {
    snapshot = WearScreenshotFixture.snapshot
    loading = false
    show(WearHomePage.Controls)
    capture("controls-initial")
    compose.onNode(hasScrollToIndexAction() and SemanticsMatcher.keyIsDefined(SemanticsProperties.VerticalScrollAxisRange)).performScrollToIndex(1)
    shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(4))
    compose.mainClock.advanceTimeBy(4000)
    capture("controls-first-card-idle")
    compose.onNode(hasScrollToIndexAction() and SemanticsMatcher.keyIsDefined(SemanticsProperties.VerticalScrollAxisRange)).performScrollToNode(hasText("Refresh"))
    capture("controls-end")
    shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(4))
    compose.mainClock.advanceTimeBy(4000)
    capture("controls-end-idle")
    println("REVIEW_REFRESH bounds=" + compose.onNodeWithText("Refresh").fetchSemanticsNode().boundsInRoot)
  }

  private fun capture(name: String) {
    val config = RuntimeEnvironment.getApplication().resources.configuration
    val bitmap = compose.onRoot().captureToImage().asAndroidBitmap()
    val radius = bitmap.width / 2f
    val clockInset = 32 * bitmap.width / config.screenWidthDp
    // TimeText can move off the top while scrolling; verify the app's list content separately.
    compose
      .onAllNodes(hasAnyAncestor(SemanticsMatcher.keyIsDefined(SemanticsProperties.VerticalScrollAxisRange)), useUnmergedTree = true)
      .fetchSemanticsNodes()
      .filter { it.boundsInRoot.height > 0f }
      .forEach {
        assertTrue("$name: list content overlaps clock: ${it.boundsInRoot}", it.boundsInRoot.top >= clockInset)
      }
    var clippedPixels = 0
    for (y in clockInset until bitmap.height) {
      for (x in 0 until bitmap.width) {
        val dx = x + 0.5f - radius
        val dy = y + 0.5f - bitmap.height / 2f
        if (dx * dx + dy * dy > radius * radius) {
          val pixel = bitmap.getPixel(x, y)
          if (android.graphics.Color.red(pixel) > 8 || android.graphics.Color.green(pixel) > 8 || android.graphics.Color.blue(pixel) > 8) clippedPixels++
        }
      }
    }
    System.getenv("WEAR_ROUND_PROOF_DIR")?.let { output ->
      val out = File(output, "$name-${config.screenWidthDp}-${config.fontScale}-${themeMode.rawValue}-reduce$reduceMotion.png")
      checkNotNull(out.parentFile).mkdirs()
      out.outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
    }
    assertTrue("$name: $clippedPixels content pixels outside round display", clippedPixels == 0)
  }

  private fun show(
    page: WearHomePage,
    savedState: Bundle? = null,
    actionBusy: Boolean = false,
  ) {
    if (savedState == null) {
      previousAnimationScale = Settings.Global.getFloat(RuntimeEnvironment.getApplication().contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f)
      Settings.Global.putFloat(RuntimeEnvironment.getApplication().contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 0f)
    }
    val activity = Robolectric.buildActivity(ComponentActivity::class.java)
    if (savedState == null) activity.setup() else activity.setup(savedState)
    activity.visible()
    controller = activity
    activity.get().setContent {
      CompositionLocalProvider(LocalReduceMotion provides reduceMotion) {
        OpenClawWearTheme(themeMode) {
          AppScaffold(timeText = { TimeText(timeSource = timeSource) }) {
            OpenClawWearScreens(
              snapshot = snapshot,
              failure = WearConversationFailure.PHONE_UNAVAILABLE,
              loading = loading,
              interaction = WearInteractionState.READY,
              speaking = false,
              realtimeCapturing = false,
              realtimePlaying = false,
              realtimeMouthLevel = 0f,
              realtimePlaybackFailure = null,
              realtimeThinkingOverride = false,
              actionBusy = actionBusy,
              inputEnabled = true,
              canAbort = false,
              themeMode = themeMode,
              autoSpeak = false,
              backgroundTalk = backgroundTalk,
              backgroundTalkBlocked = backgroundTalkBlocked,
              onBackgroundTalkChange = { backgroundTalk = it },
              notificationsGranted = notificationsGranted,
              initialPage = page,
              voiceSwipeHintEnabled = false,
              onTalk = {},
              onType = {},
              onRealtimeTalk = {},
              onAbort = {},
              onSelectAgent = {},
              onSelectSession = {},
              onSelectModel = {},
              onRefresh = { refreshes++ },
              onGatewayEnabledChange = {},
              onThemeModeChange = {},
              onAutoSpeakChange = {},
              onRequestNotifications = { notificationRequests++ },
              onOpenNotificationSettings = { notificationSettingsOpened++ },
              onSpeakLatest = {},
              onStopSpeaking = {},
            )
          }
        }
      }
    }
  }
}
